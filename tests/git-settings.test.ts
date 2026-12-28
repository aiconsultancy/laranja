import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { coordinateChange } from "../src/hosts/change-coordinator.ts";
import {
  acceptedSettings,
  GitSettings,
  GitSettingsReceipt,
  GitSettingsSnapshot,
  verifySettingsAcceptance,
  proposeSettings,
  reviewSettingsPatch,
  SettingsPatch,
} from "../src/hosts/git-settings.ts";
import {
  ChangeDecision,
  Comparison,
  SyncChange,
} from "../src/hosts/hosted-change.ts";
import { hash } from "../src/hosts/import-site.ts";
import { exportPreferences } from "../src/hosts/project-config-file.ts";
import { projectConfig } from "../src/hosts/project-config.ts";
import { candidate } from "./hosted-client-fixture.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

const scope = { organizationId: "studio", projectId: "shop" };
const source = {
  scope,
  provider: "github",
  connectionId: "e".repeat(64),
  repositoryId: "1234",
  ref: "refs/heads/main",
};
const access = {
  ...policy,
  changeScope: scope,
  members: [
    ...policy.members,
    { principal: "user:reviewer", team: "ops" },
    { principal: "user:reporter", team: "ops" },
  ],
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
  acceptedHead: null,
  rejected: [],
};
const initialized = { ...state, head, acceptedHead: head };
const request = (jwt = owner) =>
  new Request("https://example.com", {
    headers: { "Cf-Access-Jwt-Assertion": jwt },
  });
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
const sameReview = Schema.toEquivalence(Comparison);
type Snapshot = typeof GitSettingsSnapshot.Type;
const host = (snapshot: unknown) => ({
  current: () => snapshot,
  verify: authorize,
});
const restart = Effect.fnUntraced(function* (from: ReturnType<typeof host>) {
  const snapshot = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(
    from.current(),
  );
  const codec = Schema.fromJsonString(GitSettingsSnapshot);
  return yield* Schema.decodeEffect(codec)(
    yield* Schema.encodeEffect(codec)(snapshot),
  );
});
const yaml = `version: 1
organizationId: "studio"
projectId: "shop"
expected: 0
guidance: "Check navigation."
warningHours: 4`;

const signed = (jwt: string, policy: typeof access = access) =>
  authorize(JSON.stringify(policy), request(jwt));
type Fixture = Omit<typeof state, "accepted" | "acceptedHead" | "rejected"> & {
  acceptedHead: string | null;
  rejected: readonly string[];
  accepted: typeof GitSettingsReceipt.Type | null;
};
function target(current: Fixture) {
  if (!current.accepted) return { changeId: "settings", revision: head };
  if (current.head === current.accepted.head)
    return { changeId: "restore", revision: "c".repeat(40) };
  return { changeId: "recover", revision: "d".repeat(40) };
}
const submitted = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
) {
  const second = current.accepted !== null;
  const { changeId, revision } = target(current);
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
    changeId,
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
  const { env, values } = fixture();
  const validate = () => Effect.die("No preview receipt");
  // The source operator can report a patch proposed by another Admin.
  const reporter = second
    ? author
    : yield* signed(
        yield* Effect.promise(() => sign("reporter")),
        current.policy,
      );
  const pending = yield* coordinateChange(env.STORE, reporter, sync, validate);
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
    proposal: proposed,
    mode: "100644",
    streamId: approved.streamId,
    approvalSequence: approved.sequence,
    pin,
    review: approved,
  };
  // Capture the authenticated coordinator view alongside the exact bytes
  // in its independent store. Even a change before a refreshed view arrives
  // prevents the synchronous compare-and-record from publishing either outcome.
  const key = [...values.keys()].find((key) => hash(key) === approved.streamId);
  if (!key) return yield* Effect.die("Missing Change journal");
  let journal = { view: structuredClone(approved), bytes: values.get(key) };
  const writer = (snapshot: unknown) => {
    const { view, bytes } = journal;
    return {
      current: () => snapshot,
      verify: authorize,
      recordIfCurrent: (
        review: typeof Comparison.Type,
        expected: Snapshot,
        next: Snapshot,
      ) => {
        if (
          !Schema.is(GitSettingsSnapshot)(snapshot) ||
          !sameSnapshot(expected, snapshot) ||
          !sameReview(review, view) ||
          bytes === undefined ||
          values.get(key) !== bytes
        )
          return false;
        snapshot = next;
        return true;
      },
    };
  };
  const cleanup = Effect.gen(function* () {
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
    const latest = yield* coordinateChange(
      env.STORE,
      author,
      deleted,
      validate,
    );
    expect(latest.candidates[0].available).toBe(false);
    expect(latest.candidates[0].approvalStatus).toBe("stale");
    journal = { view: latest, bytes: values.get(key) };
  });
  return {
    incoming,
    authorToken,
    cleanup,
    writer,
    currentReview: () => structuredClone(journal.view),
  };
});

