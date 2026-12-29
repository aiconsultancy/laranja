import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { State } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import {
  alreadyLive,
  Change,
  Generation,
  Environment,
  rollbackPlan,
  Scope,
} from "./environment.ts";
import { approve, observe, request, start } from "./fixture.ts";
import { accept, type Model } from "./prediction.ts";
import { possibleRollback, possibleSnapshot, snapshot } from "./snapshot.ts";

const digest = (id: number) => id.toString(16).padStart(64, "0");
const releases = [digest(1), digest(2), digest(3)];
const encode = Schema.encodeEffect(
  Schema.fromJsonString(Environment.definition.state),
);
type Step = { state: Model; applied: typeof Target.Type };

// Drive the same aggregate as the writer. Coalesce equal settled states
// at each generation, after checking every incoming transition.
test.each(["no evidence", "current only", "both sites"])(
  "inspection accepts six generations of mixed releases and recoveries with %s",
  (mode) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const scope = Scope.make(request.scope);
        const original = yield* Schema.decodeEffect(State)({
          generation: 3,
          current: digest(1),
          previous: mode === "both sites" ? digest(2) : null,
          ...(mode === "no evidence" ? {} : { currentEvidence: digest(20) }),
          ...(mode === "both sites" ? { previousEvidence: digest(11) } : {}),
        });
        let frontier: Step[] = [
          {
            state: yield* Schema.decodeEffect(Environment.definition.state)(
              snapshot(scope, original),
            ),
            applied: yield* Schema.decodeEffect(Target)({
              scope,
              operation: "initial",
              generation: original.generation,
              plan: {
                kind: "static",
                release: digest(1),
                id: digest(93),
                ...(original.currentEvidence
                  ? { evidence: original.currentEvidence }
                  : {}),
              },
            }),
          },
        ];
        const check = (state: Model, applied: typeof Target.Type) => {
          expect(possibleSnapshot(original, state, applied)).toBe(true);
          if (state.live && state.liveEvidence) {
            const previous = {
              release: state.live,
              evidence: state.liveEvidence,
            };
            expect(
              possibleSnapshot(original, { ...state, previous }, applied),
            ).toBe(false);
          }
        };
        for (let depth = 0; depth < 6; depth++) {
          const next = new Map<string, Step>();
          for (const { state, applied } of frontier) {
            const { generation } = state;
            const operation = "step-" + depth;
            const rollback = rollbackPlan(state);
            const offers = releases.map((release, i) => ({
              kind: "static" as const,
              release,
              id: digest(1000 + generation * 10 + i),
              evidence: digest(generation * 10 + i),
            }));
            for (const plan of [...offers, ...(rollback ? [rollback] : [])]) {
              const base = yield* Schema.decodeEffect(Target)({
                scope,
                operation,
                generation,
                plan,
              });
              if (plan !== rollback && alreadyLive(state, base.plan)) continue;
              // Fixture evidence encodes its original generation in the tens.
              const proof = {
                promotionId: plan.id,
                id: plan.evidence,
                release: plan.release,
                generation: Math.floor(Number.parseInt(plan.evidence, 16) / 10),
                verifier: approve.actor,
              };
              let executing: Model;
              if (plan === rollback) {
                executing = yield* accept(state, {
                  ...request,
                  ...base,
                  action: { _tag: "Rollback", artifactVerified: true, proof },
                });
                const fact = yield* Schema.decodeEffect(
                  Change.fields.action.cases.Rollback.fields.proof,
                )(proof);
                const fits = (at = fact.generation) =>
                  possibleRollback(original, executing, generation, {
                    ...fact,
                    generation: at,
                  });
                expect(fits()).toBe(true);
                if (state.failed && fact.generation >= original.generation) {
                  if (
                    state.previous &&
                    state.previous.evidence !== original.currentEvidence
                  )
                    expect(fits(Generation.make(original.generation))).toBe(
                      false,
                    );
                  if (!state.previous && original.currentEvidence)
                    expect(fits(Generation.make(generation - 3))).toBe(false);
                }
              } else {
                const reserved = yield* accept(state, {
                  ...request,
                  ...base,
                  action: { ...request.action, proof },
                });
                check(reserved, applied);
                const approved = yield* accept(reserved, {
                  ...approve,
                  ...base,
                });
                check(approved, applied);
                executing = yield* accept(approved, { ...start, ...base });
              }
              check(executing, applied);
              const target = yield* Schema.decodeEffect(Target)({
                ...base,
                generation: generation + 1,
              });
              check(executing, target);
              for (const healthy of [true, false]) {
                const settled = yield* accept(executing, {
                  ...observe,
                  ...target,
                  action: { ...observe.action, healthy },
                });
                check(settled, target);
                next.set(yield* encode(settled), {
                  state: settled,
                  applied: target,
                });
              }
            }
          }
          frontier = [...next.values()];
          expect(frontier.length).toBeGreaterThan(0);
        }
      }),
    ),
  30_000,
);
