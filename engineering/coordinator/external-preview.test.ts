import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ok } from "node:assert";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { EventPage, type EventCursor } from "../../src/hosts/change-events.ts";
import {
  ChangeStreamId,
  Comparison,
  historyHeader,
  previewHeader,
} from "../../src/hosts/hosted-change.ts";
import { bundleDigest, hash } from "../../src/hosts/import-site.ts";
import { Receipt, Ticket } from "../../src/hosts/release.ts";
import type { Store } from "../../src/hosts/store.ts";
import {
  EntryIdentity,
  RepositoryPath,
  type Snapshot,
} from "../../src/preview-plan/index.ts";
import { Principal } from "../../src/release/index.ts";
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
    yield* choosePreview(runtime, keys, producer);
  ok(chosen.streamId && chosen.settings && chosen.history);
  const { pin } = chosen.candidates[0];
  const { source, base, revision, root, scope } = pin;
  ok(source);
  const watch = (after?: typeof EventCursor.Type) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "watch_change_events",
      arguments: { changeId: pin.changeId, ...(after && { after }) },
    },
  });
  const watchReply = Effect.fnUntraced(function* (
    req: Request,
    { STORE, ACCESS_POLICY }: typeof env,
  ) {
    let writes = 0;
    const monitored: Store = {
      get: (key) => STORE.get(key),
      head: (key) => STORE.head(key),
      put: (...args) => {
        writes++;
        return STORE.put(...args);
      },
    };
    const reply = yield* Effect.promise(() =>
      worker.fetch(req, { STORE: monitored, ACCESS_POLICY }),
    );
    expect(writes).toBe(0);
    return reply;
  });
  const strict = { onExcessProperty: "error" } as const;
  const page = Effect.fnUntraced(function* (
    after?: typeof EventCursor.Type,
    who: string = agent,
    policy: typeof env = env,
  ) {
    const req = yield* request(who, "/p/mcp", watch(after));
    const reply = yield* watchReply(req, policy);
    expect(reply.headers.get("Cache-Control")).toContain("no-store");
    const { result } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        jsonrpc: Schema.Literal("2.0"),
        id: Schema.Literal(1),
        result: Schema.Struct({
          structuredContent: EventPage,
          content: Schema.Tuple([
            Schema.Struct({
              type: Schema.Literal("text"),
              text: Schema.String,
            }),
          ]),
        }),
      }),
      strict,
    )(yield* success(reply));
    expect(result.content).toHaveLength(1);
    expect(
      yield* Schema.decodeEffect(
        Schema.fromJsonString(EventPage),
        strict,
      )(result.content[0].text),
    ).toEqual(result.structuredContent);
    return result.structuredContent;
  });
  const start = yield* page();
  expect(start.mode).toBe("snapshot");
  expect(start.snapshot?.selection?.current).toBe(true);
  expect(start.cursor.streamId).toBe(chosen.streamId);
  expect(start.snapshot?.candidates[0].preview).toBeUndefined();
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
    policy: access,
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
  const observed = (view: unknown, policy: unknown = binding.policy) => ({
    view,
    policy,
  });
  const optIn = { [previewHeader]: "1", [historyHeader]: "1" };
  const compareWith = (
    policy: unknown,
    headers: Record<string, string> = optIn,
  ) =>
    Effect.gen(function* () {
      const query = new Request(
        "https://example.test/p/change?changeId=" + pin.changeId,
        {
          headers: {
            ...headers,
            "Cf-Access-Jwt-Assertion": yield* keys.token(agent),
          },
        },
      );
      const ACCESS_POLICY = yield* json(policy);
      const reply = yield* Effect.promise(() =>
        worker.fetch(query, { ...env, ACCESS_POLICY }),
      );
      return observed(yield* success(reply), policy);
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
    expected: {
      streamId: chosen.streamId,
      sequence: chosen.sequence,
      review: chosen.review,
    },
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
  for (const headers of [
    {},
    { [previewHeader]: "1" },
    { [historyHeader]: "1" },
  ]) {
    expect(
      yield* Effect.flip(
        prepare({ ...host, comparison: compareWith(binding.policy, headers) }),
      ),
    ).toMatchObject({ reason: "conflict" });
  }
  const otherStream = ChangeStreamId.make(hash("other stream"));
  for (const expected of [
    { ...host.expected, streamId: otherStream },
    {
      ...host.expected,
      sequence: Comparison.fields.sequence.make(chosen.sequence + 1),
    },
    { ...host.expected, review: Comparison.fields.review.make("e".repeat(64)) },
  ])
    expect(yield* Effect.flip(prepare({ ...host, expected }))).toMatchObject({
      reason: "conflict",
    });
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        expected: { ...host.expected, streamId: otherStream },
        comparison: Effect.succeed(
          observed({ ...chosen, streamId: otherStream }),
        ),
      }),
    ),
  ).toMatchObject({ reason: "conflict" });
  const prepared = yield* prepare();
  expect(prepared.extraBuilds).toBe(0);
  expect(prepared.streamId).toBe(chosen.streamId);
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
    { ...chosen, streamId: otherStream },
    { ...chosen, history: [] },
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
      yield* Effect.flip(
        prepare({ ...host, comparison: Effect.succeed(observed(bad)) }),
      ),
    ).toMatchObject({ reason: "conflict" });
  }
  for (const changed of [
    { ...chosen, streamId: otherStream },
    { ...chosen, history: chosen.history.slice(1) },
    {
      ...chosen,
      candidates: [
        {
          ...chosen.candidates[0],
          preview: { status: "unavailable", reason: "check-unavailable" },
        },
      ],
    },
    {
      ...chosen,
      settings: { ...chosen.settings, canReport: !chosen.settings.canReport },
    },
    { ...chosen, sequence: chosen.sequence + 1 },
    { ...chosen, review: "e".repeat(64) },
    stale,
  ]) {
    let calls = 0;
    expect(
      yield* Effect.flip(
        prepare({
          ...host,
          comparison: Effect.sync(() =>
            observed(++calls === 1 ? chosen : changed),
          ),
        }),
      ),
    ).toMatchObject({ reason: "conflict" });
    expect(calls).toBe(2);
  }
  expect(
    yield* Effect.flip(
      prepare({
        ...host,
        comparison: Effect.succeed(observed({ ...chosen, extra: true })),
      }),
    ),
  ).toMatchObject({ reason: "unavailable" });
  const revoked = {
    ...binding.policy,
    members: binding.policy.members.filter(
      (member) => member.principal !== approver,
    ),
  };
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
  for (const changed of [
    { issuer: "https://other.cloudflareaccess.com" },
    { audience: "f".repeat(64) },
    { changeScope: { ...scope, projectId: "other" } },
  ]) {
    expect(
      yield* Effect.flip(
        prepare({
          ...host,
          comparison: Effect.succeed(
            observed(chosen, { ...binding.policy, ...changed }),
          ),
        }),
      ),
    ).toMatchObject({ reason: "denied" });
  }
  // Change only the independently read gateway policy at delivery.
  for (const [policy, reason] of [
    [revoked, "conflict"],
    [expanded.policy, "denied"],
  ] as const) {
    let calls = 0;
    const comparison = Effect.suspend(() =>
      compareWith(++calls === 1 ? binding.policy : policy),
    );
    expect(yield* Effect.flip(prepare({ ...host, comparison }))).toMatchObject({
      reason,
    });
    expect(calls).toBe(2);
  }
  // With the gateway fixed, exercise the final registration check.
  for (const [latest, reason] of [
    [() => ({ ...binding, previousTriggerDisabled: false }), "denied"],
    [() => expanded, "denied"],
    [
      () => {
        throw new Error("host unavailable");
      },
      "unavailable",
    ],
  ] as const) {
    let reads = 0;
    const comparison = Effect.sync(() => {
      reads++;
      return observed(chosen);
    });
    const current = () => (reads === 2 ? latest() : binding);
    expect(
      yield* Effect.flip(prepare({ ...host, comparison, current })),
    ).toMatchObject({ reason });
    expect(reads).toBe(2);
  }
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
  ok(verified.streamId);
  const published = yield* page(start.cursor);
  expect(published.mode).toBe("snapshot");
  expect(published.snapshot?.candidates[0].preview).toEqual({
    status: "verified",
    ticket,
    verifier: Principal.make(reviewer),
  });
  expect(published.cursor.sequence).toBe(verified.sequence);
  expect(yield* page(start.cursor)).toEqual(published);
  expect((yield* page(published.cursor)).mode).toBe("current");
  const noAccess = yield* request(producer, "/p/mcp", watch(published.cursor));
  const blocked = yield* watchReply(noAccess, producerEnv);
  expect(blocked.status).toBe(403);
  expect(yield* Effect.promise(() => blocked.text())).toBe("");
  const withdrawn = yield* request(agent, "/p/mcp", watch(published.cursor));
  const withdrawnAccess = {
    ...env,
    ACCESS_POLICY: yield* json({
      ...access,
      members: access.members.filter((member) => member.principal !== agent),
    }),
  };
  const lost = yield* watchReply(withdrawn, withdrawnAccess);
  expect(lost.status).toBe(403);
  expect(
    (yield* page(undefined, reviewer, withdrawnAccess)).cursor.streamId,
  ).toBe(verified.streamId);
  expect(yield* Effect.promise(() => lost.text())).toBe("");
  const expected = {
    streamId: verified.streamId,
    sequence: verified.sequence,
    review: verified.review,
  };
  // Move the real signed Change while readPassing is waiting on the
  // producer lookup. The synchronous SQLite read must then complete
  // before the second comparison rejects that new revision.
  const trace: string[] = [];
  const observedStore = {
    transactionSync: store.transactionSync,
    kv: {
      get: (key: string) => {
        trace.push("archive");
        return store.kv.get(key);
      },
    },
  };
  const moved = yield* Effect.flip(
    prepareExternalPreview(
      observedStore,
      {
        ...host,
        expected,
        comparison: Effect.tap(host.comparison, () =>
          Effect.sync(() => {
            trace.push("compare");
          }),
        ),
        completed: () =>
          Effect.gen(function* () {
            trace.push("lookup");
            const next = yield* sync(verified.sequence, "d".repeat(40), 2).pipe(
              Effect.mapError(failed),
            );
            expect(next.sequence).toBe(
              Comparison.fields.sequence.make(verified.sequence + 1),
            );
            expect(next.candidates[0].pin).toMatchObject({
              revision: "d".repeat(40),
              generation: 2,
            });
            trace.push("signed sync");
            return structuredClone(report);
          }),
      },
      yield* submit(),
    ),
  );
  expect(trace).toEqual([
    "compare",
    "lookup",
    "signed sync",
    "archive",
    "compare",
  ]);
  expect(moved.reason).toBe("conflict");
  const replacement = yield* page(published.cursor);
  expect(replacement.mode).toBe("snapshot");
  expect(replacement.cursor.streamId).toBe(published.cursor.streamId);
  expect(replacement.snapshot?.candidates[0]).toMatchObject({
    pin: { revision: "d".repeat(40), generation: 2 },
    approvalStatus: "stale",
    preview: { status: "stale" },
  });
  expect(replacement.snapshot?.candidates[0].preview).toEqual({
    status: "stale",
  });
  expect(replacement.snapshot?.selection?.current).toBe(false);
  expect((yield* page(replacement.cursor)).mode).toBe("current");
  expect(yield* Effect.promise(() => env.STORE.head("release"))).toBeNull();
  expect(store.writes()).toBe(0);
  expect(yield* Effect.flip(prepare({ ...host, expected }))).toMatchObject({
    reason: "conflict",
  });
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
