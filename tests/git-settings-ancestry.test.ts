import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  checkSettingsSeed,
  GitSettingsSnapshot,
  observeSettingsMove,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { Revision } from "../src/preview-plan/index.ts";
import {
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
      storage,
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
      yield* Effect.flip(
        submitted(text + "\n", bad, "normal", reverse.tree, {
          storage,
          retained: retain(bad),
        }),
      ),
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
      storage,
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
    const closed = yield* observeSettingsMove(
      pending,
      origin,
      reverse.incoming,
    );
    expect(closed).not.toHaveProperty("incoming");
    expect(closed.settled).toEqual([first.incoming.head, origin]);
  }).pipe(Effect.runPromise));
