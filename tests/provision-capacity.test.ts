import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  InstallableOwnerRecord,
  OwnerRecord,
  type OwnerReservation,
} from "../src/hosts/first-owner.ts";
import {
  inspectInstallation,
  maxOwnerProviderLength,
} from "../src/hosts/installation.ts";
import { provisionInstallation } from "../src/hosts/provision-installation.ts";
import { empty, pin, reader, target } from "./installation-fixture.ts";
import {
  fresh,
  load,
  operator,
  save,
} from "./provision-installation-fixture.ts";

const bytes = Effect.fnUntraced(function* (record: typeof OwnerRecord.Encoded) {
  const valid = yield* Schema.decodeEffect(OwnerRecord)(record);
  const text = yield* Schema.encodeEffect(Schema.fromJsonString(OwnerRecord))(
    valid,
  );
  return new TextEncoder().encode(text).length;
});
const claimed = (reservation: typeof OwnerReservation.Encoded) => ({
  reservation,
  state: "claimed" as const,
  authenticatedAt: reservation.openedAt + 1,
  boundAt: reservation.openedAt + 1,
});

const plan = Effect.fnUntraced(function* (
  db: ReturnType<typeof fresh>,
  version: string,
) {
  const input = { ...target, version };
  const release = { ...pin, version };
  const inspection = yield* inspectInstallation(input).pipe(
    Effect.provide(reader(empty, release)),
  );
  if (inspection.state !== "new")
    return yield* Effect.die("expected empty installation");
  const { layer, writes } = operator(db, { release, measure: () => release });
  return {
    run: provisionInstallation(input, inspection.plan).pipe(
      Effect.provide(layer),
    ),
    writes,
  };
});

test("seeding reserves space for the pending and claimed owner records at the 4096-byte limit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using baseline = fresh();
      const clock = yield* TestClock.make();
      yield* clock.setTime(1_800_000_000_000);
      const at = Effect.provideService(Clock.Clock, clock);
      const standard = yield* plan(baseline, target.version);
      yield* standard.run.pipe(at);
      const example = load(baseline).control.invitation;
      ok(example);
      const largest = {
        ...example.reservation,
        provider: "x".repeat(maxOwnerProviderLength),
      };
      const room = 4096 - (yield* bytes(claimed(largest)));
      for (const extra of [0, 1, 100]) {
        using db = fresh();
        const version = target.version + "0".repeat(room + extra);
        const { run, writes } = yield* plan(db, version);
        const reservation = {
          ...largest,
          target: { ...target, version },
        };
        expect(yield* bytes(claimed(reservation))).toBe(4096 + extra);
        expect((yield* bytes({ reservation, state: "pending" })) <= 4096).toBe(
          extra !== 100,
        );
        expect(
          Schema.decodeOption(InstallableOwnerRecord)(claimed(reservation))
            ._tag,
        ).toBe(extra === 0 ? "Some" : "None");
        expect(
          Schema.decodeOption(InstallableOwnerRecord)({
            state: "pending",
            reservation,
          })._tag,
        ).toBe(extra === 0 ? "Some" : "None");
        if (extra > 0) {
          expect((yield* Effect.flip(run.pipe(at))).reason).toBe("target");
          expect(writes).toEqual([]);
          expect(load(db).control.invitation).toBeNull();
          expect(load(db).inventory.journal).toBeNull();
          expect(load(db).inventory.resources.gateway).toBeNull();
          continue;
        }
        yield* run.pipe(at);
        const { inventory, control } = load(db);
        ok(control.invitation);
        // An existing binding can predate today's pending-window ceiling.
        const earlierPolicy = {
          ...control.invitation.reservation,
          expiresAt: control.invitation.reservation.openedAt + 601,
        };
        const record = claimed(earlierPolicy);
        expect(yield* bytes(record)).toBeLessThanOrEqual(4096);
        save(db, {
          inventory,
          control: {
            ...control,
            invitation: {
              reservation: earlierPolicy,
              record,
              greatestSecond: record.boundAt,
            },
          },
        });
        const receipt = yield* run.pipe(at);
        expect(receipt.state).toBe("installed");
        expect(load(db).control.invitation?.record.state).toBe("claimed");
      }
    }).pipe(Effect.scoped),
  ));
