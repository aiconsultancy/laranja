import { expect } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { HandoverApproval } from "./handover-approval.ts";
import { identities } from "./identity-fixture.ts";
import type { Rules } from "./permissions.ts";
import { pilot } from "./pilot-fixture.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import {
  access,
  agent,
  runner,
  human as operator,
  reviewer as approver,
  scope,
} from "./signed-fixture.ts";

export const requester = "user:requester";
export const backup = "user:backup";
export const parties = { requester, approver };
export const pause = { _tag: "Pause", scope, epoch: 1 };
export const activate = { _tag: "Activate", scope, epoch: 2 };
export const restore = { _tag: "Restore", scope, epoch: 3 };

// Adds a separate requester and a second eligible approver.
export const staff = (rules: typeof Rules.Encoded, expires: number) => ({
  ...rules,
  policy: {
    ...rules.policy,
    verifiers: [approver, backup],
    members: [
      ...rules.policy.members,
      { principal: requester, team: "ops" },
      { principal: backup, team: "build" },
    ],
  },
  expiries: [
    ...rules.expiries,
    { principal: requester, expires },
    { principal: backup, expires },
  ],
});

type Keys = Effect.Success<ReturnType<typeof identities>>;

// A pilot with a separate requester, approver and backup approver, plus the
// calls and whole-state snapshots that the approval tests share.
const setUp = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
  generation: typeof Generation.Type = Generation.make(17),
) {
  const candidate = yield* access(host, keys, generation);
  const { configure, put, rules } = candidate;
  const site = yield* pilot(host, keys, scope, generation);
  const staffed = staff(rules, (yield* Clock.currentTimeMillis) + 600_000);
  yield* configure(staffed);
  const { first, earlier, approve, submit } = site;
  const time = (at: number) =>
    put(scope + "/fixture-time", { phase: "command", at });
  const approveAt = Effect.fnUntraced(function* (
    pin: string,
    who: string,
    when: number,
    exp: number,
  ) {
    yield* time(when);
    const request = new Request("https://coordinator.test/_handover-approval", {
      method: "POST",
      headers: {
        "X-Laranja-Order": pin,
        "Cf-Access-Jwt-Assertion": yield* keys.token(who, { exp }),
      },
    });
    return (yield* host.request(scope, request)).status;
  });
  const stage = (
    instruction: unknown,
    approval: object | null = parties,
    target = earlier,
  ) => site.stageOrder(instruction, target, { approval });
  const importOrder = {
    _tag: "Import",
    scope,
    original: first,
    expected: first,
  };
  const run = Effect.fnUntraced(function* (
    instruction: unknown,
    receipt: object,
    approval: typeof parties = parties,
    target: typeof Target.Type = earlier,
  ) {
    const pin = yield* stage(instruction, approval, target);
    expect((yield* approve(pin, approval.approver)).status).toBe(200);
    const response = yield* submit(operator, pin);
    expect(response.status).toBe(200);
    expect(yield* Effect.promise<unknown>(() => response.json())).toEqual(
      receipt,
    );
    return pin;
  });
  const expectRefused = Effect.fnUntraced(function* (
    pin: string,
    callers: readonly string[] = [],
  ) {
    const before = yield* snapshot;
    for (const who of callers)
      expect((yield* approve(pin, who)).status).toBe(403);
    expect((yield* submit(operator, pin)).status).toBe(403);
    expect(yield* snapshot).toEqual(before);
  });
  const imported = { epoch: 1, writer: "pilot", pointer: first };
  // Everything a refused command must leave alone: R2, provider and SQLite.
  const snapshot = Effect.gen(function* () {
    const response = yield* host.request(
      scope,
      new Request("https://coordinator.test/"),
    );
    const storage = yield* Schema.decodeUnknownEffect(
      Schema.Record(Schema.String, Schema.Unknown),
    )(yield* Effect.promise<unknown>(() => response.json()));
    return { ...(yield* site.records), storage };
  });
  return {
    ...site,
    candidate,
    snapshot,
    loadSnapshot: Effect.fnUntraced(function* (
      storage: Record<string, unknown>,
    ) {
      const loaded = yield* host.request(
        scope,
        new Request("https://coordinator.test/fixture-snapshot", {
          method: "PUT",
          body: yield* Schema.encodeEffect(
            Schema.fromJsonString(Schema.Unknown),
          )(storage),
        }),
      );
      expect(loaded.status).toBe(200);
    }),
    time,
    approveAt,
    expectRefused,
    pinReceipt: (instruction: object, target = earlier, approval = parties) =>
      put(scope + "/handover-receipt", {
        operator,
        instruction,
        target,
        approval,
      }),
    configure,
    put,
    staffed,
    stage,
    run,
    importOrder,
    imported,
    importPilot: run(importOrder, imported),
    paused: { epoch: 2, writer: "paused", pointer: first },
  };
});

