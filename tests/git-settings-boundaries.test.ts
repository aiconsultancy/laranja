import { expect, test } from "bun:test";

import { Effect, Schema, Struct } from "effect";

import { coordinateSettingsChange } from "../src/hosts/change-coordinator.ts";
import {
  acceptedSettings,
  checkSettingsSeed,
  continuesSettingsReview,
  GitSettingsSnapshot,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { Comparison, SyncChange } from "../src/hosts/hosted-change.ts";
import { projectConfig } from "../src/hosts/project-config.ts";
import { ChangeScope, GitRef, Revision } from "../src/preview-plan/index.ts";
import {
  access,
  firstMove,
  gitMove,
  host,
  initialized,
  localSnapshot,
  reviewed,
  openProject,
  observeFromCheckpoint,
  request,
  retain,
  signed,
  state,
  submitted,
  yaml,
} from "./git-settings-fixture.ts";
import {
  candidateRef,
  initialTree,
  type GitTree,
} from "./git-settings-tree.ts";
import { fixture, owner, sign } from "./site-fixture.ts";

const scope = Schema.decodeSync(ChangeScope)(access.changeScope);
const sibling = Schema.decodeSync(ChangeScope)({
  ...access.changeScope,
  projectId: "other",
});

test.each([
  ["missing", Struct.omit(access, ["changeScope"])],
  ["project", { ...access, changeScope: sibling }],
  [
    "organisation",
    {
      ...access,
      changeScope: { ...access.changeScope, organizationId: "other" },
    },
  ],
] as const)(
  "a policy scope mismatch (%s) cannot take or replace ownership",
  (_, policy) =>
    Effect.gen(function* () {
      const storage = fixture();
      const refused = yield* Effect.flip(
        openProject(storage, { ...state, policy }),
      );
      expect(refused).toMatchObject({ phase: "conflict" });
      expect(storage.values.size).toBe(0);
      const actor = yield* signed(owner);
      expect(
        (yield* projectConfig(storage.env.STORE, actor).get({})).scope,
      ).toEqual(scope);

      const project = yield* openProject(storage);
      const before = yield* localSnapshot(project);
      expect(yield* Effect.flip(project.setPolicy(policy))).toMatchObject({
        phase: "conflict",
      });
      expect(project.current()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test.each([
  ["symbolic ref", { source: { ...state.source, ref: "HEAD" } }, "conflict"],
  [
    "provider",
    { source: { ...state.source, provider: "local-git" } },
    "conflict",
  ],
  [
    "connection",
    { source: { ...state.source, connectionId: "alias" } },
    "conflict",
  ],
  [
    "repository",
    { source: { ...state.source, repositoryId: "0123" } },
    "conflict",
  ],
  [
    "issuer",
    { policy: { ...access, issuer: "https://other.cloudflareaccess.com" } },
    "conflict",
  ],
  ["audience", { policy: { ...access, audience: "b".repeat(64) } }, "conflict"],
  [
    "exhausted revision",
    {
      prior: {
        ...state.prior,
        origin: "project",
        revision: Number.MAX_SAFE_INTEGER,
      },
    },
    "conflict",
  ],
  ["orphan rejection", { rejected: [initialized.head] }, "store"],
  ["extra settlement", { settled: [initialized.head] }, "store"],
  ["missing receipt", initialized, "store"],
  ["no-op first move", { refGeneration: 1, settled: [state.base] }, "store"],
  [
    "rejected no-op first move",
    {
      refGeneration: 1,
      settled: [state.base],
      rejected: [state.base],
    },
    "store",
  ],
] as const)(
  "a matching archive cannot reserve an invalid seed (%s)",
  (_, change, phase) =>
    Effect.gen(function* () {
      const current = { ...state, ...change };
      const storage = fixture();
      expect(
        yield* Effect.flip(openProject(storage, current, retain(current))),
      ).toMatchObject({ phase });
      expect(storage.values.size).toBe(0);
      const project = yield* openProject(storage);
      expect(project.current()).toEqual(state);
    }).pipe(Effect.runPromise),
);

test("a failed receipt check leaves the same store available for a verified restart", () =>
  Effect.gen(function* () {
    const { accepted, retained, project: original } = yield* reviewed();
    const storage = fixture();
    const current = { ...initialized, accepted };
    for (const [change, phase] of [
      [{ acceptedHead: null }, "store"],
      [{ settled: [accepted.base] }, "store"],
      [{ rejected: [accepted.head] }, "store"],
      [{ accepted: { ...accepted, yaml: accepted.yaml + "\n" } }, "conflict"],
      [
        {
          accepted: {
            ...accepted,
            review: { ...accepted.review, history: [] },
          },
        },
        "evidence",
      ],
    ] as const) {
      const damaged = { ...current, ...change };
      expect(
        yield* Effect.flip(openProject(storage, damaged, retain(damaged))),
      ).toMatchObject({ phase });
      expect(storage.values.size).toBe(0);
    }
    const history = original.recovery();
    const project = yield* openProject(storage, current, retained, history);
    const child = yield* project.next(
      yaml.replace("expected: 0", "expected: 1") + "\n",
    );
    const receipt = yield* verifySettingsAcceptance(child.writer(), request());
    expect(receipt.base).toBe(accepted.head);
    expect(Number(receipt.refGeneration)).toBe(2);
  }).pipe(Effect.runPromise));

test("a restored scope mismatch stops intake until the exact project returns", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const before = yield* localSnapshot(project);
    const previous = new Map(project.storage.values);
    for (const change of [
      { source: { ...state.source, scope: sibling } },
      { prior: { ...state.prior, scope: sibling } },
      { policy: { ...access, changeScope: sibling } },
    ]) {
      const broken = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)({
        ...before,
        ...change,
      });
      project.restoreSnapshot(broken);
      expect(project.current()).toBeUndefined();
      expect(yield* Effect.flip(project.next(yaml))).toMatchObject({
        phase: "conflict",
      });
      expect(project.storage.values).toEqual(previous);
    }
    project.restoreSnapshot(before);
    expect(project.current()).toEqual(before);
  }).pipe(Effect.runPromise));

test("an unrelated prior cannot reserve a project even with a matching archive", () =>
  Effect.gen(function* () {
    const storage = fixture();
    const current = { ...state, prior: { ...state.prior, scope: sibling } };
    expect(
      yield* Effect.flip(openProject(storage, current, retain(current))),
    ).toMatchObject({ phase: "conflict" });
    expect(storage.values.size).toBe(0);
    expect((yield* openProject(storage)).current()).toEqual(state);
  }).pipe(Effect.runPromise));

test("a second correctly scoped project can sign and review a patch in its own journal", () =>
  Effect.gen(function* () {
    const storage = fixture();
    const original = yield* openProject(storage);
    const current = {
      ...state,
      policy: { ...access, changeScope: sibling },
      prior: { ...state.prior, scope: sibling },
      source: { ...state.source, scope: sibling },
    };
    const project = yield* openProject(storage, current, retain(current));
    const patch = yield* project.next(
      yaml.replace('projectId: "shop"', 'projectId: "other"'),
    );
    const receipt = yield* verifySettingsAcceptance(patch.writer(), request());
    expect(receipt.review.scope).toEqual(sibling);
    expect(
      receipt.review.candidates.map((row) => row.pin.source?.scope),
    ).toEqual([sibling, sibling]);
    expect(original.current()).toEqual(state);
  }).pipe(Effect.runPromise));

function damagedTrees(tree: GitTree) {
  const missing = { ...tree };
  expect(Reflect.deleteProperty(missing, "entries")).toBe(true);
  const malformed = (field: string, value: unknown) => {
    const copy = { ...tree };
    Object.assign(copy, { [field]: value });
    return copy;
  };
  return [
    missing,
    malformed("entries", []),
    malformed("entries", new Map([["empty", () => "invalid"]])),
    malformed("revision", "invalid"),
    malformed("entries", new Map([["a/b", "100644 blob " + "c".repeat(40)]])),
    malformed("entries", new Map([["empty", "040000 tree short"]])),
    malformed("entries", new Map([["README.md", "100644 blob short"]])),
  ];
}

test("a malformed or unrelated parent tree cannot seed operator history", () =>
  Effect.gen(function* () {
    const initial = initialTree(state);
    const unrelated = gitMove(state, "c".repeat(40), yaml, "normal").next;
    for (const tree of [...damagedTrees(initial), unrelated]) {
      expect(
        yield* Effect.flip(submitted(yaml, state, "normal", tree)),
      ).toMatchObject({ phase: "tree" });
    }
  }).pipe(Effect.runPromise));

test("the parent tree of an accepted tip must include the exact accepted settings blob", () =>
  Effect.gen(function* () {
    const { accepted, retained } = yield* reviewed();
    const current = { ...initialized, accepted };
    const missing = initialTree({ ...state, head: accepted.head });
    const text = yaml.replace("expected: 0", "expected: 1") + "\n";
    expect(
      yield* Effect.flip(
        submitted(text, current, "normal", missing, { retained }),
      ),
    ).toMatchObject({ phase: "tree" });
  }).pipe(Effect.runPromise));

test("a malformed replacement tree cannot advance the operator record or block recovery", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const pending = yield* localSnapshot(project);
    const before = project.history();
    const tree = gitMove(
      pending,
      "c".repeat(40),
      yaml,
      "addition",
      first.tree,
    ).next;
    const conflictingRewind = { ...tree, revision: first.incoming.base };
    for (const broken of [...damagedTrees(tree), conflictingRewind]) {
      expect(yield* Effect.flip(first.advanceRef(broken))).toMatchObject({
        phase: "tree",
      });
      expect(project.history()).toEqual(before);
      expect(project.current()).toEqual(pending);
    }
    yield* first.advanceRef(tree);
    const repair = yield* project.next(yaml + "\n");
    const receipt = yield* verifySettingsAcceptance(repair.writer(), request());
    expect(receipt.base).toBe(tree.revision);
  }).pipe(Effect.runPromise));

