import { createHash, randomBytes } from "node:crypto";
import { openSync, closeSync, constants, fstatSync, readSync } from "node:fs";
import { createServer, get, type Server } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";

import { Console, Effect, Schema, SchemaTransformation } from "effect";

import {
  PlanError,
  Snapshots,
  GitRef,
  Revision,
  BuildReceipt,
  PreviewReceipt,
  Proposal,
  ServiceRoot,
  staticInputs,
} from "../preview-plan/index.ts";
import { compile, sha as hash, type Asset } from "./build.ts";
import { checkPreview, gatewayControl, release } from "./cloud.ts";
import { readAsset } from "./git.ts";
import {
  Comparison as HostedComparison,
  VerifyCandidate,
} from "./hosted-change.ts";
import { publish } from "./publish.ts";
import {
  Key,
  Receipt,
  Report,
  Generation,
  EvidenceId,
  Ticket,
} from "./release.ts";

const failure = (phase: PlanError["phase"]) => PlanError.make({ phase });
export const readBoundedFile = Effect.fn("preview.readBoundedFile")(function* (
  path: string,
  limit = 65536,
) {
  const invalid = () => failure("proposal");
  const bytes = yield* Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        openSync(
          path,
          constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
        ),
      catch: invalid,
    }),
    (fd) =>
      Effect.try({
        try: () => {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.size > limit) return;
          const buffer = Buffer.alloc(stat.size + 1);
          if (readSync(fd, buffer) !== stat.size) return;
          return buffer.subarray(0, stat.size);
        },
        catch: invalid,
      }),
    (fd) => Effect.sync(() => closeSync(fd)),
  );
  if (!bytes) return yield* invalid();
  return bytes;
});

export const readAgreement = Effect.fn("preview.readAgreement")(function* (
  path: string,
  limit = 65536,
) {
  const invalid = () => failure("proposal");
  const bytes = yield* readBoundedFile(path, limit);
  const source = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: invalid,
  });
  return { source, proposalDigest: hash(bytes) };
});

export const agreement = Effect.fn("preview.agreement")(function* (
  path: string,
) {
  const { source, proposalDigest } = yield* readAgreement(path);
  const invalid = () => failure("proposal");
  const proposal = yield* Schema.decodeEffect(Schema.fromJsonString(Proposal))(
    source,
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(invalid));
  return { proposal, proposalDigest };
});

function listen(files: readonly Asset[]) {
  return Effect.callback<{ server: Server; url: string }, PlanError>(
    (resume) => {
      const prefix = "/" + randomBytes(16).toString("hex") + "/";
      const server = createServer((req, res) => {
        const address = server.address();
        const file = files.find(
          (f) =>
            req.url === prefix + f.name ||
            (req.url === prefix && f.name === "index.html"),
        );
        if (
          !address ||
          typeof address === "string" ||
          req.headers.host !== "127.0.0.1:" + String(address.port) ||
          req.method !== "GET" ||
          !file
        ) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type":
            file.name === "index.html"
              ? "text/html; charset=utf-8"
              : "text/css; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-same-origin",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        res.end(file.bytes);
      });
      server.on("error", () => resume(Effect.fail(failure("listen"))));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          resume(Effect.fail(failure("listen")));
          return;
        }
        resume(
          Effect.succeed({
            server,
            url: "http://127.0.0.1:" + String(address.port) + prefix,
          }),
        );
      });
    },
  );
}

function verify(url: string, file: Asset) {
  return Effect.callback<void, PlanError>((resume) => {
    const fail = () => resume(Effect.fail(failure("verify")));
    const request = get(
      url + (file.name === "index.html" ? "" : file.name),
      { agent: false },
      (response) => {
        const observed = createHash("sha256");
        response.on("error", fail);
        response.on("data", (chunk: Buffer) => observed.update(chunk));
        response.on("end", () => {
          if (
            response.statusCode === 200 &&
            observed.digest("hex") === hash(file.bytes)
          )
            resume(Effect.void);
          else fail();
        });
      },
    );
    request.on("error", fail);
    return Effect.sync(() => {
      request.destroy();
    });
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.mapError(() => failure("verify")),
  );
}

// Bun signal listeners alone do not keep an idle hosted preview alive.
export const waitForStop = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void);
  process.once("SIGHUP", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return Effect.sync(() => {
    process.off("SIGHUP", stop);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  });
}).pipe(Effect.raceFirst(Effect.forever(Effect.sleep("1 hour"))));

