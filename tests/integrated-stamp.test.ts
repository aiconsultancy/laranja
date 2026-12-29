import { expect, test } from "bun:test";
import { deepStrictEqual, ok } from "node:assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Brand, Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import {
  IntegratedInputs,
  IntegratedMain,
  MainFailure,
  MainHistory,
  MainIncident,
  MainPin,
  inspectIntegratedMain,
  inspectMainIncident,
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
          source: main,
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

const refused = Effect.fnUntraced(function* (
  attempt: Effect.Effect<
    Effect.Success<typeof inspectIntegratedMain | typeof inspectMainIncident>,
    PlanError | Schema.SchemaError
  >,
) {
  expect(yield* Effect.flip(attempt)).toMatchObject({ phase: "evidence" });
});

test("red main carries open failures across missing, skipped and repeated checks until the exact green revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { compiled, merge, read } = yield* fixture;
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
      deepStrictEqual(yield* read([a]), {
        ...held,
        revision: first,
        unresolved: [open],
        missingPair: true,
      });
      deepStrictEqual(yield* read([a, b]), {
        ...held,
        revision: second,
        unresolved: both,
      });
      deepStrictEqual(yield* read([a, b, c]), {
        ...held,
        revision: third,
        unresolved: both,
      });
      const history = [a, b, c, d] as const;
      const { snapshot } = yield* evidence(history);
      const json = Schema.encodeEffect(Schema.fromJsonString(IntegratedInputs));
      const encoded = yield* Schema.encodeEffect(
        Schema.fromJsonString(MainHistory),
      )(history);
      const key = sha(
        "laranja/integrated/inputs/v1\0" + (yield* json(d.inputs)),
      );
      expect(snapshot.history).toBe(
        MainPin.fields.history.make(
          sha("laranja/integrated/history/v1\0" + encoded),
        ),
      );
      expect(d.checks[0]).toMatchObject({
        inputs: key,
        receipt: sha(
          ["laranja/integrated/check/v1", "quality", key, "passed"].join("\0"),
        ),
      });
      const stamp = yield* read(history);
      deepStrictEqual(stamp, {
        status: "stamped",
        advisory: true,
        ...snapshot,
        checks: d.checks,
      });
      expect(yield* read(history)).toEqual(stamp);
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
        (yield* read(history, {
          current: () => ({ ...snapshot, reviews: null }),
        })).status,
      ).toBe("held");
    }).pipe(Effect.scoped),
  ));

test("earlier green checks cannot fill a later gap or discharge the wrong failure", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { merge, read } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const b = yield* merge(first, second, {
        quality: "failed",
        "release-model": "failed",
      });
      const c = yield* merge(second, third, { quality: "passed" });
      expect(yield* read([a, b, c])).toMatchObject({
        status: "held",
        revision: third,
        unresolved: [{ job: "release-model", since: second }],
        incomplete: ["release-model"],
      });
      expect(yield* read([a, { ...b, checks: [] }])).toMatchObject({
        status: "held",
        unresolved: [],
        incomplete: ["quality", "release-model"],
      });
    }).pipe(Effect.scoped),
  ));

test("the pinned first-parent history rejects gaps, rewinds, foreign rows and conflicting receipts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { merge, read } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const b = yield* merge(first, second, green);
      const back = yield* merge(second, baseline, green);
      const [quality, model] = b.checks;
      ok(quality && model);
      const history = [a, b] as const;
      const { snapshot } = yield* evidence(history);
      yield* refused(read([b]));
      yield* refused(read([a, b, back]));
      yield* refused(read([a, a, b]));
      yield* refused(read([a, { ...b, checks: a.checks }]));
      yield* refused(read([a, { ...b, checks: [quality, quality] }]));
      yield* refused(
        read([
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
      yield* refused(read([{ inputs: other, checks: [] }, b]));
      yield* refused(
        read(history, {
          history: Effect.succeed([{ ...a, checks: [] }, b]),
        }),
      );
      yield* refused(
        read(history, {
          history: Effect.succeed([
            { ...a, checks: [{ ...quality, job: "optional-ci" }] },
            b,
          ]),
        }),
      );
      yield* refused(
        read(history, {
          current: () => ({ ...snapshot, inputs: a.inputs }),
        }),
      );
      yield* refused(
        read(history, {
          current: () => ({ ...snapshot, epoch: 0 }),
        }),
      );
      yield* refused(
        read(history, {
          current: () => ({ ...snapshot, override: true }),
        }),
      );
      yield* refused(
        read(history, {
          history: Effect.fail(PlanError.make({ phase: "grant" })),
        }),
      );
    }).pipe(Effect.scoped),
  ));

