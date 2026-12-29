import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  acceptedSettings,
  GitSettings,
  verifySettingsAcceptance,
  proposeSettings,
  reviewSettingsPatch,
  SettingsPatch,
} from "../src/hosts/git-settings.ts";
import { exportPreferences } from "../src/hosts/project-config-file.ts";
import { projectConfig } from "../src/hosts/project-config.ts";
import {
  access,
  recoveryPolicy,
  advance,
  firstMove,
  head,
  host,
  initialized,
  loseReply,
  prior,
  request,
  localSnapshot,
  retain,
  reviewed,
  signed,
  source,
  state,
  submitted,
  yaml,
} from "./git-settings-fixture.ts";
import { authorize, fixture, owner, sign } from "./site-fixture.ts";

export type RefGenerationContract<
  T extends Brand.Brand<"GitSettingsRefGeneration"> =
    typeof SettingsPatch.Type.parentGeneration,
> = T;

test("a signed Git proposal shares the project plan but only the accepted revision is effective", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const { accepted, retained } = yield* reviewed();
      const patch = yield* proposeSettings(host(state), request(), yaml);
      const wire = Schema.fromJsonString(SettingsPatch);
      expect(
        yield* Schema.decodeEffect(wire)(
          yield* Schema.encodeEffect(wire)(patch),
        ),
      ).toEqual(patch);
      expect(patch).not.toHaveProperty("apply");
      expect(patch.yaml).toBe(yaml);
      const gateway = projectConfig(env.STORE, yield* signed(owner));
      const { apply } = yield* gateway.plan(patch.next);
      expect({ ...patch.next, digest: apply.digest }).toEqual(apply);
      expect(patch.digest).not.toBe(apply.digest);
      expect(
        (yield* Effect.flip(
          gateway.apply({ ...patch.next, digest: patch.digest }),
        )).status,
      ).toBe(409);
      expect(
        (yield* Effect.flip(acceptedSettings(host(state), request()))).phase,
      ).toBe("conflict");
      const reader = request(yield* Effect.promise(() => sign("reader")));
      const current = host({ ...initialized, accepted }, retained);
      const get = acceptedSettings(current, reader);
      const result = yield* get;
      const codec = Schema.fromJsonString(GitSettings);
      expect(
        yield* Schema.decodeEffect(codec)(
          yield* Schema.encodeEffect(codec)(result),
        ),
      ).toEqual(result);
      expect(yield* get).toEqual(result);
      expect(result.owner).toBe("git");
      expect(String(result.head)).toBe(head);
      expect(result.effective.canEdit).toBe(false);
      expect(yield* exportPreferences(result.effective)).toBe(
        yaml.replace("expected: 0", "expected: 1"),
      );
      expect(
        (yield* Effect.flip(proposeSettings(current, request(), yaml))).phase,
      ).toBe("conflict");
      const restore = yield* proposeSettings(
        current,
        request(),
        yaml
          .replace("expected: 0", "expected: 1")
          .replace("Check navigation.", "")
          .replace("warningHours: 4", "warningHours: 2"),
      );
      expect(restore.base).toBe(result.head);
      expect(restore.next.expected).toBe(result.effective.revision);
      expect(yield* get).toEqual(result);
      const review = request(yield* Effect.promise(() => sign("reviewer")));
      expect(yield* reviewSettingsPatch(current, review, restore)).toEqual(
        restore,
      );
      expect(
        (yield* Effect.flip(reviewSettingsPatch(current, request(), restore)))
          .phase,
      ).toBe("access");
      expect(
        (yield* Effect.flip(
          reviewSettingsPatch(current, review, {
            ...restore,
            digest: "c".repeat(64),
          }),
        )).phase,
      ).toBe("conflict");
      expect(values.size).toBe(0);
    }),
  ));

