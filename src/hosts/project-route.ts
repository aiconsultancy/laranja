import { type Clock, DateTime, Effect, Schema } from "effect";

import { outcomePath, outcomeUrl } from "./dashboard-outcome.ts";
import {
  comparisonError,
  outcomeError,
  outcomePage,
  settingsPage,
  settingsError,
} from "./dashboard.ts";
import type { ProductionRelease } from "./environment-contract.ts";
import { parseRecoveryFrame } from "./environment-protocol.ts";
import {
  checkedInput,
  commandBody,
  form,
  type PipelineHandoff,
} from "./gateway-input.ts";
import { ManagedTestHistory } from "./managed-run-contract.ts";
import { observation } from "./observation.ts";
import {
  OutcomeDecision,
  OutcomeMeasurement,
  OutcomeRelease,
  outcomeRecords,
  outcomeScope,
  outcomeStatus,
} from "./outcome-record.ts";
import {
  ConfigApplyInput,
  ConfigPlanInput,
  projectConfig,
} from "./project-config.ts";
import { projectCall, type ProjectSession } from "./project-operations.ts";
import { readEvidence } from "./release-evidence.ts";
import type { Store } from "./store.ts";
import type { verificationClock } from "./verification-clock.ts";
import { watchEvents, WatchQuery } from "./watch-events.ts";

const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const error = (status: number) => new Response(null, { status, headers });
const redirect = (Location: string) =>
  new Response(null, { status: 303, headers: { ...headers, Location } });
// Workspace paths. The gateway dispatches MCP separately from projectRoute.
export const projectPaths = [
  "/p/mcp",
  "/p/project",
  "/p/settings",
  "/p/events",
  outcomePath,
];

const currentOutcome = Effect.fn("project.currentOutcome")(function* (
  store: Store,
  production: () => Effect.Effect<ProductionRelease, Response>,
) {
  const {
    state: { current, currentEvidence, generation },
  } = yield* production();
  if (!current || !currentEvidence) return yield* Effect.fail(error(404));
  const proof = yield* readEvidence(store, currentEvidence).pipe(
    Effect.mapError(({ reason }) =>
      error(reason === "evidence-missing" ? 404 : 503),
    ),
  );
  return yield* Schema.decodeEffect(OutcomeRelease)({
    changeId: proof.receipt.changeId,
    release: current,
    generation,
  }).pipe(Effect.mapError(() => error(503)));
});

type DashboardSession = ProjectSession & {
  readonly currentOutcome: ReturnType<typeof currentOutcome>;
};

// Only the trusted, in-process host can attach a selected managed preview.
// No HTTP parameter or deployment binding resolves a reader.
export type PipelineReader = (
  actor: ProjectSession["actor"],
  request: Request,
  policy: () => string,
  clock: Clock.Clock,
  authorized: () => boolean,
) =>
  | {
      readonly read: NonNullable<
        ReturnType<NonNullable<ProjectSession["pipeline"]>>
      >;
      readonly current: () => boolean;
    }
  | undefined;

// Delay private binding access until tool discovery or this read. The
// final check runs after encoding and request cleanup, just before delivery.
const historyFor = Schema.toEquivalence(ManagedTestHistory.fields.scope);
export function withPipeline(
  base: DashboardSession,
  preview: PipelineReader | undefined,
  request: Request,
  {
    currentPolicy,
    policy,
    assertion,
    verification,
    retainHistoryCheck,
  }: {
    retainHistoryCheck: typeof PipelineHandoff.Service;
    currentPolicy: () => string;
    policy: string;
    assertion: string | null;
    verification: ReturnType<typeof verificationClock> | undefined;
  },
) {
  let selected: ReturnType<PipelineReader>;
  // An admitted CLI call belongs to this read even without a selected scope.
  let requested = Boolean(retainHistoryCheck);
  let failed = false;
  let refused = false;
  const unchanged = (stage?: "discovery") => {
    // Even an unscoped tool list needs a final signed session check.
    if (stage === "discovery") requested = true;
    if (refused || !verification) return false;
    try {
      const changed =
        policy !== currentPolicy() ||
        assertion !== request.headers.get("Cf-Access-Jwt-Assertion");
      const local = !retainHistoryCheck || retainHistoryCheck.current();
      const now = verification.clock.currentTimeMillisUnsafe();
      refused =
        changed ||
        !verification.validAt(base.actor.sessionActiveAt, now, now) ||
        !local ||
        request.signal.aborted;
    } catch {
      refused = true;
    }
    return !refused;
  };
  const pipeline = () => {
    requested = true;
    try {
      if (!preview || !verification || !unchanged()) return;
      // Direct project history belongs to the CLI. A regular signed
      // request can use the separate MCP endpoint.
      if (
        !retainHistoryCheck &&
        new URL(request.url).pathname === "/p/project"
      ) {
        refused = true;
        return;
      }
      selected ??= preview(
        base.actor,
        request,
        currentPolicy,
        verification.clock,
        unchanged,
      );
      if (!unchanged()) return;
      return selected?.read.pipe(
        Effect.flatMap((data) =>
          Schema.decodeEffect(ManagedTestHistory)(data, {
            onExcessProperty: "error",
          }),
        ),
        Effect.exit,
        Effect.flatMap((result) =>
          result._tag === "Success" &&
          base.actor.changeScope &&
          historyFor(base.actor.changeScope, result.value.scope)
            ? Effect.succeed(result.value)
            : Effect.fail(error(403)),
        ),
        Effect.tapError(() =>
          Effect.sync(() => {
            failed = true;
          }),
        ),
      );
    } catch {
      if (selected) failed = true;
      return;
    }
  };
  const handoff = (response: Response) => {
    if (refused) return error(403);
    try {
      if (!selected) return unchanged() ? response : error(403);
      const current = () =>
        selected?.current() === true && unchanged() && !failed;
      if (!current()) return error(403);
      if (
        response.status === 200 &&
        new URL(request.url).pathname === "/p/project" &&
        retainHistoryCheck &&
        (!retainHistoryCheck.retain(request, response, current) || !current())
      )
        return error(403);
      return response;
    } catch {
      return error(403);
    }
  };
  const prepare = (response: Response) => {
    if (refused) return error(403);
    return requested ? () => handoff(response) : response;
  };
  return {
    current: preview && verification ? unchanged : undefined,
    project:
      preview && verification
        ? { ...base, pipeline, dispatchCurrent: unchanged }
        : base,
    prepare: <E>(response: Effect.Effect<Response, E>) =>
      Effect.match(response, {
        onSuccess: prepare,
        onFailure: (failure) =>
          prepare(failure instanceof Response ? failure : error(503)),
      }),
  };
}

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
): DashboardSession {
  return {
    actor,
    ...(environment ? { environment } : {}),
    config: projectConfig(store, actor),
    evidence: observation(store, actor, () =>
      production().pipe(Effect.map(({ state }) => state)),
    ),
    outcomes: outcomeRecords(store, actor, authenticate, production),
    currentOutcome: currentOutcome(store, production),
    events: (q) => watchEvents(q, read, signal),
  };
}

