import { Cause, Clock, Effect, Option, Result, Schema } from "effect";

import { Policy, Principal, type verifier } from "../../src/hosts/access.ts";
import {
  DirectSiteArchive,
  DirectSiteBinding,
  directArchiveReader,
  directApplication,
} from "../../src/hosts/direct-site.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { verified } from "../../src/hosts/preview-receipt.ts";
import { Bundle } from "../../src/hosts/release.ts";
import type { Store } from "../../src/hosts/store.ts";
import { EvidenceId } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Change, Environment, ReleaseId, Scope } from "./environment.ts";
import { authenticatedActor } from "./identity.ts";
import { Authority, JournalEntry } from "./journal.ts";
import { grant, Rules } from "./permissions.ts";

// Offline, one host-owned direct service per environment. Only an independently
// retained successful archive result can enter this rehearsal. The upload
// request supplies neither the registration nor the verifier nomination.
export const DirectRegistration = Schema.Struct({
  binding: DirectSiteBinding,
  archive: DirectSiteArchive,
  rules: Rules,
  policyVersion: Authority.fields.policyVersion,
  reviewer: Principal,
  compatible: Schema.Literal(true),
});
type Registration = typeof DirectRegistration.Type;
const strict = { onExcessProperty: "error" } as const;
const read = Schema.decodeUnknownOption(DirectRegistration, strict);
const same = Schema.toEquivalence(DirectRegistration);
const samePolicy = Schema.toEquivalence(Policy);

export function matchesDirect({
  binding,
  archive,
  rules,
  reviewer,
}: Registration) {
  const { view } = archive;
  const { input } = view;
  return (
    view.application === directApplication(binding.policy) &&
    view.next === "review-plan" &&
    !binding.testsRequired &&
    !binding.lockedTestsRequired &&
    binding.revision === view.revision &&
    input.organizationId === binding.organizationId &&
    input.projectId === binding.projectId &&
    input.serviceId === binding.serviceId &&
    input.origin === binding.origin &&
    input.generation === view.serving.generation &&
    samePolicy(binding.policy, rules.policy) &&
    rules.scope ===
      [binding.organizationId, binding.projectId, binding.environment].join(
        "/",
      ) &&
    reviewer !== view.principal
  );
}

const deny = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
const encode = Schema.encodeEffect(Schema.fromJsonString(DirectSiteArchive));

// Two base64 fields, each padded independently, plus the fixed JSON envelope.
const maxEncoded = 4 * (Math.ceil((2 * 1024 * 1024) / 3) + 1) + 32;
const codec = Schema.fromJsonString(Bundle);
const unavailable = () =>
  new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
export const confirmDirect = Effect.fnUntraced(function* (
  store: Store,
  { binding, archive }: Registration,
  check: () => boolean,
) {
  const { artifactDigest } = archive.view.input;
  const reader = directArchiveReader(store, binding);
  const object = yield* Effect.tryPromise({
    try: () =>
      check() ? reader.get("assets/" + artifactDigest) : Promise.resolve(null),
    catch: unavailable,
  });
  if (
    !object ||
    !Number.isSafeInteger(object.size) ||
    object.size <= 0 ||
    object.size > maxEncoded
  )
    return yield* Effect.fail(deny());
  const raw = yield* Effect.tryPromise({
    try: () => (check() ? object.arrayBuffer() : Promise.resolve(null)),
    catch: unavailable,
  });
  if (!(raw instanceof ArrayBuffer) || raw.byteLength !== object.size)
    return yield* Effect.fail(deny());
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
    catch: deny,
  });
  const bundle = yield* Schema.decodeEffect(codec)(text, strict).pipe(
    Effect.mapError(deny),
  );
  if (
    (yield* Schema.encodeEffect(codec)(bundle).pipe(Effect.mapError(deny))) !==
      text ||
    !verified(bundle, artifactDigest)
  )
    return yield* Effect.fail(deny());
});

type DirectHost = {
  readonly current: () => unknown;
  readonly store: Store;
  readonly verify: ReturnType<typeof verifier>;
  readonly scope: typeof Scope.Type;
};

type ApprovalHost = DirectHost & {
  // Trusted, separately retained from the successful Request. The state
  // is a fresh read of the same isolated environment on every evaluation.
  readonly retained: (operation: Change["operation"]) => unknown;
  readonly state: Effect.Effect<unknown, Response>;
};

const retained = Schema.Struct({
  registration: DirectRegistration,
  entry: JournalEntry,
});
const saved = Schema.decodeUnknownOption(retained, strict);
const sameRecord = Schema.toEquivalence(retained);
const sameTarget = Schema.toEquivalence(Target);
const samePlan = Schema.toEquivalence(Target.fields.plan);
const state = Schema.decodeUnknownOption(Environment.definition.state, strict);
const sameState = Schema.toEquivalence(Environment.definition.state);

