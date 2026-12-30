import { expect, test } from "bun:test";

import { Effect, Schema, Struct } from "effect";

import {
  GitSettingsSnapshot,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { projectConfig } from "../src/hosts/project-config.ts";
import { ChangeScope, GitRef } from "../src/preview-plan/index.ts";
import {
  access,
  gitMove,
  initialized,
  localSnapshot,
  reviewed,
  openProject,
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
import { fixture, owner } from "./site-fixture.ts";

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
    const { accepted, retained } = yield* reviewed();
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
    const project = yield* openProject(storage, current, retained);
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
