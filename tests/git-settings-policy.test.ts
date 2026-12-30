import { expect, test } from "bun:test";

import { Effect, Schema, Struct } from "effect";

import { Policy, Principal } from "../src/hosts/access.ts";
import { coordinateSettingsChange } from "../src/hosts/change-coordinator.ts";
import {
  type GitSettingsArchive,
  proposeSettings,
  settingsArchive,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { SyncChange } from "../src/hosts/hosted-change.ts";
import { Revision } from "../src/preview-plan/index.ts";
import {
  access,
  continuesReview,
  firstMove,
  gitMove,
  openProject,
  recoveryPolicy,
  request,
  localSnapshot,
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
    expect((yield* localSnapshot(writer)).rejected).toEqual([
      trial.incoming.head,
    ]);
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
      const store = storage.settings;
      const tree = gitMove(state, firstMove.head, yaml, "normal").next;
      let atWrite: typeof GitSettingsArchive.Type | undefined;
      let failed = false;
      let persisted = false;
      const project = yield* openProject({
        ...storage,
        settings: {
          ...store,
          putSettings(...args) {
            if (failed || !("etagMatches" in args[2].onlyIf))
              return store.putSettings(...args);
            failed = true;
            atWrite = project.history().at(-1)?.archive;
            if (fault === "failed write") return Promise.resolve(null);
            return store.putSettings(...args).then((written) => {
              persisted = written !== null;
              throw new Error("Lost approval reply");
            });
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
      const saved = yield* localSnapshot(project);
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
    const snapshot = yield* localSnapshot(project);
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
  store: ReturnType<typeof fixture>["settings"],
  sync: typeof SyncChange.Type,
  expected: typeof SyncChange.Type.expected,
  generation: number,
  available: boolean = true,
  policy: typeof Policy.Encoded = access,
) {
  const reporter = yield* signed(
    yield* Effect.promise(() => sign("reporter")),
    policy,
  );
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

test.each([
  ["decision", "preview-config/"],
  ["decision", "settings-changes/"],
  ["refresh", "preview-config/"],
  ["refresh", "settings-changes/"],
  ["cleanup", "preview-config/"],
  ["cleanup", "settings-changes/"],
] as const)(
  "a restore during the final %s lookup of %s cannot replace operator history",
  (action, prefix) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const writer = first.writer();
      const pending = yield* localSnapshot(writer);
      const archive = project.retained();
      const before = project.history();
      const { settings, values } = project.storage;
      const previous = new Map(values);
      let armed = false;
      let restored = false;
      // Arm after the coordinator read or just as the decision starts.
      const get = settings.get.bind(settings);
      settings.get = (key) =>
        get(key).then((value) => {
          armed = true;
          return value;
        });
      const read = values.get.bind(values);
      values.get = (key) => {
        if (armed && !restored && key.startsWith(prefix)) {
          restored = true;
          project.restoreSnapshot(pending, null);
        }
        return read(key);
      };
      const recordIfCurrent: typeof writer.recordIfCurrent = (...args) => {
        armed = true;
        return writer.recordIfCurrent(...args);
      };
      const result =
        action === "decision"
          ? yield* Effect.result(
              verifySettingsAcceptance(
                { ...writer, recordIfCurrent },
                request(),
              ),
            )
          : action === "refresh"
            ? yield* Effect.result(first.refresh(access))
            : yield* Effect.result(first.cleanup);
      expect(restored).toBe(true);
      expect(result._tag).toBe("Failure");
      expect(result).toMatchObject({ failure: { phase: "conflict" } });
      expect(project.history()).toEqual(before);
      expect(project.retained()).toBeNull();
      expect(new Map(values)).toEqual(previous);
      project.restoreSnapshot(pending, archive);
      const receipt = yield* verifySettingsAcceptance(writer, request());
      expect(receipt.head).toBe(pending.head);
    }).pipe(Effect.runPromise),
);

test.each([
  ["move", "marker"],
  ["move", "archive"],
  ["decision", "marker"],
  ["decision", "fork"],
  ["decision", "bytes"],
] as const)(
  "a %s cannot use stale evidence after a fault during the journal lookup (%s)",
  (action, fault) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const { values, settings } = project.storage;
      const initial = yield* localSnapshot(project);
      const first =
        action === "decision" ? yield* project.next(yaml) : undefined;
      const before = project.history();
      const marker = [...values.keys()].find((key) =>
        key.startsWith("preview-config/"),
      );
      if (!marker) return yield* Effect.die("Missing marker");
      let armed = false;
      let changed = false;
      const writes: Promise<unknown>[] = [];
      const settingsPolicy = yield* Schema.decodeEffect(Policy)(access);
      const put = settings.putSettings.bind(settings);
      settings.putSettings = (...args) =>
        put(...args).then((written) => {
          if ("etagMatches" in args[2].onlyIf) armed = true;
          return written;
        });
      const read = values.get.bind(values);
      values.get = (key) => {
        const bytes = read(key);
        if (armed && !changed && bytes && key.startsWith("settings-changes/")) {
          changed = true;
          if (fault === "archive") project.restoreSnapshot(initial, null);
          else if (fault === "marker") values.delete(marker);
          else if (fault === "bytes") values.set(key, bytes + "\n");
          else {
            // The synthetic store commits synchronously before replying.
            values.delete(key);
            writes.push(
              put(key, bytes, {
                onlyIf: { etagDoesNotMatch: "*" },
                settingsPolicy,
                predecessor: null,
              }),
            );
          }
        }
        return bytes;
      };
      armed = !!first;
      const result = first
        ? yield* Effect.result(
            verifySettingsAcceptance(first.writer(), request()),
          )
        : yield* Effect.result(project.next(yaml));
      expect(changed).toBe(true);
      if (fault === "archive") expect(project.retained()).toBeNull();
      for (const write of writes)
        expect(yield* Effect.promise(() => write)).toEqual({});
      expect(result._tag).toBe("Failure");
      expect(result).toMatchObject({ failure: { phase: "conflict" } });
      expect(project.history()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test.each(["move", "delete", "recreate", "recreate after retirement"])(
  "an unreported alternative %s blocks both cleanup paths and preserves the primary",
  (change) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      if (change === "recreate after retirement") yield* first.retireOther;
      const fresh = yield* first.refresh(access);
      const before = project.history();
      const previous = new Map(project.storage.values);
      if (change === "move")
        first.changeAlternative(Revision.make("e".repeat(40)));
      if (change === "delete" || change === "recreate")
        first.changeAlternative(null);
      if (change.startsWith("recreate"))
        first.changeAlternative(first.incoming.head);
      for (const cleanup of [first.retireOther, first.cleanup]) {
        expect(yield* Effect.flip(cleanup)).toMatchObject({
          phase: "conflict",
        });
      }
      expect(project.storage.values).toEqual(previous);
      expect(project.history()).toEqual(before);
      const receipt = yield* verifySettingsAcceptance(
        fresh.writer(),
        request(),
      );
      expect(receipt.head).toBe(first.incoming.head);
    }).pipe(Effect.runPromise),
);

test.each([
  ["reviewer", "user:owner", "user:reporter"],
  ["team", "user:new-owner", "user:new-reviewer"],
  ["service reviewer", "user:owner", "service:bot.access"],
  ["service author", "service:bot.access", "user:reviewer"],
])(
  "a replacement %s can recover after rejection of the first patch",
  (replacement, author, reviewer) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      yield* project.setPolicy(revoked);
      const fresh = yield* first.refresh(revoked);
      expect(
        yield* Effect.flip(verifySettingsAcceptance(fresh.writer(), request())),
      ).toMatchObject({ phase: "evidence" });
      if (replacement === "team")
        yield* project.setPolicy({
          ...recoveryPolicy,
          members: recoveryPolicy.members.filter(
            (member) =>
              member.team !== "ops" || member.principal.startsWith("user:new-"),
          ),
        });
      if (replacement.startsWith("service"))
        yield* project.setPolicy({
          ...access,
          members: [
            { principal: author, team: "ops" },
            { principal: reviewer, team: "ops" },
          ],
        });
      const child = yield* project.next(yaml + "\n");
      const receipt = yield* verifySettingsAcceptance(
        child.writer(),
        request(child.authorToken),
      );
      expect(receipt.base).toBe(first.incoming.head);
      expect(receipt.proposal.author).toBe(Principal.make(author));
      expect(receipt.review.candidates[0].approval?.by).toBe(
        Principal.make(reviewer),
      );
      expect((yield* localSnapshot(project)).rejected).toEqual([
        first.incoming.head,
      ]);
    }).pipe(Effect.runPromise),
);

test.each([
  "advanced generation",
  "recreation",
  "different revision",
  "reported recreation",
])(
  "cleanup preserves the live primary after an alternative changes (%s)",
  (change) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { settings, values } = project.storage;
      const { sync } = first;
      if (change === "reported recreation") {
        first.changeAlternative(null);
        first.changeAlternative(first.incoming.head);
      }
      const alternate =
        change === "different revision"
          ? yield* Schema.decodeEffect(SyncChange)({
              ...sync,
              change: {
                ...sync.change,
                candidates: sync.change.candidates.map((row, i) =>
                  i === 1 ? { ...row, revision: "f".repeat(40) } : row,
                ),
              },
            })
          : sync;
      yield* report(
        settings,
        alternate,
        first.incoming.review.sequence,
        change === "advanced generation" || change === "reported recreation"
          ? 3
          : 2,
        change !== "different revision",
      );
      const fresh = yield* first.refresh(access);
      const previous = new Map(values);
      const before = project.history();
      const refused = yield* Effect.flip(first.cleanup);
      expect(project.history()).toEqual(before);
      expect(values).toEqual(previous);
      const receipt = yield* verifySettingsAcceptance(
        fresh.writer(),
        request(),
      );
      expect(receipt.head).toBe(first.incoming.head);
      expect(refused).toMatchObject({ phase: "conflict" });
    }).pipe(Effect.runPromise),
);