const checkReservation = Effect.fnUntraced(function* (
  host: ApprovalHost,
  input: Change,
  { reviewer, archive }: Registration,
  check: () => boolean,
) {
  if (!check()) return yield* Effect.fail(deny());
  const current = state(
    yield* Effect.suspend(() => host.state).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => Effect.fail(unavailable()),
      ),
    ),
  );
  if (Option.isNone(current)) return yield* Effect.fail(deny());
  const snapshot = current.value;
  if (
    (snapshot._tag !== "reserved" && snapshot._tag !== "approved") ||
    (snapshot._tag === "approved" && snapshot.approver !== reviewer) ||
    snapshot.staticScope !== input.scope ||
    snapshot.live !==
      (archive.view.serving.current === null
        ? null
        : ReleaseId.make(archive.view.serving.current)) ||
    snapshot.scope !== input.scope ||
    snapshot.generation !== input.generation ||
    snapshot.operation !== input.operation ||
    snapshot.requester !== input.actor ||
    snapshot.verifier !== reviewer ||
    !samePlan(snapshot.plan, input.plan)
  )
    return yield* Effect.fail(deny());
  return snapshot;
});

type Intent =
  | {
      readonly _tag: "Request";
      readonly operation: unknown;
      readonly host: DirectHost;
    }
  | {
      readonly _tag: "Approve";
      readonly host: ApprovalHost;
      readonly expected: typeof Target.Type;
      readonly signed: boolean;
    };

function guard(
  intent: Intent,
  registered: Registration,
  input: Change,
  actor: Effect.Success<ReturnType<typeof authenticatedActor>>,
  start: number,
  clock: Clock.Clock,
) {
  let last = start;
  const { host } = intent;
  const { rules, reviewer } = registered;
  const { actor: requester, operation: op } = input;
  const record = {
    registration: registered,
    entry: {
      input,
      receipt: {
        operation: op,
        generation: input.generation,
        result: "reserved",
      },
    },
  } satisfies typeof retained.Type;
  const expires = rules.expiries.reduce(
    (end, row) =>
      row.principal === requester || row.principal === reviewer
        ? Math.min(end, row.expires)
        : end,
    Number(actor.expires),
  );

  // The host resolves trusted synchronous snapshots at each boundary.
  // Signed admission calls the same guard inside its journal transaction.
  return (deadline = expires) => {
    try {
      const before = clock.currentTimeMillisUnsafe();
      let end = Math.min(deadline, expires);
      if (intent._tag === "Approve") {
        const prior = saved(intent.host.retained(op));
        if (Option.isNone(prior)) return false;
        const { authority } = prior.value.entry;
        if (intent.signed) {
          if (
            !authority ||
            authority.delegation ||
            authority.policyVersion !== registered.policyVersion
          )
            return false;
          end = Math.min(end, authority.expires);
        } else if (authority) return false;
        if (
          !sameRecord(prior.value, {
            ...record,
            entry: { ...record.entry, ...(authority ? { authority } : {}) },
          })
        )
          return false;
      }
      const current = read(host.current());
      if (Option.isNone(current) || !same(registered, current.value))
        return false;
      const initiator = grant(rules, requester, "Request", input, before);
      if (
        !initiator ||
        initiator.delegation ||
        !grant(rules, reviewer, "Approve", input, before)
      )
        return false;
      // Only time can change within this synchronous turn. Check the
      // exact expiries again after decoding and comparing the directory.
      const now = clock.currentTimeMillisUnsafe();
      if (
        !(now >= before && before >= last) ||
        !actor.sessionActiveAt(before) ||
        !actor.sessionActiveAt(now) ||
        !Number.isSafeInteger(now) ||
        now >= end
      )
        return false;
      last = now;
      return true;
    } catch {
      return false;
    }
  };
}

export const directRequest = Effect.fnUntraced(function* (
  { archive, rules, reviewer, policyVersion }: Registration,
  op: Change["operation"],
) {
  const requester = archive.view.principal;
  const { artifactDigest, generation } = archive.view.input;
  const receipt = yield* encode(archive);
  const evidence = EvidenceId.make(
    hash(["direct-site-v1", receipt, reviewer, policyVersion].join("\0")),
  );
  const target = yield* Schema.decodeEffect(Target)({
    scope: rules.scope,
    operation: op,
    generation,
    plan: {
      kind: "static",
      release: artifactDigest,
      evidence,
      id: hash(["direct-request-v1", op, evidence].join("\0")),
    },
  });
  const input = Change.make({
    ...target,
    actor: requester,
    allowed: true,
    action: {
      _tag: "Request",
      compatible: true,
      proof: {
        id: evidence,
        promotionId: target.plan.id,
        release: artifactDigest,
        generation: target.generation,
        verifier: reviewer,
      },
    },
  });
  return input;
}, Effect.mapError(deny));

