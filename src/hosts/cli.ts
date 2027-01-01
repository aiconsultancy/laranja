import { writeSync } from "node:fs";
import { join } from "node:path";

import { Console, DateTime, Option, Effect, Layer, Schema } from "effect";

import {
  GitRef,
  Revision,
  Plan,
  PlanError,
  ServiceRoot,
  plan,
} from "../preview-plan/index.ts";
import { isolated } from "./build.ts";
import { withChangeSignals } from "./change-signals.ts";
import { changeCommand } from "./change.ts";
import {
  cloud,
  fetchHandover,
  gatewayControl,
  importPreview,
  release,
  previews,
  verifySelf,
} from "./cloud.ts";
import { Version } from "./gateway-version.ts";
import { localGit } from "./git.ts";
import { githubChangeCommand } from "./github-change-cli.ts";
import { ImportPreviewInput, parseRepository } from "./github-site.ts";
import { Handover } from "./handover.ts";
import { hostedChangeCommand } from "./hosted-change-cli.ts";
import { encodeImportProposal } from "./import-site.ts";
import { managedPlan } from "./managed-cli.ts";
import { detectPlan, DetectedPlan } from "./managed-discovery.ts";
import { platformEvidenceCommand } from "./platform-cli.ts";
import { comparePreview, preview } from "./preview.ts";
import {
  isProjectCommand,
  projectCommand,
  projectRecovery,
} from "./project-cli.ts";
import {
  checkRecoveryDirectory,
  planRecovery,
  RecoveryApproval,
  verifyRecovery,
} from "./recovery-pair.ts";
import { historyCommand } from "./release-history-cli.ts";
import { isGeneration } from "./release-history.ts";
import { Command } from "./release.ts";
import { RunnerCommand, RunnerStatus, UpdateId } from "./runner.ts";
import { selectedPreview } from "./selected-preview.ts";
import { archiveSelf } from "./self-archive.ts";
import {
  buildPair,
  selfBuild,
  selfDocker,
  selfInputs,
  SelfManifest,
  SelfReceipt,
} from "./self-build.ts";
import { selfUpdate } from "./self-update.ts";
import { watchSelf } from "./successor.ts";
import { watch } from "./watch.ts";

const usage =
  "Usage: laranja config export\n       laranja config schema | get | plan <file.json|laranja.yaml> | apply <file.json> [--json]\n       pipeline get [--json] (in-process projectCommand API only)\n       laranja environment get | act <action.json> | events <query.json> [--json]\n       laranja events <query.json> [--json]\n       laranja observation get | probe | report <report.json> [--json]\n       laranja outcome get|record|accept <file.json> [--json]\n       laranja change github open <proposal.json> <plan.json> | refresh <workspace.json> | push <workspace.json> <headers.json> <body> | select <workspace.json> <candidate> <reviewed-revision> <reviewer> <reason> <evidence> <output.bundle>\n       laranja change open <proposal.json> <plan.json> | refresh <workspace.json> | submit <workspace.json> <candidate> <revision> | select <workspace.json> <candidate> <reviewer> <reason> <evidence> <output.bundle>\n       laranja change hosted compare <change-id> [--json]\n       laranja change hosted preview <proposal.json> <candidate-id> <expected-sequence> <review> [--json]\n       laranja change hosted approve|select <change-id> <candidate-id> <expected-sequence> <review> <reason> [--json]\n       laranja change hosted sync <workspace.json> <expected-sequence> [--json]\n       laranja runner-status | update-runner <update-id>\n       laranja status-self | stage-self <private-dir> | promote-self <private-dir> <approval> | rollback-self <private-dir> <approval> <deployment>\n       laranja reconcile-rollback-self <private-dir> <approval> <promoted-deployment>\n       laranja platform-evidence prepare <private-dir> <approval> <scope> <verified-proof.json>\n       laranja platform-evidence observe <version-uuid>\n       laranja platform-evidence <private-dir> <approval> <scope> <verified-proof.json> <promotion.json> <offer.json> <snapshot.json>\n       laranja verify-self <version-uuid>\n       laranja build-self <full-commit> [--json]\n       laranja build-handover <private-dir> <full-commit>\n       laranja verify-recovery <private-dir> <approval> [--pilot-only]\n       laranja watch-self <proposal.json> --branch <name> --state <directory> [--once | --retire]\n       laranja archive-self <full-commit> <fingerprint> [--json]\n       laranja announce-self <full-commit> <fingerprint> <proposal.json> <preview-origin> [--json]\n       laranja plan [--base <revision>] [--json [--detect [--catalog <file.json> [--manifest <laranja.yaml>]]]]\n       laranja preview <proposal.json> --root <site> [--build | --cloudflare | --persistent] [--json]\n       laranja watch <proposal.json> --root <site> --branch <name> [--once] [--json]\n       laranja import-preview <owner/repo-or-https> [--root <folder>] [--json]\n       laranja import-proposal <owner/repo-or-https> [--root <folder>]\n       laranja previews [--json]\n       laranja handover --json\n       laranja history [--before <generation>] [--json]\n       laranja check-preview <proposal.json> --root <site> --key <key> --preview-head <revision> --candidate-head <revision> [--register-generation <n> | --verify-candidate <candidate-id> <expected-sequence> <review>] [--json]\n       laranja status | promote <key> --candidate-head <revision> --evidence <id> --generation <n> | rollback --generation <n> [--to <generation>] [--json]";
