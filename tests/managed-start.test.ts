import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import {
  type Brand,
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Schema,
} from "effect";

import { GithubApp } from "../src/hosts/github-app.ts";
import {
  connectGithub,
  GithubBinding,
  GithubPlan,
  receiveGithub,
  refreshGithub,
} from "../src/hosts/github-change.ts";
import { ManagedTestSetup } from "../src/hosts/managed-results.ts";
import { ManagedRun, reserveManagedTest } from "../src/hosts/managed-runs.ts";
import {
  CandidatePin,
  currentCandidatePin,
  PlanError,
  ProposalRevision,
  Revision,
} from "../src/preview-plan/index.ts";
import { common, pin } from "./inputs-fixture.ts";
import { check, setup, trees } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";
import {
  beginStart,
  inspectStart,
  provisionStart,
  StartEpoch,
} from "./managed-start-custody.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = Has<"ManagedStartEpoch", typeof StartEpoch.Type>;

const binding = Schema.decodeSync(GithubBinding)({
  scope: pin.scope,
  connection: {
    appId: 1,
    installationId: 2,
    accountId: 3,
    repositoryId: 4,
    repository: "studio/signup",
  },
  baseBranch: "main",
});
const proposal = Schema.decodeSync(ProposalRevision)({
  proposal: {
    changeId: pin.changeId,
    version: 1,
    owner: "editor",
    intent: "Resume signup",
    outcome: "Returning visitors continue",
    constraints: [],
    examples: ["Saved draft"],
    evidence: ["Check the link"],
  },
  proposalDigest: pin.proposalDigest,
});
const plan = Schema.decodeSync(GithubPlan)({
  base: pin.base,
  candidates: [
    {
      candidateId: pin.candidateId,
      branch: "signup",
      contributor: pin.contributor,
      specification: pin.specification,
      root: pin.root,
    },
  ],
});
const candidate = plan.candidates[0];
const redeliveryId = "12345678-9abc-4def-89ab-000000000002";
const secret = "synthetic webhook fixture";
const moved = Revision.make("e".repeat(40));

function push(
  after = pin.revision,
  ref = "refs/heads/signup",
  installation = 2,
) {
  const body = Buffer.from(
    JSON.stringify({
      installation: { id: installation },
      repository: {
        id: 4,
        full_name: "studio/signup",
        owner: { id: 3, login: "studio" },
      },
      ref,
      before: pin.base,
      after,
      deleted: false,
    }),
  );
  return {
    body,
    event: "push",
    deliveryId: "12345678-9abc-4def-89ab-000000000001",
    signature:
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
  };
}

const service = {
  ...setup,
  catalog: {
    ...setup.catalog,
    test: { required: true, approved: [{ ...check, report: null }] },
  },
};
const sameSetup = Schema.toEquivalence(ManagedTestSetup);
const samePin = Schema.toEquivalence(CandidatePin);
const stale = () => PlanError.make({ phase: "changed" });
const sameRun = Schema.toEquivalence(ManagedRun);

