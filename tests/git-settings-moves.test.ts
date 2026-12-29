import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  coordinateChange,
  coordinateSettingsChange,
  releasedProposal,
  releaseSelection,
} from "../src/hosts/change-coordinator.ts";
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
import { Receipt } from "../src/release/index.ts";
import {
  access,
  firstMove,
  gitMove,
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
      const { accepted, retained } = yield* reviewed();
      const current = { ...initialized, accepted, policy: recoveryPolicy };
      const text = yaml.replace("expected: 0", "expected: 1");
      const { incoming, writer, authorToken } = yield* submitted(
        text,
        current,
        "normal",
        undefined,
        { retained },
      );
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
      const backfill = (yield* submitted(text, current, "normal", undefined, {
        retained,
      })).writer({ ...undecidable, incoming });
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
        const read = host(yield* restart(host(restored, retained)), retained);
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
        const repeat = yield* submitted(
          text,
          restored,
          "repeat-tip",
          undefined,
          { retained },
        );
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
        const child = yield* submitted(text, restored, "normal", undefined, {
          retained,
        });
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
            acceptedSettings(
              host({ ...current, refGeneration }, retained),
              actor,
            ),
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
        const changedPin = action === "swap" || action === "specification";
        for (const warningHours of changedPin ? [false] : [true, false]) {
          const { incoming, writer, changeCandidate } = yield* submitted();
          const sibling = incoming.review.candidates[1]?.pin;
          if (!sibling) return yield* Effect.die("Missing alternative pin");
          const pin = action === "swap" ? sibling : { ...incoming.pin };
          if (action === "delete" || action === "recreate")
            changeCandidate(null);
          if (action === "move") changeCandidate(Revision.make("e".repeat(40)));
          if (action === "recreate") changeCandidate(incoming.head);
          expect(incoming.review.candidates[0].available).toBe(true);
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
          expect(pending.current()).toEqual(initial);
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
      expect(blocked.current()).toEqual(bad);
      expect(
        (yield* Effect.flip(proposeSettings(blocked, request(), text))).phase,
      ).toBe("store");
      const valid = (yield* submitted(
        text,
        previous,
        "normal",
        first.tree,
      )).writer(next);
      yield* verifySettingsAcceptance(valid, request());
      const saved = yield* restart(valid);
      const broken = host(
        { ...saved, settled: [unrelated, saved.head] },
        valid.retained,
      );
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
        { storage },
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
        submitted(yaml, state, "normal", undefined, { storage: other }),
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
          { storage },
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
      const future = host(
        {
          ...saved,
          accepted: { ...receipt, sequenceAtMove: receipt.review.sequence + 1 },
        },
        pending.retained,
      );
      expect(
        (yield* Effect.flip(acceptedSettings(future, request()))).phase,
      ).toBe("store");
    }),
  ));

test("the first decision across handles survives a concurrent change of locks", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const warningHours of [true, false]) {
        const { incoming, writer, locks, refresh } = yield* submitted();
        const first = writer({
          ...firstMove,
          incoming,
          locked: { ...state.locked, warningHours },
        });
        const other = (yield* refresh(
          access,
          yield* Effect.promise(() => sign("reviewer")),
        )).writer();
        const compete = Effect.gen(function* () {
          yield* locks({ ...state.locked, warningHours: !warningHours });
          const decide = verifySettingsAcceptance(other, request());
          if (warningHours) yield* decide;
          else expect((yield* Effect.flip(decide)).phase).toBe("evidence");
        });
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(
            Effect.tap(() => compete.pipe(Effect.orDie)),
          );
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance({ ...first, verify }, request()),
          )).phase,
        ).toBe("conflict");
        const saved = yield* restart(first);
        expect(saved).toEqual(yield* restart(other));
        expect(saved.acceptedHead).toBe(warningHours ? incoming.head : null);
        expect(saved.rejected).toEqual(warningHours ? [] : [incoming.head]);
        expect(saved.settled).toEqual([incoming.head]);
        expect(first.retained()).toEqual(saved.accepted);
      }
    }),
  ));

