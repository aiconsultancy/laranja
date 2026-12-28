import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import { Policy } from "../src/hosts/access.ts";
import { hash } from "../src/hosts/import-site.ts";
import {
  reviewAmendment,
  decideAmendment,
} from "../src/hosts/proposal-amendment.ts";
import {
  Change,
  currentCandidateEvidence,
  currentCandidatePin,
  currentSelection,
  Proposal,
  selectCandidate,
} from "../src/preview-plan/index.ts";
import { candidate } from "./hosted-client-fixture.ts";
import { scopedPolicy, scope, draft } from "./outcome-studio-fixture.ts";
import { authorize, owner, sign, issuer, audience } from "./site-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = Has<
  "AmendmentDigest",
  Effect.Success<ReturnType<typeof reviewAmendment>>["review"]
>;

const actor = Effect.fnUntraced(function* (
  token: string,
  policy: typeof Policy.Encoded = scopedPolicy,
) {
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    yield* Schema.decodeEffect(Policy)(policy),
  );
  return yield* authorize(
    encoded,
    new Request("https://example.com/", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    }),
  );
});
const approved = await sign("approver");
const reader = await sign("reader");
const bot = await sign("");
const proposalDigest = hash(JSON.stringify(draft));
const { available: _, ...input } = candidate;
const pin = {
  ...input,
  scope,
  version: draft.version,
  changeId: draft.changeId,
  proposalDigest,
};
const change = Schema.decodeUnknownSync(Change)({
  scope,
  changeId: draft.changeId,
  proposals: [{ proposal: draft, proposalDigest }],
  legacyImports: [],
  candidates: [candidate],
  evidence: [
    {
      pin,
      kind: "technical",
      detail: "All eight examples passed",
      artifactDigest: "d".repeat(64),
    },
  ],
  selections: [
    { pin, selectedBy: "reviewer", reason: "Best match for the examples" },
  ],
});
const replacement = {
  ...draft,
  version: draft.version + 1,
  examples: [...draft.examples, "Resume after the response is lost"],
};
const authors = [
  { candidateId: candidate.candidateId, principal: "user:author" },
];
const context = {
  change,
  issuer,
  audience,
  draftedBy: "service:bot.access",
  authors,
  replacement,
};
const reason = "Require a second interruption to be recoverable";

test("a separate decision preserves the selected version and records newly stale evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const impact = yield* reviewAmendment(context, yield* actor(owner));
      expect([...impact.staleEvidence]).toEqual([...change.evidence]);
      expect(impact.staleSelection).toEqual(currentSelection(change));
      const result = yield* decideAmendment(context, yield* actor(owner), {
        review: impact.review,
        reason,
      });
      const amended = yield* Schema.decodeEffect(Change)(
        yield* Schema.encodeEffect(Change)(result.change),
      );
      expect(amended.changeId).toBe(change.changeId);
      expect(amended.selections).toEqual(change.selections);
      expect(amended.evidence).toEqual([...change.evidence]);
      expect(currentCandidateEvidence(amended)).toEqual([]);
      expect(currentSelection(amended)).toBeNull();
      expect(result.receipt).toMatchObject({
        ...impact,
        reason,
        adoptedBy: "user:owner",
        scope,
      });
      const selected = impact.staleSelection;
      if (!selected) return yield* Effect.die("Missing selection");
      expect(
        (yield* selectCandidate(amended, selected).pipe(Effect.flip)).reason,
      ).toBe("stale");
      const bytes = yield* Schema.encodeEffect(Schema.fromJsonString(Proposal))(
        impact.proposal.proposal,
      );
      expect(String(impact.proposal.proposalDigest)).toBe(hash(bytes));
      expect(
        currentCandidatePin(amended, selected.pin.candidateId)?.proposalDigest,
      ).toBe(impact.proposal.proposalDigest);
      const next = yield* reviewAmendment(
        {
          ...context,
          change: amended,
          replacement: { ...replacement, version: replacement.version + 1 },
        },
        yield* actor(owner),
      );
      expect(next.staleSelection).toBeNull();
      expect(next.staleEvidence).toEqual([]);
    }),
  ));

test("the decision rechecks current approval authority and trusted independent identities", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const admin = yield* actor(owner);
      const impact = yield* reviewAmendment(context, admin);
      const decision = { review: impact.review, reason };
      const service = yield* actor(bot, {
        ...scopedPolicy,
        members: [
          ...scopedPolicy.members,
          { principal: "service:bot.access", team: "ops" },
        ],
      });
      expect(service.canApproveChange(service.principal)).toBe(true);
      expect(
        (yield* reviewAmendment(
          { ...context, draftedBy: "user:author" },
          service,
        ).pipe(Effect.flip)).phase,
      ).toBe("grant");
      for (const other of [
        yield* actor(owner, { ...scopedPolicy, grants: [] }),
        yield* actor(reader),
        yield* actor(owner, {
          ...scopedPolicy,
          changeScope: { ...scope, projectId: "elsewhere" },
        }),
      ]) {
        expect(
          (yield* decideAmendment(context, other, decision).pipe(Effect.flip))
            .phase,
        ).toBe("grant");
      }
      for (const patch of [
        { draftedBy: "user:owner" },
        {
          authors: [
            { candidateId: candidate.candidateId, principal: "user:owner" },
          ],
        },
        { audience: "b".repeat(64) },
        { issuer: "https://other.cloudflareaccess.com" },
      ]) {
        expect(
          (yield* decideAmendment(
            { ...context, ...patch },
            admin,
            decision,
          ).pipe(Effect.flip)).phase,
        ).toBe("grant");
      }
      for (const patch of [
        { authors: [] },
        { authors: [...authors, ...authors] },
        { authors: [{ candidateId: "unknown", principal: "user:author" }] },
        { replacement: draft },
        { selfApprove: true },
      ]) {
        expect(
          (yield* decideAmendment(
            { ...context, ...patch },
            admin,
            decision,
          ).pipe(Effect.flip)).phase,
        ).toBe("proposal");
      }
    }),
  ));

test("a changed proposal, contributor, head, evidence, selection or reviewer requires another review", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const admin = yield* actor(owner);
      const impact = yield* reviewAmendment(context, admin);
      const decision = { review: impact.review, reason };
      for (const patch of [
        { replacement: { ...replacement, examples: ["Skip recovery"] } },
        {
          authors: [
            { candidateId: candidate.candidateId, principal: "user:second" },
          ],
        },
        {
          change: {
            ...change,
            candidates: [{ ...candidate, revision: "f".repeat(40) }],
          },
        },
        { change: { ...change, evidence: [] } },
        { change: { ...change, selections: [] } },
      ])
        expect(
          (yield* decideAmendment(
            { ...context, ...patch },
            admin,
            decision,
          ).pipe(Effect.flip)).phase,
        ).toBe("changed");
      expect(
        (yield* decideAmendment(context, yield* actor(approved), decision).pipe(
          Effect.flip,
        )).phase,
      ).toBe("changed");
      expect(
        (yield* decideAmendment(context, admin, {
          ...decision,
          adoptedBy: "user:second",
        }).pipe(Effect.flip)).phase,
      ).toBe("proposal");
    }),
  ));
