import { expect, test } from "bun:test";
import { deepStrictEqual, ok } from "node:assert";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Brand, Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import {
  IntegratedInputs,
  IntegratedMain,
  MainHistory,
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
import { PlanError, Revision } from "../src/preview-plan/index.ts";
import { pin, source } from "./inputs-fixture.ts";
import { execution as managed } from "./managed-fixture.ts";

type Host = typeof IntegratedMain.Service;
type Row = (typeof MainHistory.Type)[number];
type Check = Row["checks"][number];
type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type Contract = [
  Has<"IntegratedPlanDigest", Row["inputs"]["plan"]>,
  Has<"IntegratedInputsDigest", Check["inputs"]>,
  Has<"IntegratedCheckDigest", Check["receipt"]>,
  Has<"MainHistoryDigest", typeof MainPin.Type.history>,
  Has<"MainEvidenceEpoch", typeof MainPin.Type.epoch>,
  Has<"IntegratedReviewsDigest", NonNullable<typeof MainPin.Type.reviews>>,
];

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
const fixture = Effect.gen(function* () {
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
        candidate: { ...pin, root: ".", source: main, base, revision: head },
        policy: sha("operator policy"),
        diff: sha(base + ".." + head),
      },
      execution,
      plan: sha("plan-" + head),
      pair,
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
  return { directory, compiled, merge };
});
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

function read(
  directory: string,
  history: typeof MainHistory.Type,
  changes: Partial<Host> = {},
) {
  return Effect.gen(function* () {
    const { snapshot, verified } = yield* evidence(history);
    return yield* inspectIntegratedMain.pipe(
      Effect.provideService(IntegratedMain, {
        current: () => snapshot,
        history: Effect.succeed(history),
        verifiedReviews: () => Effect.succeed(verified),
        directory,
        ...changes,
      }),
    );
  });
}

const refused = Effect.fnUntraced(function* (attempt: ReturnType<typeof read>) {
  expect(yield* Effect.flip(attempt)).toMatchObject({ phase: "evidence" });
});

test("red main carries open failures across missing, skipped and repeated checks until the exact green revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, compiled, merge } = yield* fixture;
      const a = yield* merge(baseline, first, { quality: "failed" }, false);
      const b = yield* merge(first, second, {
        quality: "failed",
        "release-model": "failed",
      });
      const c = yield* merge(second, third, { quality: "skipped" });
      const d = yield* merge(third, final, green);
      const open = { job: "quality", since: first };
      const both = [open, { job: "release-model", since: second }];
      const held = {
        status: "held",
        incomplete: ["quality", "release-model"],
        missingReviews: false,
        missingPair: false,
      };
      deepStrictEqual(yield* read(directory, [a]), {
        ...held,
        revision: first,
        unresolved: [open],
        missingPair: true,
      });
      deepStrictEqual(yield* read(directory, [a, b]), {
        ...held,
        revision: second,
        unresolved: both,
      });
      deepStrictEqual(yield* read(directory, [a, b, c]), {
        ...held,
        revision: third,
        unresolved: both,
      });
      const history = [a, b, c, d] as const;
      const { snapshot } = yield* evidence(history);
      const stamp = yield* read(directory, history);
      deepStrictEqual(stamp, {
        status: "stamped",
        advisory: true,
        ...snapshot,
        checks: d.checks,
      });
      expect(yield* read(directory, history)).toEqual(stamp);
      expect(compiled).toEqual(
        [second, third, final].map((head) => "tree-" + head),
      );
      const wire = Schema.fromJsonString(MainPin);
      expect(
        yield* Schema.decodeEffect(wire)(
          yield* Schema.encodeEffect(wire)(snapshot),
        ),
      ).toEqual(snapshot);
      expect(
        (yield* read(directory, history, {
          current: () => ({ ...snapshot, reviews: null }),
        })).status,
      ).toBe("held");
    }).pipe(Effect.scoped),
  ));

test("earlier green checks cannot fill a later gap or discharge the wrong failure", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, merge } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const b = yield* merge(first, second, {
        quality: "failed",
        "release-model": "failed",
      });
      const c = yield* merge(second, third, { quality: "passed" });
      expect(yield* read(directory, [a, b, c])).toMatchObject({
        status: "held",
        revision: third,
        unresolved: [{ job: "release-model", since: second }],
        incomplete: ["release-model"],
      });
      expect(yield* read(directory, [a, { ...b, checks: [] }])).toMatchObject({
        status: "held",
        unresolved: [],
        incomplete: ["quality", "release-model"],
      });
    }).pipe(Effect.scoped),
  ));

