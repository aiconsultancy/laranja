import { Clock, Effect, Option, Schema } from "effect";

import {
  grantsFor,
  Policy,
  Principal,
  type verifier,
} from "../../src/hosts/access.ts";
import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import type { Scope } from "./environment.ts";
import {
  IncidentId,
  maxSamples,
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
  count: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: maxSamples }),
  ),
});
const decode = Schema.decodeUnknownOption(Inbox, { onExcessProperty: "error" });
const same = Schema.toEquivalence(Inbox);
const withheld = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });

// Offline pull delivery. Re-resolve the assignment at the transaction
// boundary. Return no raw sample, verifier identity, history or action.
const withNotice = Effect.fnUntraced(function* <A>(
  storage: Storage,
  owner: typeof Scope.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Request,
  prepare: (
    inbox: typeof Inbox.Type,
    summary: typeof IncidentNotice.Type,
  ) => (now: typeof Timestamp.Type) => A | undefined,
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
        const complete = prepare(initial.value, IncidentNotice.make(summary));
        const latest = decode(current());
        const now = clock.currentTimeMillisUnsafe();
        if (
          Option.isNone(latest) ||
          !same(initial.value, latest.value) ||
          !Schema.is(Timestamp)(now) ||
          summary.latestAt > now ||
          !actor.sessionActiveAt(now) ||
          !active(rules, recipient, now) ||
          !grant(rules, rules.observer, "Observe", registration.target, now)
        )
          return;
        return complete(now);
      }),
    catch: withheld,
  });
  return notice ?? (yield* Effect.fail(withheld()));
});

type Context = [
  storage: Storage,
  owner: typeof Scope.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Request,
];
export const readIncidentNotice = Effect.fn("incident.readNotice")(
  (...context: Context) =>
    withNotice(...context, (_, summary) => () => summary),
);

const DeliveryId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("IncidentDeliveryId"),
);
export const DeliveryRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("poll") }),
  Schema.Struct({
    action: Schema.Literal("acknowledge"),
    delivery: DeliveryId,
  }),
]);
const Acknowledged = Schema.Struct({
  state: Schema.Literal("acknowledged"),
  delivery: DeliveryId,
  at: Timestamp,
});
export const NoticeDelivery = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("pending"),
    delivery: DeliveryId,
    notice: IncidentNotice,
  }),
  Acknowledged,
]);
const strict = { onExcessProperty: "error" } as const;
const readAck = Schema.decodeUnknownOption(Acknowledged, strict);
const sameReceipt = Schema.toEquivalence(Acknowledged);

// One reminder per incident and assigned destination. New samples extend
// the incident without reopening an acknowledged reminder. An ID is only
// a correlation key. Both commands recheck the full current read grant.
function deliveryId({ id, team, recipient, registration }: typeof Inbox.Type) {
  const { issuer, audience } = registration.rules.policy;
  return DeliveryId.make(
    hash([id, team, recipient, issuer, audience].join("\0")),
  );
}

function prepareDelivery(
  storage: Storage,
  action: typeof DeliveryRequest.Type,
  inbox: typeof Inbox.Type,
  notice: typeof IncidentNotice.Type,
) {
  const delivery = deliveryId(inbox);
  const key = "incident-ack:" + delivery;
  const previous = storage.kv.get(key);
  const saved = readAck(previous);
  return (
    now: typeof Timestamp.Type,
  ): typeof NoticeDelivery.Type | undefined => {
    if (action.action === "acknowledge" && action.delivery !== delivery) return;
    if (previous !== undefined) {
      if (
        Option.isNone(saved) ||
        saved.value.delivery !== delivery ||
        saved.value.at < notice.firstAt ||
        saved.value.at > now
      )
        return;
      return saved.value;
    }
    if (action.action === "poll") return { state: "pending", delivery, notice };
    const receipt = Acknowledged.make({
      state: "acknowledged",
      delivery,
      at: now,
    });
    storage.kv.put(key, receipt);
    const stored = readAck(storage.kv.get(key));
    if (Option.isNone(stored) || !sameReceipt(receipt, stored.value))
      throw withheld();
    return receipt;
  };
}

export const deliverIncidentNotice = Effect.fn("incident.deliverNotice")(
  function* (input: unknown, ...context: Context) {
    const action = yield* Schema.decodeUnknownEffect(DeliveryRequest)(
      input,
      strict,
    ).pipe(Effect.mapError(withheld));
    return yield* withNotice(...context, (inbox, notice) =>
      prepareDelivery(context[0], action, inbox, notice),
    );
  },
);