test("a caller cannot mutate the decision owned by a recorder through the receipt", () =>
  Effect.gen(function* () {
    const first = yield* submitted();
    const writer = first.writer();
    let saved: typeof GitSettingsSnapshot.Type | undefined;
    const recordIfCurrent: typeof writer.recordIfCurrent = (
      review,
      snapshot,
      decision,
    ) => {
      saved = decision.next;
      return writer.recordIfCurrent(review, snapshot, decision);
    };
    const receipt = yield* verifySettingsAcceptance(
      { ...writer, recordIfCurrent },
      request(),
    );
    const before = structuredClone(receipt);
    Object.assign(receipt.proposal, { yaml: "mutated by caller" });
    expect(saved?.accepted).toEqual(before);
  }).pipe(Effect.runPromise));

test("the live candidate requires the requested pin even when the comparison is unchanged", () =>
  Effect.gen(function* () {
    const { sync, incoming, cleanup } = yield* submitted();
    const ref = candidateRef(sync, 0);
    const { pin, review } = incoming;
    const other = review.candidates[1]?.pin;
    if (!other || !pin.source)
      return yield* Effect.die("Missing alternative or source");
    expect(ref.matchesRequested(review, pin)).toBe(true);
    for (const requested of [
      other,
      { ...pin, specification: other.specification },
      { ...pin, source: { ...pin.source, ref: GitRef.make("HEAD") } },
      { ...pin, source: incoming.source },
    ]) {
      expect(ref.matches(review)).toBe(true);
      expect(ref.matchesRequested(review, requested)).toBe(false);
      const altered = structuredClone(review);
      Object.assign(altered.candidates[0], { pin: requested });
      expect(ref.matchesRequested(altered, pin)).toBe(false);
    }
    ref.change(null);
    expect(ref.matchesRequested(review, pin)).toBe(false);
    const retired = (yield* cleanup).review;
    expect(ref.matches(retired)).toBe(true);
    expect(ref.matchesRequested(retired, retired.candidates[0].pin)).toBe(
      false,
    );
  }).pipe(Effect.runPromise));

