import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, DateTime, Effect, Schema } from "effect";

import { changeAuthority } from "../../src/hosts/access.ts";
import {
  PlatformActivation,
  PlatformApproval,
  PlatformEvidence,
  PlatformTarget,
  platformTarget,
  verifyPlatformActivation,
  verifyPlatformEvidence,
} from "../../src/hosts/platform-evidence.ts";
import { approval } from "../../src/hosts/platform-receipts.ts";
import { evidencePath } from "../../src/hosts/release-evidence.ts";
import {
  readRunnerStatus,
  RunnerStatus,
  UpdateId,
} from "../../src/hosts/runner.ts";
import {
  authorize,
  controlRecord,
  current,
  deny,
  Report,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { Generation, isRollback } from "./environment.ts";
import { idlePointer } from "./handover.ts";
import { Authority, JournalEntry, journalKey, started } from "./journal.ts";
import { checkWriter, type TrustedBindings } from "./migration.ts";
import { active, Delegation, grant, Rules } from "./permissions.ts";
import { verifyCandidate } from "./proof.ts";
import { confirmed } from "./worker.ts";

const strict = { onExcessProperty: "error" } as const;
const conflict = () => deny(409);
const sameStatus = Schema.toEquivalence(RunnerStatus);
const sameTarget = Schema.toEquivalence(Target);
const samePlatform = Schema.toEquivalence(PlatformTarget);
const sameDelegation = Schema.toEquivalence(Schema.UndefinedOr(Delegation));
const Preflight = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("gateway"), approval }),
  Schema.Struct({ kind: Schema.Literal("runner"), id: UpdateId }),
]);

function settled(ctx: DurableObjectState) {
  const { kv } = ctx.storage;
  const applied = kv.get("applied");
  if (
    kv.get("dispatch") !== true ||
    !Schema.is(Target)(applied) ||
    applied.scope !== ctx.id.name ||
    applied.generation === 0 ||
    !applied.plan.evidence ||
    isRollback(applied.plan) ||
    !idlePointer(kv, applied.scope) ||
    !started(kv, applied)
  )
    return;
  return applied;
}

const participant = Effect.fnUntraced(function* (
  kv: SyncKvStorage,
  action: "Request" | "Approve" | "Start" | "Observe",
  target: typeof Target.Type,
  rules: typeof Rules.Type,
  version: typeof Authority.Type.policyVersion,
  now: number,
) {
  const { input, authority, receipt } = yield* Schema.decodeUnknownEffect(
    JournalEntry,
  )(kv.get(journalKey(action, target.operation)), strict).pipe(
    Effect.mapError(conflict),
  );
  const { scope, operation, generation, plan, actor } = input;
  const permission = grant(rules, actor, action, target, now);
  if (
    !authority ||
    authority.policyVersion !== version ||
    authority.expires <= now ||
    !permission ||
    !sameDelegation(permission.delegation, authority.delegation) ||
    !input.allowed ||
    input.action._tag !== action ||
    !sameTarget({ scope, operation, generation, plan }, target) ||
    receipt.operation !== operation ||
    (input.action._tag === "Observe" &&
      (!input.action.healthy ||
        receipt.result !== "verified" ||
        receipt.generation !== generation))
  )
    return yield* Effect.fail(conflict());
  return actor;
});