const display = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

const parsePreview = Effect.fn("cli.parsePreview")(function* (
  args: readonly string[],
) {
  const [, path, flag, root, option] = args;
  const build =
    option === "--persistent" ||
    option === "--build" ||
    option === "--cloudflare";
  const format = args[build ? 5 : 4];
  if (
    !path ||
    flag !== "--root" ||
    args.length > (build ? 6 : 5) ||
    (format !== undefined && format !== "--json")
  )
    return yield* failure("arguments");
  const selected = yield* Schema.decodeUnknownEffect(ServiceRoot)(root).pipe(
    Effect.mapError(() => failure("arguments")),
  );
  return { path, selected, build, option, format };
});

export const candidate = Effect.fn("preview.candidate")(function* (
  selected: typeof ServiceRoot.Type,
) {
  const inputs = yield* staticInputs(selected);
  const files = yield* Effect.forEach(inputs.files, ({ name, entryIdentity }) =>
    readAsset(entryIdentity).pipe(Effect.map((bytes) => ({ name, bytes }))),
  );
  if (!files[0]?.bytes.length) return yield* failure("asset");
  const artifactDigest = hash(
    files.map((f) => f.name + " " + hash(f.bytes) + "\n").join(""),
  );
  return { head: inputs.head, root: selected, files, artifactDigest };
});

const selection = Schema.Tuple([
  Schema.Literal("check-preview"),
  Schema.NonEmptyString,
  Schema.Literal("--root"),
  ServiceRoot,
  Schema.Literal("--key"),
  Key,
  Schema.Literal("--preview-head"),
  Revision,
  Schema.Literal("--candidate-head"),
  Revision,
]);
const decimal = Schema.String.check(Schema.isPattern(/^(0|[1-9][0-9]*)$/));
const decimalTo = <
  S extends typeof VerifyCandidate.fields.expected | typeof Generation,
>(
  schema: S,
) =>
  decimal.pipe(Schema.decodeTo(schema, SchemaTransformation.numberFromString));
const verification = Schema.Tuple([
  Schema.Literal("--verify-candidate"),
  VerifyCandidate.fields.candidateId,
  decimalTo(VerifyCandidate.fields.expected),
  VerifyCandidate.fields.review,
]);
const checkMode = Schema.Union([
  Schema.Tuple([]),
  Schema.Tuple([
    Schema.Literal("--register-generation"),
    decimalTo(Generation),
  ]),
  verification,
]);
const Comparison = Schema.Struct({
  ...Receipt.fields,
  evidence: Schema.optionalKey(EvidenceId),
  generation: Schema.optionalKey(Generation),
  candidateHead: Revision,
  nextAction: Schema.Literal("review-outcome"),
});
export const comparisonJson = (
  receipt: typeof Receipt.Type,
  candidateHead: typeof Revision.Type,
) =>
  Schema.encodeEffect(Schema.fromJsonString(Comparison))({
    ...receipt,
    candidateHead,
    nextAction: "review-outcome",
  }).pipe(Effect.mapError(() => failure("output")));

const sameTicket = Schema.toEquivalence(Ticket);
const sameReport = Schema.toEquivalence(Report);
const hostedVerification = Effect.fn("cli.verifyHostedPreview")(function* (
  [, candidateId, expected, review]: typeof verification.Type,
  receipt: typeof Receipt.Type,
) {
  const command = yield* Schema.encodeEffect(
    Schema.fromJsonString(VerifyCandidate),
  )({
    action: "verify",
    changeId: receipt.changeId,
    candidateId,
    expected,
    review,
    receipt,
  }).pipe(Effect.mapError(() => failure("arguments")));
  const result = yield* gatewayControl("/p/change", HostedComparison, command);
  const row = result.candidates.find(
    (entry) => entry.pin.candidateId === candidateId,
  );
  if (
    row?.preview?.status !== "verified" ||
    !row.available ||
    result.sequence !== expected + 1 ||
    result.review === review ||
    result.proposal.changeId !== receipt.changeId ||
    result.proposal.version !== receipt.version ||
    result.proposalDigest !== receipt.proposalDigest
  )
    return yield* failure("release");
  const { changeId, version, proposalDigest, root, revision } = row.pin;
  if (
    !sameReport(
      { changeId, version, proposalDigest, root, head: revision },
      receipt,
    ) ||
    !sameTicket(row.preview.ticket, receipt)
  )
    return yield* failure("release");
  return yield* Schema.encodeEffect(Schema.fromJsonString(HostedComparison))(
    result,
  ).pipe(Effect.mapError(() => failure("output")));
});