test("a file cannot supply authority, bypass locks or target another revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const input of [
        yaml + '\napprovedBy: "user:reviewer"',
        yaml + "\nlocked: 0",
        yaml + "\nwarningHours: 0",
        yaml + "\n".repeat(65536),
        { yaml, accepted: yield* reviewed() },
      ])
        expect(
          (yield* Effect.flip(proposeSettings(host(state), request(), input)))
            .phase,
        ).toBe("arguments");
      for (const input of [
        yaml.replace("shop", "other"),
        yaml.replace("expected: 0", "expected: 1"),
      ])
        expect(
          (yield* Effect.flip(proposeSettings(host(state), request(), input)))
            .phase,
        ).toBe("conflict");
      for (const locked of [
        { guidance: true, warningHours: false },
        { guidance: false, warningHours: true },
      ])
        expect(
          (yield* Effect.flip(
            proposeSettings(host({ ...state, locked }), request(), yaml),
          )).phase,
        ).toBe("access");
      const unchanged = yaml.replace("warningHours: 4", "warningHours: 2");
      const locked = { guidance: false, warningHours: true };
      expect(
        (yield* proposeSettings(
          host({ ...state, locked }),
          request(),
          unchanged,
        )).yaml,
      ).toBe(unchanged);
      for (const jwt of [
        "invalid",
        yield* Effect.promise(() => sign("reader")),
      ])
        expect(
          (yield* Effect.flip(proposeSettings(host(state), request(jwt), yaml)))
            .phase,
        ).toBe("access");
      expect(
        (yield* Effect.flip(
          proposeSettings(
            host({ ...state, owner: "gateway" }),
            request(),
            yaml,
          ),
        )).phase,
      ).toBe("store");
    }),
  ));

test("reject a moved ref, changed file, altered plan or inconsistent protected-source evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const { review } = accepted;
      const changed = "c".repeat(40);
      for (const patch of [
        { head: changed },
        { base: changed },
        { source: { ...source, repositoryId: "other" } },
        { source: { ...source, ref: "refs/heads/other" } },
        { yaml: yaml + "\n" },
        { yaml: yaml.replace("Check", "Test") },
        { streamId: "e".repeat(64) },
        { review: { ...review, streamId: "f".repeat(64) } },
        {
          review: {
            ...review,
            proposal: { ...review.proposal, changeId: "other" },
          },
        },
        { review: { ...review, proposalDigest: "a".repeat(64) } },
      ]) {
        const altered = { ...accepted, ...patch };
        const setup = { ...initialized, accepted: altered };
        const current = host(setup, retained);
        expect(
          (yield* Effect.flip(acceptedSettings(current, request()))).phase,
        ).toBe("store");
        const matching = host(setup, retain(setup));
        expect(
          (yield* Effect.flip(acceptedSettings(matching, request()))).phase,
        ).toBe("conflict");
      }
      for (const change of [
        { prior: { ...prior, revision: 1 } },
        { prior: { ...prior, guidance: "Another plan" } },
        { source: { ...source, connectionId: "f".repeat(64) } },
        { base: changed },
      ]) {
        const setup = { ...initialized, accepted, ...change };
        const matching = host(setup, retain(setup));
        expect(
          (yield* Effect.flip(acceptedSettings(matching, request()))).phase,
        ).toBe("conflict");
      }
    }),
  ));

test("the approval event must match the exact Change stream and candidate even for a shared commit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const { review, pin } = accepted;
      const [row, sibling] = review.candidates;
      const event = review.history?.[0];
      if (!event || !sibling)
        return yield* Effect.die("Missing comparison history");
      expect(sibling.pin.revision).toBe(pin.revision);
      expect(sibling.pin.generation).toBe(pin.generation);
      const swapped = {
        ...sibling,
        approval: row.approval,
        approvalStatus: row.approvalStatus,
      };
      for (const patch of [
        { pin: sibling.pin, review: { ...review, candidates: [row, swapped] } },
        { pin: { ...pin, specification: sibling.pin.specification } },
        { approvalSequence: accepted.approvalSequence + 1 },
        { sequenceAtMove: accepted.approvalSequence - 1 },
        { sequenceAtMove: review.sequence + 1 },
        { review: { ...review, history: [] } },
        { review: { ...review, candidates: [row, row] } },
        ...[
          { action: "select" },
          { candidateId: sibling.pin.candidateId },
          { generation: event.generation + 1 },
          { by: accepted.proposal.author },
        ].map((change) => ({
          review: { ...review, history: [{ ...event, ...change }] },
        })),
        ...[
          { approval: null },
          { approvalStatus: "stale" },
          { available: false },
          { pin: { ...pin, root: "other" } },
        ].map((change) => ({
          review: { ...review, candidates: [{ ...row, ...change }] },
        })),
      ]) {
        const altered = { ...accepted, ...patch };
        const setup = { ...initialized, accepted: altered };
        const current = host(setup, retained);
        expect(
          (yield* Effect.flip(acceptedSettings(current, request()))).phase,
        ).toBe("store");
        const matching = host(setup, retain(setup));
        expect(
          (yield* Effect.flip(acceptedSettings(matching, request()))).phase,
        ).toBe("evidence");
      }
    }),
  ));