test.each(["restore", "recreation", "alternative recreation"])(
  "cleanup detects a change before the coordinator reply (%s)",
  (change) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const pending = yield* localSnapshot(project);
      const { settings } = project.storage;
      const before = project.history();
      const put = settings.putSettings.bind(settings);
      let written = false;
      settings.putSettings = (...args) =>
        put(...args).then((response) => {
          if (response) {
            written = true;
            if (change === "restore") project.restoreSnapshot(pending, null);
            else if (change === "alternative recreation")
              first.changeAlternative(pending.head);
            else first.changeCandidate(pending.head);
          }
          return response;
        });
      const result = yield* Effect.result(first.cleanup);
      expect(written).toBe(true);
      expect(result._tag).toBe("Failure");
      expect(result).toMatchObject({ failure: { phase: "conflict" } });
      expect(project.history()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test("converging source reports cannot restore custody or advance it through later writes", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { settings, values } = project.storage;
    const entry = [...values].find(([name]) =>
      name.startsWith("settings-changes/"),
    );
    if (!entry) return yield* Effect.die("Missing settings journal");
    const [key, approved] = entry;
    const sequence = first.incoming.review.sequence;
    const trusted = yield* report(settings, first.sync, sequence, 2, false);
    const latest = yield* report(settings, first.sync, trusted.sequence, 3);
    const bytes = values.get(key);
    if (!bytes) return yield* Effect.die("Missing retained report");
    const saved = yield* first.refresh(access);
    const before = project.history();
    values.set(key, approved);
    const fork = yield* report(settings, first.sync, sequence, 2);
    expect(fork.review).not.toBe(trusted.review);
    const copy = yield* report(settings, first.sync, fork.sequence, 3);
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
    yield* report(settings, first.sync, copy.sequence, 4);
    expect(yield* Effect.flip(first.refresh(access))).toMatchObject({
      phase: "conflict",
    });
    expect(project.history()).toEqual(before);
    expect(project.storage.reconcileJournal(key)).toBe(false);
    values.set(key, bytes);
    expect(project.storage.reconcileJournal(key)).toBe(true);
    const next = yield* report(settings, first.sync, latest.sequence, 4);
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
    const { settings, values } = project.storage;
    const before = project.history();
    const put = settings.putSettings.bind(settings);
    let restored = false;
    settings.putSettings = (...args) => {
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
      const { values, settings } = project.storage;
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
        view = yield* coordinateSettingsChange(settings, reporter, {
          ...first.decision,
          expected: view.sequence,
          review: view.review,
          candidateId: other.pin.candidateId,
        });
        expect(view.history?.at(-1)?.sequence).toBe(
          saved.incoming.review.sequence,
        );
        view = yield* report(settings, first.sync, view.sequence, 2, false);
      } else {
        view = yield* report(settings, first.sync, view.sequence, 2);
        if (fault === "advanced generation") {
          view = yield* report(settings, first.sync, view.sequence, 3);
        } else {
          const { sync } = first;
          view = yield* coordinateSettingsChange(
            settings,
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
      // Only a newer generation can explain a reappearing branch.
      // Even that plausible history cannot replace journal custody.
      expect(continuesReview(saved.incoming, view)).toBe(
        fault === "advanced generation",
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
    const { settings, values } = project.storage;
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
      settings,
      reporter,
      first.sync,
    );
    expect(pending.review).toBe(first.decision.review);
    const replacement = yield* coordinateSettingsChange(
      settings,
      reporter,
      first.decision,
    );
    expect(replacement.sequence).toBe(first.incoming.approvalSequence);
    expect(replacement.candidates[0].approval?.by).toBe(reporter.principal);
    const review = yield* report(
      settings,
      first.sync,
      replacement.sequence,
      2,
      false,
      revoked,
    );
    expect((yield* Effect.result(first.retireOther))._tag).toBe("Failure");
    expect(review.sequence).toBeGreaterThan(first.incoming.sequenceAtMove);
    const refresh = yield* Effect.result(first.refresh(revoked));
    expect(refresh._tag).toBe("Failure");
    expect(project.history()).toEqual(before);
    expect((yield* localSnapshot(project)).incoming?.review).toEqual(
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
    expect((yield* localSnapshot(project)).rejected).toEqual([
      first.incoming.head,
    ]);
  }).pipe(Effect.runPromise));

test.each(["replaced", "lost"])(
  "refresh refuses a %s decision for another candidate",
  (damage) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { settings, values } = project.storage;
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
      yield* coordinateSettingsChange(settings, reviewer, approveAlternative);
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
        ? coordinateSettingsChange(settings, reporter, approveAlternative)
        : report(settings, first.sync, first.incoming.review.sequence, 2);
      const review = yield* report(
        settings,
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
      project.storage.settings,
      reporter,
      {
        ...first.decision,
        expected: first.incoming.review.sequence,
        review: first.incoming.review.review,
      },
    );
    expect(view.history?.[0]).toEqual(first.incoming.review.history?.[0]);
    expect(view.history?.[1]?.by).toBe(reporter.principal);
    expect(yield* Effect.flip(first.refresh(revoked))).toMatchObject({
      phase: "conflict",
    });
    expect(project.history()).toEqual(before);
  }).pipe(Effect.runPromise));

test.each(["report", "approval", "missing marker", "changed policy"])(
  "the reserved journal refuses a detached write under stale authority (%s)",
  (action) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { settings, values } = project.storage;
      const marker = [...values].find(([name]) =>
        name.startsWith("preview-config/"),
      );
      const current = first.incoming.review;
      const sibling = current.candidates[1];
      if (!marker || !sibling)
        return yield* Effect.die("Missing marker or alternative");
      const policy =
        action === "missing marker"
          ? access
          : action === "changed policy"
            ? revoked
            : {
                ...access,
                members: access.members.filter(
                  (member) => member.principal !== "user:reporter",
                ),
              };
      if (action === "missing marker") values.delete(marker[0]);
      else yield* project.setPolicy(policy);
      const before = project.history();
      const previous = new Map(values);
      const attempt =
        action === "approval"
          ? coordinateSettingsChange(
              settings,
              yield* signed(yield* Effect.promise(() => sign("reporter"))),
              {
                ...first.decision,
                candidateId: sibling.pin.candidateId,
                expected: current.sequence,
                review: current.review,
              },
            )
          : report(settings, first.sync, current.sequence, 2);
      const result = yield* Effect.result(attempt);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { status: 409 },
      });
      expect(values).toEqual(previous);
      expect(project.history()).toEqual(before);
      values.set(...marker);
      const fresh = yield* first.refresh(policy);
      expect(fresh.incoming.review.sequence).toBe(current.sequence);
      expect(fresh.incoming.review.review).toBe(current.review);
      expect(fresh.incoming.review.history).toEqual(current.history);
    }).pipe(Effect.runPromise),
);

