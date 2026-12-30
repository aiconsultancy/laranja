import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { Clock, Effect, Scheduler, Schema } from "effect";
import { TestClock } from "effect/testing";

import { hash } from "../../src/hosts/import-site.ts";
import {
  ManagedTestHistory,
  ManagedJUnitEvidence,
  finishManagedJUnit,
  ManagedRetry,
  retryManagedTest,
  reserveManagedTest,
} from "../../src/hosts/managed-runs.ts";
import { PlanError } from "../../src/preview-plan/index.ts";
import { common, pin, primary } from "../../tests/inputs-fixture.ts";
import { check, execution, setup, trees } from "../../tests/managed-fixture.ts";
import { database, open } from "../../tests/managed-run-fixture.ts";
import { sign } from "../../tests/site-fixture.ts";
import {
  url,
  selected,
  trackedAccess,
  binding,
  request,
  fixture,
  type Host,
} from "./managed-pipeline-fixture.ts";
import { PipelineBinding, readPipeline } from "./managed-pipeline.ts";

const decode = Schema.decodeUnknownEffect(ManagedTestHistory, {
  onExcessProperty: "error",
});

test("signed preview reader and service see the same redacted failed attempt after restart", () =>
  Effect.gen(function* () {
    const { db, signed, reader, host, users, run } = yield* fixture;
    for (const token of [reader, yield* signed("")]) {
      const response = yield* readPipeline(db, host, request(token));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(
        "same-origin",
      );
      const history = yield* decode(
        yield* Effect.promise<unknown>(() => response.json()),
      );
      expect<unknown>(history).toEqual({
        installationId: setup.installationId,
        serviceId: setup.serviceId,
        scope: pin.scope,
        changeId: pin.changeId,
        version: pin.version,
        generation: pin.generation,
        candidateId: pin.candidateId,
        head: pin.revision,
        advisory: true,
        test: {
          runId: run.id,
          originHead: pin.revision,
          required: true,
          status: "failed",
          durationMs: 412,
          match: "same-candidate",
        },
      });
    }
    expect(users).toEqual(["user:reader", "service:bot.access"]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([url, url + "/view"])(
  "refusal joins cancellation of an unread body at %s",
  (path) =>
    Effect.gen(function* () {
      const { db, reader, host, users } = yield* fixture;
      const execute = Effect.runPromiseWith(yield* Effect.context<never>());
      for (const aborted of [false, true]) {
        let closed = 0;
        const input = new Request(path, {
          method: "POST",
          headers: request(reader).headers,
          ...(aborted && { signal: AbortSignal.abort() }),
          body: new ReadableStream<Uint8Array>(
            {
              cancel() {
                return execute(
                  Effect.sync(() => {
                    closed++;
                  }).pipe(Effect.delay("5 millis")),
                );
              },
            },
            { highWaterMark: 0 },
          ),
        });
        expect((yield* Effect.flip(readPipeline(db, host, input))).phase).toBe(
          "grant",
        );
        expect(closed).toBe(1);
        expect(users).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("an invalid assertion, wrong service, crossed scope or stale candidate cannot open the history reader", () =>
  Effect.gen(function* () {
    const { db, signed, reader, host, users } = yield* fixture;
    for (const input of [
      new Request(url),
      request(reader + "x"),
      request(yield* signed("owner")),
      request(yield* signed("unknown")),
      request(reader, url + "?run=latest"),
      request(reader, "https://other.example.org/pipeline"),
      new Request(url, { method: "POST" }),
    ])
      expect((yield* Effect.flip(readPipeline(db, host, input))).phase).toBe(
        "grant",
      );
    const { destination, policy } = binding;
    for (const patch of [
      { destination: { ...destination, pin: { ...pin, generation: 2 } } },
      { destination: { ...destination, installationId: "other" } },
      { destination: { ...destination, serviceId: "other" } },
      {
        policy: {
          ...policy,
          changeScope: { ...pin.scope, projectId: "other" },
        },
      },
      { policy: { ...policy, audience: "b".repeat(64) } },
      { policy: { ...policy, grants: [] } },
    ]) {
      const current = () => ({ ...binding, ...patch });
      expect(
        (yield* Effect.flip(
          readPipeline(db, { ...host, current }, request(reader)),
        )).phase,
      ).toBe("grant");
    }
    expect(users).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  "expiry",
  "rewind",
  "abort",
  "moved",
  "policy",
  "reader",
  "supervisor",
] as const)(
  "a signed history read stops before disclosing a result after %s",
  (fault) => {
    const cancel = new AbortController();
    return Effect.gen(function* () {
      const { db, now, reader, host } = yield* fixture;
      const clock = yield* TestClock.make();
      yield* clock.setTime(now * 1000 + 500);
      const input = new Request(request(reader), { signal: cancel.signal });
      let current: unknown = binding;
      let active = true;
      let confirmed = false;
      const checked: Host = {
        ...host,
        current: () => current,
        permitted: (who, target) => active && host.permitted(who, target),
        reader(who) {
          const original = host.reader(who);
          return {
            ...original,
            read: (source) =>
              original
                .read(source)
                .pipe(
                  Effect.tap(() =>
                    fault === "expiry"
                      ? clock.setTime((now + 60) * 1000)
                      : fault === "rewind"
                        ? clock.setTime(now * 1000 + 499)
                        : Effect.void,
                  ),
                ),
            confirmedHistory(...args) {
              confirmed = true;
              if (fault === "reader") active = false;
              if (fault === "abort") cancel.abort();
              if (fault === "moved")
                current = {
                  ...binding,
                  setup: {
                    ...selected,
                    execution: {
                      ...selected.execution,
                      policyDigest: "7".repeat(64),
                    },
                  },
                };
              if (fault === "policy")
                current = {
                  ...binding,
                  policy: { ...binding.policy, members: [] },
                };
              return (
                original.confirmedHistory(...args) && fault !== "supervisor"
              );
            },
          };
        },
      };
      const refusal = yield* Effect.flip(
        readPipeline(db, checked, input).pipe(
          Effect.provideService(Clock.Clock, clock),
        ),
      );
      expect(refusal.phase).toBe("grant");
      expect(confirmed).toBe(fault !== "expiry" && fault !== "rewind");
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

test("matching history requires disclosure permission even when no run exists", () =>
  Effect.gen(function* () {
    const { db, reader, host, run } = yield* fixture;
    const empty = yield* open(yield* database);
    empty.exec("PRAGMA query_only=ON");
    const head = "f".repeat(40);
    const candidate = { ...pin, revision: head, changeId: "C-25" };
    const next = {
      ...binding,
      destination: { ...binding.destination, pin: candidate },
      setup: {
        ...selected,
        catalog: { ...selected.catalog, head },
        discovery: { ...selected.discovery, head },
        registration: {
          pin: candidate,
          contributions: [common, { ...primary, revision: head }],
        },
      },
    } satisfies typeof PipelineBinding.Encoded;
    let visible = false;
    let reads = 0;
    const restricted: Host = {
      ...host,
      current: () => next,
      canDiscloseHistory: (actor, target) =>
        visible &&
        host.canDiscloseHistory(actor, target) &&
        target.pin.revision === head,
      reader(who) {
        reads++;
        const source = host.reader(who);
        return {
          ...source,
          eligible: (setup, entry) => visible && source.eligible(setup, entry),
          confirmedHistory: (_, _key, chain) =>
            chain.run === null || chain.run.id === run.id,
        };
      },
    };
    for (const journal of [empty, db])
      expect(
        (yield* Effect.flip(readPipeline(journal, restricted, request(reader))))
          .phase,
      ).toBe("grant");
    expect(reads).toBe(0);
    visible = true;
    for (const journal of [empty, db]) {
      const result = yield* readPipeline(journal, restricted, request(reader));
      const history = yield* decode(
        yield* Effect.promise<unknown>(() => result.json()),
      );
      expect(history.test).toMatchObject(
        journal === db
          ? {
              status: "failed",
              match: "matching-inputs",
              originHead: pin.revision,
            }
          : { status: "held", reason: "unreserved" },
      );
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("an aborted Pipeline read interrupts and joins a pending source read", () => {
  const cancel = new AbortController();
  return Effect.gen(function* () {
    const { db, reader, host } = yield* fixture;
    let closed = false;
    const pending: Host = {
      ...host,
      reader: (who) => ({
        ...host.reader(who),
        read: () =>
          Effect.callback<never>(() => {
            cancel.abort();
            return Effect.delay(
              Effect.sync(() => {
                closed = true;
              }),
              "10 millis",
            );
          }),
      }),
    };
    const input = new Request(request(reader), { signal: cancel.signal });
    const error = yield* Effect.flip(
      readPipeline(db, pending, input).pipe(Effect.timeout("2 seconds")),
    );
    expect(error).toMatchObject({ phase: "grant" });
    expect(closed).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise);
});

test.each([
  "result",
  "store",
  "defect",
  "interruption",
  "construction",
  "selected error",
  "HTML attempt",
  "JSON attempt",
  "HTML origin",
  "JSON origin",
] as const)(
  "revoking one grant at the final handoff withholds the %s",
  (mode) =>
    Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const input = request(
        reader,
        mode.startsWith("HTML") ? url + "/view" : url,
      );
      const specific =
        mode.endsWith("attempt") ||
        mode.endsWith("origin") ||
        mode === "selected error";
      let disclose = true;
      let entered = false;
      const signal = input.signal;
      const remove = signal.removeEventListener.bind(signal);
      // Listener cleanup runs as the abort race joins, after the lookup.
      signal.removeEventListener = (
        ...args: Parameters<AbortSignal["removeEventListener"]>
      ) => {
        remove(...args);
        if (args[0] === "abort") disclose = false;
      };
      const changed: Host = {
        ...host,
        canDiscloseHistory: (who, destination) =>
          (specific || disclose) && host.canDiscloseHistory(who, destination),
        reader(who) {
          if (mode === "construction") {
            entered = true;
            throw new Error("private");
          }
          const source = host.reader(who);
          return {
            ...source,
            confirmedHistory(...args) {
              if (mode === "selected error") throw new Error("private");
              return source.confirmedHistory(...args);
            },
            eligible: (setup, entry) =>
              (disclose ||
                (!mode.endsWith("attempt") && mode !== "selected error")) &&
              source.eligible(setup, entry),
            authorizedHistory: (setup, key) =>
              (disclose || !mode.endsWith("origin")) &&
              source.authorizedHistory(setup, key),
            read(input) {
              entered = true;
              if (mode === "interruption") return Effect.interrupt;
              if (mode === "defect") throw new Error("private");
              if (mode === "store")
                return Effect.fail(PlanError.make({ phase: "store" }));
              return source.read(input);
            },
          };
        },
      };
      const error = yield* Effect.flip(readPipeline(db, changed, input));
      expect(entered).toBe(true);
      expect(disclose).toBe(false);
      expect(error.phase).toBe("grant");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("a reader interruption with continuing authority reveals no history-specific error", () =>
  Effect.gen(function* () {
    const { db, reader, host } = yield* fixture;
    const halted: Host = {
      ...host,
      reader: (who) => ({ ...host.reader(who), read: () => Effect.interrupt }),
    };
    expect(
      (yield* Effect.flip(readPipeline(db, halted, request(reader)))).phase,
    ).toBe("grant");
  }).pipe(Effect.scoped, Effect.runPromise));
test("the private Pipeline page shows the signed result only while both grants hold", () =>
  Effect.gen(function* () {
    const { db, reader, host, run } = yield* fixture;
    const view = url + "/view";
    const page = yield* readPipeline(db, host, request(reader, view));
    expect(page.headers.get("Content-Type")).toContain("text/html");
    expect(page.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(page.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "same-origin",
    );
    const html = yield* Effect.promise(() => page.text());
    for (const word of [
      "Failed",
      "412 ms",
      "Same candidate",
      pin.revision,
      run.id,
      pin.changeId,
    ])
      expect(html).toContain(word);
    for (const word of [
      "<script",
      "<form",
      "user:reader",
      reader,
      "registry.example.org",
      run.key.fingerprint,
      "Healthy",
    ])
      expect(html).not.toContain(word);
    for (const input of [
      new Request(view),
      request(reader, view + "?candidate=other"),
      request(reader + "x", view),
    ])
      expect((yield* Effect.flip(readPipeline(db, host, input))).phase).toBe(
        "grant",
      );
    for (const gate of ["permitted", "canDiscloseHistory"] as const) {
      let allowed = true;
      const revoked: Host = {
        ...host,
        [gate]: () => allowed,
        reader(who) {
          const source = host.reader(who);
          return {
            ...source,
            confirmedHistory(...args) {
              allowed = false;
              return source.confirmedHistory(...args);
            },
          };
        },
      };
      expect(
        (yield* Effect.flip(readPipeline(db, revoked, request(reader, view))))
          .phase,
      ).toBe("grant");
      expect(allowed).toBe(false);
    }
    const empty = yield* open(yield* database);
    empty.exec("PRAGMA query_only=ON");
    expect(
      (yield* Effect.flip(readPipeline(empty, host, request(reader, view))))
        .phase,
    ).toBe("grant");
  }).pipe(Effect.scoped, Effect.runPromise));

test("the earlier timeout needs an independent disclosure grant through delivery", () =>
  Effect.gen(function* () {
    const { host, reader } = yield* fixture;
    const db = yield* open(yield* database);
    const writer = {
      current: Effect.succeed(selected),
      read: trees(),
      eligible: () => true,
    };
    const first = yield* reserveManagedTest(db, writer);
    if (first.status !== "reserved")
      return yield* Effect.die("Missing first job");
    const timeout = yield* Schema.decodeEffect(ManagedRetry)({
      run: first.run,
      execution,
      operator: "user:private",
      reason: "timeout",
      worker: "stopped",
      durationMs: 30000,
      digest: "d".repeat(64),
    });
    const verifiedTimeout = (_: unknown, receipt: typeof ManagedRetry.Type) =>
      Schema.toEquivalence(ManagedRetry)(timeout, receipt);
    const { run } = yield* retryManagedTest(
      db,
      { ...writer, authorizedRetry: () => true, verifiedTimeout },
      timeout,
    );
    db.exec("PRAGMA query_only=ON");
    let visible = false;
    const selectedHost: Host = {
      ...host,
      reader(who) {
        const source = host.reader(who);
        return {
          ...source,
          verifiedTimeout,
          eligible: (_, entry) =>
            entry.action === "wait" && entry.run.id === run.id,
          canDiscloseTimeout: (_: unknown, receipt: typeof ManagedRetry.Type) =>
            visible && receipt.run.id === first.run.id,
          confirmedHistory: (_setup, _key, history) =>
            history.previous?.id === first.run.id && history.run?.id === run.id,
        };
      },
    };
    for (const address of [url, url + "/view"]) {
      const read = () =>
        readPipeline(db, selectedHost, request(reader, address));
      visible = false;
      expect((yield* Effect.flip(read())).phase).toBe("grant");
      visible = true;
      for (const missing of ["permission", "proof", "invalid"] as const) {
        const denied: Host = {
          ...selectedHost,
          reader(who) {
            const { canDiscloseTimeout, verifiedTimeout, ...source } =
              selectedHost.reader(who);
            if (!verifiedTimeout || !canDiscloseTimeout)
              throw new Error("Missing retry controls");
            if (missing === "permission") return { ...source, verifiedTimeout };
            if (missing === "proof") return { ...source, canDiscloseTimeout };
            return {
              ...source,
              canDiscloseTimeout,
              verifiedTimeout: () => false,
            };
          },
        };
        expect(
          (yield* Effect.flip(
            readPipeline(db, denied, request(reader, address)),
          )).phase,
        ).toBe("grant");
      }
      const response = yield* read();
      const text = yield* Effect.promise(() => response.text());
      expect(text).toContain(first.run.id);
      expect(text).toContain(run.id);
      expect(text).not.toContain("user:private");
      const input = request(reader, address);
      const signal = input.signal;
      const remove = signal.removeEventListener.bind(signal);
      signal.removeEventListener = (
        ...args: Parameters<AbortSignal["removeEventListener"]>
      ) => {
        remove(...args);
        if (args[0] === "abort") visible = false;
      };
      expect(
        (yield* Effect.flip(readPipeline(db, selectedHost, input))).phase,
      ).toBe("grant");
      expect(visible).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("a signed history read stops on expiry inside the final session check", () =>
  Effect.gen(function* () {
    const { db, now, reader, host } = yield* fixture;
    const source = yield* Clock.Clock;
    let at = now * 1000 + 500;
    const clock: Clock.Clock = {
      currentTimeMillis: Effect.sync(() => at),
      currentTimeMillisUnsafe: () => at,
      currentTimeNanos: source.currentTimeNanos,
      currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
      monotonicTimeNanos: source.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
      sleep: (duration) => source.sleep(duration),
    };
    let calls = 0;
    let expire = 0;
    const check = () =>
      readPipeline(
        db,
        {
          ...host,
          sessionCurrent: () => {
            if (++calls === expire) at = (now + 60) * 1000;
            return true;
          },
        },
        request(reader),
      ).pipe(Effect.provideService(Clock.Clock, clock));
    expect((yield* check()).status).toBe(200);
    expire = calls;
    expect(expire).toBeGreaterThan(0);
    calls = 0;
    expect((yield* Effect.flip(check())).phase).toBe("grant");
    expect(calls).toBe(expire);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([url, url + "/view"])(
  "clock failure on the first signed grant sample denies %s",
  (address) =>
    Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const source = yield* Clock.Clock;
      let checking = false;
      let samples = 0;
      let opened = false;
      const clock: Clock.Clock = {
        currentTimeMillis: source.currentTimeMillis,
        currentTimeMillisUnsafe: () => {
          if (checking) {
            samples++;
            throw new Error("clock unavailable");
          }
          return source.currentTimeMillisUnsafe();
        },
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        sleep: (duration) => source.sleep(duration),
      };
      const error = yield* Effect.flip(
        readPipeline(
          db,
          {
            ...host,
            permitted: (who, destination) => {
              checking = true;
              return host.permitted(who, destination);
            },
            reader: (who) => {
              opened = true;
              return host.reader(who);
            },
          },
          request(reader, address),
        ),
      ).pipe(Effect.provideService(Clock.Clock, clock));
      expect(samples).toBe(1);
      expect(opened).toBe(false);
      expect(error.phase).toBe("grant");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([url, url + "/view"])(
  "withdrawal between selection and opening the reader denies %s",
  (address) =>
    Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      let armed = false;
      let withdrawn = false;
      let opened = false;
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = () => {
        if (!armed || withdrawn || opened) return false;
        withdrawn = true;
        return true;
      };
      const error = yield* Effect.flip(
        readPipeline(
          db,
          {
            ...host,
            canDiscloseHistory: (who, destination) => {
              armed = true;
              return !withdrawn && host.canDiscloseHistory(who, destination);
            },
            reader: (who) => {
              opened = true;
              return host.reader(who);
            },
          },
          request(reader, address),
        ),
      ).pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
      expect(withdrawn).toBe(true);
      expect(opened).toBe(false);
      expect(error.phase).toBe("grant");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([url, url + "/view"])(
  "withdrawal before SQLite prevents the private lookup at %s",
  (address) =>
    Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      let armed = false;
      let withdrawn = false;
      let selected = false;
      const prepare = db.prepare.bind(db);
      db.prepare = (sql) => {
        if (sql.startsWith("SELECT entry")) selected = true;
        return prepare(sql);
      };
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = () => {
        if (!armed || withdrawn || selected) return false;
        withdrawn = true;
        return true;
      };
      const error = yield* Effect.flip(
        readPipeline(
          db,
          {
            ...host,
            reader: (who) => {
              const source = host.reader(who);
              return {
                ...source,
                authorizedHistory: (...args) => {
                  armed = true;
                  return !withdrawn && source.authorizedHistory(...args);
                },
              };
            },
          },
          request(reader, address),
        ),
      ).pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
      expect(withdrawn).toBe(true);
      expect(selected).toBe(false);
      expect(error.phase).toBe("grant");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([url, url + "/view"])(
  "fiber cancellation at the opening grant prevents reader construction at %s",
  (address) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      let checks = 0;
      let opened = false;
      const input = request(reader, address);
      const run = Effect.runPromiseExitWith(yield* Effect.context<never>());
      const read = readPipeline(
        db,
        {
          ...host,
          canDiscloseHistory(...args) {
            if (++checks === 2) controller.abort();
            return host.canDiscloseHistory(...args);
          },
          reader(who) {
            opened = true;
            return host.reader(who);
          },
        },
        input,
      );
      const exit = yield* Effect.promise(() =>
        run(read, { signal: controller.signal }),
      );
      expect(controller.signal.aborted).toBe(true);
      expect(input.signal.aborted).toBe(false);
      expect(opened).toBe(false);
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

for (const address of [url, url + "/view"]) {
  test.each([0, 1])(
    "fiber cancellation before SQL lookup with %i previous reads at " + address,
    (prior) => {
      const controller = new AbortController();
      return Effect.gen(function* () {
        const { db, reader, host } = yield* fixture;
        const input = request(reader, address);
        const run = Effect.runPromiseExitWith(yield* Effect.context<never>());
        let samples = 0;
        let queries = 0;
        const prepare = db.prepare.bind(db);
        db.prepare = (sql) => {
          if (sql.startsWith("SELECT entry")) queries++;
          return prepare(sql);
        };
        const read = readPipeline(
          db,
          {
            ...host,
            reader(who) {
              const source = host.reader(who);
              return {
                ...source,
                authorizedHistory(...args) {
                  if (++samples === (prior === 0 ? 2 : 4)) controller.abort();
                  return source.authorizedHistory(...args);
                },
              };
            },
          },
          input,
        );
        const exit = yield* Effect.promise(() =>
          run(read, { signal: controller.signal }),
        );
        expect(controller.signal.aborted).toBe(true);
        expect(input.signal.aborted).toBe(false);
        expect(queries).toBe(prior);
        expect(exit._tag).toBe("Failure");
      }).pipe(Effect.scoped, Effect.runPromise);
    },
  );
}

test("signed history retains the JUnit verifier receiver and withholds a withdrawn proof", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const writer = {
      current: Effect.succeed(setup),
      read: trees(),
      eligible: () => true,
      verifiedJUnit: () => false,
    };
    const first = yield* reserveManagedTest(db, writer);
    if (first.status !== "reserved") return yield* Effect.die("Missing job");
    const { run } = first;
    const bytes = readFileSync(
      new URL("../../tests/fixtures/junit-red.xml.raw", import.meta.url),
    );
    const exit = {
      run,
      execution,
      termination: "exited",
      exitCode: 1,
      durationMs: 507,
    };
    const proof = yield* Schema.decodeUnknownEffect(ManagedJUnitEvidence)({
      exit,
      path: check.report,
      digest: hash(bytes),
    });
    let live = true;
    let proofs = 0;
    const source: ReturnType<Host["reader"]> = {
      read: trees(),
      eligible: (_, entry) =>
        entry.action === "reuse" && entry.run.id === run.id,
      authorizedHistory: (_, key) => key?.fingerprint === run.key.fingerprint,
      confirmedHistory: (_, _key, chain) => chain.run?.id === run.id,
      verifiedJUnit(_, evidence) {
        proofs++;
        return (
          this === source &&
          live &&
          Schema.toEquivalence(ManagedJUnitEvidence)(proof, evidence)
        );
      },
    };
    yield* finishManagedJUnit(
      db,
      {
        ...writer,
        verifiedJUnit: (_, evidence) =>
          Schema.toEquivalence(ManagedJUnitEvidence)(proof, evidence),
      },
      { exit, path: check.report, bytes },
    );
    db.exec("PRAGMA query_only=ON");
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const token = yield* Effect.promise(() =>
      sign("reader", { iat: now, exp: now + 60 }),
    );
    const read = () =>
      readPipeline(
        db,
        {
          current: () => ({ ...binding, setup }),
          verify: trackedAccess,
          permitted: (who) => who === "user:reader",
          canDiscloseHistory: (who) => who === "user:reader",
          reader: () => source,
        },
        request(token),
      );
    const response = yield* read();
    const history = yield* decode(
      yield* Effect.promise<unknown>(() => response.json()),
    );
    expect(history.test).toMatchObject({
      status: "failed",
      durationMs: 507,
      runId: run.id,
    });
    live = false;
    expect((yield* Effect.flip(read())).phase).toBe("grant");
    live = true;
    const verified = proofs;
    expect(verified).toBeGreaterThan(0);
    let at = now * 1000 + 500;
    const base = yield* Clock.Clock;
    const clock: Clock.Clock = {
      currentTimeMillis: Effect.sync(() => at),
      currentTimeMillisUnsafe: () => at,
      currentTimeNanos: base.currentTimeNanos,
      currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
      monotonicTimeNanos: base.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
      sleep: (duration) => base.sleep(duration),
    };
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.startsWith("SELECT entry")) at = (now + 60) * 1000;
      return prepare(sql);
    };
    expect(
      (yield* Effect.flip(
        read().pipe(Effect.provideService(Clock.Clock, clock)),
      )).phase,
    ).toBe("grant");
    expect(at).toBe((now + 60) * 1000);
    expect(proofs).toBe(verified);
  }).pipe(Effect.scoped, Effect.runPromise));

for (const address of [url, url + "/view"]) {
  test.each(["source", "first probe", "second probe"] as const)(
    "withdrawal during %s prevents the next private read at " + address,
    (point) => {
      const controller = new AbortController();
      return Effect.gen(function* () {
        const { db, reader, host } = yield* fixture;
        const input = request(reader, address);
        const run = Effect.runPromiseExitWith(yield* Effect.context<never>());
        let opened = false;
        let sources = 0;
        let queries = 0;
        let live = true;
        const prepare = db.prepare.bind(db);
        db.prepare = (sql) => {
          if (sql.startsWith("SELECT entry")) queries++;
          if (
            sql === "PRAGMA fullfsync" &&
            point !== "source" &&
            queries === (point === "first probe" ? 0 : 1)
          )
            live = false;
          return prepare(sql);
        };
        const read = readPipeline(
          db,
          {
            ...host,
            canDiscloseHistory(...args) {
              if (opened && point === "source") controller.abort();
              return live && host.canDiscloseHistory(...args);
            },
            reader(who) {
              opened = true;
              const source = host.reader(who);
              return {
                ...source,
                read(input) {
                  sources++;
                  return source.read(input);
                },
              };
            },
          },
          input,
        );
        const exit = yield* Effect.promise(() =>
          run(read, { signal: controller.signal }),
        );
        expect(input.signal.aborted).toBe(false);
        if (point === "source") {
          expect(controller.signal.aborted).toBe(true);
          expect(sources).toBe(0);
        } else expect(live).toBe(false);
        expect(queries).toBe(point === "second probe" ? 1 : 0);
        expect(exit._tag).toBe("Failure");
      }).pipe(Effect.scoped, Effect.runPromise);
    },
  );
}
