import { expect, test } from "bun:test";

import { Effect, Schema, Struct } from "effect";

import { Policy } from "../src/hosts/access.ts";
import {
  GitSettingsArchive,
  settingsArchive,
  acceptedSettings,
  proposeSettings,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { SyncChange } from "../src/hosts/hosted-change.ts";
import {
  configKey,
  GitConfigFence,
  projectConfig,
} from "../src/hosts/project-config.ts";
import {
  access,
  gitMove,
  host,
  firstMove,
  submitted,
  loseReply,
  openProject,
  request,
  localSnapshot,
  reviewed,
  signed,
  state,
  yaml,
} from "./git-settings-fixture.ts";
import { initialTree } from "./git-settings-tree.ts";
import { authorize, fixture, owner } from "./site-fixture.ts";

test("one fenced project accepts two reviews then recovers forward after rejection and cleanup", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { project, original, accepted } = yield* reviewed();
      const { storage } = project;
      const key = configKey(yield* signed(owner), accepted.source.scope);
      const marker = storage.values.get(key);
      expect(marker).toBeDefined();

      const text = yaml
        .replace("expected: 0", "expected: 1")
        .replace("Check navigation.", "Check links.");
      const second = yield* project.next(text);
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
      const stale = yield* project.next(
        replacement.replace("warningHours: 4", "warningHours: 8"),
      );
      yield* stale.locks({ ...state.locked, warningHours: true });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(stale.writer(), actor)))
          .phase,
      ).toBe("evidence");
      yield* stale.cleanup;
      expect((yield* localSnapshot(original)).rejected).toEqual([
        stale.incoming.head,
      ]);
      expect(original.retained()?.accepted).toEqual(latest);
      expect(
        (yield* Effect.flip(acceptedSettings(original, actor))).phase,
      ).toBe("conflict");

      const repair = yield* project.next(
        replacement.replace("Check links.", "Check labels."),
      );
      const restored = yield* verifySettingsAcceptance(repair.writer(), actor);
      expect(restored.base).toBe(stale.incoming.head);
      expect(restored.proposal.afterRejection).toBe(stale.incoming.head);
      expect(restored.proposal.acceptedHead).toBe(latest.head);
      yield* repair.cleanup;
      const saved = yield* localSnapshot(original);
      expect(saved.settled).toEqual([
        accepted.head,
        latest.head,
        stale.incoming.head,
        restored.head,
      ]);
      expect(saved.rejected).toEqual([stale.incoming.head]);
      expect(original.retained()?.accepted).toEqual(saved.accepted);
      expect(saved.accepted).toEqual(restored);
      const entries = project.history();
      expect(entries.map((entry) => entry.archive.accepted)).toEqual([
        null,
        null,
        accepted,
        accepted,
        accepted,
        latest,
        latest,
        latest,
        latest,
        restored,
      ]);
      expect(entries[3]?.archive.incoming).toEqual(second.incoming);
      expect(entries[4]?.archive.incoming).toEqual(fresh.incoming);
      expect(entries[6]?.archive.incoming).toEqual(stale.incoming);
      expect(entries[7]?.archive.rejected).toEqual([stale.incoming.head]);
      expect(entries[7]?.locked.warningHours).toBe(true);
      expect(entries[7]?.policy).toEqual(saved.policy);
      const copy = entries[2]?.tree?.entries;
      if (!(copy instanceof Map)) return yield* Effect.die("Missing tree");
      copy.clear();
      expect(project.history()[2]?.tree?.entries.size).toBeGreaterThan(0);
      entries.pop();
      expect(project.history().at(-1)?.archive.accepted).toEqual(restored);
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
        project.next(replacement.replace("expected: 2", "expected: 3")),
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
        const { first, original, accepted, project } = yield* reviewed();
        const { storage } = project;
        const key = configKey(yield* signed(owner), accepted.source.scope);
        const marker = storage.values.get(key);
        const text = yaml.replace("expected: 0", "expected: 1") + "\n";
        const observed = gitMove(
          yield* localSnapshot(original),
          "c".repeat(40),
          text,
          rewind ? "normal" : "addition",
          first.tree,
        ).next;
        yield* first.advanceRef(observed);
        if (rewind) {
          yield* first.advanceRef(first.tree);
          const refused = yield* Effect.flip(project.next(text, "repeat-tip"));
          if (!("phase" in refused))
            return yield* Effect.die("Expected closed revision");
          expect(refused.phase).toBe("conflict");
        }
        const closed = yield* localSnapshot(original);
        expect(closed.head).toBe(observed.revision);
        const pair = [accepted.head, observed.revision];
        expect(closed.settled).toEqual(rewind ? [...pair, ...pair] : pair);
        expect(closed.incoming).toBeUndefined();
        expect(
          (yield* Effect.flip(acceptedSettings(original, request()))).phase,
        ).toBe("conflict");

        const repair = yield* project.next(text + "\n");
        expect(repair.tree.entries.size).toBe(observed.entries.size);
        const receipt = yield* verifySettingsAcceptance(
          repair.writer(),
          request(),
        );
        expect(storage.values.get(key)).toBe(marker);
        expect(storage.values.size).toBe(rewind ? 4 : 3);
        expect(project.history()[3]?.tree).toEqual(observed);
        expect(receipt.base).toBe(observed.revision);
        expect(receipt.proposal.acceptedHead).toBe(accepted.head);
        expect((yield* acceptedSettings(original, request())).head).toBe(
          receipt.head,
        );
      }
    }),
  ));

