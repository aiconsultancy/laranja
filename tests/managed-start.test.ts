import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { Effect, Layer, Redacted, Schema } from "effect";

import { GithubApp } from "../src/hosts/github-app.ts";
import {
  connectGithub,
  GithubBinding,
  GithubPlan,
  GithubWorkspace,
  receiveGithub,
  refreshGithub,
} from "../src/hosts/github-change.ts";
import { ManagedTestSetup } from "../src/hosts/managed-results.ts";
import { reserveManagedTest } from "../src/hosts/managed-runs.ts";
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
const receipt = Schema.fromJsonString(GithubWorkspace);

const fixture = Effect.gen(function* () {
  const path = yield* database;
  // The host must withdraw the fence on any move, even away and back.
  const refs: {
    base: typeof Revision.Type;
    head: typeof Revision.Type | null;
    allowed: boolean;
    fenced: boolean;
    reads: number;
    trees: number;
  } = {
    base: plan.base,
    head: Revision.make(pin.revision),
    allowed: true,
    fenced: true,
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
      }),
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
  const admit = Effect.fnUntraced(function* (
    event: ReturnType<typeof push>,
    options: {
      saved?: typeof GithubWorkspace.Type;
      registration?: unknown;
      afterHint?: () => void;
      afterTree?: () => void;
    } = {},
  ) {
    if (!refs.allowed) return yield* stale();
    const observed = yield* receiveGithub(
      binding,
      options.saved ?? workspace,
      Redacted.make(secret),
      event,
    ).pipe(Effect.provide(layer));
    if (
      observed.lastDelivery === "duplicate" ||
      observed.lastDelivery === "ignored"
    )
      return { status: observed.lastDelivery };
    options.afterHint?.();
    const held = () => refs.fenced && refs.allowed;
    if (!held()) return yield* stale();
    const current = yield* refreshGithub(binding, observed).pipe(
      Effect.provide(layer),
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
    const db = yield* open(path);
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
        (action === "reserve" || action === "wait") &&
        held() &&
        refs.base === queued.base &&
        refs.head === queued.revision &&
        sameSetup(currentSetup, approved) &&
        samePin(run.pin, queued),
    });
    return { ...result, saved: current };
  }, Effect.scoped);
  const rows = open(path).pipe(
    Effect.map((db) =>
      db.prepare("SELECT entry FROM main.managed_tests").all(),
    ),
    Effect.scoped,
  );
  return { approved, refs, admit, rows };
});

test("signed pushes hint at a fresh lookup and one reservation survives lost replies and replay", () =>
  Effect.gen(function* () {
    const { admit, approved, refs, rows } = yield* fixture;
    const event = push(moved);
    const first = yield* admit(event);
    if (first.status !== "reserved") return yield* stale();
    expect(first.run.pin).toEqual(approved.registration.pin);
    expect(refs.reads).toBe(3);
    const saved = yield* Schema.decodeEffect(receipt)(
      yield* Schema.encodeEffect(receipt)(first.saved),
    );
    for (const deliveryId of [
      event.deliveryId,
      "12345678-9abc-4def-89ab-000000000002",
    ])
      expect((yield* admit({ ...event, deliveryId }, { saved })).status).toBe(
        "duplicate",
      );
    expect(yield* Effect.flip(admit(push(), { saved }))).toMatchObject({
      _tag: "GithubPushError",
      reason: "conflicting-delivery",
    });
    expect(refs.reads).toBe(3);
    // Even if receipt persistence failed, reopen the same database.
    expect((yield* admit(event)).status).toBe("waiting");
    const records = yield* rows;
    expect(records).toHaveLength(1);
    expect(records[0]?.["entry"]).toContain(first.run.id);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an invalid signature, foreign connection or unrelated branch cannot trigger reads or work", () =>
  Effect.gen(function* () {
    const { admit, refs, rows } = yield* fixture;
    expect(
      (yield* Effect.flip(admit({ ...push(), body: push(moved).body })))._tag,
    ).toBe("GithubPushError");
    expect(
      (yield* Effect.flip(admit(push(pin.revision, "refs/heads/signup", 99))))
        ._tag,
    ).toBe("GithubPushError");
    expect((yield* admit(push(pin.revision, "refs/heads/other"))).status).toBe(
      "ignored",
    );
    expect(refs.reads).toBe(1);
    expect(refs.trees).toBe(0);
    expect(yield* rows).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a stale base, replaced or unavailable branch, and observed movement back all stop before trees", () =>
  Effect.gen(function* () {
    for (const patch of [{ base: moved }, { head: moved }, { head: null }]) {
      const { admit, refs, rows } = yield* fixture;
      yield* Effect.flip(
        admit(push(), { afterHint: () => Object.assign(refs, patch) }),
      );
      expect(refs.reads).toBe(3);
      expect(refs.trees).toBe(0);
      expect(yield* rows).toEqual([]);
    }
    const { admit, refs, rows } = yield* fixture;
    refs.head = moved;
    yield* Effect.flip(
      admit(push(), {
        afterHint: () => {
          refs.head = Revision.make(pin.revision);
        },
      }),
    );
    expect(refs.trees).toBe(0);
    expect(yield* rows).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an unapproved contribution or different pin cannot borrow this service's access", () =>
  Effect.gen(function* () {
    const { admit, refs, approved, rows } = yield* fixture;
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
    ])
      expect(yield* Effect.flip(admit(push(), { registration }))).toMatchObject(
        { phase: "changed" },
      );
    expect(refs.trees).toBe(0);
    expect(yield* rows).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("loss of the grant or ref fence during planning refuses the final insert", () =>
  Effect.gen(function* () {
    for (const patch of [
      { base: moved },
      { head: moved },
      { allowed: false },
      { fenced: false },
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