const seed = (snapshot: unknown) =>
  checkSettingsSeed({ snapshot, retained: retain(snapshot)() });

test("a receipt cannot accept a SHA that was already settled before its generation", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    // The first move was undecidable, so replacing it leaves the receipt's
    // parent and previous acceptance intact. Only first occurrence changes.
    yield* project.next(yaml, "late-approval");
    const parent = yield* project.next(yaml + "\n");
    yield* verifySettingsAcceptance(parent.writer(), request());
    const child = yield* project.next(
      yaml.replace("expected: 0", "expected: 1"),
    );
    const receipt = yield* verifySettingsAcceptance(child.writer(), request());
    const valid = yield* localSnapshot(project);
    expect(receipt.proposal.acceptedHead).toBe(parent.incoming.head);
    expect(Number(receipt.refGeneration)).toBe(3);
    const bad = {
      ...valid,
      settled: [receipt.head, receipt.base, receipt.head],
    };
    const storage = fixture();
    expect(
      yield* Effect.flip(openProject(storage, bad, retain(bad))),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    expect(
      yield* Effect.flip(acceptedSettings(host(bad, retain(bad)), request())),
    ).toMatchObject({ phase: "store" });
    const duplicate = {
      ...valid,
      settled: [receipt.base, receipt.base, receipt.head],
    };
    expect(yield* Effect.flip(seed(duplicate))).toMatchObject({
      phase: "store",
    });
    const corrected = yield* openProject(
      storage,
      valid,
      retain(valid),
      project.recovery(),
    );
    expect((yield* acceptedSettings(corrected, request())).head).toBe(
      receipt.head,
    );
  }).pipe(Effect.runPromise));

