import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { type Brand, Effect, Option, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import {
  criticalReviewEvidence,
  type ReviewBodyDigest,
} from "../src/hosts/review-evidence.ts";
import {
  initializeReviewJournal,
  ReviewDispatch,
  ReviewSubmission,
  submitReview,
} from "../src/hosts/review-submit.ts";
import { pin } from "./inputs-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Dispatch = typeof ReviewDispatch.Type;
type Agent = Extract<Dispatch["role"], { _tag: "agent" }>;
const dispatchId = (name: string) =>
  ReviewDispatch.fields.dispatchId.make(hash(name));
export type Contract = [
  Has<"ReviewBodyDigest", typeof ReviewBodyDigest.Type>,
  Has<"ReviewModel", NonNullable<Agent["model"]>>,
  Has<"ReviewEffort", NonNullable<Agent["effort"]>>,
  Has<"ReviewDispatchId", Dispatch["dispatchId"]>,
  Has<"ReviewIdentity", Dispatch["identity"]>,
  Has<"ReviewAuthorityDigest", Dispatch["authority"]>,
  Has<"ReviewProvenanceDigest", Dispatch["provenance"]>,
  Has<"ReviewReceivedAt", Dispatch["receivedAt"]>,
  Has<"ReviewFindingsDigest", typeof ReviewSubmission.Type.findings>,
];

const subject = { candidate: pin, diff: hash("diff"), policy: hash("policy") };
const receipt = {
  subject,
  principal: "service:one.access",
  receivedAt: 200,
  identity: hash("one"),
  dispatchId: dispatchId("one"),
  role: { _tag: "agent", model: "gpt-6.2-sol", effort: "xhigh" },
  authority: hash("authority"),
  provenance: hash("dispatch"),
} satisfies typeof ReviewDispatch.Encoded;
const ticket = Schema.decodeSync(ReviewDispatch)(receipt);
const human = Schema.decodeSync(ReviewDispatch)({
  ...receipt,
  principal: "user:two",
  identity: hash("two"),
  dispatchId: dispatchId("two"),
  role: { _tag: "human" },
  provenance: hash("other"),
});
const approved = {
  action: "review.submit",
  subject,
  verdict: "approved",
  findings: hash("findings"),
} satisfies typeof ReviewSubmission.Encoded;
const textOf = (value: typeof ReviewSubmission.Encoded) =>
  Schema.encodeSync(Schema.fromJsonString(ReviewSubmission))(
    Schema.decodeSync(ReviewSubmission)(value),
  );
const bytes = (value: string) => new TextEncoder().encode(value);
const body = bytes(textOf(approved));
const authors = [hash("writer")];
const verified = { current: (dispatch: Dispatch) => ({ dispatch, authors }) };
const open = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(path)),
    (db) => Effect.sync(() => db.close()),
  ).pipe(
    Effect.tap((db) =>
      Effect.sync(() =>
        db.exec(
          "PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON",
        ),
      ),
    ),
  );
const database = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-review-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  const path = join(root, "review.sqlite");
  yield* open(path).pipe(
    Effect.flatMap(initializeReviewJournal),
    Effect.scoped,
  );
  return path;
});
const attempts = (db: DatabaseSync) =>
  db.prepare("SELECT * FROM main.review_attempts_v1 ORDER BY sequence").all();

test("authenticated records require independent identities, authority and exact reviewer roles", () => {
  expect(Schema.encodeSync(ReviewDispatch)(ticket)).toEqual(receipt);
  for (const fields of [
    { receivedAt: 0 },
    { authority: "missing" },
    { provenance: "none" },
    { identity: "user:one" },
    { role: { ...receipt.role, effort: 5 } },
    { dispatchId: "bad" },
    { role: { ...receipt.role, model: true } },
  ]) {
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(ReviewDispatch)({ ...receipt, ...fields }),
      ),
    ).toBe(true);
  }
});

