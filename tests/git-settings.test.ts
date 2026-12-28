import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { coordinateChange } from "../src/hosts/change-coordinator.ts";
import {
  acceptedSettings,
  GitSettings,
  GitSettingsReceipt,
  verifySettingsAcceptance,
  proposeSettings,
  reviewSettingsPatch,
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
  head: base,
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

const signed = (jwt: string, policy: typeof access = access) =>
  authorize(JSON.stringify(policy), request(jwt));
type Fixture = Omit<typeof state, "accepted"> & {
  accepted: typeof GitSettingsReceipt.Type | null;
};
const reviewed = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
) {
  const second = current.accepted !== null;
  const revision = second ? "c".repeat(40) : head;
  const authorToken = second
    ? yield* Effect.promise(() => sign("new-owner"))
    : owner;
  const author = yield* signed(authorToken, current.policy);
  const token = yield* Effect.promise(() =>
    sign(second ? "new-reviewer" : "reviewer"),
  );
  const reviewer = yield* signed(token, current.policy);
  const proposed = yield* proposeSettings(
    host(current),
    request(authorToken),
    text,
  );
  const patch = yield* reviewSettingsPatch(
    host(current),
    request(token),
    proposed,
  );
  const proposal = {
    changeId: second ? "restore" : "settings",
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
          base: patch.base,
          revision,
          source: { ...source, ref: "refs/heads/" + proposal.changeId },
          specification: patch.digest,
        },
        {
          ...candidate,
          candidateId: "other",
          base: patch.base,
          revision,
          source: { ...source, ref: "refs/heads/alternative" },
          specification: "d".repeat(64),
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
  const incoming = {
    source,
    base: patch.base,
    head: revision,
    path: "laranja.yaml",
    yaml: text,
    author: author.principal,
    mode: "100644",
    streamId: approved.streamId,
    approvalSequence: approved.sequence,
    pin,
    review: approved,
  };
  const accepted = yield* verifySettingsAcceptance(
    host({ ...current, head: revision, incoming }),
    request(authorToken),
  );
  // Report source cleanup to the same coordinator before reading the receipt.
  const deleted = yield* Schema.decodeEffect(SyncChange)({
    ...sync,
    expected: approved.sequence,
    change: {
      ...sync.change,
      candidates: sync.change.candidates.map((c) => ({
        ...c,
        available: false,
        generation: c.generation + 1,
      })),
    },
  });
  const latest = yield* coordinateChange(env.STORE, author, deleted, validate);
  expect(latest.candidates[0].available).toBe(false);
  expect(latest.candidates[0].approvalStatus).toBe("stale");
  const codec = Schema.fromJsonString(GitSettingsReceipt);
  return yield* Schema.decodeEffect(codec)(
    yield* Schema.encodeEffect(codec)(accepted),
  );
});

test("a signed Git proposal shares the project plan but only the accepted revision is effective", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const accepted = yield* reviewed();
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
      const current = host({ ...state, head, accepted });
      const get = acceptedSettings(current, reader);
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
      expect(
        (yield* Effect.flip(proposeSettings(current, request(), yaml))).phase,
      ).toBe("conflict");
      const restore = yield* proposeSettings(
        current,
        request(),
        yaml
          .replace("expected: 0", "expected: 1")
          .replace("Check navigation.", "")
          .replace("warningHours: 4", "warningHours: 2"),
      );
      expect(restore.base).toBe(result.head);
      expect(restore.next.expected).toBe(result.effective.revision);
      expect(yield* get).toEqual(result);
      const review = request(yield* Effect.promise(() => sign("reviewer")));
      expect(yield* reviewSettingsPatch(current, review, restore)).toEqual(
        restore,
      );
      expect(
        (yield* Effect.flip(reviewSettingsPatch(current, request(), restore)))
          .phase,
      ).toBe("access");
      expect(
        (yield* Effect.flip(
          reviewSettingsPatch(current, review, {
            ...restore,
            digest: "c".repeat(64),
          }),
        )).phase,
      ).toBe("conflict");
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
        { yaml, accepted: yield* reviewed() },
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
      const accepted = yield* reviewed();
      const { review } = accepted;
      const changed = "c".repeat(40);
      for (const patch of [
        { head: changed },
        { base: changed },
        { source: { ...source, repositoryId: "other" } },
        { source: { ...source, ref: "refs/heads/other" } },
        { yaml: yaml + "\n" },
        { yaml: yaml.replace("Check", "Test") },
        { streamId: "e".repeat(64) },
        { review: { ...review, streamId: "f".repeat(64) } },
        {
          review: {
            ...review,
            proposal: { ...review.proposal, changeId: "other" },
          },
        },
        { review: { ...review, proposalDigest: "a".repeat(64) } },
      ]) {
        const current = host({
          ...state,
          head,
          accepted: { ...accepted, ...patch },
        });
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
              host({ ...state, head, accepted, ...change }),
              request(),
            ),
          )).phase,
        ).toBe("conflict");
    }),
  ));

