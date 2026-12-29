import { expect, test } from "bun:test";

import { Effect, Schema, Struct } from "effect";

import { Policy } from "../src/hosts/access.ts";
import { coordinateSettingsChange } from "../src/hosts/change-coordinator.ts";
import {
  type GitSettingsArchive,
  proposeSettings,
  settingsArchive,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { SyncChange } from "../src/hosts/hosted-change.ts";
import {
  access,
  continuesReview,
  firstMove,
  gitMove,
  openProject,
  request,
  restart,
  signed,
  state,
  submitted,
  yaml,
} from "./git-settings-fixture.ts";
import { fixture, owner, sign } from "./site-fixture.ts";

const revoked = {
  ...access,
  members: access.members.filter(
    (member) => member.principal !== "user:reviewer",
  ),
};

test("a standalone refresh cannot install a policy or restore a revoked reviewer", () =>
  Effect.gen(function* () {
    const trial = yield* submitted();
    expect((yield* Effect.result(trial.refresh(revoked)))._tag).toBe("Failure");
    yield* trial.setPolicy(revoked);
    const fresh = yield* trial.refresh(revoked);
    expect(fresh.incoming.review.candidates[0].approvalStatus).toBe("revoked");
    const before = trial.history();
    expect(before[1]?.policy).toEqual(
      yield* Schema.decodeEffect(Policy)(access),
    );
    expect(before.at(-1)?.policy).toEqual(
      yield* Schema.decodeEffect(Policy)(revoked),
    );
    expect((yield* Effect.result(trial.refresh(access)))._tag).toBe("Failure");
    expect(trial.history()).toEqual(before);
    const writer = fresh.writer({
      ...firstMove,
      policy: revoked,
      incoming: fresh.incoming,
    });
    expect(
      (yield* Effect.flip(verifySettingsAcceptance(writer, request()))).phase,
    ).toBe("evidence");
    expect((yield* restart(writer)).rejected).toEqual([trial.incoming.head]);
  }).pipe(Effect.runPromise));

test("the protected move retains the original controls and comparison before standalone writer setup", () =>
  Effect.gen(function* () {
    const trial = yield* submitted();
    const original = structuredClone(trial.incoming.review);
    const locked = { ...state.locked, warningHours: true };
    yield* trial.locks(locked);
    Object.assign(trial.incoming.review, { reportedBy: "user:other" });
    trial.writer({ ...firstMove, incoming: trial.incoming, locked });
    const move = trial.history()[1];
    expect(move?.locked).toEqual(state.locked);
    expect(move?.policy).toEqual(yield* Schema.decodeEffect(Policy)(access));
    expect(move?.comparison).toEqual(original);
    expect(move?.archive.incoming?.review).toEqual(original);
  }).pipe(Effect.runPromise));

test.each(["failed write", "lost reply"])(
  "the shared protected move precedes a later approval (%s)",
  (fault) =>
    Effect.gen(function* () {
      const storage = fixture();
      const store = storage.env.STORE;
      const tree = gitMove(state, firstMove.head, yaml, "normal").next;
      let atWrite: typeof GitSettingsArchive.Type | undefined;
      let failed = false;
      let persisted = false;
      const project = yield* openProject({
        ...storage,
        env: {
          ...storage.env,
          STORE: {
            ...store,
            put(...args) {
              if (failed || !("etagMatches" in args[2].onlyIf))
                return store.put(...args);
              failed = true;
              atWrite = project.history().at(-1)?.archive;
              if (fault === "failed write") return Promise.resolve(null);
              return store.put(...args).then((written) => {
                persisted = written !== null;
                throw new Error("Lost approval reply");
              });
            },
          },
        },
      });
      const result = yield* Effect.result(project.next(yaml, "late-approval"));
      expect(result._tag).toBe("Failure");
      expect(failed).toBe(true);
      expect(persisted).toBe(fault === "lost reply");
      const original = project.history().at(-1);
      expect(atWrite).toMatchObject({
        head: tree.revision,
        settled: [tree.revision],
      });
      expect(original?.archive).toEqual(atWrite);
      expect(original?.tree).toEqual(tree);
      expect(original?.observed?.approvalSequence).toBeNull();
      expect(original?.comparison?.sequence).toBe(
        original?.observed?.sequenceAtMove,
      );
      expect(original?.comparison?.candidates[0].approval).toBeNull();
      if (!original?.observed)
        return yield* Effect.die("Missing protected observation");
      const comparison = yield* coordinateSettingsChange(
        store,
        yield* signed(owner),
        {
          changeId: original.observed.pin.changeId,
        },
      );
      expect(comparison.candidates[0].approval !== null).toBe(persisted);
      const saved = yield* restart(project);
      expect(saved.incoming).toBeUndefined();
      expect(saved.head).toBe(tree.revision);
      const child = yield* project.next(yaml + "\n");
      const receipt = yield* verifySettingsAcceptance(
        child.writer(),
        request(),
      );
      expect(receipt.base).toBe(tree.revision);
    }).pipe(Effect.runPromise),
);

test("a rolled-back journal cannot replace the last authenticated comparison", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { values } = project.storage;
    const entry = [...values].find(([name]) =>
      name.startsWith("settings-changes/"),
    );
    if (!entry) return yield* Effect.die("Missing settings journal");
    const original = project.history();
    values.set(entry[0], entry[1] + "\n");
    expect((yield* Effect.result(first.refresh(access)))._tag).toBe("Failure");
    expect(project.history()).toEqual(original);
    values.set(...entry);
    yield* first.retireOther;
    const current = yield* first.refresh(access);
    expect(current.incoming.review.sequence).toBeGreaterThan(
      first.incoming.review.sequence,
    );
    const before = project.history();
    expect(continuesReview(first.incoming, current.incoming.review)).toBe(true);
    expect(continuesReview(current.incoming, first.incoming.review)).toBe(
      false,
    );
    expect(
      continuesReview(current.incoming, {
        ...current.incoming.review,
        review: first.incoming.review.review,
      }),
    ).toBe(false);
    values.set(...entry);
    expect((yield* Effect.result(first.refresh(access)))._tag).toBe("Failure");
    expect(project.history()).toEqual(before);
    expect(
      (yield* Effect.flip(verifySettingsAcceptance(first.writer(), request())))
        .phase,
    ).toBe("conflict");
  }).pipe(Effect.runPromise));

