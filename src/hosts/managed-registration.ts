import type { DatabaseSync } from "node:sqlite";

import { Clock, Effect, Schema } from "effect";

import { ChangeScope, PlanError } from "../preview-plan/index.ts";
import { Registration } from "../release/index.ts";
import { prepareIntegration } from "./managed-integration.ts";
import { ManagedTestSetup } from "./managed-results.ts";
import {
  ManagedRun,
  ManagedTestHistory,
  readManagedTestHistory,
} from "./managed-runs.ts";
import { Origin } from "./release-origin.ts";

// Private input from the operator, never from the proposed Change. The
// preview ticket pins the tested bytes while candidateHead pins integration.
export const ManagedRegistrationCheck = Schema.Struct({
  destination: Schema.Struct({
    origin: Origin,
    installationId: ManagedTestSetup.fields.installationId,
    serviceId: ManagedTestSetup.fields.serviceId,
    scope: ChangeScope,
    environment: Schema.Literal("production"),
  }),
  preview: ManagedTestSetup,
  integrated: ManagedTestSetup,
  registration: Registration,
  run: ManagedRun,
});
type Selected = typeof ManagedRegistrationCheck.Type;
type Reader = Parameters<typeof readManagedTestHistory>[1];
const same = Schema.toEquivalence(ManagedRegistrationCheck);
const sameHistory = Schema.toEquivalence(ManagedTestHistory);
const sameRun = Schema.toEquivalence(ManagedRun);
const sameKey = Schema.toEquivalence(ManagedRun.fields.key);
const conflict = () => PlanError.make({ phase: "mismatch" });
const denied = () => PlanError.make({ phase: "grant" });

const sameScope = Schema.toEquivalence(ChangeScope);
function matches({ destination, preview, integrated, registration }: Selected) {
  const { receipt, candidateHead } = registration;
  const { pin } = preview.registration;
  return (
    destination.installationId === preview.installationId &&
    destination.serviceId === preview.serviceId &&
    sameScope(destination.scope, pin.scope) &&
    receipt.changeId === pin.changeId &&
    receipt.version === pin.version &&
    receipt.proposalDigest === pin.proposalDigest &&
    receipt.root === pin.root &&
    receipt.head === pin.revision &&
    candidateHead === integrated.registration.pin.revision
  );
}

// Check only the managed test prerequisite. The independent verifier must
// establish static byte equivalence and verify the serving preview itself.
// Never publish a registration, reserve a job or grant release permission.
export const checkManagedRegistration = Effect.fn("managed.registration")(
  function* (
    db: DatabaseSync,
    host: {
      readonly current: Effect.Effect<unknown, PlanError>;
      readonly authorized: (selected: Selected) => boolean;
      readonly history: Omit<Reader, "current">;
    },
  ) {
    const current = host.current.pipe(
      Effect.flatMap((raw) =>
        Schema.decodeUnknownEffect(ManagedRegistrationCheck)(raw, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(conflict)),
      ),
    );
    const selected = yield* current;
    const { destination, preview, integrated, registration, run } = selected;
    const requireReader = Effect.try({
      try: () => {
        if (
          db.isTransaction !== false ||
          db.prepare("PRAGMA query_only").get()?.["query_only"] !== 1
        )
          throw new Error("expected an idle query-only connection");
      },
      catch: () => PlanError.make({ phase: "store" }),
    });
    const clock = yield* Clock.Clock;
    let last = 0;
    let valid = true;
    const allowed = () => {
      try {
        const granted = host.authorized(selected);
        const now = clock.currentTimeMillisUnsafe();
        valid &&=
          granted === true &&
          Number.isSafeInteger(now) &&
          now >= last &&
          now < registration.receipt.expires;
        last = now;
      } catch {
        valid = false;
      }
      return valid;
    };
    if (!allowed()) return yield* denied();
    if (!matches(selected)) return yield* conflict();
    yield* requireReader;
    const reader = host.history;
    const read: Reader["read"] = (input) =>
      Effect.suspend(() =>
        allowed() ? reader.read(input) : Effect.fail(denied()),
      ).pipe(
        Effect.flatMap((result) =>
          allowed() ? Effect.succeed(result) : Effect.fail(denied()),
        ),
      );
    let attemptAllowed = () => true;
    let historyAllowed = () => true;
    const verify = Effect.gen(function* () {
      const { plan, previewStatus } = yield* prepareIntegration({
        current: Effect.succeed({ preview, integrated }),
        read,
        authorized: allowed,
      });
      if (
        previewStatus === "review" ||
        plan.status === "held" ||
        !sameKey(plan.next, run.key)
      )
        return yield* conflict();
      yield* requireReader;
      const inspect = readManagedTestHistory(db, {
        current: Effect.succeed(integrated),
        read,
        authorizedHistory(setup, key) {
          historyAllowed = () =>
            key !== null &&
            sameKey(key, run.key) &&
            reader.authorizedHistory(setup, key) === true;
          return allowed() && historyAllowed() && allowed();
        },
        eligible(setup, check) {
          attemptAllowed = () =>
            check.action === "reuse" &&
            sameRun(run, check.run) &&
            reader.eligible(setup, check) === true;
          return allowed() && attemptAllowed() && allowed();
        },
        confirmedHistory: (setup, key, chain) =>
          allowed() &&
          chain.run !== null &&
          sameRun(run, chain.run) &&
          reader.confirmedHistory(setup, key, chain) === true &&
          allowed(),
        ...(reader.verifiedReport && {
          verifiedReport: reader.verifiedReport.bind(reader),
        }),
        ...(reader.verifiedJUnit && {
          verifiedJUnit: reader.verifiedJUnit.bind(reader),
        }),
        ...(reader.verifiedTRX && {
          verifiedTRX: reader.verifiedTRX.bind(reader),
        }),
        ...(reader.verifiedTimeout && {
          verifiedTimeout: reader.verifiedTimeout.bind(reader),
        }),
      });
      const passing = inspect.pipe(
        Effect.filterOrFail(
          (history) =>
            history.test.status === "passed" && history.test.runId === run.id,
          () => PlanError.make({ phase: "evidence" }),
        ),
      );
      const first = yield* passing;
      if (!same(selected, yield* current)) return yield* conflict();
      // The final selection can suspend. Verify the journal, original
      // report, previous timeout and independent confirmation again.
      yield* requireReader;
      const history = yield* passing;
      if (!sameHistory(first, history)) return yield* conflict();
      yield* requireReader;
      return { advisory: true, destination, registration, history } as const;
    });
    const checked = yield* Effect.result(verify);
    const permitted = yield* Effect.try({
      try: () => allowed() && historyAllowed() && attemptAllowed() && allowed(),
      catch: denied,
    });
    if (!permitted) return yield* denied();
    if (checked._tag === "Failure") return yield* checked.failure;
    return checked.success;
  },
);
