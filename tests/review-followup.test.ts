import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import { reviewFloor, ReviewSubject } from "../src/hosts/review-floor.ts";
import { reviewFollowup } from "../src/hosts/review-followup.ts";
import { pin } from "./inputs-fixture.ts";

type Check = Effect.Success<ReturnType<typeof reviewFollowup>>;
type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = [
  Has<"ReviewDeltaDigest", Check["delta"]>,
  Has<"ReviewCheckDigest", Check["verification"]>,
];

const original = {
  subject: { candidate: pin, diff: hash("before"), policy: hash("policy") },
  principal: "service:one.access",
  receivedAt: 200,
  identity: hash("reviewer"),
  dispatchId: hash("first"),
  role: { _tag: "agent", model: "gpt-6.2-sol", effort: "xhigh" },
  authority: hash("authority"),
  provenance: hash("first dispatch"),
} as const;
const next = {
  ...original.subject,
  candidate: { ...pin, generation: 2, revision: "d".repeat(40) },
  diff: hash("after"),
};
const recheck = {
  ...original,
  purpose: "focused",
  subject: next,
  receivedAt: 300,
  dispatchId: hash("second"),
  authority: hash("current"),
  provenance: hash("second dispatch"),
};
const finding = "A repeated id executes twice";
const fix = "Retain the first receipt";
const blocker = {
  original,
  authors: [hash("writer")],
  outcome: "resolved",
  submission: {
    action: "review.submit",
    subject: original.subject,
    verdict: "changes-requested",
    findings: hash(finding),
  },
  next,
  delta: hash(fix),
  verification: hash("One operation and one receipt on replay"),
  check: { _tag: "blocker", recheck },
} as const;
const wording = {
  ...blocker,
  submission: {
    ...blocker.submission,
    verdict: "approved-with-observations",
    findings: hash("Typo in title"),
  },
  delta: hash("-Releese\n+Release"),
  verification: hash("Read the changed heading and checked links"),
  check: { _tag: "wording", checkedBy: "user:editor" },
} as const;
const subject = Schema.decodeSync(ReviewSubject)(next);

test("a local wording check preserves the original verdict without a model call", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let calls = 0;
      const floor = yield* reviewFloor({
        current: Effect.succeed({
          subject: next,
          trust: "trusted",
          minimum: "high",
          impacts: ["wording"],
          mode: "disabled",
        }),
        suggest: () => {
          calls++;
          return Effect.die("unexpected request");
        },
      });
      const trace = yield* reviewFollowup(
        { current: () => wording },
        floor.subject,
      );
      expect(floor.required).toBe("high");
      expect<unknown>(trace).toEqual(wording);
      expect<string>(trace.submission.subject.candidate.revision).toBe(
        pin.revision,
      );
      expect(trace).not.toHaveProperty("verdict");
      expect(calls).toBe(0);
    }),
  ));

test("a focused reply from the original reviewer preserves the blocker and both heads", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const trace = yield* reviewFollowup({ current: () => blocker }, subject);
      expect<unknown>(trace).toEqual(blocker);
      expect(trace.submission.verdict).toBe("changes-requested");
      expect(trace.check).not.toHaveProperty("verdict");
      expect(trace.next).toEqual(subject);
      expect<string>(trace.delta).toBe(hash(fix));
      expect<string>(trace.submission.findings).toBe(hash(finding));
    }),
  ));

test("a blocker cannot be settled by a copy edit, stale dispatch or another reviewer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const replay of [
        { ...blocker, check: wording.check },
        { ...blocker, authors: [] },
        { ...blocker, authors: [recheck.identity] },
        { ...blocker, outcome: "open" },
        {
          ...blocker,
          submission: { ...blocker.submission, verdict: "inconclusive" },
        },
        {
          ...wording,
          submission: { ...wording.submission, verdict: "approved" },
        },
        {
          ...wording,
          original: {
            ...original,
            role: { ...original.role, effort: "medium" },
          },
        },
        { ...blocker, submission: wording.submission },
        { ...blocker, submission: { ...blocker.submission, subject: next } },
        { ...blocker, delta: "bad" },
        { ...blocker, verification: "" },
        { ...blocker, approved: true },
        ...[
          { subject: original.subject },
          { purpose: "full" },
          { principal: "service:two.access" },
          { identity: hash("other") },
          { role: { ...recheck.role, model: "claude-opus-5-6" } },
          { receivedAt: original.receivedAt },
          { provenance: original.provenance },
          { authority: original.authority },
          { dispatchId: original.dispatchId },
        ].map((fields) => ({
          ...blocker,
          check: { ...blocker.check, recheck: { ...recheck, ...fields } },
        })),
        null,
      ]) {
        const error = yield* reviewFollowup(
          { current: () => replay },
          subject,
        ).pipe(Effect.flip);
        expect(error.phase).toBe("verify");
      }
    }),
  ));

test("even a matching operator record cannot bridge changed policy or scope", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const changed of [
        { ...next, policy: hash("other") },
        { ...next, diff: original.subject.diff },
        ...[
          { generation: 3 },
          { revision: pin.revision },
          { base: "e".repeat(40) },
          { version: 2 },
          { proposalDigest: hash("change") },
          { root: "other" },
          { contributor: "reader" },
          { candidateId: "other" },
          { source: { ...pin.source, repositoryId: "other" } },
        ].map((fields) => ({
          ...next,
          candidate: { ...next.candidate, ...fields },
        })),
      ]) {
        const current = () => ({ ...wording, next: changed });
        const requested = yield* Schema.decodeEffect(ReviewSubject)(changed);
        expect(
          (yield* reviewFollowup({ current }, requested).pipe(Effect.flip))
            .phase,
        ).toBe("verify");
      }
      const unavailable = reviewFollowup(
        {
          current: () => {
            throw new Error("unavailable");
          },
        },
        subject,
      );
      expect((yield* unavailable.pipe(Effect.flip)).phase).toBe("verify");
      const requested = { ...subject };
      const effect = reviewFollowup({ current: () => wording }, requested);
      requested.diff = ReviewSubject.fields.diff.make(hash("replaced"));
      expect<unknown>(yield* effect).toEqual(wording);
      expect(
        (yield* reviewFollowup({ current: () => wording }, requested).pipe(
          Effect.flip,
        )).phase,
      ).toBe("verify");
    }),
  ));
