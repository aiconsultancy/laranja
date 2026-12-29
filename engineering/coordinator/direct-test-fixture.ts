import { expect } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { destination, scope, setup } from "./direct-folder-fixture.ts";
import { DirectIntent, DirectRegistration } from "./direct-reservation.ts";
import { Environment } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { JournalEntry } from "./journal.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";

const inspection = Schema.fromJsonString(
  Schema.Struct({
    current: DirectRegistration,
    retained: Schema.optionalKey(DirectRegistration),
    state: Environment.definition.state,
    count: Schema.Natural,
    request: Schema.optionalKey(JournalEntry),
    approval: Schema.optionalKey(JournalEntry),
    dispatch: Schema.Literal(false),
    applied: Schema.Null,
    held: Schema.Boolean,
  }),
);
export const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const fixture = Effect.fnUntraced(function* (
  runtime: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  reviewerOffset: number = 10,
  initialStatus: 201 | 409 = 201,
  additionalReader?: { principal: string; expires: number },
) {
  const expiry = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 35;
  const owner = yield* keys.token("user:owner", { exp: expiry });
  const reviewer = yield* keys.token("user:check", {
    exp: expiry + reviewerOffset,
  });
  const { values, registration, run } = yield* setup({
    issuer: keys.issuer,
    runner: "service:runner.access",
    token: owner,
    verify: verifier({
      [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
    }),
  });
  if (additionalReader) registration.rules.expiries.push(additionalReader);
  const bucket = yield* runtime.bucket;
  for (const [key, value] of values)
    yield* Effect.promise(() => bucket.put(key, value));
  const install = Effect.fnUntraced(function* (
    current: typeof DirectRegistration.Encoded = registration,
    beforeAdmission?: unknown,
    status: number = 200,
  ) {
    const control = yield* runtime.control;
    const staged = yield* json({ registration: current, beforeAdmission });
    yield* Effect.promise(() => control.put(scope + "/fixture", staged));
    const reply = yield* runtime.request(
      scope,
      new Request("https://fixture.invalid/install", { method: "POST" }),
    );
    expect(reply.status).toBe(status);
  });
  yield* install(registration, undefined, initialStatus);
  const inspect = Effect.gen(function* () {
    const reply = yield* runtime.request(
      scope,
      new Request("https://fixture.invalid/inspect"),
    );
    return yield* Schema.decodeEffect(inspection)(
      yield* Effect.promise(() => reply.text()),
      { onExcessProperty: "error" },
    );
  });
  const send = Effect.fnUntraced(function* (
    token: string,
    body: string,
    path = "/_direct",
  ) {
    return yield* runtime.request(
      scope,
      new Request(destination.origin + path, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          "X-Laranja-Command": "1",
          "Content-Type": "application/json",
          "Content-Length": String(new TextEncoder().encode(body).length),
        },
        body,
      }),
    );
  });
  const encode = Schema.encodeEffect(Schema.fromJsonString(DirectIntent));
  const commands = Effect.fnUntraced(function* (
    current: typeof DirectRegistration.Encoded,
  ) {
    const input = yield* run(() => current);
    const { operation, generation, plan } = input;
    const target = { scope, operation, generation, plan };
    const reserve = yield* encode({ action: "Request", target });
    const approve = yield* encode({ action: "Approve", target });
    return { input, target, reserve, approve };
  });
  return {
    owner,
    reviewer,
    expiry,
    commands,
    ...(yield* commands(registration)),
    competing: run(undefined, owner, "other").pipe(
      Effect.flatMap(({ scope, operation, generation, plan }) =>
        encode({
          action: "Request",
          target: { scope, operation, generation, plan },
        }),
      ),
    ),
    registration,
    send,
    install,
    inspect,
  };
});

export function rehearsal<E>(
  run: (
    runtime: CoordinatorRuntime,
    keys: Effect.Success<ReturnType<typeof identities>>,
  ) => Effect.Effect<void, E>,
) {
  return () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (runtime) => run(runtime, keys),
          keys.jwks,
          undefined,
          "direct",
        );
      }),
    );
}

// Isolated service binding for this one synthetic installation. Preserve
// the signed caller. Translate only the gateway's empty environment read.
export function directNamespace(host: CoordinatorRuntime) {
  const app = destination.origin;
  const assertion = "Cf-Access-Jwt-Assertion";
  let pending: Promise<Response> | undefined;
  const calls: string[] = [];
  const lookups: string[] = [];
  const responses: number[] = [];
  return {
    join: Effect.promise(
      () =>
        pending?.then(
          () => undefined,
          () => undefined,
        ) ?? Promise.resolve(),
    ),
    calls,
    lookups,
    responses,
    getByName: (name: string) => {
      lookups.push(name);
      return {
        fetch(request: Request) {
          pending = Effect.runPromise(
            Effect.gen(function* () {
              calls.push(name);
              const token = request.headers.get(assertion);
              if (
                name !== scope ||
                request.url !== "https://coordinator.invalid/_environment" ||
                request.method !== "POST" ||
                request.headers.has("X-Laranja-Epoch") ||
                request.headers.get("content-type") !== "application/json" ||
                !token
              )
                return new Response(null, { status: 403 });
              const data = new Uint8Array(
                yield* Effect.promise(() => request.arrayBuffer()),
              );
              if (data.length !== 2 || data[0] !== 123 || data[1] !== 125)
                return new Response(null, { status: 409 });
              const response = yield* host.request(
                scope,
                new Request(app + "/_direct-view", {
                  method: "POST",
                  body: "{}",
                  headers: {
                    [assertion]: token,
                    "Content-Type": "application/json",
                    "Content-Length": "2",
                    "X-Laranja-Command": "1",
                  },
                }),
              );
              responses.push(response.status);
              return response;
            }),
          );
          return pending;
        },
      };
    },
  };
}
