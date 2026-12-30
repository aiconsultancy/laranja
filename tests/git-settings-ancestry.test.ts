import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  checkSettingsSeed,
  continuesSettingsReview,
  GitSettingsSnapshot,
  observeSettingsMove,
  reconcileSettingsSeed,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import { Revision } from "../src/preview-plan/index.ts";
import {
  access,
  firstMove,
  gitMove,
  host,
  localSnapshot,
  openProject,
  request,
  retain,
  state,
  submitted,
  yaml,
} from "./git-settings-fixture.ts";
import { initialTree } from "./git-settings-tree.ts";
import { fixture } from "./site-fixture.ts";

const origin = Revision.make("c".repeat(40));
const start = Schema.decodeUnknownSync(GitSettingsSnapshot)({
  ...state,
  base: origin,
  head: origin,
});
const parent = Revision.make("d".repeat(40));

test("rejection ancestry uses first settlements and stops at an undecided parent", () =>
  Effect.gen(function* () {
    const first = Revision.make(firstMove.head);
    const child = Revision.make("e".repeat(40));
    const storage = fixture();
    for (const [settled, rejected] of [
      [
        [first, origin],
        [first, origin],
      ],
      [
        [first, child, origin],
        [first, child, origin],
      ],
      [
        [first, parent, first, origin],
        [first, origin],
      ],
      [
        [first, child, parent, child, origin],
        [first, child, origin],
      ],
    ] as const) {
      const bad = {
        ...start,
        head: origin,
        refGeneration: settled.length,
        settled,
        rejected,
      };
      expect(
        yield* Effect.flip(openProject(storage, bad, retain(bad))),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
    }
    const valid = {
      ...start,
      head: origin,
      refGeneration: 4,
      settled: [first, parent, child, origin],
      rejected: [first, child, origin],
    };
    const tree = gitMove(
      { ...state, head: child },
      origin,
      yaml + "\n",
      "normal",
    ).next;
    const patch = yield* submitted(yaml, valid, "normal", tree, {
      retained: retain(valid),
    });
    const receipt = yield* verifySettingsAcceptance(patch.writer(), request());
    expect(receipt.proposal.afterRejection).toBe(origin);
  }).pipe(Effect.runPromise));

test("a reviewed reverse move cannot seed or decide a cycle, but the original parent permits a return", () =>
  Effect.gen(function* () {
    const text = yaml.replace("expected: 0", "expected: 1");
    const parentTree = initialTree({ ...state, head: parent });
    const originalTree = gitMove(
      { ...state, head: parent },
      origin,
      text,
      "normal",
      parentTree,
    ).next;
    const first = yield* submitted(yaml, start, "normal", originalTree, {
      retained: retain(start),
    });
    const writer = first.writer();
    const accepted = yield* verifySettingsAcceptance(writer, request());
    const before = yield* localSnapshot(writer);
    const reverse = yield* submitted(text, before, "normal", first.tree, {
      retained: writer.retained,
    });
    const { incoming } = reverse;
    expect(incoming.head).toBe(accepted.base);
    expect(incoming.base).toBe(accepted.head);
    const bad = {
      ...before,
      head: incoming.head,
      refGeneration: incoming.refGeneration,
      incoming,
    };
    const storage = fixture();
    const lengthened = {
      ...before,
      head: origin,
      settled: [accepted.head, parent, origin],
      refGeneration: 3,
      rejected: [parent, origin],
    };
    expect(
      yield* Effect.flip(openProject(storage, lengthened, retain(lengthened))),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    // Without a decision on the intermediate rewind, its Git parent
    // is unknown and the rejection of a return is possible.
    const rejected = { ...lengthened, rejected: [origin] };
    expect(
      (yield* checkSettingsSeed({
        snapshot: rejected,
        retained: retain(rejected)(),
      })).snapshot.rejected,
    ).toEqual([origin]);
    expect(
      yield* Effect.flip(openProject(storage, bad, retain(bad))),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    let writes = 0;
    expect(
      yield* Effect.flip(
        verifySettingsAcceptance(
          {
            ...host(bad, retain(bad)),
            recordIfCurrent: () => {
              writes++;
              return false;
            },
          },
          request(),
        ),
      ),
    ).toMatchObject({ phase: "store" });
    expect(writes).toBe(0);
    const closed = yield* localSnapshot(reverse.writer());
    expect(closed).not.toHaveProperty("incoming");
    expect(closed.settled).toEqual([accepted.head, origin]);
    yield* first.advanceRef(parentTree);
    const rewind = yield* localSnapshot(writer);
    const repaired = yield* submitted(text, rewind, "repeat-tip", parentTree, {
      retained: writer.retained,
    });
    const next = repaired.writer();
    const pending = yield* checkSettingsSeed({
      snapshot: yield* localSnapshot(next),
      retained: next.retained(),
    });
    expect(pending.snapshot.incoming?.head).toBe(origin);
    const receipt = yield* verifySettingsAcceptance(next, request());
    expect(receipt.base).toBe(parent);
    const restored = yield* checkSettingsSeed({
      snapshot: yield* localSnapshot(next),
      retained: next.retained(),
    });
    expect(restored.snapshot.acceptedHead).toBe(origin);
    expect(restored.snapshot.settled).toEqual([accepted.head, parent, origin]);
  }).pipe(Effect.runPromise));

test("a pending parent still supplies ancestry when a second move overtakes it", () =>
  Effect.gen(function* () {
    const text = yaml + "\n";
    const original = gitMove(
      { ...state, head: parent },
      origin,
      text,
      "normal",
    ).next;
    const first = yield* submitted(yaml, start, "normal", original, {
      retained: retain(start),
    });
    const writer = first.writer();
    const pending = yield* localSnapshot(writer);
    const reverse = yield* submitted(text, pending, "normal", first.tree, {
      retained: writer.retained,
    });
    expect(reverse.incoming.head).toBe(origin);
    const closed = yield* observeSettingsMove(pending, origin, reverse.proof, {
      live: { policy: start.policy, locked: start.locked },
      reservation: retain(start)(),
      history: first.history(),
    });
    expect(closed).not.toHaveProperty("incoming");
    expect(closed.settled).toEqual([first.incoming.head, origin]);
  }).pipe(Effect.runPromise));

test.each(["pending", "rejected", "accepted"])(
  "operator ancestry survives repeated overtakes with final state %s",
  (decision) =>
    Effect.gen(function* () {
      const project = yield* openProject(fixture(), start, retain(start));
      const reservation = project.retained();
      if (!reservation) return yield* Effect.die("Missing reservation");
      yield* project.next(yaml);
      yield* project.next(yaml + "\n");
      const last = yield* project.next(yaml + "\n\n");
      if (decision === "accepted")
        yield* verifySettingsAcceptance(last.writer(), request());
      if (decision === "rejected") {
        yield* last.locks({ ...state.locked, warningHours: true });
        expect(
          yield* Effect.flip(
            verifySettingsAcceptance(last.writer(), request()),
          ),
        ).toMatchObject({ phase: "evidence" });
        yield* last.locks(state.locked);
      }
      const current = yield* localSnapshot(project);
      const text =
        decision === "accepted"
          ? yaml.replace("expected: 0", "expected: 1")
          : yaml + "\n\n\n";
      const forged = yield* submitted(text, current, "repeat-tip", last.tree, {
        retained: project.retained,
      });
      const history = project.history();
      const claimed = forged.incoming;
      expect(claimed.head).toBe(origin);
      const closed = yield* observeSettingsMove(current, origin, forged.proof, {
        live: project.recovery().live,
        reservation,
        history,
      });
      expect(closed).not.toHaveProperty("incoming");
      expect(closed.settled.at(-1)).toBe(origin);
      const jumped = structuredClone(history);
      const entry = jumped[1]?.archive;
      if (!entry?.incoming) return yield* Effect.die("Missing initial move");
      const refGeneration = GitSettingsSnapshot.fields.refGeneration.make(7);
      Object.assign(entry, { refGeneration });
      Object.assign(entry.incoming, { refGeneration });
      for (const broken of [
        jumped,
        history.slice(1),
        history.slice(0, -1),
        history.filter((_, i) => i !== 1),
      ]) {
        expect(
          yield* Effect.flip(
            observeSettingsMove(current, origin, forged.proof, {
              live: project.recovery().live,
              reservation,
              history: broken,
            }),
          ),
        ).toMatchObject({ phase: "store" });
      }
      const child = yield* project.next(text);
      expect(
        (yield* verifySettingsAcceptance(child.writer(), request())).base,
      ).toBe(current.head);
    }).pipe(Effect.runPromise),
);

test("operator history requires the initial authenticated comparison and every candidate", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const reservation = project.retained();
    if (!reservation) return yield* Effect.die("Missing reservation");
    const first = yield* project.next(yaml);
    yield* first.retireOther;
    const refreshed = yield* first.refresh(access);
    const snapshot = yield* localSnapshot(project);
    const history = project.history();
    const valid = yield* observeSettingsMove(snapshot, parent, undefined, {
      live: project.recovery().live,
      reservation,
      history,
    });
    expect(valid.head).toBe(parent);
    expect(
      yield* Effect.flip(
        observeSettingsMove(snapshot, parent, undefined, {
          live: project.recovery().live,
          reservation,
          history: history.filter((_, i) => i !== 1),
        }),
      ),
    ).toMatchObject({ phase: "store" });
    const { review } = refreshed.incoming;
    const [main, other] = review.candidates;
    if (!other) return yield* Effect.die("Missing alternative");
    expect(continuesSettingsReview(first.incoming, review)).toBe(true);
    for (const change of [
      { scope: { ...review.scope, projectId: "unrelated" } },
      { proposal: { ...review.proposal, intent: "different intent" } },
      { proposalDigest: "f".repeat(64) },
      { candidates: [main] },
      { candidates: [main, main] },
      { candidates: [other, main] },
      {
        candidates: [
          main,
          { ...other, pin: { ...other.pin, specification: "another patch" } },
        ],
      },
      { candidates: first.incoming.review.candidates },
      { sequence: review.sequence + 1 },
    ]) {
      const changed = yield* Schema.decodeUnknownEffect(Comparison)({
        ...review,
        ...change,
      });
      expect(continuesSettingsReview(first.incoming, changed)).toBe(false);
    }
  }).pipe(Effect.runPromise));

test("late approval preserves the verified parent through no-op observations and recovery", () =>
  Effect.gen(function* () {
    const project = yield* openProject(fixture(), start, retain(start));
    const reservation = project.retained();
    if (!reservation) return yield* Effect.die("Missing reservation");
    const first = yield* project.next(yaml, "late-approval");
    const current = yield* localSnapshot(project);
    const forged = yield* submitted(
      yaml + "\n",
      current,
      "repeat-tip",
      first.tree,
      { retained: project.retained },
    );
    const history = project.history();
    const duplicate = history[0];
    if (!duplicate) return yield* Effect.die("Missing reservation record");
    const operator = {
      live: project.recovery().live,
      reservation,
      history: [duplicate, ...history],
    };
    const incoming = forged.incoming;
    const closed = yield* observeSettingsMove(
      current,
      origin,
      forged.proof,
      operator,
    );
    expect(closed).not.toHaveProperty("incoming");
    expect(closed.settled).toEqual([current.head, origin]);
    const snapshot = {
      ...current,
      head: origin,
      refGeneration: incoming.refGeneration,
      incoming,
    };
    const retained = retain(snapshot)();
    const entry = forged.history().at(-1);
    if (!entry) return yield* Effect.die("Missing historical observation");
    const supplied = {
      reservation,
      history: [...history, { ...entry, archive: retained }],
    };
    expect(
      (yield* checkSettingsSeed({ snapshot, retained })).snapshot.incoming
        ?.head,
    ).toBe(origin);
    expect(
      yield* Effect.flip(
        reconcileSettingsSeed(
          { snapshot, retained },
          { ...project.recovery(), ...supplied },
        ),
      ),
    ).toMatchObject({ phase: "store" });
  }).pipe(Effect.runPromise));

test("an accepted return through the original parent survives a shared import and successor", () =>
  Effect.gen(function* () {
    const seed = yield* openProject(fixture(), start, retain(start));
    const recovery = seed.recovery();
    const reservation = recovery.history[0];
    if (!reservation) return yield* Effect.die("Missing reservation");
    const parentTree = initialTree({ ...state, head: parent });
    const original = gitMove(
      { ...state, head: parent },
      origin,
      yaml,
      "normal",
      parentTree,
    ).next;
    Object.assign(reservation, { tree: original });
    const project = yield* openProject(
      fixture(),
      start,
      seed.retained,
      recovery,
    );
    yield* project.advanceRef(parentTree);
    const patch = yield* project.next(yaml, "repeat-tip");
    const receipt = yield* verifySettingsAcceptance(patch.writer(), request());
    expect(receipt.head).toBe(origin);
    expect(receipt.base).toBe(parent);
    const restored = yield* openProject(
      fixture(),
      yield* localSnapshot(project),
      project.retained,
      project.recovery(),
    );
    const child = yield* restored.next(
      yaml.replace("expected: 0", "expected: 1"),
    );
    expect(
      (yield* verifySettingsAcceptance(child.writer(), request())).base,
    ).toBe(origin);
  }).pipe(Effect.runPromise));