test("the approval event must match the exact Change stream and candidate even for a shared commit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed();
      const { review, pin } = accepted;
      const [row, sibling] = review.candidates;
      const event = review.history?.[0];
      if (!event || !sibling)
        return yield* Effect.die("Missing comparison history");
      expect(sibling.pin.revision).toBe(pin.revision);
      expect(sibling.pin.generation).toBe(pin.generation);
      const swapped = {
        ...sibling,
        approval: row.approval,
        approvalStatus: row.approvalStatus,
      };
      for (const patch of [
        { pin: sibling.pin, review: { ...review, candidates: [row, swapped] } },
        { pin: { ...pin, specification: sibling.pin.specification } },
        { approvalSequence: accepted.approvalSequence + 1 },
        { review: { ...review, history: [] } },
        { review: { ...review, candidates: [row, row] } },
        ...[
          { action: "select" },
          { candidateId: sibling.pin.candidateId },
          { generation: event.generation + 1 },
          { reportedBy: event.by },
          { by: accepted.author },
        ].map((change) => ({
          review: { ...review, history: [{ ...event, ...change }] },
        })),
        ...[
          { approval: null },
          { approvalStatus: "stale" },
          { available: false },
          { pin: { ...pin, root: "other" } },
        ].map((change) => ({
          review: { ...review, candidates: [{ ...row, ...change }] },
        })),
      ]) {
        const current = host({
          ...state,
          head,
          accepted: { ...accepted, ...patch },
        });
        expect(
          (yield* Effect.flip(acceptedSettings(current, request()))).phase,
        ).toBe("evidence");
      }
    }),
  ));

test("require live grants and a distinct canonical candidate at acceptance", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { lockedAtAcceptance: _, ...incoming } = yield* reviewed();
      const { review, author, pin } = incoming;
      const by = review.candidates[0].approval?.by;
      if (!by || !pin.source)
        return yield* Effect.die("Missing reviewer or source");
      const verify = (change: unknown, jwt = owner) =>
        verifySettingsAcceptance(host(change), request(jwt));
      const current = { ...state, head, incoming };
      expect(
        (yield* Effect.flip(
          verify(current, yield* Effect.promise(() => sign("reader"))),
        )).phase,
      ).toBe("access");
      for (const change of [
        { incoming: { ...incoming, author: by } },
        { incoming: { ...incoming, yaml: "malformed" } },
        { policy: { ...access, runner: by } },

        { locked: { ...state.locked, warningHours: true } },
        {
          policy: {
            ...access,
            members: access.members.filter((m) => m.principal !== by),
          },
        },
      ])
        expect(
          (yield* Effect.flip(verify({ ...current, ...change }))).phase,
        ).toBe("evidence");
      const reviewer = yield* Effect.promise(() => sign("reviewer"));
      expect(
        (yield* Effect.flip(
          verify(
            { ...current, policy: { ...access, verifiers: [author] } },
            reviewer,
          ),
        )).phase,
      ).toBe("evidence");
      for (const ref of [
        "HEAD",
        "main",
        "refs/tags/main",
        "refs/heads/../main",
        "refs/heads/settings.lock",
        "refs/heads/x//y",
        source.ref,
      ]) {
        const updated = { ...pin, source: { ...pin.source, ref } };
        const candidate = {
          ...incoming,
          pin: updated,
          review: {
            ...review,
            candidates: [{ ...review.candidates[0], pin: updated }],
          },
        };
        expect(
          (yield* Effect.flip(verify({ ...current, incoming: candidate })))
            .phase,
        ).toBe("conflict");
      }
      for (const ref of ["HEAD", "refs/tags/main", "refs/heads/x..y"]) {
        const invalid = host({ ...state, source: { ...source, ref } });
        expect(
          (yield* Effect.flip(proposeSettings(invalid, request(), yaml))).phase,
        ).toBe("conflict");
      }
      for (const change of [
        { mode: "120000" },
        { path: "settings/laranja.yaml" },
        { unexpected: true },
        { review: null },
      ]) {
        expect(
          (yield* Effect.flip(
            verify({ ...current, incoming: { ...incoming, ...change } }),
          )).phase,
        ).toBe("store");
      }
    }),
  ));

