import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { InvitationWatermark } from "../src/hosts/first-owner.ts";
import {
  installedOwner,
  type InstallationEvidence,
  type InstallationPlan,
} from "../src/hosts/installation.ts";
import {
  InstallationOperator,
  type ProvisioningState,
  provisionInstallation,
} from "../src/hosts/provision-installation.ts";
import { empty, inventory, pin, target } from "./installation-fixture.ts";
import {
  fresh,
  initial,
  load,
  operator,
  save,
} from "./provision-installation-fixture.ts";

type Watermark<T extends Brand.Brand<"InvitationWatermark">> = T;
export type Contract = Watermark<
  NonNullable<typeof ProvisioningState.Type.invitation>["greatestSecond"]
>;

test("the invitation clock uses checked Unix seconds", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const valid =
        yield* Schema.decodeEffect(InvitationWatermark)(1_800_000_000);
      expect(yield* Schema.encodeEffect(InvitationWatermark)(valid)).toBe(
        1_800_000_000,
      );
      expect(
        Option.isNone(
          Schema.decodeOption(InvitationWatermark)(1_800_000_000_000),
        ),
      ).toBe(true);
    }),
  ));

const install = (plan: typeof InstallationPlan.Type) =>
  Effect.gen(function* () {
    const clock = yield* TestClock.make();
    yield* clock.setTime(1_800_000_000_000);
    return yield* provisionInstallation(target, plan).pipe(
      Effect.provideService(Clock.Clock, clock),
    );
  }).pipe(Effect.scoped);

const ordered = [
  "protect",
  "stores",
  "coordinator",
  "workflows",
  "stage",
  "bind",
  "project",
  "invite",
  "serve",
];
const expected = [
  "record-reserve",
  ...ordered.flatMap((name) => [name, "record-" + name]),
  "record-complete",
];

test("every lost reply resumes from a reopened operator journal without repeating a creation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = yield* initial;
      for (const stopAfter of expected) {
        using db = fresh();
        const first = operator(db, { stopAfter });
        const run = install(plan);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(first.layer)))).reason,
        ).toBe("evidence");
        using reopened = Database.deserialize(db.serialize());
        const restart = operator(reopened);
        expect(yield* run.pipe(Effect.provide(restart.layer))).toMatchObject({
          ...target,
          state: "installed",
        });
        expect([...first.writes, ...restart.writes]).toEqual(expected);
        const installed = load(reopened);
        const pending = installed.control.invitation;
        expect(pending?.record.state).toBe("pending");
        expect(pending?.reservation).toMatchObject(
          yield* installedOwner(target).pipe(Effect.provide(restart.layer)),
        );
        const repeat = operator(reopened);
        yield* run.pipe(Effect.provide(repeat.layer));
        expect(repeat.writes).toEqual([]);
        expect(load(reopened)).toEqual(installed);
      }
    }),
  ));

test("pin drift and ownership changes stop before provisioning, even at submission", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = yield* initial;
      const run = install(plan);
      using db = fresh();
      const wrong = operator(db, {
        release: { ...pin, cliDigest: "f".repeat(64) },
      });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(wrong.layer)))).reason,
      ).toBe("changed");
      expect(wrong.writes).toEqual([]);
      const drifted = operator(db, {
        measure: () => ({ ...pin, cliDigest: "f".repeat(64) }),
      });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(drifted.layer)))).reason,
      ).toBe("conflict");
      expect(drifted.writes).toEqual([]);
      const changed = operator(db, {
        afterPrepare: Effect.sync(() => {
          const state = load(db);
          save(db, {
            ...state,
            inventory: {
              ...state.inventory,
              resources: { ...empty.resources, stores: "d".repeat(64) },
            },
          });
        }),
      });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(changed.layer)))).reason,
      ).toBe("conflict");
      expect(changed.writes).toEqual([]);
      const foreign = operator(db);
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(foreign.layer)))).reason,
      ).toBe("conflict");
      expect(foreign.writes).toEqual([]);
    }),
  ));

