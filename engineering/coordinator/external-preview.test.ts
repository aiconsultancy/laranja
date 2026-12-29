import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ok } from "node:assert";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { Comparison } from "../../src/hosts/hosted-change.ts";
import { bundleDigest, hash } from "../../src/hosts/import-site.ts";
import { Receipt, Ticket } from "../../src/hosts/release.ts";
import {
  EntryIdentity,
  RepositoryPath,
  type Snapshot,
} from "../../src/preview-plan/index.ts";
import {
  acceptExternal,
  prepareExternalPreview,
  testedInputs,
  IntakeError,
  type ExternalBinding,
} from "./external-handover.ts";
import { identities } from "./identity-fixture.ts";
import { storage } from "./incident-fixture.ts";
import { withRuntime, type CoordinatorRuntime } from "./runtime.ts";
import {
  approver,
  choosePreview,
  json,
  success,
  type Keys,
} from "./selected-fixture.ts";
import { agent, reviewer } from "./signed-fixture.ts";

const producer = "service:ci.access";
const tree = (revision: Snapshot["revision"], object: string): Snapshot => ({
  revision,
  files: new Map([
    [
      RepositoryPath.make("index.html"),
      {
        regular: true,
        entryIdentity: EntryIdentity.make("100644 blob " + object.repeat(40)),
      },
    ],
  ]),
});
const exercise = Effect.fnUntraced(function* (
  runtime: CoordinatorRuntime,
  keys: Keys,
) {
  const { chosen, env, worker, request, call, change, decide, sync, access } =
    yield* choosePreview(runtime, keys);
  const { pin } = chosen.candidates[0];
  const { source, base, revision, root, scope } = pin;
  ok(source);
  const inputs = {
    pin,
    contributions: [{ source, base, revision, paths: [root] }],
  } as const;
  const read: Parameters<typeof testedInputs>[1] = () =>
    Effect.succeed({
      source,
      base: tree(base, "a"),
      head: tree(revision, "b"),
    });
  const run = {
    producer,
    workflow: hash("external"),
    run: 12,
    attempt: 1,
    serviceId: "guide",
    environment: "preview",
  } as const;
  const binding = {
    ...run,
    inputs,
    mode: "external",
    requiredChecks: ["unit"],
    previousTriggerDisabled: true,
    policy: {
      ...access,
      members: [...access.members, { principal: producer, team: "external" }],
    },
  } satisfies typeof ExternalBinding.Encoded;
  const html = Buffer.from("<h1>External preview</h1>");
  const css = Buffer.from("body { color: green }");
  const upload = { html: html.toString("base64"), css: css.toString("base64") };
  const report = {
    ...run,
    pin,
    issuer: keys.issuer,
    audience: keys.audience,
    testedInputs: yield* testedInputs(inputs, read),
    artifactDigest: bundleDigest(html, css),
    checks: [{ id: "unit", outcome: "passed" }],
    result: "passed",
    passed: 4,
    failed: 0,
    skipped: 0,
  };
  const submit = Effect.fnUntraced(function* () {
    return new Request("https://coordinator.example.org", {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": yield* keys.token(producer) },
    });
  });
  const failed = () => IntakeError.make({ reason: "unavailable" });
  const compareWith = (policy: unknown) =>
    Effect.gen(function* () {
      const query = new Request(
        "https://example.test/p/change?changeId=" + pin.changeId,
        {
          headers: { "Cf-Access-Jwt-Assertion": yield* keys.token(agent) },
        },
      );
      const ACCESS_POLICY = yield* json(policy);
      const reply = yield* Effect.promise(() =>
        worker.fetch(query, { ...env, ACCESS_POLICY }),
      );
      return yield* Schema.decodeUnknownEffect(Comparison)(
        yield* success(reply),
      );
    }).pipe(Effect.mapError(failed));
  const host = {
    destination: {
      ...scope,
      serviceId: run.serviceId,
      environment: run.environment,
    },
    current: () => binding,
    verify: verifier(
      { [customFetch]: () => Promise.resolve(new Response(keys.jwks)) },
      "tracked",
    ),
    read,
    completed: () => Effect.succeed(structuredClone(report)),
    comparison: compareWith(binding.policy),
    expected: { sequence: chosen.sequence, review: chosen.review },
  };
  using dir = mkdtempDisposableSync(join(tmpdir(), "external-preview-"));
  const file = join(dir.path, "archive.db");
  {
    using original = new Database(file);
    yield* acceptExternal(
      storage(original),
      host,
      yield* submit(),
      structuredClone(report),
      upload,
    );
  }
  using reboot = new Database(file, { create: false });
  const store = storage(reboot);
  const prepare = Effect.fnUntraced(function* (
    server: Parameters<typeof prepareExternalPreview>[1] = host,
  ) {
    return yield* prepareExternalPreview(store, server, yield* submit());
  });
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        comparison: Effect.fail(IntakeError.make({ reason: "denied" })),
      }),
    ),
  ).toMatchObject({ reason: "denied" });
  for (const expected of [
    {
      ...host.expected,
      sequence: Comparison.fields.sequence.make(chosen.sequence + 1),
    },
    { ...host.expected, review: Comparison.fields.review.make("e".repeat(64)) },
  ])
    expect(yield* Effect.flip(prepare({ ...host, expected }))).toMatchObject({
      reason: "conflict",
    });
  const prepared = yield* prepare();
  expect(prepared.extraBuilds).toBe(0);
  expect(prepared.sequence).toBe(chosen.sequence);
  expect(prepared.review).toBe(chosen.review);
  const command = prepared.command;
  const refused = yield* request(producer, "/_release", command);
  const producerEnv = { ...env, ACCESS_POLICY: yield* json(binding.policy) };
  expect(
    (yield* Effect.promise(() => worker.fetch(refused, producerEnv))).status,
  ).toBe(403);
  const stale = {
    ...chosen,
    candidates: [
      { ...chosen.candidates[0], pin: { ...pin, contributor: "different" } },
    ],
  };
  for (const bad of [
    stale,
    { ...chosen, selection: null },
    { ...chosen, selection: { ...chosen.selection, by: producer } },
    {
      ...chosen,
      candidates: [
        {
          ...chosen.candidates[0],
          approval: { ...chosen.candidates[0].approval, by: producer },
        },
      ],
    },
    { ...chosen, candidates: [...chosen.candidates, ...chosen.candidates] },
  ]) {
    expect(
      yield* Effect.flip(prepare({ ...host, comparison: Effect.succeed(bad) })),
    ).toMatchObject({ reason: "conflict" });
  }
  for (const changed of [
    { ...chosen, sequence: chosen.sequence + 1 },
    { ...chosen, review: "e".repeat(64) },
    stale,
  ]) {
    let calls = 0;
    expect(
      yield* Effect.flip(
        prepare({
          ...host,
          comparison: Effect.sync(() => (++calls === 1 ? chosen : changed)),
        }),
      ),
    ).toMatchObject({ reason: "conflict" });
    expect(calls).toBe(2);
  }
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        comparison: Effect.succeed({ ...chosen, extra: true }),
      }),
    ),
  ).toMatchObject({ reason: "unavailable" });
  let reads = 0;
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        comparison: Effect.sync(() => {
          reads++;
          return chosen;
        }),
        current: () => ({ ...binding, previousTriggerDisabled: reads < 2 }),
      }),
    ),
  ).toMatchObject({ reason: "denied" });
  expect(reads).toBe(2);
  let queries = 0;
  const revoked = {
    ...binding.policy,
    members: binding.policy.members.filter(
      (member) => member.principal !== approver,
    ),
  };
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        comparison: Effect.suspend(() =>
          compareWith(++queries === 1 ? binding.policy : revoked),
        ),
      }),
    ),
  ).toMatchObject({ reason: "conflict" });
  expect(queries).toBe(2);
  const expanded = {
    ...binding,
    policy: {
      ...binding.policy,
      grants: [
        ...binding.policy.grants,
        { team: "external", preview: "Developer", production: null },
      ],
    },
  };
  let comparisons = 0;
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        comparison: Effect.sync(() => {
          comparisons++;
          return chosen;
        }),
        current: () => (comparisons === 2 ? expanded : binding),
      }),
    ),
  ).toMatchObject({ reason: "denied" });
  expect(comparisons).toBe(2);
  expect(
    yield* Effect.promise(() =>
      env.STORE.head("assets/" + command.artifactDigest),
    ),
  ).toBeNull();
  const issue = Effect.fnUntraced(function* () {
    const fresh = yield* prepare();
    expect(fresh).toEqual(prepared);
    const { command } = fresh;
    return yield* Schema.decodeUnknownEffect(Ticket)(
      yield* call(agent, "/_release", command),
    );
  });
  const ticket = yield* issue();
  const privateUrl = new Request("https://example.test/p/" + ticket.key + "/", {
    headers: { "Cf-Access-Jwt-Assertion": yield* keys.token(producer) },
  });
  const denied = yield* Effect.promise(() =>
    worker.fetch(privateUrl, producerEnv),
  );
  expect(denied.status).toBe(403);
  expect(yield* Effect.promise(() => denied.text())).not.toContain(
    "External preview",
  );
  expect(yield* issue()).toEqual(ticket);
  expect(yield* prepare()).toEqual(prepared);
  const receipt = Receipt.make({ ...prepared.preview, ...ticket });
  yield* call(agent, "/_release", { action: "record", receipt });
  for (const [file, expected] of [
    ["index.html", html],
    ["styles.css", css],
  ] as const) {
    const req = new Request(
      "https://example.test/p/" + ticket.key + "/" + file,
      {
        headers: { "Cf-Access-Jwt-Assertion": yield* keys.token(reviewer) },
      },
    );
    const response = yield* Effect.promise(() => worker.fetch(req, env));
    expect(response.status).toBe(200);
    expect(
      Buffer.from(yield* Effect.promise(() => response.arrayBuffer())),
    ).toEqual(expected);
  }
  expect(yield* prepare()).toEqual(prepared);
  const verified = yield* change(reviewer, {
    ...decide(chosen),
    action: "verify",
    receipt,
  });
  expect(verified.candidates[0].preview?.status).toBe("verified");
  expect(store.writes()).toBe(0);
  expect(yield* Effect.promise(() => env.STORE.head("release"))).toBeNull();
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        completed: () =>
          Effect.gen(function* () {
            yield* sync(verified.sequence, "d".repeat(40), 2).pipe(
              Effect.mapError(failed),
            );
            return structuredClone(report);
          }),
      }),
    ),
  ).toMatchObject({ reason: "conflict" });
  expect(yield* Effect.flip(prepare())).toMatchObject({ reason: "conflict" });
});

test(
  "publish and verify a retained external run on the selected Change without another build",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime((runtime) => exercise(runtime, keys), keys.jwks);
      }),
    ),
  30000,
);
