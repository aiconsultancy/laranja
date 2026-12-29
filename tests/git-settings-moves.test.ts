import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  acceptedSettings,
  GitSettingsSnapshot,
  observeSettingsMove,
  proposeSettings,
  reviewSettingsPatch,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { configKey, projectConfig } from "../src/hosts/project-config.ts";
import { Revision } from "../src/preview-plan/index.ts";
import {
  access,
  firstMove,
  host,
  initialized,
  request,
  restart,
  reviewed,
  signed,
  submitted,
  yaml,
  state,
  recoveryPolicy,
} from "./git-settings-fixture.ts";
import { authorize, fixture, owner, sign } from "./site-fixture.ts";

test("a rewind cannot restore an old receipt or review after an undecidable or rejected move", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed();
      const current = { ...initialized, accepted, policy: recoveryPolicy };
      const text = yaml.replace("expected: 0", "expected: 1");
      const { incoming, writer, authorToken } = yield* submitted(text, current);
      const actor = request(authorToken);
      const start =
        yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(current);
      const moved = yield* observeSettingsMove(start, incoming.head, incoming);
      const rejected = writer({
        ...moved,
        incoming,
        locked: { ...state.locked, warningHours: true },
      });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(rejected, actor))).phase,
      ).toBe("conflict");
      const saved = yield* restart(rejected);
      expect(saved.settled.length).toBe(Number(saved.refGeneration));
      const undecidable = yield* observeSettingsMove(start, incoming.head);
      const backfill = writer({ ...undecidable, incoming });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(backfill, actor))).phase,
      ).toBe("conflict");
      expect((yield* restart(backfill)).accepted).toEqual(accepted);
      for (const history of [undecidable, saved]) {
        const rewind = yield* observeSettingsMove(
          { ...history, locked: state.locked },
          accepted.head,
        );
        const restored = {
          ...current,
          refGeneration: rewind.refGeneration,
          settled: rewind.settled,
          rejected: rewind.rejected,
        };
        const read = host(yield* restart(host(restored)));
        expect((yield* Effect.flip(acceptedSettings(read, actor))).phase).toBe(
          "conflict",
        );
        const patch = yield* proposeSettings(read, actor, text);
        expect(patch.digest).not.toBe(incoming.proposal.digest);
        const reviewer = request(
          yield* Effect.promise(() => sign("new-reviewer")),
        );
        expect(
          (yield* Effect.flip(
            reviewSettingsPatch(read, reviewer, incoming.proposal),
          )).phase,
        ).toBe("conflict");
        const repeat = yield* submitted(text, restored, "repeat-tip");
        expect(repeat.incoming.head).toBe(incoming.head);
        expect(repeat.incoming.proposal).toEqual(patch);
        expect(repeat.incoming.review.candidates[0].approvalStatus).toBe(
          "current",
        );
        const repeated = yield* observeSettingsMove(
          rewind,
          repeat.incoming.head,
          repeat.incoming,
        );
        expect(repeated).not.toHaveProperty("incoming");
        expect(repeated.settled).toEqual([
          accepted.head,
          incoming.head,
          accepted.head,
          incoming.head,
        ]);
        const blocked = repeat.writer({
          ...repeated,
          incoming: repeat.incoming,
        });
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(blocked, actor))).phase,
        ).toBe("conflict");
        // In a separate trial a reviewed replacement child does restore reads.
        const child = yield* submitted(text, restored);
        const pending = child.writer(
          yield* observeSettingsMove(
            rewind,
            child.incoming.head,
            child.incoming,
          ),
        );
        const receipt = yield* verifySettingsAcceptance(pending, actor);
        expect(receipt.proposal).toEqual(patch);
        expect((yield* acceptedSettings(pending, actor)).head).toBe(
          receipt.head,
        );
      }
      for (const refGeneration of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        expect(
          (yield* Effect.flip(
            acceptedSettings(host({ ...current, refGeneration }), actor),
          )).phase,
        ).toBe("store");
      }
    }),
  ));

test("the exact retained pin and live ref are required for either outcome", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const action of [
        "delete",
        "move",
        "recreate",
        "swap",
        "specification",
      ]) {
        const { incoming, writer, changeCandidate } = yield* submitted();
        const sibling = incoming.review.candidates[1]?.pin;
        if (!sibling) return yield* Effect.die("Missing alternative pin");
        const pin = action === "swap" ? sibling : { ...incoming.pin };
        if (action === "delete" || action === "recreate") changeCandidate(null);
        if (action === "move") changeCandidate(Revision.make("e".repeat(40)));
        if (action === "recreate") changeCandidate(incoming.head);
        expect(incoming.review.candidates[0].available).toBe(true);
        for (const warningHours of [true, false]) {
          const initial = {
            ...firstMove,
            locked: { ...state.locked, warningHours },
            incoming: {
              ...incoming,
              pin:
                action === "specification"
                  ? { ...pin, specification: sibling.specification }
                  : pin,
            },
          };
          const pending = writer(initial);
          expect(
            (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
              .phase,
          ).toBe("conflict");
          expect(pending.current()).toBe(initial);
        }
      }
    }),
  ));