// The static decision and the private pair have independent sources. A client
// digest cannot nominate a Change, an installation or a different deployment.
const selectedRelease = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  applied: typeof Target.Type,
) {
  const { scope, plan } = applied;
  if (!plan.evidence || !(yield* confirmed(bindings, applied)))
    return yield* Effect.fail(conflict());
  const base = Target.make({
    ...applied,
    generation: Generation.make(applied.generation - 1),
  });
  const { kv } = ctx.storage;
  const control = (suffix: string) =>
    controlRecord(bindings.CONTROL, scope + "/" + suffix);
  const policy = yield* control("rules");
  const rules = yield* Schema.decodeEffect(Schema.fromJsonString(Rules))(
    policy.text,
    strict,
  );
  const approvalRecord = yield* control("platform/approval");
  const approved = yield* Schema.decodeEffect(
    Schema.fromJsonString(PlatformApproval),
  )(approvalRecord.text, strict);
  const original = yield* controlRecord(
    bindings.STORE,
    evidencePath(plan.evidence),
  );
  const expected = yield* platformTarget(scope, original.text);
  if (
    !samePlatform(expected, approved.target) ||
    expected.evidence !== plan.evidence ||
    Generation.make(expected.generation) !== base.generation
  )
    return yield* Effect.fail(conflict());

  const version = yield* Schema.decodeEffect(Authority.fields.policyVersion)(
    policy.version,
  );
  const requester = yield* participant(
    kv,
    "Request",
    base,
    rules,
    version,
    yield* Clock.currentTimeMillis,
  );
  const proof = yield* verifyCandidate(
    bindings.CONTROL,
    base,
    yield* Clock.currentTimeMillis,
    {
      store: bindings.STORE,
      actor: changeAuthority(rules.policy, requester),
    },
  );
  const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(
    (yield* control("observation")).text,
    strict,
  );
  if (
    (yield* control("platform/approval")).version !== approvalRecord.version ||
    (yield* control("rules")).version !== policy.version
  )
    return yield* Effect.fail(conflict());
  const since = kv.get("appliedAt");
  const now = yield* Clock.currentTimeMillis;
  const selection = proof.selection;
  if (
    !selection ||
    proof.expires <= now ||
    ![selection.approvedBy, selection.selectedBy, selection.verifiedBy].every(
      (id) => active(rules, id, now),
    ) ||
    !Schema.is(Schema.Natural)(since) ||
    !report.healthy ||
    !sameTarget(applied, report.target) ||
    report.observedAt < since ||
    report.observedAt > now ||
    now - report.observedAt > 30_000
  )
    return yield* Effect.fail(conflict());
  const check = (action: Parameters<typeof participant>[1]) =>
    participant(
      kv,
      action,
      action === "Observe" ? applied : base,
      rules,
      version,
      now,
    );
  if ((yield* check("Request")) !== requester)
    return yield* Effect.fail(conflict());
  yield* check("Start");
  if (
    (yield* check("Approve")) !== proof.verifier ||
    (yield* check("Observe")) !== report.observer
  )
    return yield* Effect.fail(conflict());
  return { expected, approved };
}, Effect.mapError(conflict));

export const platformPreflight = Effect.fn("coordinator.platformPreflight")(
  function* (
    ctx: DurableObjectState,
    bindings: TrustedBindings,
    request: Request,
    body: string,
  ) {
    const input = yield* Schema.decodeEffect(Schema.fromJsonString(Preflight))(
      body,
      strict,
    ).pipe(Effect.mapError(() => deny(400)));
    const applied = settled(ctx);
    if (!applied) return deny(409);
    const session = yield* authorize(bindings.CONTROL, request, bindings.JWKS, {
      action: "Cancel",
      target: applied,
    });
    if (!session.principal.startsWith("user:") || session.authority.delegation)
      return deny();

    const key = applied.scope + "/platform/activation";
    const record = yield* controlRecord(bindings.CONTROL, key);
    const activation = yield* Schema.decodeEffect(
      Schema.fromJsonString(PlatformActivation),
    )(record.text, strict).pipe(Effect.mapError(conflict));
    if (
      input.kind === "runner" &&
      (activation.kind !== "runner" || activation.offer.id !== input.id)
    )
      return deny(409);
    if (activation.kind !== input.kind) return deny(409);

    yield* checkWriter(ctx.storage.kv, bindings, request, applied.scope);
    const { expected, approved } = yield* selectedRelease(
      ctx,
      bindings,
      applied,
    );
    if (
      (input.kind === "gateway" && approved.approval !== input.approval) ||
      (yield* controlRecord(bindings.CONTROL, key)).version !== record.version
    )
      return deny(409);
    const report =
      input.kind === "runner" ? yield* readRunnerStatus(bindings.STORE) : null;
    if (
      report?.phase === "requested" &&
      report.requestedBy !== session.principal
    )
      return deny();
    const now = yield* current(bindings.CONTROL, session);
    yield* verifyPlatformActivation(
      activation,
      expected,
      approved,
      DateTime.makeUnsafe(now),
      report,
    ).pipe(Effect.mapError(conflict));
    return Response.json(input, { headers: { "Cache-Control": "no-store" } });
  },
);

// A missing, stale or mismatched private record omits the optional projection.
// Only the verified public fields can leave the environment object.
export const platformProjection = Effect.fn("coordinator.platformProjection")(
  function* (ctx: DurableObjectState, bindings: TrustedBindings) {
    const applied = settled(ctx);
    if (!applied) return;
    const key = applied.scope + "/platform/evidence";
    const record = yield* controlRecord(bindings.CONTROL, key);
    const data = yield* Schema.decodeEffect(
      Schema.fromJsonString(PlatformEvidence),
    )(record.text, strict);
    const { expected, approved } = yield* selectedRelease(
      ctx,
      bindings,
      applied,
    );
    if (
      (yield* controlRecord(bindings.CONTROL, key)).version !==
        record.version ||
      !sameStatus(data.report, yield* readRunnerStatus(bindings.STORE))
    )
      return;
    const view = yield* verifyPlatformEvidence(
      data,
      expected,
      approved.installation,
      yield* DateTime.now,
    );
    return view.approval === approved.approval ? view : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);