test("the project survives a failed first intake without releasing or reserving its fence again", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* openProject();
      const { storage } = project;
      const start = yield* localSnapshot(project);
      const key = configKey(start.policy, start.source.scope);
      const marker = storage.values.get(key);
      expect(marker).toBeDefined();
      const invalid = yield* Effect.flip(project.next(yaml + "\nowner: me"));
      if (!("phase" in invalid))
        return yield* Effect.die("Expected invalid YAML");
      expect(invalid.phase).toBe("arguments");
      expect(project.current()).toEqual(start);
      expect(storage.values.size).toBe(1);
      expect(storage.values.get(key)).toBe(marker);
      const gateway = projectConfig(storage.env.STORE, yield* signed(owner));
      expect((yield* Effect.flip(gateway.get({}))).status).toBe(409);
      // A second attempt records approval but adds an unrelated file.
      const refused = yield* Effect.flip(project.next(yaml, "addition"));
      if (!("phase" in refused))
        return yield* Effect.die("Expected a candidate tree refusal");
      expect(refused.phase).toBe("tree");
      expect(project.current()).toEqual(start);
      expect(storage.values.size).toBe(2);
      const failed = [...storage.values].find(([name]) => name !== key);
      if (!failed) return yield* Effect.die("Missing failed Change");
      const [name, bytes] = failed;
      const {
        snapshot: { change },
      } = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ snapshot: SyncChange })),
      )(bytes);
      const patch = yield* project.next(yaml);
      const previous = change.candidates[0];
      if (!previous) return yield* Effect.die("Missing refused candidate");
      expect(patch.tree.revision).not.toBe(previous.revision);
      expect(storage.values.get(name)).toBe(bytes);
      expect(storage.values.size).toBe(3);
      expect(() => patch.writer(start)).toThrow("already initialized");
      const receipt = yield* verifySettingsAcceptance(
        patch.writer(),
        request(),
      );
      expect((yield* acceptedSettings(project, request())).head).toBe(
        receipt.head,
      );
      expect(storage.values.get(key)).toBe(marker);
    }),
  ));