test("a restored observation and receipt must follow the actual settled parent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* submitted();
      const previous = { ...firstMove, settled: [firstMove.head] };
      const text = yaml + "\n";
      const second = yield* submitted(text, previous, "normal", first.tree);
      const next = {
        ...previous,
        refGeneration: 2,
        head: second.incoming.head,
        incoming: second.incoming,
      };
      const unrelated = "e".repeat(40);
      const bad = yield* restart(host({ ...next, settled: [unrelated] }));
      const blocked = second.writer(bad);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(blocked, request())))
          .phase,
      ).toBe("conflict");
      expect(blocked.current()).toBe(bad);
      expect(
        (yield* Effect.flip(proposeSettings(blocked, request(), text))).phase,
      ).toBe("store");
      const valid = second.writer(next);
      yield* verifySettingsAcceptance(valid, request());
      const saved = yield* restart(valid);
      const broken = host({ ...saved, settled: [unrelated, saved.head] });
      expect(
        (yield* Effect.flip(acceptedSettings(broken, request()))).phase,
      ).toBe("store");
    }),
  ));

test("Git and gateway writers compete for the same project object, including an in-flight apply", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actor = yield* signed(owner);
      const patch = yield* proposeSettings(host(state), request(), yaml);
      const storage = fixture();
      const store = storage.env.STORE;
      const gateway = projectConfig(store, actor);
      const { apply } = yield* gateway.plan(patch.next);
      // Capture the real read before Git wins, then deliver that stale read
      // to an in-flight gateway apply. Its conditional put must still lose.
      const key = configKey(actor, patch.current.scope);
      const before = store.get(key);
      expect(yield* Effect.promise(() => before)).toBeNull();
      const { incoming, writer } = yield* submitted(
        yaml,
        state,
        "normal",
        undefined,
        storage,
      );
      const pending = writer({ ...firstMove, incoming });
      const receipt = yield* verifySettingsAcceptance(pending, request());
      expect((yield* Effect.flip(gateway.plan(patch.next))).status).toBe(409);
      expect((yield* Effect.flip(gateway.apply(apply))).status).toBe(409);
      const inFlight = projectConfig(
        {
          ...store,
          get: (requested) => {
            expect(requested).toBe(key);
            return before;
          },
          put: (...args) => {
            expect(args[2].onlyIf).toEqual({ etagDoesNotMatch: "*" });
            return store.put(...args);
          },
        },
        actor,
      );
      expect((yield* Effect.flip(inFlight.apply(apply))).status).toBe(409);
      expect((yield* acceptedSettings(pending, request())).head).toBe(
        receipt.head,
      );

      const sibling = projectConfig(
        store,
        yield* signed(owner, {
          ...access,
          changeScope: { ...access.changeScope, projectId: "other" },
        }),
      );
      const next = yield* sibling.plan(patch.next);
      expect((yield* sibling.apply(next.apply)).revision).toBeGreaterThan(
        next.current.revision,
      );
      expect((yield* Effect.flip(gateway.apply(apply))).status).toBe(409);

      const other = fixture();
      const winner = projectConfig(other.env.STORE, actor);
      const saved = yield* winner.apply(apply);
      const blocked = yield* Effect.flip(
        submitted(yaml, state, "normal", undefined, other),
      );
      if (!("phase" in blocked))
        return yield* Effect.die("Expected ownership conflict");
      expect(blocked.phase).toBe("conflict");
      expect(yield* winner.get({})).toEqual(saved);
    }),
  ));

test("losing ownership during verification prevents either decision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const warningHours of [true, false]) {
        const storage = fixture();
        const { incoming, writer } = yield* submitted(
          yaml,
          state,
          "normal",
          undefined,
          storage,
        );
        const initial = {
          ...firstMove,
          incoming,
          locked: { ...state.locked, warningHours },
        };
        const key = configKey(yield* signed(owner), incoming.source.scope);
        const pending = writer(initial);
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(
            Effect.tap(() => Effect.sync(() => storage.values.delete(key))),
          );
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance({ ...pending, verify }, request()),
          )).phase,
        ).toBe("conflict");
        expect(pending.current()).toBeUndefined();
      }
    }),
  ));

test("an overtaken pending move is settled before processing its successor", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const start =
        yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(state);
      const first = yield* submitted();
      const pending = yield* observeSettingsMove(
        start,
        first.incoming.head,
        first.incoming,
      );
      const text = yaml + "\n";
      const current = { ...firstMove, incoming: first.incoming };
      const second = yield* submitted(text, current, "normal", first.tree);
      const closed = yield* observeSettingsMove(pending, second.incoming.head);
      expect(closed.settled).toEqual([
        first.incoming.head,
        second.incoming.head,
      ]);
      expect((yield* proposeSettings(host(closed), request(), text)).base).toBe(
        second.incoming.head,
      );
      const next = yield* observeSettingsMove(
        pending,
        second.incoming.head,
        second.incoming,
      );
      expect(next.settled).toEqual([first.incoming.head]);
      const gap = host({ ...next, settled: [] });
      expect(
        (yield* Effect.flip(proposeSettings(gap, request(), text))).phase,
      ).toBe("store");
      const writer = second.writer(next);
      yield* verifySettingsAcceptance(writer, request());
      expect((yield* restart(writer)).settled).toEqual(closed.settled);
    }),
  ));

test("an earlier approval still counts after an unrelated journal change before the move", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer } = yield* submitted(
        yaml,
        state,
        "alternative-first",
      );
      expect(incoming.sequenceAtMove).toBeGreaterThan(
        incoming.approvalSequence,
      );
      const pending = writer({ ...firstMove, incoming });
      const receipt = yield* verifySettingsAcceptance(pending, request());
      expect(receipt.approvalSequence).toBe(incoming.approvalSequence);
      const saved = yield* restart(pending);
      const future = host({
        ...saved,
        accepted: { ...receipt, sequenceAtMove: receipt.review.sequence + 1 },
      });
      expect(
        (yield* Effect.flip(acceptedSettings(future, request()))).phase,
      ).toBe("evidence");
    }),
  ));