test("a successor move invalidates all prior handles during verification", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer, advanceRef, tree } = yield* submitted();
      const first = writer({ ...firstMove, incoming });
      const second = writer();
      const successor = Revision.make("e".repeat(40));
      const verify: typeof authorize = (raw, req) =>
        authorize(raw, req).pipe(
          Effect.tap(() =>
            advanceRef({ ...tree, revision: successor }).pipe(Effect.orDie),
          ),
        );
      expect(
        (yield* Effect.flip(
          verifySettingsAcceptance({ ...first, verify }, request()),
        )).phase,
      ).toBe("conflict");
      const saved = yield* restart(second);
      expect(saved.settled).toEqual([incoming.head, successor]);
      expect(saved.accepted).toBeNull();
      expect(saved.rejected).toEqual([]);
      expect(saved).toEqual(yield* restart(first));
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(second, request()))).phase,
      ).toBe("conflict");
    }),
  ));

test("a substituted reviewer cannot survive reload even when both event copies agree", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const { review } = accepted;
      const [row, ...rest] = review.candidates;
      const event = row.approval;
      if (!event || !review.history)
        return yield* Effect.die("Missing approval");
      const by = review.reportedBy;
      expect(by).not.toBe(event.by);
      expect(by).not.toBe(accepted.proposal.author);
      const altered = {
        ...accepted,
        review: {
          ...review,
          history: review.history.map((entry) => ({ ...entry, by })),
          candidates: [{ ...row, approval: { ...event, by } }, ...rest],
        },
      };
      expect(altered.review.review).toBe(review.review);
      const { incoming, writer } = yield* submitted();
      expect(incoming.review).toEqual(review);
      const initial = {
        ...firstMove,
        incoming: { ...incoming, review: altered.review },
      };
      const pending = writer(initial);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
          .phase,
      ).toBe("conflict");
      expect(pending.current()).toEqual(initial);
      for (const current of [
        host({ ...initialized, accepted: altered }, retained),
        host({ ...initialized, accepted }),
        host(state, retained),
      ]) {
        expect(
          (yield* Effect.flip(acceptedSettings(current, request()))).phase,
        ).toBe("store");
        expect(
          (yield* Effect.flip(proposeSettings(current, request(), yaml))).phase,
        ).toBe("store");
      }
    }),
  ));

test("an inconsistent starting tip stops review before a first patch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const invalid = { ...state, head: firstMove.head };
      expect(
        (yield* Effect.flip(proposeSettings(host(invalid), request(), yaml)))
          .phase,
      ).toBe("store");
      expect(Schema.is(GitSettingsSnapshot)(invalid)).toBe(false);
      const start =
        yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(state);
      const inconsistent = { ...start, head: Revision.make(firstMove.head) };
      expect(
        (yield* Effect.flip(
          observeSettingsMove(inconsistent, Revision.make("e".repeat(40))),
        )).phase,
      ).toBe("store");
    }),
  ));

test("genuine approval cannot reuse the last Change or candidate branch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const current = { ...initialized, accepted, policy: recoveryPolicy };
      for (const scenario of ["reuse-change", "reuse-branch"] as const) {
        const { incoming, writer, authorToken } = yield* submitted(
          yaml.replace("expected: 0", "expected: 1"),
          current,
          scenario,
          undefined,
          { retained },
        );
        expect(incoming.review.candidates[0].approvalStatus).toBe("current");
        expect(incoming.streamId === accepted.streamId).toBe(
          scenario === "reuse-change",
        );
        expect(incoming.pin.source?.ref === accepted.pin.source?.ref).toBe(
          scenario === "reuse-branch",
        );
        const pending = writer({
          ...current,
          head: incoming.head,
          refGeneration: 2,
          incoming,
        });
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance(pending, request(authorToken)),
          )).phase,
        ).toBe("conflict");
        expect((yield* restart(pending)).rejected).toEqual([incoming.head]);
      }
    }),
  ));