test("record every verdict, refuse repeat principal, canonical identity or provenance after reopen", () =>
  Effect.gen(function* () {
    const path = yield* database;
    const run = (proof: Dispatch, data: Uint8Array) =>
      open(path).pipe(
        Effect.flatMap((db) => submitReview(db, verified, proof, data)),
        Effect.scoped,
      );
    for (const [index, verdict] of (
      [
        "approved",
        "approved-with-observations",
        "inconclusive",
        "changes-requested",
      ] as const
    ).entries()) {
      const proof = yield* Schema.decodeEffect(ReviewDispatch)({
        ...receipt,
        identity: hash("actor" + index),
        dispatchId: dispatchId("actor" + index),
        principal: "service:agent" + index + ".access",
        provenance: hash("run" + index),
      });
      const value = bytes(textOf({ ...approved, verdict }));
      expect(yield* run(proof, value)).toBe("recorded");
      expect(yield* run(proof, value)).toBe("refused");
    }
    expect(yield* run(ticket, body)).toBe("recorded");
    for (const other of [
      {
        ...ticket,
        identity: human.identity,
        dispatchId: dispatchId("new-principal"),
        provenance: ReviewDispatch.fields.provenance.make(
          hash("repeat-principal"),
        ),
      },
      {
        ...human,
        identity: ticket.identity,
        dispatchId: dispatchId("new-identity"),
        provenance: ReviewDispatch.fields.provenance.make(
          hash("repeat-identity"),
        ),
      },
      {
        ...human,
        dispatchId: dispatchId("new-id"),
        provenance: ticket.provenance,
      },
    ]) {
      expect(yield* run(other, body)).toBe("refused");
    }
    expect(yield* run(human, body)).toBe("recorded");
    const rows = attempts(yield* open(path));
    expect(rows.map((row) => row["disposition"])).toEqual([
      ...Array<string[]>(4).fill(["recorded", "duplicate"]).flat(),
      "recorded",
      "duplicate",
      "duplicate",
      "duplicate",
      "recorded",
    ]);
    expect(rows[8]).toMatchObject({
      sequence: 9,
      subject:
        '{"candidate":{"candidateId":"resume","contributor":"writer","specification":"Resume on sign-in","root":"apps/web","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","revision":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","source":{"scope":{"organizationId":"studio","projectId":"signup"},"provider":"artifacts","connectionId":"studio","repositoryId":"web","ref":"refs/heads/signup"},"scope":{"organizationId":"studio","projectId":"signup"},"changeId":"C-24","version":1,"proposalDigest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","generation":1},"diff":"df087996d45b03e7eb8c133c0298fd98d35113fca26aaba58612fef3cc212cad","policy":"823412d1eacb67956220e532959f0104603057c88704863ca38e7cd188fda812"}',
      body_digest:
        "fed37d8c41f89071bce73ed4e11b202155ee8f78d6053f52fd9075aece1c2740",
    });
    const saved = rows[8];
    const dispatch = saved?.["dispatch"];
    const submission = saved?.["submission"];
    if (typeof dispatch !== "string" || typeof submission !== "string")
      return yield* Effect.die("Missing v1 row");
    expect(hash(dispatch)).toBe(
      "e8a9c80008811ded83e1aa1f94105c4bd09c9527f3fb7557796bded48f29d80a",
    );
    expect(hash(submission)).toBe(
      "fed37d8c41f89071bce73ed4e11b202155ee8f78d6053f52fd9075aece1c2740",
    );
  }).pipe(Effect.scoped, Effect.runPromise));