test("do not serve after resource loss, Access drift or an inconsistent first-owner store", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const plan = yield* initial;
      const run = install(plan);
      const held = operator(db, { stopAfter: "record-invite" });
      yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
      const { control, inventory: current } = load(db);
      const { invitation, application } = control;
      if (!invitation || !application)
        return yield* Effect.die("expected a pending invitation");
      const { reservation } = invitation;
      const overlong = {
        ...reservation,
        expiresAt: reservation.openedAt + 601,
      };
      const { ingress } = inventory(plan);
      const live = current.resources;
      const drift = (
        patch: Partial<typeof InstallationEvidence.Encoded.resources>,
      ) => ({
        inventory: { ...current, resources: { ...live, ...patch } },
        control,
      });
      const tamper = (patch: Partial<typeof ProvisioningState.Encoded>) => ({
        inventory: current,
        control: { ...control, ...patch },
      });
      for (const bad of [
        drift({ ingress: null }),
        drift({ ingress: { plan, state: "partial" } }),
        drift({ ingress: { ...ingress, policyDigest: "d".repeat(64) } }),
        drift({
          ingress: {
            ...ingress,
            application: { ...application, audience: "d".repeat(64) },
          },
        }),
        drift({
          ingress: {
            ...ingress,
            application: { ...application, provider: "other" },
          },
        }),
        drift({ gateway: null }),
        drift({ hostnameBinding: null }),
        drift({ project: null }),
        drift({ stores: "d".repeat(64) }),
        tamper({
          invitation: {
            ...invitation,
            reservation: overlong,
            record: { state: "pending", reservation: overlong },
          },
        }),
        tamper({ checkpoint: null }),
        tamper({ application: null }),
        tamper({
          checkpoint: null,
          invitation: { ...invitation, greatestSecond: reservation.expiresAt },
        }),
        tamper({ checkpoint: { plan, through: "stage" } }),
        tamper({
          invitation: {
            ...invitation,
            greatestSecond: reservation.openedAt - 1,
          },
        }),
        tamper({
          invitation: {
            ...invitation,
            record: {
              state: "pending",
              reservation: { ...reservation, ownerPrincipal: "user:other" },
            },
          },
        }),
        tamper({
          invitation: {
            reservation,
            greatestSecond: reservation.openedAt + 1,
            record: {
              state: "claimed",
              reservation,
              authenticatedAt: reservation.openedAt + 1,
              boundAt: reservation.openedAt + 1,
            },
          },
        }),
        tamper({
          invitation: {
            ...invitation,
            reservation: { ...reservation, ownerPrincipal: "user:other" },
          },
        }),
      ]) {
        save(db, bad);
        const retry = operator(db);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
        ).toBe("conflict");
        expect(retry.writes).toEqual([]);
      }
      save(db, { inventory: current, control });
      const valid = operator(db);
      const unguarded = run.pipe(
        Effect.provideService(
          InstallationOperator,
          InstallationOperator.of({
            read: () => Effect.succeed(control),
            apply: (_before, _state, _write, ready) =>
              Effect.sync(() => {
                expect(ready(() => undefined)).toBe(false);
                return "applied" as const;
              }),
          }),
        ),
        Effect.provide(valid.layer),
      );
      expect((yield* Effect.flip(unguarded)).reason).toBe("evidence");
      yield* run.pipe(Effect.provide(valid.layer));
      expect(valid.writes).toEqual([
        "serve",
        "record-serve",
        "record-complete",
      ]);
    }),
  ));

test("a completed repeat never resets a claimed invitation and still checks the exact pin", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const plan = yield* initial;
      const run = install(plan);
      yield* run.pipe(Effect.provide(operator(db).layer));
      const { control, inventory } = load(db);
      const invitation = control.invitation;
      if (!invitation) return yield* Effect.die("missing owner");
      const { reservation } = invitation;
      for (const expired of [
        { ...invitation, greatestSecond: reservation.expiresAt },
        { ...invitation, record: { state: "revoked", reservation } },
      ] as const) {
        save(db, { inventory, control: { ...control, invitation: expired } });
        const blocked = operator(db);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(blocked.layer)))).reason,
        ).toBe("denied");
        expect(blocked.writes).toEqual([]);
      }
      save(db, {
        inventory,
        control: { ...control, checkpoint: { plan, through: "serve" } },
      });
      const divergent = operator(db);
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(divergent.layer)))).reason,
      ).toBe("conflict");
      expect(divergent.writes).toEqual([]);
      const boundAt = reservation.openedAt + 1;
      save(db, {
        inventory,
        control: {
          ...control,
          invitation: {
            reservation,
            greatestSecond: boundAt,
            record: {
              state: "claimed",
              reservation,
              authenticatedAt: boundAt,
              boundAt,
            },
          },
        },
      });
      const repeat = operator(db);
      yield* run.pipe(Effect.provide(repeat.layer));
      expect(repeat.writes).toEqual([]);
      const wrong = operator(db, {
        release: { ...pin, cliDigest: "f".repeat(64) },
      });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(wrong.layer)))).reason,
      ).toBe("conflict");
      expect(wrong.writes).toEqual([]);
      expect(load(db).control.invitation?.record.state).toBe("claimed");
    }),
  ));