test.each(["removed", "demoted", "runner", "verifier"])(
  "two eligible admins can review a child when the rejected patch's author is %s",
  (change) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      yield* first.locks({ guidance: false, warningHours: true });
      expect(
        yield* Effect.flip(verifySettingsAcceptance(first.writer(), request())),
      ).toMatchObject({ phase: "evidence" });
      yield* first.locks(state.locked);
      const members = access.members.filter(
        (member) => member.principal !== "user:owner",
      );
      if (change !== "removed")
        members.push({
          principal: "user:owner",
          team: change === "demoted" ? "review" : "ops",
        });
      const policy = {
        ...access,
        members,
        ...(change === "runner" && { runner: "user:owner" }),
        ...(change === "verifier" && { verifiers: ["user:owner"] }),
      };
      yield* project.setPolicy(policy);
      const child = yield* project.next(yaml + "\n");
      const fresh = yield* child.refresh(policy);
      const receipt = yield* verifySettingsAcceptance(
        fresh.writer(),
        request(child.authorToken),
      );
      expect(receipt.base).toBe(first.incoming.head);
      expect(receipt.proposal.author).toBe(Principal.make("user:reporter"));
      expect(receipt.review.candidates[0].approval?.by).toBe(
        Principal.make("user:reviewer"),
      );
      expect(project.retained()?.rejected).toEqual([first.incoming.head]);
      yield* child.cleanup;
    }).pipe(Effect.runPromise),
);

