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
import { ManagedTestSetup } from "../src/hosts/managed-results.ts";
import {
  ManagedJUnitEvidence,
  ManagedCommandExit,
  finishManagedCommand,
  ManagedRun,
  ManagedRetry,
  retryManagedTest,
  finishManagedJUnit,
  reserveManagedTest,
  reserveIntegratedTest,
} from "../src/hosts/managed-runs.ts";
import {
  evidencePath,
  offerPath,
  readEvidence,
} from "../src/hosts/release-evidence.ts";
import { Origin } from "../src/hosts/release-origin.ts";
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
  const proofs: (typeof ManagedJUnitEvidence.Type)[] = [];
  const writerHost: Parameters<typeof finishManagedJUnit>[1] = {
    read,
    current: Effect.succeed(changed ? integrated : setup),
    eligible: () => true,
    verifiedJUnit: (_, evidence) =>
      proofs.some((proof) => sameEvidence(proof, evidence)),
  };
  let timeout: typeof ManagedRetry.Type | undefined;
  const verifiedTimeout: NonNullable<Host["history"]["verifiedTimeout"]> = (
    _,
    evidence,
  ) => !!timeout && Schema.toEquivalence(ManagedRetry)(timeout, evidence);
  const finish = Effect.fnUntraced(function* (
    run: typeof ManagedRun.Type,
    result: "passed" | "failed",
    preview: boolean,
  ) {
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
    proofs.push(
      yield* Schema.decodeUnknownEffect(ManagedJUnitEvidence)({
        exit,
        path: check.report,
        digest: hash(bytes),
      }),
    );
    yield* finishManagedJUnit(
      writer,
      {
        ...writerHost,
        current: preview ? Effect.succeed(setup) : writerHost.current,
        verifiedTimeout,
      },
      {
        exit,
        path: check.report,
        bytes,
      },
    );
  });
  const first = yield* reserveManagedTest(writer, {
    ...writerHost,
    current: Effect.succeed(setup),
  });
  if (first.status !== "reserved")
    return yield* Effect.die("Missing preview test");
  let { run } = first;
  const sameSetup = Schema.toEquivalence(ManagedTestSetup);
  const from = yield* Schema.decodeEffect(ManagedTestSetup)(setup);
  const to = yield* Schema.decodeUnknownEffect(ManagedTestSetup)(integrated);
  const compare: Parameters<typeof reserveIntegratedTest>[1] = {
    ...writerHost,
    current: Effect.succeed({ preview: setup, integrated }),
    authorized: (pair) =>
      sameSetup(pair.preview, from) && sameSetup(pair.integrated, to),
    verifiedTimeout,
  };
  if (changed) {
    yield* finish(first.run, "passed", true);
    const replacement = yield* reserveIntegratedTest(writer, compare);
    expect(replacement.plan).toMatchObject({
      status: "replan",
      reason: "changed-inputs",
    });
    if (replacement.attempt?.status !== "reserved")
      return yield* Effect.die("Missing integrated test");
    run = replacement.attempt.run;
    expect(run.key.fingerprint).not.toBe(first.run.key.fingerprint);
    expect(run.pin.revision).toBe(to.registration.pin.revision);
  }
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
    yield* finish(run, result, false);
    const replay = yield* reserveIntegratedTest(writer, compare);
    expect(replay.plan.status).toBe(changed ? "replan" : "matching-inputs");
    expect(replay.attempt).toMatchObject({
      status: "reused",
      result,
      origin: { head: run.pin.revision, key: run.key },
    });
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

