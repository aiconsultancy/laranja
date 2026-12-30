import { Effect } from "effect";

import { JoinAccessVerification, type verifier } from "./access.ts";
import {
  environmentBinding,
  guardRecovery,
  type ConnectedEnvironment,
  type EnvironmentBindings,
} from "./environment-binding.ts";
import { recoveryReader } from "./environment-contract.ts";
import { admitPipeline, deliverResponse } from "./gateway-input.ts";
import { recoveryMcp } from "./mcp.ts";
import { error } from "./preview-receipt.ts";
import { projectRoute, type projectSession } from "./project-route.ts";

type Authorize = ReturnType<typeof verifier>;
type Actor = Effect.Success<ReturnType<Authorize>>;

// Select the profile before admitting any local handoff. The ordinary
// handler alone can select a Pipeline or defer delivery until after cleanup.
export function gatewayRoute<B extends EnvironmentBindings, E>(
  handle: (
    request: Request,
    env: B,
  ) => Effect.Effect<Response | (() => Response), E>,
  {
    authorize,
    session,
    environmentDashboard,
    scopedInput,
    installed,
  }: {
    readonly authorize: Authorize;
    readonly session: (
      env: B,
      request: Request,
      actor: Actor,
      environment: ConnectedEnvironment,
    ) => ReturnType<typeof projectSession>;
    readonly environmentDashboard: (
      request: Request,
      actor: Actor,
      environment: ConnectedEnvironment,
    ) => Effect.Effect<Response, Response>;
    readonly scopedInput: (path: string) => boolean;
    readonly installed: boolean;
  },
) {
  // The operator profile has no fallback to serving, pilot commands, or
  // other project and dashboard routes, even if its binding is incomplete.
  const recovery = Effect.fn("gateway.recovery")(function* (
    request: Request,
    env: B,
  ) {
    const path = new URL(request.url).pathname;
    const method = request.method;
    const dashboard = path === "/p/environment" && method === "GET";
    const api =
      method === "POST" && (path === "/p/mcp" || path === "/p/project");
    if (!dashboard && !api) return error(403);
    const actor = yield* authorize(env.ACCESS_POLICY, request);
    if (!actor.changeScope || !actor.allowed("read")) return error(403);
    const environment = yield* environmentBinding(env, request);
    if (!environment?.session.recovery) return error(503);
    if (dashboard)
      return yield* environmentDashboard(request, actor, environment);
    const project = session(env, request, actor, environment);
    if (path === "/p/project")
      return yield* projectRoute(path, request, project, undefined);
    return yield* recoveryMcp(request, project);
  });

  return (request: Request, env: B) =>
    Effect.gen(function* () {
      if (!(recoveryReader in env))
        return yield* admitPipeline(
          request,
          { installed, scoped: scopedInput(new URL(request.url).pathname) },
          handle(request, env),
        );
      const window = env[recoveryReader];
      return yield* admitPipeline(
        request,
        {
          closeRecovery() {
            if (typeof window?.close === "function") window.close();
          },
        },
        // Install admission cleanup before touching fallible request metadata.
        Effect.suspend(() =>
          guardRecovery(
            request,
            window,
            recovery(request, env).pipe(
              Effect.provideService(JoinAccessVerification, true),
            ),
          ),
        ).pipe(Effect.catchDefect(() => Effect.fail(error(503)))),
      );
    }).pipe(
      Effect.catch((e) =>
        Effect.succeed(e instanceof Response ? e : error(503)),
      ),
      Effect.flatMap(deliverResponse),
    );
}
