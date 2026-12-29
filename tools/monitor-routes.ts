import { Clock, Effect, Option, Schema } from "effect";

import { Principal } from "../src/release/index.ts";
import { capture, Release, Scope, Timestamp } from "./diagnostic-snapshot.ts";

const maxWindows = 3;
export const lifetimeMs = 60_000;

const Target = Schema.Struct({
  scope: Scope,
  candidate: Release,
  serving: Schema.NullOr(Release),
});
export const Watch = Schema.Struct({
  ...Target.fields,
  observer: Principal.check(Schema.isStartingWith("service:")),
});
export const Heartbeat = Schema.Struct({
  ...Watch.fields,
  receivedAt: Timestamp.pipe(Schema.brand("HeartbeatReceivedAt")),
});

const strict = { onExcessProperty: "error" } as const;
const decodeWatch = Schema.decodeUnknownOption(Watch, strict);
const decodeHeartbeat = Schema.decodeUnknownOption(Heartbeat, strict);
const sameTarget = Schema.toEquivalence(Target);

type Snapshot = Exclude<
  Effect.Success<ReturnType<typeof capture>>,
  { readonly capture: "rejected" }
>;
type History = Snapshot["routeHistory"]["candidate"];

interface Window {
  /** Authenticated sender from the receiver, never taken from the body. */
  readonly observer: typeof Principal.Type;
  readonly body: ReadableStream<Uint8Array>;
}

export function heartbeatAt(
  watch: typeof Watch.Type,
  receipt: unknown,
  start: number,
  now: number,
) {
  if (receipt === null) return "missing";
  const decoded = decodeHeartbeat(receipt);
  if (Option.isNone(decoded)) return "invalid";
  const pulse = decoded.value;
  if (
    pulse.observer !== watch.observer ||
    !sameTarget(watch, pulse) ||
    pulse.receivedAt > start ||
    now < start
  )
    return "invalid";
  return now - pulse.receivedAt < lifetimeMs ? "current" : "expired";
}

function health(latest: History | undefined, now: number) {
  const sample = latest?.latest;
  if (
    !sample ||
    now - sample.at >= lifetimeMs ||
    sample.outcome === "conflicting"
  )
    return "unknown";
  if (sample.status === null) return "unreachable";
  if (latest.lastReliable?.at !== sample.at) return "unknown";
  return sample.status >= 400 || sample.outcome === "failure"
    ? "unhealthy"
    : "healthy";
}

function compare(
  histories: ReadonlyArray<History>,
  current: boolean,
  now: number,
) {
  return {
    samples: histories.map((history) => history.latest),
    lastReliable:
      histories.findLast((history) => history.lastReliable)?.lastReliable ??
      null,
    status: current ? health(histories.at(-1), now) : "unknown",
  } as const;
}

function oneAttempt(history: History, startedAt: typeof Timestamp.Type) {
  return (
    !history.first ||
    (history.first.at >= startedAt && history.first.at === history.latest?.at)
  );
}

/** Never splice overlapping or replayed summaries. They may disagree on an
 * intermediate sample that one of the two summaries no longer carries. */
function select(
  watch: typeof Watch.Type,
  snapshots: ReadonlyArray<Snapshot | null>,
  start: number,
) {
  const candidate: History[] = [];
  const serving: History[] = [];
  let previous = 0;
  for (const snapshot of snapshots) {
    if (
      !snapshot ||
      !sameTarget(watch, snapshot) ||
      snapshot.capturedAt > start ||
      snapshot.routeStartedAt === null ||
      snapshot.routeStartedAt <= previous ||
      snapshot.omissions.malformed > 0 ||
      snapshot.omissions.scopeMismatch > 0 ||
      snapshot.omissions.outsideWindow > 0
    )
      break;
    const routes = snapshot.routeHistory;
    if (
      !oneAttempt(routes.candidate, snapshot.routeStartedAt) ||
      (routes.serving && !oneAttempt(routes.serving, snapshot.routeStartedAt))
    )
      break;
    candidate.push(routes.candidate);
    if (routes.serving) serving.push(routes.serving);
    previous = snapshot.capturedAt;
  }
  return {
    candidate,
    serving,
    accepted: candidate.length > 0 && candidate.length === snapshots.length,
  };
}

function readWindow(watch: typeof Watch.Type, window: Window) {
  if (window.observer !== watch.observer || window.body.locked)
    return Effect.succeed(null);
  return capture(window.body, "route-window").pipe(
    Effect.map((snapshot) =>
      snapshot.capture === "rejected" ? null : snapshot,
    ),
  );
}

const advisory = {
  advisory: true,
  recoveryDecision: "not-made",
  customerImpact: "unknown",
} as const;

/** Offline replay. The monitor supplies the pins and heartbeat receipt independently of the windows. */
export const monitorRoutes = Effect.fn("RouteMonitor.compare")(function* (
  pins: unknown,
  receipt: unknown,
  windows: ReadonlyArray<Window>,
) {
  const decoded = decodeWatch(pins);
  if (Option.isNone(decoded))
    return {
      ...advisory,
      progression: "hold",
      recommendation: "check-pins",
    } as const;
  const watch = decoded.value;
  const start = yield* Clock.currentTimeMillis;
  const snapshots = yield* Effect.forEach(
    windows.length <= maxWindows ? windows : [],
    (window) => readWindow(watch, window),
    { concurrency: maxWindows },
  );
  const now = yield* Clock.currentTimeMillis;
  const heartbeat = heartbeatAt(watch, receipt, start, now);
  const routes = select(watch, snapshots, start);
  const { accepted } = routes;
  const current = accepted && heartbeat === "current";
  const candidate = compare(routes.candidate, current, now);
  const serving = watch.serving ? compare(routes.serving, current, now) : null;
  const recommendation = () => {
    if (heartbeat !== "current") return "alert-observer-loss";
    if (!accepted) return "check-windows";
    if (serving && serving.status !== "healthy") return "check-serving-route";
    if (candidate.status !== "healthy") return "check-candidate-route";
    return "none";
  };
  const action = recommendation();
  return {
    ...advisory,
    watch,
    checkedAt: now,
    heartbeat,
    accepted,
    candidate,
    serving,
    progression: action === "none" ? "not-assessed" : "hold",
    recommendation: action,
  } as const;
});