const prepare = Effect.fn("coordinator.prepareDirectChange")(function* (
  request: Request,
  intent: Intent,
) {
  const { host } = intent;
  const latest = () =>
    Effect.try({ try: () => read(host.current()), catch: deny });
  const initial = yield* latest();
  if (Option.isNone(initial) || !matchesDirect(initial.value))
    return yield* Effect.fail(deny());
  const { rules, binding, archive, reviewer } = initial.value;
  if (
    host.scope !== rules.scope ||
    new URL(request.url).origin !== binding.origin ||
    request.method !== "POST"
  )
    return yield* Effect.fail(deny());
  const last = yield* Clock.currentTimeMillis;
  const actor = yield* authenticatedActor(
    rules.policy,
    request,
    host.verify,
  ).pipe(Effect.mapError(deny));
  const requester = archive.view.principal;
  if (intent._tag === "Request") {
    if (actor.principal !== requester || !actor.allowed("promote"))
      return yield* Effect.fail(deny());
  } else if (actor.principal !== reviewer || !actor.allowed("register"))
    return yield* Effect.fail(deny());

  const op = yield* Schema.decodeUnknownEffect(Target.fields.operation)(
    intent._tag === "Request" ? intent.operation : intent.expected.operation,
  ).pipe(Effect.mapError(deny));
  // Direct requests must already be eligible for independent approval
  // under the exact registration that will be retained.
  if (
    rules.policy.verifiers?.includes(requester) ||
    rules.delegations.some((row) => row.operation === op)
  )
    return yield* Effect.fail(deny());
  const registered = initial.value;
  const input = yield* directRequest(registered, op);
  if (intent._tag === "Approve" && !sameTarget(input, intent.expected))
    return yield* Effect.fail(deny());

  const check = guard(
    intent,
    registered,
    input,
    actor,
    last,
    yield* Clock.Clock,
  );
  const verify = confirmDirect(host.store, registered, check);
  const result = yield* Effect.result(
    Effect.gen(function* () {
      if (intent._tag === "Request") return yield* verify;
      const reservation = checkReservation(
        intent.host,
        input,
        registered,
        check,
      );
      const before = yield* reservation;
      yield* verify;
      if (!sameState(before, yield* reservation))
        return yield* Effect.fail(deny());
    }),
  );
  if (!check()) return yield* Effect.fail(deny());
  if (Result.isFailure(result)) return yield* Effect.fail(result.failure);
  const command =
    intent._tag === "Request"
      ? input
      : Change.make({
          ...input,
          actor: actor.principal,
          allowed: true,
          action: { _tag: "Approve", fresh: true },
        });
  return { command, registered, check, expires: actor.expires };
});

export const DirectIntent = Schema.Struct({
  action: Schema.Literals(["Request", "Approve"]),
  target: Target,
});

export const prepareDirectAdmission = Effect.fn(
  "coordinator.prepareDirectAdmission",
)(function* (
  host: ApprovalHost,
  request: Request,
  { action, target }: typeof DirectIntent.Type,
) {
  const prepared = yield* prepare(
    request,
    action === "Request"
      ? { _tag: action, host, operation: target.operation }
      : { _tag: action, host, expected: target, signed: true },
  );
  if (!sameTarget(target, prepared.command)) return yield* Effect.fail(deny());
  const authority = yield* Schema.decodeEffect(Authority)({
    policyVersion: prepared.registered.policyVersion,
    expires: prepared.expires,
  }).pipe(Effect.mapError(deny));
  return { ...prepared, authority };
});

// Only produce inputs to the existing isolated Domain journal.
export const directReservation = Effect.fn("coordinator.directReservation")(
  (host: DirectHost, request: Request, operation: unknown) =>
    prepare(request, { _tag: "Request", host, operation }).pipe(
      Effect.map(({ command }) => command),
    ),
);

export const directApproval = Effect.fn("coordinator.directApproval")(
  function* (host: ApprovalHost, request: Request, target: unknown) {
    const expected = yield* Schema.decodeUnknownEffect(Target)(
      target,
      strict,
    ).pipe(Effect.mapError(deny));
    return (yield* prepare(request, {
      _tag: "Approve",
      host,
      expected,
      signed: false,
    })).command;
  },
);