export const comparePreview = Effect.fn("cli.comparePreview")(function* (
  args: readonly string[],
) {
  const json = args.at(-1) === "--json";
  const input = json ? args.slice(0, -1) : args;
  const mode = yield* Schema.decodeUnknownEffect(checkMode)(
    input.slice(selection.elements.length),
  ).pipe(Effect.mapError(() => failure("arguments")));
  const [, path, , root, , key, , head, , candidateHead] =
    yield* Schema.decodeUnknownEffect(selection)(
      input.slice(0, selection.elements.length),
    ).pipe(Effect.mapError(() => failure("arguments")));
  if (mode[0] === "--verify-candidate" && head !== candidateHead)
    return yield* failure("candidate");
  const { proposal, proposalDigest } = yield* agreement(path);
  const site = yield* candidate(root);
  if (site.head !== candidateHead) return yield* failure("candidate");
  if (site.head !== head) {
    const git = yield* Snapshots;
    const source = yield* git.base(GitRef.make(head));
    if (source.revision !== head) return yield* failure("base");
    const reviewed = yield* candidate(root).pipe(
      Effect.provideService(Snapshots, {
        base: git.base,
        head: Effect.succeed(source),
      }),
    );
    if (
      reviewed.root !== site.root ||
      reviewed.artifactDigest !== site.artifactDigest
    )
      return yield* failure("mismatch");
  }
  const expected = yield* Schema.decodeEffect(Report)({
    changeId: proposal.changeId,
    version: proposal.version,
    proposalDigest,
    root: site.root,
    head,
  }).pipe(Effect.mapError(() => failure("proposal")));
  const receipt = yield* checkPreview(
    {
      ...expected,
      key,
      artifactDigest: PreviewReceipt.fields.artifactDigest.make(
        site.artifactDigest,
      ),
    },
    mode[0] === "--register-generation"
      ? { generation: mode[1], candidateHead }
      : undefined,
  );
  if (mode[0] === "--verify-candidate")
    return yield* Console.log(yield* hostedVerification(mode, receipt));
  return yield* Console.log(
    json
      ? yield* comparisonJson(receipt, site.head)
      : [
          "Preview inputs match " + site.head,
          "Preview revision " + head,
          "Artefact " + receipt.artifactDigest,
          ...("evidence" in receipt
            ? [
                "Evidence " +
                  receipt.evidence +
                  " · generation " +
                  String(receipt.generation),
              ]
            : []),
          "Review the outcome before promotion.",
        ].join("\n"),
  );
});

export const publishSite = Effect.fn("preview.publishSite")(function* (
  change: Effect.Success<ReturnType<typeof agreement>>,
  site: Effect.Success<ReturnType<typeof candidate>>,
  automatic: boolean,
) {
  const { head, root, files, artifactDigest } = site;
  const report = automatic
    ? yield* Schema.decodeEffect(Report)({
        changeId: change.proposal.changeId,
        version: change.proposal.version,
        proposalDigest: change.proposalDigest,
        head,
        root,
      }).pipe(Effect.mapError(() => failure("arguments")))
    : undefined;
  const [html, css] = files;
  if (
    !html ||
    files.reduce((total, file) => total + file.bytes.length, 0) > 2097152
  )
    return yield* failure("asset");
  const digest = yield* Schema.decodeEffect(
    PreviewReceipt.fields.artifactDigest,
  )(artifactDigest).pipe(Effect.mapError(() => failure("asset")));
  const ticket = yield* release({
    ...(report ? { action: "watch", report } : { action: "preview" }),
    artifactDigest: digest,
    html: Buffer.from(html.bytes).toString("base64"),
    css: css ? Buffer.from(css.bytes).toString("base64") : null,
  });
  if (!("key" in ticket)) return yield* failure("release");
  return { report, ticket };
});