test("the archive is checked again inside each decision transaction", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const current = { ...initialized, accepted, policy: recoveryPolicy };
      for (const warningHours of [true, false]) {
        const { incoming, writer, loseArchive, authorToken } = yield* submitted(
          yaml
            .replace("expected: 0", "expected: 1")
            .replace("warningHours: 4", "warningHours: 1"),
          current,
          "normal",
          undefined,
          { retained },
        );
        const initial = {
          ...current,
          incoming,
          refGeneration: 2,
          head: incoming.head,
          locked: { ...state.locked, warningHours },
        };
        const pending = writer(initial);
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(Effect.tap(() => Effect.sync(loseArchive)));
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance(
              { ...pending, verify },
              request(authorToken),
            ),
          )).phase,
        ).toBe("conflict");
        expect(pending.current()).toEqual(initial);
        expect(pending.retained()).toBeNull();
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance(pending, request(authorToken)),
          )).phase,
        ).toBe("store");
      }
    }),
  ));

test("a real approval by the author still records a settings rejection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer } = yield* submitted(
        yaml,
        state,
        "self-approval",
      );
      const row = incoming.review.candidates[0];
      expect(row.approvalStatus).toBe("current");
      expect(row.approval?.by).toBe(incoming.proposal.author);
      const pending = writer({ ...firstMove, incoming });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
          .phase,
      ).toBe("evidence");
      expect((yield* restart(pending)).rejected).toEqual([incoming.head]);
    }),
  ));

test("same-store settings and release approvals cannot cross journals even for the same Change", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { sync, decision, incoming } = yield* submitted();
      const { env, values } = fixture();
      const reporter = yield* signed(
        yield* Effect.promise(() => sign("reporter")),
      );
      const reviewer = yield* signed(
        yield* Effect.promise(() => sign("reviewer")),
      );
      const validate = () => Effect.die("No preview receipt");
      const ordinary = yield* coordinateChange(
        env.STORE,
        reporter,
        sync,
        validate,
      );
      const settings = yield* coordinateSettingsChange(
        env.STORE,
        reporter,
        sync,
      );
      expect(values.size).toBe(2);
      expect(ordinary.candidates[0].pin).toEqual(settings.candidates[0].pin);
      expect(settings.streamId).toBe(incoming.streamId);
      expect(settings.review).toBe(decision.review);
      expect(settings.streamId).not.toBe(ordinary.streamId);
      expect(settings.review).not.toBe(ordinary.review);
      const releaseDecision = { ...decision, review: ordinary.review };
      expect(
        (yield* Effect.flip(
          coordinateChange(env.STORE, reviewer, decision, validate),
        )).status,
      ).toBe(409);
      expect(
        (yield* Effect.flip(
          coordinateSettingsChange(env.STORE, reviewer, releaseDecision),
        )).status,
      ).toBe(409);
      const approved = yield* coordinateSettingsChange(
        env.STORE,
        reviewer,
        decision,
      );
      expect(approved).toEqual(incoming.review);
      const unchanged = yield* coordinateChange(
        env.STORE,
        reporter,
        { changeId: decision.changeId },
        validate,
      );
      expect(unchanged.candidates[0].approvalStatus).toBe("missing");
      const released = yield* coordinateChange(
        env.STORE,
        reviewer,
        releaseDecision,
        validate,
      );
      expect(released.candidates[0].approvalStatus).toBe("current");
      expect(released.review).not.toBe(approved.review);
      expect(
        (yield* Effect.flip(
          coordinateSettingsChange(env.STORE, reporter, {
            ...decision,
            action: "select",
            expected: approved.sequence,
            review: approved.review,
          }),
        )).status,
      ).toBe(403);
      const { changeId, version, proposalDigest, revision, root } =
        incoming.pin;
      const receipt = yield* Schema.decodeEffect(Receipt)({
        changeId,
        version,
        proposalDigest,
        head: revision,
        root,
        key: "a".repeat(32),
        expires: Number.MAX_SAFE_INTEGER,
        artifactDigest: "b".repeat(64),
      });
      const verifier = yield* signed(
        yield* Effect.promise(() => sign("check")),
      );
      expect(verifier.canVerify(verifier.principal)).toBe(true);
      expect(
        (yield* Effect.flip(
          coordinateSettingsChange(env.STORE, verifier, {
            action: "verify",
            changeId,
            candidateId: decision.candidateId,
            expected: approved.sequence,
            review: approved.review,
            receipt,
          }),
        )).status,
      ).toBe(403);
      if (!released.streamId)
        return yield* Effect.die("Missing release stream");
      const lookup = releasedProposal(
        env.STORE,
        reporter,
        receipt,
        released.streamId,
      );
      expect(yield* lookup).toEqual(released.proposal);
      expect(
        (yield* Effect.flip(
          releasedProposal(env.STORE, reporter, receipt, incoming.streamId),
        )).status,
      ).toBe(404);
      const keys = [...values.keys()];
      const ordinaryKey = keys.find((key) => key.startsWith("changes/"));
      const settingsKey = keys.find((key) =>
        key.startsWith("settings-changes/"),
      );
      if (!ordinaryKey || !settingsKey)
        return yield* Effect.die("Missing separate journals");
      const bytes = values.get(ordinaryKey);
      const other = values.get(settingsKey);
      if (!bytes || !other) return yield* Effect.die("Missing journal bytes");
      values.set(ordinaryKey, other);
      values.set(settingsKey, bytes);
      expect((yield* Effect.flip(lookup)).status).toBe(503);
      expect(
        (yield* Effect.flip(releaseSelection(env.STORE, reporter, receipt)))
          .reason,
      ).toBe("unavailable");
      const query = { changeId: decision.changeId };
      expect(
        (yield* Effect.flip(
          coordinateChange(env.STORE, reporter, query, validate),
        )).status,
      ).toBe(503);
      expect(
        (yield* Effect.flip(
          coordinateSettingsChange(env.STORE, reporter, query),
        )).status,
      ).toBe(503);
    }),
  ));