test("a failed no-op replacement retains its journal and a corrected child gets a fresh review", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { project, first, accepted } = yield* reviewed();
      const { values } = project.storage;
      const key = configKey(yield* signed(owner), accepted.source.scope);
      const marker = values.get(key);
      const text = yaml.replace("expected: 0", "expected: 1");
      const tree = gitMove(
        yield* localSnapshot(project),
        "c".repeat(40),
        text,
        "normal",
        first.tree,
      ).next;
      yield* first.advanceRef(tree);
      const before = yield* localSnapshot(project);
      const priorKeys = new Set(values.keys());
      const refused = yield* Effect.flip(project.next(text));
      if (!("phase" in refused))
        return yield* Effect.die("Expected identical file refusal");
      expect(refused.phase).toBe("tree");
      expect(project.current()).toEqual(before);
      const journal = [...values].find(([name]) => !priorKeys.has(name));
      if (!journal) return yield* Effect.die("Missing failed Change");
      const [name, bytes] = journal;
      const {
        snapshot: { change },
      } = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ snapshot: SyncChange })),
      )(bytes);
      const replacement = yield* project.next(text + "\n");
      const receipt = yield* verifySettingsAcceptance(
        replacement.writer(),
        request(),
      );
      expect(receipt.pin.changeId).not.toBe(change.changeId);
      expect(receipt.pin.source?.ref).not.toBe(
        change.candidates[0]?.source?.ref,
      );
      expect(receipt.base).toBe(tree.revision);
      expect(receipt.proposal.acceptedHead).toBe(accepted.head);
      expect((yield* acceptedSettings(project, request())).head).toBe(
        receipt.head,
      );
      expect(values.get(name)).toBe(bytes);
      expect(values.get(key)).toBe(marker);
    }),
  ));

test("an independently reviewed child overtakes a pending move after its candidate disappears", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const old = first.writer();
      yield* first.cleanup;
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(old, request()))).phase,
      ).toBe("conflict");
      const child = yield* project.next(yaml + "\n");
      const history = project.history();
      const refused = yield* Effect.flip(first.refresh(access));
      if (!("phase" in refused))
        return yield* Effect.die("Expected a stale handle");
      expect(refused.phase).toBe("conflict");
      expect(project.history()).toEqual(history);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(old, request()))).phase,
      ).toBe("conflict");
      const receipt = yield* verifySettingsAcceptance(
        child.writer(),
        request(),
      );
      expect(receipt.base).toBe(first.incoming.head);
      const saved = yield* localSnapshot(old);
      expect(saved.settled).toEqual([first.incoming.head, receipt.head]);
      const retained = project.history();
      expect(retained[1]?.archive.incoming).toEqual(first.incoming);
      expect(retained[1]?.tree).toEqual(first.tree);
      expect(retained[2]?.archive.incoming).toEqual(child.incoming);
      expect(saved.rejected).toEqual([]);
      expect(saved.accepted).toEqual(receipt);
    }),
  ));

test("a changed policy requires a fresh comparison before deciding the pending move", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const current = first.writer();
      const policy = {
        ...access,
        members: access.members.filter((m) => m.principal !== "user:reviewer"),
      };
      yield* project.setPolicy(policy);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(current, request())))
          .phase,
      ).toBe("conflict");
      expect((yield* localSnapshot(project)).rejected).toEqual([]);
      const fresh = yield* first.refresh(policy);
      expect(fresh.incoming.review.candidates[0].approvalStatus).toBe(
        "revoked",
      );
      expect(
        (yield* Effect.flip(
          verifySettingsAcceptance(fresh.writer(), request()),
        )).phase,
      ).toBe("evidence");
      expect((yield* localSnapshot(project)).rejected).toEqual([
        first.incoming.head,
      ]);
    }),
  ));