test("changed inputs cannot reuse passes even when the operator advances the history pin", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { merge, read } = yield* fixture;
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
        yield* refused(read([{ ...a, inputs }]));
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
        {
          ...a.inputs,
          subject: {
            ...subject,
            candidate: { ...subject.candidate, root: "apps/web" },
          },
        },
      ]) {
        expect(Schema.decodeOption(IntegratedInputs)(inputs)._tag).toBe("None");
        yield* refused(read([a], { current: () => ({ ...snapshot, inputs }) }));
      }
    }).pipe(Effect.scoped),
  ));

test("only the current authenticated review set for the integrated subject counts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { merge, read } = yield* fixture;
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
          read([a], { verifiedReviews: () => Effect.succeed(raw) }),
        );
      yield* refused(
        read([a], {
          verifiedReviews: () =>
            Effect.fail(PlanError.make({ phase: "verify" })),
        }),
      );
      let revoked = false;
      yield* refused(
        read([a], {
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
        const { directory, merge, read } = yield* fixture;
        const a = yield* merge(baseline, first, green);
        const { pair } = a.inputs;
        ok(pair);
        const saved = yield* loadPair(directory, first, pair.fingerprint);
        const path = {
          cli: saved.cliPath,
          worker: saved.workerPath,
          manifest: saved.manifestPath,
        }[which];
        expect((yield* read([a])).status).toBe("stamped");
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
        yield* refused(read([a]));
      }).pipe(Effect.scoped),
    ),
);

test("an amended verdict without new evidence and a wrong-architecture executable each block a stamp", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { merge, read } = yield* fixture;
      const red = yield* merge(baseline, first, {
        quality: "failed",
        "release-model": "passed",
      });
      const changed = red.checks.map((c) => ({
        ...c,
        result: "passed" as const,
      }));
      yield* refused(read([{ ...red, checks: changed }]));
      const mismatch = yield* merge(baseline, first, green, "x64");
      yield* refused(read([mismatch]));
    }).pipe(Effect.scoped),
  ));

test("green checks and a consistent cache cannot authenticate unrelated build outputs", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, merge, read, compiled } = yield* fixture;
      const original = yield* merge(baseline, first, green);
      const { pair } = original.inputs;
      ok(pair);
      const saved = yield* loadPair(directory, first, pair.fingerprint);
      const worker = Buffer.from("unrelated worker");
      const cli = Buffer.from(saved.cli);
      cli[63] = 1;
      const replacement = yield* Schema.decodeEffect(SelfManifest)({
        ...pair,
        moduleDigest: sha(worker),
        cliDigest: sha(cli),
      });
      writeFileSync(join(directory, replacement.moduleDigest + ".mjs"), worker);
      writeFileSync(join(directory, replacement.cliDigest + ".cli"), cli, {
        mode: 0o500,
      });
      chmodSync(saved.manifestPath, 0o600);
      writeFileSync(
        saved.manifestPath,
        yield* Schema.encodeEffect(Schema.fromJsonString(SelfManifest))(
          replacement,
        ),
      );
      const cached = yield* merge(baseline, first, green);
      expect(cached.inputs.pair).toEqual(replacement);
      expect(compiled).toHaveLength(1);
      yield* refused(read([cached]));
    }).pipe(Effect.scoped),
  ));