const instructions = {
  arguments: usage,
  "github-connection":
    "Cannot confirm the connected GitHub repository. Check the trusted binding, installation access and base. No public import fallback.",
  "github-delivery":
    "GitHub delivery refused. Check the exact signed bytes, headers, webhook secret and installation scope.",
  artifacts:
    "Cannot confirm the Artifacts workspace. Check the trusted plan, credentials, base and fork IDs. Inspect forks and grants before retrying.",
  changed:
    "Workspace changed. Refresh and review the current candidate before retrying.",
  grant:
    "Token revocation unconfirmed. Verify repository tokens in Artifacts before continuing.",
  bundle:
    "Git operation failed. Confirm the full local commit, ancestry, remote HEAD and an unused bundle path.",
  remote:
    "Cannot pin the remote branch. Check origin, the exact branch name and read credentials, then retry.",
  lookup:
    "Preview lookup failed. Check gateway version, storage and ticket expiry, then retry.",
  upload:
    "Preview upload failed. Check gateway health and storage, then retry.",
  record:
    "Could not confirm the verified preview receipt. Check laranja previews for this revision, then retry.",
  watch:
    "Preview attempt failed. Check LARANJA_ORIGIN, Access and connectivity, then retry.",
  receipt:
    "No unique active receipt for this key and preview revision. Check laranja previews or request a fresh preview.",
  evidence:
    "Verification missing, expired or inconsistent. Check the preview and generation, then register fresh evidence.",
  candidate:
    "Candidate revision differs from HEAD. Check out the intended commit and retry.",
  mismatch:
    "Preview inputs differ. Check the proposal, site root and committed files. Request a matching preview before release.",
  listing:
    "Cannot list private previews. Check LARANJA_ORIGIN, Access credentials and gateway version.",
  handover:
    "Cannot read the release handover. Check LARANJA_ORIGIN, gateway version and health.",
  import:
    "Cannot confirm the imported preview. Check the public GitHub repository, static folder, LARANJA_ORIGIN and Access credentials. Check laranja previews before retrying.",
  "github-rate-limit":
    "GitHub rate-limited the import. Wait for the limit to reset and check laranja previews before retrying.",
  "github-refused":
    "GitHub refused the import. This could be a temporary limit or an access restriction. Confirm the repository is public, wait and check laranja previews before retrying.",
  release:
    "Release or verification failed. Check LARANJA_ORIGIN and Access credentials, expiry and gateway health. Check status before retrying. Traffic may have changed.",
  privacy:
    "Preview isolation failed. Verify retirement and investigate Access and production permissions before publishing again.",
  access:
    "Access denied. Check your Access session or client credentials and the team grants for this environment.",
  conflict:
    "Stale generation, unchanged target or no such release. Run laranja status and laranja history.",
  dependencies:
    "Dependency files differ from the trusted builder. Review bun.lock, package.json, bunfig.toml and any coordinator pins before updating the builder.",
  update:
    "Gateway check failed. Verify the target, build, approval, branch and deployment history.",
  unconfirmed:
    "Gateway update unconfirmed. Keep the approved plan. Check status-self and resolve the previous request with Cloudflare before any retry.",
  "verify-self":
    "Gateway serving version unconfirmed. Traffic may already have changed. Check laranja status-self and the gateway's Access configuration before taking further action.",
  lifecycle:
    "Preview lifecycle stopped. Check the trusted state directory, provider permissions and Terraform state before retrying.",
  archive:
    "Could not verify the private R2 archive. Check the bucket, credentials and existing object digests before retrying.",
  self: "Self-build failed. Check the source layout, Linux Docker engine and compiler inputs.",
  store:
    "Build store is busy, inaccessible or corrupt. Check ~/.laranja-self-v1 or ~/.laranja-builds-v1 and its locks.",
  build:
    "Isolated build failed. Check Docker, the pinned image and the 2 MiB site limit.",
  cloud:
    "Check CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN and your workers.dev subdomain.",
  publish: "Worker publication failed. Check the named preview in Cloudflare.",
  cleanup:
    "Preview removal unconfirmed. Retry watch-self with --retire for managed previews or check the named preview in Cloudflare.",
  proposal:
    "Cannot read proposal. Supply a valid local JSON agreement up to 64 KiB. See examples/change.json.",
  static: "Choose a committed static site root from laranja plan.",
  asset:
    "Cannot read a regular committed asset. Check non-empty index.html and optional styles.css (16 MiB each).",
  listen: "Cannot start a loopback preview.",
  verify: "Preview failed its HTTP content check.",
  head: "Cannot resolve HEAD. Check Git supports --no-lazy-fetch and the repository has a commit. Each Git call has a 15-second timeout.",
  base: "Cannot resolve the base commit. Check the revision and local history.",
  tree: "Cannot read a complete Git tree. Check object availability, size and path encoding.",
  output: "Cannot encode or write the result.",
};
const invalid = () => PlanError.make({ phase: "arguments" });
function planFlags(args: readonly string[]) {
  const values = new Map<string, string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (!flag || values.has(flag)) return;
    if (flag === "--json" || flag === "--detect") values.set(flag, "");
    else if (["--base", "--catalog", "--manifest"].includes(flag)) {
      const value = args[++i];
      if (!value || value.startsWith("-")) return;
      values.set(flag, value);
    } else return;
  }
  return values;
}
const parse = Effect.fn("cli.parse")(function* (args: readonly string[]) {
  const flags = planFlags(args);
  if (args[0] !== "plan" || !flags) return yield* invalid();
  const detect = flags.has("--detect");
  const json = flags.has("--json");
  const catalog = flags.get("--catalog");
  const manifest = flags.get("--manifest");
  if ((detect && !json) || (catalog && !detect) || (manifest && !catalog))
    return yield* invalid();
  const base = yield* Schema.decodeEffect(Schema.UndefinedOr(GitRef))(
    flags.get("--base"),
  ).pipe(Effect.mapError(invalid));
  return { json, base, detect, catalog, manifest };
});

