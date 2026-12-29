import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { type Brand, Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { bundleDigest, hash } from "../../src/hosts/import-site.ts";
import {
  EntryIdentity,
  PlanError,
  RepositoryPath,
  type Snapshot,
} from "../../src/preview-plan/index.ts";
import {
  acceptExternal,
  loadExternal,
  IntakeError,
  ExternalReport,
  testedInputs,
  type ExternalBinding,
} from "./external-handover.ts";
import { identities } from "./identity-fixture.ts";
import { storage } from "./incident-fixture.ts";

type Has<T extends string, V extends Brand.Brand<T>> = V;
type Report = typeof ExternalReport.Type;
export type Contract = [
  Has<"ExternalCheckId", Report["checks"][number]["id"]>,
  Has<"ExternalWorkflowDigest", Report["workflow"]>,
  Has<"ExternalInputDigest", Report["testedInputs"]>,
  Has<"ExternalRunId", Report["run"]>,
  Has<"ExternalRunAttempt", Report["attempt"]>,
  Has<"ArtifactDigest", Report["artifactDigest"]>,
];
const scope = { organizationId: "studio", projectId: "shop" };
const source = {
  scope,
  provider: "github",
  connectionId: "app",
  repositoryId: "shop",
  ref: "refs/heads/feature",
} as const;
const pin = {
  source,
  scope,
  changeId: "C-24",
  version: 1,
  proposalDigest: hash("proposal"),
  generation: 1,
  candidateId: "resume",
  contributor: "writer",
  specification: "Resume on sign-in",
  root: "site",
  base: "a".repeat(40),
  revision: "b".repeat(40),
};
const primary = {
  source,
  base: pin.base,
  revision: pin.revision,
  paths: [pin.root] as const,
};
const shared = {
  ...primary,
  source: { ...source, repositoryId: "shared" },
  paths: ["shared"] as const,
};
const inputs = { pin, contributions: [primary, shared] as const };
const files = (revision: Snapshot["revision"], mode: string): Snapshot => ({
  revision,
  files: new Map(
    ["site/index.html", "shared/styles.css", "bun.lock"].map((path) => [
      RepositoryPath.make(path),
      {
        regular: true,
        entryIdentity: EntryIdentity.make(mode + " blob " + "d".repeat(40)),
      },
    ]),
  ),
});
const trees =
  (mode: string): Parameters<typeof testedInputs>[1] =>
  ({ source, base, revision }) =>
    Effect.succeed({
      source,
      base: files(base, "100644"),
      head: files(revision, source.repositoryId === "shared" ? mode : "100644"),
    });
const read = trees("100644");
const bundle = {
  html: btoa("<h1>welcome</h1>"),
  css: btoa("body { color: green }"),
};
const producer = "service:ci.access";
const fixture = Effect.fnUntraced(function* (db: Database) {
  const keys = yield* identities();
  const clock = yield* TestClock.make();
  const now = yield* Clock.currentTimeMillis;
  yield* clock.setTime(now);
  const verify = verifier(
    {
      [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
    },
    "tracked",
  );
  const run = {
    producer,
    workflow: hash("approved pipeline"),
    run: 814,
    attempt: 1,
    serviceId: "marketing",
    environment: "preview",
  } as const;
  const policy = {
    issuer: keys.issuer,
    audience: keys.audience,
    members: [{ principal: producer, team: "ci" }],
    grants: [],
    changeScope: scope,
  } as const;
  const binding = {
    ...run,
    inputs,
    mode: "external",
    previousTriggerDisabled: true,
    requiredChecks: ["lint", "unit"],
    policy,
  } satisfies typeof ExternalBinding.Encoded;
  const report = {
    ...run,
    pin,
    issuer: keys.issuer,
    audience: keys.audience,
    testedInputs: yield* testedInputs(inputs, read),
    artifactDigest: bundleDigest(
      Buffer.from(bundle.html, "base64"),
      Buffer.from(bundle.css, "base64"),
    ),
    checks: [
      { id: "lint", outcome: "passed" },
      { id: "unit", outcome: "passed" },
    ],
    result: "passed",
    passed: 118,
    failed: 0,
    skipped: 0,
  } satisfies typeof ExternalReport.Encoded;
  const store = storage(db);
  const token = yield* keys
    .token(producer)
    .pipe(Effect.provideService(Clock.Clock, clock));
  const other = yield* keys
    .token("service:other.access")
    .pipe(Effect.provideService(Clock.Clock, clock));
  const request = (assertion: string) =>
    new Request("https://coordinator.example.org", {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": assertion },
    });
  const host = {
    destination: {
      ...scope,
      environment: run.environment,
      serviceId: run.serviceId,
    },
    current: () => binding,
    verify,
    read,
    completed: () =>
      Effect.succeed({
        ...run,
        pin,
        issuer: keys.issuer,
        audience: keys.audience,
        testedInputs: report.testedInputs,
        artifactDigest: report.artifactDigest,
        checks: [
          { id: "lint", outcome: "passed" },
          { id: "unit", outcome: "passed" },
        ],
        result: "passed",
        passed: 118,
        failed: 0,
        skipped: 0,
      }),
  };
  const accept = (
    submitted: unknown = report,
    server: Parameters<typeof acceptExternal>[1] = host,
    upload: unknown = bundle,
    assertion = token,
    source: Parameters<typeof acceptExternal>[0] = store,
    time: Clock.Clock = clock,
  ) =>
    acceptExternal(source, server, request(assertion), submitted, upload).pipe(
      Effect.provideService(Clock.Clock, time),
    );
  const load = (
    server: Parameters<typeof loadExternal>[1] = host,
    source: Parameters<typeof loadExternal>[0] = store,
    assertion = token,
    time: Clock.Clock = clock,
  ) =>
    loadExternal(source, server, request(assertion)).pipe(
      Effect.provideService(Clock.Clock, time),
    );
  return {
    report,
    load,
    store,
    host,
    binding,
    accept,
    token,
    other,
    clock,
    now,
    keys,
  };
});

test("verify an external build once, replay after restart and retain a failed attempt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { report, store, accept, load, host, binding, token } =
        yield* fixture(db);
      const results = yield* Effect.all([accept(), accept()], {
        concurrency: 2,
      });
      const decoded = yield* Schema.decodeEffect(ExternalReport)(report);
      expect(results).toEqual([
        { report: decoded, extraBuilds: 0 },
        { report: decoded, extraBuilds: 0 },
      ]);
      expect(store.writes()).toBe(1);
      using reboot = Database.deserialize(db.serialize());
      const reopened = storage(reboot);
      expect(yield* load(host, reopened)).toEqual({
        report: decoded,
        bundle,
        extraBuilds: 0,
      });
      expect(yield* accept(report, host, bundle, token, reopened)).toEqual(
        results[0],
      );
      expect(reopened.writes()).toBe(0);
      const red = {
        ...report,
        attempt: 2,
        result: "failed",
        failed: 1,
        checks: [report.checks[0], { id: "unit", outcome: "failed" }],
      };
      const retry = {
        ...host,
        current: () => ({ ...binding, attempt: 2 }),
        completed: () => Effect.succeed(red),
      };
      const first = yield* accept(red, retry);
      expect(first.report.result).toBe("failed");
      expect(yield* accept(red, retry)).toEqual(first);
      expect((yield* Effect.flip(load(retry))).reason).toBe("mismatch");
      expect(
        store.kv
          .list({ prefix: "external-run:", limit: 3 })
          .map(([, value]) => value),
      ).toContainEqual({ version: 1, report: red, bundle: null });
      expect(store.writes()).toBe(2);
      const replacement = { ...report, attempt: 2 };
      const conflict = yield* Effect.flip(
        accept(replacement, {
          ...retry,
          completed: () => Effect.succeed(replacement),
        }),
      );
      expect(conflict.reason).toBe("conflict");
      expect(store.writes()).toBe(2);
      const codec = Schema.fromJsonString(ExternalReport);
      expect(
        yield* Schema.decodeEffect(codec)(
          yield* Schema.encodeEffect(codec)(results[0].report),
        ),
      ).toEqual(results[0].report);
    }).pipe(Effect.scoped),
  ));