test("a previous acceptance must appear before the receipt's settlement", () =>
  Effect.gen(function* () {
    const { project, accepted } = yield* reviewed();
    const text = yaml.replace("expected: 0", "expected: 1");
    const intermediate = yield* project.next(text, "late-approval");
    const patch = yield* project.next(text + "\n");
    const receipt = yield* verifySettingsAcceptance(patch.writer(), request());
    const valid = yield* localSnapshot(project);
    expect(receipt.proposal.acceptedHead).toBe(accepted.head);
    expect(receipt.base).toBe(intermediate.incoming.head);
    expect((yield* seed(valid)).snapshot).toEqual(valid);
    const settled = [accepted.base, receipt.base, receipt.head];
    expect(yield* Effect.flip(seed({ ...valid, settled }))).toMatchObject({
      phase: "store",
    });
    // A later appearance cannot establish an earlier approval.
    expect(
      yield* Effect.flip(
        seed({
          ...valid,
          head: accepted.head,
          refGeneration: 4,
          settled: [...settled, accepted.head],
        }),
      ),
    ).toMatchObject({ phase: "store" });
  }).pipe(Effect.runPromise));

test("recovery binds the last rejection before acceptance across later decisions", () =>
  Effect.gen(function* () {
    const { project, accepted } = yield* reviewed();
    const text = yaml.replace("expected: 0", "expected: 1");
    const reject = Effect.fnUntraced(function* (body: string) {
      const patch = yield* project.next(body);
      yield* patch.locks({ ...state.locked, warningHours: true });
      expect(
        yield* Effect.flip(verifySettingsAcceptance(patch.writer(), request())),
      ).toMatchObject({ phase: "evidence" });
      yield* patch.locks(state.locked);
      return patch.incoming.head;
    });
    const first = yield* reject(
      text.replace("warningHours: 4", "warningHours: 7"),
    );
    const second = yield* reject(
      text.replace("warningHours: 4", "warningHours: 8"),
    );
    const gap = yield* project.next(text, "late-approval");
    const repair = yield* project.next(text + "\n");
    const receipt = yield* verifySettingsAcceptance(repair.writer(), request());
    expect(receipt.proposal.afterRejection).toBe(second);
    expect(receipt.base).toBe(gap.incoming.head);
    const restored = yield* localSnapshot(project);
    const storage = fixture();
    const truncated = { ...restored, rejected: [first] };
    expect(
      yield* Effect.flip(openProject(storage, truncated, retain(truncated))),
    ).toMatchObject({ phase: "store" });
    expect(storage.values.size).toBe(0);
    const corrected = yield* openProject(
      storage,
      restored,
      retain(restored),
      project.recovery(),
    );
    expect((yield* acceptedSettings(corrected, request())).head).toBe(
      receipt.head,
    );
    const next = text.replace("expected: 1", "expected: 2");
    const third = yield* reject(
      next.replace("warningHours: 4", "warningHours: 9"),
    );
    const fourth = yield* reject(
      next.replace("warningHours: 4", "warningHours: 10"),
    );
    const later = yield* localSnapshot(project);
    expect((yield* seed(later)).snapshot.rejected).toEqual([
      first,
      second,
      third,
      fourth,
    ]);
    for (const rejected of [
      [first, second, gap.incoming.head, third, fourth],
      [first, second, fourth, third],
      [first, second, third, third, fourth],
      [accepted.head, first, second, third, fourth],
      [first, third, fourth],
    ]) {
      expect(yield* Effect.flip(seed({ ...later, rejected }))).toMatchObject({
        phase: "store",
      });
    }
    const pending = yield* project.next(next + "\n");
    const recovered = yield* verifySettingsAcceptance(
      pending.writer(),
      request(),
    );
    expect(recovered.proposal.afterRejection).toBe(fourth);
    expect(recovered.proposal.acceptedHead).toBe(receipt.head);
  }).pipe(Effect.runPromise));

