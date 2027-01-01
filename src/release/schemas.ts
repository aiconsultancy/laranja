import { Schema } from "effect";

import { PreviewReceipt, Proposal } from "../preview-plan/index.ts";

const { artifactDigest } = PreviewReceipt.fields;
export const Generation = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
).pipe(Schema.brand("ReleaseGeneration"));
export const Key = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
  Schema.brand("PreviewKey"),
);
export const Ticket = Schema.Struct({
  key: Key,
  artifactDigest,
  expires: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.brand("PreviewExpiry"),
  ),
});
export const EvidenceId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("EvidenceId"));
export const Principal = Schema.String.check(
  Schema.isPattern(
    /^(?:user:[a-zA-Z0-9_-]{1,128}|service:[a-zA-Z0-9_-]{1,128}\.access)$/,
  ),
).pipe(Schema.brand("PrincipalId"));

// Evidence fields remain optional for snapshots written before evidence-backed release.
export const State = Schema.Struct({
  generation: Generation,
  current: Schema.NullOr(artifactDigest),
  previous: Schema.NullOr(artifactDigest),
  currentEvidence: Schema.optionalKey(EvidenceId),
  previousEvidence: Schema.optionalKey(EvidenceId),
}).check(
  Schema.makeFilter((s) =>
    s.generation === 0
      ? s.current === null && s.previous === null
      : s.current !== null && s.current !== s.previous,
  ),
);
export const initialState = State.make({
  generation: Generation.make(0),
  current: null,
  previous: null,
});

export const Report = Schema.Struct({
  changeId: Proposal.fields.changeId,
  version: Proposal.fields.version,
  proposalDigest: PreviewReceipt.fields.proposalDigest,
  head: PreviewReceipt.fields.head,
  root: PreviewReceipt.fields.root.check(Schema.isMaxLength(4096)),
});
export const Receipt = Schema.Struct({ ...Report.fields, ...Ticket.fields });
export const Registration = Schema.Struct({
  action: Schema.Literal("register"),
  receipt: Receipt,
  candidateHead: Report.fields.head,
  generation: Generation,
});
export const Evidence = Schema.Struct({
  ...Registration.fields,
  verifier: Principal,
});
export const Promote = Schema.Struct({
  action: Schema.Literal("promote"),
  key: Key,
  evidence: EvidenceId,
  candidateHead: Report.fields.head,
  generation: Generation,
});
export type Promote = typeof Promote.Type;
// Without `to`, restore the release that the live one replaced.
export const Rollback = Schema.Struct({
  action: Schema.Literal("rollback"),
  generation: Generation,
  to: Schema.optionalKey(Generation),
});
export type Rollback = typeof Rollback.Type;
export const ReleaseCommand = Schema.Union([Promote, Rollback]);

/** Who made a release live, and how. Saved in the same write as the release. */
export const Switch = Schema.Union([
  Schema.Struct({ action: Schema.Literal("promote"), by: Principal }),
  Schema.Struct({
    action: Schema.Literal("rollback"),
    by: Principal,
    restored: Generation,
  }),
]);
export const SwitchTime = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("ReleaseSwitchTime"));
// Older gateways saved neither the actor nor, at first, the evidence.
export const ReleaseRecord = Schema.Struct({
  generation: Generation.check(Schema.isGreaterThan(0)),
  artifactDigest,
  evidence: Schema.NullOr(EvidenceId),
  switched: Schema.NullOr(Switch),
  switchedAt: Schema.NullOr(SwitchTime),
});