function render(result: Plan) {
  const rows = [
    "Local preview plan · committed files only",
    "HEAD " + result.head,
  ];
  if (result.base) rows.push("Base " + result.base);
  for (const service of result.services) {
    const why = service.reason === null ? "" : " · " + service.reason;
    rows.push(
      service.action + "  " + service.root + " (" + service.kind + ")" + why,
    );
  }
  if (!result.services.length)
    rows.push("No site, Worker or package markers found.");
  if (result.unmatched)
    rows.push(
      String(result.unmatched) + " unmatched paths. Check shared inputs.",
    );
  rows.push("Advisory only. No tests, builds or deployments ran.");
  return rows.join("\n");
}

// Accept "--generation <n>" and, for a rollback, "--to <generation>".
function parseGenerations(args: readonly string[]) {
  const [flag, generation, toFlag, to, ...extra] = args;
  if (flag !== "--generation" || !isGeneration(generation) || extra.length)
    return undefined;
  if (toFlag === undefined) return { generation: Number(generation) };
  if (toFlag !== "--to" || !isGeneration(to)) return undefined;
  return { generation: Number(generation), to: Number(to) };
}
const parseManagement = Effect.fn("cli.parseManagement")(function* (
  args: readonly string[],
) {
  const [action, ...rest] = args;
  const promotion = action === "promote" ? rest.splice(0, 5) : undefined;
  if (
    promotion &&
    (promotion[1] !== "--candidate-head" || promotion[3] !== "--evidence")
  )
    return yield* invalid();
  const generations = parseGenerations(rest);
  if (action === "status" ? rest.length !== 0 : !generations)
    return yield* invalid();
  const command = yield* Schema.decodeUnknownEffect(Command)(
    {
      action,
      ...(promotion
        ? {
            key: promotion[0],
            candidateHead: promotion[2],
            evidence: promotion[4],
          }
        : {}),
      ...generations,
    },
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(invalid));
  if (command.action === "record") return yield* invalid();
  return command;
});
const manage = Effect.fn("cli.manage")(function* (args: readonly string[]) {
  const json = args.at(-1) === "--json";
  const command = yield* parseManagement(json ? args.slice(0, -1) : args);
  const state = yield* release(command);
  if (!("current" in state)) return yield* invalid();
  const line = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(state).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  yield* Console.log(
    json
      ? line
      : [
          state.url,
          "Generation " + String(state.generation),
          "Current " + (state.current ?? "none"),
          "Evidence " + (state.currentEvidence ?? "none"),
          "Rollback " + (state.previousEvidence ? state.previous : "none"),
        ].join("\n"),
  );
});
const releaseHandover = Effect.fn("cli.releaseHandover")(function* (
  args: readonly string[],
) {
  if (args.length !== 2 || args[1] !== "--json") return yield* invalid();
  const handover = yield* fetchHandover;
  const output = yield* Schema.encodeEffect(Schema.fromJsonString(Handover))(
    handover,
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  return yield* Console.log(output);
});
const parseImport = Effect.fn("cli.parseImport")(function* (
  args: readonly string[],
) {
  const repository = args[1];
  if (!repository || !parseRepository(repository)) return yield* invalid();
  let json = false;
  let root: typeof ServiceRoot.Type | undefined;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--json" && args[0] === "import-preview" && !json)
      json = true;
    else if (args[i] === "--root" && root === undefined) {
      const value = args[++i];
      if (!value || value.startsWith("--") || value.includes("\uFFFD"))
        return yield* invalid();
      root = yield* Schema.decodeEffect(ServiceRoot)(value).pipe(
        Effect.mapError(invalid),
      );
    } else return yield* invalid();
  }
  const input = yield* Schema.decodeEffect(ImportPreviewInput)({
    repository,
    ...(root === undefined ? {} : { root }),
  }).pipe(Effect.mapError(invalid));
  return { input, json };
});
const importCommand = Effect.fn("cli.import")(function* (
  args: readonly string[],
) {
  const { input, json } = yield* parseImport(args);
  if (args[0] === "import-proposal") {
    const proposal = yield* encodeImportProposal(input).pipe(
      Effect.mapError(invalid),
    );
    const bytes = Buffer.from(proposal, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const written = yield* Effect.try({
        try: () => writeSync(process.stdout.fd, bytes.subarray(offset)),
        catch: () => PlanError.make({ phase: "output" }),
      });
      if (written === 0) return yield* PlanError.make({ phase: "output" });
      offset += written;
    }
    return;
  }
  const result = yield* importPreview(input);
  const output = json
    ? yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
        result,
      ).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })))
    : result.previews[0].url;
  yield* Console.log(output);
});
const list = Effect.fn("cli.previews")(function* (args: readonly string[]) {
  if (args.length > 2 || (args.length === 2 && args[1] !== "--json"))
    return yield* invalid();
  const result = yield* previews;
  if (args[1] === "--json") {
    const output = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(result).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
    return yield* Console.log(output);
  }
  if (!result.previews.length)
    return yield* Console.log(
      "No active previews among the last 12 submissions.",
    );
  return yield* Console.log(
    result.previews
      .map((r) =>
        [
          r.changeId + " v" + String(r.version) + " · " + r.root,
          "Revision " + r.head,
          "Proposal " + r.proposalDigest,
          "Artefact " + r.artifactDigest,
          r.url +
            " · expires " +
            DateTime.make(r.expires).pipe(
              Option.map(DateTime.formatIso),
              Option.getOrElse(() => "unknown"),
            ),
        ].join("\n"),
      )
      .join("\n\n"),
  );
});
const archive = Effect.fn("cli.archive")(function* (args: readonly string[]) {
  const result = yield* archiveSelf(args);
  const line = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(result).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  return yield* Console.log(
    args.at(-1) === "--json"
      ? line
      : "manifestKey" in result
        ? "Verified in R2\n" + result.bucket + "/" + result.manifestKey
        : result.url,
  );
});
const build = Effect.fn("cli.buildSelf")(function* (args: readonly string[]) {
  const result = yield* selfBuild(args).pipe(Effect.provide(selfDocker));
  const line = yield* Schema.encodeEffect(Schema.fromJsonString(SelfReceipt))(
    result,
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  return yield* Console.log(
    args[2]
      ? line
      : [
          result.reused ? "Reused" : "Built",
          result.workerPath,
          result.cliPath,
          result.manifestPath,
        ].join("\n"),
  );
});
// Keep both pairs outside the watcher store. Neither command can publish them.
const buildHandover = Effect.fn("cli.buildHandover")(function* (
  dir: string,
  rawHead: string,
) {
  const head = yield* Schema.decodeEffect(Revision)(rawHead).pipe(
    Effect.mapError(invalid),
  );
  const root = yield* checkRecoveryDirectory(dir);
  const arch = yield* Schema.decodeUnknownEffect(SelfManifest.fields.arch)(
    process.arch,
  ).pipe(Effect.mapError(invalid));
  const trial = yield* selfInputs(head, "coordinator");
  const original = yield* selfInputs(head);
  const pilot = yield* buildPair(join(root, "pilot"), head, arch, original);
  const candidate = yield* buildPair(
    join(root, "coordinator"),
    head,
    arch,
    trial,
  );
  return yield* planRecovery(
    root,
    head,
    pilot.fingerprint,
    candidate.fingerprint,
  );
});

const handoverCommand = Effect.fn("cli.handover")(function* (
  args: readonly string[],
) {
  const [name, dir, value] = args;
  const pilotOnly =
    name === "verify-recovery" &&
    args.length === 4 &&
    args[3] === "--pilot-only";
  if ((!pilotOnly && args.length !== 3) || !dir || !value)
    return yield* invalid();
  const result =
    name === "build-handover"
      ? yield* buildHandover(dir, value).pipe(Effect.provide(selfDocker))
      : yield* verifyRecovery(
          dir,
          yield* Schema.decodeEffect(RecoveryApproval)(value).pipe(
            Effect.mapError(invalid),
          ),
          pilotOnly ? "pilot-only" : undefined,
        );
  const line = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(result).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  return yield* Console.log(line);
});

const gatewayCommands = [
  "platform-evidence",
  "status-self",
  "stage-self",
  "promote-self",
  "rollback-self",
  "reconcile-rollback-self",
  "verify-self",
  "handover",
  "history",
];
const verifySelfCommand = Effect.fn("cli.verifySelf")(function* (
  args: readonly string[],
) {
  if (args.length !== 2) return yield* invalid();
  const version = yield* Schema.decodeUnknownEffect(Version)(args[1]).pipe(
    Effect.mapError(invalid),
  );
  const result = yield* verifySelf(version);
  const output = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(result).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  return yield* Console.log(output);
});
const gatewayCommand = Effect.fn("cli.gateway")(function* (
  args: readonly string[],
) {
  if (args[0] === "platform-evidence")
    return yield* Console.log(yield* platformEvidenceCommand(args));
  if (args[0] === "handover") return yield* releaseHandover(args);
  if (args[0] === "history") return yield* historyCommand(args);
  if (args[0] === "verify-self") return yield* verifySelfCommand(args);
  return yield* Console.log(yield* selfUpdate(args));
});
const isRunner = (command?: string) =>
  ["runner-status", "update-runner"].includes(command ?? "");
const isGatewayCommand = (command?: string) =>
  gatewayCommands.includes(command ?? "");
const runnerOutput = Effect.fn("cli.runnerOutput")(function* (
  id?: typeof UpdateId.Type,
) {
  const unavailable = () => PlanError.make({ phase: "release" });
  const body =
    id === undefined
      ? undefined
      : yield* Schema.encodeEffect(Schema.fromJsonString(RunnerCommand))({
          action: "request",
          id,
        }).pipe(Effect.mapError(unavailable));
  const row = yield* gatewayControl("/p/runner", RunnerStatus, body).pipe(
    Effect.mapError((error) =>
      error.phase === "conflict" ? unavailable() : error,
    ),
  );
  if (id && (row?.id !== id || row.phase !== "requested"))
    return yield* unavailable();
  return yield* Schema.encodeEffect(Schema.fromJsonString(RunnerStatus))(
    row,
  ).pipe(Effect.mapError(unavailable));
});
const runnerCommand = Effect.fn("cli.runner")(function* (
  args: readonly string[],
) {
  if (args[0] === "runner-status" && args.length === 1)
    return yield* Console.log(yield* runnerOutput());
  if (args[0] === "update-runner" && args.length === 2) {
    const id = Schema.decodeUnknownOption(UpdateId)(args[1]);
    if (id._tag === "None") return yield* invalid();
    return yield* Console.log(yield* runnerOutput(id.value));
  }
  return yield* invalid();
});
const planCommand = Effect.fn("cli.plan")(function* (args: readonly string[]) {
  const { base, json, detect, catalog, manifest } = yield* parse(args);
  if (detect) {
    const { head, discovery } = yield* detectPlan(base);
    if (catalog)
      return yield* Console.log(
        yield* managedPlan(head, discovery, catalog, manifest),
      );
    const output = yield* Schema.encodeEffect(
      Schema.fromJsonString(DetectedPlan),
    )(discovery).pipe(
      Effect.mapError(() => PlanError.make({ phase: "output" })),
    );
    return yield* Console.log(output);
  }
  const result = yield* plan(base);
  if (!json) return yield* Console.log(render(result));
  const output = yield* Schema.encodeEffect(Schema.fromJsonString(Plan))(
    result,
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  yield* Console.log(output);
});
const main = Effect.fn("cli.main")(function* (args: readonly string[]) {
  if (args.join(" ") === "--help") return yield* Console.log(usage);
  if (isRunner(args[0])) return yield* runnerCommand(args);
  if (isGatewayCommand(args[0])) return yield* gatewayCommand(args);
  if (args[0] === "watch-self") return yield* watchSelf(args);
  if (["archive-self", "announce-self"].some((name) => name === args[0]))
    return yield* archive(args);
  if (["build-handover", "verify-recovery"].some((name) => name === args[0]))
    return yield* handoverCommand(args);
  if (args[0] === "build-self") return yield* build(args);
  if (args[0] === "check-preview") return yield* comparePreview(args);
  if (["import-preview", "import-proposal"].some((name) => name === args[0]))
    return yield* importCommand(args);
  if (args[0] === "previews") return yield* list(args);
  if (args[0] === "watch") return yield* watch(args);
  if (args[0] === "preview") return yield* preview(args);
  if (["status", "promote", "rollback"].includes(args[0] ?? ""))
    return yield* manage(args);
  return yield* planCommand(args);
});

const isChange = process.argv[2] === "change";
const hosted = isChange && process.argv[3] === "hosted";
const previewsSelection = hosted && process.argv[4] === "preview";
const verifiesCandidate =
  process.argv[2] === "check-preview" &&
  process.argv.includes("--verify-candidate", 3);
const hostedInstructions: Partial<typeof instructions> = {
  conflict:
    "The hosted decision was refused. Run laranja change hosted compare to check the current review, sequence and blockers.",
  proposal:
    "Supply a valid native or GitHub Change workspace with one proposal and between one and eight source candidates.",
  release:
    "Cannot confirm the hosted Change. Check LARANJA_ORIGIN, Access and gateway health. Compare the Change before retrying.",
};
const selectedInstructions: Partial<typeof instructions> = {
  static:
    "The selected root has no committed static site. Review the candidate and site root with the source operator.",
  candidate:
    "Check out the exact selected Git revision before publishing this preview.",
  mismatch:
    "Check the reviewed proposal file and its digest against the hosted comparison.",
  proposal:
    "Supply the original proposal JSON file used for the selected Change.",
  changed:
    "Selection changed or could not be confirmed. Check the source, approval and independent selection in the latest comparison. Inspect laranja previews before retrying.",
  release:
    "Cannot confirm the selected preview. Check Access and laranja previews before retrying.",
};
const verificationInstructions: Partial<typeof instructions> = {
  candidate:
    "Check out the hosted candidate's full revision and use it for both --preview-head and --candidate-head.",
  conflict:
    "The candidate verification was refused. Run laranja change hosted compare to check the current pin and sequence.",
  release:
    "Cannot confirm the candidate verification. Run laranja change hosted compare before retrying.",
};
const selectedCommand = () => {
  if (isProjectCommand(process.argv[2]))
    return projectCommand(process.argv.slice(2));
  if (!isChange) return main(process.argv.slice(2));
  if (previewsSelection) return selectedPreview(process.argv.slice(5));
  if (hosted) return hostedChangeCommand(process.argv.slice(4));
  if (process.argv[3] === "github")
    return githubChangeCommand(process.argv.slice(4));
  return changeCommand(process.argv.slice(3));
};
const managedInstructions: Partial<Record<PlanError["phase"], string>> = {
  arguments:
    "Run laranja plan --json --detect --catalog <file.json> [--manifest <laranja.yaml>]. Check the independent catalog outside the checkout and the optional committed manifest.",
  changed:
    "HEAD moved. Independently verify the catalog for the new commit before retrying.",
  mismatch:
    "Cannot match the detected service and approved choices. Check the exact HEAD, root, image, jobs, reports and minimum healthy interval.",
};
const command = selectedCommand().pipe(
  Effect.provide(Layer.mergeAll(localGit, isolated, cloud)),
  Effect.as(0),
  Effect.catchTag("PlanError", (error) =>
    Console.error(
      (process.argv[2] === "plan" &&
      (process.argv.includes("--catalog") ||
        process.argv.includes("--manifest"))
        ? managedInstructions[error.phase]
        : undefined) ??
        projectRecovery(process.argv[2], error.phase) ??
        (previewsSelection ? selectedInstructions[error.phase] : undefined) ??
        (hosted ? hostedInstructions[error.phase] : undefined) ??
        (verifiesCandidate
          ? verificationInstructions[error.phase]
          : undefined) ??
        instructions[error.phase],
    ).pipe(Effect.as(1)),
  ),
);

process.exitCode = isChange
  ? await withChangeSignals(command, (program, signal) =>
      Effect.runPromiseExit(program, { signal }),
    )
  : await Effect.runPromise(command);