test("neither refresh nor decision may replace the approval sequence captured at the protected move", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer, refresh } = yield* submitted(
        yaml,
        state,
        "alternative-first",
      );
      expect(incoming.approvalSequence).toBeLessThan(incoming.sequenceAtMove);
      const initial = {
        ...firstMove,
        incoming: { ...incoming, approvalSequence: incoming.sequenceAtMove },
      };
      const pending = writer(initial);
      const failure = yield* Effect.flip(refresh(access));
      if (!("phase" in failure))
        return yield* Effect.die("Expected a stale snapshot");
      expect(failure.phase).toBe("conflict");
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
          .phase,
      ).toBe("conflict");
      expect(pending.current()).toEqual(initial);
    }),
  ));

test("incomplete comparisons and an impossible rejection history fail before any decision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer } = yield* submitted();
      const { streamId, history, ...rest } = incoming.review;
      const initial = { ...firstMove, incoming };
      const pending = writer(initial);
      for (const change of [
        { incoming: { ...incoming, review: { ...rest, streamId } } },
        { incoming: { ...incoming, review: { ...rest, history } } },
        { rejected: ["f".repeat(40)] },
      ]) {
        const stale = {
          ...pending,
          current: () => ({ ...initial, ...change }),
        };
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(stale, request())))
            .phase,
        ).toBe("store");
        expect(pending.current()).toEqual(initial);
      }
      yield* verifySettingsAcceptance(pending, request());
    }),
  ));

