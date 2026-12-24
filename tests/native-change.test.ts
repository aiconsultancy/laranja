import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Schema,
} from "effect";

import {
  ArtifactsGitError,
  ArtifactsGitTransport,
} from "../src/hosts/artifacts-git.ts";
import {
  ArtifactsClient,
  ArtifactsRepository,
  ArtifactsRepositoryId,
  ArtifactsTokenId,
} from "../src/hosts/artifacts.ts";
import {
  applyNative,
  NativePlan,
  openNative,
  refreshNative,
} from "../src/hosts/change.ts";
import {
  ChangeActorId,
  currentCandidatePin,
  currentSelection,
  selectCandidate,
  ProposalRevision,
  Revision,
} from "../src/preview-plan/index.ts";

const base = Revision.make("b".repeat(40));
const latest = Revision.make("a".repeat(40));
const proposal = Schema.decodeSync(ProposalRevision)({
  proposal: {
    changeId: "test-welcome",
    version: 1,
    owner: "owner",
    intent: "Improve the welcome page",
    outcome: "Visitors can find the link",
    constraints: [],
    examples: ["Open the welcome page"],
    evidence: ["Check for the link"],
  },
  proposalDigest: "a".repeat(64),
});
const alternative = {
  candidateId: "first",
  contributor: "contributor",
  specification: "Put the link beside the welcome text",
  root: ".",
};
const plan = Schema.decodeSync(NativePlan)({
  scope: { organizationId: "studio", projectId: "welcome" },
  repository: "base-repo",
  base,
  candidates: [alternative, { ...alternative, candidateId: "second" }],
});
const candidate = plan.candidates[0].candidateId;
const grant = {
  id: ArtifactsTokenId.make("a".repeat(16)),
  plaintext: Redacted.make("synthetic-token"),
  expiresAt: "2099-01-01T00:00:00Z",
};

function fixture() {
  const calls: string[] = [];
  const missing = new Set<ArtifactsRepositoryId>();
  const heads = new Map<ArtifactsRepositoryId, typeof Revision.Type>();
  const repo = (name: typeof plan.repository) =>
    Schema.decodeSync(ArtifactsRepository)({
      id: name,
      name,
      remote: `https://${"0".repeat(32)}.artifacts.cloudflare.net/git/test/${name}.git`,
    });
  const layer = Layer.succeed(ArtifactsClient, {
    describe: (name) => Effect.succeed(repo(name)),
    fork: (_origin, name, revision) =>
      Effect.sync(() => {
        calls.push("fork");
        expect(revision).toBe(base);
        return repo(name);
      }),
    head: (repository) =>
      Effect.sync(() =>
        missing.has(repository.id) ? null : (heads.get(repository.id) ?? base),
      ),
    token: (repository, scope) =>
      Effect.sync(() => {
        calls.push("token " + repository.id + " " + scope);
        return grant;
      }),
    revoke: (id) =>
      Effect.sync(() => {
        expect(id).toBe(grant.id);
        calls.push("revoke");
      }),
  });
  return { calls, heads, missing, layer };
}

const select = [
  "select",
  candidate,
  ChangeActorId.make("reviewer"),
  "Prefer this solution",
  "The visitor found the link",
  join(tmpdir(), "laranja-unused-test-export.bundle"),
] as const;

test("native Change refresh reads two fork heads and rejects stale or displaced receipts before a grant", () => {
  const f = fixture();
  return Effect.runPromise(
    Effect.gen(function* () {
      const current = yield* openNative(proposal, plan);
      expect(current.forks).toHaveLength(2);
      const [first, second] = current.forks;
      expect(first.id).not.toBe(second?.id);
      expect(current.change.changeId).toBe(proposal.proposal.changeId);
      f.heads.set(first.id, latest);
      const stale = yield* Effect.flip(applyNative(current, select));
      expect(stale).toMatchObject({ _tag: "PlanError", phase: "changed" });

      const refreshed = yield* refreshNative(current);
      expect(
        refreshed.change.candidates.map((entry) => entry.revision),
      ).toEqual([latest, base]);
      const displaced = {
        ...refreshed,
        forks: [
          { ...first, id: ArtifactsRepositoryId.make("displaced") },
          ...current.forks.slice(1),
        ] as const,
      };
      const refused = yield* Effect.flip(applyNative(displaced, select));
      expect(refused).toMatchObject({ _tag: "PlanError", phase: "changed" });
      expect(f.calls).toEqual(["fork", "fork"]);
    }).pipe(
      Effect.provide(
        Layer.merge(f.layer, Layer.mock(ArtifactsGitTransport, {})),
      ),
    ),
  );
});