test("read-only and revoked authors cannot remove a pending candidate before access is restored", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* openProject();
      for (const viewer of [false, true]) {
        const patch = yield* project.next(
          viewer ? yaml.replace("expected: 0", "expected: 1") + "\n" : yaml,
        );
        const before = new Map(project.storage.values);
        const members = access.members.filter(
          (m) => m.principal !== "user:owner",
        );
        if (viewer) members.push({ principal: "user:owner", team: "review" });
        const policy = { ...access, members };
        yield* project.setPolicy(policy);
        if (viewer) {
          const view = yield* patch.refresh(policy);
          expect(view.incoming.review.settings?.canReport).toBe(false);
        }
        const refused = yield* Effect.flip(patch.cleanup);
        if (!("status" in refused))
          return yield* Effect.die("Expected permission refusal");
        expect(refused.status).toBe(403);
        expect(project.storage.values).toEqual(before);
        yield* project.setPolicy(access);
        const current = yield* patch.refresh(access);
        const receipt = yield* verifySettingsAcceptance(
          current.writer(),
          request(),
        );
        expect(receipt.head).toBe(patch.incoming.head);
        yield* patch.cleanup;
      }
    }),
  ));

test("cleanup refuses a recreated candidate even at the original commit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* openProject();
      const patch = yield* project.next(yaml);
      const before = new Map(project.storage.values);
      patch.changeCandidate(null);
      patch.changeCandidate(patch.incoming.head);
      const refused = yield* Effect.flip(patch.cleanup);
      if (!("phase" in refused))
        return yield* Effect.die("Expected a candidate conflict");
      expect(refused.phase).toBe("conflict");
      expect(project.storage.values).toEqual(before);
    }),
  ));

test("restoring a pending move or losing a rejection cannot reopen a closed settings decision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { project, accepted } = yield* reviewed();
      const text = yaml.replace("expected: 0", "expected: 1");
      const second = yield* project.next(
        text.replace("warningHours: 4", "warningHours: 8"),
      );
      const actor = request(second.authorToken);
      const writer = second.writer();
      const pending = yield* localSnapshot(writer);
      const early = writer.retained();
      yield* second.locks({ ...state.locked, warningHours: true });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(loseReply(writer), actor)))
          .phase,
      ).toBe("store");
      yield* second.locks(state.locked);
      const closed = yield* localSnapshot(writer);
      expect(closed.rejected).toEqual([second.incoming.head]);
      expect(closed.accepted).toEqual(accepted);
      const archive = writer.retained();
      for (const [restored, copy] of [
        [pending, early],
        [pending, archive],
        [{ ...closed, rejected: [] }, archive],
      ] as const) {
        project.restoreSnapshot(restored, copy);
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(writer, actor))).phase,
        ).toBe("store");
        expect(
          (yield* Effect.flip(acceptedSettings(writer, actor))).phase,
        ).toBe("store");
        expect(
          (yield* Effect.flip(proposeSettings(writer, actor, text))).phase,
        ).toBe("store");
        expect(yield* localSnapshot(writer)).toEqual(restored);
        const before = new Map(project.storage.values);
        const blocked = yield* Effect.flip(project.next(text));
        if (!("phase" in blocked))
          return yield* Effect.die("Expected a closed project");
        expect(blocked.phase).toBe("conflict");
        expect(project.storage.values).toEqual(before);
      }
      const entry = project.history().at(-1);
      if (!entry?.tree) return yield* Effect.die("Missing operator history");
      const policy = yield* Schema.decodeEffect(Policy)(access);
      project.restoreSnapshot(
        {
          ...Struct.omit(entry.archive, ["version", "issuer", "audience"]),
          owner: "git",
          policy,
          locked: state.locked,
        },
        entry.archive,
        entry.tree,
      );
      expect(yield* localSnapshot(writer)).toEqual(closed);
      const repair = yield* project.next(text);
      const fixed = yield* verifySettingsAcceptance(repair.writer(), actor);
      expect(fixed.proposal.afterRejection).toBe(second.incoming.head);
      expect((yield* acceptedSettings(writer, actor)).head).toBe(fixed.head);
      const latest = yield* localSnapshot(writer);
      expect(latest.rejected).toEqual(closed.rejected);
      project.restoreSnapshot({ ...latest, rejected: [] });
      expect((yield* Effect.flip(acceptedSettings(writer, actor))).phase).toBe(
        "store",
      );
    }),
  ));