test("one fenced project accepts two reviews then recovers forward after rejection and cleanup", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { storage, first, original, accepted } = yield* reviewed();
      const key = configKey(yield* signed(owner), accepted.source.scope);
      const marker = storage.values.get(key);
      expect(marker).toBeDefined();

      const text = yaml
        .replace("expected: 0", "expected: 1")
        .replace("Check navigation.", "Check links.");
      const second = yield* first.next(text);
      const actor = request(second.authorToken);
      const pending = second.writer();
      expect(original.current()).toEqual(pending.current());
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(original, actor))).phase,
      ).toBe("conflict");
      yield* second.retireOther;
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, actor))).phase,
      ).toBe("conflict");
      const fresh = yield* second.refresh(access, second.authorToken);
      const latest = yield* verifySettingsAcceptance(fresh.writer(), actor);
      expect(latest.approvalSequence).toBe(second.incoming.approvalSequence);
      expect(latest.review.sequence).toBeGreaterThan(latest.sequenceAtMove);
      expect(latest.base).toBe(accepted.head);
      yield* second.cleanup;
      expect((yield* acceptedSettings(original, actor)).head).toBe(latest.head);

      const replacement = text.replace("expected: 1", "expected: 2");
      const stale = yield* first.next(
        replacement.replace("warningHours: 4", "warningHours: 8"),
      );
      yield* stale.locks({ ...state.locked, warningHours: true });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(stale.writer(), actor)))
          .phase,
      ).toBe("evidence");
      yield* stale.cleanup;
      expect((yield* restart(original)).rejected).toEqual([
        stale.incoming.head,
      ]);
      expect(original.retained()).toEqual(latest);
      expect(
        (yield* Effect.flip(acceptedSettings(original, actor))).phase,
      ).toBe("conflict");

      const repair = yield* first.next(
        replacement.replace("Check links.", "Check labels."),
      );
      const restored = yield* verifySettingsAcceptance(repair.writer(), actor);
      expect(restored.base).toBe(stale.incoming.head);
      expect(restored.proposal.afterRejection).toBe(stale.incoming.head);
      expect(restored.proposal.acceptedHead).toBe(latest.head);
      yield* repair.cleanup;
      const saved = yield* restart(original);
      expect(saved.settled).toEqual([
        accepted.head,
        latest.head,
        stale.incoming.head,
        restored.head,
      ]);
      expect(saved.rejected).toEqual([stale.incoming.head]);
      expect(saved.accepted).toEqual(original.retained());
      expect(saved.accepted).toEqual(restored);
      const effective = (yield* acceptedSettings(original, actor)).effective;
      expect(Number(effective.revision)).toBe(3);
      expect(String(effective.guidance)).toBe("Check labels.");
      expect(Number(effective.warningHours)).toBe(4);
      expect(
        [...storage.values.keys()].filter((k) =>
          k.startsWith("settings-changes/"),
        ),
      ).toHaveLength(4);
      expect(storage.values.get(key)).toBe(marker);
      storage.values.delete(key);
      const blocked = yield* Effect.flip(
        first.next(replacement.replace("expected: 2", "expected: 3")),
      );
      if (!("phase" in blocked))
        return yield* Effect.die("Expected ownership conflict");
      expect(blocked.phase).toBe("conflict");
      expect(storage.values.has(key)).toBe(false);
    }),
  ));

test("an undecidable tree remains the recovery parent even after a reviewed repeat closes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const rewind of [false, true]) {
        const { first, original, accepted, storage } = yield* reviewed();
        const key = configKey(yield* signed(owner), accepted.source.scope);
        const marker = storage.values.get(key);
        const text = yaml.replace("expected: 0", "expected: 1") + "\n";
        const observed = gitMove(
          yield* restart(original),
          "c".repeat(40),
          text,
          rewind ? "normal" : "addition",
          first.tree,
        ).next;
        yield* first.advanceRef(observed);
        if (rewind) {
          yield* first.advanceRef(first.tree);
          const refused = yield* Effect.flip(first.next(text, "repeat-tip"));
          if (!("phase" in refused))
            return yield* Effect.die("Expected closed revision");
          expect(refused.phase).toBe("conflict");
        }
        const closed = yield* restart(original);
        expect(closed.head).toBe(observed.revision);
        const pair = [accepted.head, observed.revision];
        expect(closed.settled).toEqual(rewind ? [...pair, ...pair] : pair);
        expect(closed.incoming).toBeUndefined();
        expect(
          (yield* Effect.flip(acceptedSettings(original, request()))).phase,
        ).toBe("conflict");

        const repair = yield* first.next(text + "\n");
        expect(repair.tree.entries.size).toBe(observed.entries.size);
        const receipt = yield* verifySettingsAcceptance(
          repair.writer(),
          request(),
        );
        expect(storage.values.get(key)).toBe(marker);
        expect(storage.values.size).toBe(rewind ? 4 : 3);
        expect(receipt.base).toBe(observed.revision);
        expect(receipt.proposal.acceptedHead).toBe(accepted.head);
        expect((yield* acceptedSettings(original, request())).head).toBe(
          receipt.head,
        );
      }
    }),
  ));
