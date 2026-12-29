import { Effect, Option, Schema } from "effect";

import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import {
  promotionMessage,
  SwitchReceipt,
} from "../../src/hosts/gateway-update-history.ts";
import { hash } from "../../src/hosts/import-site.ts";
import {
  current,
  Deployment,
  matches,
  observedSwitch,
  Update,
} from "../../src/hosts/platform-receipts.ts";
import { initialState, State } from "../../src/release/index.ts";
import {
  deny,
  observationWindowMs,
  journalChronology,
  refreshKey,
} from "./authority.ts";
import type { Target } from "./delivery.ts";
import { Scope, inFlight, type Environment } from "./environment.ts";
import { currentHandover } from "./handover.ts";
import {
  GatewayGeneration,
  GatewayReservation,
  type Order,
} from "./hold-contract.ts";
import { canonicalControl } from "./hold-reconcile.ts";
import {
  inspectJournal,
  RecoveryReceipt,
  reconcileKey,
  rollbackRecoveryKey,
  slots,
  type JournalReader,
} from "./journal.ts";

const original = Schema.decodeUnknownOption(State, {
  onExcessProperty: "error",
});
export function freshApplicationWriter(
  kv: Parameters<typeof currentHandover>[0],
  imported: boolean,
  handover: string | undefined,
) {
  return (
    !imported &&
    handover === undefined &&
    currentHandover(kv) === null &&
    Option.exists(original(kv.get("original")), (value) =>
      Schema.toEquivalence(State)(value, initialState),
    )
  );
}

// Replay from zero. Only settled operations and the current applied
// execution can own recovery receipts. Chronology checks their contents.
// A refresh additionally requires an earlier signed observation.
export function replayHeldApplication(
  kv: JournalReader,
  state: typeof Environment.definition.state.Type,
  target: typeof Target.Type,
  since: number | undefined,
  heldAt: number,
) {
  const chronology = journalChronology(
    kv,
    initialState,
    state,
    target,
    since ?? 0,
    heldAt,
  );
  const expected = new Set<string>();
  function applied(entry: typeof Target.Type) {
    expected.add(reconcileKey(entry));
    expected.add(rollbackRecoveryKey(entry));
  }
  const acknowledged = inFlight(state);
  if (acknowledged) applied(target);
  if (
    !inspectJournal(
      kv,
      initialState,
      target,
      state,
      target,
      [],
      (input, authority, after) => {
        if (!chronology.record(input, authority, after)) return false;
        if (input.action._tag === "Observe") {
          // A later Reconcile can acknowledge an already applied release.
          // Once its appliedAt is lost we cannot distinguish that case from
          // an initial acknowledgement. Require an unambiguous report.
          if (since === undefined || input.generation !== target.generation) {
            const receipt = kv.get(reconcileKey(input));
            if (
              receipt !== undefined &&
              (!Schema.is(RecoveryReceipt)(receipt) ||
                input.action.observedAt === undefined ||
                input.action.observedAt < receipt.acknowledgedAt)
            )
              return false;
          }
          applied(input);
          expected.add(refreshKey(input));
        }
        return true;
      },
    )
  )
    return;
  // A fresh writer has no handover or migration history at all.
  for (const prefix of [
    "handover:",
    "migration:",
    "recovery:reconcile:",
    "recovery:resume-rollback:",
    "refresh:",
  ])
    for (const key of slots(kv, prefix)) if (!expected.has(key)) return;
  return chronology.finish(acknowledged, false);
}

// A two-entry provider listing alone says nothing about earlier deployments.
// Only this trial's independent installation witness establishes genesis.
export const GatewayEvidence = Schema.Struct({
  installation: Schema.Struct({
    kind: Schema.Literal("FreshGatewayInstallation"),
    scope: Scope,
    account: Update.fields.account,
    worker: Update.fields.worker,
    name: Update.fields.name,
    bucket: Update.fields.bucket,
    deployment: Deployment,
    digest: Update.fields.recoveryDigest,
  }),
  plan: Schema.NonEmptyString,
  promotion: SwitchReceipt,
  deployments: Schema.Tuple([
    Schema.Struct({
      ...Deployment.fields,
      annotations: Schema.Struct({ "workers/message": Schema.NonEmptyString }),
    }),
    Deployment,
  ]),
  observedAt: Timestamp,
});

// Called under the operator's exclusive provider fence. Rebuild the same
// reservation from the pinned bytes at approval, dispatch, reconciliation and replay.
export const gatewayReservation = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  order: typeof Order.Type,
  heldAt: number,
) {
  if (hash(bytes) !== order.gatewayEvidence)
    return yield* Effect.fail(deny(409));
  const { installation, plan, promotion, deployments, observedAt } =
    yield* canonicalControl(GatewayEvidence, bytes);
  if (hash(plan) !== order.approval) return yield* Effect.fail(deny(409));
  const update = yield* canonicalControl(
    Update,
    new TextEncoder().encode(plan),
  );
  const [active, parent] = deployments;
  if (
    observedAt > heldAt ||
    heldAt - observedAt > observationWindowMs ||
    installation.scope !== order.target.scope ||
    installation.account !== update.account ||
    installation.worker !== update.worker ||
    installation.name !== update.name ||
    installation.bucket !== update.bucket ||
    installation.digest !== update.recoveryDigest ||
    !Schema.toEquivalence(Deployment)(
      installation.deployment,
      update.previous,
    ) ||
    !matches(update, update.manifest.moduleDigest, update.account) ||
    update.lease.phase !== "ready" ||
    !update.lease.resources ||
    promotion.action !== "promoted" ||
    promotion.approval !== order.approval ||
    promotion.deployment !== order.deployment ||
    promotion.deployment !== active.id ||
    promotion.version !== update.next ||
    promotion.version === current(parent) ||
    !observedSwitch(
      { active, parent, message: active.annotations["workers/message"] },
      update.previous,
      update.next,
      promotionMessage(order.approval),
    )
  )
    return yield* Effect.fail(deny(409));

  const initial = GatewayGeneration.make(0);
  const base = GatewayGeneration.make(initial + 1);
  return GatewayReservation.make({
    retained: {
      generation: initial,
      deployment: parent.id,
      version: current(parent),
    },
    base: { generation: base, deployment: active.id, version: current(active) },
    generation: GatewayGeneration.make(base + 1),
  });
});