test("an unresolved preview review holds registration even with green integrated evidence", () =>
  Effect.gen(function* () {
    const { verify, selected } = yield* rehearsal("passed", true);
    const order = {
      ...selected,
      preview: { ...setup, catalog: { ...setup.catalog, images: [] } },
    };
    const refusal = yield* Effect.flip(
      verify({
        authorized: () => true,
        current: Effect.succeed(order),
      }),
    );
    expect(refusal.phase).toBe("mismatch");
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  "history",
  "attempt",
  "operator",
  "expired",
  "rewind",
  "report",
  "timeout",
  "chain",
] as const)(
  "a late %s refusal withholds passing evidence after the last selection read",
  (failure) =>
    Effect.gen(function* () {
      const { verify, host, history, selected, receipt } = yield* rehearsal(
        "passed",
        true,
        true,
      );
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
            verifiedJUnit: (...args) =>
              active("report") && history.verifiedJUnit?.(...args) === true,
            verifiedTimeout: (...args) =>
              active("timeout") && history.verifiedTimeout?.(...args) === true,
            confirmedHistory: (...args) =>
              active("chain") && history.confirmedHistory(...args),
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

test("command-only proof is needed on the original run even when the test key matches", () =>
  Effect.gen(function* () {
    const { selected } = yield* rehearsal("passed");
    const test = {
      required: true,
      approved: [{ command: "unit", report: null }],
    };
    const preview = { ...setup, catalog: { ...setup.catalog, test } };
    const integrated = {
      ...selected.integrated,
      catalog: { ...selected.integrated.catalog, test },
    };
    const path = yield* database;
    const writer = yield* open(path);
    const host = {
      current: Effect.succeed(preview),
      read: unchanged,
      eligible: () => true,
    };
    const job = yield* reserveManagedTest(writer, host);
    if (job.status !== "reserved") return yield* Effect.die("Missing command");
    const { run } = job;
    const exit = yield* Schema.decodeEffect(ManagedCommandExit)({
      run,
      execution,
      termination: "exited",
      exitCode: 0,
      durationMs: 507,
    });
    const exact = Schema.toEquivalence(ManagedCommandExit);
    yield* finishManagedCommand(
      writer,
      { ...host, verified: (_, receipt) => exact(receipt, exit) },
      exit,
    );
    const order = yield* Schema.decodeUnknownEffect(ManagedRegistrationCheck)({
      ...selected,
      preview,
      integrated,
      run,
    });
    const reader = yield* open(path);
    reader.exec("PRAGMA query_only=ON");
    let retained = exit;
    const check = (db: typeof reader) =>
      checkManagedRegistration(db, {
        current: Effect.succeed(order),
        authorized: (value) =>
          Schema.toEquivalence(ManagedRegistrationCheck)(order, value),
        history: {
          read: unchanged,
          authorizedHistory: () => true,
          confirmedHistory: () => true,
          eligible: (selection, attempt) =>
            attempt.action === "reuse" &&
            !!selection.execution &&
            exact(retained, {
              run: attempt.run,
              execution: selection.execution,
              termination: "exited",
              exitCode: attempt.result.result === "passed" ? 0 : 1,
              durationMs: attempt.result.durationMs,
            }),
        },
      });
    expect((yield* check(reader)).history.test).toMatchObject({
      runId: run.id,
      status: "passed",
    });
    const empty = yield* open(yield* database);
    empty.exec("PRAGMA query_only=ON");
    expect((yield* Effect.flip(check(empty))).phase).toBe("grant");
    for (const patch of [
      { durationMs: 508 },
      { exitCode: 1 },
      { execution: { ...exit.execution, commandDigest: "c".repeat(64) } },
      { run: { ...run, id: "12345678-1234-4123-a123-123456789012" } },
    ]) {
      retained = yield* Schema.decodeUnknownEffect(ManagedCommandExit)({
        ...exit,
        ...patch,
      });
      expect((yield* Effect.flip(check(reader))).phase).toBe("grant");
    }
  }).pipe(Effect.scoped, Effect.runPromise));

// The public example stands in for independently approved integrated
// output. Simulate the publisher returning a different stylesheet too.
test.each([
  "passed",
  "failed",
  "changed HTML",
  "changed CSS",
  "new inputs",
  "red integration",
] as const)(
  "a signed site registration keeps preview and production decisions separate (%s)",
  (result) =>
    Effect.gen(function* () {
      const changed = result === "new inputs" || result === "red integration";
      const failed = result === "failed" || result === "red integration";
      const { verify, selected, db } = yield* rehearsal(
        failed ? "failed" : "passed",
        changed,
      );
      const rows = () =>
        db
          .prepare("SELECT entry FROM managed_tests ORDER BY fingerprint")
          .all();
      const originalRows = rows();
      expect(originalRows).toHaveLength(changed ? 2 : 1);
      const site = fixture();
      const { values, env } = site;
      const signer = (name: string) => Effect.promise(() => sign(name));
      const publisher = yield* signer("");
      const reviewer = yield* signer("approver");
      const verifier = yield* signer("reader");
      const checker = yield* signer("check");
      const unrelated = yield* signer("prod");
      const readers = [publisher, reviewer, verifier, checker, unrelated];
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
          ...policy.members.filter(
            ({ principal }) => principal !== "user:prod",
          ),
          { principal: "user:approver", team: "approval" },
        ],
        grants: [
          ...policy.grants.filter(({ team }) => team !== "prod"),
          { team: "approval", preview: "Admin", production: null },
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
        publisher,
      );
      const report = yield* Schema.decodeEffect(Report)({
        changeId,
        version,
        proposalDigest,
        head: pin.revision,
        root: pin.root,
      });
      const asset = (name: string) =>
        readFileSync(new URL("../examples/welcome/" + name, import.meta.url));
      const html =
        result === "changed HTML"
          ? Buffer.from("Different page")
          : asset("index.html");
      const css =
        result === "changed CSS"
          ? Buffer.from("body { color: red }")
          : asset("styles.css");
      const published = yield* send(
        {
          action: "preview",
          submission: submissionDigest(report),
          artifactDigest: bundleDigest(html, css),
          html: html.toString("base64"),
          css: css.toString("base64"),
        },
        publisher,
      );
      expect(published.status).toBe(200);
      const ticket = yield* Schema.decodeUnknownEffect(Ticket)(
        yield* Effect.promise(() => published.json()),
      );
      const receipt = Receipt.make({ ...report, ...ticket });
      expect(
        (yield* send({ action: "record", receipt }, publisher)).status,
      ).toBe(200);

      const bytes = Effect.fnUntraced(function* (path: string, token: string) {
        const response = yield* call(path, token);
        expect(response.status).toBe(200);
        return new Uint8Array(
          yield* Effect.promise(() => response.arrayBuffer()),
        );
      });
      const preview = "/p/" + ticket.key + "/";
      const served = Effect.fnUntraced(function* (path: string, token: string) {
        return bundleDigest(
          yield* bytes(path, token),
          yield* bytes(path + "styles.css", token),
        );
      });
      expect(yield* served(preview, verifier)).toBe(receipt.artifactDigest);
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
      const previewPin = order.preview.registration.pin;
      const retained = selectedPin(verified, previewPin.candidateId);
      if (
        !retained ||
        !Schema.toEquivalence(CandidatePin)(retained, previewPin)
      )
        return yield* Effect.die("Missing selection");
      expect(verified.candidates[0].preview).toMatchObject({
        status: "verified",
        ticket,
        verifier: "user:reader",
      });
      // This fixture reads the expected output again for the integrated
      // service. The test fingerprint alone cannot establish byte equivalence.
      const expected = bundleDigest(asset("index.html"), asset("styles.css"));
      const actual = yield* served(preview, checker);
      expect(actual).toBe(receipt.artifactDigest);
      const before = new Map(values);
      const preflight = verify({
        current: Effect.succeed(order),
        authorized: (value) =>
          Schema.toEquivalence(ManagedRegistrationCheck)(order, value) &&
          actual === expected,
      });
      const writes: string[] = [];
      const put = env.STORE.put.bind(env.STORE);
      env.STORE.put = (key, value, options) => {
        writes.push(key);
        return put(key, value, options);
      };
      let registrations = 0;
      const register = Effect.gen(function* () {
        const { registration, destination } = yield* preflight;
        expect(destination.origin).toBe(Origin.make("https://example.com"));
        expect<unknown>(destination.scope).toEqual(pin.scope);
        expect(values).toEqual(before);
        registrations++;
        return {
          registration,
          destination,
          saved: yield* send(registration, checker),
        };
      });
      const outcome = yield* Effect.result(register);
      expect(rows()).toEqual(originalRows);
      if (result !== "passed" && result !== "new inputs") {
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { phase: failed ? "evidence" : "grant" },
        });
        expect(registrations).toBe(0);
        expect(writes).toEqual([]);
        expect(values).toEqual(before);
        expect(Buffer.from(yield* bytes("/", owner)).toString()).toBe("Prior");
        return;
      }
      if (outcome._tag === "Failure") return yield* outcome.failure;
      const { registration, destination, saved } = outcome.success;
      expect(registrations).toBe(1);
      expect(saved.status).toBe(200);
      const proof = yield* Schema.decodeUnknownEffect(Registered)(
        yield* Effect.promise(() => saved.json()),
      );
      expect(values.get("release")).toBe(before.get("release"));
      const evidence = yield* readEvidence(env.STORE, proof.evidence);
      expect(evidence).toMatchObject({
        ...registration,
        verifier: "user:check",
        selection: {
          approvedBy: "user:approver",
          selectedBy: "service:bot.access",
          verifiedBy: "user:reader",
          candidateId: previewPin.candidateId,
          generation: previewPin.generation,
          sequence: chosen.sequence,
        },
      });
      const handoff = yield* call("/p/handover", owner);
      expect(handoff.status).toBe(200);
      const { previews } = yield* Schema.decodeUnknownEffect(Handover)(
        yield* Effect.promise(() => handoff.json()),
      );
      const offered = previews.find((p) => p.key === receipt.key);
      expect(offered).toMatchObject({
        ...receipt,
        url: destination.origin + preview,
        evidence: {
          id: proof.evidence,
          candidateHead: registration.candidateHead,
        },
        blockers: [],
        nextActions: ["review-outcome", "promote"],
      });
      const action = offered?.promotion;
      expect(action).toEqual({
        action: "promote",
        key: receipt.key,
        generation: registration.generation,
        candidateHead: registration.candidateHead,
        evidence: proof.evidence,
      });
      expect(writes).toEqual([
        evidencePath(proof.evidence),
        offerPath(receipt, registration.generation),
      ]);
      writes.length = 0;
      const altered = {
        ...registration,
        receipt: { ...receipt, expires: receipt.expires - 1 },
      };
      expect((yield* send(altered, checker)).status).toBe(412);
      expect(writes).toEqual([]);
      for (const token of [publisher, reviewer, owner, unrelated])
        expect((yield* send(registration, token)).status).toBe(403);
      expect(writes).toEqual([]);
      for (const token of readers)
        expect((yield* send(action, token)).status).toBe(403);
      expect(writes).toEqual([]);
      expect((yield* send(action, owner)).status).toBe(200);
      expect(yield* served("/", owner)).toBe(expected);
      const live = yield* send({ action: "status" }, owner);
      expect(yield* Effect.promise<unknown>(() => live.json())).toMatchObject({
        generation: 2,
        current: receipt.artifactDigest,
        currentEvidence: proof.evidence,
        previous: prior.artifactDigest,
        previousEvidence: prior.promote.evidence,
      });
      const rollback = { action: "rollback", generation: 2 };
      for (const token of readers)
        expect((yield* send(rollback, token)).status).toBe(403);
      expect(writes).toEqual(["releases/1", "release"]);
      expect((yield* send(rollback, owner)).status).toBe(200);
      expect(Buffer.from(yield* bytes("/", owner)).toString()).toBe("Prior");
      expect(writes).toEqual([
        "releases/1",
        "release",
        "releases/2",
        "release",
      ]);
      expect(rows()).toEqual(originalRows);
      expect(yield* served(preview, verifier)).toBe(expected);
      const status = yield* send({ action: "status" }, owner);
      expect(yield* Effect.promise<unknown>(() => status.json())).toEqual({
        generation: 3,
        previous: null,
        current: prior.artifactDigest,
        currentEvidence: prior.promote.evidence,
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);
