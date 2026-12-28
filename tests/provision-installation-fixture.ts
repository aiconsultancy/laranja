import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { ok, strictEqual } from "node:assert";

import { Clock, Effect, Layer, Option, Schema } from "effect";

import { InvitationWatermark } from "../src/hosts/first-owner.ts";
import {
  InstallationError,
  InstallationEvidence,
  InstallationReader,
  inspectInstallation,
} from "../src/hosts/installation.ts";
import {
  InstallationOperator,
  ProvisioningState,
} from "../src/hosts/provision-installation.ts";
import {
  empty,
  inventory,
  pin,
  target,
  reader,
} from "./installation-fixture.ts";

export const initial = Effect.gen(function* () {
  const inspected = yield* inspectInstallation(target).pipe(
    Effect.provide(reader(empty)),
  );
  if (inspected.state !== "new")
    return yield* Effect.die("expected empty target");
  return inspected.plan;
});
const Snapshot = Schema.Struct({
  inventory: InstallationEvidence,
  control: ProvisioningState,
});
const decode = Schema.decodeOption(Schema.fromJsonString(Snapshot));
const encode = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));
const sameInventory = Schema.toEquivalence(InstallationEvidence);
const sameControl = Schema.toEquivalence(ProvisioningState);

export function save(db: Database, snapshot: typeof Snapshot.Encoded) {
  db.run("UPDATE installation SET data = ?", [
    Option.getOrNull(encode(snapshot)),
  ]);
}
export function load(db: Database) {
  const row = db
    .query<{ data: string }, []>("SELECT data FROM installation")
    .get();
  const result = decode(row?.data ?? "");
  strictEqual(result._tag, "Some");
  return result.value;
}
export function fresh() {
  const db = new Database();
  db.run("CREATE TABLE installation (data TEXT NOT NULL)");
  db.run("INSERT INTO installation VALUES ('{}')");
  save(db, {
    inventory: empty,
    control: { checkpoint: null, application: null, invitation: null },
  });
  return db;
}

type Apply = Parameters<typeof InstallationOperator.Service.apply>;
function change(
  [current, control, write]: Apply,
  now: number,
): typeof Snapshot.Encoded {
  const { plan, evidence, target } = current;
  if (write.kind === "checkpoint")
    return {
      inventory: {
        ...evidence,
        journal: {
          plan,
          phase: write.next.through === "complete" ? "complete" : "reserved",
        },
      },
      control: { ...control, checkpoint: write.next },
    };
  const expected = inventory(plan);
  const resources = evidence.resources;
  const update = (
    patch: Partial<typeof InstallationEvidence.Encoded.resources>,
  ) => ({ ...evidence, resources: { ...resources, ...patch } });
  switch (write.resource) {
    case "protect":
      return {
        inventory: update({ ingress: expected.ingress }),
        control: { ...control, application: expected.ingress.application },
      };
    case "stage":
      return {
        inventory: update({
          gateway: {
            plan,
            state: "staged",
            noServingRoutes: true,
            alternateUrlsDenied: true,
          },
        }),
        control,
      };
    case "bind":
      return { inventory: update({ hostnameBinding: plan }), control };
    case "invite": {
      ok(control.application);
      const { issuer, audience, provider } = control.application;
      const reservation = {
        target,
        plan,
        issuer,
        audience,
        provider,
        ownerPrincipal: evidence.access.ownerPrincipal,
        openedAt: now,
        expiresAt: now + 600,
      };
      return {
        inventory: evidence,
        control: {
          ...control,
          invitation: {
            reservation,
            record: { reservation, state: "pending" },
            greatestSecond: now,
          },
        },
      };
    }
    case "serve":
      expect(resources.ingress).toMatchObject({
        state: "complete",
        application: control.application,
      });
      expect(resources.gateway?.state).toBe("staged");
      expect(resources.hostnameBinding).toBe(plan);
      expect(control.invitation?.record.state).toBe("pending");
      return { inventory: update({ gateway: expected.gateway }), control };
    case "stores":
    case "coordinator":
    case "workflows":
    case "project":
      return { inventory: update({ [write.resource]: plan }), control };
  }
}

// A single connection and synchronous dispatch model one installation lock.
// Commit each advance separately so even a failed mutation cannot undo it.
function dispatch(
  db: Database,
  args: Apply,
  clock: Clock.Clock,
  measured: typeof pin,
  noOp: boolean,
) {
  const [current, control, write, ready] = args;
  const latest = load(db);
  if (
    db.inTransaction ||
    !sameInventory(latest.inventory, current.evidence) ||
    !sameControl(latest.control, control) ||
    current.pin.cliDigest !== measured.cliDigest ||
    current.pin.version !== measured.version ||
    (write.kind === "create" &&
      write.resource === "protect" &&
      latest.inventory.resources.ingress !== null)
  )
    return false;
  const now = Math.floor(clock.currentTimeMillisUnsafe() / 1000);
  let observed = control;
  const eligible = ready((second) => {
    const prior = observed.invitation;
    if (!prior) return undefined;
    const greatestSecond = InvitationWatermark.make(
      Math.max(second, prior.greatestSecond),
    );
    if (greatestSecond !== prior.greatestSecond) {
      observed = { ...control, invitation: { ...prior, greatestSecond } };
      save(db, { ...latest, control: observed });
    }
    return greatestSecond;
  });
  if (!eligible) return false;
  if (!noOp) save(db, change([current, observed, write, ready], now));
  return true;
}

export function operator(
  db: Database,
  options: {
    readonly stopAfter?: string;
    readonly beforeWrite?: Effect.Effect<void>;
    readonly release?: typeof pin;
    readonly measure?: () => typeof pin;
    readonly noOp?: boolean;
  } = {},
) {
  const writes: string[] = [];
  const release = options.release ?? { ...pin };
  const layer = Layer.merge(
    Layer.succeed(
      InstallationReader,
      InstallationReader.of({
        pin: release,
        read: () => Effect.sync(() => load(db).inventory),
      }),
    ),
    Layer.succeed(
      InstallationOperator,
      InstallationOperator.of({
        read: () => Effect.sync(() => load(db).control),
        apply: (...args) =>
          Effect.gen(function* () {
            const write = args[2];
            const clock = yield* Clock.Clock;
            const label =
              write.kind === "checkpoint"
                ? "record-" + write.next.through
                : write.resource;
            if (options.beforeWrite) yield* options.beforeWrite;
            const applied = yield* Effect.try({
              try: () =>
                dispatch(
                  db,
                  args,
                  clock,
                  options.measure?.() ?? pin,
                  options.noOp ?? false,
                ),
              catch: () => InstallationError.make({ reason: "evidence" }),
            });
            if (!applied) return "conflict" as const;
            writes.push(label);
            if (label === options.stopAfter)
              return yield* InstallationError.make({ reason: "evidence" });
            return "applied" as const;
          }),
      }),
    ),
  );
  return { writes, layer };
}