test("native plan rejects duplicate candidate IDs", () => {
  expect(() =>
    Schema.decodeSync(NativePlan)({
      ...plan,
      candidates: [alternative, alternative],
    }),
  ).toThrow();
});

test("selection revokes its exact read grant after failed Git", () => {
  const f = fixture();
  const git = Layer.mock(ArtifactsGitTransport, {
    fetchHead: () => ArtifactsGitError.make({ phase: "fetch" }),
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const initial = yield* openNative(proposal, plan);
      const { id } = initial.forks[0];
      f.heads.set(id, latest);
      const current = yield* refreshNative(initial);
      const result = yield* Effect.flip(applyNative(current, select));
      expect(result).toMatchObject({
        _tag: "ArtifactsGitError",
        phase: "fetch",
      });
      expect(f.calls).toEqual(["fork", "fork", `token ${id} read`, "revoke"]);
    }).pipe(Effect.provide(Layer.merge(f.layer, git))),
  );
});

test("interrupting candidate Git still revokes its read grant", () => {
  const f = fixture();
  return Effect.runPromise(
    Effect.gen(function* () {
      const fetching = yield* Deferred.make<void>();
      const git = Layer.mock(ArtifactsGitTransport, {
        fetchHead: () =>
          Deferred.succeed(fetching, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const initial = yield* openNative(proposal, plan);
      const { id } = initial.forks[0];
      f.heads.set(id, latest);
      const reviewed = yield* refreshNative(initial);
      const selection = yield* applyNative(reviewed, select).pipe(
        Effect.provide(git),
        Effect.forkChild,
      );
      yield* Deferred.await(fetching);
      yield* Fiber.interrupt(selection);
      const exit = yield* Fiber.await(selection);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true,
      );
      expect(f.calls).toEqual(["fork", "fork", `token ${id} read`, "revoke"]);
    }).pipe(Effect.provide(f.layer)),
  );
});

test("a missing selected ref clears the decision while the other fork stays usable", () => {
  const f = fixture();
  const git = Layer.mock(ArtifactsGitTransport, {
    fetchHead: () => ArtifactsGitError.make({ phase: "fetch" }),
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const initial = yield* openNative(proposal, plan);
      const [first, second] = initial.forks;
      if (!second) throw new Error("Missing second fork");
      f.heads.set(first.id, latest);
      f.heads.set(second.id, latest);
      const current = yield* refreshNative(initial);
      const pin = currentCandidatePin(current.change, candidate);
      if (!pin) throw new Error("Missing candidate");
      const change = yield* selectCandidate(current.change, {
        pin,
        selectedBy: select[2],
        reason: select[3],
      });
      const activeSelection = currentSelection(change);
      if (!activeSelection) throw new Error("Missing initial selection");
      f.missing.add(first.id);
      const refreshed = yield* refreshNative({
        ...current,
        change,
        activeSelection,
      });
      expect(refreshed.activeSelection).toBeNull();
      expect(refreshed.change.selections).toEqual([activeSelection]);
      const refusal = yield* Effect.flip(applyNative(refreshed, select));
      expect(refusal).toMatchObject({ _tag: "PlanError", phase: "changed" });
      expect(f.calls).toEqual(["fork", "fork"]);
      const write = yield* Effect.flip(
        applyNative(refreshed, ["submit", candidate, latest]),
      );
      expect(write).toMatchObject({ _tag: "PlanError", phase: "changed" });
      expect(f.calls).toEqual(["fork", "fork"]);
      const secondId = plan.candidates[1]?.candidateId;
      if (!secondId) throw new Error("Missing second ID");
      yield* Effect.flip(
        applyNative(refreshed, [
          "select",
          secondId,
          select[2],
          select[3],
          select[4],
          select[5],
        ]),
      );
      expect(f.calls.slice(2)).toEqual([`token ${second.id} read`, "revoke"]);
      f.missing.clear();
      const returned = yield* refreshNative(refreshed);
      expect(returned.activeSelection).toBeNull();
    }).pipe(Effect.provide(Layer.merge(f.layer, git))),
  );
});