test("seed validation itself requires matching policy, source and prior scopes", () =>
  Effect.gen(function* () {
    for (const change of [
      { policy: Struct.omit(access, ["changeScope"]) },
      { policy: { ...access, changeScope: sibling } },
      { source: { ...state.source, scope: sibling } },
      { prior: { ...state.prior, scope: sibling } },
    ]) {
      expect(yield* Effect.flip(seed({ ...state, ...change }))).toMatchObject({
        phase: "conflict",
      });
    }
  }).pipe(Effect.runPromise));

test("an incoming seed binds the parent history and all project scopes before review", () =>
  Effect.gen(function* () {
    const trial = yield* submitted();
    const { incoming } = trial;
    const pending = { ...firstMove, incoming };
    expect((yield* seed(pending)).snapshot.incoming).toEqual(incoming);
    const { proposal, pin, review, source } = incoming;
    const revoked = {
      ...pending,
      policy: {
        ...access,
        members: access.members.filter((m) => m.principal !== "user:reviewer"),
      },
      locked: { ...state.locked, warningHours: true },
    };
    expect((yield* seed(revoked)).snapshot.incoming).toEqual(incoming);
    yield* trial.setPolicy(revoked.policy);
    const refreshed = (yield* trial.refresh(revoked.policy)).writer();
    const restored = yield* checkSettingsSeed({
      snapshot: yield* localSnapshot(refreshed),
      retained: refreshed.retained(),
    });
    expect(
      restored.snapshot.incoming?.review.candidates[0].approvalStatus,
    ).toBe("revoked");
    const [row, other] = review.candidates;
    if (!other?.pin.source) return yield* Effect.die("Missing alternative");
    for (const change of [
      { proposal: { ...proposal, afterRejection: incoming.base } },
      { proposal: { ...proposal, acceptedHead: incoming.base } },
      { proposal: { ...proposal, parentGeneration: 1 } },
      { proposal: { ...proposal, base: incoming.head } },
      {
        proposal: {
          ...proposal,
          current: { ...proposal.current, scope: sibling },
        },
      },
      { proposal: { ...proposal, source: { ...source, scope: sibling } } },
      { source: { ...source, scope: sibling } },
      { pin: { ...pin, scope: sibling } },
      { pin: { ...pin, base: incoming.head } },
      { pin: { ...pin, revision: incoming.base } },
      { pin: { ...pin, specification: other.pin.specification } },
      { review: { ...review, scope: sibling } },
      {
        review: {
          ...review,
          candidates: [
            row,
            { ...other, pin: { ...other.pin, scope: sibling } },
          ],
        },
      },
      {
        review: {
          ...review,
          candidates: [
            row,
            {
              ...other,
              pin: {
                ...other.pin,
                source: { ...other.pin.source, scope: sibling },
              },
            },
          ],
        },
      },
    ]) {
      const damaged = { ...pending, incoming: { ...incoming, ...change } };
      expect(yield* Effect.flip(seed(damaged))).toMatchObject({
        phase: "store",
      });
    }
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
    expect(restored.storage).toBe(storage);
    expect(restored.history()).toEqual(project.history());
    expect(restored.current()).toEqual(pending);
    expect((yield* localSnapshot(restored)).incoming).toEqual(incoming);
    const next = yield* restored.next(yaml + "\n");
    expect(next.incoming.base).toBe(incoming.head);
  }).pipe(Effect.runPromise));