test("require live grants and a distinct canonical candidate at acceptance", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer } = yield* submitted();
      const { review, proposal, pin } = incoming;
      const { author } = proposal;
      expect(review.reportedBy).not.toBe(author);
      const by = review.candidates[0].approval?.by;
      if (!by || !pin.source)
        return yield* Effect.die("Missing reviewer or source");
      const current = { ...firstMove, incoming };
      expect(
        (yield* Effect.flip(
          verifySettingsAcceptance(
            writer(current),
            request(yield* Effect.promise(() => sign("reader"))),
          ),
        )).phase,
      ).toBe("access");
      const reviewer = yield* Effect.promise(() => sign("reviewer"));
      for (const [policy, jwt] of [
        [{ ...access, runner: by }, owner],
        [
          {
            ...access,
            members: access.members.filter((m) => m.principal !== by),
          },
          owner,
        ],
        [{ ...access, verifiers: [author] }, reviewer],
      ] as const) {
        const trial = yield* submitted();
        yield* trial.setPolicy(policy);
        const fresh = yield* trial.refresh(policy, jwt);
        const pending = fresh.writer({
          ...firstMove,
          incoming: fresh.incoming,
          policy,
        });
        const stale = trial.writer();
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(stale, request(jwt))))
            .phase,
        ).toBe("conflict");
        expect((yield* localSnapshot(stale)).rejected).toEqual([]);
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(pending, request(jwt))))
            .phase,
        ).toBe("evidence");
      }
      for (const ref of [
        "HEAD",
        "main",
        "refs/tags/main",
        "refs/heads/../main",
        "refs/heads/settings.lock",
        "refs/heads/x//y",
        source.ref,
      ]) {
        const updated = { ...pin, source: { ...pin.source, ref } };
        const trial = yield* submitted();
        const setup = {
          ...firstMove,
          incoming: { ...trial.incoming, pin: updated },
        };
        const pending = { ...trial.writer(setup), retained: retain(setup) };
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
            .phase,
        ).toBe("conflict");
        expect((yield* localSnapshot(pending)).rejected).toEqual([]);
      }
      for (const alias of [
        { ref: "HEAD" },
        { ref: "refs/tags/main" },
        { ref: "refs/heads/x..y" },
        { provider: "artifacts" },
        { provider: "local-git" },
        { connectionId: "not-an-installation" },
        { repositoryId: "01234" },
      ]) {
        const setup = { ...state, source: { ...source, ...alias } };
        const invalid = host(setup, retain(setup));
        expect(
          (yield* Effect.flip(proposeSettings(invalid, request(), yaml))).phase,
        ).toBe("conflict");
      }
      for (const change of [
        { mode: "120000" },
        { path: "settings/laranja.yaml" },
        { unexpected: true },
        { review: null },
      ]) {
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance(
              {
                ...writer(),
                current: () => ({
                  ...current,
                  incoming: { ...incoming, ...change },
                }),
              },
              request(),
            ),
          )).phase,
        ).toBe("store");
      }
    }),
  ));