export const persistent = Effect.fn("preview.persistent")(function* (
  change: Effect.Success<ReturnType<typeof agreement>>,
  site: Effect.Success<ReturnType<typeof candidate>>,
  automatic: boolean,
  format: boolean,
) {
  const { report, ticket } = yield* publishSite(change, site, automatic);
  const { head, root } = site;
  return yield* Console.log(
    format
      ? yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          ...(report ?? { ...change, head, root }),
          ...ticket,
          nextAction: "review-outcome",
        }).pipe(Effect.mapError(() => failure("output")))
      : change.proposal.changeId +
          " · " +
          head +
          ("transfer" in ticket && ticket.transfer
            ? "\nSite " + ticket.transfer
            : "") +
          "\nPreview " +
          ticket.url +
          "\nKey " +
          ticket.key +
          "\nSHA-256 " +
          ticket.artifactDigest +
          "\nExpires (Unix ms) " +
          String(ticket.expires) +
          ". Review before promotion.",
  );
});
export const preview = Effect.fn("cli.preview")(function* (
  args: readonly string[],
) {
  const { path, selected, build, option, format } = yield* parsePreview(args);
  const change = yield* agreement(path);
  const inputs = yield* candidate(selected);
  const { files, artifactDigest } = inputs;
  if (option === "--persistent")
    return yield* persistent(change, inputs, false, format === "--json");
  if (build) {
    const dir = yield* Effect.try({
      try: () => join(userInfo().homedir, ".laranja-builds-v1"),
      catch: () => failure("store"),
    });
    const result = yield* compile(dir, files);
    const receipt = yield* Schema.decodeEffect(BuildReceipt)({
      ...change,
      head: inputs.head,
      root: selected,
      artifactDigest,
      build: result.build,
      nextAction: "publish-preview",
    }).pipe(Effect.mapError(() => failure("output")));
    if (option === "--cloudflare")
      return yield* publish(
        receipt,
        result.bytes,
        files,
        format === "--json",
        waitForStop,
      );
    const line = yield* Schema.encodeEffect(
      Schema.fromJsonString(BuildReceipt),
    )(receipt).pipe(Effect.mapError(() => failure("output")));
    return yield* Console.log(
      format
        ? line
        : [
            change.proposal.changeId +
              " · " +
              (receipt.build.reused ? "Reused" : "Built"),
            "Worker " + join(dir, receipt.build.moduleDigest + ".mjs"),
            "Revision " + inputs.head,
          ].join("\n"),
    );
  }
  const { url } = yield* Effect.acquireRelease(listen(files), ({ server }) =>
    Effect.sync(() => {
      server.close();
      server.closeAllConnections();
    }),
  );
  yield* Effect.forEach(files, (file) => verify(url, file));
  const receipt = yield* Schema.decodeEffect(PreviewReceipt)({
    ...change,
    head: inputs.head,
    root: selected,
    artifactDigest,
    url,
    nextAction: "review-outcome",
  }).pipe(Effect.mapError(() => failure("output")));
  const json = yield* Schema.encodeEffect(
    Schema.fromJsonString(PreviewReceipt),
  )(receipt).pipe(Effect.mapError(() => failure("output")));
  yield* Console.log(
    format
      ? json
      : [
          change.proposal.changeId +
            " v" +
            String(change.proposal.version) +
            " · " +
            display(change.proposal.outcome),
          ...change.proposal.evidence.map(
            (item) => "Review · " + display(item),
          ),
          "Preview " + url,
          "Revision " + inputs.head,
          "SHA-256 " + artifactDigest,
          "Review the outcome against the proposal. Ctrl+C stops the preview.",
        ].join("\n"),
  );
  yield* waitForStop;
}, Effect.scoped);
