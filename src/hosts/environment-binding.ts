import { Effect, Schema, Stream } from "effect";

import { State } from "../release/index.ts";
import { Policy } from "./access.ts";
import {
  EnvironmentInput,
  type EnvironmentSession,
  EnvironmentView,
  ReleaseServingTime,
  releaseServingByHeader,
} from "./environment-contract.ts";
import { GatewayPreflight } from "./platform-evidence.ts";
import { error } from "./preview-receipt.ts";
import { Origin } from "./release-origin.ts";
import { UpdateId } from "./runner.ts";

export interface EnvironmentBindings {
  readonly ENVIRONMENT_EPOCH?: string;
  readonly ENVIRONMENT_SCOPE?: string;
  readonly ENVIRONMENTS?: {
    getByName(name: string): { fetch(request: Request): Promise<Response> };
  };
  readonly ACCESS_POLICY: string;
}

export const configured = (env: EnvironmentBindings) =>
  env.ENVIRONMENT_EPOCH !== undefined ||
  env.ENVIRONMENT_SCOPE !== undefined ||
  env.ENVIRONMENTS !== undefined;

const strict = { onExcessProperty: "error" } as const;
const unavailable = () => error(503);
const decodePolicy = Schema.decodeEffect(Schema.fromJsonString(Policy));
export const environmentBinding = Effect.fn("environment.binding")(function* (
  env: EnvironmentBindings,
  req: Request,
) {
  if (!configured(env)) return;
  const namespace = env.ENVIRONMENTS;
  const project = (yield* decodePolicy(env.ACCESS_POLICY, strict).pipe(
    Effect.mapError(unavailable),
  )).changeScope;
  if (!namespace || !project) return yield* Effect.fail(unavailable());
  const scope = [project.organizationId, project.projectId, "production"].join(
    "/",
  );
  if (scope !== env.ENVIRONMENT_SCOPE) return yield* Effect.fail(unavailable());

  const send = Effect.fn("environment.call")(function* (
    path: string,
    body: string,
  ) {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (path !== "/_serving") {
      const token = req.headers.get("Cf-Access-Jwt-Assertion");
      if (!token) return yield* Effect.fail(error(403));
      headers.set("Cf-Access-Jwt-Assertion", token);
      if (env.ENVIRONMENT_EPOCH !== undefined)
        headers.set("X-Laranja-Epoch", env.ENVIRONMENT_EPOCH);
    }
    // Own the request through the last body read. On interruption, wait
    // for the binding to stop and discard even a late response.
    return yield* Effect.acquireUseRelease(
      Effect.try({
        try() {
          const controller = new AbortController();
          const response = namespace.getByName(scope).fetch(
            new Request("https://coordinator.invalid" + path, {
              method: "POST",
              body,
              headers,
              signal: controller.signal,
            }),
          );
          return { controller, response };
        },
        catch: unavailable,
      }),
      ({ response }) =>
        Effect.gen(function* () {
          const result = yield* Effect.tryPromise({
            try: () => response,
            catch: unavailable,
          });
          if (!result.ok) return yield* Effect.fail(error(result.status));
          const source = result.body;
          if (!source) return yield* Effect.fail(unavailable());
          const text = yield* Stream.fromReadableStream({
            // Release the reader first. The outer finalizer aborts the
            // request before waiting for a producer that may need that signal.
            releaseLockOnEnd: true,
            evaluate: () => source,
            onError: unavailable,
          }).pipe(Stream.decodeText(), Stream.mkString);
          return {
            body: text,
            servingBy: result.headers.get(releaseServingByHeader),
          };
        }),
      ({ controller, response }, exit) =>
        Effect.promise(async () => {
          if (exit._tag === "Success") return;
          controller.abort();
          const result = await response.catch(() => undefined);
          await result?.body?.cancel().catch(() => undefined);
        }),
    );
  });
  const invoke = Effect.fn("environment.view")(function* (
    action?: typeof EnvironmentInput.Type,
  ) {
    const value = yield* send(
      "/_environment",
      action
        ? yield* Schema.encodeEffect(Schema.fromJsonString(EnvironmentInput))(
            action,
          ).pipe(Effect.mapError(unavailable))
        : "{}",
    );
    const view = yield* Schema.decodeEffect(
      Schema.fromJsonString(EnvironmentView),
    )(value.body, strict).pipe(Effect.mapError(unavailable));
    if (view.scope !== scope) return yield* Effect.fail(unavailable());
    return view;
  });
  const session: EnvironmentSession = {
    get: () => invoke(),
    act: (input) => invoke(input),
  };
  const readState = (path: "/_serving" | "/_status") =>
    send(path, "{}").pipe(
      Effect.flatMap(({ body, servingBy }) =>
        Schema.decodeEffect(Schema.fromJsonString(State))(body, strict).pipe(
          Effect.mapError(unavailable),
          Effect.map((state) => {
            const time = servingBy === null ? undefined : Number(servingBy);
            return {
              state,
              ...(Schema.is(ReleaseServingTime)(time)
                ? { servingBy: time }
                : {}),
            };
          }),
        ),
      ),
    );
  const origin = new URL(req.url).origin;
  const runnerSchema = Schema.Struct({
    origin: Origin,
    kind: Schema.Literal("runner"),
    id: UpdateId,
  });
  const runner = Effect.fn("environment.runnerPreflight")(function* (
    id: typeof UpdateId.Type,
  ) {
    const body = yield* Schema.encodeEffect(
      Schema.fromJsonString(runnerSchema),
    )({
      kind: "runner",
      id,
      origin: yield* Schema.decodeEffect(Origin)(origin).pipe(
        Effect.mapError(unavailable),
      ),
    }).pipe(Effect.mapError(unavailable));
    const reply = yield* Schema.decodeEffect(
      Schema.fromJsonString(runnerSchema),
    )((yield* send("/_platform", body)).body, strict).pipe(
      Effect.mapError(unavailable),
    );
    if (reply.id !== id || reply.origin !== origin)
      return yield* Effect.fail(error(409));
  });
  const gateway = Effect.fn("environment.gatewayPreflight")(function* (
    body: string,
  ) {
    const decode = Schema.decodeEffect(Schema.fromJsonString(GatewayPreflight));
    const input = yield* decode(body, strict).pipe(
      Effect.mapError(() => error(400)),
    );
    if (input.scope !== scope || input.origin !== origin)
      return yield* Effect.fail(error(409));
    const reply = yield* decode(
      (yield* send("/_platform", body)).body,
      strict,
    ).pipe(Effect.mapError(unavailable));
    if (!Schema.toEquivalence(GatewayPreflight)(reply, input))
      return yield* Effect.fail(error(409));
    return reply;
  });
  const status = readState("/_status");
  return {
    runner,
    gateway,
    session,
    status,
    state: status.pipe(Effect.map(({ state }) => state)),
    serving: readState("/_serving").pipe(Effect.map(({ state }) => state)),
  };
});
export type ConnectedEnvironment = Effect.Success<
  ReturnType<typeof environmentBinding>
>;
