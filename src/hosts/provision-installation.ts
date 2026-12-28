import { Clock, Context, Effect, Option, Schema } from "effect";

import {
  InstallableOwnerRecord,
  invitationSubmissionFailure,
  InvitationWatermark,
  OwnerClaimError,
  OwnerReservation,
} from "./first-owner.ts";
import {
  confirmedInventory,
  InstallationApplication,
  InstallationError,
  InstallationInspection,
  InstallationPlan,
  type InstallationTarget,
  maxOwnerProviderLength,
} from "./installation.ts";

const resources = [
  "protect",
  "stores",
  "coordinator",
  "workflows",
  "stage",
  "bind",
  "project",
  "invite",
  "serve",
] as const;
const steps = ["reserve", ...resources, "complete"] as const;
const Checkpoint = Schema.Struct({
  plan: InstallationPlan,
  through: Schema.Literals(steps),
});

// Offline installer ceiling. A live adapter needs a reviewed lifetime policy.
export const maxInstallationInvitationSeconds = 600;

// Stored outside the workload. The Access receipt and original invitation
// come from the operator, independently of the observed resource inventory.
export const ProvisioningState = Schema.Struct({
  checkpoint: Schema.NullOr(Checkpoint),
  application: Schema.NullOr(InstallationApplication),
  invitation: Schema.NullOr(
    Schema.Struct({
      reservation: OwnerReservation,
      record: InstallableOwnerRecord,
      greatestSecond: InvitationWatermark,
    }),
  ),
});
type Inventory = Effect.Success<ReturnType<typeof confirmedInventory>>;
type State = typeof ProvisioningState.Type;
type Write =
  | { readonly kind: "checkpoint"; readonly next: typeof Checkpoint.Type }
  | { readonly kind: "create"; readonly resource: (typeof resources)[number] };

// Compare all preconditions at submission, including the measured pin and
// independent inventory. Confirm absence including outstanding requests
// with a durable intent or provider-enforced unique key. An existing
// resource needs independent identity and ownership evidence beyond its label.
// Persist each checkpoint with its reader-visible journal phase, protection
// with its application receipt, and the invitation with its initial clock.
// If atomicity is uncertain, freeze the installation for reconciliation.
// Read the invitation record at firstOwnerKey. Use the same durable clock
// as InvitationTime for greatestSecond. A concurrent advance conflicts.
// Prepare the mutation and recheck all pins before calling ready once at
// submission under the installation lock. Validate the seed against the
// 600-second and 4,096-byte ceilings, including the claimed form. Recheck
// the opening second at dispatch and submit immediately on success.
// Preserve clock advances even on failure.
// Establish a durable stop before every mutation and guarded clock sample.
// A mutation and its verified result must commit together. Never expose
// an unprotected route. Preserve the stop and any clock advances separately.
// Keep a permanent seed marker outside the invitation and clock so joint
// loss cannot reopen the window, including during operator reconciliation.
// Issue startup admission only once per exact target. Quarantine confirmed
// seed loss until independent reconciliation. If neither quarantine stop
// can be verified, revoke admission and return reconcile, even if persisting
// the refusal fails. Reopening the journal must not restore admission.
// Both readers and InvitationTime.exclusive must refuse while frozen,
// including after completion. Uncertain outcomes need reconciliation.
export class InstallationOperator extends Context.Service<
  InstallationOperator,
  {
    readonly read: (
      target: typeof InstallationTarget.Type,
    ) => Effect.Effect<unknown, InstallationError>;
    readonly apply: (
      before: Inventory,
      operator: State,
      write: Write,
      ready: (
        advance: Parameters<typeof invitationSubmissionFailure>[1],
      ) => boolean,
    ) => Effect.Effect<"applied" | "conflict", InstallationError>;
  }
>()("laranja/hosts/InstallationOperator") {}

// Size only. The Access audience and provider are unknown until protection.
// Allow the entire provider field and fixed-width audience and timestamps.
// Never persist these placeholders or treat them as application evidence.
const sizeRecord = Schema.decodeOption(InstallableOwnerRecord);
function hasOwnerCapacity({ target, plan, evidence }: Inventory) {
  const { issuer, ownerPrincipal } = evidence.access;
  return Option.isSome(
    sizeRecord({
      state: "pending",
      reservation: {
        target,
        plan,
        issuer,
        ownerPrincipal,
        provider: "x".repeat(maxOwnerProviderLength),
        audience: "0".repeat(64),
        openedAt: 1_000_000_000,
        expiresAt: 1_000_000_000 + maxInstallationInvitationSeconds,
      },
    }),
  );
}

const sameApplication = Schema.toEquivalence(InstallationApplication);
const sameReservation = Schema.toEquivalence(OwnerReservation);
const conflict = () => InstallationError.make({ reason: "conflict" });