const strict = { onExcessProperty: "error" } as const;
const wholeNumber = (text: string | undefined) =>
  text && /^(0|[1-9][0-9]*)$/.test(text) ? Number(text) : undefined;

function parseObservationTime(text: string | undefined) {
  const parts = text?.match(
    /^(\d{4}|[1-9]\d{4,5})(-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/,
  );
  if (!parts) return;
  const [, year = "", dateAndMinute, seconds = "00", millis = ""] = parts;
  const isoYear = year.length > 4 ? "+" + year.padStart(6, "0") : year;
  const iso = `${isoYear}${dateAndMinute}:${seconds}.${millis.padEnd(3, "0")}Z`;
  const utc = DateTime.make(iso);
  if (utc._tag === "Some" && DateTime.formatIso(utc.value) === iso)
    return utc.value.epochMilliseconds;
  return undefined;
}

function parsePercentage(text: string | undefined) {
  if (!text || !/^(?:0|[1-9][0-9]{0,2})(?:\.[0-9]{1,2})?$/.test(text)) return;
  const [whole, fraction = ""] = text.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

const submitOutcome = Effect.fn("project.submitOutcome")(function* (
  request: Request,
  session: ProjectSession,
  release: typeof OutcomeRelease.Type,
) {
  const fields = yield* form(request, 16384);
  const { action, observedAt, percent, valueBasisPoints, reason } =
    Object.fromEntries(fields);
  if (action === "record") {
    const input = Schema.decodeUnknownOption(OutcomeMeasurement)({
      ...release,
      observedAt: parseObservationTime(observedAt),
      valueBasisPoints: parsePercentage(percent),
    });
    if (fields.size !== 3 || input._tag === "None")
      return yield* Effect.fail(error(400));
    yield* session.outcomes.record(input.value);
  } else if (action === "accept") {
    const input = Schema.decodeUnknownOption(OutcomeDecision)({
      ...release,
      observedAt: wholeNumber(observedAt),
      valueBasisPoints: wholeNumber(valueBasisPoints),
      reason: reason?.replaceAll("\r\n", "\n"),
    });
    if (fields.size !== 4 || input._tag === "None")
      return yield* Effect.fail(error(400));
    yield* session.outcomes.accept(input.value);
  } else return yield* Effect.fail(error(400));
  return redirect(outcomeUrl(release));
});

const outcome = Effect.fn("project.outcome")(function* (
  request: Request,
  session: DashboardSession,
) {
  if (!outcomeScope(session.actor, "read")) return outcomeError(403);
  if (request.method !== "GET" && request.method !== "POST")
    return outcomeError(405);
  const params = new URL(request.url).searchParams;
  if (!params.size && request.method === "GET") {
    return yield* session.currentOutcome.pipe(
      Effect.flatMap(session.outcomes.get),
      Effect.flatMap(outcomePage),
      Effect.catch((failure) =>
        Effect.succeed(
          outcomeError(
            failure instanceof Response
              ? failure.status
              : outcomeStatus(failure),
          ),
        ),
      ),
    );
  }
  const { generation, ...pin } = Object.fromEntries(params);
  const release = Schema.decodeUnknownOption(OutcomeRelease)(
    { ...pin, generation: wholeNumber(generation) },
    strict,
  );
  if (params.size !== 3 || release._tag === "None") return outcomeError(400);
  const reply =
    request.method === "GET"
      ? session.outcomes.get(release.value).pipe(Effect.flatMap(outcomePage))
      : submitOutcome(request, session, release.value);
  return yield* reply.pipe(
    Effect.catch((failure) => {
      if (failure instanceof Response)
        return Effect.succeed(outcomeError(failure.status, release.value));
      return Effect.succeed(
        outcomeError(
          outcomeStatus(failure),
          release.value,
          failure.reason === "unproven-window",
        ),
      );
    }),
  );
});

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
  session: DashboardSession,
  current: (() => boolean) | undefined,
) {
  if (!session.actor.changeScope) return error(404);
  if (path === outcomePath) return yield* outcome(request, session);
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
  const body = yield* checkedInput(
    request,
    current,
    commandBody(request, 16384, session.environment?.closeRecovery),
  );
  const params = session.environment?.recovery
    ? parseRecoveryFrame(body)
    : Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(body);
  if (params._tag === "None") return error(400);
  return Response.json(yield* projectCall(session, params.value), { headers });
});
