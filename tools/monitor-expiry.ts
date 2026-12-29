import { Clock, Effect, Option, Schema } from "effect";

import { Timestamp } from "../src/hosts/diagnostic-contract.ts";
import { Principal } from "../src/release/index.ts";
import { heartbeatAt, lifetimeMs, Watch } from "./monitor-routes.ts";

// Private operator records. A slot identifies one monitored dependency
// within a service. Do not put credentials, hostnames or provider IDs here.
export const ExpiryWatch = Schema.Struct({
  routes: Watch,
  slot: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.brand("ServiceDependencySlot"),
  ),
  kind: Schema.Literals(["credential", "domain", "certificate"]),
  owner: Principal,
  warnAt: Timestamp.pipe(Schema.brand("RenewalWarningAt")),
  expiresAt: Timestamp.pipe(Schema.brand("DependencyExpiry")),
}).check(Schema.makeFilter(({ warnAt, expiresAt }) => warnAt < expiresAt));

export const Retest = Schema.Struct({
  watch: ExpiryWatch,
  measuredAt: Timestamp.pipe(Schema.brand("DependencyMeasuredAt")),
  result: Schema.Literals(["passed", "failed"]),
});

const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownOption(ExpiryWatch, strict);
const decodeTest = Schema.decodeUnknownOption(Retest, strict);
const same = Schema.toEquivalence(ExpiryWatch);
const checks = {
  credential: { risk: "access-loss", retest: "verify-authorized-operation" },
  domain: { risk: "routing-loss", retest: "verify-domain-and-dns" },
  certificate: { risk: "tls-failure", retest: "verify-tls" },
} as const;
const advice = {
  advisory: true,
  progression: "hold",
  recoveryDecision: "not-made",
  customerImpact: "unknown",
} as const;

// A live pulse cannot refresh an earlier check. A missing pulse cannot
// conceal a known expiry. Neither signal can clear an incident by itself.
export const monitorExpiry = Effect.fn("ExpiryMonitor.compare")(function* (
  pins: unknown,
  pulse: unknown,
  measurement: unknown,
) {
  const selected = decode(pins);
  if (Option.isNone(selected))
    return { ...advice, recommendation: "check-pins" } as const;
  const watch = selected.value;
  const start = yield* Clock.currentTimeMillis;
  const test = Option.getOrUndefined(decodeTest(measurement));
  const now = yield* Clock.currentTimeMillis;
  return expiryAt(watch, pulse, test, start, now);
});

// The signed owner pull uses the same decision synchronously under its
// final assignment and delivery fence.
export function expiryAt(
  watch: typeof ExpiryWatch.Type,
  pulse: unknown,
  test: typeof Retest.Type | undefined,
  start: number,
  now: number,
) {
  if (!Schema.is(Timestamp)(start) || !Schema.is(Timestamp)(now) || now < start)
    return { ...advice, recommendation: "check-clock" } as const;
  const heartbeat = heartbeatAt(watch.routes, pulse, start, now);
  const last =
    test && test.measuredAt <= start && same(watch, test.watch)
      ? { measuredAt: test.measuredAt, result: test.result }
      : null;
  const result =
    last && heartbeat === "current" && now - last.measuredAt < lifetimeMs
      ? last.result
      : "unknown";
  const renewal =
    now >= watch.expiresAt
      ? "expired"
      : now >= watch.warnAt
        ? "due"
        : "not-due";
  const next = () => {
    if (heartbeat !== "current") return "alert-observer-loss";
    if (renewal === "expired") return "restore-and-retest";
    if (result !== "passed") return "check-dependency";
    if (renewal === "due") return "renew-and-retest";
    return "none";
  };
  const recommendation = next();
  return {
    ...advice,
    watch,
    ...checks[watch.kind],
    checkedAt: Timestamp.make(now),
    heartbeat,
    last,
    result,
    renewal,
    recommendation,
    progression: recommendation === "none" ? "not-assessed" : "hold",
  } as const;
}
