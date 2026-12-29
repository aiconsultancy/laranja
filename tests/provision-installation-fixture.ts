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
  maxInstallationInvitationSeconds,
  ProvisioningState,
} from "../src/hosts/provision-installation.ts";
import {
  empty,
  inventory,
  pin,
  target,
  reader,
} from "./installation-fixture.ts";
import { InstallationJournal, Snapshot } from "./provision-journal.ts";

export const initialFor = Effect.fnUntraced(function* (release: typeof pin) {
  const inspected = yield* inspectInstallation(target).pipe(
    Effect.provide(reader(empty, release)),
  );
  if (inspected.state !== "new")
    return yield* Effect.die("expected empty target");
  return inspected.plan;
});
export const initial = initialFor(pin);
export { Snapshot };
const decode = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      inventory: Schema.Unknown,
      control: Schema.Struct({
        checkpoint: Schema.Unknown,
        application: Schema.Unknown,
        invitation: Schema.NullOr(
          Schema.Struct({
            reservation: Schema.Unknown,
            record: Schema.Unknown,
          }),
        ),
      }),
    }),
  ),
  { onExcessProperty: "error" },
);
const checked = Schema.decodeUnknownOption(Snapshot, {
  onExcessProperty: "error",
});
const encode = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));
const sameInventory = Schema.toEquivalence(InstallationEvidence);
const sameControl = Schema.toEquivalence(ProvisioningState);

const timePath = "$.control.invitation.greatestSecond";
// Seed or tamper in tests only. A prepared installation update cannot replace
// the clock after seeding. Both fields share the same SQLite commit at seed.
const seed = `UPDATE installation SET data = json_remove(?, '${timePath}'), greatest = ?`;
export function save(
  db: InstallationJournal,
  snapshot: typeof Snapshot.Encoded,
) {
  db.run(seed, [
    Option.getOrNull(encode(snapshot)),
    snapshot.control.invitation?.greatestSecond ?? null,
  ]);
}
// A committed seed mismatch requires reconciliation even if an apparently
// valid pair reappears. Never clear this separate marker during provisioning.
export function quarantine(db: InstallationJournal) {
  // A stopped bit alone cannot preserve a contradiction on a transferred
  // journal. Withdraw first, even if both SQLite writes will fail.
  db.withdrawAttachment();
  // A read on this connection cannot confirm that either stop will survive
  // an ambient rollback. Withdraw admission outside SQLite instead.
  const ambient = Option.liftThrowable(() => db.inTransaction)();
  if (!Option.contains(ambient, false)) return db.retire();
  // A local failure on one statement must not skip the other. Read both
  // stops back after both attempts, including silently ignored updates.
  const attempt = Option.liftThrowable((sql: string) => db.run(sql));
  const confirm = Option.liftThrowable((sql: string) =>
    ok(db.query(sql).get()),
  );
  attempt("INSERT OR IGNORE INTO quarantine VALUES (1)");
  attempt("UPDATE dispatch_ready SET ready = 0 WHERE ready = 1");
  const marker = confirm("SELECT id FROM quarantine WHERE id = 1");
  const frozen = confirm(
    "SELECT id FROM dispatch_ready WHERE id = 1 AND ready = 0",
  );
  if (Option.isNone(marker) && Option.isNone(frozen)) db.retire();
}

