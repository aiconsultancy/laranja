import { Clock, Effect, Option, Schema } from "effect";

import { grantsFor, Policy, type verifier } from "../../src/hosts/access.ts";
import { PlatformInstallation } from "../../src/hosts/platform-evidence.ts";
import { expiryAt, ExpiryWatch, Retest } from "../../tools/monitor-expiry.ts";
import { Heartbeat } from "../../tools/monitor-routes.ts";
import { recoveryClock } from "./hold-clock.ts";
import {
  independentObserver,
  Registration,
  servingSubject,
  Subject,
} from "./incident-journal.ts";
import { active, grant } from "./permissions.ts";

// Retain independently of the reader and of the current service directory.
export const RenewalAssignment = Schema.Struct({
  installation: PlatformInstallation,
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
  team: Policy.fields.grants.value.fields.team,
  watch: ExpiryWatch,
});
export const RenewalSource = Schema.Struct({
  assignment: RenewalAssignment,
  registration: Registration,
  pulse: Schema.NullOr(Heartbeat),
  retest: Schema.NullOr(Retest),
});

type Decision = Extract<
  ReturnType<typeof expiryAt>,
  { readonly watch: unknown }
>;
function warning(decision: Decision) {
  const { watch, renewal, checkedAt, risk, retest, recommendation } = decision;
  const { organizationId, projectId, environment, serviceId } =
    watch.routes.scope;
  return {
    organizationId,
    projectId,
    environment,
    serviceId,
    slot: watch.slot,
    kind: watch.kind,
    expiresAt: watch.expiresAt,
    renewal,
    checkedAt,
    risk,
    retest,
    recommendation,
    advisory: true,
  } as const;
}

const assertion = "Cf-Access-Jwt-Assertion";
const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownOption(RenewalSource, strict);
const sameAssignment = Schema.toEquivalence(RenewalAssignment);
const sameSource = Schema.toEquivalence(RenewalSource);
const sameSubject = Schema.toEquivalence(Subject);
const denied = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });

// Local pull only. No caller-supplied recipient, evidence, link or action.
// The host fences its final directory read and synchronous handoff together.
export const pullRenewalWarning = Effect.fn("monitor.pullRenewal")(
  function* (
    retained: unknown,
    current: () => unknown,
    verify: ReturnType<typeof verifier>,
    request: Request,
    deliver: (notice: ReturnType<typeof warning>) => undefined,
  ) {
    const token = request.headers.get(assertion);
    if (!token || token.includes(",") || request.signal.aborted)
      return yield* Effect.fail(denied());
    const snapshot = new Request(request.url, {
      headers: { [assertion]: token },
    });
    const pin = yield* Schema.decodeUnknownEffect(
      RenewalAssignment,
      strict,
    )(retained).pipe(Effect.mapError(denied));
    const first = decode(current());
    if (Option.isNone(first) || !sameAssignment(first.value.assignment, pin))
      return yield* Effect.fail(denied());
    const { registration } = first.value;
    const { rules, target } = registration;
    const { policy, observer } = rules;
    const { installation, watch, team } = pin;
    const { owner, routes } = watch;
    const subject = servingSubject(target.scope, registration);
    if (
      !subject ||
      !routes.serving ||
      !sameSubject(subject, { scope: routes.scope, release: routes.serving }) ||
      !owner.startsWith("user:") ||
      policy.issuer !== pin.issuer ||
      policy.audience !== pin.audience ||
      observer !== routes.observer
    )
      return yield* Effect.fail(denied());

    const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
      policy,
    ).pipe(Effect.mapError(denied));
    const verification = recoveryClock(yield* Clock.Clock, 0);
    let eligible = false;
    const actor = yield* verify(raw, snapshot, (sampled, checked) => {
      eligible = sampled <= checked && active(rules, owner, sampled);
    }).pipe(
      Effect.provideService(Clock.Clock, verification.clock),
      Effect.mapError(denied),
    );
    if (
      !eligible ||
      actor.principal !== owner ||
      actor.requestOrigin !== installation.origin ||
      !actor.allowed("status") ||
      !grantsFor(policy, owner).some(
        (g) => g.team === team && g.production !== null,
      )
    )
      return yield* Effect.fail(denied());

    const latest = decode(current());
    if (Option.isNone(latest) || !sameSource(first.value, latest.value))
      return yield* Effect.fail(denied());
    const { pulse, retest } = latest.value;
    if (
      !independentObserver(registration) ||
      (pulse && pulse.receivedAt < registration.appliedAt) ||
      (retest && retest.measuredAt < registration.appliedAt)
    )
      return yield* Effect.fail(denied());
    const now = verification.clock.currentTimeMillisUnsafe();
    if (
      !verification.validAt(actor.sessionActiveAt, now, now) ||
      now < registration.appliedAt ||
      !active(rules, owner, now) ||
      !grant(rules, observer, "Observe", target, now)
    )
      return yield* Effect.fail(denied());

    const decision = expiryAt(watch, pulse, retest ?? undefined, now, now);
    if (
      request.headers.get(assertion) !== token ||
      request.signal.aborted ||
      !("watch" in decision) ||
      decision.heartbeat === "invalid" ||
      (retest && !decision.last)
    )
      return yield* Effect.fail(denied());
    if (decision.renewal !== "not-due") deliver(warning(decision));
  },
  (effect) => effect.pipe(Effect.catchDefect(() => Effect.fail(denied()))),
);