test("a consistent local pair ahead of operator history stops planning", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const before = project.history();
    const snapshot = yield* restart(project);
    const ahead = {
      ...Struct.omit(snapshot, ["incoming"]),
      settled: [snapshot.head],
      rejected: [snapshot.head],
    };
    project.restoreSnapshot(ahead, settingsArchive(ahead), first.tree);
    expect(project.current()).toEqual(ahead);
    expect(project.retained()).toBeNull();
    expect(
      (yield* Effect.flip(proposeSettings(project, request(), yaml))).phase,
    ).toBe("store");
    expect(project.history()).toEqual(before);
  }).pipe(Effect.runPromise));

// A restored coordinator can keep accepting reports on its own branch.
// Exercise its writes directly, without trusted operator cleanup.
const report = Effect.fnUntraced(function* (
  store: ReturnType<typeof fixture>["env"]["STORE"],
  sync: typeof SyncChange.Type,
  expected: typeof SyncChange.Type.expected,
  generation: number,
  available: boolean = true,
) {
  const reporter = yield* signed(yield* Effect.promise(() => sign("reporter")));
  return yield* coordinateSettingsChange(
    store,
    reporter,
    yield* Schema.decodeEffect(SyncChange)({
      ...sync,
      expected,
      change: {
        ...sync.change,
        candidates: sync.change.candidates.map((row, i) =>
          i === 1 ? { ...row, generation, available } : row,
        ),
      },
    }),
  );
});

test("converging source reports cannot restore custody or advance it through later writes", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { env, values } = project.storage;
    const entry = [...values].find(([name]) =>
      name.startsWith("settings-changes/"),
    );
    if (!entry) return yield* Effect.die("Missing settings journal");
    const [key, approved] = entry;
    const sequence = first.incoming.review.sequence;
    const trusted = yield* report(env.STORE, first.sync, sequence, 2, false);
    const latest = yield* report(env.STORE, first.sync, trusted.sequence, 3);
    const bytes = values.get(key);
    if (!bytes) return yield* Effect.die("Missing retained report");
    const saved = yield* first.refresh(access);
    const before = project.history();
    values.set(key, approved);
    const fork = yield* report(env.STORE, first.sync, sequence, 2);
    expect(fork.review).not.toBe(trusted.review);
    const copy = yield* report(env.STORE, first.sync, fork.sequence, 3);
    expect(copy).toEqual(latest);
    expect(values.get(key)).toBe(bytes);
    expect(yield* Effect.flip(first.refresh(access))).toMatchObject({
      phase: "conflict",
    });
    expect(yield* Effect.flip(first.cleanup)).toMatchObject({
      phase: "conflict",
    });
    expect(
      (yield* Effect.flip(verifySettingsAcceptance(saved.writer(), request())))
        .phase,
    ).toBe("conflict");
    yield* report(env.STORE, first.sync, copy.sequence, 4);
    expect(yield* Effect.flip(first.refresh(access))).toMatchObject({
      phase: "conflict",
    });
    expect(project.history()).toEqual(before);
    expect(project.storage.reconcileJournal(key)).toBe(false);
    values.set(key, bytes);
    expect(project.storage.reconcileJournal(key)).toBe(true);
    const next = yield* report(env.STORE, first.sync, latest.sequence, 4);
    const restored = yield* first.refresh(access);
    expect(restored.incoming.review.sequence).toBe(next.sequence);
    const receipt = yield* verifySettingsAcceptance(
      restored.writer(),
      request(),
    );
    expect(receipt.head).toBe(first.incoming.head);
  }).pipe(Effect.runPromise));