test("the observed intake survives a restart even when another Admin's patch was approved", () =>
  Effect.gen(function* () {
    const trial = yield* submitted(yaml, state, "other-intake");
    const writer = trial.writer();
    const snapshot = yield* localSnapshot(writer);
    const retained = writer.retained();
    expect(snapshot.incoming?.proposal.author).not.toBe(
      trial.incoming.proposal.author,
    );
    expect(snapshot.incoming?.pin.specification).toBe(
      trial.incoming.proposal.digest,
    );
    const loaded = yield* checkSettingsSeed({ snapshot, retained });
    const recovered = {
      ...writer,
      current: () => loaded.snapshot,
      retained: () => loaded.retained,
    };
    expect(
      yield* Effect.flip(verifySettingsAcceptance(recovered, request())),
    ).toMatchObject({ phase: "conflict" });
    const closed = yield* localSnapshot(writer);
    expect(closed.rejected).toEqual([snapshot.head]);
    expect(closed.accepted).toBeNull();
    expect(
      (yield* checkSettingsSeed({
        snapshot: closed,
        retained: writer.retained(),
      })).snapshot,
    ).toEqual(closed);
  }).pipe(Effect.runPromise));

test("an inconsistent pending approval cannot reserve the store or survive observation", () =>
  Effect.gen(function* () {
    const trial = yield* submitted(yaml, state, "alternative-first");
    const writer = trial.writer();
    const snapshot = yield* localSnapshot(writer);
    const incoming = snapshot.incoming;
    if (!incoming?.pin.source)
      return yield* Effect.die("Missing pending branch");
    const { pin, review, sequenceAtMove, approvalSequence } = incoming;
    const [row, other] = review.candidates;
    const event = review.history?.[0];
    if (!other || !event || !row.approval)
      return yield* Effect.die("Missing comparison");
    const approval = row.approval;
    expect(sequenceAtMove).toBeGreaterThan(approvalSequence);
    const changed = {
      ...pin,
      source: { ...pin.source, ref: GitRef.make("refs/heads/substitute") },
    };
    const start = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(state);
    const storage = fixture();
    const text = yaml + "\n";
    for (const change of [
      { pin: changed },
      { pin: { ...pin, candidateId: other.pin.candidateId } },
      { pin: { ...pin, generation: pin.generation + 1 } },
      { review: { ...review, candidates: [row, row] } },
      { review: { ...review, history: [] } },
      { review: { ...review, history: [event, event] } },
      { review: { ...review, history: [{ ...event, action: "select" }] } },
      {
        review: {
          ...review,
          history: [event, { ...event, sequence: sequenceAtMove }],
        },
      },
      {
        review: {
          ...review,
          history: [{ ...event, candidateId: other.pin.candidateId }],
        },
      },
      ...[
        { generation: event.generation + 1 },
        { revision: incoming.base },
      ].map((patch) => ({
        review: {
          ...review,
          history: [{ ...event, ...patch }],
          candidates: [{ ...row, approval: { ...approval, ...patch } }, other],
        },
      })),
      {
        review: {
          ...review,
          history: [{ ...event, reason: "Changed after approval" }],
        },
      },
      { approvalSequence: sequenceAtMove },
      { sequenceAtMove: approvalSequence - 1 },
      { sequenceAtMove: review.sequence + 1 },
      { proposal: { ...incoming.proposal, parentGeneration: 1 } },
    ]) {
      const bad = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)({
        ...snapshot,
        incoming: { ...incoming, ...change },
      });
      expect(
        yield* Effect.flip(openProject(storage, bad, retain(bad))),
      ).toMatchObject({ phase: "store" });
      expect(storage.values.size).toBe(0);
      const closed = yield* observeFromCheckpoint(
        start,
        snapshot.head,
        bad.incoming,
      );
      expect(closed).not.toHaveProperty("incoming");
      expect(closed.settled).toEqual([snapshot.head]);
    }
    const next = yield* submitted(text, snapshot, "normal", trial.tree, {
      retained: writer.retained,
    });
    const receipt = yield* verifySettingsAcceptance(next.writer(), request());
    expect(receipt.base).toBe(snapshot.head);
  }).pipe(Effect.runPromise));

