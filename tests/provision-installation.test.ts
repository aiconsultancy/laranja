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
        beforeWrite: Effect.sync(() => {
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

test("independent readback catches a false success without a retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { writes, layer } = operator(db, { noOp: true });
      const run = install(yield* initial);
      expect((yield* Effect.flip(run.pipe(Effect.provide(layer)))).reason).toBe(
        "conflict",
      );
      expect(writes).toEqual(["record-reserve"]);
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
        tamper({ application: null }),
        tamper({ invitation: null }),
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
      yield* run.pipe(Effect.provide(valid.layer));
      expect(valid.writes).toEqual([
        "serve",
        "record-serve",
        "record-complete",
      ]);
    }),
  ));

for (const stopAfter of ["record-invite", "serve"])
  test(
    "expiry after " + stopAfter + " persists across restart and clock rollback",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using db = fresh();
          const clock = yield* TestClock.make();
          yield* clock.setTime(1_800_000_000_000);
          const plan = yield* initial;
          const run = provisionInstallation(target, plan).pipe(
            Effect.provideService(Clock.Clock, clock),
          );
          const held = operator(db, { stopAfter });
          yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
          const delayed = operator(db, {
            beforeWrite: clock.setTime(1_800_000_600_000),
          });
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(delayed.layer))))
              .reason,
          ).toBe("denied");
          expect(delayed.writes).toEqual([]);
          using reopened = Database.deserialize(db.serialize());
          expect(load(reopened).control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(1_800_000_600),
          );
          yield* clock.setTime(1_800_000_001_000);
          const retry = operator(reopened);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
          ).toBe("denied");
          expect(retry.writes).toEqual([]);
          expect(load(reopened).inventory.resources.gateway?.state).toBe(
            stopAfter === "serve" ? "serving" : "staged",
          );
          expect(load(reopened).inventory.journal?.phase).toBe("reserved");
        }).pipe(Effect.scoped),
      ),
  );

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
        beforeWrite: run.pipe(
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
        beforeWrite: Effect.die("unexpected dispatch"),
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

test("a failed serving mutation cannot roll back a clock advance", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const clock = yield* TestClock.make();
      yield* clock.setTime(1_800_000_000_000);
      const run = provisionInstallation(target, yield* initial).pipe(
        Effect.provideService(Clock.Clock, clock),
      );
      const held = operator(db, { stopAfter: "record-invite" });
      yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
      db.run(`CREATE TRIGGER reject_serving BEFORE UPDATE ON installation
      WHEN json_extract(NEW.data, '$.inventory.resources.gateway.state') = 'serving'
      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
      yield* clock.setTime(1_800_000_010_000);
      const interrupted = operator(db);
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(interrupted.layer))))
          .reason,
      ).toBe("evidence");
      using reopened = Database.deserialize(db.serialize());
      reopened.run("DROP TRIGGER reject_serving");
      expect(load(reopened).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(1_800_000_010),
      );
      yield* clock.setTime(1_800_000_005_000);
      const retry = operator(reopened);
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
      ).toBe("denied");
      expect(retry.writes).toEqual([]);
      expect(load(reopened).inventory.resources.gateway?.state).toBe("staged");
      yield* clock.setTime(1_800_000_011_000);
      yield* run.pipe(Effect.provide(retry.layer));
      expect(retry.writes).toEqual([
        "serve",
        "record-serve",
        "record-complete",
      ]);
    }).pipe(Effect.scoped),
  ));