test("a journal restore at the final ownership check prevents a protected move", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const before = project.history();
    const { values } = project.storage;
    const read = values.get.bind(values);
    let pending: string | undefined;
    let restored = false;
    values.get = (key) => {
      if (key.startsWith("preview-config/")) {
        const entry = [...values].find(([name]) =>
          name.startsWith("settings-changes/"),
        );
        if (entry && pending && pending !== entry[1]) {
          values.set(entry[0], pending);
          restored = true;
        }
        pending ??= entry?.[1];
      }
      return read(key);
    };
    const result = yield* Effect.result(project.next(yaml));
    expect(restored).toBe(true);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { phase: "conflict" },
    });
    expect(project.history()).toEqual(before);
  }).pipe(Effect.runPromise));

test("cleanup refuses a successful write if custody is lost before its reply", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { env, values } = project.storage;
    const before = project.history();
    const put = env.STORE.put.bind(env.STORE);
    let restored = false;
    env.STORE.put = (...args) => {
      const prior = values.get(args[0]);
      return put(...args).then((written) => {
        if (prior && written) {
          values.set(args[0], prior);
          restored = true;
        }
        return written;
      });
    };
    const result = yield* Effect.result(first.cleanup);
    expect(restored).toBe(true);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { phase: "conflict" },
    });
    expect(project.history()).toEqual(before);
  }).pipe(Effect.runPromise));

test.each(["same generation", "advanced generation", "early decision"])(
  "refuse a fork with the original approval and %s",
  (fault) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { values, env } = project.storage;
      const entry = [...values].find(([name]) =>
        name.startsWith("settings-changes/"),
      );
      const other = first.incoming.review.candidates[1];
      if (!entry || !other) return yield* Effect.die("Missing alternative");
      yield* first.retireOther;
      const saved = yield* first.refresh(access);
      const before = project.history();
      const reporter = yield* signed(
        yield* Effect.promise(() => sign("reporter")),
      );
      values.set(...entry);
      let view = first.incoming.review;
      if (fault === "early decision") {
        view = yield* coordinateSettingsChange(env.STORE, reporter, {
          ...first.decision,
          expected: view.sequence,
          review: view.review,
          candidateId: other.pin.candidateId,
        });
        expect(view.history?.at(-1)?.sequence).toBe(
          saved.incoming.review.sequence,
        );
        view = yield* report(env.STORE, first.sync, view.sequence, 2, false);
      } else {
        view = yield* report(env.STORE, first.sync, view.sequence, 2);
        if (fault === "advanced generation") {
          view = yield* report(env.STORE, first.sync, view.sequence, 3);
        } else {
          const { sync } = first;
          view = yield* coordinateSettingsChange(
            env.STORE,
            reporter,
            yield* Schema.decodeEffect(SyncChange)({
              ...sync,
              expected: view.sequence,
              change: {
                ...sync.change,
                candidates: sync.change.candidates.map((row) => ({
                  ...row,
                  generation: 2,
                })),
              },
            }),
          );
        }
        expect(view.history).toEqual(saved.incoming.review.history);
        expect(view.candidates[1]?.available).toBe(true);
      }
      expect(view.sequence).toBeGreaterThan(saved.incoming.review.sequence);
      expect(view.history?.[0]).toEqual(first.incoming.review.history?.[0]);
      expect(saved.incoming.review.candidates[1]?.available).toBe(false);
      // Exercise event ordering independently of the store's custody check.
      expect(continuesReview(saved.incoming, view)).toBe(
        fault !== "early decision",
      );
      expect((yield* Effect.result(first.refresh(access)))._tag).toBe(
        "Failure",
      );
      expect(project.history()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test("a forked journal cannot backfill a revoked approval after the protected move", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { env, values } = project.storage;
    const entry = [...values].find(([name]) =>
      name.startsWith("settings-changes/"),
    );
    if (!entry) return yield* Effect.die("Missing journal");
    yield* project.setPolicy(revoked);
    const reporter = yield* signed(
      yield* Effect.promise(() => sign("reporter")),
      revoked,
    );
    const before = project.history();
    values.delete(entry[0]);
    const pending = yield* coordinateSettingsChange(
      env.STORE,
      reporter,
      first.sync,
    );
    expect(pending.review).toBe(first.decision.review);
    const replacement = yield* coordinateSettingsChange(
      env.STORE,
      reporter,
      first.decision,
    );
    expect(replacement.sequence).toBe(first.incoming.approvalSequence);
    expect(replacement.candidates[0].approval?.by).toBe(reporter.principal);
    const review = yield* report(
      env.STORE,
      first.sync,
      replacement.sequence,
      2,
      false,
    );
    expect((yield* Effect.result(first.retireOther))._tag).toBe("Failure");
    expect(review.sequence).toBeGreaterThan(first.incoming.sequenceAtMove);
    const refresh = yield* Effect.result(first.refresh(revoked));
    expect(refresh._tag).toBe("Failure");
    expect(project.history()).toEqual(before);
    expect((yield* restart(project)).incoming?.review).toEqual(
      first.incoming.review,
    );
    expect(
      (yield* Effect.flip(verifySettingsAcceptance(first.writer(), request())))
        .phase,
    ).toBe("conflict");
    // Restoring bytes alone cannot clear a fork. The operator must reconcile.
    expect(project.storage.reconcileJournal(entry[0])).toBe(false);
    values.set(...entry);
    expect(yield* Effect.flip(first.refresh(revoked))).toMatchObject({
      phase: "conflict",
    });
    expect(project.storage.reconcileJournal(entry[0])).toBe(true);
    const restored = yield* first.refresh(revoked);
    expect(
      (yield* Effect.flip(
        verifySettingsAcceptance(restored.writer(), request()),
      )).phase,
    ).toBe("evidence");
    expect((yield* restart(project)).rejected).toEqual([first.incoming.head]);
  }).pipe(Effect.runPromise));

