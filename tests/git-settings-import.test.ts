import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  GitSettingsSnapshot,
  observeSettingsMove,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { Revision } from "../src/preview-plan/index.ts";
import {
  access,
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
      reservation,
      history,
    });
    const next = Revision.make("d".repeat(40));
    expect(
      (yield* observeSettingsMove(closed, next, undefined, {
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
        child.incoming,
        { reservation, history },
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
        reverse.incoming,
        {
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
    const restored = yield* openProject(
      fixture(),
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