test("retain a verified decision after cleanup and let new Admins restore only unlocked values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const policy = {
        ...access,
        members: [
          ...access.members.filter((m) => m.team !== "ops"),
          { principal: "user:new-owner", team: "ops" },
          { principal: "user:new-reviewer", team: "ops" },
        ],
      };
      const current = {
        ...initialized,
        accepted,
        policy,
        locked: { ...state.locked, warningHours: true },
      };
      const reader = request(yield* Effect.promise(() => sign("reader")));
      const get = acceptedSettings(host(current, retained), reader);
      const previous = yield* get;
      const restore = yaml
        .replace("expected: 0", "expected: 1")
        .replace("Check navigation.", "");
      expect(
        (yield* Effect.flip(
          proposeSettings(host(current, retained), request(), restore),
        )).phase,
      ).toBe("access");
      const next = request(yield* Effect.promise(() => sign("new-owner")));
      expect(
        (yield* Effect.flip(
          proposeSettings(
            host(current, retained),
            next,
            restore.replace("warningHours: 4", "warningHours: 2"),
          ),
        )).phase,
      ).toBe("access");
      const { accepted: second, retained: nextArchive } = yield* reviewed(
        restore,
        current,
        retained,
      );
      expect(yield* get).toEqual(previous);
      expect(second.base).toBe(previous.head);
      expect(second.streamId).not.toBe(accepted.streamId);
      const { canEdit: _, ...prior } = previous.effective;
      const restored = host(
        {
          ...current,
          prior,
          ...advance(current, second.head),
          acceptedHead: second.head,
          settled: [...current.settled, second.head],
          base: second.base,
          accepted: second,
        },
        nextArchive,
      );
      const result = yield* acceptedSettings(restored, reader);
      expect(yield* exportPreferences(result.effective)).toBe(
        restore.replace("expected: 1", "expected: 2"),
      );
      const moved = { ...current, ...advance(current, second.head) };
      const stale = host(moved, retain(moved));
      expect((yield* Effect.flip(acceptedSettings(stale, reader))).phase).toBe(
        "conflict",
      );
    }),
  ));

test("recover forward from an unaccepted protected commit using only the last accepted values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const current = { ...initialized, accepted, policy: recoveryPolicy };
      const proposed = yaml.replace("expected: 0", "expected: 1");
      const { incoming, authorToken, writer, locks, tree } = yield* submitted(
        proposed.replace("warningHours: 4", "warningHours: 0"),
        current,
        "normal",
        undefined,
        { retained },
      );
      const pending = {
        ...current,
        ...advance(current, incoming.head),
        incoming,
        locked: { ...state.locked, warningHours: true },
      };
      const actor = request(authorToken);
      yield* locks(pending.locked);
      const durable = writer(pending);
      const text = proposed.replace("Check navigation.", "Review on mobile.");
      const early = yield* proposeSettings(durable, actor, text);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(durable, actor))).phase,
      ).toBe("evidence");
      const saved = yield* localSnapshot(durable);
      expect(saved.accepted).toEqual(accepted);
      expect(saved.rejected.map(String)).toEqual([incoming.head]);
      expect(saved.incoming).toBeUndefined();
      const retry = {
        ...writer(),
        current: () => ({ ...saved, incoming, locked: state.locked }),
      };
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(retry, actor))).phase,
      ).toBe("store");
      expect((yield* localSnapshot(retry)).accepted).toEqual(accepted);
      const closed = host(saved, durable.retained);
      expect((yield* Effect.flip(acceptedSettings(closed, actor))).phase).toBe(
        "conflict",
      );
      const patch = yield* proposeSettings(closed, actor, text);
      expect(patch.digest).not.toBe(early.digest);
      expect(String(patch.afterRejection)).toBe(incoming.head);
      expect(String(patch.base)).toBe(incoming.head);
      expect(patch.acceptedHead).toBe(accepted.head);
      expect(patch.current.warningHours).toBe(
        accepted.proposal.next.warningHours,
      );
      const reviewer = request(
        yield* Effect.promise(() => sign("new-reviewer")),
      );
      expect(yield* reviewSettingsPatch(closed, reviewer, patch)).toEqual(
        patch,
      );
      expect(
        (yield* Effect.flip(
          reviewSettingsPatch(host(current, retained), reviewer, patch),
        )).phase,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(reviewSettingsPatch(closed, reviewer, early)))
          .phase,
      ).toBe("conflict");
      const child = yield* submitted(
        text,
        {
          ...current,
          ...advance(current, incoming.head),
          locked: saved.locked,
          settled: saved.settled,
          rejected: saved.rejected,
        },
        "normal",
        tree,
        { retained: durable.retained },
      );
      const recovery = child.writer({
        ...saved,
        ...advance(saved, child.incoming.head),
        incoming: child.incoming,
      });
      const repaired = yield* verifySettingsAcceptance(recovery, actor);
      expect(repaired.base).toBe(patch.base);
      expect(repaired.proposal).toEqual(patch);
      yield* child.cleanup;
      const restored = yield* localSnapshot(recovery);
      expect(restored.rejected).toEqual(saved.rejected);
      const replay = {
        ...child.writer(),
        current: () => ({
          ...restored,
          ...advance(restored, incoming.head),
          incoming,
          locked: state.locked,
        }),
      };
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(replay, actor))).phase,
      ).toBe("store");
      expect((yield* localSnapshot(replay)).accepted).toEqual(repaired);
      const result = yield* acceptedSettings(
        host(restored, recovery.retained),
        actor,
      );
      expect(yield* exportPreferences(result.effective)).toBe(
        text.replace("expected: 1", "expected: 2"),
      );
    }),
  ));

