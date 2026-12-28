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
  {
    candidateId: candidate.candidateId,
    contributors: [{ principal: "user:author" }],
  },
];
const people = [
  "owner",
  "approver",
  "first",
  "coauthor",
  "second",
  "writer",
  "another",
  "author",
].map((id) => ({ principal: "user:" + id, person: "person-" + id }));
const context = {
  people,
  change,
  issuer,
  audience,
  draftedBy: { principal: "service:bot.access", responsible: "user:writer" },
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
      expect(
        (yield* decideAmendment(
          { ...context, change: amended },
          yield* actor(owner),
          { review: impact.review, reason },
        ).pipe(Effect.flip)).phase,
      ).toBe("proposal");
      const replay = yield* reviewAmendment(
        result.receipt.reviewed,
        yield* actor(owner),
      );
      expect(replay.review).toBe(impact.review);
      expect(amended.proposals[0]).toEqual(change.proposals[0]);
      expect(amended.proposals.at(-1)?.adoption).toMatchObject({
        adoptedBy: "person-owner",
        reason,
      });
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
      expect(result.receipt.proposalBytes).toBe(bytes);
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
          { ...context, draftedBy: { principal: "user:author" } },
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
        { draftedBy: { principal: "user:owner" } },
        {
          authors: [
            {
              candidateId: candidate.candidateId,
              contributors: [{ principal: "user:owner" }],
            },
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
        { draftedBy: { principal: "service:bot.access" } },
        { authors: [] },
        { authors: [...authors, ...authors] },
        {
          authors: [
            {
              candidateId: "unknown",
              contributors: [{ principal: "user:author" }],
            },
          ],
        },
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
        { draftedBy: { ...context.draftedBy, responsible: "user:another" } },
        {
          people: people.map((row) =>
            row.principal === admin.principal
              ? { ...row, person: "different-person" }
              : row,
          ),
        },
        {
          change: {
            ...change,
            candidates: [
              { ...candidate, generation: candidate.generation + 1 },
            ],
          },
        },
        {
          change: {
            ...change,
            candidates: [{ ...candidate, available: false }],
          },
        },
        { replacement: { ...replacement, examples: ["Skip recovery"] } },
        {
          authors: [
            {
              candidateId: candidate.candidateId,
              contributors: [{ principal: "user:second" }],
            },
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

test("every author of a combined candidate and every responsible human must be independent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const admin = yield* actor(owner);
      const combined = { ...candidate, candidateId: "combined" };
      const input = {
        ...context,
        change: { ...change, candidates: [candidate, combined] },
      };
      const withAuthor = (entry: unknown) => ({
        ...input,
        authors: [
          ...authors,
          {
            candidateId: "combined",
            contributors: [{ principal: "user:first" }, entry],
          },
        ],
      });
      const valid = withAuthor({ principal: "user:coauthor" });
      const review = yield* reviewAmendment(valid, admin);
      expect(
        (yield* reviewAmendment(
          { ...valid, authors: valid.authors.toReversed() },
          admin,
        )).review,
      ).toBe(review.review);
      const decision = { review: review.review, reason };
      for (const changed of [
        withAuthor({ principal: "user:owner" }),
        withAuthor({
          principal: "service:bot.access",
          responsible: "user:owner",
        }),
        {
          ...valid,
          draftedBy: { ...context.draftedBy, responsible: "user:owner" },
        },
      ])
        expect(
          (yield* decideAmendment(changed, admin, decision).pipe(Effect.flip))
            .phase,
        ).toBe("grant");
      expect(
        (yield* decideAmendment(
          withAuthor({ principal: "user:another" }),
          admin,
          decision,
        ).pipe(Effect.flip)).phase,
      ).toBe("changed");
      expect(
        (yield* decideAmendment(
          withAuthor({ principal: "user:first" }),
          admin,
          decision,
        ).pipe(Effect.flip)).phase,
      ).toBe("proposal");
      expect(
        (yield* decideAmendment(valid, admin, decision)).receipt.authors,
      ).toHaveLength(2);
    }),
  ));

test("two signed subjects for one person cannot supply an independent decision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const primary = yield* actor(owner);
      const alias = yield* actor(approved);
      expect(primary.principal).not.toBe(alias.principal);
      const samePerson = people.map((row) =>
        row.principal === alias.principal
          ? { ...row, person: "person-owner" }
          : row,
      );
      for (const changed of [
        {
          ...context,
          people: samePerson,
          draftedBy: { principal: primary.principal },
        },
        {
          ...context,
          people: samePerson,
          authors: [
            {
              candidateId: candidate.candidateId,
              contributors: [{ principal: primary.principal }],
            },
          ],
        },
        {
          ...context,
          people: samePerson,
          draftedBy: { ...context.draftedBy, responsible: primary.principal },
        },
        {
          ...context,
          people: people.filter((row) => row.principal !== alias.principal),
        },
        {
          ...context,
          people: people.filter((row) => row.principal !== "user:author"),
        },
        { ...context, people: [...people, ...people] },
        {
          ...context,
          authors: [
            {
              candidateId: candidate.candidateId,
              contributors: [
                { ...context.draftedBy, responsible: "user:author" },
              ],
            },
          ],
        },
      ])
        expect(
          (yield* reviewAmendment(changed, alias).pipe(Effect.flip)).phase,
        ).toBe("grant");
      const contributors = [
        { principal: "user:first" },
        { principal: "user:coauthor" },
      ];
      const authors = [{ candidateId: candidate.candidateId, contributors }];
      const initial = yield* reviewAmendment({ ...context, authors }, alias);
      const reordered = yield* reviewAmendment(
        {
          ...context,
          people: people.toReversed(),
          authors: [
            {
              candidateId: candidate.candidateId,
              contributors: contributors.toReversed(),
            },
          ],
        },
        alias,
      );
      expect(reordered.review).toBe(initial.review);
    }),
  ));