const reviewed = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
) {
  const { incoming, authorToken, cleanup, writer } = yield* submitted(
    text,
    current,
  );
  const accepted = yield* verifySettingsAcceptance(
    writer({ ...current, head: incoming.head, incoming }),
    request(authorToken),
  );
  yield* cleanup;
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
      const current = host({ ...initialized, accepted });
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
          ...initialized,
          accepted: { ...accepted, ...patch },
        });
        expect(
          (yield* Effect.flip(acceptedSettings(current, request()))).phase,
        ).toBe("conflict");
      }
      for (const change of [
        { prior: { ...prior, revision: 1 } },
        { prior: { ...prior, guidance: "Another plan" } },
        { source: { ...source, connectionId: "f".repeat(64) } },
        { base: changed },
      ])
        expect(
          (yield* Effect.flip(
            acceptedSettings(
              host({ ...initialized, accepted, ...change }),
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
          { by: accepted.proposal.author },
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
          ...initialized,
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
      const { incoming, writer } = yield* submitted();
      const { review, proposal, pin } = incoming;
      const { author } = proposal;
      expect(review.reportedBy).not.toBe(author);
      const by = review.candidates[0].approval?.by;
      if (!by || !pin.source)
        return yield* Effect.die("Missing reviewer or source");
      const verify = (change: unknown, jwt = owner) =>
        verifySettingsAcceptance(writer(change), request(jwt));
      const current = { ...state, head, incoming };
      expect(
        (yield* Effect.flip(
          verify(current, yield* Effect.promise(() => sign("reader"))),
        )).phase,
      ).toBe("access");
      for (const change of [
        { incoming: { ...incoming, proposal: { ...proposal, author: by } } },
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
      for (const alias of [
        { ref: "HEAD" },
        { ref: "refs/tags/main" },
        { ref: "refs/heads/x..y" },
        { provider: "artifacts" },
        { provider: "local-git" },
        { connectionId: "not-an-installation" },
        { repositoryId: "01234" },
      ]) {
        const invalid = host({ ...state, source: { ...source, ...alias } });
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
        ...initialized,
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
        acceptedHead: second.head,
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

test("recover forward from an unaccepted protected commit using only the last accepted values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed();
      const policy = {
        ...access,
        members: [
          ...access.members,
          { principal: "user:new-owner", team: "ops" },
          { principal: "user:new-reviewer", team: "ops" },
        ],
      };
      const current = { ...initialized, accepted, policy };
      const proposed = yaml.replace("expected: 0", "expected: 1");
      const { incoming, authorToken, writer } = yield* submitted(
        proposed.replace("warningHours: 4", "warningHours: 0"),
        current,
      );
      const pending = {
        ...current,
        head: incoming.head,
        incoming,
        locked: { ...state.locked, warningHours: true },
      };
      const actor = request(authorToken);
      const durable = writer(pending);
      const text = proposed.replace("Check navigation.", "Review on mobile.");
      const early = yield* proposeSettings(durable, actor, text);
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(durable, actor))).phase,
      ).toBe("evidence");
      const saved = yield* restart(durable);
      expect(saved.accepted).toEqual(accepted);
      expect(saved.rejected.map(String)).toEqual([incoming.head]);
      expect(saved.incoming).toBeUndefined();
      const retry = writer({ ...saved, incoming, locked: state.locked });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(retry, actor))).phase,
      ).toBe("conflict");
      expect((yield* restart(retry)).accepted).toEqual(accepted);
      expect(
        (yield* Effect.flip(acceptedSettings(host(saved), actor))).phase,
      ).toBe("conflict");
      const patch = yield* proposeSettings(host(saved), actor, text);
      expect(patch.digest).not.toBe(early.digest);
      expect(String(patch.afterRejection)).toBe(incoming.head);
      expect(String(patch.base)).toBe(incoming.head);
      expect(patch.acceptedHead).toBe(accepted.head);
      expect(patch.current.warningHours).toBe(
        accepted.proposal.next.warningHours,
      );
      const reviewer = request(
        yield* Effect.promise(() => sign("new-reviewer")),
      );
      expect(yield* reviewSettingsPatch(host(saved), reviewer, patch)).toEqual(
        patch,
      );
      expect(
        (yield* Effect.flip(
          reviewSettingsPatch(host(current), reviewer, patch),
        )).phase,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(reviewSettingsPatch(host(saved), reviewer, early)))
          .phase,
      ).toBe("conflict");
      const child = yield* submitted(text, {
        ...pending,
        rejected: saved.rejected,
      });
      const recovery = child.writer({
        ...saved,
        head: child.incoming.head,
        incoming: child.incoming,
      });
      const repaired = yield* verifySettingsAcceptance(recovery, actor);
      expect(repaired.base).toBe(patch.base);
      expect(repaired.proposal).toEqual(patch);
      yield* child.cleanup;
      const restored = yield* restart(recovery);
      expect(restored.rejected).toEqual(saved.rejected);
      const replay = writer({
        ...restored,
        head: incoming.head,
        incoming,
        locked: state.locked,
      });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(replay, actor))).phase,
      ).toBe("conflict");
      expect((yield* restart(replay)).accepted).toEqual(repaired);
      const result = yield* acceptedSettings(host(restored), actor);
      expect(yield* exportPreferences(result.effective)).toBe(
        text.replace("expected: 1", "expected: 2"),
      );
    }),
  ));

