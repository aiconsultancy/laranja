import { Clock, Effect, Option, Schema } from "effect";

import {
  grantsFor,
  Policy,
  Principal,
  type verifier,
} from "../../src/hosts/access.ts";
import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import { commandBody } from "../../src/hosts/gateway-input.ts";
import { hash } from "../../src/hosts/import-site.ts";
import type { Scope } from "./environment.ts";
import { recoveryClock } from "./hold-clock.ts";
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
export const withNotice = Effect.fnUntraced(function* <A>(
  storage: Storage,
  owner: typeof Scope.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Request,
  prepare: (
    inbox: typeof Inbox.Type,
    summary: typeof IncidentNotice.Type,
    checkedAt: typeof Timestamp.Type,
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
  const clock = yield* Clock.Clock;
  const verification = recoveryClock(clock, 0);
  const actor = yield* verify(raw, request).pipe(
    Effect.provideService(Clock.Clock, verification.clock),
    Effect.mapError(withheld),
  );
  if (
    actor.principal !== recipient ||
    !actor.allowed("status") ||
    !grantsFor(policy, recipient).some(
      (g) => g.team === team && g.production !== null,
    )
  )
    return yield* Effect.fail(withheld());
  const notice = yield* Effect.try({
    try: () =>
      storage.transactionSync(() => {
        const summary = visibleSummary(storage, owner, registration, clock);
        if (!summary || summary.id !== id) return;
        // Keep the Access samples and summary clock ordered through the
        // final grant check, without adding times to the recipient's notice.
        const { checkedAt, ...visible } = summary;
        if (
          !verification.validAt(actor.sessionActiveAt, checkedAt, checkedAt) ||
          !active(rules, recipient, checkedAt)
        )
          return;
        const complete = prepare(
          initial.value,
          IncidentNotice.make(visible),
          checkedAt,
        );
        const latest = decode(current());
        const now = clock.currentTimeMillisUnsafe();
        if (
          Option.isNone(latest) ||
          !same(initial.value, latest.value) ||
          !Schema.is(Timestamp)(now) ||
          !verification.validAt(actor.sessionActiveAt, checkedAt, now) ||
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

type Context<Input = Request> = [
  storage: Storage,
  owner: typeof Scope.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Input,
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

// The trusted listener supplies its own origin and the unmodified HTTP
// method and origin-form request target. Never recover them from a Fetch
// URL, forwarding headers or caller-provided metadata.
interface ReminderIngress {
  readonly listenerOrigin: string;
  readonly method: string;
  readonly target: string;
  readonly rawHeaders: readonly (readonly [string, string])[];
  readonly body: ReadableStream<Uint8Array> | null;
}

// Offline browser boundary. Access authenticates the caller. The body is unsigned.
const commandCodec = Schema.fromJsonString(DeliveryRequest);
const replyCodec = Schema.fromJsonString(NoticeDelivery);
export const incidentReminder = Effect.fn("incident.reminder")(function* (
  endpoint: URL,
  ...context: Context<ReminderIngress>
) {
  const [storage, owner, current, verify, source] = context;
  const { method, target, listenerOrigin } = source;
  // Fetch normalises method case and resolves dot segments. Reject aliases
  // before constructing the request or touching its body.
  if (
    method !== "POST" ||
    endpoint.protocol !== "https:" ||
    listenerOrigin !== endpoint.origin ||
    target !== endpoint.pathname ||
    endpoint.href !== listenerOrigin + target
  )
    return withheld();
  const request = yield* Effect.try({
    try: () => {
      // Preserve field occurrences until duplicates have been ruled out.
      // Even two identical assertions are ambiguous at a proxy boundary.
      const fields = new Headers();
      for (const [name, value] of source.rawHeaders) {
        if (fields.has(name)) throw new Error("Repeated header");
        fields.set(name, value);
      }
      return new Request(endpoint.href, {
        method,
        headers: fields,
        body: source.body,
      });
    },
    catch: withheld,
  });
  const { headers } = request;
  if (
    headers.get("Origin") !== listenerOrigin ||
    headers.get("Sec-Fetch-Site") !== "same-origin" ||
    headers.get("Content-Type") !== "application/json" ||
    headers.has("Content-Encoding") ||
    headers.has("Transfer-Encoding")
  )
    return withheld();
  const raw = yield* commandBody(request, 256).pipe(Effect.timeout("1 second"));
  // Both command shapes are ASCII. Reject a stripped BOM, duplicate keys,
  // escapes and alternative serialisations before resolving the inbox.
  if (headers.get("Content-Length") !== String(raw.length)) return withheld();
  const input = yield* Schema.decodeEffect(commandCodec)(raw, strict);
  if ((yield* Schema.encodeEffect(commandCodec)(input)) !== raw)
    return withheld();
  const result = yield* deliverIncidentNotice(
    input,
    storage,
    owner,
    current,
    verify,
    request,
  );
  return new Response(yield* Schema.encodeEffect(replyCodec)(result), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}, Effect.orElseSucceed(withheld));

// A configured service pulls one reminder for its own destination. Only an
// explicit transport receipt stops retries as delivered. It does not claim
// the incident, grant access to evidence or authorise a recovery.
const delay = 5_000;
const budget = 3;
export const TransportRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("attempt") }),
  Schema.Struct({ action: Schema.Literal("received"), delivery: DeliveryId }),
]);
const TransportLog = Schema.Struct({
  delivery: DeliveryId,
  attempts: Schema.NonEmptyArray(Timestamp).check(Schema.isMaxLength(budget)),
  received: Schema.NullOr(Timestamp),
}).check(
  Schema.makeFilter(({ attempts, received }) =>
    attempts.every(
      (at, i) =>
        (i === 0 || at >= (attempts[i - 1] ?? Infinity) + delay) &&
        (received === null || at <= received),
    ),
  ),
);
type Log = typeof TransportLog.Type;
const readLog = Schema.decodeUnknownOption(TransportLog, strict);
const sameLog = Schema.toEquivalence(TransportLog);

export const TransportReply = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("offer"),
    delivery: DeliveryId,
    ...Subject.fields,
    id: IncidentId,
  }),
  Schema.Struct({ state: Schema.Literal("waiting"), retryAt: Timestamp }),
  Schema.Struct({ state: Schema.Literal("exhausted") }),
  Schema.Struct({
    state: Schema.Literal("received"),
    delivery: DeliveryId,
    at: Timestamp,
  }),
  Acknowledged,
]);

function persistLog(storage: Storage, key: string, log: Log) {
  storage.kv.put(key, log);
  const stored = readLog(storage.kv.get(key));
  if (Option.isNone(stored) || !sameLog(stored.value, log)) throw withheld();
}

function prepareTransport(
  storage: Storage,
  command: typeof TransportRequest.Type,
  inbox: typeof Inbox.Type,
  notice: typeof IncidentNotice.Type,
) {
  const delivery = deliveryId(inbox);
  const key = "incident-transport:" + delivery;
  const poll = prepareDelivery(storage, { action: "poll" }, inbox, notice);
  const raw = storage.kv.get(key);
  const saved = readLog(raw);
  return (
    now: typeof Timestamp.Type,
  ): typeof TransportReply.Type | undefined => {
    if (
      !inbox.recipient.startsWith("service:") ||
      (command.action === "received" && command.delivery !== delivery)
    )
      return;
    const pending = poll(now);
    if (!pending) return;
    const log = Option.getOrUndefined(saved);
    const last = log?.attempts.at(-1);
    if (
      raw !== undefined &&
      (!log ||
        !last ||
        log.delivery !== delivery ||
        log.attempts[0] < notice.firstAt ||
        last > now ||
        (log.received !== null && log.received > now))
    )
      return;
    if (command.action === "received") {
      if (!log) return;
      if (log.received === null)
        persistLog(storage, key, { ...log, received: now });
      return { state: "received", delivery, at: log.received ?? now };
    }
    if (pending.state === "acknowledged") return pending;
    if (log?.received) return { state: "received", delivery, at: log.received };
    if (log && last) {
      if (now < last + delay)
        return { state: "waiting", retryAt: Timestamp.make(last + delay) };
      if (log.attempts.length === budget) return { state: "exhausted" };
    }
    if (!Schema.is(Timestamp)(now + delay)) return;
    const attempts: Log["attempts"] = log ? [...log.attempts, now] : [now];
    persistLog(storage, key, { delivery, attempts, received: null });
    return {
      state: "offer",
      delivery,
      id: notice.id,
      scope: notice.scope,
      release: notice.release,
    };
  };
}

export const transferIncidentNotice = Effect.fn("incident.transferNotice")(
  function* (input: unknown, ...context: Context) {
    const [storage, , , , request] = context;
    if (request.method !== "POST") return yield* Effect.fail(withheld());
    const command = yield* Schema.decodeUnknownEffect(TransportRequest)(
      input,
      strict,
    ).pipe(Effect.mapError(withheld));
    return yield* withNotice(...context, (inbox, notice) =>
      prepareTransport(storage, command, inbox, notice),
    );
  },
);