test("reject substituted uploads, producers, tested trees, workflow and results", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { report, store, host, accept } = yield* fixture(db);
      for (const patch of [
        { workflow: hash("other") },
        { run: 815 },
        { attempt: 2 },
        { producer: "service:other.access" },
        { serviceId: "other" },
        { environment: "production" },
        { pin: { ...pin, generation: 2 } },
        { issuer: "https://other.cloudflareaccess.com" },
        { audience: "c".repeat(64) },
        { testedInputs: hash("fake inputs") },
        { artifactDigest: hash("fake bytes") },
        { passed: 0 },
        { checks: [] },
        { checks: [report.checks[0]] },
        { checks: [report.checks[0], report.checks[0]] },
        { checks: [...report.checks, { id: "extra", outcome: "passed" }] },
        { checks: [report.checks[0], { id: "unit", outcome: "failed" }] },
        { checks: [report.checks[0], { id: "unit", outcome: "skipped" }] },
        { checks: [report.checks[0], { id: "unknown", outcome: "passed" }] },
        { failed: 1 },
        { skipped: 1 },
        { passed: 1.2 },
        { result: "skipped" },
        { secret: "unexpected" },
      ]) {
        const submitted = { ...report, ...patch };
        expect(
          (yield* Effect.flip(
            accept(submitted, {
              ...host,
              completed: () => Effect.succeed(submitted),
            }),
          )).reason,
        ).toBe("mismatch");
      }
      expect(
        (yield* Effect.flip(accept({ ...report, passed: 1 }))).reason,
      ).toBe("mismatch");
      expect(
        (yield* Effect.flip(accept(report, { ...host, read: trees("100755") })))
          .reason,
      ).toBe("mismatch");
      for (const other of [
        { ...bundle, css: "" },
        { ...bundle, html: btoa("changed") },
        { ...bundle, html: "?!" },
        { ...bundle, command: "run" },
      ]) {
        expect((yield* Effect.flip(accept(report, host, other))).reason).toBe(
          "mismatch",
        );
      }
      for (const checks of [
        [report.checks[0]],
        [report.checks[0], { id: "unit", outcome: "failed" }],
      ]) {
        expect(
          (yield* Effect.flip(
            accept(report, {
              ...host,
              completed: () => Effect.succeed({ ...report, checks }),
            }),
          )).reason,
        ).toBe("mismatch");
      }
      expect(store.writes()).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("disable the old trigger and recheck admission at the transaction on every retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { binding, other, clock, now, accept, token, host, report, store } =
        yield* fixture(db);
      for (const patch of [
        { projectId: "other" },
        { serviceId: "other" },
        { environment: "production" },
      ]) {
        expect(
          (yield* Effect.flip(
            accept(report, {
              ...host,
              destination: { ...host.destination, ...patch },
            }),
          )).reason,
        ).toBe("denied");
      }
      const policy = binding.policy;
      const delayed = {
        ...clock,
        currentTimeMillisUnsafe: () =>
          db.inTransaction ? now + 3_600_000 : now,
      };
      expect(
        (yield* Effect.flip(
          accept(report, host, bundle, token, store, delayed),
        )).reason,
      ).toBe("denied");
      expect(
        (yield* Effect.flip(accept(report, host, bundle, other))).reason,
      ).toBe("denied");
      for (const patch of [
        { previousTriggerDisabled: false },
        { requiredChecks: ["lint", "lint"] },
        {
          policy: {
            ...policy,
            grants: [{ team: "ci", preview: "Developer", production: null }],
          },
        },
        { mode: "managed" },
        { policy: { ...policy, members: [] } },
        {
          policy: {
            ...policy,
            grants: [{ team: "ci", preview: "Admin", production: null }],
          },
        },
        {
          policy: {
            ...policy,
            grants: [{ team: "ci", preview: "Developer", production: "Admin" }],
          },
        },
        { policy: { ...policy, runner: producer } },
        { policy: { ...policy, verifiers: [producer] } },
        {
          policy: { ...policy, changeScope: { ...scope, projectId: "other" } },
        },
      ]) {
        const changed = { ...binding, ...patch };
        for (const current of [
          () => changed,
          () => (db.inTransaction ? changed : binding),
        ])
          expect(
            (yield* Effect.flip(accept(report, { ...host, current }))).reason,
          ).toBe("denied");
      }
      expect(store.writes()).toBe(0);
      yield* accept();
      expect(
        (yield* Effect.flip(
          accept(report, {
            ...host,
            current: () => ({ ...binding, previousTriggerDisabled: false }),
          }),
        )).reason,
      ).toBe("denied");
      expect(store.writes()).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("recover a lost acknowledgement and fail closed on damaged evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { report, host, token, store, accept, load } = yield* fixture(db);
      expect(
        yield* testedInputs(
          { ...inputs, contributions: [shared, primary] },
          read,
        ),
      ).toBe(report.testedInputs);
      const interrupted = {
        ...store,
        transactionSync: <T>(run: () => T) => {
          store.transactionSync(run);
          throw new Error("response lost");
        },
      };
      expect(
        (yield* Effect.flip(accept(report, host, bundle, token, interrupted)))
          .reason,
      ).toBe("unavailable");
      expect(store.writes()).toBe(1);
      using reboot = Database.deserialize(db.serialize());
      const reopened = storage(reboot);
      expect((yield* load(host, reopened)).bundle).toEqual(bundle);
      expect(
        (yield* accept(report, host, bundle, token, reopened)).report,
      ).toEqual(yield* Schema.decodeEffect(ExternalReport)(report));
      expect(reopened.writes()).toBe(0);
      reboot.run("UPDATE kv SET value='{}'");
      expect(
        (yield* Effect.flip(accept(report, host, bundle, token, reopened)))
          .reason,
      ).toBe("unavailable");
      expect(reopened.writes()).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("an outage cannot count as a report and rotating producer credentials cannot count a run twice", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const {
        report,
        host,
        token,
        other,
        store,
        accept,
        binding,
        keys,
        clock,
      } = yield* fixture(db);
      for (const request of [
        new Request("https://coordinator.example.org", {
          headers: { "Cf-Access-Jwt-Assertion": token },
        }),
        new Request("https://coordinator.example.org", { method: "POST" }),
      ])
        expect(
          (yield* Effect.flip(
            acceptExternal(store, host, request, report, bundle),
          )).reason,
        ).toBe("denied");
      for (const patch of [
        {
          current: () => {
            throw new Error("offline");
          },
        },
        { read: () => Effect.fail(PlanError.make({ phase: "tree" })) },
        {
          completed: () =>
            Effect.fail(IntakeError.make({ reason: "unavailable" })),
        },
      ])
        expect(
          (yield* Effect.flip(accept(report, { ...host, ...patch }))).reason,
        ).toBe("unavailable");
      expect(store.writes()).toBe(0);
      yield* accept();
      const fresh = yield* keys
        .token(report.producer, { jti: "fresh" })
        .pipe(Effect.provideService(Clock.Clock, clock));
      expect((yield* accept(report, host, bundle, fresh)).report.result).toBe(
        "passed",
      );
      expect(
        (yield* Effect.flip(
          accept(report, {
            ...host,
            completed: () =>
              Effect.fail(IntakeError.make({ reason: "unavailable" })),
          }),
        )).reason,
      ).toBe("unavailable");
      const producer = "service:other.access";
      const rotated = { ...report, producer };
      const policy = {
        ...binding.policy,
        members: [{ principal: producer, team: "ci" }],
      };
      const changed = {
        ...host,
        current: () => ({ ...binding, producer, policy }),
        completed: () => Effect.succeed(rotated),
      };
      expect(
        (yield* Effect.flip(accept(rotated, changed, bundle, token))).reason,
      ).toBe("denied");
      expect(
        (yield* Effect.flip(accept(rotated, changed, bundle, other))).reason,
      ).toBe("conflict");
      expect(store.writes()).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("compare valid reports check by check against the provider", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { report, host, store, accept } = yield* fixture(db);
      const [lint, unit] = report.checks;
      const red = {
        ...report,
        result: "failed",
        failed: 1,
        checks: [lint, { ...unit, outcome: "failed" }],
      };
      for (const [upload, record] of [
        [report, red],
        [red, { ...red, checks: [{ ...lint, outcome: "failed" }, unit] }],
        [report, { ...report, checks: [unit, lint] }],
        [
          { ...red, checks: [lint] },
          { ...red, checks: [lint] },
        ],
      ] as const) {
        expect(
          (yield* Effect.flip(
            accept(upload, {
              ...host,
              completed: () => Effect.succeed(record),
            }),
          )).reason,
        ).toBe("mismatch");
      }
      expect(store.writes()).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("never serve or repair missing, legacy, malformed or mismatched archives", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { report, store, accept, load } = yield* fixture(db);
    expect((yield* Effect.flip(load())).reason).toBe("unavailable");
    expect(store.writes()).toBe(0);
    yield* accept();
    const slot = store.kv.list({ prefix: "external-run:", limit: 1 })[0];
    ok(slot);
    const [address] = slot;
    const valid = { version: 1, report, bundle };
    for (const broken of [
      report,
      { version: 1, report },
      { ...valid, version: 2 },
      { ...valid, bundle: null },
      { ...valid, bundle: { ...bundle, html: btoa("changed") } },
      { ...valid, bundle: { ...bundle, css: null } },
      { ...valid, bundle: { ...bundle, css: "" } },
      { ...valid, bundle: { ...bundle, css: btoa("other") } },
      { ...valid, bundle: { ...bundle, html: bundle.html + "\n" } },
      { ...valid, bundle: { ...bundle, extra: true } },
      { ...valid, report: { ...report, artifactDigest: hash("foreign") } },
    ]) {
      store.transactionSync(() => store.kv.put(address, broken));
      const writes = store.writes();
      expect((yield* Effect.flip(load())).reason).toBe("unavailable");
      expect((yield* Effect.flip(accept())).reason).toBe("unavailable");
      expect(store.writes()).toBe(writes);
      expect(store.kv.get(address)).toEqual(broken);
    }
    store.transactionSync(() =>
      store.kv.put(address, {
        ...valid,
        report: { ...report, serviceId: "other" },
      }),
    );
    expect((yield* Effect.flip(load())).reason).toBe("conflict");
    expect((yield* Effect.flip(accept())).reason).toBe("conflict");
  }).pipe(Effect.scoped, Effect.runPromise));

test("archive recovery needs current independent proof, tested trees, service identity and trigger ownership", () =>
  Effect.gen(function* () {
    using db = new Database();
    const {
      report,
      store,
      accept,
      load,
      host,
      binding,
      other,
      clock,
      now,
      token,
    } = yield* fixture(db);
    yield* accept();
    expect((yield* Effect.flip(load(host, store, other))).reason).toBe(
      "denied",
    );
    for (const replacement of [
      { previousTriggerDisabled: false },
      { mode: "managed" },
      { policy: { ...binding.policy, members: [] } },
      {
        policy: {
          ...binding.policy,
          grants: [{ team: "ci", preview: "Admin", production: null }],
        },
      },
    ]) {
      const current = () =>
        db.inTransaction ? { ...binding, ...replacement } : binding;
      expect((yield* Effect.flip(load({ ...host, current }))).reason).toBe(
        "denied",
      );
    }
    for (const patch of [
      { destination: { ...host.destination, serviceId: "other" } },
      { destination: { ...host.destination, projectId: "other" } },
    ])
      expect((yield* Effect.flip(load({ ...host, ...patch }))).reason).toBe(
        "denied",
      );
    for (const patch of [
      { read: trees("100755") },
      {
        completed: () =>
          Effect.succeed({ ...report, workflow: hash("different") }),
      },
      {
        completed: () =>
          Effect.succeed({ ...report, artifactDigest: hash("different") }),
      },
      { completed: () => Effect.succeed({ ...report, passed: 1 }) },
      {
        completed: () =>
          Effect.fail(IntakeError.make({ reason: "unavailable" })),
      },
      {
        current: () => ({ ...binding, attempt: 2 }),
        completed: () => Effect.succeed({ ...report, attempt: 2 }),
      },
    ])
      yield* Effect.flip(load({ ...host, ...patch }));
    for (const time of [now - 1, now + 3600000]) {
      const delayed = { ...clock, currentTimeMillisUnsafe: () => time };
      expect(
        (yield* Effect.flip(load(host, store, token, delayed))).reason,
      ).toBe("denied");
    }
    expect(store.writes()).toBe(1);
    expect((yield* load()).bundle).toEqual(bundle);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a lost write or late withdrawal rolls back the entire archive and never releases bytes", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { report, store, accept, load, host, binding, token } =
      yield* fixture(db);
    const dropped = { ...store, kv: { ...store.kv, put: () => undefined } };
    expect(
      (yield* Effect.flip(accept(report, host, bundle, token, dropped))).reason,
    ).toBe("unavailable");
    const revoked = {
      ...host,
      current: () =>
        store.kv.list({ prefix: "external-run:", limit: 1 }).length
          ? { ...binding, previousTriggerDisabled: false }
          : binding,
    };
    expect((yield* Effect.flip(accept(report, revoked))).reason).toBe("denied");
    expect(store.kv.list({ prefix: "external-run:", limit: 1 })).toEqual([]);
    yield* accept();
    let available = true;
    const late = {
      ...store,
      kv: {
        ...store.kv,
        get(key: string) {
          const value = store.kv.get(key);
          available = false;
          return value;
        },
      },
    };
    const viewer = { ...host, current: () => (available ? binding : null) };
    expect((yield* Effect.flip(load(viewer, late))).reason).toBe("denied");
    expect(available).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([null, ""] as const)(
  "readback distinguishes absent CSS from an empty file (%p)",
  (css) =>
    Effect.gen(function* () {
      using db = new Database();
      const { accept, load, store, report, host } = yield* fixture(db);
      const html = Buffer.from(bundle.html, "base64");
      const passed = {
        ...report,
        artifactDigest: bundleDigest(
          html,
          css === null ? null : Buffer.from(css),
        ),
      };
      const approved = { ...host, completed: () => Effect.succeed(passed) };
      const upload = { ...bundle, css };
      yield* accept(passed, approved, upload);
      const reader = {
        transactionSync: store.transactionSync,
        kv: { get: (key: string) => store.kv.get(key) },
      };
      expect((yield* load(approved, reader)).bundle).toEqual(upload);
      expect(
        (yield* Effect.flip(
          accept(passed, approved, {
            ...upload,
            css: css === null ? "" : null,
          }),
        )).reason,
      ).toBe("mismatch");
      expect(store.writes()).toBe(1);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("incorrect submissions cannot trigger unnecessary provider and tree lookups during outages", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { report, host, accept, store } = yield* fixture(db);
    let lookups = 0;
    const provider = {
      ...host,
      completed: () => {
        lookups++;
        return Effect.fail(IntakeError.make({ reason: "unavailable" }));
      },
    };
    const trees = {
      ...host,
      read: () => {
        lookups++;
        return Effect.fail(PlanError.make({ phase: "tree" }));
      },
    };
    const wrongRun = yield* Effect.flip(
      accept({ ...report, run: report.run + 1 }, provider),
    );
    const wrongResults = yield* Effect.flip(
      accept({ ...report, passed: 1 }, trees),
    );
    expect([wrongRun.reason, wrongResults.reason]).toEqual([
      "mismatch",
      "mismatch",
    ]);
    expect(lookups).toBe(0);
    expect(store.writes()).toBe(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test("archive refuses oversized storage failures and destination changes while writing", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { report, host, accept, store, token } = yield* fixture(db);
    const failed = {
      ...store,
      kv: {
        ...store.kv,
        put: () => {
          throw new Error("storage limit");
        },
      },
    };
    expect(
      (yield* Effect.flip(accept(report, host, bundle, token, failed))).reason,
    ).toBe("unavailable");
    const moved = {
      ...host,
      get destination() {
        return store.kv.list({ prefix: "external-run:", limit: 1 }).length
          ? { ...host.destination, serviceId: "other" }
          : host.destination;
      },
    };
    expect((yield* Effect.flip(accept(report, moved))).reason).toBe("denied");
    expect(store.kv.list({ prefix: "external-run:", limit: 1 })).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("exactly two MiB round trip in SQLite but one additional decoded byte is refused", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { accept, load, store, report, host } = yield* fixture(db);
    const html = Buffer.alloc(1048576, 97);
    for (const n of [1048577, 1048576]) {
      const css = Buffer.alloc(n, 98);
      const submission = { ...report, artifactDigest: bundleDigest(html, css) };
      const expected = {
        html: html.toString("base64"),
        css: css.toString("base64"),
      };
      const current = { ...host, completed: () => Effect.succeed(submission) };
      const attempt = accept(submission, current, expected);
      if (n > 1048576) {
        expect((yield* Effect.flip(attempt)).reason).toBe("mismatch");
        expect(store.writes()).toBe(0);
      } else {
        yield* attempt;
        expect((yield* load(current)).bundle).toEqual(expected);
        expect(store.writes()).toBe(1);
      }
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("an unavailable destination fails both paths and provider argument mutation stays isolated", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { accept, load, store, report, host } = yield* fixture(db);
    const outage = {
      ...host,
      get destination(): never {
        throw new Error("offline");
      },
    };
    for (const task of [
      Effect.flip(accept(report, outage)),
      Effect.flip(load(outage)),
    ])
      expect((yield* task).reason).toBe("unavailable");
    expect(store.writes()).toBe(0);
    const server: Parameters<typeof acceptExternal>[1] = {
      ...host,
      completed(binding) {
        Object.assign(binding.inputs.pin, { candidateId: "foreign" });
        return host.completed();
      },
    };
    yield* accept(report, server);
    expect((yield* load(server)).report).toEqual(
      yield* Schema.decodeEffect(ExternalReport)(report),
    );
  }).pipe(Effect.scoped, Effect.runPromise));
