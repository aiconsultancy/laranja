import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  GitSettingsSnapshot,
  observeSettingsMove,
  proposeSettings,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { Revision, GitRef } from "../src/preview-plan/index.ts";
import {
  access,
  gitMove,
  localSnapshot,
  openProject,
  request,
  retain,
  reviewed,
  state,
  submitted,
  yaml,
} from "./git-settings-fixture.ts";
import { fixture } from "./site-fixture.ts";

const after = yaml.replace("expected: 0", "expected: 1");
const origin = Revision.make("c".repeat(40));
const start = Schema.decodeUnknownSync(GitSettingsSnapshot)({
  ...state,
  head: origin,
  base: origin,
});

test("reopening a decided project needs independent history and current controls", () =>
  Effect.gen(function* () {
    const { project, retained, first } = yield* reviewed();
    const current = yield* localSnapshot(project);
    const storage = fixture();
    expect(
      yield* Effect.flip(openProject(storage, current, retained)),
    ).toMatchObject({ phase: "conflict" });
    const policy = {
      ...access,
      members: access.members.filter((m) => m.principal !== "user:owner"),
    };
    const locked = { ...state.locked, warningHours: true };
    yield* project.setPolicy(policy);
    yield* first.locks(locked);
    const evidence = project.recovery();
    for (const stale of [
      current,
      { ...current, policy },
      { ...current, locked },
    ]) {
      expect(
        yield* Effect.flip(openProject(storage, stale, retained, evidence)),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const live = yield* localSnapshot(project);
    // Post-decision revocation must not erase a valid former approval.
    // The same revocation at the decision itself would have prevented it.
    for (const change of [
      { policy: evidence.live.policy },
      { locked: evidence.live.locked },
    ]) {
      const damaged = project.recovery();
      const decision = damaged.history.at(-1);
      if (!decision) return yield* Effect.die("Missing decision");
      Object.assign(decision, change);
      expect(
        yield* Effect.flip(openProject(storage, live, retained, damaged)),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const restored = yield* openProject(storage, live, retained, evidence);
    expect(restored.current()).toEqual(live);
  }).pipe(Effect.runPromise));

test("an unchanged refresh keeps one record and a failed attempt never reuses a Change after recovery", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    expect(yield* Effect.flip(project.next(yaml, "addition"))).toMatchObject({
      phase: "tree",
    });
    const first = yield* project.next(yaml);
    const fresh = yield* first.refresh(access);
    const before = project.history();
    yield* first.refresh(access);
    expect(project.history()).toEqual(before);
    const receipt = yield* verifySettingsAcceptance(fresh.writer(), request());
    const current = yield* localSnapshot(project);

    const evidence = project.recovery();
    const storage = fixture();
    expect(
      yield* Effect.flip(
        openProject(storage, current, project.retained, {
          ...evidence,
          attempts: 1,
        }),
      ),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    const restored = yield* openProject(
      storage,
      current,
      project.retained,
      evidence,
    );
    const child = yield* restored.next(after);
    expect(child.incoming.streamId).not.toBe(receipt.streamId);
    expect(
      (yield* verifySettingsAcceptance(child.writer(), request())).base,
    ).toBe(receipt.head);
  }).pipe(Effect.runPromise));

test("a superseding receipt cannot legitimise an earlier decision on another intake", () =>
  Effect.gen(function* () {
    const { project } = yield* reviewed();
    const second = yield* project.next(after);
    yield* verifySettingsAcceptance(second.writer(), request());
    const current = yield* localSnapshot(project);
    const other = yield* submitted(yaml, state, "other-intake");
    const move = other.history()[1];
    const pending = move?.archive.incoming;
    const history = project.history();
    const reservation = history[0]?.archive;
    if (!move || !pending || !reservation)
      return yield* Effect.die("Missing evidence");
    history[1] = move;
    const decision = history[2]?.decision;
    if (!decision) return yield* Effect.die("Missing decision");
    Object.assign(decision, {
      bytes: move.journalAtMove,
      candidate: { pin: pending.pin, available: true },
    });
    for (const entry of history.slice(2, 4)) {
      if (!entry.archive.accepted)
        return yield* Effect.die("Missing first decision");
      Object.assign(entry.archive.accepted, pending);
    }
    const storage = fixture();
    const evidence = { ...project.recovery(), history };
    expect(
      yield* Effect.flip(
        openProject(storage, current, project.retained, evidence),
      ),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
  }).pipe(Effect.runPromise));

test("a closed observation needs its original comparison, and a refused late cycle allows recovery", () =>
  Effect.gen(function* () {
    const project = yield* openProject(fixture(), start, retain(start));
    const first = yield* project.next(yaml, "late-approval");
    const current = yield* localSnapshot(project);
    const history = project.history();
    const reservation = history[0]?.archive;
    if (!reservation) return yield* Effect.die("Missing reservation");
    const storage = fixture();
    const original = history[1]?.comparison;
    if (!original) return yield* Effect.die("Missing comparison");
    for (const comparison of [
      undefined,
      first.incoming.review,
      { ...original, reportedBy: first.incoming.proposal.author },
    ]) {
      const broken = structuredClone(history);
      const item = broken[1];
      if (!item) return yield* Effect.die("Missing observation");
      Object.assign(item, { comparison });
      const evidence = { ...project.recovery(), history: broken };
      expect(
        yield* Effect.flip(
          openProject(storage, current, project.retained, evidence),
        ),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const reverse = yield* submitted(
      yaml + "\n",
      current,
      "late-approval",
      first.tree,
      { retained: project.retained },
    );
    const entry = reverse.history().at(-1);
    if (!entry) return yield* Effect.die("Missing return");
    const closed = yield* observeSettingsMove(current, origin, undefined, {
      live: project.recovery().live,
      reservation,
      history,
    });
    const next = Revision.make("d".repeat(40));
    expect(
      (yield* observeSettingsMove(closed, next, undefined, {
        live: project.recovery().live,
        reservation,
        history: [...history, entry],
      })).head,
    ).toBe(next);
  }).pipe(Effect.runPromise));

test.each(["accept", "reject"])(
  "a timely but stale child after %s still proves its Git parent",
  (decision) =>
    Effect.gen(function* () {
      const project = yield* openProject(fixture(), start, retain(start));
      const first = yield* project.next(yaml);
      const fork = yield* openProject(fixture(), start, retain(start));
      yield* fork.next(yaml);
      const child = yield* fork.next(yaml + "\n");
      const move = fork.history().at(-1);
      const reservation = project.history()[0]?.archive;
      if (!move || !reservation)
        return yield* Effect.die("Missing observations");
      if (decision === "accept")
        yield* verifySettingsAcceptance(first.writer(), request());
      else {
        yield* first.locks({ ...state.locked, warningHours: true });
        expect(
          yield* Effect.flip(
            verifySettingsAcceptance(first.writer(), request()),
          ),
        ).toMatchObject({ phase: "evidence" });
        yield* first.locks(state.locked);
      }
      const prior = yield* localSnapshot(project);
      const history = project.history();
      const current = yield* observeSettingsMove(
        prior,
        child.incoming.head,
        child.proof,
        { live: project.recovery().live, reservation, history },
      );
      expect(current).not.toHaveProperty("incoming");
      const text = decision === "accept" ? after : yaml + "\n\n";
      const reverse = yield* submitted(
        text,
        current,
        "repeat-tip",
        child.tree,
        { retained: retain(current) },
      );
      const closed = yield* observeSettingsMove(
        current,
        origin,
        reverse.proof,
        {
          live: project.recovery().live,
          reservation,
          history: [...history, { ...move, archive: retain(current)() }],
        },
      );
      expect(closed).not.toHaveProperty("incoming");
    }).pipe(Effect.runPromise),
);

test("recovery keeps overtaken, rejected and rewound moves in order", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const second = yield* project.next(yaml + "\n");
    yield* second.locks({ ...state.locked, warningHours: true });
    expect(
      yield* Effect.flip(verifySettingsAcceptance(second.writer(), request())),
    ).toMatchObject({ phase: "evidence" });
    yield* second.locks(state.locked);
    yield* second.advanceRef(first.tree);
    const current = yield* localSnapshot(project);
    const storage = fixture();
    const wrong = project.recovery();
    const rejection = wrong.history.find((entry) => entry.decision);
    if (!rejection) return yield* Effect.die("Missing rejection");
    Object.assign(rejection, { locked: wrong.live.locked });
    expect(
      yield* Effect.flip(
        openProject(storage, current, project.retained, wrong),
      ),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    const restored = yield* openProject(
      storage,
      current,
      project.retained,
      project.recovery(),
    );
    expect(restored.history()).toEqual(project.history());
    const child = yield* restored.next(yaml + "\n\n");
    const receipt = yield* verifySettingsAcceptance(child.writer(), request());
    expect(receipt.base).toBe(first.incoming.head);
    expect(receipt.proposal.afterRejection).toBe(second.incoming.head);
  }).pipe(Effect.runPromise));

test("an accepted receipt cannot overwrite a decision absent from its proposal", () =>
  Effect.gen(function* () {
    const { project } = yield* reviewed();
    const fork = yield* openProject();
    yield* fork.next(yaml);
    const child = yield* fork.next(yaml + "\n");
    const pending = yield* localSnapshot(fork);
    const entry = fork.history().at(-1);
    yield* verifySettingsAcceptance(child.writer(), request());
    const current = yield* localSnapshot(fork);
    const last = fork.history().at(-1);
    const prior = yield* localSnapshot(project);
    if (!entry || !last || !pending.incoming)
      return yield* Effect.die("Missing child");
    const claimed = {
      ...prior,
      head: pending.head,
      refGeneration: pending.refGeneration,
      incoming: pending.incoming,
    };
    const recovery = {
      ...fork.recovery(),
      history: [
        ...project.history(),
        { ...entry, archive: retain(claimed)() },
        last,
      ],
    };
    const storage = fixture();
    expect(
      yield* Effect.flip(
        openProject(storage, current, fork.retained, recovery),
      ),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    expect(
      (yield* openProject(
        storage,
        current,
        fork.retained,
        fork.recovery(),
      )).current(),
    ).toEqual(current);
  }).pipe(Effect.runPromise));

test("an imported pending move remains in history while a fresh child overtakes it", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const pending = yield* project.next(yaml);
    const current = yield* localSnapshot(project);
    const storage = fixture();
    const broken = project.recovery();
    const first = broken.history[0];
    if (!first) return yield* Effect.die("Missing reservation");
    for (const archive of [broken.reservation, first.archive])
      Object.assign(archive, { base: origin });
    expect(
      yield* Effect.flip(
        openProject(storage, current, project.retained, broken),
      ),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    const restored = yield* openProject(
      storage,
      current,
      project.retained,
      project.recovery(),
    );
    const child = yield* restored.next(yaml + "\n");
    expect(
      (yield* verifySettingsAcceptance(child.writer(), request())).base,
    ).toBe(pending.incoming.head);
    expect((yield* localSnapshot(restored)).settled).toEqual([
      pending.incoming.head,
      child.incoming.head,
    ]);
  }).pipe(Effect.runPromise));

test("a failed final submission keeps its Change and ref reserved through recovery", () =>
  Effect.gen(function* () {
    const { project } = yield* reviewed();
    const prior = project.recovery();
    const keys = new Set(project.storage.values.keys());
    expect(yield* Effect.flip(project.next(after, "addition"))).toMatchObject({
      phase: "tree",
    });
    const failed = [...project.storage.values.keys()].find(
      (key) => !keys.has(key),
    );
    if (!failed) return yield* Effect.die("Missing failed journal");
    const current = yield* localSnapshot(project);
    const storage = fixture();
    const recovery = project.recovery();
    expect(recovery.history).toEqual(prior.history);
    for (const changes of [
      { attempts: prior.attempts },
      { allocations: [...prior.allocations, ...prior.allocations] },
    ]) {
      expect(
        yield* Effect.flip(
          openProject(storage, current, project.retained, {
            ...recovery,
            ...changes,
          }),
        ),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const restored = yield* openProject(
      storage,
      current,
      project.retained,
      recovery,
    );
    const child = yield* restored.next(after);
    const receipt = yield* verifySettingsAcceptance(child.writer(), request());
    expect(storage.values.has(failed)).toBe(false);
    expect(failed.endsWith("/" + receipt.pin.changeId)).toBe(false);
    expect(receipt.pin.source?.ref).toEqual(GitRef.make("refs/heads/patch-3"));
  }).pipe(Effect.runPromise));

test.each(["head", "base"])(
  "a closed observation cannot use a different Git %s from its authenticated pin",
  (field) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      yield* project.next(yaml, "late-approval");
      const snapshot = yield* localSnapshot(project);
      const changed =
        field === "head"
          ? { ...snapshot, head: origin, settled: [origin] }
          : { ...snapshot, base: origin };
      const recovery = project.recovery();
      const root = recovery.history[0];
      const entry = recovery.history[1];
      if (!entry?.observed || !entry.tree || !root?.tree)
        return yield* Effect.die("Missing observation");
      if (field === "base") {
        for (const archive of [root.archive, recovery.reservation])
          Object.assign(archive, { base: origin, head: origin });
        Object.assign(root.tree, { revision: origin });
      } else Object.assign(entry.tree, { revision: origin });
      Object.assign(entry.observed, { [field]: origin });
      const retained = retain(changed);
      Object.assign(entry, { archive: retained() });
      const storage = fixture();
      expect(
        yield* Effect.flip(openProject(storage, changed, retained, recovery)),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
      expect(
        yield* Effect.flip(
          observeSettingsMove(
            changed,
            Revision.make("d".repeat(40)),
            undefined,
            recovery,
          ),
        ),
      ).toMatchObject({ phase: "store" });
    }).pipe(Effect.runPromise),
);

test("an authentic deletion refresh cannot be imported as a settled rejection", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    yield* first.cleanup;
    const changed = yield* first.refresh(access);
    expect(
      yield* Effect.flip(verifySettingsAcceptance(changed.writer(), request())),
    ).toMatchObject({ phase: "conflict" });
    const snapshot = yield* localSnapshot(project);
    const { incoming, ...prior } = snapshot;
    if (!incoming) return yield* Effect.die("Missing pending move");
    expect(incoming.review.candidates[0].available).toBe(false);
    const claimed = { ...prior, settled: [prior.head], rejected: [prior.head] };
    const retained = retain(claimed);
    const recovery = project.recovery();
    const entry = recovery.history.at(-1);
    if (!entry?.refresh) return yield* Effect.die("Missing refresh");
    const closure = {
      ...entry,
      archive: retained(),
      reports: [],
      refresh: undefined,
      decision: {
        ...entry.refresh,
        by: incoming.proposal.author,
        candidate: { pin: incoming.pin, available: true },
      },
    };
    const supplied = { ...recovery, history: [...recovery.history, closure] };
    const storage = fixture();
    expect(
      yield* Effect.flip(openProject(storage, claimed, retained, supplied)),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    const restored = yield* openProject(
      storage,
      snapshot,
      project.retained,
      recovery,
    );
    const child = yield* restored.next(yaml + "\n");
    expect(
      (yield* verifySettingsAcceptance(child.writer(), request())).base,
    ).toBe(prior.head);
  }).pipe(Effect.runPromise));

test("recovery cannot transplant a revoked approval into a policy that still grants it", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const revoked = {
      ...access,
      members: access.members.filter((m) => m.principal !== "user:reviewer"),
    };
    yield* project.setPolicy(revoked);
    const fresh = yield* first.refresh(revoked);
    expect(
      yield* Effect.flip(verifySettingsAcceptance(fresh.writer(), request())),
    ).toMatchObject({ phase: "evidence" });
    yield* project.setPolicy(access);
    const current = yield* localSnapshot(project);
    const storage = fixture();
    for (const indices of [[2, 3], [2], [3]]) {
      const recovery = project.recovery();
      for (const index of indices) {
        const entry = recovery.history[index];
        if (!entry) return yield* Effect.die("Missing control history");
        Object.assign(entry, { policy: recovery.live.policy });
      }
      expect(
        yield* Effect.flip(
          openProject(storage, current, project.retained, recovery),
        ),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const restored = yield* openProject(
      storage,
      current,
      project.retained,
      project.recovery(),
    );
    expect(restored.current()).toEqual(current);
  }).pipe(Effect.runPromise));

test("an eligible observation cannot be silently closed instead of pending", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    yield* project.next(yaml);
    const { incoming, ...pending } = yield* localSnapshot(project);
    if (!incoming) return yield* Effect.die("Missing pending move");
    const claimed = { ...pending, settled: [pending.head] };
    const retained = retain(claimed);
    const recovery = project.recovery();
    const entry = recovery.history.at(-1);
    if (!entry) return yield* Effect.die("Missing observed move");
    Object.assign(entry, { archive: retained() });
    const storage = fixture();
    expect(
      yield* Effect.flip(openProject(storage, claimed, retained, recovery)),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
  }).pipe(Effect.runPromise));

test.each([
  "deleted-first",
  "replaced-first",
  "unreported-deletion",
  "unreported-recreation",
] as const)(
  "a candidate change before the protected move leaves a usable recovery history (%s)",
  (fault) =>
    Effect.gen(function* () {
      const project = yield* openProject(fixture(), start, retain(start));
      if (fault === "deleted-first") yield* project.next(yaml, fault);
      else
        expect(yield* Effect.flip(project.next(yaml, fault))).toMatchObject({
          phase: "conflict",
        });
      const recovery = project.recovery();
      const entry = recovery.history.at(-1);
      if (
        !entry?.observed ||
        !entry.comparison ||
        !entry.tree ||
        !entry.candidateAtMove
      )
        return yield* Effect.die("Missing comparison");
      const candidate = entry.comparison.candidates[0];
      const live = entry.candidateAtMove;
      expect(live.available).toBe(
        fault === "replaced-first" || fault === "unreported-recreation",
      );
      expect(Number(live.pin.generation)).toBe(
        fault === "unreported-recreation" ? 3 : 2,
      );
      if (fault.startsWith("unreported")) {
        expect(candidate.available).toBe(true);
        expect(candidate.approvalStatus).toBe("current");
        expect(candidate.pin).toEqual(entry.observed.pin);
        expect(live.pin.revision).toBe(entry.observed.head);
      } else expect(live.pin).toEqual(candidate.pin);
      const closed = yield* localSnapshot(project);
      expect(closed).not.toHaveProperty("incoming");
      expect(closed.settled).toEqual([entry.observed.head]);
      const retained = project.retained;
      const restored = yield* openProject(
        fixture(),
        closed,
        retained,
        recovery,
      );
      // The diagnostic must not invent an edge that rules out a
      // return through a previously unknown parent of the original tip.
      const reverse = yield* submitted(
        yaml + "\n",
        closed,
        "repeat-tip",
        entry.tree,
        { retained },
      );
      expect(
        (yield* observeSettingsMove(closed, origin, reverse.proof, recovery))
          .incoming,
      ).toEqual(reverse.incoming);
      const child = yield* restored.next(yaml + "\n");
      expect(
        (yield* verifySettingsAcceptance(child.writer(), request())).base,
      ).toBe(closed.head);
    }).pipe(Effect.runPromise),
);

test("an observation on a repeated revision proves its previously unknown parent", () =>
  Effect.gen(function* () {
    const project = yield* openProject(fixture(), start, retain(start));
    const first = yield* project.next(yaml);
    const text = yaml + "\n";
    const tree = gitMove(
      yield* localSnapshot(project),
      undefined,
      text,
      "normal",
      first.tree,
    ).next;
    yield* first.advanceRef(tree);
    yield* first.advanceRef(first.tree);
    expect(yield* Effect.flip(project.next(text))).toMatchObject({
      phase: "conflict",
    });
    const current = yield* localSnapshot(project);
    expect(current.head).toBe(tree.revision);
    expect(project.history().at(-1)?.observed?.base).toBe(first.tree.revision);
    const restored = yield* openProject(
      fixture(),
      current,
      project.retained,
      project.recovery(),
    );
    const forged = yield* submitted(
      yaml + "\n\n",
      current,
      "repeat-tip",
      tree,
      { retained: restored.retained },
    );
    const closed = yield* observeSettingsMove(
      current,
      origin,
      forged.proof,
      restored.recovery(),
    );
    expect(closed).not.toHaveProperty("incoming");
  }).pipe(Effect.runPromise));

test("a recovered decision needs the original live ref, journal and authorised principal", () =>
  Effect.gen(function* () {
    const { project } = yield* reviewed();
    const snapshot = yield* localSnapshot(project);
    const storage = fixture();
    const proof = project.history().at(-1)?.decision;
    if (!proof) return yield* Effect.die("Missing decision");
    const { candidate } = proof;
    for (const change of [
      undefined,
      { ...proof, bytes: proof.bytes + "\n" },
      { ...proof, by: "user:reader" },
      { ...proof, candidate: { ...candidate, available: false } },
      {
        ...proof,
        candidate: {
          ...candidate,
          pin: { ...candidate.pin, generation: candidate.pin.generation + 1 },
        },
      },
    ]) {
      const recovery = project.recovery();
      const entry = recovery.history.at(-1);
      if (!entry) return yield* Effect.die("Missing decision entry");
      Object.assign(entry, { decision: change });
      expect(
        yield* Effect.flip(
          openProject(storage, snapshot, project.retained, recovery),
        ),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const restored = yield* openProject(
      storage,
      snapshot,
      project.retained,
      project.recovery(),
    );
    expect(restored.current()).toEqual(snapshot);
  }).pipe(Effect.runPromise));

test.each([1, 2])(
  "raw move count %i leaves the first allocation recoverable twice",
  (count) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      for (let i = 0; i < count; i++) {
        const current = yield* localSnapshot(project);
        yield* project.advanceRef(
          gitMove(current, undefined, yaml + "\n".repeat(i + 1), "normal").next,
        );
      }
      const before = project.recovery();
      expect(before.allocations).toEqual([]);
      const recovered = yield* openProject(
        fixture(),
        yield* localSnapshot(project),
        project.retained,
        before,
      );
      const patch = yield* recovered.next(yaml);
      const receipt = yield* verifySettingsAcceptance(
        patch.writer(),
        request(),
      );
      const again = yield* openProject(
        fixture(),
        yield* localSnapshot(recovered),
        recovered.retained,
        recovered.recovery(),
      );
      const child = yield* again.next(after);
      expect(
        (yield* verifySettingsAcceptance(child.writer(), request())).base,
      ).toBe(receipt.head);
      expect(child.incoming.streamId).not.toBe(receipt.streamId);
    }).pipe(Effect.runPromise),
);

test("live moves and imports both require the complete original evidence for every earlier entry", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    yield* first.retireOther;
    const refreshed = yield* first.refresh(access);
    yield* verifySettingsAcceptance(refreshed.writer(), request());
    const snapshot = yield* localSnapshot(project);
    const storage = fixture();
    const move = Revision.make("e".repeat(40));
    const valid = project.recovery();
    const refresh = valid.history[2]?.refresh;
    const decision = valid.history[3]?.decision;
    if (!refresh || !decision) return yield* Effect.die("Missing evidence");
    const latest = valid.history.at(-1);
    if (!latest) return yield* Effect.die("Missing latest entry");
    const checkpoint = {
      ...valid,
      reservation: latest.archive,
      history: [{ ...latest, decision: undefined }],
    };
    const stale = {
      ...valid,
      live: { ...valid.live, locked: { ...snapshot.locked, guidance: true } },
    };
    const cases = [checkpoint, stale];
    for (const [index, patch] of [
      [2, { refresh: { ...refresh, bytes: refresh.bytes + "\n" } }],
      [3, { decision: { ...decision, bytes: decision.bytes + "\n" } }],
      [1, { journalAtMove: undefined }],
      [1, { candidateAtMove: undefined }],
      [2, { candidateAtMove: decision.candidate }],
      [2, { refresh: { ...refresh, readBy: "user:missing" } }],
      [3, { decision: { ...decision, by: "user:missing" } }],
      [2, { refresh: undefined }],
      [3, { decision: undefined }],
    ] as const) {
      const damaged = project.recovery();
      const entry = damaged.history[index];
      if (!entry) return yield* Effect.die("Missing entry");
      Object.assign(entry, patch);
      cases.push(damaged);
    }
    for (const damaged of cases) {
      expect(
        yield* Effect.flip(
          observeSettingsMove(snapshot, move, undefined, damaged),
        ),
      ).toMatchObject({ phase: "store" });
      expect(
        yield* Effect.flip(
          openProject(storage, snapshot, project.retained, damaged),
        ),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const restored = yield* openProject(
      storage,
      snapshot,
      project.retained,
      valid,
    );
    expect(
      (yield* observeSettingsMove(
        snapshot,
        move,
        undefined,
        restored.recovery(),
      )).head,
    ).toBe(move);
  }).pipe(Effect.runPromise));

test("the last settings revision can still record external protected moves", () =>
  Effect.gen(function* () {
    const initial = {
      ...state,
      prior: {
        ...state.prior,
        origin: "project",
        revision: Number.MAX_SAFE_INTEGER - 1,
      },
    };
    const project = yield* openProject(fixture(), initial, retain(initial));
    const text = yaml.replace(
      "expected: 0",
      "expected: " + initial.prior.revision,
    );
    const patch = yield* project.next(text);
    yield* verifySettingsAcceptance(patch.writer(), request());
    const before = yield* localSnapshot(project);
    const history = project.history();
    const values = new Map(project.storage.values);
    expect(
      yield* Effect.flip(
        proposeSettings(
          project,
          request(),
          yaml.replace("expected: 0", "expected: " + Number.MAX_SAFE_INTEGER),
        ),
      ),
    ).toMatchObject({ phase: "conflict" });
    expect(project.history()).toEqual(history);
    expect(project.storage.values).toEqual(values);
    const raw = gitMove(
      before,
      undefined,
      text + "\n",
      "normal",
      patch.tree,
    ).next;
    const moved = yield* project.advanceRef(raw);
    expect(moved.head).toBe(raw.revision);
    expect(moved.accepted).toEqual(before.accepted);
    expect((yield* project.advanceRef(patch.tree)).head).toBe(before.head);
    expect(
      yield* Effect.flip(
        openProject(
          fixture(),
          yield* localSnapshot(project),
          project.retained,
          project.recovery(),
        ),
      ),
    ).toMatchObject({ phase: "conflict" });
  }).pipe(Effect.runPromise));

test("live observations require consistent evidence before accepting a new move", () =>
  Effect.gen(function* () {
    const project = yield* openProject(fixture(), start, retain(start));
    const { proof } = yield* submitted(yaml, start, "normal", undefined, {
      retained: project.retained,
    });
    const { candidateAtMove, observed } = proof;
    const { pin } = candidateAtMove;
    const alternative = proof.comparison.candidates[1];
    if (!alternative) return yield* Effect.die("Missing alternative");
    for (const change of [
      { journalAtMove: proof.journalAtMove + "\n" },
      { candidateAtMove: { ...candidateAtMove, available: false } },
      {
        candidateAtMove: {
          ...candidateAtMove,
          pin: { ...pin, revision: origin },
        },
      },
      {
        candidateAtMove: {
          ...candidateAtMove,
          pin: { ...alternative.pin, generation: pin.generation + 1 },
        },
      },
      { candidateAtMove: undefined },
      { observed: { ...observed, base: observed.head } },
      { observed: { ...observed, head: Revision.make("e".repeat(40)) } },
      { observed: { ...observed, approvalSequence: null } },
    ]) {
      const supplied = structuredClone(proof);
      Object.assign(supplied, change);
      expect(
        yield* Effect.flip(
          observeSettingsMove(
            start,
            observed.head,
            supplied,
            project.recovery(),
          ),
        ),
      ).toMatchObject({ phase: "store" });
    }
    const accepted = yield* observeSettingsMove(
      start,
      observed.head,
      proof,
      project.recovery(),
    );
    expect(accepted.incoming?.pin).toEqual(pin);
  }).pipe(Effect.runPromise));

test("an external move settles an imported pending review before a reviewed child restores eligibility", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const pending = yield* project.next(yaml);
    const snapshot = yield* localSnapshot(project);
    const restored = yield* openProject(
      fixture(),
      snapshot,
      project.retained,
      project.recovery(),
    );
    const raw = gitMove(
      snapshot,
      undefined,
      yaml + "\n",
      "normal",
      pending.tree,
    ).next;
    const moved = yield* restored.advanceRef(raw);
    expect(moved).not.toHaveProperty("incoming");
    expect(moved.settled).toEqual([pending.incoming.head, raw.revision]);
    const child = yield* restored.next(yaml + "\n\n");
    expect(
      (yield* verifySettingsAcceptance(child.writer(), request())).base,
    ).toBe(raw.revision);
  }).pipe(Effect.runPromise));

test("an intervening ref change invalidates a sampled move before commit", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const before = project.history();
    expect(
      yield* Effect.flip(project.next(yaml, "changed-after-sample")),
    ).toMatchObject({ phase: "conflict" });
    expect(project.history()).toEqual(before);
    expect(project.current()).toEqual(state);
    const fresh = yield* project.next(yaml);
    expect(
      (yield* verifySettingsAcceptance(fresh.writer(), request())).base,
    ).toBe(fresh.incoming.base);
  }).pipe(Effect.runPromise));