test.each(["replaced", "lost"])(
  "refresh refuses a %s decision for another candidate",
  (damage) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { env, values } = project.storage;
      const entry = [...values].find(([name]) =>
        name.startsWith("settings-changes/"),
      );
      const sibling = first.incoming.review.candidates[1];
      if (!entry || !sibling)
        return yield* Effect.die("Missing journal or alternative");
      const approveAlternative = {
        ...first.decision,
        expected: first.incoming.review.sequence,
        review: first.incoming.review.review,
        candidateId: sibling.pin.candidateId,
      };
      const reviewer = yield* signed(
        yield* Effect.promise(() => sign("reviewer")),
      );
      yield* coordinateSettingsChange(env.STORE, reviewer, approveAlternative);
      const saved = yield* first.refresh(access);
      const before = project.history();
      const approval = saved.incoming.review.history?.[1];
      if (!approval)
        return yield* Effect.die("Missing retained alternative approval");
      const reporter = yield* signed(
        yield* Effect.promise(() => sign("reporter")),
      );
      const retained = structuredClone(saved.incoming);
      Object.assign(approval, { by: reporter.principal });
      expect(project.history()).toEqual(before);
      values.set(...entry);
      const fork = yield* damage === "replaced"
        ? coordinateSettingsChange(env.STORE, reporter, approveAlternative)
        : report(env.STORE, first.sync, first.incoming.review.sequence, 2);
      const review = yield* report(
        env.STORE,
        first.sync,
        fork.sequence,
        3,
        false,
      );
      expect(review.history?.length).toBe(damage === "replaced" ? 2 : 1);
      expect(continuesReview(retained, review)).toBe(false);
      expect(review.sequence).toBeGreaterThan(saved.incoming.review.sequence);
      expect(review.history?.[0]).toEqual(first.incoming.review.history?.[0]);
      expect((yield* Effect.result(first.refresh(access)))._tag).toBe(
        "Failure",
      );
      expect(project.history()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test("an appended approval for the protected candidate cannot supersede the approval at the move", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    yield* project.setPolicy(revoked);
    const reporter = yield* signed(
      yield* Effect.promise(() => sign("reporter")),
      revoked,
    );
    const before = project.history();
    const view = yield* coordinateSettingsChange(
      project.storage.env.STORE,
      reporter,
      {
        ...first.decision,
        expected: first.incoming.review.sequence,
        review: first.incoming.review.review,
      },
    );
    expect(view.history?.[0]).toEqual(first.incoming.review.history?.[0]);
    expect(view.history?.[1]?.by).toBe(reporter.principal);
    expect((yield* Effect.result(first.refresh(revoked)))._tag).toBe("Failure");
    expect(project.history()).toEqual(before);
  }).pipe(Effect.runPromise));
