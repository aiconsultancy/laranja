import { Clock, Effect, Option, Schema } from "effect";

import { Timestamp } from "../src/hosts/diagnostic-contract.ts";
import { CliDigest } from "../src/hosts/runner.ts";
import { ExpiryWatch, Retest } from "./monitor-expiry.ts";
import { heartbeatAt, lifetimeMs } from "./monitor-routes.ts";

const { routes, slot, owner } = ExpiryWatch.fields;
const { measuredAt } = Retest.fields;
const Integration = Schema.Struct({
  routes,
  slot,
  owner,
  kind: Schema.Literals(["git", "webhook", "registry", "tunnel"]),
});
const Runner = Schema.Struct({
  routes,
  slot,
  owner,
  kind: Schema.Literal("runner"),
  expectedCli: CliDigest,
});
export const DependencyWatch = Schema.Union([Integration, Runner]);

// A runner cannot report a pass. Compare the observed executable independently.
export const DependencyProbe = Schema.Union([
  Schema.Struct({
    watch: Integration,
    measuredAt,
    result: Schema.Literal("passed"),
  }),
  Schema.Struct({
    watch: Runner,
    measuredAt,
    result: Schema.Literal("available"),
    activeCli: CliDigest,
  }),
  Schema.Struct({
    watch: DependencyWatch,
    measuredAt,
    result: Schema.Literals(["failed", "unreachable"]),
  }),
]);

const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownOption(DependencyWatch, strict);
const decodeProbe = Schema.decodeUnknownOption(DependencyProbe, strict);
const same = Schema.toEquivalence(DependencyWatch);
const checks = {
  git: { risk: "source-read-failure", retest: "verify-repository-read" },
  webhook: { risk: "missed-change", retest: "verify-event-receipt" },
  registry: { risk: "pull-failure", retest: "verify-artefact-pull" },
  tunnel: { risk: "backend-unreachable", retest: "verify-tunnel-route" },
  runner: { risk: "build-failure", retest: "verify-runner-and-version" },
} as const;

function observation(probe: typeof DependencyProbe.Type) {
  const { measuredAt: at } = probe;
  if (probe.result !== "available")
    return { measuredAt: at, result: probe.result } as const;
  return {
    measuredAt: at,
    activeCli: probe.activeCli,
    result:
      probe.activeCli === probe.watch.expectedCli ? "passed" : "version-skew",
  } as const;
}

// Keep the last conclusive observation across a gap. Never use it as a fallback pass.
function select(
  watch: typeof DependencyWatch.Type,
  attempts: ReadonlyArray<unknown>,
  start: number,
) {
  let latest: ReturnType<typeof observation> | null = null;
  let lastReliable: ReturnType<typeof observation> | null = null;
  if (!Array.isArray(attempts) || attempts.length > 3)
    return { latest, lastReliable };
  for (const attempt of attempts) {
    const probe = Option.getOrUndefined(decodeProbe(attempt));
    if (
      !probe ||
      !same(watch, probe.watch) ||
      probe.measuredAt > start ||
      (latest && probe.measuredAt <= latest.measuredAt)
    )
      return { latest: null, lastReliable };
    latest = observation(probe);
    if (latest.result !== "unreachable") lastReliable = latest;
  }
  return { latest, lastReliable };
}

const advice = {
  advisory: true,
  progression: "hold",
  recoveryDecision: "not-made",
  customerImpact: "unknown",
} as const;

export const monitorDependency = Effect.fn("DependencyMonitor.compare")(
  function* (pins: unknown, pulse: unknown, attempts: ReadonlyArray<unknown>) {
    const selected = decode(pins);
    if (Option.isNone(selected))
      return { ...advice, recommendation: "check-pins" } as const;
    const watch = selected.value;
    const start = yield* Clock.currentTimeMillis;
    const history = select(watch, attempts, start);
    const now = yield* Clock.currentTimeMillis;
    if (
      !Schema.is(Timestamp)(start) ||
      !Schema.is(Timestamp)(now) ||
      now < start
    )
      return { ...advice, recommendation: "check-clock" } as const;
    const heartbeat = heartbeatAt(watch.routes, pulse, start, now);
    const result =
      history.latest &&
      heartbeat === "current" &&
      now - history.latest.measuredAt < lifetimeMs
        ? history.latest.result
        : "unknown";
    const next = () => {
      if (heartbeat !== "current") return "alert-observer-loss";
      return result === "passed" ? "none" : "check-dependency";
    };
    const recommendation = next();
    return {
      ...advice,
      watch,
      ...checks[watch.kind],
      checkedAt: Timestamp.make(now),
      heartbeat,
      ...history,
      result,
      recommendation,
      progression: recommendation === "none" ? "not-assessed" : "hold",
    } as const;
  },
);