test("reject reused decisions, changed locks and a moving acceptance snapshot", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const current = {
        ...initialized,
        accepted,
        locked: { guidance: false, warningHours: true },
        policy: recoveryPolicy,
      };
      const { incoming, authorToken, writer, locks } = yield* submitted(
        yaml.replace("expected: 0", "expected: 1"),
        current,
        "normal",
        undefined,
        { retained },
      );
      const first = {
        ...current,
        ...advance(current, incoming.head),
        incoming,
      };
      const actor = request(authorToken);
      const swapped = {
        ...first,
        incoming: {
          ...incoming,
          pin: { ...incoming.pin, source: accepted.pin.source },
        },
      };
      const wrongRef = (yield* submitted(
        yaml.replace("expected: 0", "expected: 1"),
        current,
        "normal",
        undefined,
        { retained },
      )).writer(swapped);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(wrongRef, actor))).phase,
      ).toBe("store");
      expect(wrongRef.current()).toEqual(swapped);
      yield* locks(state.locked);
      const pending = writer({ ...first, locked: state.locked });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, actor))).phase,
      ).toBe("conflict");
      const saved = yield* localSnapshot(pending);
      expect(saved.rejected.map(String)).toEqual([incoming.head]);
      const retry = {
        ...writer(),
        current: () => ({ ...saved, incoming, locked: current.locked }),
      };
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(retry, actor))).phase,
      ).toBe("store");
      for (const locked of [current.locked, state.locked]) {
        const changed = writer();
        const race = { ...changed, current: () => ({ ...first, locked }) };
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(race, actor))).phase,
        ).toBe("store");
        expect(changed.current()).toEqual(saved);
      }
    }),
  ));

test("a session or snapshot can expire during read, review or proposal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const reviewer = request(yield* Effect.promise(() => sign("reviewer")));
      const patch = yield* proposeSettings(
        host({ ...initialized, accepted }, retained),
        request(),
        yaml.replace("expected: 0", "expected: 1"),
      );
      type Reader = Parameters<typeof proposeSettings>[0];
      for (const run of [
        (h: Reader) => acceptedSettings(h, request()).pipe(Effect.asVoid),
        (h: Reader) =>
          reviewSettingsPatch(h, reviewer, patch).pipe(Effect.asVoid),
        (h: Reader) =>
          proposeSettings(h, request(), patch.yaml).pipe(Effect.asVoid),
      ]) {
        let reads = 0;
        const race = {
          retained: () => (reads === 1 ? retained() : retain(state)()),
          current: () => (++reads === 1 ? { ...initialized, accepted } : state),
          verify: authorize,
        };
        expect((yield* Effect.flip(run(race))).phase).toBe("conflict");
        expect(reads).toBe(2);
        const now = yield* Clock.currentTimeMillis;
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(
            Effect.tap(() => TestClock.adjust("2 hours")),
          );
        const expired = yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          return yield* Effect.flip(
            run({ ...host({ ...initialized, accepted }, retained), verify }),
          );
        }).pipe(Effect.provide(TestClock.layer()));
        expect(expired.phase).toBe("access");
      }
    }),
  ));