test("reject reused decisions, changed locks and a moving acceptance snapshot", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed();
      const current = {
        ...initialized,
        accepted,
        locked: { guidance: false, warningHours: true },
        policy: {
          ...access,
          members: [
            ...access.members,
            { principal: "user:new-owner", team: "ops" },
            { principal: "user:new-reviewer", team: "ops" },
          ],
        },
      };
      const { incoming, authorToken, writer } = yield* submitted(
        yaml.replace("expected: 0", "expected: 1"),
        current,
      );
      const first = { ...current, head: incoming.head, incoming };
      const actor = request(authorToken);
      for (const change of [
        { locked: state.locked },
        { incoming: { ...incoming, streamId: accepted.streamId } },
        {
          incoming: {
            ...incoming,
            pin: { ...incoming.pin, source: accepted.pin.source },
          },
        },
        { incoming: { ...incoming, base: state.base } },
        {
          incoming: {
            ...incoming,
            proposal: { ...incoming.proposal, acceptedHead: state.base },
          },
        },
      ]) {
        const pending = writer({ ...first, ...change });
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(pending, actor))).phase,
        ).toBe("conflict");
        const saved = yield* restart(pending);
        expect(saved.rejected.map(String)).toEqual([incoming.head]);
        const retry = writer({ ...saved, incoming, locked: current.locked });
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(retry, actor))).phase,
        ).toBe("conflict");
      }
      for (const locked of [current.locked, state.locked]) {
        const changed = writer(current);
        const race = { ...changed, current: () => ({ ...first, locked }) };
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(race, actor))).phase,
        ).toBe("conflict");
        expect(changed.current()).toBe(current);
      }
    }),
  ));

