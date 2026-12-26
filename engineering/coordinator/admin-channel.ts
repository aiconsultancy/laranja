import { Effect, Schema } from "effect";

import type { EnvironmentBindings } from "../../src/hosts/environment-binding.ts";
import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { Origin } from "../../src/hosts/release-origin.ts";
import { State } from "../../src/release/index.ts";

type Bindings = Required<
  Pick<EnvironmentBindings, "ENVIRONMENTS" | "ENVIRONMENT_SCOPE">
> & {
  readonly SITE_ORIGIN: string;
  readonly ORDER_DIGEST: string;
};

const assertion = "Cf-Access-Jwt-Assertion";
const orderHeader = "X-Laranja-Order";
const noStore = { "Cache-Control": "no-store" };
const reply = (status: number) =>
  new Response(null, { status, headers: noStore });
// After dispatch the writer may already have moved, so 503 always means
// "outcome unknown": inspect the signed status, never repeat blindly.
// Even a final grant recheck can fail after a fence write.
const outcomeUnknown = () => reply(503);

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).pipe(
  Schema.brand("HandoverOrderDigest"),
);
const isAssertion = Schema.is(
  Schema.String.check(Schema.isPattern(/^[\w-]+(?:\.[\w-]+){2}$/u)),
);
const Receipt = Schema.Struct({
  epoch: Schema.Int.check(Schema.isGreaterThan(0)),
  writer: Schema.Literals(["pilot", "paused", "coordinator"]),
  pointer: State,
});
const decode = Schema.decodeEffect(Schema.fromJsonString(Receipt), {
  onExcessProperty: "error",
});

const dispatch = Effect.fn("operator.dispatchHandover")(function* (
  env: Bindings,
  scope: typeof ProductionEnvironment.Type,
  headers: Record<string, string>,
) {
  const response = yield* Effect.tryPromise({
    try: () =>
      env.ENVIRONMENTS.getByName(scope).fetch(
        new Request("https://coordinator.invalid/_handover", {
          method: "POST",
          headers,
          redirect: "manual",
        }),
      ),
    catch: outcomeUnknown,
  });
  if (response.status !== 200) return outcomeUnknown();
  const receipt = yield* decode(
    yield* Effect.tryPromise({
      try: () => response.text(),
      catch: outcomeUnknown,
    }),
  );
  return Response.json(receipt, { headers: noStore });
});

// This separate, temporary Worker can only relay one configured order from a
// non-browser caller. The coordinator authenticates the nominated human and
// checks the order against its current control record.
const handover = Effect.fn("operator.handover")(function* (
  request: Request,
  env: Bindings,
) {
  const origin = yield* Schema.decodeEffect(Origin)(env.SITE_ORIGIN);
  const scope = yield* Schema.decodeEffect(ProductionEnvironment)(
    env.ENVIRONMENT_SCOPE,
  );
  const order = yield* Schema.decodeEffect(Digest)(env.ORDER_DIGEST);
  if (request.url !== origin + "/p/coordinator-admin") return reply(404);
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
  return yield* dispatch(env, scope, {
    [assertion]: token,
    [orderHeader]: order,
  }).pipe(Effect.timeout("5 seconds"), Effect.orElseSucceed(outcomeUnknown));
});

export default {
  fetch(request: Request, env: Bindings) {
    return Effect.runPromise(
      handover(request, env).pipe(Effect.orElseSucceed(() => reply(500))),
    );
  },
};
