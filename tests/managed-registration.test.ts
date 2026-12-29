import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { Clock, Effect, Schema } from "effect";

import proposal from "../examples/change.json" with { type: "json" };
import { Handover } from "../src/hosts/handover.ts";
import { Comparison, selectedPin } from "../src/hosts/hosted-change.ts";
import { bundleDigest, hash } from "../src/hosts/import-site.ts";
import {
  checkManagedRegistration,
  ManagedRegistrationCheck,
} from "../src/hosts/managed-registration.ts";
import {
  ManagedJUnitEvidence,
  ManagedRun,
  ManagedRetry,
  retryManagedTest,
  finishManagedJUnit,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import {
  Registered,
  Report,
  Receipt,
  Ticket,
  submissionDigest,
} from "../src/hosts/release.ts";
import { CandidatePin } from "../src/preview-plan/index.ts";
import { common, pin, primary, script } from "./inputs-fixture.ts";
import { check, execution, setup, trees, web } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";
import { fixture, owner, policy, sign } from "./site-fixture.ts";

const original = "e".repeat(40);
const changedHead = "f".repeat(40);
const source = { ...pin.source, ref: "refs/heads/main" };
const integration = (head: string) => ({
  ...setup,
  registration: {
    pin: { ...pin, source, revision: head },
    contributions: [common, { ...primary, source, revision: head }],
  },
  catalog: { ...setup.catalog, head },
  discovery: { ...setup.discovery, head },
});
type Host = Parameters<typeof checkManagedRegistration>[1];
const sameRun = Schema.toEquivalence(ManagedRun);
const sameEvidence = Schema.toEquivalence(ManagedJUnitEvidence);
const changedTree = trees({ ...web, "bun.lock": script });
const unchanged = trees();

const rehearsal = Effect.fnUntraced(function* (
  result: "passed" | "failed" | "pending",
  changed = false,
  retry = false,
) {
  const head = changed ? changedHead : original;
  const integrated = integration(head);
  const path = yield* database;
  const writer = yield* open(path);
  const read: Host["history"]["read"] = (input) =>
    input.revision === changedHead &&
    input.source.repositoryId === pin.source.repositoryId
      ? changedTree(input)
      : unchanged(input);
  let proof: typeof ManagedJUnitEvidence.Type | undefined;
  const writerHost: Parameters<typeof finishManagedJUnit>[1] = {
    read,
    current: Effect.succeed(changed ? integrated : setup),
    eligible: () => true,
    verifiedJUnit: (_, evidence) => !!proof && sameEvidence(proof, evidence),
  };
  const entry = yield* reserveManagedTest(writer, writerHost);
  if (entry.status !== "reserved") return yield* Effect.die("Missing test");
  let { run } = entry;
  let timeout: typeof ManagedRetry.Type | undefined;
  const verifiedTimeout: NonNullable<Host["history"]["verifiedTimeout"]> = (
    _,
    evidence,
  ) => !!timeout && Schema.toEquivalence(ManagedRetry)(timeout, evidence);
  if (retry) {
    timeout = yield* Schema.decodeEffect(ManagedRetry)({
      run,
      execution,
      operator: "user:supervisor",
      reason: "timeout",
      worker: "stopped",
      durationMs: 30000,
      digest: "c".repeat(64),
    });
    run = (yield* retryManagedTest(
      writer,
      { ...writerHost, verifiedTimeout, authorizedRetry: () => true },
      timeout,
    )).run;
  }
  if (result !== "pending") {
    const bytes = readFileSync(
      new URL(
        result === "passed"
          ? "./fixtures/junit-green.xml.raw"
          : "./fixtures/junit-red.xml.raw",
        import.meta.url,
      ),
    );
    const exit = {
      run,
      execution,
      termination: "exited",
      exitCode: result === "passed" ? 0 : 1,
      durationMs: 507,
    };
    proof = yield* Schema.decodeUnknownEffect(ManagedJUnitEvidence)({
      exit,
      path: check.report,
      digest: hash(bytes),
    });
    yield* finishManagedJUnit(
      writer,
      { ...writerHost, verifiedTimeout },
      {
        exit,
        path: check.report,
        bytes,
      },
    );
  }
  const now = yield* Clock.currentTimeMillis;
  const receipt = {
    changeId: pin.changeId,
    version: pin.version,
    proposalDigest: pin.proposalDigest,
    root: pin.root,
    head: pin.revision,
    key: "c".repeat(32),
    artifactDigest: hash("retained site"),
    expires: now + 60_000,
  };
  const registration = {
    action: "register",
    candidateHead: head,
    generation: 1,
    receipt,
  };
  const destination = {
    origin: "https://example.com",
    environment: "production",
    scope: pin.scope,
    installationId: setup.installationId,
    serviceId: setup.serviceId,
  };
  const selected = {
    destination,
    preview: setup,
    integrated,
    run,
    registration,
  };
  const db = yield* open(path);
  db.exec("PRAGMA query_only=ON");
  const history: Host["history"] = {
    read,
    verifiedJUnit: writerHost.verifiedJUnit,
    verifiedTimeout,
    eligible: (_, check) => check.action === "reuse" && sameRun(run, check.run),
    authorizedHistory: (_, key) => key?.fingerprint === run.key.fingerprint,
    confirmedHistory: (_, _key, chain) =>
      !!chain.run &&
      sameRun(run, chain.run) &&
      (timeout
        ? !!chain.previous && sameRun(timeout.run, chain.previous)
        : chain.previous === null) &&
      chain.result?.result === result &&
      chain.result.durationMs === 507,
  };
  const approved = yield* Schema.decodeUnknownEffect(ManagedRegistrationCheck)(
    selected,
  );
  const host: Host = {
    current: Effect.succeed(selected),
    authorized: (current) =>
      Schema.toEquivalence(ManagedRegistrationCheck)(current, approved),
    history,
  };
  const verify = (patch: Partial<Host> = {}) =>
    checkManagedRegistration(db, { ...host, ...patch });
  return { verify, selected, host, history, registration, receipt, run, db };
});

test.each([false, true])(
  "only verified green evidence matches the integrated registration (changed inputs %s)",
  (changed) =>
    Effect.gen(function* () {
      const { verify, registration, run, history } = yield* rehearsal(
        "passed",
        changed,
      );
      const checked = yield* verify();
      expect<unknown>(checked.registration).toEqual(registration);
      expect(checked.history.test).toMatchObject({
        runId: run.id,
        status: "passed",
        originHead: changed ? changedHead : pin.revision,
        match: changed ? "same-candidate" : "matching-inputs",
      });
      expect(checked.advisory).toBe(true);
      for (const patch of [
        { verifiedJUnit: () => false },
        { eligible: () => false },
        { confirmedHistory: () => false },
        { authorizedHistory: () => false },
        { read: changed ? unchanged : changedTree },
      ]) {
        yield* Effect.flip(verify({ history: { ...history, ...patch } }));
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["failed", "pending"] as const)(
  "a %s job cannot satisfy registration",
  (status) =>
    Effect.gen(function* () {
      const { verify } = yield* rehearsal(status);
      expect((yield* Effect.flip(verify())).phase).toBe(
        status === "failed" ? "evidence" : "grant",
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("changed merge, service, receipt, generation or attempt withholds the registration", () =>
  Effect.gen(function* () {
    const { verify, selected, registration, receipt, run } =
      yield* rehearsal("passed");
    for (const patch of [
      { integrated: { ...selected.integrated, serviceId: "other" } },
      { registration: { ...registration, candidateHead: pin.revision } },
      { registration: { ...registration, generation: 2 } },
      { run: { ...run, id: "12345678-1234-4123-a123-123456789012" } },
      ...[
        { head: original },
        { key: "a".repeat(32) },
        { artifactDigest: "d".repeat(64) },
        { root: "." },
        { version: 2 },
        { changeId: "other" },
        { proposalDigest: "a".repeat(64) },
        { expires: 1 },
        { private: true },
      ].map((fields) => ({
        registration: { ...registration, receipt: { ...receipt, ...fields } },
      })),
    ]) {
      yield* Effect.flip(
        verify({ current: Effect.succeed({ ...selected, ...patch }) }),
      );
    }
    let reads = 0;
    expect(
      (yield* Effect.flip(
        verify({
          current: Effect.sync(() =>
            ++reads === 1
              ? selected
              : {
                  ...selected,
                  registration: { ...registration, generation: 2 },
                },
          ),
        }),
      )).phase,
    ).toBe("mismatch");
    expect(reads).toBe(2);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a lost operator grant during verification withholds the result", () =>
  Effect.gen(function* () {
    const { verify, host, history } = yield* rehearsal("passed");
    let current = true;
    expect(
      (yield* Effect.flip(
        verify({
          authorized: (selected) => current && host.authorized(selected),
          history: {
            ...history,
            confirmedHistory(...args) {
              current = false;
              return history.confirmedHistory(...args);
            },
          },
        }),
      )).phase,
    ).toBe("grant");
    expect(current).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["history", "attempt", "operator", "expired", "rewind"] as const)(
  "a late %s refusal withholds passing evidence after the last selection read",
  (failure) =>
    Effect.gen(function* () {
      const { verify, host, history, selected, receipt } =
        yield* rehearsal("passed");
      let reads = 0;
      const active = (kind: typeof failure) => failure !== kind || reads < 2;
      const source = yield* Clock.Clock;
      const clock: Clock.Clock = {
        currentTimeMillis: source.currentTimeMillis,
        currentTimeMillisUnsafe: () => {
          if (!active("expired")) return receipt.expires;
          if (!active("rewind")) return receipt.expires - 1000;
          return receipt.expires - 1;
        },
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        sleep: (duration) => source.sleep(duration),
      };
      const rejected = yield* Effect.flip(
        verify({
          current: Effect.sync(() => {
            reads++;
            return selected;
          }),
          authorized: (value) => active("operator") && host.authorized(value),
          history: {
            ...history,
            eligible: (...args) =>
              active("attempt") && history.eligible(...args),
            authorizedHistory: (...args) =>
              active("history") && history.authorizedHistory(...args),
          },
        }).pipe(Effect.provideService(Clock.Clock, clock)),
      );
      expect(rejected.phase).toBe("grant");
      expect(reads).toBe(2);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("the approved destination and original timeout proof travel with the passing replacement", () =>
  Effect.gen(function* () {
    const { verify, selected, history, db } = yield* rehearsal(
      "passed",
      false,
      true,
    );
    const checked = yield* verify();
    expect<unknown>(checked.destination).toEqual(selected.destination);
    expect(checked.history.test).toMatchObject({
      status: "passed",
      previous: { reason: "timeout" },
    });
    expect(
      (yield* Effect.flip(
        verify({ history: { ...history, verifiedTimeout: () => false } }),
      )).phase,
    ).toBe("grant");
    const redirected = {
      ...selected,
      destination: {
        ...selected.destination,
        origin: "https://other.example.com",
      },
    };
    expect(
      (yield* Effect.flip(verify({ current: Effect.succeed(redirected) })))
        .phase,
    ).toBe("grant");
    let calls = 0;
    expect(
      (yield* Effect.flip(
        verify({
          current: Effect.sync(() => (++calls === 1 ? selected : redirected)),
        }),
      )).phase,
    ).toBe("mismatch");
    db.exec("PRAGMA query_only=OFF");
    expect((yield* Effect.flip(verify())).phase).toBe("store");
  }).pipe(Effect.scoped, Effect.runPromise));

test("an over-permissive host cannot replace receipt fields, run or service", () =>
  Effect.gen(function* () {
    const { verify, selected, registration, receipt, run, history } =
      yield* rehearsal("passed");
    const permissive = (patch: unknown) =>
      verify({
        current: Effect.succeed(patch),
        authorized: () => true,
        history: {
          ...history,
          authorizedHistory: () => true,
          confirmedHistory: () => true,
          eligible: () => true,
          verifiedJUnit: () => true,
        },
      });
    for (const patch of [
      ...[
        { serviceId: "other" },
        { installationId: "other" },
        { scope: { ...pin.scope, projectId: "other" } },
      ].map((fields) => ({
        destination: { ...selected.destination, ...fields },
      })),
      { registration: { ...registration, candidateHead: pin.revision } },
      ...[
        { head: original },
        { changeId: "other" },
        { version: 2 },
        { root: "." },
        { proposalDigest: "a".repeat(64) },
      ].map((fields) => ({
        registration: { ...registration, receipt: { ...receipt, ...fields } },
      })),
    ]) {
      expect(
        (yield* Effect.flip(permissive({ ...selected, ...patch }))).phase,
      ).toBe("mismatch");
    }
    expect(
      (yield* Effect.flip(
        permissive({
          ...selected,
          run: { ...run, id: "12345678-1234-4123-a123-123456789012" },
        }),
      )).phase,
    ).toBe("grant");
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["passed", "failed"] as const)(
  "a signed site registration after a %s managed test keeps the retained preview and production decisions separate",
  (result) =>
    Effect.gen(function* () {
      const { verify, selected } = yield* rehearsal(result);
      const site = fixture();
      const { values, env } = site;
      const signer = (name: string) => Effect.promise(() => sign(name));
      const operator = yield* signer("");
      const reviewer = yield* signer("approver");
      const verifier = yield* signer("reader");
      const checker = yield* signer("check");
      const send = (body: unknown, token: string) =>
        Effect.promise(() => site.send(body, token));
      const call = (path: string, token: string, body?: unknown) =>
        Effect.promise(() => site.call(path, body, token));
      const prior = yield* Effect.promise(() => site.verified("Prior", 0));
      expect((yield* send(prior.promote, owner)).status).toBe(200);
      env.ACCESS_POLICY = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )({
        ...policy,
        changeScope: pin.scope,
        verifiers: ["user:reader", "user:check"],
        members: [
          ...policy.members,
          { principal: "user:approver", team: "ops" },
        ],
      });
      const change = Effect.fnUntraced(function* (
        body: unknown,
        token: string,
      ) {
        const response = yield* call("/p/change", token, body);
        expect(response.status).toBe(200);
        return yield* Schema.decodeUnknownEffect(Comparison)(
          yield* Effect.promise(() => response.json()),
        );
      });
      const { scope, changeId, version, proposalDigest, ...candidate } = pin;
      const current = yield* change(
        {
          action: "sync",
          expected: 0,
          change: {
            scope,
            changeId,
            proposals: [{ proposal, proposalDigest }],
            candidates: [{ ...candidate, available: true }],
            evidence: [],
            legacyImports: [],
            selections: [],
          },
        },
        owner,
      );
      const commonDecision = { changeId, candidateId: pin.candidateId };
      const decide = (view: typeof Comparison.Type) => ({
        ...commonDecision,
        expected: view.sequence,
        review: view.review,
      });
      const reason = "Checked the site and proposed inputs";
      const approved = yield* change(
        { ...decide(current), action: "approve", reason },
        reviewer,
      );
      const chosen = yield* change(
        { ...decide(approved), action: "select", reason },
        operator,
      );
      const report = yield* Schema.decodeEffect(Report)({
        changeId,
        version,
        proposalDigest,
        head: pin.revision,
        root: pin.root,
      });
      const html = "Selected site";
      const published = yield* send(
        {
          action: "preview",
          submission: submissionDigest(report),
          artifactDigest: bundleDigest(Buffer.from(html), null),
          html: Buffer.from(html).toString("base64"),
          css: null,
        },
        operator,
      );
      expect(published.status).toBe(200);
      const ticket = yield* Schema.decodeUnknownEffect(Ticket)(
        yield* Effect.promise(() => published.json()),
      );
      const receipt = Receipt.make({ ...report, ...ticket });
      expect(
        (yield* send({ action: "record", receipt }, operator)).status,
      ).toBe(200);

      const bytes = Effect.fnUntraced(function* (path: string, token: string) {
        const response = yield* call(path, token);
        expect(response.status).toBe(200);
        return new Uint8Array(
          yield* Effect.promise(() => response.arrayBuffer()),
        );
      });
      const preview = "/p/" + ticket.key + "/";
      expect(bundleDigest(yield* bytes(preview, verifier), null)).toBe(
        receipt.artifactDigest,
      );
      const verified = yield* change(
        { ...decide(chosen), action: "verify", receipt },
        verifier,
      );
      const order = yield* Schema.decodeUnknownEffect(ManagedRegistrationCheck)(
        {
          ...selected,
          registration: { ...selected.registration, receipt },
        },
      );
      const original = order.preview.registration.pin;
      const retained = selectedPin(verified, original.candidateId);
      if (!retained || !Schema.toEquivalence(CandidatePin)(retained, original))
        return yield* Effect.die("Missing selection");
      expect(verified.candidates[0].preview?.status).toBe("verified");
      // This fixture supplies separately retained output for the integrated
      // service. The test fingerprint alone cannot establish byte equivalence.
      const expected = bundleDigest(Buffer.from("Selected site"), null);
      expect(bundleDigest(yield* bytes(preview, checker), null)).toBe(expected);
      expect((yield* call(preview + "styles.css", checker)).status).toBe(404);
      const before = new Map(values);
      const preflight = verify({
        current: Effect.succeed(order),
        authorized: (value) =>
          Schema.toEquivalence(ManagedRegistrationCheck)(order, value) &&
          value.registration.receipt.artifactDigest === expected,
      });
      if (result === "failed") {
        expect((yield* Effect.flip(preflight)).phase).toBe("evidence");
        expect(values).toEqual(before);
        expect(Buffer.from(yield* bytes("/", owner)).toString()).toBe("Prior");
        return;
      }
      const { registration } = yield* preflight;
      expect(values).toEqual(before);
      const saved = yield* send(registration, checker);
      expect(saved.status).toBe(200);
      const proof = yield* Schema.decodeUnknownEffect(Registered)(
        yield* Effect.promise(() => saved.json()),
      );
      expect(values.get("release")).toBe(before.get("release"));
      const handoff = yield* call("/p/handover", owner);
      const { previews } = yield* Schema.decodeUnknownEffect(Handover)(
        yield* Effect.promise(() => handoff.json()),
      );
      const action = previews.find((p) => p.key === receipt.key)?.promotion;
      expect(action).toEqual({
        action: "promote",
        key: receipt.key,
        generation: registration.generation,
        candidateHead: registration.candidateHead,
        evidence: proof.evidence,
      });
      expect((yield* send(action, checker)).status).toBe(403);
      expect((yield* send(action, owner)).status).toBe(200);
      expect(bundleDigest(yield* bytes("/", owner), null)).toBe(expected);
      expect(
        (yield* send({ action: "rollback", generation: 2 }, owner)).status,
      ).toBe(200);
      expect(Buffer.from(yield* bytes("/", owner)).toString()).toBe("Prior");
      const status = yield* send({ action: "status" }, owner);
      expect(yield* Effect.promise<unknown>(() => status.json())).toMatchObject(
        { generation: 3, current: prior.artifactDigest },
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);
