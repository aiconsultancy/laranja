import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { coordinateChange } from "../src/hosts/change-coordinator.ts";
import {
  acceptedSettings,
  GitSettings,
  proposeSettings,
  SettingsPatch,
} from "../src/hosts/git-settings.ts";
import { ChangeDecision, SyncChange } from "../src/hosts/hosted-change.ts";
import { hash } from "../src/hosts/import-site.ts";
import { exportPreferences } from "../src/hosts/project-config-file.ts";
import { projectConfig } from "../src/hosts/project-config.ts";
import { candidate } from "./hosted-client-fixture.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

const scope = { organizationId: "studio", projectId: "shop" };
const source = {
  scope,
  provider: "github",
  connectionId: "studio",
  repositoryId: "shop",
  ref: "refs/heads/main",
};
const access = {
  ...policy,
  changeScope: scope,
  members: [...policy.members, { principal: "user:reviewer", team: "ops" }],
};
const base = "a".repeat(40);
const head = "b".repeat(40);
const prior = {
  scope,
  origin: "default",
  revision: 0,
  guidance: "",
  warningHours: 2,
};
const state = {
  owner: "git",
  source,
  base,
  policy: access,
  prior,
  locked: { guidance: false, warningHours: false },
  accepted: null,
};
const request = (jwt = owner) =>
  new Request("https://example.com", {
    headers: { "Cf-Access-Jwt-Assertion": jwt },
  });
const host = (snapshot: unknown) => ({
  current: () => snapshot,
  verify: authorize,
});
const yaml = `version: 1
organizationId: "studio"
projectId: "shop"
expected: 0
guidance: "Check navigation."
warningHours: 4`;

const signed = (jwt: string) => authorize(JSON.stringify(access), request(jwt));
const reviewed = Effect.gen(function* () {
  const author = yield* signed(owner);
  const reviewer = yield* signed(yield* Effect.promise(() => sign("reviewer")));
  const patch = yield* proposeSettings(host(state), request(), yaml);
  const proposal = {
    changeId: "settings",
    version: 1,
    owner: "Studio",
    intent: "Review the preview earlier",
    outcome: "Reviewers see the warning in time",
    constraints: ["Keep expiry unchanged"],
    examples: ["Warn four hours before expiry"],
    evidence: ["Check the project plan"],
  };
  const proposalDigest = hash(
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(proposal),
  );
  const sync = yield* Schema.decodeUnknownEffect(SyncChange)({
    action: "sync",
    expected: 0,
    change: {
      scope,
      changeId: proposal.changeId,
      proposals: [{ proposal, proposalDigest }],
      candidates: [
        {
          ...candidate,
          base,
          revision: head,
          source: { ...source, ref: "refs/heads/settings" },
          specification: patch.digest,
        },
      ],
      legacyImports: [],
      evidence: [],
      selections: [],
    },
  });
  const { env } = fixture();
  const validate = () => Effect.die("No preview receipt");
  const pending = yield* coordinateChange(env.STORE, author, sync, validate);
  const decision = yield* Schema.decodeEffect(ChangeDecision)({
    action: "approve",
    expected: pending.sequence,
    review: pending.review,
    changeId: proposal.changeId,
    candidateId: candidate.candidateId,
    reason: "Checked the warning and guidance.",
  });
  const approved = yield* coordinateChange(
    env.STORE,
    reviewer,
    decision,
    validate,
  );
  const { approval, approvalStatus, pin } = approved.candidates[0];
  if (
    !approval ||
    approvalStatus !== "current" ||
    pin.specification !== patch.digest
  )
    return yield* Effect.die("Missing signed approval for the patch");
  // The protected branch accepting these bytes is synthetic and separate
  // from approval. A Change decision cannot move a Git ref.
  return {
    source,
    base,
    head,
    path: "laranja.yaml",
    yaml,
    author: author.principal,
    generation: pin.generation,
    review: {
      ...approval,
      action: decision.action,
      approvalStatus,
      digest: pin.specification,
    },
  };
});

test("a signed Git proposal shares the project plan but only the accepted revision is effective", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const accepted = yield* reviewed;
      const patch = yield* proposeSettings(host(state), request(), yaml);
      const wire = Schema.fromJsonString(SettingsPatch);
      expect(
        yield* Schema.decodeEffect(wire)(
          yield* Schema.encodeEffect(wire)(patch),
        ),
      ).toEqual(patch);
      expect(patch).not.toHaveProperty("apply");
      expect(patch.yaml).toBe(yaml);
      const gateway = projectConfig(env.STORE, yield* signed(owner));
      const { apply } = yield* gateway.plan(patch.next);
      expect({ ...patch.next, digest: apply.digest }).toEqual(apply);
      expect(patch.digest).not.toBe(apply.digest);
      expect(
        (yield* Effect.flip(
          gateway.apply({ ...patch.next, digest: patch.digest }),
        )).status,
      ).toBe(409);
      expect(
        (yield* Effect.flip(acceptedSettings(host(state), request()))).phase,
      ).toBe("conflict");
      const reader = request(yield* Effect.promise(() => sign("reader")));
      const get = acceptedSettings(host({ ...state, accepted }), reader);
      const result = yield* get;
      const codec = Schema.fromJsonString(GitSettings);
      expect(
        yield* Schema.decodeEffect(codec)(
          yield* Schema.encodeEffect(codec)(result),
        ),
      ).toEqual(result);
      expect(yield* get).toEqual(result);
      expect(result.owner).toBe("git");
      expect(String(result.head)).toBe(head);
      expect(result.effective.canEdit).toBe(false);
      expect(yield* exportPreferences(result.effective)).toBe(
        yaml.replace("expected: 0", "expected: 1"),
      );
      const { canEdit: _canEdit, ...prior } = result.effective;
      const next = host({ ...state, base: result.head, prior });
      expect(
        (yield* Effect.flip(proposeSettings(next, request(), yaml))).phase,
      ).toBe("conflict");
      const restore = yield* proposeSettings(
        next,
        request(),
        yaml
          .replace("expected: 0", "expected: 1")
          .replace("Check navigation.", "")
          .replace("warningHours: 4", "warningHours: 2"),
      );
      expect(restore.base).toBe(result.head);
      expect(restore.next.expected).toBe(prior.revision);
      expect(values.size).toBe(0);
    }),
  ));