test("a session or snapshot can expire during read, review or proposal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const accepted = yield* reviewed();
      const reviewer = request(yield* Effect.promise(() => sign("reviewer")));
      const patch = yield* proposeSettings(
        host({ ...initialized, accepted }),
        request(),
        yaml.replace("expected: 0", "expected: 1"),
      );
      type Reader = Parameters<typeof proposeSettings>[0];
      for (const run of [
        (h: Reader) => acceptedSettings(h, request()).pipe(Effect.asVoid),
        (h: Reader) =>
          reviewSettingsPatch(h, reviewer, patch).pipe(Effect.asVoid),
        (h: Reader) =>
          proposeSettings(h, request(), patch.yaml).pipe(Effect.asVoid),
      ]) {
        let reads = 0;
        const race = {
          current: () => (++reads === 1 ? { ...initialized, accepted } : state),
          verify: authorize,
        };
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
            run({ ...host({ ...initialized, accepted }), verify }),
          );
        }).pipe(Effect.provide(TestClock.layer()));
        expect(expired.phase).toBe("access");
      }
    }),
  ));

test("reject a first tip once, even after grant restoration or lost acknowledgement", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer } = yield* submitted();
      const policy = {
        ...access,
        members: access.members.filter((m) => m.principal !== "user:reviewer"),
      };
      const pending = { ...state, head, incoming, policy };
      const durable = writer(pending);
      const lost = {
        ...durable,
        recordIfCurrent: (
          ...args: Parameters<typeof durable.recordIfCurrent>
        ) => {
          durable.recordIfCurrent(...args);
          throw new Error("Lost response");
        },
      };
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(lost, request()))).phase,
      ).toBe("store");
      const saved = yield* restart(durable);
      expect(saved.rejected.map(String)).toEqual([head]);
      const current = host({ ...saved, policy: access });
      const recovery = yield* proposeSettings(current, request(), yaml);
      expect(String(recovery.base)).toBe(head);
      expect(recovery.acceptedHead).toBeNull();
      expect(recovery.current).toEqual(saved.prior);
      const retry = writer({ ...saved, policy: access, incoming });
      expect(
        (yield* Effect.flip(verifySettingsAcceptance(retry, request()))).phase,
      ).toBe("conflict");
      expect((yield* restart(retry)).accepted).toBeNull();
      expect(
        (yield* Effect.flip(
          proposeSettings(host(initialized), request(), yaml),
        )).phase,
      ).toBe("store");
    }),
  ));

test("an expired caller cannot publish either acceptance or rejection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { incoming, writer } = yield* submitted();
      const now = yield* Clock.currentTimeMillis;
      const verify: typeof authorize = (raw, req) =>
        authorize(raw, req).pipe(Effect.tap(() => TestClock.adjust("2 hours")));
      for (const warningHours of [true, false]) {
        const initial = {
          ...state,
          head,
          incoming,
          locked: { ...state.locked, warningHours },
        };
        const pending = { ...writer(initial), verify };
        const failure = yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          return yield* Effect.flip(
            verifySettingsAcceptance(pending, request()),
          );
        }).pipe(Effect.provide(TestClock.layer()));
        expect(failure.phase).toBe("access");
        expect(pending.current()).toBe(initial);
      }
    }),
  ));

test("cleanup before acceptance invalidates a retained approval even during verification", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const during of [false, true]) {
        const { incoming, cleanup, writer, currentReview } = yield* submitted();
        const initial = { ...state, head, incoming };
        if (!during) yield* cleanup;
        const pending = writer(initial);
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(
            Effect.tap(() =>
              during ? cleanup.pipe(Effect.orDie) : Effect.void,
            ),
          );
        expect(
          (yield* Effect.flip(
            verifySettingsAcceptance({ ...pending, verify }, request()),
          )).phase,
        ).toBe("conflict");
        expect(pending.current()).toBe(initial);
        const refreshed = writer({
          ...initial,
          incoming: { ...incoming, review: currentReview() },
        });
        expect(
          (yield* Effect.flip(verifySettingsAcceptance(refreshed, request())))
            .phase,
        ).toBe("evidence");
        expect((yield* restart(refreshed)).rejected.map(String)).toEqual([
          head,
        ]);
      }
    }),
  ));