test("a refreshed pending comparison can report deletion but cannot replace the original branch", () =>
  Effect.gen(function* () {
    const trial = yield* submitted();
    yield* trial.cleanup;
    const revoked = {
      ...access,
      members: access.members.filter((m) => m.principal !== "user:reviewer"),
    };
    yield* trial.setPolicy(revoked);
    const writer = (yield* trial.refresh(revoked)).writer();
    const snapshot = yield* localSnapshot(writer);
    const incoming = snapshot.incoming;
    if (!incoming?.pin.source) return yield* Effect.die("Missing retained pin");
    const { pin, review } = incoming;
    expect(review.candidates[0].pin.generation).toBeGreaterThan(pin.generation);
    expect(review.candidates[0].available).toBe(false);
    const loaded = yield* checkSettingsSeed({
      snapshot,
      retained: writer.retained(),
    });
    expect(loaded.snapshot.incoming?.pin).toEqual(trial.incoming.pin);
    expect(review.candidates[0].approvalStatus).toBe("stale");
    const start = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(state);
    expect(
      yield* observeFromCheckpoint(start, snapshot.head, incoming),
    ).not.toHaveProperty("incoming");
    for (const change of [
      {
        pin: {
          ...pin,
          source: { ...pin.source, ref: "refs/heads/substitute" },
        },
      },
      { sequenceAtMove: review.sequence },
      {
        review: {
          ...review,
          candidates: [{ ...review.candidates[0], approvalStatus: "current" }],
        },
      },
    ]) {
      expect(
        yield* Effect.flip(
          seed({ ...snapshot, incoming: { ...incoming, ...change } }),
        ),
      ).toMatchObject({ phase: "store" });
    }
  }).pipe(Effect.runPromise));

test("a return from the original commit's parent can retain a pending decision and a rejection", () =>
  Effect.gen(function* () {
    const origin = Revision.make("c".repeat(40));
    const start = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)({
      ...state,
      base: origin,
      head: origin,
    });
    const rewind = yield* observeFromCheckpoint(
      start,
      Revision.make(firstMove.head),
    );
    const trial = yield* submitted(yaml, rewind, "normal", undefined, {
      retained: retain(rewind),
    });
    expect(trial.incoming.head).toBe(origin);
    const writer = trial.writer();
    const snapshot = yield* localSnapshot(writer);
    const pending = yield* checkSettingsSeed({
      snapshot,
      retained: writer.retained(),
    });
    expect(pending.snapshot.incoming).toEqual(trial.incoming);
    yield* trial.locks({ ...state.locked, warningHours: true });
    expect(
      yield* Effect.flip(verifySettingsAcceptance(writer, request())),
    ).toMatchObject({ phase: "evidence" });
    yield* trial.locks(state.locked);
    const closed = yield* localSnapshot(writer);
    expect(closed.rejected).toEqual([origin]);
    expect(closed.settled).toEqual([rewind.head, origin]);
    const next = yield* submitted(yaml + "\n", closed, "normal", trial.tree, {
      retained: writer.retained,
    });
    const receipt = yield* verifySettingsAcceptance(next.writer(), request());
    expect(receipt.base).toBe(origin);
    expect(receipt.proposal.afterRejection).toBe(origin);
  }).pipe(Effect.runPromise));

test("the first receipt keeps the origin identifiable through a rewind and forward recovery", () =>
  Effect.gen(function* () {
    const { first, accepted, project } = yield* reviewed();
    yield* first.advanceRef(initialTree(state));
    const rewind = yield* localSnapshot(project);
    expect((yield* seed(rewind)).snapshot.settled).toEqual([
      accepted.head,
      accepted.base,
    ]);
    expect(
      yield* Effect.flip(seed({ ...rewind, rejected: [accepted.base] })),
    ).toMatchObject({ phase: "store" });
    const patch = yield* project.next(
      yaml.replace("expected: 0", "expected: 1"),
    );
    const damaged = {
      ...rewind,
      accepted: { ...accepted, yaml: accepted.yaml + "\n" },
    };
    for (const incoming of [undefined, patch.incoming]) {
      expect(
        yield* Effect.flip(
          observeFromCheckpoint(damaged, patch.incoming.head, incoming),
        ),
      ).toMatchObject({ phase: "store" });
    }
    const receipt = yield* verifySettingsAcceptance(patch.writer(), request());
    expect(receipt.base).toBe(accepted.base);
    expect(receipt.proposal.acceptedHead).toBe(accepted.head);
    expect(
      (yield* seed(yield* localSnapshot(project))).snapshot.accepted,
    ).toEqual(receipt);
  }).pipe(Effect.runPromise));