test("an operator losing the initial reservation cannot repeat a competing installation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const run = install(yield* initial);
      const winner = operator(db);
      const competitor = operator(db, {
        afterPrepare: run.pipe(
          Effect.provide(winner.layer),
          Effect.result,
          Effect.asVoid,
        ),
      });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(competitor.layer)))).reason,
      ).toBe("conflict");
      expect(winner.writes).toEqual(expected);
      expect(competitor.writes).toEqual([]);
      const repeat = operator(db);
      yield* run.pipe(Effect.provide(repeat.layer));
      expect(repeat.writes).toEqual([]);
    }),
  ));

test("an interrupted Access change cannot be overwritten at the initial reservation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const plan = yield* initial;
      const run = install(plan);
      const reserved = operator(db, { stopAfter: "record-reserve" });
      yield* Effect.flip(run.pipe(Effect.provide(reserved.layer)));
      const snapshot = load(db);
      const partial = {
        ...snapshot,
        inventory: {
          ...snapshot.inventory,
          resources: {
            ...empty.resources,
            ingress: { plan, state: "partial" as const },
          },
        },
      };
      save(db, partial);
      const resume = operator(db, {
        afterPrepare: Effect.die("unexpected dispatch"),
      });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(resume.layer)))).reason,
      ).toBe("conflict");
      expect(resume.writes).toEqual([]);
      expect(load(db)).toMatchObject(partial);
    }),
  ));

test("the pending reservation uses the actual verified Access application on resume", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const plan = yield* initial;
      const run = install(plan);
      const first = operator(db, { stopAfter: "record-protect" });
      yield* Effect.flip(run.pipe(Effect.provide(first.layer)));
      const snapshot = load(db);
      const { ingress } = inventory(plan);
      const application = { ...ingress.application, audience: "e".repeat(64) };
      save(db, {
        inventory: {
          ...snapshot.inventory,
          resources: {
            ...empty.resources,
            ingress: { ...ingress, application },
          },
        },
        control: { ...snapshot.control, application },
      });
      const resume = operator(db);
      yield* run.pipe(Effect.provide(resume.layer));
      expect(load(db).control.invitation?.reservation).toMatchObject({
        audience: application.audience,
        provider: application.provider,
        issuer: application.issuer,
      });
      expect(resume.writes).not.toContain("protect");
    }),
  ));

const changeSeed = (update: string) => `AFTER UPDATE OF data ON installation
  WHEN OLD.greatest IS NULL AND NEW.greatest IS NOT NULL
  BEGIN UPDATE installation SET ${update}; END`;
const ignoreWrite =
  "BEFORE UPDATE OF data ON installation BEGIN SELECT RAISE(IGNORE); END";
for (const [failure, checkpoint, trigger] of [
  [
    "changed Access audience",
    "reserve",
    `AFTER UPDATE OF data ON installation
    WHEN json_type(OLD.data, '$.control.application') = 'null'
    BEGIN UPDATE installation SET data = json_set(data,
      '$.control.application.audience', '${"d".repeat(64)}',
      '$.inventory.resources.ingress.application.audience', '${"d".repeat(64)}'); END`,
  ],
  ["ignored protection", "reserve", ignoreWrite],
  ["ignored seed", "project", ignoreWrite],
  [
    "changed seed expiry",
    "project",
    changeSeed(`data = json_set(data,
    '$.control.invitation.reservation.expiresAt', 1800000550,
    '$.control.invitation.record.reservation.expiresAt', 1800000550)`),
  ],
  ["changed seed clock", "project", changeSeed("greatest = 1800000001")],
  [
    "changed pending state",
    "project",
    changeSeed(
      "data = json_set(data, '$.control.invitation.record.state', 'revoked')",
    ),
  ],
] as const)
  test(failure + " freezes before its checkpoint", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const run = install(yield* initial);
        const held = operator(db, { stopAfter: "record-" + checkpoint });
        yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
        db.run("CREATE TRIGGER alter_result " + trigger);
        const rejected = operator(db);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(rejected.layer)))).reason,
        ).toBe("evidence");
        expect(rejected.writes).toEqual([]);
        const written = load(db);
        expect(written.control.checkpoint?.through).toBe(checkpoint);
        expect(written.inventory.resources.gateway?.state).not.toBe("serving");
        if (failure === "changed Access audience") {
          expect(written.control.application?.audience).toMatch(/^d{64}$/);
          expect(written.inventory.resources.ingress).toMatchObject({
            application: written.control.application,
          });
        }
        if (checkpoint === "project" && trigger !== ignoreWrite)
          expect(written.control.invitation).not.toBeNull();
        using reopened = Database.deserialize(db.serialize());
        reopened.run("DROP TRIGGER alter_result");
        const retry = operator(reopened);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
        ).toBe("evidence");
        expect(retry.writes).toEqual([]);
        expect(load(reopened)).toEqual(written);
      }),
    ),
  );
