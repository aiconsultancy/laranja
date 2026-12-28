import { Effect, Schema } from "effect";

import type { EnvironmentBindings } from "../../src/hosts/environment-binding.ts";
import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { Origin } from "../../src/hosts/release-origin.ts";
import { OrderDigest } from "./handover-order.ts";

export type Bindings = Required<
  Pick<EnvironmentBindings, "ENVIRONMENTS" | "ENVIRONMENT_SCOPE">
> & {
  readonly SITE_ORIGIN: string;
  readonly ORDER_DIGEST: string;
};

// Each entrypoint fixes its one operation in source. Neither the request nor
// the environment can select another.
type Route =
  | { readonly path: "/p/coordinator-admin"; readonly target: "/_handover" }
  | {
      readonly path: "/p/coordinator-approval";
      readonly target: "/_handover-approval";
    }
  | {
      readonly path: "/p/coordinator-import-status";
      readonly target: "/_import-status";
    };
export type Operation = Route & {
  readonly decode: (body: string) => Effect.Effect<unknown, Schema.SchemaError>;
};

const assertion = "Cf-Access-Jwt-Assertion";
const orderHeader = "X-Laranja-Order";
const noStore = { "Cache-Control": "no-store" };
const reply = (status: number) =>
  new Response(null, { status, headers: noStore });
// After dispatch the writer may already have moved, so 503 always means
// "outcome unknown": inspect the signed status, never repeat blindly.
// Even a final grant recheck can fail after a fence write. For a read, 503 is
// no answer, never evidence that nothing was staged.
const outcomeUnknown = () => reply(503);

const isAssertion = Schema.is(
  Schema.String.check(Schema.isPattern(/^[\w-]+(?:\.[\w-]+){2}$/u)),
);

const dispatch = Effect.fn("operator.dispatch")(function* (
  env: Bindings,
  scope: typeof ProductionEnvironment.Type,
  operation: Operation,
  headers: Record<string, string>,
) {
  const response = yield* Effect.tryPromise({
    try: () =>
      env.ENVIRONMENTS.getByName(scope).fetch(
        new Request("https://coordinator.invalid" + operation.target, {
          method: "POST",
          headers,
          redirect: "manual",
        }),
      ),
    catch: outcomeUnknown,
  });
  if (response.status !== 200) return outcomeUnknown();
  const answer = yield* operation.decode(
    yield* Effect.tryPromise({
      try: () => response.text(),
      catch: outcomeUnknown,
    }),
  );
  return Response.json(answer, { headers: noStore });
});

// The coordinator authenticates the nominated human and checks the order
// against its current control record. This only narrows what can reach it.
const relayOrder = Effect.fn("operator.relay")(function* (
  request: Request,
  env: Bindings,
  operation: Operation,
) {
  const origin = yield* Schema.decodeEffect(Origin)(env.SITE_ORIGIN);
  const scope = yield* Schema.decodeEffect(ProductionEnvironment)(
    env.ENVIRONMENT_SCOPE,
  );
  const order = yield* Schema.decodeEffect(OrderDigest)(env.ORDER_DIGEST);
  if (request.url !== origin + operation.path) return reply(404);
  if (request.method !== "POST") return reply(405);
  const browser = [...request.headers].some(
    ([name]) => name === "origin" || name.startsWith("sec-fetch-"),
  );
  if (browser) return reply(403);
  const token = request.headers.get(assertion);
  if (!isAssertion(token)) return reply(403);
  if (request.headers.get(orderHeader) !== order) return reply(403);
  // Workers may expose an explicitly empty POST body as a non-null stream.
  if (request.body !== null && request.headers.get("Content-Length") !== "0")
    return reply(400);
  return yield* dispatch(env, scope, operation, {
    [assertion]: token,
    [orderHeader]: order,
  }).pipe(Effect.timeout("5 seconds"), Effect.orElseSucceed(outcomeUnknown));
});

export const relay = (request: Request, env: Bindings, operation: Operation) =>
  relayOrder(request, env, operation).pipe(
    Effect.orElseSucceed(() => reply(500)),
  );