// Read raw bytes before applying any SQLite JSON functions. Requiring the
// compact encoded form also refuses duplicate keys and malformed numbers.
function decodeStored(row: {
  data: string;
  greatest: number | null;
  seeded: number | null;
}) {
  const raw = decode(row.data);
  if (Option.isNone(raw) || Option.getOrNull(encode(raw.value)) !== row.data)
    return Option.none();
  const { inventory, control } = raw.value;
  const { invitation } = control;
  const seeded = invitation !== null;
  if (row.seeded !== Number(seeded) || seeded !== (row.greatest !== null))
    return Option.none();
  return checked({
    inventory,
    control: {
      ...control,
      invitation: invitation && { ...invitation, greatestSecond: row.greatest },
    },
  });
}
export function readSnapshot(db: Pick<InstallationJournal, "query">) {
  const row = db
    .query<
      { data: string; greatest: number | null; seeded: number | null },
      []
    >(
      `SELECT data,greatest,(SELECT seeded FROM dispatch_ready WHERE id=1) AS seeded FROM installation`,
    )
    .get();
  return row && decodeStored(row);
}
export function load(db: InstallationJournal) {
  const result = readSnapshot(db);
  if (!result || Option.isNone(result)) {
    if (!db.inTransaction) quarantine(db);
    throw new Error("unconfirmed installation state");
  }
  return result.value;
}
export function fresh(removeAdmission?: (path: string) => void) {
  const db = InstallationJournal.fresh(removeAdmission);
  db.run(
    `CREATE TABLE installation (id INTEGER PRIMARY KEY CHECK(id = 1),
      data TEXT NOT NULL CHECK(json_type(data, '${timePath}') IS NULL), greatest INTEGER)`,
  );
  db.run(`CREATE TABLE dispatch_ready (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    ready INTEGER NOT NULL CHECK(ready IN (0, 1)),
    seeded INTEGER NOT NULL CHECK(seeded IN (0, 1)))`);
  db.run("CREATE TABLE quarantine (id INTEGER PRIMARY KEY CHECK(id = 1))");
  db.run("INSERT INTO dispatch_ready VALUES (1, 1, 0)");
  db.run("INSERT INTO installation (id, data) VALUES (1, '{}')");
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
        expiresAt: now + maxInstallationInvitationSeconds,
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

const encodeChecked = Schema.encodeOption(Schema.fromJsonString(Snapshot));

// Prepare and validate every byte before the last clock check. Once a clock
// exists, the prepared update preserves its live value inside SQLite.
function prepare(db: InstallationJournal, args: Apply, clock: Clock.Clock) {
  const [, control] = args;
  const updated = checked(change(args, clock));
  strictEqual(updated._tag, "Some");
  const encoded = encodeChecked(updated.value);
  strictEqual(encoded._tag, "Some");
  const seedAt = control.invitation
    ? undefined
    : updated.value.control.invitation?.greatestSecond;
  const update = db.query<never, [string]>(
    `UPDATE installation SET data = json_remove(?, '${timePath}')`,
  );
  const invite = db.query<never, [string, number]>(seed);
  const submit =
    seedAt === undefined
      ? () => update.run(encoded.value)
      : () => invite.run(encoded.value, seedAt);
  return {
    seedAt,
    expected: updated.value,
    submit,
  };
}

// Keep the evidence of prior seeding even when a failure freezes dispatch.
function checkReady(db: InstallationJournal, expected: boolean) {
  ok(db.admitted());
  const marker = db
    .query<{ ready: number }, []>(
      "SELECT ready FROM dispatch_ready WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM quarantine)",
    )
    .get();
  strictEqual(marker?.ready, Number(expected));
}
function advance(
  db: InstallationJournal,
  expected: typeof Snapshot.Type,
  prior: typeof InvitationWatermark.Type,
  second: number,
) {
  if (second <= prior) return prior;
  const greatest = InvitationWatermark.make(second);
  db.transaction(() => {
    strictEqual(
      db.run("UPDATE installation SET greatest = ? WHERE greatest = ?", [
        greatest,
        prior,
      ]).changes,
      1,
    );
    checkReady(db, false);
    verifyState(db, expected, greatest);
  })();
  return greatest;
}

function verifyState(
  db: InstallationJournal,
  expected: typeof Snapshot.Type,
  greatestSecond: typeof InvitationWatermark.Type | undefined,
) {
  const persisted = load(db);
  const { control, inventory } = expected;
  ok(sameInventory(inventory, persisted.inventory));
  if (greatestSecond === undefined) {
    ok(sameControl(control, persisted.control));
    return;
  }
  ok(control.invitation);
  ok(
    sameControl(
      { ...control, invitation: { ...control.invitation, greatestSecond } },
      persisted.control,
    ),
  );
}

type ValidateRead = (snapshot: typeof Snapshot.Type) => void;
// A timeout can leave dispatch stopped. Compare private evidence before
// refusing the read so contradictions still quarantine. Only a replay
// admitted on this connection may finish the comparison after withdrawal.
function checkedRead(db: InstallationJournal, validateRead?: ValidateRead) {
  strictEqual(db.inTransaction, false);
  if (!db.requiresComparison) checkReady(db, true);
  const snapshot = load(db);
  const validate = (check: ValidateRead) => {
    try {
      check(snapshot);
    } catch (error) {
      quarantine(db);
      throw error;
    }
  };
  if (db.requiresComparison) {
    validate((current) => db.compare(current));
    checkReady(db, true);
  }
  if (validateRead) validate(validateRead);
  return snapshot;
}

export function holdReplay(
  db: InstallationJournal,
  validateRead: ValidateRead,
) {
  return db.holdReplay(
    () => quarantine(db),
    () => checkedRead(db, validateRead),
  );
}

export function readReady(
  db: InstallationJournal,
  validateRead?: ValidateRead,
) {
  return db.inspect(() => {
    if (db.requiresComparison) ok(db.admitted());
    return checkedRead(db, validateRead);
  });
}

// A single connection and synchronous dispatch model one installation lock.
// Commit each advance separately so even a failed mutation cannot undo it.
export function beginDispatch(
  db: InstallationJournal,
  latest: typeof Snapshot.Type,
) {
  let greatest = latest.control.invitation?.greatestSecond;
  db.transaction(() => {
    strictEqual(
      db.run("UPDATE dispatch_ready SET ready = 0 WHERE id = 1 AND ready = 1")
        .changes,
      1,
    );
    checkReady(db, false);
    verifyState(db, latest, greatest);
  })();

  // Prepare the transaction before the final clock check. No workload change
  // is visible unless the complete result and journal are verified together.
  type Mutation = { submit: () => void; expected: typeof Snapshot.Type };
  const transaction = db.transaction((mutation?: Mutation) => {
    mutation?.submit();
    const expected = mutation?.expected ?? latest;
    const seeded = Number(expected.control.invitation !== null);
    strictEqual(
      db.run(
        "UPDATE dispatch_ready SET ready = 1, seeded = max(seeded, ?) WHERE id = 1 AND ready = 0",
        [seeded],
      ).changes,
      1,
    );
    checkReady(db, true);
    verifyState(db, expected, greatest);
  });
  // An unsuccessful advance or any commit consumes this dispatch. A
  // caller catching its failure cannot retry with an empty transaction.
  let open = true;
  return {
    commit: (mutation?: Mutation) => {
      ok(open);
      open = false;
      transaction(mutation);
    },
    advance: (second: number) => {
      ok(open);
      if (greatest === undefined) return undefined;
      open = false;
      greatest = advance(db, latest, greatest, second);
      open = true;
      return greatest;
    },
  };
}

function dispatch(
  db: InstallationJournal,
  args: Apply,
  clock: Clock.Clock,
  measured: typeof pin,
  prepared: ReturnType<typeof prepare>,
  validateRead?: ValidateRead,
) {
  const [current, control, write, ready] = args;
  if (db.inTransaction) return false;
  const latest = readReady(db, validateRead);
  if (
    !sameInventory(latest.inventory, current.evidence) ||
    !sameControl(latest.control, control) ||
    current.pin.cliDigest !== measured.cliDigest ||
    current.pin.version !== measured.version ||
    (write.kind === "create" &&
      write.resource === "protect" &&
      latest.inventory.resources.ingress !== null)
  )
    return false;
  const boundary = beginDispatch(db, latest);
  const eligible =
    ready(boundary.advance) &&
    (prepared.seedAt === undefined ||
      prepared.seedAt === Math.floor(clock.currentTimeMillisUnsafe() / 1000));
  boundary.commit(eligible ? prepared : undefined);
  return eligible;
}

export function operator(
  db: InstallationJournal,
  options: {
    readonly validateRead?: ValidateRead;
    readonly stopAfter?: string;
    readonly afterPrepare?: Effect.Effect<void>;
    readonly release?: typeof pin;
    readonly measure?: () => typeof pin;
  } = {},
) {
  const failure = () =>
    InstallationError.make({
      reason: db.admitted() ? "evidence" : "reconcile",
    });
  const writes: string[] = [];
  const release = options.release ?? { ...pin };
  const read = Effect.try({
    try: () => readReady(db, options.validateRead),
    catch: failure,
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
              try: () => prepare(db, args, clock),
              catch: failure,
            });
            if (options.afterPrepare) yield* options.afterPrepare;
            const applied = yield* Effect.try({
              try: () =>
                dispatch(
                  db,
                  args,
                  clock,
                  options.measure?.() ?? pin,
                  prepared,
                  options.validateRead,
                ),
              catch: failure,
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
