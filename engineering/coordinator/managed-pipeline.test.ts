import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  ManagedTestHistory,
  finishManagedTest,
  reserveManagedTest,
} from "../../src/hosts/managed-runs.ts";
import { pin } from "../../tests/inputs-fixture.ts";
import { setup, trees } from "../../tests/managed-fixture.ts";
import { database, open } from "../../tests/managed-run-fixture.ts";
import { policy, sign, trackedAccess } from "../../tests/site-fixture.ts";
import { PipelineBinding, readPipeline } from "./managed-pipeline.ts";

const origin = "https://preview.example.org";
const url = origin + "/pipeline";
const selected = {
  ...setup,
  catalog: {
    ...setup.catalog,
    test: { required: true, approved: [{ command: "unit", report: null }] },
  },
};
const binding = {
  destination: {
    origin,
    installationId: setup.installationId,
    serviceId: setup.serviceId,
    environment: "preview",
    pin,
  },
  policy: { ...policy, changeScope: pin.scope },
  setup: selected,
} satisfies typeof PipelineBinding.Encoded;
type Host = Parameters<typeof readPipeline>[1];
const request = (token: string, address = url) =>
  new Request(address, { headers: { "Cf-Access-Jwt-Assertion": token } });
const decode = Schema.decodeUnknownEffect(ManagedTestHistory, {
  onExcessProperty: "error",
});

const fixture = Effect.gen(function* () {
  const file = yield* database;
  const run = yield* Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* open(file);
      const host = {
        current: Effect.succeed(selected),
        read: trees(),
        eligible: () => true,
      };
      const first = yield* reserveManagedTest(writer, host);
      if (first.status !== "reserved")
        return yield* Effect.die("Missing reservation");
      const { run } = first;
      yield* finishManagedTest(writer, host, {
        run,
        result: {
          key: run.key,
          head: run.pin.revision,
          result: "failed",
          durationMs: 412,
        },
      });
      return run;
    }),
  );
  const db = yield* open(file);
  db.exec("PRAGMA query_only=ON");
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const claims = { iat: now, exp: now + 60 };
  const signed = (id: string) => Effect.promise(() => sign(id, claims));
  const reader = yield* signed("reader");
  const users: string[] = [];
  const host: Host = {
    current: () => binding,
    verify: trackedAccess,
    permitted: (who, target) =>
      (who === "user:reader" || who === "service:bot.access") &&
      target.serviceId === binding.destination.serviceId &&
      target.installationId === binding.destination.installationId,
    reader: (who) => {
      users.push(who);
      return {
        read: trees(),
        eligible: (_, entry) =>
          entry.action === "reuse" &&
          entry.run.id === run.id &&
          entry.result.durationMs === 412 &&
          entry.result.result === "failed",
        authorizedHistory: (_, key) => key?.fingerprint === run.key.fingerprint,
        confirmedHistory: (_, _key, chain) =>
          chain.run?.id === run.id &&
          chain.previous === null &&
          chain.result?.result === "failed",
      };
    },
  };
  return { db, now, signed, reader, users, host, run };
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
      yield* clock.setTime(now * 1000);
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
                        ? clock.setTime(now * 1000 - 1)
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
