import type { Database } from "bun:sqlite";
import { expect } from "bun:test";

import { Clock, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { Scope } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import {
  ingestFailure,
  type Registration,
  type Sample,
  type Subject,
} from "./incident-journal.ts";
import { human, observer, runner } from "./signed-fixture.ts";

export const owner = Scope.make("studio/shop/production");
export const r42 = {
  scope: {
    organizationId: "studio",
    projectId: "shop",
    environment: "production",
    serviceId: "storefront",
    operation: "deploy-r42",
  },
  release: { generation: 42, artifactDigest: hash("R42") },
} satisfies typeof Subject.Encoded;
export const route = {
  id: hash("probe-1"),
  role: "candidate",
  at: 100,
  signal: {
    kind: "route",
    route: "candidate",
    status: 503,
    outcome: "unknown",
  },
} satisfies typeof Sample.Encoded;
const json = Schema.fromJsonString(Schema.Unknown);
const parse = Schema.decodeOption(json);
const encode = Schema.encodeOption(json);

// Match the coordinator's synchronous SQLite KV boundary, with a second
// database instance for restart and a write counter to detect replay writes.
export function storage(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  const read = db.query<{ value: string }, [string]>(
    "SELECT value FROM kv WHERE key=?",
  );
  return {
    kv: {
      get(key: string) {
        const row = read.get(key);
        return row ? Option.getOrNull(parse(row.value)) : undefined;
      },
      put(key: string, value: unknown) {
        expect(db.inTransaction).toBe(true);
        db.run("INSERT OR REPLACE INTO kv VALUES (?, ?)", [
          key,
          Option.getOrNull(encode(value)),
        ]);
      },
    },
    transactionSync: <T>(run: () => T) => db.transaction(run)(),
    writes: () =>
      db.query<{ count: number }, []>("SELECT total_changes() AS count").get()
        ?.count,
  };
}

export const signed = Effect.fnUntraced(function* (db: Database) {
  const keys = yield* identities();
  const token = yield* keys.token(observer);
  const replacement = "service:replacement.access";
  const successor = yield* keys.token(replacement);
  const impostor = yield* identities();
  const refused = [
    "",
    yield* impostor.token(observer),
    yield* keys.token(human),
    yield* keys.token(runner),
    yield* keys.token(observer, { aud: ["b".repeat(64)] }),
  ];
  const verify = verifier({
    [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
  });
  const now = yield* Clock.currentTimeMillis;
  const clock = yield* TestClock.make();
  yield* clock.setTime(now);
  const { organizationId, projectId, serviceId, operation } = r42.scope;
  const target = {
    scope: owner,
    operation,
    generation: r42.release.generation,
    plan: {
      kind: "static",
      id: hash("plan"),
      evidence: hash("evidence"),
      release: r42.release.artifactDigest,
    },
  } as const;
  const rules = {
    scope: owner,
    observer,
    policy: {
      issuer: keys.issuer,
      audience: keys.audience,
      runner,
      changeScope: { organizationId, projectId },
      members: [],
      grants: [],
    },
    expiries: [observer, human, runner].map((principal) => ({
      principal,
      expires: now + 7_200_000,
    })),
    revoked: [],
    delegations: [],
  };
  const registration = {
    rules,
    target,
    serviceId,
  } satisfies typeof Registration.Encoded;
  const sample = {
    ...route,
    at: now - 30_000,
    role: "serving",
    signal: { ...route.signal, route: "serving" },
  } satisfies typeof Sample.Encoded;
  const report = { ...r42, sample };
  const store = storage(db);
  store.transactionSync(() => {
    store.kv.put("applied", target);
    store.kv.put("appliedAt", sample.at);
  });
  const submit = (
    dbStore: ReturnType<typeof storage>,
    read: () => unknown = () => registration,
    input: unknown = report,
    assertion = token,
  ) =>
    ingestFailure(
      dbStore,
      owner,
      read,
      verify,
      new Request("https://coordinator.example.org", {
        headers: { "Cf-Access-Jwt-Assertion": assertion },
      }),
      input,
    ).pipe(Effect.provideService(Clock.Clock, clock));
  return {
    registration,
    replacement,
    successor,
    refused,
    now,
    clock,
    store,
    report,
    submit,
  };
});
