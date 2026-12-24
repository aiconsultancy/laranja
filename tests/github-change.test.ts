import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, Redacted, Schema } from "effect";

import { ArtifactsGitTransport } from "../src/hosts/artifacts-git.ts";
import { SelectAction } from "../src/hosts/change-selection.ts";
import { githubAppFailure } from "../src/hosts/github-app-http.ts";
import { GithubApp } from "../src/hosts/github-app.ts";
import {
  GithubBinding,
  GithubPlan,
  GithubWorkspace,
  connectGithub,
  receiveGithub,
  refreshGithub,
  selectGithub,
} from "../src/hosts/github-change.ts";
import { GithubConnectedBranch } from "../src/hosts/github-connection.ts";
import { ProposalRevision, Revision } from "../src/preview-plan/index.ts";

const binding = Schema.decodeSync(GithubBinding)({
  scope: { organizationId: "studio", projectId: "greeting" },
  connection: {
    appId: 1,
    installationId: 2,
    accountId: 3,
    repositoryId: 4,
    repository: "studio/greeting",
  },
  baseBranch: "main",
});
const proposal = Schema.decodeSync(ProposalRevision)({
  proposal: {
    changeId: "C-5",
    version: 1,
    owner: "editor",
    intent: "Welcome visitors",
    outcome: "Visitors can start",
    constraints: [],
    examples: ["Read greeting"],
    evidence: ["Manual check"],
  },
  proposalDigest: "c".repeat(64),
});
const base = Revision.make("a".repeat(40));
const latest = Revision.make("b".repeat(40));
const guide = GithubConnectedBranch.make("guide");
const secret = "synthetic independent app secret";
const planFor = (revision: typeof Revision.Type) =>
  Schema.decodeUnknownSync(GithubPlan)({
    base: revision,
    candidates: ["link", "guide"].map((branch) => ({
      branch,
      contributor: branch,
      candidateId: branch,
      root: ".",
      specification: "Try " + branch,
    })),
  });
const action = (path: string) =>
  Schema.decodeSync(SelectAction)([
    "select",
    "guide",
    "reviewer",
    "More guidance",
    "A visitor continued",
    path,
  ]);
function push(revision: typeof Revision.Type, id = "1") {
  const body = Buffer.from(
    JSON.stringify({
      installation: { id: 2 },
      repository: {
        id: 4,
        full_name: "studio/greeting",
        owner: { id: 3, login: "studio" },
      },
      ref: "refs/heads/guide",
      before: "0".repeat(40),
      after: revision,
      deleted: false,
    }),
  );
  return {
    body,
    signature:
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    event: "push",
    deliveryId: "12345678-9abc-4def-89ab-" + id.padStart(12, "0"),
  };
}

function fixture(origin = base, revision: typeof Revision.Type = latest) {
  const heads = new Map<GithubConnectedBranch, typeof Revision.Type | null>([
    [GithubConnectedBranch.make("link"), origin],
    [guide, revision],
  ]);
  const state = { reads: 0, grants: 0, refused: false };
  const layer = Layer.mock(GithubApp, {
    readCandidates: (request) =>
      Effect.gen(function* () {
        state.reads++;
        if (state.refused)
          return yield* githubAppFailure("rate-limit", "Try later");
        expect(request.connection).toEqual(binding.connection);
        expect(request.candidateBranches).toEqual([
          GithubConnectedBranch.make("link"),
          guide,
        ]);
        return { base: origin, candidates: heads };
      }),
    withToken: (_connection, use) => {
      state.grants++;
      return use(Redacted.make("synthetic-token"));
    },
  });
  return { heads, state, layer };
}

test("a signed late delivery reads both current refs once and saved deduplication survives a restart", () => {
  const f = fixture();
  return Effect.runPromise(
    Effect.gen(function* () {
      const initial = yield* connectGithub(binding, proposal, planFor(base));
      const secretValue = Redacted.make(secret);
      const event = push(base);
      const changed = Revision.make("c".repeat(40));
      f.heads.set(guide, changed);
      const wrong = yield* Effect.flip(
        receiveGithub(binding, initial, Redacted.make("wrong"), event),
      );
      expect(wrong._tag).toBe("GithubPushError");
      expect(f.state.reads).toBe(1);
      f.state.refused = true;
      const refused = yield* Effect.flip(
        receiveGithub(binding, initial, secretValue, event),
      );
      expect(refused._tag).toBe("GithubAppError");
      expect(initial.history).toHaveLength(0);
      f.state.refused = false;
      const current = yield* receiveGithub(
        binding,
        initial,
        secretValue,
        event,
      );
      expect(current.lastDelivery).toBe("updated");
      expect(current.change.candidates[1]?.revision).toBe(changed);
      const codec = Schema.fromJsonString(GithubWorkspace);
      const restored = yield* Schema.decodeEffect(codec)(
        yield* Schema.encodeEffect(codec)(current),
      );
      const duplicate = yield* receiveGithub(
        binding,
        restored,
        secretValue,
        event,
      );
      expect(duplicate.lastDelivery).toBe("duplicate");
      expect(f.state.reads).toBe(3);
      const late = yield* receiveGithub(
        binding,
        duplicate,
        secretValue,
        push(latest, "2"),
      );
      expect(late.lastDelivery).toBe("unchanged");
      expect(late.change.candidates[1]).toMatchObject({ generation: 1 });
      expect(f.state.grants).toBe(0);
    }).pipe(Effect.provide(f.layer)),
  );
});