test("reject a first tip once, even after grant restoration or lost acknowledgement", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer, refresh, tree, setPolicy } = yield* submitted();
      const policy = {
        ...access,
        members: access.members.filter((m) => m.principal !== "user:reviewer"),
      };
      yield* setPolicy(policy);
      const fresh = yield* refresh(policy);
      const durable = fresh.writer({
        ...firstMove,
        incoming: fresh.incoming,
        policy,
      });
      const lost = loseReply(durable);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(lost, request()))).phase,
      ).toBe("store");
      const saved = yield* localSnapshot(durable);
      expect(saved.rejected.map(String)).toEqual([head]);
      const current = host({ ...saved, policy: access }, durable.retained);
      const recovery = yield* proposeSettings(current, request(), yaml);
      expect(String(recovery.base)).toBe(head);
      expect(recovery.acceptedHead).toBeNull();
      expect(recovery.current).toEqual(saved.prior);
      const retry = {
        ...writer(),
        current: () => ({ ...saved, policy: access, incoming }),
      };
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(retry, request()))).phase,
      ).toBe("store");
      expect((yield* localSnapshot(retry)).accepted).toBeNull();
      const identical = yield* Effect.flip(
        submitted(
          yaml,
          {
            ...firstMove,
            settled: saved.settled,
            rejected: saved.rejected,
          },
          "normal",
          tree,
          { retained: durable.retained },
        ),
      );
      if (!("phase" in identical))
        return yield* Effect.die("Expected a tree refusal");
      expect(identical.phase).toBe("tree");
      const replacement = yaml + "\n";
      for (const rejected of [saved.rejected, []]) {
        const previous = {
          ...firstMove,
          settled: [firstMove.head],
          rejected,
        };
        const archive = { retained: retain(previous) };
        const submit = () =>
          submitted(replacement, previous, "normal", tree, archive);
        const child = yield* submit();
        const tip = {
          ...previous,
          ...advance(previous, child.incoming.head),
          incoming: child.incoming,
        };
        // Independent hosts exercise the two outcomes from this same starting state.
        yield* child.locks({ ...state.locked, warningHours: true });
        const blocked = child.writer({
          ...tip,
          locked: { ...state.locked, warningHours: true },
        });
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(blocked, request())))
            .phase,
        ).toBe("evidence");
        expect((yield* localSnapshot(blocked)).rejected).toEqual([
          ...rejected,
          child.incoming.head,
        ]);
        const other = yield* submit();
        const pending = other.writer({ ...tip, incoming: other.incoming });
        const receipt = yield* verifySettingsAcceptance(pending, request());
        expect(receipt.base).toBe(incoming.head);
        expect((yield* acceptedSettings(pending, request())).head).toBe(
          receipt.head,
        );
      }
      expect(
        (yield* Effect.flip(
          proposeSettings(
            host(initialized, retain(initialized)),
            request(),
            yaml,
          ),
        )).phase,
      ).toBe("store");
    }),
  ));

test("an expired caller cannot publish either acceptance or rejection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const verify: typeof authorize = (raw, req) =>
        authorize(raw, req).pipe(Effect.tap(() => TestClock.adjust("2 hours")));
      for (const warningHours of [true, false]) {
        const { incoming, writer, locks } = yield* submitted();
        const initial = {
          ...firstMove,
          incoming,
          locked: { ...state.locked, warningHours },
        };
        yield* locks(initial.locked);
        const pending = { ...writer(initial), verify };
        const failure = yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          return yield* Effect.flip(
            verifySettingsAcceptance(pending, request()),
          );
        }).pipe(Effect.provide(TestClock.layer()));
        expect(failure.phase).toBe("access");
        expect(pending.current()).toEqual(initial);
      }
    }),
  ));

test("a journal write between approval and binding cannot authorise acceptance or rejection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const warningHours of [true, false]) {
        const { incoming, cleanup, writer, locks } = yield* submitted();
        const latest = yield* cleanup;
        expect(latest.review.review).not.toBe(incoming.review.review);
        const initial = {
          ...firstMove,
          incoming,
          locked: { ...state.locked, warningHours },
        };
        yield* locks(initial.locked);
        const pending = writer(initial);
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
            .phase,
        ).toBe("conflict");
        expect(pending.current()).toEqual(initial);
      }
      const trial = yield* submitted();
      trial.writer({ ...firstMove, incoming: trial.incoming });
      const latest = yield* trial.cleanup;
      const updated = yield* trial.refresh(access);
      expect(updated.incoming.review).toEqual(latest.review);
      const refreshed = updated.writer();
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(refreshed, request())))
          .phase,
      ).toBe("conflict");
      expect((yield* localSnapshot(refreshed)).rejected).toEqual([]);
    }),
  ));

