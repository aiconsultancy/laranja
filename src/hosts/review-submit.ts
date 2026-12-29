import type { DatabaseSync } from "node:sqlite";

import { Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { Principal } from "../release/index.ts";
import { hash } from "./import-site.ts";
import { ReviewSubject } from "./review-floor.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Identity = digest.pipe(Schema.brand("ReviewIdentity"));
const descriptor = Schema.String.check(Schema.isMaxLength(256));
const role = Schema.TaggedUnion({
  human: {},
  agent: {
    model: Schema.NullOr(descriptor.pipe(Schema.brand("ReviewModel"))),
    effort: Schema.NullOr(descriptor.pipe(Schema.brand("ReviewEffort"))),
  },
});

// Authenticated dispatcher record, never decoded from the contribution.
// Canonical identities span issuer aliases, models and delegated accounts.
export const ReviewDispatch = Schema.Struct({
  subject: ReviewSubject,
  principal: Principal,
  receivedAt: Schema.Natural.check(Schema.isGreaterThan(0)).pipe(
    Schema.brand("ReviewReceivedAt"),
  ),
  identity: Identity,
  dispatchId: digest.pipe(Schema.brand("ReviewDispatchId")),
  role,
  authority: digest.pipe(Schema.brand("ReviewAuthorityDigest")),
  provenance: digest.pipe(Schema.brand("ReviewProvenanceDigest")),
});
export const ReviewSubmission = Schema.Struct({
  action: Schema.Literal("review.submit"),
  subject: ReviewSubject,
  verdict: Schema.Literals([
    "approved",
    "approved-with-observations",
    "changes-requested",
    "inconclusive",
  ]),
  findings: digest.pipe(Schema.brand("ReviewFindingsDigest")),
});
const Authority = Schema.Struct({
  dispatch: ReviewDispatch,
  authors: Schema.Array(Identity).check(Schema.isMinLength(1)),
});
const strict = { onExcessProperty: "error" } as const;
const same = Schema.toEquivalence(ReviewDispatch);
const sameSubject = Schema.toEquivalence(ReviewSubject);
const submission = Schema.fromJsonString(ReviewSubmission);
const decode = Schema.decodeOption(submission, strict);
const encode = Schema.encodeOption(submission);
const authority = Schema.decodeUnknownOption(Authority, strict);
const scope = Schema.encodeOption(Schema.fromJsonString(ReviewSubject));
const ticketFrom = Schema.decodeOption(ReviewDispatch, strict);
const record = Schema.encodeOption(Schema.fromJsonString(ReviewDispatch));
const store = () => PlanError.make({ phase: "store" });

function write<A>(db: DatabaseSync, append: () => A) {
  if (
    db.isTransaction !== false ||
    db.prepare("PRAGMA main.synchronous").get()?.["synchronous"] !== 3 ||
    db.prepare("PRAGMA main.journal_mode").get()?.["journal_mode"] !==
      "delete" ||
    db.prepare("PRAGMA fullfsync").get()?.["fullfsync"] !== 1
  )
    throw new Error("dedicated durable connection required");
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = append();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

// Provision once under operator custody. Never initialise on a failed open.
export const initializeReviewJournal = (db: DatabaseSync) =>
  Effect.try({
    try: () =>
      write(db, () =>
        db.exec(`
      CREATE TABLE main.review_attempts_v1 (
        sequence INTEGER PRIMARY KEY,
        subject TEXT NOT NULL, principal TEXT NOT NULL, identity TEXT NOT NULL,
        dispatch_id TEXT NOT NULL, provenance TEXT NOT NULL, dispatch TEXT NOT NULL, body_digest TEXT NOT NULL,
        submission TEXT, disposition TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX main.review_identity ON review_attempts_v1(subject,identity) WHERE disposition='recorded';
      CREATE UNIQUE INDEX main.review_principal ON review_attempts_v1(subject,principal) WHERE disposition='recorded';
      CREATE INDEX main.review_dispatch ON review_attempts_v1(dispatch_id);
      CREATE INDEX main.review_provenance ON review_attempts_v1(provenance);
      `),
      ),
    catch: store,
  });

type Dispatch = typeof ReviewDispatch.Type;
type Host = {
  // At admission recheck access, independent provenance, the exact submitted
  // bytes and findings, current candidate, policy and the complete author set.
  readonly current: (dispatch: Dispatch, bytes: Uint8Array) => unknown;
};
export function reviewerRefusal(ticket: Dispatch) {
  if (ticket.principal.startsWith("user:") !== (ticket.role._tag === "human"))
    return "role";
  if (
    ticket.role._tag === "agent" &&
    (ticket.role.effort !== "xhigh" ||
      (ticket.role.model !== "claude-opus-5-6" &&
        ticket.role.model !== "gpt-6.2-sol"))
  )
    return "ineligible";
  return;
}
function classify(
  host: Host,
  ticket: Dispatch,
  bytes: Uint8Array,
  value: typeof ReviewSubmission.Type | undefined,
) {
  if (!value) return "invalid";
  if (!sameSubject(ticket.subject, value.subject)) return "stale";
  const reason = reviewerRefusal(ticket);
  if (reason) return reason;
  const now = Option.getOrUndefined(
    authority(host.current(structuredClone(ticket), bytes.slice())),
  );
  if (!now || !same(now.dispatch, ticket)) return "denied";
  if (now.authors.includes(ticket.identity)) return "author";
  return "recorded";
}

function submitted(bytes: Uint8Array) {
  if (bytes.length > 65536) return;
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const value = Option.getOrUndefined(decode(text));
  if (!value || Option.getOrUndefined(encode(value)) !== text) return;
  const normalized = new TextEncoder().encode(text);
  if (
    normalized.length === bytes.length &&
    normalized.every((n, i) => n === bytes[i])
  )
    return value;
  return undefined;
}

// The caller may immediately reuse its receive buffer. Only the snapshot
// happens eagerly. Even the verifier receives separate copies.
const snapshot = Option.liftThrowable((ticket: Dispatch, raw: Uint8Array) => ({
  bytes: new Uint8Array(raw),
  ticket: structuredClone(ticket),
}));

// A single, pre-authenticated request at the operator boundary. Keep the
// host fence stable through COMMIT. A row is evidence, never permission.
export const submitReview = (
  db: DatabaseSync,
  host: Host,
  authenticated: Dispatch,
  raw: Uint8Array,
) => {
  const saved = snapshot(authenticated, raw);
  if (Option.isNone(saved)) return Effect.fail(store());
  const { bytes, ticket: input } = saved.value;
  return Effect.try({
    try: () => {
      const ticket = Option.getOrThrow(ticketFrom(input));
      const dispatch = Option.getOrThrow(record(ticket));
      const subject = Option.getOrThrow(scope(ticket.subject));

      const fingerprint = hash(bytes);
      const canonical = submitted(bytes);
      return write(db, () => {
        const { principal, identity, dispatchId, provenance } = ticket;
        let disposition:
          | ReturnType<typeof classify>
          | "unavailable"
          | "duplicate";
        try {
          disposition = classify(host, ticket, bytes, canonical);
        } catch {
          disposition = "unavailable";
        }
        if (!db.isTransaction) throw new Error("review transaction lost");
        if (
          disposition === "recorded" &&
          db
            .prepare(
              "SELECT 1 FROM main.review_attempts_v1 WHERE dispatch_id=? OR provenance=? OR (disposition='recorded' AND subject=? AND (identity=? OR principal=?)) LIMIT 1",
            )
            .get(dispatchId, provenance, subject, identity, principal)
        )
          disposition = "duplicate";
        const insert = db
          .prepare(
            "INSERT INTO main.review_attempts_v1 (subject,principal,identity,dispatch_id,provenance,dispatch,body_digest,submission,disposition) VALUES (?,?,?,?,?,?,?,?,?)",
          )
          .run(
            subject,
            principal,
            identity,
            dispatchId,
            provenance,
            dispatch,
            fingerprint,
            canonical ? Option.getOrThrow(encode(canonical)) : null,
            disposition,
          );
        if (insert.changes !== 1) throw new Error("attempt missing");
        return disposition === "recorded"
          ? ("recorded" as const)
          : ("refused" as const);
      });
    },
    catch: store,
  });
};