export type Site = Effect.Success<ReturnType<typeof setUp>>;
type Snapshot = Effect.Success<Site["snapshot"]>;
export const withoutApprovals = ({ storage, ...shared }: Snapshot) => ({
  ...shared,
  storage: Object.fromEntries(
    Object.entries(storage).filter(
      ([key]) => !key.startsWith("handover:approval:"),
    ),
  ),
});

// A source retained by a writer that predates signed Import.
export const unsignedImport = (storage: Snapshot["storage"], pin: string) => ({
  ...storage,
  "migration:current-import": undefined,
  "migration:executed-imports": undefined,
  ["handover:execution:" + pin]: undefined,
  ["handover:approval:" + pin]: undefined,
});
export const signedImports = (...executed: string[]) => ({
  legacy: null,
  executed,
});
export const execution = ({ storage }: Snapshot, pin: string) =>
  storage["handover:execution:" + pin];
export const reopening = ({ storage }: Snapshot) => {
  const saved = storage["handover:reopening"];
  return typeof saved === "object" && saved !== null && "winner" in saved
    ? saved.winner
    : saved;
};
export const attempts = ({ storage }: Snapshot) =>
  storage["handover:reopening-attempts"];
export const decodeRecord = Schema.decodeUnknownEffect(HandoverApproval);

// Another order for the same step, with the backup approver.
export const covered = { requester, approver: backup };
export const restorePaused = { ...restore, epoch: 2 };

export const drill = <E>(
  use: (
    site: Site,
    host: CoordinatorRuntime,
    keys: Keys,
  ) => Effect.Effect<void, E>,
  generation?: typeof Generation.Type,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          setUp(host, keys, generation).pipe(
            Effect.flatMap((site) => use(site, host, keys)),
          ),
        keys.jwks,
        scope,
        "approval",
      );
    }),
  );

export const publish = Effect.fnUntraced(function* (
  site: Site,
  host: CoordinatorRuntime,
  pointer: Site["state"] = site.state,
) {
  const store = yield* host.bucket;
  const next = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(pointer);
  yield* Effect.promise(() => store.put("release", next));
  yield* site.switchPilot(site.earlier, site.applied);
});

export const activateSite = Effect.fnUntraced(function* (
  site: Site,
  host: CoordinatorRuntime,
  state: Site["state"] = site.state,
) {
  const { applied, candidate, readRelease, run } = site;
  const { post, target } = candidate;
  yield* publish(site, host, state);
  const start = {
    _tag: "Import",
    scope,
    original: state,
    expected: state,
  };
  const at = (epoch: number, writer: string) => ({
    epoch,
    writer,
    pointer: state,
  });
  yield* run(start, at(1, "pilot"), parties, applied);
  yield* run(pause, at(2, "paused"), parties, applied);
  const active = yield* run(activate, at(3, "coordinator"), parties, applied);
  yield* site.pinReceipt(activate, applied);
  const fence = yield* readRelease;

  const live = yield* Schema.decodeEffect(Target)({
    ...target,
    generation: target.generation + 1,
  });
  const send = Effect.fnUntraced(function* (
    who: string,
    action: string,
    subject: typeof Target.Type = target,
  ) {
    const body = { action, target: subject };
    const response = yield* post(who, body, scope, "3");
    expect(response.status).toBe(200);
    expect((yield* site.readReceipt(operator, active)).status).toBe(200);
    return response;
  });
  return { active, live, send, fence };
});

export const deliverAfterActivate = Effect.fnUntraced(function* (
  site: Site,
  host: CoordinatorRuntime,
  state: Site["state"] = site.state,
) {
  const activated = yield* activateSite(site, host, state);
  const { send } = activated;
  yield* send(agent, "Request");
  yield* send(approver, "Approve");
  yield* send(runner, "Start");
  yield* send(runner, "Deliver");
  return activated;
});

export const inspect = Effect.fnUntraced(function* (
  site: Site,
  pin: string,
  storage: Record<string, unknown>,
  status: 200 | 409,
) {
  yield* site.loadSnapshot(storage);
  const before = yield* site.snapshot;
  const response = yield* site.readReceipt(operator, pin);
  expect(response.status).toBe(status);
  if (status === 409)
    expect(yield* Effect.promise(() => response.text())).toBe("");
  expect(yield* site.snapshot).toEqual(before);
});