test("bind role, complete author set, signed authority and exact current source before recording", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const current = (dispatch: unknown) => ({
      current: () => ({ dispatch, authors }),
    });
    for (const changed of [
      { role: human.role },
      { principal: human.principal },
      { provenance: human.provenance },
      { receivedAt: ticket.receivedAt + 1 },
      { identity: human.identity },
      { authority: hash("revoked") },
      { subject: { ...subject, diff: hash("amend") } },
      { subject: { ...subject, policy: hash("policy2") } },
      ...[
        { revision: "d".repeat(40) },
        { base: "d".repeat(40) },
        { source: { ...pin.source, repositoryId: "other" } },
      ].map((fields) => ({
        subject: { ...subject, candidate: { ...pin, ...fields } },
      })),
    ]) {
      expect(
        yield* submitReview(
          db,
          current({ ...ticket, ...changed }),
          ticket,
          body,
        ),
      ).toBe("refused");
    }
    const changed = bytes(
      textOf({ ...approved, subject: { ...subject, policy: hash("old") } }),
    );
    expect(yield* submitReview(db, verified, ticket, changed)).toBe("refused");
    expect(
      yield* submitReview(db, verified, { ...ticket, role: human.role }, body),
    ).toBe("refused");
    expect(
      yield* submitReview(
        db,
        {
          current: () => ({
            dispatch: ticket,
            authors: [...authors, ticket.identity],
          }),
        },
        ticket,
        body,
      ),
    ).toBe("refused");
    expect(
      yield* submitReview(
        db,
        { current: () => ({ dispatch: ticket, authors: [] }) },
        ticket,
        body,
      ),
    ).toBe("refused");
    expect(
      yield* submitReview(
        db,
        {
          current: () => {
            throw new Error("unavailable");
          },
        },
        ticket,
        body,
      ),
    ).toBe("refused");
    expect(yield* submitReview(db, verified, ticket, body)).toBe("refused");
    expect(attempts(db).map((r) => r["disposition"])).toEqual([
      ...Array<string>(11).fill("denied"),
      "stale",
      "role",
      "author",
      "denied",
      "unavailable",
      "duplicate",
    ]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("record only the digest of malformed bytes without calling the authority adapter", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    let calls = 0;
    const host = {
      current: () => {
        calls++;
        return null;
      },
    };
    const text = textOf(approved);
    const values = [
      new Uint8Array(65537),
      new Uint8Array([0xff]),
      bytes("\uFEFF" + text),
      bytes(" " + text),
      bytes(text.replace("{", '{"verdict":"changes-requested",')),
      bytes(text.replace("{", '{"role":"human",')),
      bytes(text.replace("approved", "pass")),
      bytes(text.replace(approved.findings, "bad")),
    ];
    for (const raw of values)
      expect(yield* submitReview(db, host, ticket, raw)).toBe("refused");
    expect(calls).toBe(0);
    expect(
      attempts(db).map((row) => [
        row["body_digest"],
        row["submission"],
        row["disposition"],
      ]),
    ).toEqual(values.map((value) => [hash(value), null, "invalid"]));
  }).pipe(Effect.scoped, Effect.runPromise));