test("a file cannot supply authority, bypass locks or target another revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const input of [
        yaml + '\napprovedBy: "user:reviewer"',
        yaml + "\nlocked: 0",
        yaml + "\nwarningHours: 0",
        yaml + "\n".repeat(65536),
        { yaml, accepted: yield* reviewed },
      ])
        expect(
          (yield* Effect.flip(proposeSettings(host(state), request(), input)))
            .phase,
        ).toBe("arguments");
      for (const input of [
        yaml.replace("shop", "other"),
        yaml.replace("expected: 0", "expected: 1"),
      ])
        expect(
          (yield* Effect.flip(proposeSettings(host(state), request(), input)))
            .phase,
        ).toBe("conflict");
      for (const locked of [
        { guidance: true, warningHours: false },
        { guidance: false, warningHours: true },
      ])
        expect(
          (yield* Effect.flip(
            proposeSettings(host({ ...state, locked }), request(), yaml),
          )).phase,
        ).toBe("access");
      const unchanged = yaml.replace("warningHours: 4", "warningHours: 2");
      const locked = { guidance: false, warningHours: true };
      expect(
        (yield* proposeSettings(
          host({ ...state, locked }),
          request(),
          unchanged,
        )).yaml,
      ).toBe(unchanged);
      for (const jwt of [
        "invalid",
        yield* Effect.promise(() => sign("reader")),
      ])
        expect(
          (yield* Effect.flip(proposeSettings(host(state), request(jwt), yaml)))
            .phase,
        ).toBe("access");
      expect(
        (yield* Effect.flip(
          proposeSettings(
            host({ ...state, owner: "gateway" }),
            request(),
            yaml,
          ),
        )).phase,
      ).toBe("store");
    }),
  ));

test("reject a moved ref, changed file, altered plan or inconsistent protected-source evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed;
      const { review } = accepted;
      const changed = "c".repeat(40);
      for (const patch of [
        { head: changed },
        { base: changed },
        { source: { ...source, repositoryId: "other" } },
        { source: { ...source, ref: "refs/heads/other" } },
        { yaml: yaml + "\n" },
        { yaml: yaml.replace("Check", "Test") },
        { generation: accepted.generation + 1 },
        { review: { ...review, revision: changed } },
        { review: { ...review, digest: "a".repeat(64) } },
      ]) {
        const current = host({ ...state, accepted: { ...accepted, ...patch } });
        expect(
          (yield* Effect.flip(acceptedSettings(current, request()))).phase,
        ).toBe("conflict");
      }
      for (const change of [
        { prior: { ...prior, revision: 1 } },
        { prior: { ...prior, guidance: "Another plan" } },
        { source: { ...source, connectionId: "replacement" } },
        { base: changed },
      ])
        expect(
          (yield* Effect.flip(
            acceptedSettings(
              host({ ...state, accepted, ...change }),
              request(),
            ),
          )).phase,
        ).toBe("conflict");
    }),
  ));

test("recheck independent approval, both grants and the trusted snapshot at activation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed;
      const { review, author } = accepted;
      const reader = request(yield* Effect.promise(() => sign("reader")));
      for (const change of [
        { accepted: { ...accepted, review: { ...review, by: author } } },
        { accepted: { ...accepted, author: review.by } },
        { policy: { ...access, runner: review.by } },
        { policy: { ...access, verifiers: [author] } },
        {
          policy: { ...access, changeScope: { ...scope, projectId: "other" } },
        },
        { locked: { ...state.locked, warningHours: true } },
        ...[author, review.by].map((id) => ({
          policy: {
            ...access,
            members: access.members.filter((m) => m.principal !== id),
          },
        })),
      ])
        expect(
          (yield* Effect.flip(
            acceptedSettings(host({ ...state, accepted, ...change }), reader),
          )).phase,
        ).toBe("access");
      for (const invalid of [
        { ...review, action: "select" },
        { ...review, approvalStatus: "stale" },
        null,
      ]) {
        const source = host({
          ...state,
          accepted: { ...accepted, review: invalid },
        });
        expect(
          (yield* Effect.flip(acceptedSettings(source, reader))).phase,
        ).toBe("store");
      }
      let reads = 0;
      const race = {
        current: () => (++reads === 1 ? { ...state, accepted } : state),
        verify: authorize,
      };
      expect((yield* Effect.flip(acceptedSettings(race, reader))).phase).toBe(
        "conflict",
      );
      expect(reads).toBe(2);
    }),
  ));