test("the archive is scoped to the Access application, project and latest protected tip", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { project, accepted, original } = yield* reviewed();
      const saved = original.retained();
      if (!saved) return yield* Effect.die("Missing settings archive");
      const codec = Schema.fromJsonString(GitSettingsArchive);
      const restored = yield* Schema.decodeEffect(codec)(
        yield* Schema.encodeEffect(codec)(saved),
      );
      const { source } = restored;
      const scope = { ...source.scope, projectId: "other" };
      for (const archive of [
        accepted,
        { ...restored, version: 2 },
        { ...restored, issuer: "https://other.cloudflareaccess.com" },
        { ...restored, audience: "f".repeat(64) },
        { ...restored, source: { ...source, scope } },
        { ...restored, source: { ...source, ref: "refs/heads/other" } },
        { ...restored, refGeneration: 2 },
      ]) {
        const reader = { ...original, retained: () => archive };
        expect(
          (yield* Effect.flip(acceptedSettings(reader, request()))).phase,
        ).toBe("store");
      }
      const reader = { ...original, retained: () => restored };
      expect((yield* acceptedSettings(reader, request())).head).toBe(
        accepted.head,
      );
      const text = yaml.replace("expected: 0", "expected: 1") + "\n";
      const move = yield* project.next(text);
      const latest = move.writer();
      expect(latest.retained()?.accepted).toEqual(accepted);
      expect(latest.retained()?.settled).toEqual(restored.settled);
      expect(
        (yield* Effect.flip(proposeSettings(reader, request(), text))).phase,
      ).toBe("store");
      expect((yield* proposeSettings(latest, request(), text)).base).toBe(
        move.incoming.head,
      );
    }),
  ));

test("a restore cannot replace a pending approval or undo a current lock or grant change", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const writer = first.writer();
      const pending = yield* localSnapshot(writer);
      const { incoming } = first;
      for (const altered of [
        { ...incoming, yaml: yaml + "\n" },
        {
          ...incoming,
          review: { ...incoming.review, reportedBy: incoming.proposal.author },
        },
      ]) {
        project.restoreSnapshot({ ...pending, incoming: altered });
        expect(
          (yield* Effect.flip(proposeSettings(writer, request(), yaml))).phase,
        ).toBe("store");
      }
      project.restoreSnapshot(pending);
      yield* first.locks({ guidance: false, warningHours: true });
      yield* project.setPolicy({
        ...access,
        members: access.members.filter((m) => m.principal !== "user:reviewer"),
      });
      const live = yield* localSnapshot(writer);
      project.restoreSnapshot(pending);
      expect(
        (yield* Effect.flip(proposeSettings(writer, request(), yaml))).phase,
      ).toBe("store");
      project.restoreSnapshot(live);
      const restored = yield* localSnapshot(writer);
      expect(restored.locked.warningHours).toBe(true);
      expect(restored.policy.members).toHaveLength(access.members.length - 1);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(writer, request()))).phase,
      ).toBe("conflict");
      yield* project.setPolicy(access);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(writer, request()))).phase,
      ).toBe("evidence");
      expect((yield* localSnapshot(writer)).rejected).toEqual([incoming.head]);
    }),
  ));

test("live grant and lock divergence each stop reads and commits during verification", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const change of ["policy", "lock"]) {
        const project = yield* openProject();
        const first = yield* project.next(yaml);
        const writer = first.writer();
        const before = project.history();
        const pending = yield* localSnapshot(writer);
        const diverge = Effect.gen(function* () {
          if (change === "policy")
            yield* project.setPolicy({
              ...access,
              members: access.members.filter(
                (m) => m.principal !== "user:reviewer",
              ),
            });
          else yield* first.locks({ ...state.locked, warningHours: true });
          project.restoreSnapshot(pending);
        });
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(
            Effect.tap(() => diverge.pipe(Effect.orDie)),
          );
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance({ ...writer, verify }, request()),
          )).phase,
        ).toBe("conflict");
        expect(
          (yield* Effect.flip(proposeSettings(writer, request(), yaml))).phase,
        ).toBe("store");
        expect(project.history()).toEqual(before);
      }
    }),
  ));