test("the builder receipt covers the review subject, expected inputs and both outputs", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { merge, read } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const { subject, pair } = a.inputs;
      ok(pair);
      for (const raw of [
        null,
        { subject, pair, approved: true },
        { subject: { ...subject, policy: sha("other") }, pair },
        ...[
          { head: second },
          { fingerprint: sha("foreign inputs") },
          { moduleDigest: sha("other worker") },
          { cliDigest: sha("other cli") },
          { arch: "x64" },
          { profile: "coordinator" },
        ].map((patch) => ({ subject, pair: { ...pair, ...patch } })),
      ])
        yield* refused(read([a], { verifiedBuild: () => Effect.succeed(raw) }));
      yield* refused(
        read([a], {
          verifiedBuild: () => Effect.fail(PlanError.make({ phase: "verify" })),
        }),
      );
    }).pipe(Effect.scoped),
  ));

test("authority is rechecked after loading the pair under the build lock and on a hold", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { directory, merge, read } = yield* fixture;
      const a = yield* merge(baseline, first, green);
      const { snapshot, verified } = yield* evidence([a]);
      const { pair } = a.inputs;
      ok(pair);
      const lock = join(directory, pair.fingerprint + ".json.lock");
      mkdirSync(lock);
      yield* refused(read([a]));
      expect(existsSync(lock)).toBe(true);
      rmdirSync(lock);
      const tracer = yield* Effect.tracer;
      let reviewed = false;
      let revoked = false;
      let rechecked = false;
      yield* refused(
        read([a], {
          current() {
            if (!revoked) return snapshot;
            rechecked = true;
            return { ...snapshot, epoch: snapshot.epoch + 1 };
          },
          verifiedReviews: () =>
            Effect.sync(() => {
              reviewed = true;
              return verified;
            }),
        }).pipe(
          Effect.withTracer({
            span(options) {
              if (options.name === "self.load" && reviewed && existsSync(lock))
                revoked = true;
              return tracer.span(options);
            },
          }),
        ),
      );
      expect(rechecked).toBe(true);
      expect(existsSync(lock)).toBe(false);

      const b = yield* merge(first, second, { quality: "skipped" }, false);
      const held = (yield* evidence([a, b])).snapshot;
      let withdrawn = false;
      yield* refused(
        read([a, b], {
          current: () => (withdrawn ? null : held),
          history: Effect.sync(() => {
            withdrawn = true;
            return [a, b];
          }),
        }),
      );
      expect(withdrawn).toBe(true);
    }).pipe(Effect.scoped),
  ));

const incidentFixture = Effect.gen(function* () {
  const { directory, merge, operator } = yield* fixture;
  const red = yield* merge(
    baseline,
    first,
    { quality: "failed", "release-model": "skipped" },
    false,
  );
  const again = yield* merge(first, second, {
    quality: "failed",
    "release-model": "passed",
  });
  const unrelated = yield* merge(second, third, green, "arm64", "C-25");
  const fixed = yield* merge(third, final, green, "arm64", "C-26");
  const original = red.checks[0];
  ok(original);
  const opening = yield* Schema.decodeEffect(MainFailure)({
    source: main,
    serviceId: "gateway",
    production: { generation: 7, artifactDigest: sha("healthy release") },
    owner: "user:oncall",
    receipt: original.receipt,
    selectedBy: ["src/hosts/gateway.ts", "bun.lock"],
  });
  const history = [red, again, unrelated, fixed] as const;
  const { snapshot } = yield* evidence(history);
  const correction = {
    receipt: opening.receipt,
    serviceId: opening.serviceId,
    history: snapshot.history,
    reviews: snapshot.reviews,
  };
  const verified = { opening, correction };
  const inspect = Effect.fnUntraced(function* (
    rows: typeof MainHistory.Type,
    records: Partial<typeof MainIncident.Service> = {},
    changes: Partial<Host> = {},
  ) {
    return yield* inspectMainIncident.pipe(
      Effect.provideService(IntegratedMain, yield* operator(rows, changes)),
      Effect.provideService(MainIncident, {
        current: () => opening,
        verified: (service, receipt) =>
          Effect.succeed(
            service === opening.serviceId && receipt === opening.receipt
              ? { opening, correction: null }
              : null,
          ),
        ...records,
      }),
    );
  });
  return {
    directory,
    original,
    history,
    opening,
    verified,
    inspect,
    snapshot,
    merge,
  };
});