test("reject nested writes, unsafe connections, missing tables and ignored inserts", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const failed = () =>
      submitReview(db, verified, ticket, body).pipe(Effect.flip);
    expect((yield* initializeReviewJournal(db).pipe(Effect.flip)).phase).toBe(
      "store",
    );
    expect(db.isTransaction).toBe(false);
    db.exec("BEGIN");
    expect((yield* failed()).phase).toBe("store");
    expect(db.isTransaction).toBe(true);
    db.exec("ROLLBACK; PRAGMA synchronous=NORMAL");
    expect((yield* failed()).phase).toBe("store");
    db.exec(
      "PRAGMA synchronous=EXTRA; CREATE TRIGGER ignore_entry BEFORE INSERT ON review_attempts_v1 BEGIN SELECT RAISE(IGNORE); END;",
    );
    expect((yield* failed()).phase).toBe("store");
    expect(attempts(db)).toHaveLength(0);
    db.exec("DROP TABLE review_attempts_v1");
    expect((yield* failed()).phase).toBe("store");
    expect(db.isTransaction).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

test("retain actual ineligible agent runs and refuse dispatch reuse with different bytes", () =>
  Effect.gen(function* () {
    const path = yield* database;
    const db = yield* open(path);
    for (const [index, fields] of [
      { effort: "high" },
      { effort: null },
      { model: "another" },
      { model: null },
    ].entries()) {
      const proof = yield* Schema.decodeEffect(ReviewDispatch)({
        ...receipt,
        role: { ...receipt.role, ...fields },
        dispatchId: dispatchId("bad" + index),
        provenance: hash("proof" + index),
      });
      expect(yield* submitReview(db, verified, proof, body)).toBe("refused");
      expect(attempts(db).at(-1)).toMatchObject({
        disposition: "ineligible",
        dispatch: yield* Schema.encodeEffect(
          Schema.fromJsonString(ReviewDispatch),
        )(proof),
      });
    }
    const again = { ...ticket, dispatchId: dispatchId("bad0") };
    expect(
      yield* submitReview(
        db,
        verified,
        again,
        bytes(textOf({ ...approved, findings: hash("changed") })),
      ),
    ).toBe("refused");
    expect(attempts(db).at(-1)?.["disposition"]).toBe("duplicate");
  }).pipe(Effect.scoped, Effect.runPromise));

test("an independent reader can block commit without leaving a partial record", () =>
  Effect.gen(function* () {
    const path = yield* database;
    yield* Effect.gen(function* () {
      const db = yield* open(path);
      const reader = yield* open(path);
      db.exec("PRAGMA busy_timeout=0");
      reader.exec("BEGIN");
      expect(attempts(reader)).toHaveLength(0);
      let reads = 0;
      const host = {
        current: (dispatch: Dispatch) => {
          reads++;
          return verified.current(dispatch);
        },
      };
      expect(
        (yield* submitReview(db, host, ticket, body).pipe(Effect.flip)).phase,
      ).toBe("store");
      expect(reads).toBe(1);
      expect(db.isTransaction).toBe(false);
      reader.exec("ROLLBACK");
    }).pipe(Effect.scoped);
    expect(attempts(yield* open(path))).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test("snapshot the authenticated handoff before returning the lazy effect to a pooled caller", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const pooled = Buffer.from(body);
    const input = { ...ticket };
    let observed: Uint8Array | undefined;
    const host = {
      current: (dispatch: Dispatch, raw: Uint8Array) => {
        observed = raw;
        return verified.current(dispatch);
      },
    };
    const pending = submitReview(db, host, input, pooled);
    pooled.fill(0);
    input.identity = human.identity;
    expect(attempts(db)).toHaveLength(0);
    expect(yield* pending).toBe("recorded");
    expect(observed).toEqual(body);
    const invalid = Buffer.alloc(body.length);
    const refusal = submitReview(db, host, human, invalid);
    invalid.set(body);
    expect(yield* refusal).toBe("refused");
    expect(
      attempts(db).map((row) => [
        row["identity"],
        row["body_digest"],
        row["disposition"],
      ]),
    ).toEqual([
      [ticket.identity, hash(body), "recorded"],
      [human.identity, hash(new Uint8Array(body.length)), "invalid"],
    ]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a host callback that drops the transaction cannot cause an autocommit", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const host = {
      current: (dispatch: Dispatch) => {
        db.exec("ROLLBACK");
        return verified.current(dispatch);
      },
    };
    expect(
      (yield* submitReview(db, host, ticket, body).pipe(Effect.flip)).phase,
    ).toBe("store");
    expect(attempts(db)).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

const opus = Schema.decodeSync(ReviewDispatch)({
  ...receipt,
  principal: "service:three.access",
  identity: hash("three"),
  dispatchId: dispatchId("three"),
  role: { ...receipt.role, model: "claude-opus-5-6" },
  provenance: hash("third"),
});
const agent = Schema.decodeSync(ReviewDispatch)({
  ...receipt,
  principal: "service:four.access",
  identity: hash("four"),
  dispatchId: dispatchId("four"),
  provenance: hash("fourth"),
});
const other = { ...agent, role: opus.role };
const attempt = (
  dispatch: Dispatch,
  submission: typeof ReviewSubmission.Encoded = approved,
) => ({ dispatch, submission, bodyDigest: hash(bytes(textOf(submission))) });
const checked = {
  subject,
  authors,
  approver: human.dispatchId,
  attempts: [
    attempt(ticket),
    attempt(opus),
    attempt(human, { ...approved, verdict: "approved-with-observations" }),
  ],
} as const;
const verify = (
  db: DatabaseSync,
  current: Parameters<typeof criticalReviewEvidence>[1]["current"] = () =>
    checked,
) => criticalReviewEvidence(db, { current }, ticket.subject);
const save = (db: DatabaseSync, proof: ReturnType<typeof attempt>) =>
  submitReview(db, verified, proof.dispatch, bytes(textOf(proof.submission)));

// Every attempt here is recorded, so only the evidence check can refuse.
test.each([
  ["a person approving", [ticket, opus, human], human, true],
  ["an agent approving", [ticket, opus, agent], agent, true],
  ["an agent on the other model approving", [ticket, opus, other], other, true],
  ["either agent on one model approving", [ticket, opus, agent], ticket, true],
  ["an approver filling a review slot", [ticket, opus, agent], opus, false],
  ["one model reviewing twice", [ticket, agent, human], human, false],
  ["a person filling a review slot", [ticket, opus, human], opus, false],
  ["an approver outside the record", [ticket, opus, agent], human, false],
] as const)("critical evidence with %s", (_, reviewers, approver, valid) =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const [one, two, three] = reviewers;
    const proofs = [attempt(one), attempt(two), attempt(three)] as const;
    for (const proof of proofs) expect(yield* save(db, proof)).toBe("recorded");
    const result = yield* verify(db, () => ({
      ...checked,
      approver: approver.dispatchId,
      attempts: proofs,
    })).pipe(Effect.option);
    expect(Option.getOrUndefined(result)?.approver).toBe(
      valid ? approver.dispatchId : undefined,
    );
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  ["a reviewer's identity", { identity: opus.identity }],
  ["a reviewer's login", { principal: opus.principal }],
  ["a reviewer's provenance", { provenance: opus.provenance }],
  ["a reviewer's dispatch", { dispatchId: opus.dispatchId }],
  [
    "an author's identity",
    { identity: ReviewDispatch.fields.identity.make(hash("writer")) },
  ],
] as const)("an approving agent cannot reuse %s", (_, reused) =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const third = { ...agent, ...reused };
    const proofs = [attempt(ticket), attempt(opus), attempt(third)] as const;
    expect(yield* save(db, proofs[0])).toBe("recorded");
    expect(yield* save(db, proofs[1])).toBe("recorded");
    expect(yield* save(db, proofs[2])).toBe("refused");
    const refused = verify(db, () => ({
      ...checked,
      approver: third.dispatchId,
      attempts: proofs,
    }));
    expect((yield* refused.pipe(Effect.flip)).phase).toBe("verify");
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("critical evidence requires three independent current reviews after restart", () =>
  Effect.gen(function* () {
    const path = yield* database;
    yield* Effect.gen(function* () {
      const db = yield* open(path);
      for (const proof of checked.attempts) {
        expect((yield* verify(db).pipe(Effect.flip)).phase).toBe("verify");
        expect(yield* save(db, proof)).toBe("recorded");
      }
    }).pipe(Effect.scoped);
    const db = yield* open(path);
    const before = attempts(db);
    expect(yield* verify(db)).toEqual({
      subject: ticket.subject,
      preset: "critical",
      approver: human.dispatchId,
      dispatches: [ticket.dispatchId, opus.dispatchId, human.dispatchId],
    });
    const [one, two, three] = checked.attempts;
    for (const current of [
      null,
      { ...checked, authors: [...authors, human.identity] },
      {
        ...checked,
        attempts: [
          { ...one, bodyDigest: hash(bytes(textOf(one.submission) + "\n")) },
          two,
          three,
        ] as const,
      },
      { ...checked, attempts: [one, one, three] as const },
      { ...checked, attempts: [two, one, three] as const },
      {
        ...checked,
        attempts: [
          one,
          two,
          attempt(
            {
              ...human,
              authority: ReviewDispatch.fields.authority.make(
                hash("other authority"),
              ),
            },
            three.submission,
          ),
        ] as const,
      },
      {
        ...checked,
        attempts: [
          one,
          two,
          attempt(human, { ...three.submission, findings: hash("edited") }),
        ] as const,
      },
      { ...checked, subject: { ...subject, diff: hash("new") } },
      { ...checked, subject: { ...subject, policy: hash("new") } },
      {
        ...checked,
        subject: {
          ...subject,
          candidate: { ...pin, revision: "e".repeat(40) },
        },
      },
    ])
      expect((yield* verify(db, () => current).pipe(Effect.flip)).phase).toBe(
        "verify",
      );
    expect(
      (yield* verify(db, () => {
        throw new Error("private cause");
      }).pipe(Effect.flip)).phase,
    ).toBe("verify");
    expect(
      (yield* verify(db, () => {
        db.exec("BEGIN");
        return checked;
      }).pipe(Effect.flip)).phase,
    ).toBe("verify");
    db.exec("ROLLBACK");
    expect(attempts(db)).toEqual(before);
    // Even a refused objection closes this clean-history rehearsal.
    expect(
      yield* save(
        db,
        attempt(
          {
            ...ticket,
            dispatchId: dispatchId("withdraw"),
            provenance: ReviewDispatch.fields.provenance.make(hash("withdraw")),
          },
          { ...approved, verdict: "changes-requested" },
        ),
      ),
    ).toBe("refused");
    expect((yield* verify(db).pipe(Effect.flip)).phase).toBe("verify");
  }).pipe(Effect.scoped, Effect.runPromise));

// All three attempts were recorded, so the evidence check must refuse them.
test.each([
  ["objects", "changes-requested", authors],
  ["is inconclusive", "inconclusive", authors],
  ["turns out to be an author", "approved", [...authors, agent.identity]],
] as const)("no critical evidence when the approver %s", (_, verdict, known) =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const proofs = [
      attempt(ticket),
      attempt(opus),
      attempt(agent, { ...approved, verdict }),
    ] as const;
    for (const proof of proofs) expect(yield* save(db, proof)).toBe("recorded");
    const refused = verify(db, () => ({
      ...checked,
      authors: known,
      approver: agent.dispatchId,
      attempts: proofs,
    }));
    expect((yield* refused.pipe(Effect.flip)).phase).toBe("verify");
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("an intact journal of three submissions cannot substitute a repeated model, blocker or inconclusive verdict", () =>
  Effect.gen(function* () {
    for (const middle of [
      attempt({ ...opus, role: ticket.role }),
      attempt(opus, { ...approved, verdict: "changes-requested" }),
      attempt(opus, { ...approved, verdict: "inconclusive" }),
    ]) {
      const db = yield* open(yield* database);
      const input = {
        ...checked,
        attempts: [checked.attempts[0], middle, checked.attempts[2]] as const,
      };
      for (const proof of input.attempts)
        expect(yield* save(db, proof)).toBe("recorded");
      expect((yield* verify(db, () => input).pipe(Effect.flip)).phase).toBe(
        "verify",
      );
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("critical evidence refuses uncommitted or inconsistent operator records", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    for (const proof of checked.attempts)
      expect(yield* save(db, proof)).toBe("recorded");
    db.exec("BEGIN");
    expect((yield* verify(db).pipe(Effect.flip)).phase).toBe("verify");
    db.exec("ROLLBACK");
    for (const column of [
      "submission",
      "body_digest",
      "dispatch",
      "subject",
      "provenance",
      "identity",
      "principal",
      "dispatch_id",
      "disposition",
    ]) {
      const original = attempts(db)[1]?.[column];
      if (typeof original !== "string")
        return yield* Effect.die("Missing column");
      const update = db.prepare(
        "UPDATE main.review_attempts_v1 SET " + column + "=? WHERE sequence=2",
      );
      update.run("changed");
      expect((yield* verify(db).pipe(Effect.flip)).phase).toBe("verify");
      update.run(original);
      expect((yield* verify(db)).preset).toBe("critical");
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("pin the requested subject before execution and reject drift even with a complete log", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    for (const proof of checked.attempts)
      expect(yield* save(db, proof)).toBe("recorded");
    const request = {
      ...ticket.subject,
      diff: ReviewDispatch.fields.subject.fields.diff.make(hash("other diff")),
    };
    const pending = criticalReviewEvidence(
      db,
      { current: () => checked },
      request,
    );
    request.diff = ticket.subject.diff;
    expect((yield* pending.pipe(Effect.flip)).phase).toBe("verify");
  }).pipe(Effect.scoped, Effect.runPromise));