test("wrong project, installation and duplicate branch bindings fail before another read", () => {
  const f = fixture();
  return Effect.runPromise(
    Effect.gen(function* () {
      const plan = planFor(base);
      const current = yield* connectGithub(binding, proposal, plan);
      for (const other of [
        { ...binding, scope: { ...binding.scope, projectId: "different" } },
        {
          ...binding,
          connection: { ...binding.connection, installationId: 89 },
        },
      ]) {
        const refusal = yield* Effect.flip(
          refreshGithub(
            yield* Schema.decodeEffect(GithubBinding)(other),
            current,
          ),
        );
        expect(refusal._tag).toBe("PlanError");
      }
      expect(() =>
        Schema.decodeUnknownSync(GithubPlan)({
          ...plan,
          candidates: plan.candidates.map((c) => ({ ...c, branch: guide })),
        }),
      ).toThrow();
      expect(f.state.reads).toBe(1);
    }).pipe(Effect.provide(f.layer)),
  );
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env["PATH"],
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

test("select exports a pinned commit, records one decision and a moved branch cannot reuse it", () => {
  const directory = mkdtempSync(join(tmpdir(), "laranja-connected-"));
  return Effect.runPromise(
    Effect.gen(function* () {
      git(directory, "init", "-q", "--initial-branch=main", "--template=");
      const commit = (label: string) => {
        git(
          directory,
          "-c",
          "user.name=Studio",
          "-c",
          "user.email=studio@example.invalid",
          "commit",
          "-qm",
          label,
          "--allow-empty",
        );
        return Revision.make(git(directory, "rev-parse", "HEAD"));
      };
      const origin = commit("base");
      const head = commit("guide");
      const f = fixture(origin, head);
      const transport = Layer.mock(ArtifactsGitTransport, {
        fetchGithubBranch: (repo, access) =>
          Effect.sync(() => {
            expect(access.branch).toBe(guide);
            expect(access.repository).toBe(binding.connection.repository);
            git(
              repo,
              "fetch",
              "--update-head-ok",
              directory,
              "HEAD:refs/heads/main",
            );
          }),
      });
      const bundle = join(directory, "chosen.bundle");
      yield* Effect.gen(function* () {
        const opened = yield* connectGithub(binding, proposal, planFor(origin));
        const reviewed = opened.change.candidates[1]?.revision;
        expect(reviewed).toBe(head);
        const replacement = commit("new guide");
        f.heads.set(guide, replacement);
        const updated = yield* receiveGithub(
          binding,
          opened,
          Redacted.make(secret),
          push(replacement),
        );
        const staleDecision = yield* Effect.flip(
          selectGithub(binding, updated, action(bundle), head),
        );
        expect(staleDecision).toMatchObject({ phase: "changed" });
        expect(f.state).toMatchObject({ reads: 2, grants: 0 });
        expect(existsSync(bundle)).toBe(false);
        const selected = yield* selectGithub(
          binding,
          updated,
          action(bundle),
          replacement,
        );
        expect(selected.activeSelection?.pin.revision).toBe(replacement);
        expect(selected.change.evidence).toHaveLength(1);
        expect(selected.change.candidates).toHaveLength(2);
        expect(git(directory, "bundle", "list-heads", bundle, "HEAD")).toBe(
          replacement + " HEAD",
        );
        f.heads.set(guide, null);
        const second = join(directory, "other.bundle");
        const refusal = yield* Effect.flip(
          selectGithub(binding, selected, action(second), replacement),
        );
        expect(refusal).toMatchObject({ phase: "changed" });
        const refreshed = yield* refreshGithub(binding, selected);
        expect(refreshed.activeSelection).toBeNull();
        expect(refreshed.change.selections).toHaveLength(1);
        f.heads.set(guide, replacement);
        const restored = yield* refreshGithub(binding, refreshed);
        expect(restored.activeSelection).toBeNull();
        expect(f.state.grants).toBe(1);
        expect(existsSync(second)).toBe(false);
      }).pipe(Effect.provide(Layer.merge(f.layer, transport)));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
      ),
    ),
  );
});