test("one main incident retains its first check, work, owner and healthy production until a reviewed fix", () =>
  Effect.gen(function* () {
    const { original, history, opening, verified, inspect, snapshot } =
      yield* incidentFixture;
    const [red, again, unrelated] = history;
    const stable = {
      advisory: true,
      opening,
      failure: original,
      affected: {
        changeId: pin.changeId,
        candidateId: pin.candidateId,
        version: pin.version,
        generation: pin.generation,
        revision: first,
      },
    };
    for (const rows of [
      [red],
      [red, again],
      [red, again, unrelated],
      history,
    ] as const) {
      const current = yield* inspect(rows);
      expect(current).toMatchObject({
        ...stable,
        status: "open",
        requiredBase: rows.at(-1)?.inputs.subject.candidate.revision,
        ifStale: "update-branch-and-review",
        retry: { job: "quality", reason: "verify-fix-on-new-reviewed-inputs" },
      });
      expect(current).not.toHaveProperty("stamp");
    }
    const reviewed = { verified: () => Effect.succeed(verified) };
    const corrected = yield* inspect(history, reviewed);
    expect(corrected).toMatchObject({
      ...stable,
      status: "corrected",
      stamp: { ...snapshot, status: "stamped" },
    });
    expect(yield* inspect(history, reviewed)).toEqual(corrected);
    expect(yield* Schema.encodeEffect(MainFailure)(opening)).toEqual(opening);
  }).pipe(Effect.scoped, Effect.runPromise));

test("earlier pending jobs cannot displace an opening when their failures arrive late", () =>
  Effect.gen(function* () {
    const { history, opening, inspect } = yield* incidentFixture;
    const [red, again, unrelated] = history;
    const second = again.checks[0];
    ok(second);
    const later = { ...opening, receipt: second.receipt };
    const records = {
      current: () => later,
      verified: () => Effect.succeed({ opening: later, correction: null }),
    };
    yield* refused(
      inspect([{ ...red, checks: [] }, again, unrelated], records),
    );
    yield* refused(
      inspect([{ ...red, checks: red.checks.slice(0, 1) }, again]),
    );
    yield* refused(inspect(history, records));
    expect((yield* inspect(history)).opening).toEqual(opening);
    expect((yield* inspect([red, { ...again, checks: [] }])).opening).toEqual(
      opening,
    );
  }).pipe(Effect.scoped, Effect.runPromise));

test("an incident cannot move to another service, failure, repository, owner or production release", () =>
  Effect.gen(function* () {
    const { history, opening, verified, inspect } = yield* incidentFixture;
    const [red, again] = history;
    const repeated = again.checks[0];
    ok(repeated);
    for (const patch of [
      { source: { ...main, repositoryId: "foreign" } },
      { receipt: repeated.receipt },
      { serviceId: "another" },
      { owner: "user:another" },
      {
        production: {
          ...opening.production,
          artifactDigest: sha("other release"),
        },
      },
      { production: { ...opening.production, generation: 8 } },
      { selectedBy: ["unrelated.ts"] },
      { selectedBy: ["../outside"] },
      { selectedBy: [] },
      { selectedBy: ["bun.lock", "bun.lock"] },
      { approved: true },
    ]) {
      const changed = { ...opening, ...patch };
      yield* refused(inspect([red, again], { current: () => changed }));
      yield* refused(
        inspect(history, {
          verified: () => Effect.succeed({ ...verified, opening: changed }),
        }),
      );
    }
    // Even two matching records cannot replace the original failing job.
    for (const changed of [
      { ...opening, receipt: repeated.receipt },
      { ...opening, source: { ...main, repositoryId: "other" } },
    ])
      yield* refused(
        inspect([red, again], {
          current: () => changed,
          verified: () =>
            Effect.succeed({ opening: changed, correction: null }),
        }),
      );
  }).pipe(Effect.scoped, Effect.runPromise));

