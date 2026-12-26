import { Effect, Schema } from "effect";

import type { EnvironmentBindings } from "../../src/hosts/environment-binding.ts";
import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { Origin } from "../../src/hosts/release-origin.ts";
import { initialState, State } from "../../src/release/index.ts";

type Bindings = Required<
  Pick<EnvironmentBindings, "ENVIRONMENTS" | "ENVIRONMENT_SCOPE">
> & {
  readonly SITE_ORIGIN: string;
};

const assertion = "Cf-Access-Jwt-Assertion";
const reply = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const sameState = Schema.toEquivalence(State);
const decode = Schema.decodeEffect(Schema.fromJsonString(State), {
  onExcessProperty: "error",
});

// This separate, temporary Worker can only ask the signed host for status.
// The coordinator authenticates the assertion and rechecks the live rules.
const check = Effect.fn("operator.checkAccess")(function* (
  request: Request,
  env: Bindings,
) {
  const origin = yield* Schema.decodeEffect(Origin)(env.SITE_ORIGIN);
  const scope = yield* Schema.decodeEffect(ProductionEnvironment)(
    env.ENVIRONMENT_SCOPE,
  );
  if (request.url !== origin + "/p/coordinator-check") return reply(404);
  if (request.method !== "GET") return reply(405);
  const token = request.headers.get(assertion);
  if (!token || token.includes(",")) return reply(403);
  const response = yield* Effect.tryPromise({
    catch: () => reply(503),
    try: () =>
      env.ENVIRONMENTS.getByName(scope).fetch(
        new Request("https://coordinator.invalid/_status", {
          method: "POST",
          headers: { [assertion]: token },
          redirect: "manual",
        }),
      ),
  });
  if (response.status !== 200)
    return reply(response.status === 403 ? 403 : 503);
  const state = yield* decode(
    yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => reply(503),
    }),
  );
  return reply(sameState(state, initialState) ? 204 : 503);
});

export default {
  fetch(request: Request, env: Bindings) {
    return Effect.runPromise(
      check(request, env).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => reply(503)),
      ),
    );
  },
};