test("a decision must append one closure and retain its matching archive", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { project } = yield* reviewed();
      const second = yield* project.next(
        yaml.replace("expected: 0", "expected: 1"),
      );
      const writer = second.writer();
      const actor = request(second.authorToken);
      const before = project.history();
      for (const fault of ["drop", "mismatch"]) {
        const recordIfCurrent: typeof writer.recordIfCurrent = (
          review,
          expected,
          { next, archive, sessionActive, by },
        ) => {
          const truncated = { ...next, settled: [next.head] };
          return writer.recordIfCurrent(review, expected, {
            next: fault === "drop" ? truncated : next,
            archive:
              fault === "drop"
                ? settingsArchive(truncated)
                : { ...archive, rejected: [next.head] },
            sessionActive,
            by,
          });
        };
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance({ ...writer, recordIfCurrent }, actor),
          )).phase,
        ).toBe("conflict");
        expect(project.history()).toEqual(before);
      }
      yield* verifySettingsAcceptance(writer, actor);
      expect(project.history()).toHaveLength(before.length + 1);
    }),
  ));

test("a fresh comparison beside a stale pending review cannot authorise the stale receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { review, writer } = yield* first.retireOther;
      const live = writer();
      const before = project.history();
      expect(review.sequence).toBeGreaterThan(first.incoming.review.sequence);
      const recordIfCurrent: typeof live.recordIfCurrent = (
        _,
        expected,
        decision,
      ) => live.recordIfCurrent(review, expected, decision);
      expect(
        (yield* Effect.flip(
          verifySettingsAcceptance({ ...live, recordIfCurrent }, request()),
        )).phase,
      ).toBe("conflict");
      expect(project.history()).toEqual(before);
      const refreshed = yield* first.refresh(access);
      const receipt = yield* verifySettingsAcceptance(
        refreshed.writer(),
        request(),
      );
      expect(receipt.review).toEqual(refreshed.incoming.review);
    }),
  ));

test("a missing or altered local tree stops reads even with the current archive", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { project, original, first, accepted } = yield* reviewed();
      const snapshot = yield* localSnapshot(original);
      const history = project.history();
      const saved = original.retained();
      const altered = gitMove(
        snapshot,
        accepted.head,
        yaml + "\n",
        "normal",
        first.tree,
      ).next;
      expect(altered.entries.size).toBe(first.tree.entries.size);
      for (const tree of [
        null,
        { ...first.tree, revision: accepted.base },
        altered,
      ]) {
        project.restoreSnapshot(snapshot, saved, tree);
        expect(
          (yield* Effect.flip(acceptedSettings(original, request()))).phase,
        ).toBe("store");
        expect(project.history()).toEqual(history);
      }
      project.restoreSnapshot(snapshot, saved, first.tree);
      expect((yield* acceptedSettings(original, request())).head).toBe(
        accepted.head,
      );
    }),
  ));

test("restoring the pending backup and tree cannot undo a later acceptance or move", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const outcome of ["accepted", "overtaken", "undecidable"]) {
        const project = yield* openProject();
        const first = yield* project.next(yaml);
        const writer = first.writer();
        const pending = yield* localSnapshot(writer);
        const backup = writer.retained();
        if (outcome === "accepted")
          yield* verifySettingsAcceptance(writer, request());
        else if (outcome === "overtaken") yield* project.next(yaml + "\n");
        else
          yield* first.advanceRef(
            gitMove(pending, "c".repeat(40), yaml, "addition", first.tree).next,
          );
        const history = project.history();
        project.restoreSnapshot(pending, backup, first.tree);
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(writer, request())))
            .phase,
        ).toBe("store");
        expect(project.history()).toEqual(history);
      }
    }),
  ));