const fixture = Effect.gen(function* () {
  const path = yield* database;
  // The host must withdraw the fence on any move, even away and back.
  const refs: {
    base: typeof Revision.Type;
    head: typeof Revision.Type | null;
    allowed: boolean;
    epoch: typeof StartEpoch.Type;
    reads: number;
    trees: number;
    duringRead?: Effect.Effect<never>;
  } = {
    base: plan.base,
    head: Revision.make(pin.revision),
    allowed: true,
    epoch: StartEpoch.make(0),
    reads: 0,
    trees: 0,
  };
  const layer = Layer.mock(GithubApp, {
    readCandidates: (request) =>
      Effect.sync(() => {
        expect(request).toEqual({
          connection: binding.connection,
          baseBranch: binding.baseBranch,
          candidateBranches: [candidate.branch],
          pinnedBase: plan.base,
        });
        refs.reads++;
        return {
          base: refs.base,
          candidates: new Map([[candidate.branch, refs.head]]),
        };
      }).pipe(Effect.tap(() => refs.duringRead ?? Effect.void)),
  });
  const workspace = yield* connectGithub(binding, proposal, plan).pipe(
    Effect.provide(layer),
  );
  const queued = currentCandidatePin(workspace.change, candidate.candidateId);
  if (!queued?.source) return yield* stale();
  // One independently approved service and complete source registration.
  const approved = yield* Schema.decodeEffect(ManagedTestSetup)({
    ...service,
    registration: {
      pin: queued,
      contributions: [
        {
          source: queued.source,
          base: queued.base,
          revision: queued.revision,
          paths: [queued.root, "shared/styles"],
        },
      ],
    },
  });
  const operator = {
    stopped: false,
    current: yield* Schema.decodeEffect(ManagedTestSetup)(approved),
  };
  yield* open(path).pipe(
    Effect.flatMap((db) =>
      provisionStart(db, { workspace, approved, epoch: refs.epoch }),
    ),
    Effect.scoped,
  );
  const inspect = open(path).pipe(Effect.flatMap(inspectStart), Effect.scoped);
  const admit = Effect.fnUntraced(function* (
    event: ReturnType<typeof push>,
    options: {
      loseReply?: boolean;
      registration?: unknown;
      checkpoint?: (phase: "hint" | "refresh") => Effect.Effect<void>;
      afterHint?: () => void;
      afterTree?: () => void;
    } = {},
  ) {
    // SQLite cannot retain a refusal when opening it or writing the first
    // stop fails. Only the surviving exclusive operator may admit retries.
    if (operator.stopped) return yield* stale();
    operator.stopped = true;
    const reopen = (confirmed: Effect.Effect<void, PlanError>) =>
      confirmed.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            operator.stopped = false;
          }),
        ),
      );
    const db = yield* open(path);
    const custody = yield* beginStart(db);
    const { prior } = custody;
    const held = () =>
      refs.allowed &&
      refs.epoch === prior.epoch &&
      sameSetup(operator.current, prior.approved) &&
      sameSetup(approved, prior.approved);
    if (!held()) return yield* stale();
    const observed = yield* Effect.uninterruptibleMask((restore) =>
      restore(
        receiveGithub(
          binding,
          prior.workspace,
          Redacted.make(secret),
          event,
        ).pipe(Effect.provide(layer)),
      ).pipe(
        Effect.tapErrorTag("GithubPushError", () => reopen(custody.ignore)),
        Effect.tap((value) =>
          value.lastDelivery === "duplicate" || value.lastDelivery === "ignored"
            ? reopen(custody.ignore)
            : (options.checkpoint?.("hint") ?? Effect.void).pipe(
                Effect.andThen(custody.observe(value)),
              ),
        ),
      ),
    );
    if (
      observed.lastDelivery === "duplicate" ||
      observed.lastDelivery === "ignored"
    )
      return { status: observed.lastDelivery };
    options.afterHint?.();
    if (!held()) return yield* stale();
    const current = yield* Effect.uninterruptibleMask((restore) =>
      restore(
        refreshGithub(binding, observed).pipe(Effect.provide(layer)),
      ).pipe(
        Effect.tap((value) =>
          (options.checkpoint?.("refresh") ?? Effect.void).pipe(
            Effect.andThen(custody.observe(value)),
          ),
        ),
      ),
    );
    const active = currentCandidatePin(current.change, candidate.candidateId);
    const requested = yield* Schema.decodeUnknownEffect(ManagedTestSetup)(
      {
        ...service,
        registration:
          "registration" in options
            ? options.registration
            : approved.registration,
      },
      { onExcessProperty: "error" },
    );
    if (
      !active ||
      !current.change.candidates.some(
        (row) => row.candidateId === queued.candidateId && row.available,
      ) ||
      !samePin(active, queued) ||
      !sameSetup(approved, requested) ||
      !held()
    )
      return yield* stale();
    const result = yield* reserveManagedTest(db, {
      current: Effect.succeed(requested),
      read: (input) =>
        trees()(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              refs.trees++;
              options.afterTree?.();
            }),
          ),
        ),
      eligible: (currentSetup, { action, run }) =>
        (prior.pending
          ? action === "wait" && sameRun(prior.pending, run)
          : action === "reserve") &&
        held() &&
        refs.base === queued.base &&
        refs.head === queued.revision &&
        sameSetup(currentSetup, approved) &&
        samePin(run.pin, queued),
    });
    // Mark the delivery complete only after SQLite confirms the reservation.
    if (result.status !== "reserved" && result.status !== "waiting")
      return yield* stale();
    const pending = result.status === "reserved" ? result.run : prior.pending;
    if (!pending || !held()) return yield* stale();
    yield* reopen(
      custody.confirm(current, pending, options.loseReply === true),
    );
    if (options.loseReply) return yield* PlanError.make({ phase: "store" });
    return result;
  }, Effect.scoped);
  const rows = open(path).pipe(
    Effect.map((db) =>
      db.prepare("SELECT entry FROM main.managed_tests").all(),
    ),
    Effect.scoped,
  );
  return { approved, operator, refs, admit, rows, inspect, path };
});

