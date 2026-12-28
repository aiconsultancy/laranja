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
  return db.run("UPDATE installation SET data = ?", [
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
  db.run(
    "CREATE TABLE advancing (id INTEGER PRIMARY KEY CHECK(id = 1), observed INTEGER NOT NULL)",
  );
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
  clock: Clock.Clock,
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
      const now = Math.floor(clock.currentTimeMillisUnsafe() / 1000);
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
      return { inventory: update({ gateway: expected.gateway }), control };
    case "stores":
    case "coordinator":
    case "workflows":
    case "project":
      return { inventory: update({ [write.resource]: plan }), control };
  }
}

const checked = Schema.decodeOption(Snapshot, { onExcessProperty: "error" });
const encodeChecked = Schema.encodeOption(Schema.fromJsonString(Snapshot));

// Prepare and validate every byte before the last clock check. Once a clock
// exists, the prepared update preserves its live value inside SQLite.
function prepare(db: Database, args: Apply, clock: Clock.Clock, noOp: boolean) {
  const [, control] = args;
  const updated = checked(change(args, clock));
  strictEqual(updated._tag, "Some");
  const encoded = encodeChecked(updated.value);
  strictEqual(encoded._tag, "Some");
  const statement = db.query<never, [string]>(
    control.invitation
      ? `UPDATE installation SET data = json_set(?, '$.control.invitation.greatestSecond',
       json_extract(data, '$.control.invitation.greatestSecond'))`
      : "UPDATE installation SET data = ?",
  );
  return {
    seedAt: control.invitation
      ? undefined
      : updated.value.control.invitation?.greatestSecond,
    submit: noOp ? () => undefined : () => statement.run(encoded.value),
  };
}

// Leave a durable stop on an unconfirmed advance, including after a restart.
// An affected row alone cannot prove the intended value survived a trigger.
function checkClock(db: Database) {
  strictEqual(db.query("SELECT observed FROM advancing").get(), null);
}
function advance(db: Database, second: number) {
  const snapshot = load(db);
  const prior = snapshot.control.invitation;
  if (!prior) return undefined;
  if (second <= prior.greatestSecond) return prior.greatestSecond;
  const greatestSecond = InvitationWatermark.make(second);
  const control = {
    ...snapshot.control,
    invitation: { ...prior, greatestSecond },
  };
  strictEqual(
    db.run("INSERT INTO advancing VALUES (1, ?)", [second]).changes,
    1,
  );
  strictEqual(save(db, { ...snapshot, control }).changes, 1);
  const persisted = load(db);
  ok(sameInventory(snapshot.inventory, persisted.inventory));
  ok(sameControl(control, persisted.control));
  strictEqual(db.run("DELETE FROM advancing WHERE id = 1").changes, 1);
  return persisted.control.invitation?.greatestSecond;
}

// A single connection and synchronous dispatch model one installation lock.
// Commit each advance separately so even a failed mutation cannot undo it.
function dispatch(
  db: Database,
  args: Apply,
  clock: Clock.Clock,
  measured: typeof pin,
  prepared: ReturnType<typeof prepare>,
) {
  const [current, control, write, ready] = args;
  checkClock(db);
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
  if (
    prepared.seedAt !== undefined &&
    prepared.seedAt !== Math.floor(clock.currentTimeMillisUnsafe() / 1000)
  )
    return false;
  if (!ready((second) => advance(db, second))) return false;
  prepared.submit();
  return true;
}

export function operator(
  db: Database,
  options: {
    readonly stopAfter?: string;
    readonly afterPrepare?: Effect.Effect<void>;
    readonly release?: typeof pin;
    readonly measure?: () => typeof pin;
    readonly noOp?: boolean;
  } = {},
) {
  const writes: string[] = [];
  const release = options.release ?? { ...pin };
  const read = Effect.try({
    try: () => {
      checkClock(db);
      return load(db);
    },
    catch: () => InstallationError.make({ reason: "evidence" }),
  });
  const layer = Layer.merge(
    Layer.succeed(
      InstallationReader,
      InstallationReader.of({
        pin: release,
        read: () => Effect.map(read, (snapshot) => snapshot.inventory),
      }),
    ),
    Layer.succeed(
      InstallationOperator,
      InstallationOperator.of({
        read: () => Effect.map(read, (snapshot) => snapshot.control),
        apply: (...args) =>
          Effect.gen(function* () {
            const [current, control, write] = args;
            if (write.kind === "create" && write.resource === "serve") {
              const { resources } = current.evidence;
              expect(resources.ingress).toMatchObject({
                state: "complete",
                application: control.application,
              });
              expect(resources.gateway?.state).toBe("staged");
              expect(resources.hostnameBinding).toBe(current.plan);
              expect(control.invitation?.record.state).toBe("pending");
            }
            const clock = yield* Clock.Clock;
            const label =
              write.kind === "checkpoint"
                ? "record-" + write.next.through
                : write.resource;
            const prepared = yield* Effect.try({
              try: () => prepare(db, args, clock, options.noOp ?? false),
              catch: () => InstallationError.make({ reason: "evidence" }),
            });
            if (options.afterPrepare) yield* options.afterPrepare;
            const applied = yield* Effect.try({
              try: () =>
                dispatch(db, args, clock, options.measure?.() ?? pin, prepared),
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