test("the pinned first-parent history rejects gaps, rewinds, foreign rows and conflicting receipts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, merge } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const b = yield* merge(first, second, green);
      const back = yield* merge(second, baseline, green);
      const [quality, model] = b.checks;
      ok(quality && model);
      const history = [a, b] as const;
      const { snapshot } = yield* evidence(history);
      yield* refused(read(directory, [b]));
      yield* refused(read(directory, [a, b, back]));
      yield* refused(read(directory, [a, a, b]));
      yield* refused(read(directory, [a, { ...b, checks: a.checks }]));
      yield* refused(
        read(directory, [a, { ...b, checks: [quality, quality] }]),
      );
      yield* refused(
        read(directory, [
          a,
          { ...b, checks: [quality, { ...model, receipt: quality.receipt }] },
        ]),
      );
      const other = yield* Schema.decodeEffect(IntegratedInputs)({
        ...a.inputs,
        subject: {
          ...a.inputs.subject,
          candidate: {
            ...a.inputs.subject.candidate,
            source: { ...main, repositoryId: "foreign" },
          },
        },
      });
      yield* refused(read(directory, [{ inputs: other, checks: [] }, b]));
      yield* refused(
        read(directory, history, {
          history: Effect.succeed([{ ...a, checks: [] }, b]),
        }),
      );
      yield* refused(
        read(directory, history, {
          history: Effect.succeed([
            { ...a, checks: [{ ...quality, job: "optional-ci" }] },
            b,
          ]),
        }),
      );
      yield* refused(
        read(directory, history, {
          current: () => ({ ...snapshot, inputs: a.inputs }),
        }),
      );
      yield* refused(
        read(directory, history, {
          current: () => ({ ...snapshot, epoch: 0 }),
        }),
      );
      yield* refused(
        read(directory, history, {
          current: () => ({ ...snapshot, override: true }),
        }),
      );
      yield* refused(
        read(directory, history, {
          history: Effect.fail(PlanError.make({ phase: "grant" })),
        }),
      );
    }).pipe(Effect.scoped),
  ));

test("changed inputs cannot reuse passes even when the operator advances the history pin", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, merge } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const { subject, pair } = a.inputs;
      ok(pair);
      const other = sha("changed");
      for (const patch of [
        { plan: other },
        { subject: { ...subject, diff: other } },
        { subject: { ...subject, policy: other } },
        {
          subject: {
            ...subject,
            candidate: { ...subject.candidate, generation: 2 },
          },
        },
        ...[
          "commandDigest",
          "toolchainDigest",
          "runnerDigest",
          "policyDigest",
          "trustDigest",
        ].map((field) => ({ execution: { ...execution, [field]: other } })),
        { pair: { ...pair, cliDigest: other } },
        { pair: { ...pair, moduleDigest: other } },
        { pair: { ...pair, fingerprint: other } },
      ]) {
        const inputs = yield* Schema.decodeEffect(IntegratedInputs)({
          ...a.inputs,
          ...patch,
        });
        yield* refused(read(directory, [{ ...a, inputs }]));
      }
      const { snapshot } = yield* evidence([a]);
      for (const inputs of [
        { ...a.inputs, pair: { ...pair, head: second } },
        { ...a.inputs, plan: "not-a-digest" },
        {
          ...a.inputs,
          subject: {
            ...subject,
            candidate: {
              ...subject.candidate,
              source: { ...main, ref: "refs/heads/topic" },
            },
          },
        },
      ])
        yield* refused(
          read(directory, [a], { current: () => ({ ...snapshot, inputs }) }),
        );
    }).pipe(Effect.scoped),
  ));

test("only the current authenticated review set for the integrated subject counts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, merge } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const { snapshot, verified } = yield* evidence([a]);
      const { subject } = verified;
      for (const raw of [
        null,
        { approved: true },
        { ...verified, reviews: sha("other set") },
        { ...verified, subject: { ...subject, policy: sha("untrusted") } },
        {
          ...verified,
          subject: {
            ...subject,
            candidate: { ...subject.candidate, revision: second },
          },
        },
      ])
        yield* refused(
          read(directory, [a], { verifiedReviews: () => Effect.succeed(raw) }),
        );
      yield* refused(
        read(directory, [a], {
          verifiedReviews: () =>
            Effect.fail(PlanError.make({ phase: "verify" })),
        }),
      );
      let revoked = false;
      yield* refused(
        read(directory, [a], {
          current: () =>
            revoked ? { ...snapshot, epoch: snapshot.epoch + 1 } : snapshot,
          verifiedReviews: () =>
            Effect.sync(() => {
              revoked = true;
              return verified;
            }),
        }),
      );
      expect(revoked).toBe(true);
    }).pipe(Effect.scoped),
  ));

test.each(["worker", "cli", "manifest"] as const)(
  "re-read the archived %s before every stamp",
  (which) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { directory, merge } = yield* fixture;
        const a = yield* merge(baseline, first, green);
        const { pair } = a.inputs;
        ok(pair);
        const saved = yield* loadPair(directory, first, pair.fingerprint);
        const path = {
          cli: saved.cliPath,
          worker: saved.workerPath,
          manifest: saved.manifestPath,
        }[which];
        expect((yield* read(directory, [a])).status).toBe("stamped");
        chmodSync(path, 0o700);
        writeFileSync(
          path,
          which === "manifest"
            ? yield* Schema.encodeEffect(Schema.fromJsonString(SelfManifest))({
                ...pair,
                arch: "x64",
              })
            : "corrupt",
        );
        yield* refused(read(directory, [a]));
      }).pipe(Effect.scoped),
    ),
);

test("an amended verdict without new evidence and a wrong-architecture executable each block a stamp", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, merge } = yield* fixture;
      const red = yield* merge(baseline, first, {
        quality: "failed",
        "release-model": "passed",
      });
      const changed = red.checks.map((c) => ({
        ...c,
        result: "passed" as const,
      }));
      yield* refused(read(directory, [{ ...red, checks: changed }]));
      const mismatch = yield* merge(baseline, first, green, "x64");
      yield* refused(read(directory, [mismatch]));
    }).pipe(Effect.scoped),
  ));