test("retain a verified decision after cleanup and let new Admins restore only unlocked values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed();
      const policy = {
        ...access,
        members: [
          ...access.members.filter((m) => m.team !== "ops"),
          { principal: "user:new-owner", team: "ops" },
          { principal: "user:new-reviewer", team: "ops" },
        ],
      };
      const current = {
        ...state,
        head,
        accepted,
        policy,
        locked: { ...state.locked, warningHours: true },
      };
      const reader = request(yield* Effect.promise(() => sign("reader")));
      const get = acceptedSettings(host(current), reader);
      const previous = yield* get;
      const restore = yaml
        .replace("expected: 0", "expected: 1")
        .replace("Check navigation.", "");
      expect(
        (yield* Effect.flip(proposeSettings(host(current), request(), restore)))
          .phase,
      ).toBe("access");
      const next = request(yield* Effect.promise(() => sign("new-owner")));
      expect(
        (yield* Effect.flip(
          proposeSettings(
            host(current),
            next,
            restore.replace("warningHours: 4", "warningHours: 2"),
          ),
        )).phase,
      ).toBe("access");
      const second = yield* reviewed(restore, current);
      expect(yield* get).toEqual(previous);
      expect(second.base).toBe(previous.head);
      expect(second.streamId).not.toBe(accepted.streamId);
      const { canEdit: _, ...prior } = previous.effective;
      const restored = host({
        ...current,
        prior,
        head: second.head,
        base: second.base,
        accepted: second,
      });
      const result = yield* acceptedSettings(restored, reader);
      expect(yield* exportPreferences(result.effective)).toBe(
        restore.replace("expected: 1", "expected: 2"),
      );
      const stale = host({ ...current, head: second.head });
      expect((yield* Effect.flip(acceptedSettings(stale, reader))).phase).toBe(
        "conflict",
      );
    }),
  ));

test("a session or snapshot can expire during either read or proposal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed();
      for (const mode of ["read", "proposal"]) {
        let reads = 0;
        const race = {
          current: () => (++reads === 1 ? { ...state, head, accepted } : state),
          verify: authorize,
        };
        const run = (h: Parameters<typeof proposeSettings>[0]) =>
          mode === "read"
            ? acceptedSettings(h, request()).pipe(Effect.asVoid)
            : proposeSettings(
                h,
                request(),
                yaml.replace("expected: 0", "expected: 1"),
              ).pipe(Effect.asVoid);
        expect((yield* Effect.flip(run(race))).phase).toBe("conflict");
        expect(reads).toBe(2);
        const now = yield* Clock.currentTimeMillis;
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(
            Effect.tap(() => TestClock.adjust("2 hours")),
          );
        const expired = yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          return yield* Effect.flip(
            run({ ...host({ ...state, head, accepted }), verify }),
          );
        }).pipe(Effect.provide(TestClock.layer()));
        expect(expired.phase).toBe("access");
      }
    }),
  ));