test("a stale correction, incomplete stamp or authority change cannot resolve the incident", () =>
  Effect.gen(function* () {
    const { history, opening, verified, inspect, snapshot } =
      yield* incidentFixture;
    const [red, again, unrelated] = history;
    const previous = (yield* evidence([red, again, unrelated])).snapshot;
    const proof = { verified: () => Effect.succeed(verified) };
    for (const patch of [
      { receipt: sha("another failure") },
      { serviceId: "other" },
      { history: previous.history },
      { reviews: previous.reviews },
    ]) {
      const changed = {
        opening,
        correction: { ...verified.correction, ...patch },
      };
      let builds = 0;
      yield* refused(
        inspect(
          history,
          { verified: () => Effect.succeed(changed) },
          {
            verifiedBuild: () => Effect.sync(() => ++builds),
          },
        ),
      );
      expect(builds).toBe(0);
    }
    for (const changes of [
      { current: () => ({ ...snapshot, reviews: null }) },
      { verifiedReviews: () => Effect.succeed(null) },
      { verifiedBuild: () => Effect.succeed(null) },
      { history: Effect.succeed([red, again, unrelated]) },
    ])
      yield* refused(inspect(history, proof, changes));
    for (const target of ["main", "production"]) {
      let changed = false;
      const attempt = inspect(
        history,
        {
          current: () => (changed && target === "production" ? null : opening),
          verified: () =>
            Effect.sync(() => {
              changed = true;
              return verified;
            }),
        },
        {
          current: () =>
            changed && target === "main"
              ? { ...snapshot, epoch: snapshot.epoch + 1 }
              : snapshot,
        },
      );
      yield* refused(attempt);
      expect(changed).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("the archive is checked after the incident evidence lookup", () =>
  Effect.gen(function* () {
    const { directory, history, verified, inspect, snapshot } =
      yield* incidentFixture;
    const pair = snapshot.inputs.pair;
    ok(pair);
    const saved = yield* loadPair(directory, final, pair.fingerprint);
    let read = false;
    yield* refused(
      inspect(history, {
        verified: () =>
          Effect.sync(() => {
            chmodSync(saved.workerPath, 0o600);
            writeFileSync(saved.workerPath, "changed");
            read = true;
            return verified;
          }),
      }),
    );
    expect(read).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an unrelated green integration needs no stamp lookups to keep the incident visible", () =>
  Effect.gen(function* () {
    const { history, opening, inspect } = yield* incidentFixture;
    const [red, again, unrelated] = history;
    const unavailable = () => Effect.die("unexpected stamp lookup");
    const result = yield* inspect(
      [red, again, unrelated],
      {},
      {
        verifiedBuild: unavailable,
        verifiedReviews: unavailable,
      },
    );
    expect(result).toMatchObject({
      status: "open",
      opening,
      requiredBase: third,
    });
    expect(result).not.toHaveProperty("stamp");
    for (const target of ["main", "production"]) {
      let changed = false;
      const { snapshot } = yield* evidence(history);
      yield* refused(
        inspect(
          history,
          {
            current: () =>
              changed && target === "production" ? null : opening,
            verified: () =>
              Effect.sync(() => {
                changed = true;
                return { opening, correction: null };
              }),
          },
          {
            current: () => (changed && target === "main" ? null : snapshot),
          },
        ),
      );
      expect(changed).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("the next episode starts at the direct child of the preserved correction", () =>
  Effect.gen(function* () {
    const { history, opening, verified, inspect, merge } =
      yield* incidentFixture;
    const closed = yield* inspect(history, {
      verified: () => Effect.succeed(verified),
    });
    ok(closed.status === "corrected");
    const child = yield* merge(
      final,
      Revision.make("f".repeat(40)),
      { quality: "failed", "release-model": "skipped" },
      false,
    );
    const failed = child.checks[0];
    ok(failed);
    const { snapshot } = yield* evidence([child]);
    const current = () => ({
      ...snapshot,
      baseline: final,
      epoch: closed.stamp.epoch + 1,
    });
    yield* refused(inspect([child], {}, { current }));
    const fresh = { ...opening, receipt: failed.receipt };
    const result = yield* inspect(
      [child],
      {
        current: () => fresh,
        verified: () => Effect.succeed({ opening: fresh, correction: null }),
      },
      { current },
    );
    expect(result).toMatchObject({
      status: "open",
      opening: fresh,
      failure: failed,
    });
    expect(closed.opening).toEqual(opening);
    expect(closed.stamp.history).toBe(verified.correction.history);
  }).pipe(Effect.scoped, Effect.runPromise));
