import { Clock, Effect, Option, Schema } from "effect";

import {
  grantsFor,
  Policy,
  Principal,
  type verifier,
} from "../../src/hosts/access.ts";
import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import type { Scope } from "./environment.ts";
import {
  IncidentId,
  Registration,
  Subject,
  visibleSummary,
  type Storage,
} from "./incident-journal.ts";
import { active, grant } from "./permissions.ts";

// Trusted host assignment for one private inbox, never an address or a
// recipient chosen by an incident producer. Team membership alone cannot
// provide production access, and access alone cannot subscribe a recipient.
export const Inbox = Schema.Struct({
  id: IncidentId,
  recipient: Principal,
  team: Policy.fields.grants.value.fields.team,
  registration: Registration,
});
export const IncidentNotice = Schema.Struct({
  ...Subject.fields,
  id: IncidentId,
  firstAt: Timestamp,
  latestAt: Timestamp,
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
});
const decode = Schema.decodeUnknownOption(Inbox, { onExcessProperty: "error" });
const same = Schema.toEquivalence(Inbox);
const withheld = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });

// Offline pull delivery. Re-resolve the assignment at the transaction
// boundary. Return no raw sample, verifier identity, history or action.
export const readIncidentNotice = Effect.fn("incident.readNotice")(function* (
  storage: Storage,
  owner: typeof Scope.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Request,
) {
  const initial = yield* Effect.try({
    try: () => decode(current()),
    catch: withheld,
  });
  if (Option.isNone(initial)) return yield* Effect.fail(withheld());
  const { recipient, team, registration, id } = initial.value;
  const { rules } = registration;
  const { policy } = rules;
  if (rules.scope !== owner || registration.target.scope !== owner)
    return yield* Effect.fail(withheld());
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    policy,
  ).pipe(Effect.mapError(withheld));
  const actor = yield* verify(raw, request).pipe(Effect.mapError(withheld));
  if (
    actor.principal !== recipient ||
    !actor.allowed("status") ||
    recipient === rules.observer ||
    recipient === policy.runner ||
    !grantsFor(policy, recipient).some(
      (g) => g.team === team && g.production !== null,
    )
  )
    return yield* Effect.fail(withheld());
  const clock = yield* Clock.Clock;
  const notice = yield* Effect.try({
    try: () =>
      storage.transactionSync(() => {
        const summary = visibleSummary(storage, owner, registration, clock);
        if (!summary || summary.id !== id) return;
        const latest = decode(current());
        const now = clock.currentTimeMillisUnsafe();
        if (
          Option.isNone(latest) ||
          !same(initial.value, latest.value) ||
          !actor.sessionActiveAt(now) ||
          !active(rules, recipient, now) ||
          !grant(rules, rules.observer, "Observe", registration.target, now)
        )
          return;
        return IncidentNotice.make(summary);
      }),
    catch: withheld,
  });
  return notice ?? (yield* Effect.fail(withheld()));
});
