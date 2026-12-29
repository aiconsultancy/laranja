import { expect, test } from "bun:test";

import { Effect, Schema, Struct } from "effect";

import { Policy } from "../src/hosts/access.ts";
import {
  type GitSettingsArchive,
  proposeSettings,
  settingsArchive,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import {
  access,
  firstMove,
  gitMove,
  openProject,
  request,
  restart,
  state,
  submitted,
  yaml,
} from "./git-settings-fixture.ts";
import { fixture } from "./site-fixture.ts";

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
              return store.put(...args).then(() => {
                throw new Error("Lost approval reply");
              });
            },
          },
        },
      });
      const result = yield* Effect.result(project.next(yaml, "late-approval"));
      expect(result._tag).toBe("Failure");
      expect(failed).toBe(true);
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