function identityMatches(
  { evidence, target, plan, state }: Inventory,
  { application, invitation }: State,
) {
  const ingress = evidence.resources.ingress;
  if (ingress?.state !== "complete") return !application && !invitation;
  if (
    !application ||
    !ingress.application ||
    !sameApplication(application, ingress.application)
  )
    return false;
  if (!invitation) return true;
  const { reservation, record, greatestSecond } = invitation;
  const { issuer, provider, audience } = application;
  const { openedAt, expiresAt } = reservation;
  if (
    !sameReservation(reservation, {
      target,
      plan,
      issuer,
      provider,
      audience,
      ownerPrincipal: evidence.access.ownerPrincipal,
      openedAt,
      expiresAt,
    }) ||
    !sameReservation(reservation, record.reservation) ||
    (record.state === "pending" &&
      expiresAt - openedAt > maxInstallationInvitationSeconds) ||
    greatestSecond < openedAt
  )
    return false;
  if (record.state === "claimed")
    return state === "installed" && greatestSecond >= record.boundAt;
  return true;
}

function observedResources(
  live: Inventory["evidence"]["resources"],
  operator: State,
) {
  // An incomplete Access change is neither absent nor safe to replace.
  if (live.ingress?.state === "partial") return;
  const present = {
    protect: live.ingress?.state === "complete",
    stores: !!live.stores,
    coordinator: !!live.coordinator,
    workflows: !!live.workflows,
    stage: !!live.gateway,
    bind: !!live.hostnameBinding,
    project: !!live.project,
    invite: !!operator.invitation,
    serve: live.gateway?.state === "serving",
  };
  const count = resources.filter((name) => present[name]).length;
  return resources.slice(0, count).every((name) => present[name])
    ? count
    : undefined;
}

// A confirmed remote creation may be one step ahead of its checkpoint
// after interruption. Never fill holes, rewind or adopt unrelated progress.
function progress(current: Inventory, operator: State) {
  const { resources: live, journal } = current.evidence;
  const point = operator.checkpoint;
  const created = observedResources(live, operator);
  if (created === undefined) return;
  if (!point)
    return !journal && created === 0
      ? { rank: 0, step: "reserve" as const }
      : undefined;
  if (point.plan !== journal?.plan) return;
  const saved = steps.indexOf(point.through);
  // One unit for each creation and each persisted checkpoint.
  const rank = saved + created + 1;
  if (point.through === "complete")
    return current.state === "installed" && created === resources.length
      ? { rank, step: null }
      : undefined;
  if (current.state !== "partial" || created < saved || created > saved + 1)
    return;
  const resource = resources[saved];
  if (!resource) return { rank, step: "complete" as const };
  return created === saved ? { rank, resource } : { rank, step: resource };
}

// A delayed adapter cannot reuse a guard after refusal or cancellation.
const submit = Effect.fnUntraced(function* (
  operator: typeof InstallationOperator.Service,
  clock: Clock.Clock,
  current: Inventory,
  state: State,
  write: Write,
) {
  let open = true;
  let reused = false;
  let refusal: OwnerClaimError | undefined;
  let approved = false;
  // A failed confirmation requires reconciliation even on guard refusal.
  const outcome = yield* Effect.suspend(() =>
    operator.apply(current, state, write, (advance) => {
      if (!open) {
        reused = true;
        return false;
      }
      open = false;
      const pending = state.invitation;
      if (pending)
        refusal = invitationSubmissionFailure(clock, advance, {
          start: pending.greatestSecond,
          end: pending.reservation.expiresAt,
        });
      approved = !refusal && !reused;
      return approved;
    }),
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        open = false;
      }),
    ),
  );
  if (reused || (outcome === "applied" && !approved))
    return yield* InstallationError.make({ reason: "evidence" });
  if (outcome === "applied") return;
  if (refusal) return yield* refusal;
  return yield* conflict();
});

export const provisionInstallation = Effect.fn("installation.provision")(
  function* (input: unknown, expected: unknown) {
    const operator = yield* InstallationOperator;
    const clock = yield* Clock.Clock;
    let previous = -1;
    while (true) {
      const current = yield* confirmedInventory(input, expected);
      const raw = yield* operator.read(current.target);
      const state = yield* Schema.decodeUnknownEffect(ProvisioningState)(raw, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(() => InstallationError.make({ reason: "evidence" })),
      );
      if (!identityMatches(current, state)) return yield* conflict();
      const next = progress(current, state);
      if (!next || next.rank <= previous) return yield* conflict();
      if (next.step === "reserve" && !hasOwnerCapacity(current))
        return yield* InstallationError.make({ reason: "target" });
      const invitation = state.invitation;
      if (
        invitation &&
        (invitation.record.state === "revoked" ||
          (invitation.record.state === "pending" &&
            invitation.greatestSecond >= invitation.reservation.expiresAt))
      )
        return yield* OwnerClaimError.make({ reason: "denied" });
      if (next.step === null)
        return InstallationInspection.make({
          ...current.target,
          state: "installed",
        });

      const write: Write = next.resource
        ? { kind: "create", resource: next.resource }
        : {
            kind: "checkpoint",
            next: { plan: current.plan, through: next.step },
          };
      yield* submit(operator, clock, current, state, write);
      previous = next.rank;
    }
  },
);