test("losing the local marker never creates a second settings owner", () =>
  Effect.gen(function* () {
    const { project, accepted } = yield* reviewed();
    const key = configKey(yield* signed(owner), accepted.source.scope);
    const before = project.history();
    project.storage.values.delete(key);
    const result = yield* Effect.result(openProject(project.storage));
    expect(
      result._tag === "Failure" &&
        "phase" in result.failure &&
        result.failure.phase,
    ).toBe("conflict");
    expect(project.storage.values.has(key)).toBe(false);
    expect(project.history()).toEqual(before);
  }).pipe(Effect.runPromise));

test("standalone initialization preserves the original review until a recorded refresh", () =>
  Effect.gen(function* () {
    const { incoming, retireOther, refresh } = yield* submitted();
    const { review, writer } = yield* retireOther;
    const pending = writer({ ...firstMove, incoming });
    expect(review.sequence).toBeGreaterThan(incoming.review.sequence);
    expect(pending.retained()?.incoming?.review).toEqual(incoming.review);
    const current = yield* refresh(access);
    expect(current.writer().retained()?.incoming?.review).toEqual(review);
  }).pipe(Effect.runPromise));

test("marker loss cannot admit an older gateway plan or advertise a free slot", () =>
  Effect.gen(function* () {
    const storage = fixture();
    const actor = yield* signed(owner);
    const gateway = projectConfig(storage.env.STORE, actor);
    const patch = yield* proposeSettings(host(state), request(), yaml);
    const { apply } = yield* gateway.plan(patch.next);
    const project = yield* openProject(storage);
    const key = configKey(actor, patch.current.scope);
    storage.values.delete(key);
    expect((yield* Effect.flip(gateway.apply(apply))).status).toBe(409);
    expect((yield* Effect.flip(gateway.get({}))).status).toBe(409);
    expect(storage.values.has(key)).toBe(false);
    expect(project.current()).toBeUndefined();
  }).pipe(Effect.runPromise));

test("a caller cannot replace the original comparison before writer setup", () =>
  Effect.gen(function* () {
    const { incoming, writer } = yield* submitted();
    const original = structuredClone(incoming.review);
    Object.assign(incoming.review, { reportedBy: incoming.proposal.author });
    expect(incoming.review).not.toEqual(original);
    const pending = writer({ ...firstMove, incoming });
    expect(pending.retained()?.incoming?.review).toEqual(original);
    expect(
      (yield* Effect.flip(verifySettingsAcceptance(pending, request()))).phase,
    ).toBe("store");
  }).pipe(Effect.runPromise));

test("a late approval never replaces the comparison captured before it", () =>
  Effect.gen(function* () {
    const { incoming, writer, history } = yield* submitted(
      yaml,
      state,
      "late-approval",
    );
    writer({ ...firstMove, incoming });
    const original = history().at(-1);
    expect(original?.comparison?.sequence).toBe(incoming.sequenceAtMove);
    expect(original?.comparison?.candidates[0].approval).toBeNull();
    expect(original?.observed?.approvalSequence).toBeNull();
    expect(incoming.review.sequence).toBeGreaterThan(incoming.sequenceAtMove);
  }).pipe(Effect.runPromise));

test("an operator can revoke a review and tighten a lock while the projection is damaged", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const writer = first.writer();
    const pending = yield* localSnapshot(writer);
    project.restoreSnapshot(pending, null);
    const policy = yield* Schema.decodeEffect(Policy)({
      ...access,
      members: access.members.filter((m) => m.principal !== "user:reviewer"),
    });
    const locked = { ...pending.locked, warningHours: true };
    yield* project.setPolicy(policy);
    yield* first.locks(locked);
    const archived = settingsArchive(pending);
    project.restoreSnapshot(pending, archived);
    expect(project.current()).toBeUndefined();
    project.restoreSnapshot({ ...pending, policy }, archived);
    expect(project.current()).toBeUndefined();
    project.restoreSnapshot({ ...pending, policy, locked }, archived);
    expect((yield* localSnapshot(writer)).locked).toEqual(locked);
    expect(
      (yield* Effect.flip(verifySettingsAcceptance(writer, request()))).phase,
    ).toBe("conflict");
  }).pipe(Effect.runPromise));

