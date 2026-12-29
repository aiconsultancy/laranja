import type { DatabaseSync } from "node:sqlite";

import { Clock, Effect, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { Registration } from "../release/index.ts";
import { planIntegratedTest } from "./managed-integration.ts";
import { ManagedTestSetup } from "./managed-results.ts";
import { ManagedRun, readManagedTestHistory } from "./managed-runs.ts";

// Private input from the operator, never from the proposed Change. The
// preview ticket pins the tested bytes while candidateHead pins integration.
export const ManagedRegistrationCheck = Schema.Struct({
  preview: ManagedTestSetup,
  integrated: ManagedTestSetup,
  registration: Registration,
  run: ManagedRun,
});
type Selected = typeof ManagedRegistrationCheck.Type;
type Reader = Parameters<typeof readManagedTestHistory>[1];
const same = Schema.toEquivalence(ManagedRegistrationCheck);
const sameRun = Schema.toEquivalence(ManagedRun);
const sameKey = Schema.toEquivalence(ManagedRun.fields.key);
const conflict = () => PlanError.make({ phase: "mismatch" });
const denied = () => PlanError.make({ phase: "grant" });

function matches({ preview, integrated, registration }: Selected) {
  const { receipt, candidateHead } = registration;
  const { pin } = preview.registration;
  return (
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
    const { preview, integrated, registration, run } = selected;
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
      const plan = yield* planIntegratedTest({
        current: Effect.succeed({ preview, integrated }),
        read,
        authorized: allowed,
      });
      if (plan.status === "held" || !sameKey(plan.next, run.key))
        return yield* conflict();
      const history = yield* readManagedTestHistory(db, {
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
      if (history.test.status !== "passed" || history.test.runId !== run.id)
        return yield* PlanError.make({ phase: "evidence" });
      if (!same(selected, yield* current)) return yield* conflict();
      return { advisory: true, registration, history } as const;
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
