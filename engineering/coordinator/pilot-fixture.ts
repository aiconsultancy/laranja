import { expect } from "bun:test";
import { createHash } from "node:crypto";

import { Effect, Schema } from "effect";

import { Generation, State } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance } from "./desired.ts";
import type { identities } from "./identity-fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import { human as operator, reviewer as approver } from "./signed-fixture.ts";
import { history } from "./static-fixture.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const parties = { requester: operator, approver };

type HandoverPath =
  | "/_handover"
  | "/_handover-approval"
  | "/_import-status"
  | "/_handover-receipt";

// A pilot serving one generation with its successor archived and ready,
// plus the operator and approver calls that a handover needs.
export const pilot = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  scope: typeof Target.Type.scope,
  generation: typeof Generation.Type = Generation.make(17),
) {
  const {
    state: initial,
    serving,
    retained: prior,
  } = yield* history("admitted");
  const state = { ...initial, generation };
  const targetOf = (
    operation: string,
    generation: number,
    site: typeof serving,
  ) =>
    Schema.decodeEffect(Target)({
      scope,
      operation,
      generation,
      plan: {
        kind: "static",
        release: site.digest,
        id: site.fact.promotionId,
        evidence: site.evidence,
      },
    });
  const applied = yield* targetOf("initial", state.generation, serving);
  const first = yield* Schema.decodeEffect(State)({
    generation: generation - 1,
    current: prior.digest,
    previous: null,
    currentEvidence: prior.evidence,
  });
  const earlier = yield* targetOf("earlier", first.generation, prior);
  const stageBundle = Effect.fnUntraced(function* (
    digest: string,
    html: Uint8Array,
  ) {
    const encoded = yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(
      html,
    );
    const bundle = yield* encode({ html: encoded, css: null });
    const store = yield* host.bucket;
    yield* Effect.promise(() => store.put("assets/" + digest, bundle));
  });
  const bucket = yield* host.bucket;
  for (const site of [prior, serving]) {
    yield* stageBundle(site.digest, site.html);
    const proof = yield* encode(site.proof);
    yield* Effect.promise(() => bucket.put("verified/" + site.evidence, proof));
  }
  const switchPilot = Effect.fnUntraced(function* (
    previous: typeof Target.Type | null,
    next: typeof Target.Type,
  ) {
    const store = yield* host.bucket;
    expect(yield* advance(store, previous, next, false, Effect.void)).toBe(
      "ready",
    );
    const ns = yield* host.provider;
    const body = yield* encode({ previous, target: next });
    const boot = yield* Effect.promise(() =>
      ns
        .get(ns.idFromName(scope))
        .fetch("https://provider.test/", { method: "POST", body }),
    );
    expect(boot.status).toBe(200);
  });
  const bytes = yield* encode(first);
  const { etag: firstEtag, version: firstVersion } = yield* Effect.promise(() =>
    bucket.put("release", bytes),
  );
  yield* switchPilot(null, earlier);

  const stageText = Effect.fnUntraced(function* (text: string) {
    const control = yield* host.control;
    yield* Effect.promise(() => control.put(scope + "/handover", text));
    return createHash("sha256").update(text, "utf8").digest("hex");
  });
  const stageOrder = Effect.fnUntraced(function* (
    instruction: unknown,
    target: typeof Target.Type,
    {
      approval = parties,
      prefix = "",
      suffix = "",
    }: { approval?: object | null; prefix?: string; suffix?: string } = {},
  ) {
    const order = { operator, instruction, target };
    const text = yield* encode(approval ? { ...order, approval } : order);
    return yield* stageText(prefix + text + suffix);
  });
  const call = Effect.fnUntraced(function* (
    path: HandoverPath,
    who: string,
    pins: readonly string[],
    body?: string,
  ) {
    const assertion = yield* keys.token(who);
    const headers = new Headers({ "Cf-Access-Jwt-Assertion": assertion });
    for (const pin of pins) headers.append("X-Laranja-Order", pin);
    return yield* host.request(
      scope,
      new Request("https://coordinator.test" + path, {
        method: "POST",
        headers,
        ...(body !== undefined ? { body } : {}),
      }),
    );
  });
  const readRelease = Effect.gen(function* () {
    const store = yield* host.bucket;
    const entry = yield* Effect.promise(() => store.get("release"));
    if (!entry) return yield* Effect.die("Missing pilot pointer");
    const text = yield* Effect.promise(() => entry.text());
    return { text, version: entry.version };
  });
  const recordVersions = (
    bucket: Effect.Success<CoordinatorRuntime["bucket"]>,
  ) =>
    Effect.promise(() => bucket.list()).pipe(
      Effect.map(({ objects }) =>
        objects.map(({ key, version }) => ({ key, version })),
      ),
    );
  const records = Effect.gen(function* () {
    const namespace = yield* host.provider;
    const provider = yield* Effect.promise(() =>
      namespace
        .get(namespace.idFromName(scope))
        .fetch("https://provider.test/"),
    );
    return {
      store: yield* recordVersions(yield* host.bucket),
      control: yield* recordVersions(yield* host.control),
      provider: yield* Effect.promise<unknown>(() => provider.json()),
    };
  });
  return {
    state,
    serving,
    prior,
    first,
    earlier,
    applied,
    bytes,
    firstEtag,
    firstVersion,
    stageBundle,
    switchPilot,
    stageOrder,
    stageText,
    readRelease,
    records,
    submit: (who: string, ...pins: string[]) => call("/_handover", who, pins),
    approve: (pin: string, who: string = approver) =>
      call("/_handover-approval", who, [pin]),
    readReceipt: (who: string, pin: string, body?: string) =>
      call("/_handover-receipt", who, [pin], body),
    readImport: (who: string, pin: string, body?: string) =>
      call("/_import-status", who, [pin], body),
  };
});

export const expectStaged = Effect.fnUntraced(function* (
  response: Pick<Response, "status" | "json"> & {
    readonly headers: { get: (name: string) => string | null };
  },
  staged: boolean,
  order: string,
  orderType: "signed" | "legacy" = "signed",
) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(yield* Effect.promise<unknown>(() => response.json())).toEqual({
    version: 2,
    order,
    orderType,
    staged,
  });
});