test("cleanup during verification invalidates a retained approval", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, cleanup, writer } = yield* submitted();
      const initial = { ...firstMove, incoming };
      const pending = writer(initial);
      const verify: typeof authorize = (raw, req) =>
        authorize(raw, req).pipe(Effect.tap(() => cleanup.pipe(Effect.orDie)));
      expect(
        (yield* Effect.flip(
          verifySettingsAcceptance({ ...pending, verify }, request()),
        )).phase,
      ).toBe("conflict");
      expect(pending.current()).toEqual(initial);
    }),
  ));

test("the observed Git parent and file must match, with approval already recorded when the ref moves", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const scenario of [
        "late-approval",
        "wrong-parent",
        "wrong-file",
      ] as const) {
        const { incoming, writer } = yield* submitted(yaml, state, scenario);
        const initial = { ...firstMove, incoming };
        const pending = { ...writer(initial), retained: retain(initial) };
        const failure = yield* Effect.flip(
          verifySettingsAcceptance(pending, request()),
        );
        if (scenario === "late-approval") {
          expect(incoming.sequenceAtMove).toBeLessThan(
            incoming.approvalSequence,
          );
        }
        expect(failure.phase).toBe("conflict");
        const saved = yield* localSnapshot(pending);
        expect(saved.rejected.map(String)).toEqual(
          scenario === "wrong-file" ? [head] : [],
        );
        expect(saved.accepted).toBeNull();
        const forged = {
          ...firstMove,
          incoming: {
            ...incoming,
            sequenceAtMove: incoming.approvalSequence,
            base: incoming.proposal.base,
            yaml: incoming.proposal.yaml,
          },
        };
        const retry = (yield* submitted(yaml, state, scenario)).writer(forged);
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(retry, request())))
            .phase,
        ).toBe("store");
        expect(retry.current()).toEqual(forged);
      }
    }),
  ));

test("a lost acceptance acknowledgement leaves one readable receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer, cleanup } = yield* submitted();
      const durable = writer({ ...firstMove, incoming });
      const lost = loseReply(durable);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(lost, request()))).phase,
      ).toBe("store");
      const saved = yield* localSnapshot(durable);
      expect(saved.acceptedHead).toBe(incoming.head);
      const pending = { ...writer(), current: () => ({ ...saved, incoming }) };
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
          .phase,
      ).toBe("store");
      expect((yield* localSnapshot(pending)).accepted).toEqual(saved.accepted);
      yield* cleanup;
      const result = yield* acceptedSettings(
        host(saved, durable.retained),
        request(),
      );
      expect(Number(result.effective.revision)).toBe(1);
    }),
  ));

test("the protected move requires the actual previous tip, one parent and a single settings diff", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const scenario of [
        "rewind",
        "merge",
        "orphan",
        "addition",
        "deletion",
        "mode",
        "empty-add",
        "empty-remove",
        "unchanged",
      ] as const) {
        const failure = yield* Effect.flip(submitted(yaml, state, scenario));
        if (!("phase" in failure))
          return yield* Effect.die("Expected a tree refusal");
        expect(failure.phase).toBe("tree");
      }
    }),
  ));

test("even a genuine approval cannot substitute a different Admin's intake", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer } = yield* submitted(
        yaml,
        state,
        "other-intake",
      );
      expect(incoming.review.candidates[0].approvalStatus).toBe("current");
      expect(incoming.proposal.author).toBe(incoming.review.reportedBy);
      const initial = { ...firstMove, incoming };
      const pending = { ...writer(initial), retained: retain(initial) };
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
          .phase,
      ).toBe("conflict");
      expect(pending.current()).toEqual(initial);
    }),
  ));

test("an unrelated candidate removal preserves the original pre-move approval on refresh", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, retireOther, writer, refresh } = yield* submitted();
      const pending = writer({ ...firstMove, incoming });
      const { review } = yield* retireOther;
      expect(review.sequence).toBeGreaterThan(incoming.sequenceAtMove);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(pending, request())))
          .phase,
      ).toBe("conflict");
      const fresh = yield* refresh(access);
      expect((yield* localSnapshot(pending)).incoming?.review).toEqual(
        fresh.incoming.review,
      );
      const receipt = yield* verifySettingsAcceptance(
        fresh.writer(),
        request(),
      );
      expect(receipt.approvalSequence).toBe(incoming.approvalSequence);
      expect(receipt.review.review).toBe(review.review);
      expect((yield* localSnapshot(pending)).accepted).toEqual(receipt);
    }),
  ));
