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
export const restart = (restarts: number, at: number) =>
  ({
    id: hash("restart-" + restarts),
    role: "candidate",
    at,
    signal: { kind: "termination", reason: "Error", exitCode: 1, restarts },
  }) satisfies typeof Sample.Encoded;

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
      list({
        prefix,
        limit,
        startAfter = "",
      }: {
        prefix: string;
        limit: number;
        startAfter?: string;
      }) {
        return db
          .query<
            { key: string; value: string },
            [string, string, string, number]
          >(
            "SELECT key,value FROM kv WHERE substr(key,1,length(?))=? AND key>? ORDER BY key LIMIT ?",
          )
          .all(prefix, prefix, startAfter, limit)
          .map(({ key, value }): [string, unknown] => [
            key,
            Option.getOrNull(parse(value)),
          ]);
      },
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

export const signed = Effect.fnUntraced(function* (
  db: Database,
  mode?: "rollback",
  time: "system" | "tracked" = "system",
) {
  const keys = yield* identities();
  const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 3600;
  const token = yield* keys.token(observer, { exp });
  const replacement = "service:replacement.access";
  const successor = yield* keys.token(replacement);
  const impostor = yield* identities();
  const issuer = "https://second.cloudflareaccess.com";
  const audience = "b".repeat(64);
  const transfers = [
    {
      policy: { issuer },
      token: yield* impostor.token(observer, { iss: issuer }),
    },
    {
      policy: { audience },
      token: yield* keys.token(observer, { aud: [audience] }),
    },
  ] as const;
  const refused = [
    "",
    yield* impostor.token(observer),
    yield* keys.token(human),
    yield* keys.token(runner),
    transfers[1].token,
  ];
  const verify = verifier(
    {
      [customFetch]: (url) =>
        Promise.resolve(
          new Response(
            url === issuer + "/cdn-cgi/access/certs"
              ? impostor.jwks
              : keys.jwks,
          ),
        ),
    },
    time,
  );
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
      id: hash(mode === "rollback" ? "evidence" : "plan"),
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
    appliedAt: now - 30_000,
    serviceId,
  } satisfies typeof Registration.Encoded;
  const sample = {
    ...route,
    at: registration.appliedAt,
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
    time: Clock.Clock = clock,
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
    ).pipe(Effect.provideService(Clock.Clock, time));
  return {
    registration,
    verify,
    recipientToken: keys.token,
    replacement,
    successor,
    transfers,
    expires: exp * 1000,
    reporter: {
      principal: observer,
      issuer: keys.issuer,
      audience: keys.audience,
    },
    refused,
    now,
    clock,
    store,
    report,
    submit,
  };
});
