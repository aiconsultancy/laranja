import { Effect, Schema } from "effect";

import { comparisonError, settingsPage, settingsError } from "./dashboard.ts";
import type { ProductionRelease } from "./environment-contract.ts";
import { commandBody, form } from "./gateway-input.ts";
import { observation } from "./observation.ts";
import { outcomeRecords } from "./outcome-record.ts";
import {
  ConfigApplyInput,
  ConfigPlanInput,
  projectConfig,
} from "./project-config.ts";
import { projectCall, type ProjectSession } from "./project-operations.ts";
import type { Store } from "./store.ts";
import { watchEvents, WatchQuery } from "./watch-events.ts";

const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const error = (status: number) => new Response(null, { status, headers });
const redirect = (Location: string) =>
  new Response(null, { status: 303, headers: { ...headers, Location } });
export function projectSession(
  store: Store,
  actor: ProjectSession["actor"],
  {
    signal,
    environment,
    authenticate,
  }: {
    signal: AbortSignal;
    environment: ProjectSession["environment"];
    authenticate: Effect.Effect<ProjectSession["actor"], Response>;
  },
  production: () => Effect.Effect<ProductionRelease, Response>,
  read: Parameters<typeof watchEvents>[1],
): ProjectSession {
  return {
    actor,
    ...(environment ? { environment } : {}),
    config: projectConfig(store, actor),
    evidence: observation(store, actor, () =>
      production().pipe(Effect.map(({ state }) => state)),
    ),
    outcomes: outcomeRecords(store, actor, authenticate, production),
    events: (q) => watchEvents(q, read, signal),
  };
}

const strict = { onExcessProperty: "error" } as const;
const settings = Effect.fn("project.settings")(function* (
  request: Request,
  session: ProjectSession,
) {
  const { config, actor, evidence } = session;
  if (request.method === "GET") {
    const current = yield* config.get({});
    const report = actor.allowed("status")
      ? yield* evidence.get({}).pipe(Effect.orElseSucceed(() => null))
      : undefined;
    return yield* settingsPage({
      config: current,
      ...(report !== undefined ? { observation: report } : {}),
    });
  }
  if (request.method !== "POST") return error(405);
  const fields = yield* form(request, 4096);
  const { action, expected, warningHours, ...rest } =
    Object.fromEntries(fields);
  if (
    fields.size !== Object.keys(rest).length + 3 ||
    !expected ||
    !warningHours ||
    !/^(0|[1-9][0-9]*)$/.test(expected) ||
    !/^(0|[1-9][0-9]*)$/.test(warningHours)
  )
    return error(400);
  const args = {
    ...rest,
    expected: Number(expected),
    warningHours: Number(warningHours),
  };
  if (action === "plan") {
    const q = Schema.decodeUnknownOption(ConfigPlanInput)(args, strict);
    if (q._tag === "None") return error(400);
    const plan = yield* config.plan(q.value);
    return yield* settingsPage({ config: plan.current, plan });
  }
  if (action !== "apply") return error(400);
  const q = Schema.decodeUnknownOption(ConfigApplyInput)(args, strict);
  if (q._tag === "None") return error(400);
  yield* config.apply(q.value);
  return redirect("/p/settings");
});
export const projectRoute = Effect.fn("project.route")(function* (
  path: string,
  request: Request,
  session: ProjectSession,
) {
  if (!session.actor.changeScope) return error(404);
  if (path === "/p/settings") {
    const response = yield* settings(request, session).pipe(
      Effect.catch((e) => Effect.succeed(e)),
    );
    return response.status >= 400 ? settingsError(response.status) : response;
  }
  if (request.method !== "POST") return error(405);
  if (path === "/p/events") {
    const fields = yield* form(request, 4096);
    const input = Schema.decodeUnknownOption(Schema.fromJsonString(WatchQuery))(
      fields.get("query"),
      strict,
    );
    if (fields.size !== 1 || input._tag === "None") return error(400);
    const page = yield* session
      .events(input.value)
      .pipe(Effect.catch((failure) => Effect.succeed(failure)));
    if (page instanceof Response)
      return comparisonError(page.status, input.value.changeId);
    return redirect(
      "/p/changes?changeId=" + encodeURIComponent(page.cursor.changeId),
    );
  }
  const body = yield* commandBody(request, 16384);
  const params = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(
    body,
  );
  if (params._tag === "None") return error(400);
  return Response.json(yield* projectCall(session, params.value), { headers });
});