test("approvals occupying every sequence after the move leave no room for a candidate report", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { settings } = project.storage;
    const { review } = first.incoming;
    const other = review.candidates[1];
    if (!other) return yield* Effect.die("Missing alternative");
    const reporterToken = yield* Effect.promise(() => sign("reporter"));
    const approveAlternative = Effect.fnUntraced(function* (
      view: typeof review,
      token: string,
    ) {
      return yield* coordinateSettingsChange(
        settings,
        yield* project.signed(token),
        {
          ...first.decision,
          expected: view.sequence,
          review: view.review,
          candidateId: other.pin.candidateId,
        },
      );
    });
    const single = yield* approveAlternative(review, reporterToken);
    yield* project.setPolicy({
      ...access,
      members: access.members.filter((m) => m.principal !== "user:reporter"),
    });
    const repeated = yield* approveAlternative(single, owner);
    yield* project.setPolicy(access);
    const current = yield* first.refresh(access);
    expect(current.incoming.review.sequence).toBe(repeated.sequence);
    const snapshot = yield* localSnapshot(project);
    expect(
      (yield* checkSettingsSeed({ snapshot, retained: project.retained() }))
        .snapshot,
    ).toEqual(snapshot);
    const revision = Revision.make("d".repeat(40));
    first.changeCandidate(revision);
    first.changeCandidate(revision);
    const { sync } = first;
    const report = yield* Schema.decodeEffect(SyncChange)({
      ...sync,
      expected: repeated.sequence,
      change: {
        ...sync.change,
        candidates: sync.change.candidates.map((candidate, index) =>
          index === 0
            ? { ...candidate, revision, generation: candidate.generation + 2 }
            : candidate,
        ),
      },
    });
    yield* coordinateSettingsChange(
      settings,
      yield* project.signed(owner),
      report,
    );
    const moved = yield* first.refresh(access);
    const restored = yield* checkSettingsSeed({
      snapshot: yield* localSnapshot(project),
      retained: project.retained(),
    });
    const [row] = moved.incoming.review.candidates;
    expect(row.available).toBe(true);
    expect(row.approvalStatus).toBe("stale");
    expect(restored.snapshot.incoming?.review.candidates[0].pin.revision).toBe(
      revision,
    );
    // A single report between approvals can account for a generation jump.
    yield* project.setPolicy({
      ...access,
      members: access.members.filter((m) => m.principal !== "user:owner"),
    });
    yield* approveAlternative(moved.incoming.review, reporterToken);
    yield* project.setPolicy(access);
    const later = yield* first.refresh(access);
    const latest = yield* localSnapshot(project);
    expect(
      (yield* checkSettingsSeed({
        snapshot: latest,
        retained: project.retained(),
      })).snapshot,
    ).toEqual(latest);
    expect(later.incoming.review.history?.at(-1)?.sequence).toBe(
      later.incoming.review.sequence,
    );
    const tooLate = {
      ...later.incoming,
      sequenceAtMove: moved.incoming.review.sequence,
    };
    expect(
      yield* Effect.flip(seed({ ...latest, incoming: tooLate })),
    ).toMatchObject({ phase: "store" });
    const newer = yield* Schema.decodeUnknownEffect(Comparison)({
      ...later.incoming.review,
      candidates: later.incoming.review.candidates.map((candidate, index) =>
        index === 0
          ? { ...row, pin: { ...row.pin, generation: row.pin.generation + 1 } }
          : candidate,
      ),
    });
    // A version 1 pair can only see the last comparison. Reconcile
    // against each authenticated predecessor before importing it.
    const pair = yield* seed({
      ...latest,
      incoming: { ...later.incoming, review: newer },
    });
    const comparison = pair.snapshot.incoming?.review;
    if (!comparison) return yield* Effect.die("Missing comparison");
    expect(continuesSettingsReview(moved.incoming, comparison)).toBe(false);
    for (const view of [single, repeated]) {
      const bad = yield* Schema.decodeUnknownEffect(Comparison)({
        ...view,
        candidates: view.candidates.map((candidate, index) =>
          index === 0 ? row : candidate,
        ),
      });
      expect(
        yield* Effect.flip(
          seed({ ...snapshot, incoming: { ...first.incoming, review: bad } }),
        ),
      ).toMatchObject({ phase: "store" });
      expect(continuesSettingsReview(first.incoming, bad)).toBe(false);
    }
    const start = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(state);
    expect(
      yield* observeFromCheckpoint(start, snapshot.head, current.incoming),
    ).not.toHaveProperty("incoming");
  }).pipe(Effect.runPromise));