test("signed pushes hint at a fresh lookup and one reservation survives lost replies and replay", () =>
  Effect.gen(function* () {
    const { admit, approved, refs, rows } = yield* fixture;
    const event = push(moved);
    const first = yield* admit(event);
    if (first.status !== "reserved") return yield* stale();
    expect(first.run.pin).toEqual(approved.registration.pin);
    expect(refs.reads).toBe(3);
    for (const deliveryId of [event.deliveryId, redeliveryId])
      expect((yield* admit({ ...event, deliveryId })).status).toBe("duplicate");
    expect(yield* Effect.flip(admit(push()))).toMatchObject({
      _tag: "GithubPushError",
      reason: "conflicting-delivery",
    });
    expect(refs.reads).toBe(3);
    expect(yield* rows).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.runPromise));

test("losing the reply after a confirmed reservation reopens the same pending job", () =>
  Effect.gen(function* () {
    const { admit, rows, inspect } = yield* fixture;
    const event = push();
    expect(yield* Effect.flip(admit(event, { loseReply: true }))).toMatchObject(
      { phase: "store" },
    );
    const pending = yield* rows;
    expect(pending).toHaveLength(1);
    const saved = yield* inspect;
    expect(saved.closed).toBe(false);
    expect(saved.workspace.history).toHaveLength(0);
    expect(saved.pending).not.toBeNull();
    expect((yield* admit(event)).status).toBe("waiting");
    const recovered = yield* inspect;
    expect(recovered.workspace.history).toHaveLength(1);
    expect(recovered.pending).toEqual(saved.pending);
    expect((yield* admit(event)).status).toBe("duplicate");
    expect(yield* rows).toEqual(pending);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an invalid signature, foreign connection or unrelated branch cannot trigger reads or work", () =>
  Effect.gen(function* () {
    const { admit, refs, rows } = yield* fixture;
    expect(
      yield* Effect.flip(admit({ ...push(), body: push(moved).body })),
    ).toMatchObject({ _tag: "GithubPushError", reason: "invalid-signature" });
    expect(
      yield* Effect.flip(admit(push(pin.revision, "refs/heads/signup", 99))),
    ).toMatchObject({ _tag: "GithubPushError", reason: "scope-mismatch" });
    expect((yield* admit(push(pin.revision, "refs/heads/other"))).status).toBe(
      "ignored",
    );
    expect(refs.reads).toBe(1);
    expect(refs.trees).toBe(0);
    expect(yield* rows).toEqual([]);
    expect((yield* admit(push())).status).toBe("reserved");
  }).pipe(Effect.scoped, Effect.runPromise));

// Exercise SQLite directly on a new connection, bypassing the first
// operator’s independent stop. A refusal must preserve the exact bytes.
const verifyStop = Effect.fnUntraced(function* (path: string) {
  const db = yield* open(path);
  const snapshot = () =>
    db.prepare("SELECT snapshot FROM main.managed_start WHERE id=1").get()?.[
      "snapshot"
    ];
  const before = snapshot();
  expect(typeof before).toBe("string");
  expect(yield* Effect.flip(beginStart(db))).toMatchObject({
    phase: "changed",
  });
  expect(snapshot()).toBe(before);
}, Effect.scoped);

test("interrupting the provider refresh retires the request across both delivery IDs", () =>
  Effect.gen(function* () {
    const { admit, refs, inspect, rows, path } = yield* fixture;
    const started = yield* Deferred.make<void>();
    refs.head = moved;
    const event = push(moved);
    const worker = yield* admit(event, {
      afterHint: () => {
        refs.duringRead = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
        );
      },
    }).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(worker);
    const exit = yield* Fiber.await(worker);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
      true,
    );
    delete refs.duringRead;
    yield* verifyStop(path);
    expect((yield* inspect).closed).toBe(true);
    refs.head = Revision.make(pin.revision);
    for (const deliveryId of [event.deliveryId, redeliveryId])
      expect(yield* Effect.flip(admit({ ...event, deliveryId }))).toMatchObject(
        { phase: "changed" },
      );
    expect(
      currentCandidatePin(
        (yield* inspect).workspace.change,
        candidate.candidateId,
      )?.revision,
    ).toBe(moved);
    expect(refs.reads).toBe(3);
    expect(refs.trees).toBe(0);
    expect(yield* rows).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a stale base, replaced or unavailable branch, and observed movement back all stop before trees", () =>
  Effect.gen(function* () {
    for (const patch of [{ base: moved }, { head: moved }, { head: null }]) {
      const { admit, refs, rows } = yield* fixture;
      expect(
        yield* Effect.flip(
          admit(push(), { afterHint: () => Object.assign(refs, patch) }),
        ),
      ).toMatchObject({ phase: "changed" });
      expect(refs.reads).toBe(3);
      expect(refs.trees).toBe(0);
      expect(yield* rows).toEqual([]);
    }
    const { admit, refs, rows } = yield* fixture;
    refs.head = moved;
    expect(
      yield* Effect.flip(
        admit(push(), {
          afterHint: () => {
            refs.head = Revision.make(pin.revision);
          },
        }),
      ),
    ).toMatchObject({ phase: "changed" });
    expect(yield* Effect.flip(admit(push()))).toMatchObject({
      phase: "changed",
    });
    expect(refs.trees).toBe(0);
    expect(yield* rows).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a refusal survives the original delivery, a changed delivery ID and a fresh push back", () =>
  Effect.gen(function* () {
    const { admit, refs, rows, inspect, path } = yield* fixture;
    refs.head = moved;
    const event = push(moved);
    expect(yield* Effect.flip(admit(event))).toMatchObject({
      phase: "changed",
    });
    yield* verifyStop(path);
    const retired = yield* inspect;
    expect(retired.closed).toBe(true);
    expect(retired.workspace.history).toHaveLength(0);
    expect(
      currentCandidatePin(retired.workspace.change, candidate.candidateId),
    ).toMatchObject({ revision: moved, generation: 1 });
    refs.head = Revision.make(pin.revision);
    for (const replay of [
      event,
      { ...event, deliveryId: redeliveryId },
      { ...push(), deliveryId: "12345678-9abc-4def-89ab-000000000003" },
    ]) {
      expect(yield* Effect.flip(admit(replay))).toMatchObject({
        phase: "changed",
      });
    }
    expect(refs.trees).toBe(0);
    expect(yield* rows).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an unapproved contribution or different pin cannot borrow this service's access", () =>
  Effect.gen(function* () {
    const { approved } = yield* fixture;
    const {
      pin: registered,
      contributions: [primary],
    } = approved.registration;
    const foreign = { ...primary.source, repositoryId: "8" };
    for (const registration of [
      {
        pin: { ...registered, source: foreign },
        contributions: [{ ...primary, source: foreign }],
      },
      { pin: { ...registered, generation: 2 }, contributions: [primary] },
      {
        pin: registered,
        contributions: [{ ...primary, paths: [registered.root] }],
      },
      { pin: registered, contributions: [primary, common] },
      {
        pin: registered,
        contributions: [{ ...primary, source: foreign }],
      },
    ]) {
      const { admit, refs, rows } = yield* fixture;
      expect(yield* Effect.flip(admit(push(), { registration }))).toMatchObject(
        { phase: "changed" },
      );
      expect(refs.trees).toBe(0);
      expect(yield* rows).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("loss of the grant or ref fence during planning refuses the final insert", () =>
  Effect.gen(function* () {
    for (const patch of [
      { base: moved },
      { head: moved },
      { allowed: false },
      { epoch: StartEpoch.make(1) },
    ]) {
      const { admit, refs, rows } = yield* fixture;
      expect(
        yield* Effect.flip(
          admit(push(), { afterTree: () => Object.assign(refs, patch) }),
        ),
      ).toMatchObject({ _tag: "PlanError", phase: "grant" });
      expect(refs.trees).toBe(1);
      expect(yield* rows).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("the final gate checks the independent selectors and execution again", () =>
  Effect.gen(function* () {
    for (const kind of ["paths", "execution"]) {
      const { admit, operator, approved, rows, refs } = yield* fixture;
      const {
        pin,
        contributions: [primary],
      } = approved.registration;
      const replacement = yield* Schema.decodeEffect(ManagedTestSetup)({
        ...approved,
        ...(kind === "paths"
          ? {
              registration: {
                pin,
                contributions: [{ ...primary, paths: [pin.root] }],
              },
            }
          : {
              execution: { ...setup.execution, policyDigest: "9".repeat(64) },
            }),
      });
      expect(
        yield* Effect.flip(
          admit(push(), {
            afterTree: () => {
              operator.current = replacement;
            },
          }),
        ),
      ).toMatchObject({ phase: "grant" });
      expect(refs.trees).toBe(1);
      expect(yield* rows).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("changing the fence epoch after a lost reply permanently retires the request", () =>
  Effect.gen(function* () {
    const { admit, inspect, refs, rows } = yield* fixture;
    yield* Effect.flip(admit(push(), { loseReply: true }));
    const pending = yield* rows;
    expect(pending).toHaveLength(1);
    const original = (yield* inspect).epoch;
    refs.epoch = StartEpoch.make(original + 1);
    expect(yield* Effect.flip(admit(push()))).toMatchObject({
      phase: "changed",
    });
    refs.epoch = original;
    expect(yield* Effect.flip(admit(push()))).toMatchObject({
      phase: "changed",
    });
    expect((yield* inspect).closed).toBe(true);
    expect(refs.reads).toBe(3);
    expect(yield* rows).toEqual(pending);
  }).pipe(Effect.scoped, Effect.runPromise));

const fault = (path: string, sql: string) =>
  open(path).pipe(
    Effect.flatMap((db) => Effect.sync(() => db.exec(sql))),
    Effect.scoped,
  );

test("a missing or different pending run cannot be reserved again or adopted after reopening", () =>
  Effect.gen(function* () {
    for (const sql of [
      "DELETE FROM managed_tests",
      "UPDATE managed_tests SET entry=json_set(entry,'$.run.id','12345678-9abc-4def-89ab-000000000001')",
    ]) {
      const { admit, path, rows, inspect } = yield* fixture;
      yield* Effect.flip(admit(push(), { loseReply: true }));
      expect((yield* inspect).pending).not.toBeNull();
      yield* fault(path, sql);
      const damaged = yield* rows;
      expect(yield* Effect.flip(admit(push()))).toMatchObject({
        phase: "grant",
      });
      expect((yield* inspect).closed).toBe(true);
      expect(yield* rows).toEqual(damaged);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("an unconfirmed custody write after insertion stays closed for independent reconciliation", () =>
  Effect.gen(function* () {
    const { admit, path, rows, inspect } = yield* fixture;
    yield* fault(
      path,
      "CREATE TRIGGER stop BEFORE UPDATE ON managed_start WHEN EXISTS (SELECT 1 FROM managed_tests) BEGIN SELECT RAISE(IGNORE); END",
    );
    expect(yield* Effect.flip(admit(push()))).toMatchObject({ phase: "store" });
    yield* fault(path, "DROP TRIGGER stop");
    yield* verifyStop(path);
    const pending = yield* rows;
    expect(pending).toHaveLength(1);
    expect(yield* inspect).toMatchObject({
      closed: true,
      pending: null,
      workspace: { history: [] },
    });
    expect(yield* Effect.flip(admit(push()))).toMatchObject({
      phase: "changed",
    });
    expect(yield* rows).toEqual(pending);
  }).pipe(Effect.scoped, Effect.runPromise));

test("missing, malformed or unwritable custody stops before the provider read", () =>
  Effect.gen(function* () {
    for (const sql of [
      "DELETE FROM managed_start",
      "CREATE TRIGGER stop BEFORE UPDATE ON managed_start BEGIN SELECT RAISE(IGNORE); END",
      "UPDATE managed_start SET snapshot=json_set(snapshot,'$.epoch',-1)",
    ]) {
      const { admit, path, refs, rows } = yield* fixture;
      yield* fault(path, sql);
      expect(yield* Effect.flip(admit(push()))).toMatchObject({
        phase: "store",
      });
      expect(refs.reads).toBe(1);
      expect(yield* rows).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("failed readback after the update rolls back the reopening", () =>
  Effect.gen(function* () {
    const { admit, path, inspect, rows } = yield* fixture;
    yield* fault(
      path,
      `CREATE TRIGGER alter_checkpoint AFTER UPDATE ON managed_start
      WHEN EXISTS (SELECT 1 FROM managed_tests)
      BEGIN UPDATE managed_start SET snapshot=json_set(snapshot,'$.workspace.lastDelivery','ignored'); END`,
    );
    expect(yield* Effect.flip(admit(push()))).toMatchObject({ phase: "store" });
    yield* fault(path, "DROP TRIGGER alter_checkpoint");
    expect(yield* inspect).toMatchObject({ closed: true, pending: null });
    expect(yield* Effect.flip(admit(push()))).toMatchObject({
      phase: "changed",
    });
    expect(yield* rows).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.runPromise));

test("cancelling either successful observation handoff still records the latest Change", () =>
  Effect.gen(function* () {
    for (const phase of ["hint", "refresh"]) {
      const { admit, refs, inspect, rows } = yield* fixture;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      if (phase === "hint") refs.head = moved;
      const worker = yield* admit(push(), {
        afterHint: () => {
          refs.head = moved;
        },
        checkpoint: (step) =>
          step === phase
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              )
            : Effect.void,
      }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const stop = yield* Fiber.interrupt(worker).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(stop);
      const exit = yield* Fiber.await(worker);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true,
      );
      const state = yield* inspect;
      expect(state.closed).toBe(true);
      expect(
        currentCandidatePin(state.workspace.change, candidate.candidateId)
          ?.revision,
      ).toBe(moved);
      expect(state.workspace.history).toHaveLength(0);
      expect(yield* rows).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("the operator withholds redelivery when the first stop could not be committed", () =>
  Effect.gen(function* () {
    const { admit, refs, inspect, path, rows } = yield* fixture;
    yield* fault(
      path,
      "CREATE TRIGGER stop BEFORE UPDATE ON managed_start BEGIN SELECT RAISE(IGNORE); END",
    );
    expect(yield* Effect.flip(admit(push()))).toMatchObject({ phase: "store" });
    yield* fault(path, "DROP TRIGGER stop");
    expect((yield* inspect).closed).toBe(false);
    for (const deliveryId of [push().deliveryId, redeliveryId])
      expect(
        yield* Effect.flip(admit({ ...push(), deliveryId })),
      ).toMatchObject({ phase: "changed" });
    expect(refs.reads).toBe(1);
    expect(yield* rows).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));