test("an alternative approval on a fork cannot roll its source generation back", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { values, settings } = project.storage;
    const initial = [...values].find(([name]) =>
      name.startsWith("settings-changes/"),
    );
    const other = first.incoming.review.candidates[1];
    if (!initial || !other) return yield* Effect.die("Missing alternative");
    const sequence = first.incoming.review.sequence;
    yield* report(settings, first.sync, sequence, 3);
    const saved = yield* first.refresh(access);
    values.set(...initial);
    const earlier = yield* report(settings, first.sync, sequence, 2);
    const fork = yield* coordinateSettingsChange(
      settings,
      yield* signed(yield* Effect.promise(() => sign("reviewer"))),
      {
        ...first.decision,
        expected: earlier.sequence,
        review: earlier.review,
        candidateId: other.pin.candidateId,
      },
    );
    expect(continuesReview(first.incoming, fork)).toBe(true);
    expect(continuesReview(saved.incoming, fork)).toBe(false);
    // A later genuine report cannot repair the intervening approval
    // of an older generation than the retained comparison.
    const later = yield* report(settings, first.sync, fork.sequence, 4);
    expect(continuesReview(first.incoming, later)).toBe(true);
    expect(continuesReview(saved.incoming, later)).toBe(false);
  }).pipe(Effect.runPromise));