test.each(["policy", "lock"])(
  "a truncated local tree cannot prevent an independent operator %s change",
  (control) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const pending = yield* localSnapshot(project);
      const archive = project.retained();
      const before = project.history();
      const damaged = { ...first.tree };
      expect(Reflect.deleteProperty(damaged, "entries")).toBe(true);
      project.restoreSnapshot(pending, archive, damaged);
      const policy = {
        ...pending.policy,
        members: pending.policy.members.filter(
          (m) => m.principal !== "user:reviewer",
        ),
      };
      const locked = { ...pending.locked, warningHours: true };
      if (control === "policy") yield* project.setPolicy(policy);
      else yield* first.locks(locked);
      expect(project.current()).toBeUndefined();
      expect(yield* Effect.flip(project.next(yaml))).toMatchObject({
        phase: "conflict",
      });
      project.restoreSnapshot(pending, archive, first.tree);
      expect(project.current()).toBeUndefined();
      const updated = control === "policy" ? { policy } : { locked };
      project.restoreSnapshot({ ...pending, ...updated }, archive, first.tree);
      expect(project.current()).toEqual({ ...pending, ...updated });
      expect(project.history()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test("a stale standalone projection cannot unlock a protected edit", () =>
  Effect.gen(function* () {
    const { incoming, locks, writer } = yield* submitted();
    yield* locks({ ...state.locked, warningHours: true });
    const pending = writer({ ...firstMove, incoming });
    expect(
      (yield* Effect.flip(verifySettingsAcceptance(pending, request()))).phase,
    ).toBe("store");
    expect(pending.current()).toBeUndefined();
  }).pipe(Effect.runPromise));

test("a shared project preserves undecidable evidence before a late approval", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const patch = yield* project.next(yaml, "late-approval");
    const original = project.history().at(-1);
    expect(original?.observed?.approvalSequence).toBeNull();
    expect(original?.comparison?.sequence).toBe(patch.incoming.sequenceAtMove);
    expect(original?.comparison?.candidates[0].approval).toBeNull();
    expect(original?.archive.incoming).toBeUndefined();
    expect((yield* localSnapshot(patch.writer())).incoming).toBeUndefined();
  }).pipe(Effect.runPromise));

test("a pending seed requires the observed settings blob even before acceptance", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const { incoming } = yield* project.next(yaml);
    const pending = yield* localSnapshot(project);
    const storage = fixture();
    const restore = (proof = project.recovery()) =>
      openProject(storage, pending, project.retained, proof);
    for (const tree of [
      initialTree(pending),
      gitMove(state, incoming.head, yaml + "\n\n", "normal").next,
    ]) {
      expect(
        yield* Effect.flip(
          submitted(yaml + "\n", pending, "normal", tree, {
            retained: project.retained,
          }),
        ),
      ).toMatchObject({ phase: "tree" });
      const damaged = project.recovery();
      const last = damaged.history.at(-1);
      if (!last) return yield* Effect.die("Missing protected move");
      Object.assign(last, { tree });
      expect(yield* Effect.flip(restore(damaged))).toMatchObject({
        phase: "tree",
      });
      expect(storage.values.size).toBe(0);
    }
    const restored = yield* restore();
    const key = configKey(yield* signed(owner), pending.source.scope);
    const marker = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(GitConfigFence),
    )(storage.values.get(key));
    expect(marker).toEqual({ key, owner: "git" });
    expect(restored.history()).toEqual(project.history());
    expect(restored.current()).toEqual(pending);
    expect((yield* localSnapshot(restored)).incoming).toEqual(incoming);
    const next = yield* restored.next(yaml + "\n");
    expect(next.incoming.base).toBe(incoming.head);
    expect((yield* localSnapshot(restored)).incoming).toEqual(next.incoming);
    expect(
      (yield* verifySettingsAcceptance(next.writer(), request())).head,
    ).toBe(next.incoming.head);
  }).pipe(Effect.runPromise));
