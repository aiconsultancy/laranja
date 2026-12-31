import type { DatabaseSync } from "node:sqlite";

import { Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { hash } from "./import-site.ts";
import { ReviewSubject } from "./review-floor.ts";
import {
  ReviewDispatch,
  ReviewSubmission,
  reviewerRefusal,
} from "./review-submit.ts";

const strict = { onExcessProperty: "error" } as const;
export const ReviewBodyDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ReviewBodyDigest"));
const independent = Schema.Struct({
  bodyDigest: ReviewBodyDigest,
  dispatch: ReviewDispatch,
  submission: ReviewSubmission,
});
const critical = Schema.Struct({
  subject: ReviewSubject,
  authors: Schema.Array(ReviewDispatch.fields.identity).check(
    Schema.isMinLength(1),
  ),
  // The attempt whose reviewer holds approval rights on the component.
  approver: ReviewDispatch.fields.dispatchId,
  // A clean slate of three original dispatches in journal order. Never
  // select three favourable rows out of a longer or unresolved history.
  attempts: Schema.Tuple([independent, independent, independent]),
});
type Verified = typeof critical.Type;
type Host = {
  // Re-authenticate the complete independent dispatch log, evidence bytes
  // and scope under a single exclusive operator fence. Name an approver only
  // after checking their current approval rights and their independence from
  // the authors. Otherwise return null.
  readonly current: () => typeof critical.Encoded | null;
};
const decode = Schema.decodeUnknownOption(critical, strict);
const encodeDispatch = Schema.encodeOption(
  Schema.fromJsonString(ReviewDispatch),
);
const encodeSubmission = Schema.encodeOption(
  Schema.fromJsonString(ReviewSubmission),
);
const scope = Schema.encodeOption(Schema.fromJsonString(ReviewSubject));
const same = Schema.toEquivalence(ReviewSubject);
const snapshot = Option.liftThrowable((value: typeof ReviewSubject.Type) =>
  structuredClone(value),
);

function eligible({ approver, attempts, authors, subject }: Verified) {
  const models = new Set<string>();
  for (const { dispatch, submission } of attempts) {
    if (
      !same(subject, dispatch.subject) ||
      !same(subject, submission.subject) ||
      authors.includes(dispatch.identity)
    )
      return false;
    if (
      submission.verdict !== "approved" &&
      submission.verdict !== "approved-with-observations"
    )
      return false;
    if (reviewerRefusal(dispatch)) return false;
    if (dispatch.dispatchId === approver) continue;
    if (dispatch.role._tag === "agent" && dispatch.role.model)
      models.add(dispatch.role.model);
  }
  // The approver can be a person or an agent, and never fills a reviewer
  // slot. The other two must cover both prescribed models.
  return (
    models.size === 2 &&
    attempts.some(({ dispatch }) => dispatch.dispatchId === approver) &&
    (["identity", "principal", "provenance", "dispatchId"] as const).every(
      (field) =>
        new Set(attempts.map(({ dispatch }) => dispatch[field])).size === 3,
    )
  );
}

function matches(db: DatabaseSync, verified: Verified) {
  const key = Option.getOrThrow(scope(verified.subject));
  const rows = db
    .prepare(
      "SELECT * FROM main.review_attempts_v1 WHERE subject=? ORDER BY sequence LIMIT 4",
    )
    .all(key);
  return (
    rows.length === 3 &&
    verified.attempts.every(({ dispatch, submission, bodyDigest }, index) => {
      const row = rows[index];
      const text = Option.getOrThrow(encodeSubmission(submission));
      return (
        row?.["disposition"] === "recorded" &&
        row["dispatch"] === Option.getOrThrow(encodeDispatch(dispatch)) &&
        row["principal"] === dispatch.principal &&
        row["identity"] === dispatch.identity &&
        row["provenance"] === dispatch.provenance &&
        row["dispatch_id"] === dispatch.dispatchId &&
        row["submission"] === text &&
        row["body_digest"] === bodyDigest &&
        bodyDigest === hash(text)
      );
    })
  );
}

// Read-only evidence for the critical preset. No permission, approval
// carry-forward, branch mutation, stamp or release decision.
export const criticalReviewEvidence = (
  db: DatabaseSync,
  host: Host,
  subject: typeof ReviewSubject.Type,
) => {
  const saved = snapshot(subject);
  return Effect.try({
    try: () => {
      if (db.isTransaction !== false) throw new Error("uncommitted evidence");
      const pin = saved.pipe(
        Option.flatMap(Schema.decodeOption(ReviewSubject, strict)),
        Option.getOrThrow,
      );
      const verified = Option.getOrThrow(decode(host.current()));
      if (
        db.isTransaction !== false ||
        !same(pin, verified.subject) ||
        !eligible(verified) ||
        !matches(db, verified)
      )
        throw new Error("unverified evidence");
      return {
        subject: verified.subject,
        preset: "critical" as const,
        approver: verified.approver,
        dispatches: verified.attempts.map(
          ({ dispatch }) => dispatch.dispatchId,
        ),
      };
    },
    catch: () => PlanError.make({ phase: "verify" }),
  });
};
