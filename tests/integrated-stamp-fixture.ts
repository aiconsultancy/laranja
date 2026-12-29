import { ok } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import {
  IntegratedInputs,
  IntegratedMain,
  type MainHistory,
  MainPin,
  inspectIntegratedMain,
  integratedCheckDigest,
  integratedInputsDigest,
  mainHistoryDigest,
} from "../src/hosts/integrated-stamp.ts";
import { ReviewSubject } from "../src/hosts/review-floor.ts";
import {
  buildPair,
  loadPair,
  SelfBuilder,
  SelfManifest,
} from "../src/hosts/self-build.ts";
import { Revision, type SourceAlias } from "../src/preview-plan/index.ts";
import { pin, source } from "./inputs-fixture.ts";
import { execution as managed } from "./managed-fixture.ts";
type Host = typeof IntegratedMain.Service;
type Check = (typeof MainHistory.Type)[number]["checks"][number];

const baseline = Revision.make("a".repeat(40));
const main = {
  ...source,
  provider: "github",
  ref: "refs/heads/main",
  repositoryId: "platform",
} as const;
const execution = {
  ...managed,
  command: "integrated",
  image: "registry.example.org/checks@sha256:" + sha("suite"),
};
export const buildFor = Effect.fnUntraced(function* (
  registered: typeof SourceAlias.Encoded,
) {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-main-"))),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );
  const cli = Buffer.alloc(64);
  cli.writeUInt32BE(0x7f454c46);
  cli[4] = 2;
  cli[5] = 1;
  cli[18] = 183;
  const compiled: string[] = [];
  const receipts = new Map<
    typeof Revision.Type,
    {
      subject: typeof ReviewSubject.Type;
      pair: typeof SelfManifest.Type;
    }
  >();
  const builder = SelfBuilder.of({
    compile: ({ source }) =>
      Effect.sync(() => {
        compiled.push(source);
        return { worker: Buffer.from(source), cli };
      }),
  });
  const merge = Effect.fnUntraced(function* (
    base: typeof Revision.Type,
    head: typeof Revision.Type,
    results: Partial<Record<Check["job"], Check["result"]>>,
    built: "arm64" | "x64" | false = "arm64",
    changeId: typeof pin.changeId = pin.changeId,
  ) {
    const compile = buildPair(directory, head, built || "arm64", {
      source: "tree-" + head,
      dependencies: "synthetic pins",
    });
    const builtPair = built
      ? yield* compile.pipe(Effect.provideService(SelfBuilder, builder))
      : null;
    const pair = builtPair
      ? (yield* loadPair(directory, head, builtPair.fingerprint)).manifest
      : null;
    const inputs = yield* Schema.decodeEffect(IntegratedInputs)({
      subject: {
        candidate: {
          ...pin,
          changeId,
          root: ".",
          scope: registered.scope,
          source: registered,
          base,
          revision: head,
        },
        policy: sha("operator policy"),
        diff: sha(base + ".." + head),
      },
      execution,
      plan: sha("plan-" + head),
      pair,
    });
    // Only the original trusted build can attest outputs. A cache hit
    // returns the archive's bytes without establishing their producer.
    if (builtPair && !builtPair.reused)
      receipts.set(head, {
        subject: inputs.subject,
        pair: yield* Schema.decodeUnknownEffect(SelfManifest)(builtPair),
      });
    const key = yield* integratedInputsDigest(inputs);
    const checks: Check[] = [];
    for (const job of ["quality", "release-model"] as const) {
      const result = results[job];
      if (result)
        checks.push({
          job,
          inputs: key,
          result,
          receipt: integratedCheckDigest({ job, inputs: key, result }),
        });
    }
    return { inputs, checks };
  });
  const operator = Effect.fnUntraced(function* (
    history: typeof MainHistory.Type,
    changes: Partial<Host> = {},
  ) {
    const { snapshot, verified } = yield* evidence(history);
    return IntegratedMain.of({
      current: () => snapshot,
      history: Effect.succeed(history),
      verifiedReviews: () => Effect.succeed(verified),
      verifiedBuild: (subject: typeof ReviewSubject.Type) =>
        Effect.succeed(receipts.get(subject.candidate.revision)),
      directory,
      ...changes,
    });
  });
  const read = Effect.fnUntraced(function* (
    history: typeof MainHistory.Type,
    changes: Partial<Host> = {},
  ) {
    return yield* Effect.provideService(
      inspectIntegratedMain,
      IntegratedMain,
      yield* operator(history, changes),
    );
  });
  return { directory, compiled, merge, read, operator };
});
const fixture = buildFor(main);
const green = { quality: "passed", "release-model": "passed" } as const;
const first = Revision.make("b".repeat(40));
const second = Revision.make("c".repeat(40));
const third = Revision.make("d".repeat(40));
const final = Revision.make("e".repeat(40));

const evidence = Effect.fnUntraced(function* (
  history: typeof MainHistory.Type,
) {
  const last = history.at(-1);
  ok(last);
  const { inputs } = last;
  const bytes = yield* Schema.encodeEffect(
    Schema.fromJsonString(ReviewSubject),
  )(inputs.subject);
  const reviews = sha("independent approved review set " + bytes);
  const snapshot = yield* Schema.decodeEffect(MainPin)({
    baseline,
    epoch: history.length,
    history: yield* mainHistoryDigest(history),
    inputs,
    reviews,
  });
  const verified = { subject: inputs.subject, reviews };
  return { snapshot, verified };
});

export {
  baseline,
  main,
  execution,
  fixture,
  green,
  first,
  second,
  third,
  final,
  evidence,
};
