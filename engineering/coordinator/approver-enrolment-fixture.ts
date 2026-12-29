import { expect } from "bun:test";
import { ok, strictEqual } from "node:assert";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { Context, Effect, Layer, Option, Schema } from "effect";
import type { JWTPayload } from "jose";

import { claimFirstOwner, OwnerControl } from "../../src/hosts/first-owner.ts";
import {
  InstallationVerifier,
  readInstalledPlatform,
  VerificationPin,
} from "../../src/hosts/verify-installation.ts";
import { request } from "../../tests/first-owner-fixture.ts";
import {
  type fresh,
  load,
  quarantine,
  readReady,
  Snapshot,
} from "../../tests/provision-installation-fixture.ts";
import {
  enrolmentSlot,
  handoff,
  install,
  retained,
} from "../../tests/provision-owner-fixture.ts";
import { policy, sign, trackedAccess } from "../../tests/site-fixture.ts";
import { observedInstallation } from "../../tests/verify-installation-fixture.ts";
import { type ChildFault, launchChild } from "./approver-enrolment-child.ts";
import {
  ApproverNomination,
  enrolApprover,
  EnrolmentReceipt,
  EnrolmentRegistration,
  nominationDigest,
} from "./approver-enrolment.ts";
import { Scope } from "./environment.ts";
import { active } from "./permissions.ts";

type Registration = typeof EnrolmentRegistration.Encoded;
type Database = ReturnType<typeof fresh>;
type Receipts = Effect.Success<ReturnType<typeof handoff>>["receipts"];
type Host = Parameters<typeof enrolApprover>[0];
const codec = Schema.fromJsonString(EnrolmentReceipt);
const encode = Schema.encodeOption(codec);
const decode = Schema.decodeOption(codec, { onExcessProperty: "error" });
// The private directory and database move together by rename. Retain
// their local identities outside SQLite for this one supervised transfer.
export const journalIdentity = (db: Database) => {
  const file = statSync(db.filename, { bigint: true });
  const directory = statSync(dirname(db.filename), { bigint: true });
  return {
    device: String(file.dev),
    directory: String(directory.ino),
    file: String(file.ino),
  };
};

export const EnrolmentRecords = Schema.Struct({
  journal: Schema.Struct({
    device: Schema.String,
    directory: Schema.String,
    file: Schema.String,
  }),
  original: Snapshot,
  pin: VerificationPin,
  registration: EnrolmentRegistration,
});

// Only the trusted writer may send this frame after SQLite commit. A
// visitor response or a row from the journal is never a commit frame.
export const CommitFrame = Schema.fromJsonString(
  Schema.Struct({
    journal: EnrolmentRecords.fields.journal,
    data: Schema.String,
  }),
);
const decodeCommit = Schema.decodeOption(CommitFrame, {
  onExcessProperty: "error",
});
export function readCommit(
  wire: string,
  records: typeof EnrolmentRecords.Type,
) {
  const frame = Option.getOrNull(decodeCommit(wire));
  if (!frame || !isDeepStrictEqual(frame.journal, records.journal))
    return undefined;
  const receipt = Option.getOrNull(decode(frame.data));
  if (
    !receipt ||
    !records.original.control.invitation ||
    receipt.recordedAt < records.original.control.invitation.greatestSecond ||
    !isDeepStrictEqual(receipt.nomination, records.registration.nomination) ||
    !active(
      records.registration.rules,
      receipt.nomination.nominee,
      (receipt.recordedAt + 1) * 1000 - 1,
    ) ||
    !Option.contains(encode(receipt), frame.data) ||
    !Option.contains(Schema.encodeOption(CommitFrame)(frame), wire)
  )
    return undefined;
  return frame.data;
}

function compareSlot(
  db: Database,
  snapshot: typeof Snapshot.Type,
  original: typeof Snapshot.Type,
  scope: typeof Scope.Type,
  expected: string | undefined,
): typeof EnrolmentReceipt.Type | null {
  retained(snapshot, original);
  const data = enrolmentSlot(db);
  ok(data === expected);
  if (data === undefined) return null;
  const receipt = Option.getOrThrow(decode(data));
  const { invitation } = snapshot.control;
  ok(invitation && invitation.greatestSecond >= receipt.recordedAt);
  ok(
    isDeepStrictEqual(
      receipt.nomination.owner,
      original.control.invitation?.record,
    ),
  );
  strictEqual(receipt.nomination.scope, scope);
  strictEqual(data, Option.getOrThrow(encode(receipt)));
  return receipt;
}

function readSlot(
  db: Database,
  original: typeof Snapshot.Type,
  scope: typeof Scope.Type,
  expected: string | undefined,
): typeof EnrolmentReceipt.Type | null {
  let found: typeof EnrolmentReceipt.Type | null = null;
  readReady(db, (snapshot) => {
    found = compareSlot(db, snapshot, original, scope, expected);
  });
  return found;
}

// A failed binding or inspection withdraws admission before any other
// recovery call, including when SQLite cannot confirm quarantine.
function inspect<A>(db: Database, read: () => A) {
  const checked = Option.liftThrowable(read)();
  if (Option.isNone(checked)) db.retire();
  return checked;
}

// Only the first operator-owned transfer starts with a known empty slot.
// An empty frame can explain a stopped, empty journal for diagnosis.
// It can never establish a baseline for another enrolment attempt.
function baseline(records: typeof EnrolmentRecords.Type, wire: string | null) {
  const owner = records.original.control.invitation?.record;
  ok(owner?.state === "claimed" && records.pin.platform);
  const scope = Scope.make(records.pin.platform.scope);
  const data = wire === null ? undefined : readCommit(wire, records);
  ok(wire === null || wire === "" || data !== undefined);
  return { owner, scope, data, wire };
}

function readBaseline(
  db: Database,
  records: typeof EnrolmentRecords.Type,
  expected: ReturnType<typeof baseline> | undefined,
) {
  ok(db.admitted() && isDeepStrictEqual(journalIdentity(db), records.journal));
  if (expected?.wire === null) {
    readReady(db, (snapshot) => {
      ok(!db.requiresComparison);
      ok(isDeepStrictEqual(snapshot, records.original));
      ok(enrolmentSlot(db) === undefined);
    });
  } else if (expected?.data !== undefined) {
    // The issuing supervisor compares its message inside every read,
    // including the first one, before checking dispatch readiness.
    ok(db.requiresComparison);
    readReady(db);
  } else {
    ok(!db.inTransaction);
    // Status and decoding failures invalidate all child evidence. Still
    // compare the independent owner and leave any unexplained row intact.
    let stopped = false;
    try {
      retained(load(db), records.original);
      stopped =
        expected?.wire === "" &&
        Boolean(
          db
            .query(
              "SELECT id FROM dispatch_ready WHERE ready=0 AND NOT EXISTS (SELECT 1 FROM quarantine)",
            )
            .get(),
        );
      if (stopped) ok(enrolmentSlot(db) === undefined);
    } catch (error) {
      quarantine(db);
      throw error;
    }
    ok(expected && stopped);
  }
  return expected;
}

// Keep the raw custody handle private until one synchronous comparison
// completes. A child never supplies a replacement registration or journal.
export function superviseChild(
  seed: Database,
  original: typeof EnrolmentRecords.Type,
) {
  const records = structuredClone(original);
  const input = Option.getOrThrow(
    Schema.encodeOption(Schema.fromJsonString(EnrolmentRecords))(records),
  );
  const held = seed.transfer();
  let greatest = records.original.control.invitation?.greatestSecond;
  const remember = (snapshot: typeof Snapshot.Type) => {
    const { invitation } = snapshot.control;
    ok(
      invitation &&
        greatest !== undefined &&
        invitation.greatestSecond >= greatest,
    );
    greatest = invitation.greatestSecond;
  };
  let child: ReturnType<typeof launchChild> | undefined;
  let phase: "initial" | "pending" | "compared" = "initial";
  let transfer: ReturnType<typeof baseline> | undefined;
  const compare = (journal: Database, snapshot: typeof Snapshot.Type) => {
    ok(
      transfer?.data &&
        isDeepStrictEqual(journalIdentity(journal), records.journal),
    );
    compareSlot(
      journal,
      snapshot,
      records.original,
      transfer.scope,
      transfer.data,
    );
    remember(snapshot);
  };
  return {
    filename: held.filename,
    launch(checkpoint: string) {
      ok(phase === "initial");
      phase = "pending";
      try {
        child = held.launch((root, permit) =>
          launchChild(root, permit, input, checkpoint),
        );
      } catch (error) {
        phase = "compared";
        throw error;
      }
      return { signal: child.signal, reached: child.reached };
    },
    reconcile(fault?: ChildFault) {
      const current = child;
      ok(phase === "pending" && current);
      try {
        using db = held.attach(compare);
        const checked = inspect(db, () => {
          transfer = Option.getOrUndefined(
            Option.liftThrowable(() =>
              baseline(records, current.inspect(fault)),
            )(),
          );
          return readBaseline(db, records, transfer);
        });
        if (Option.isNone(checked)) return "withdrawn";
        if (checked.value.data !== undefined) return "committed";
        // Never issue an empty-baseline host after a loss. The readiness
        // bit can be restored independently of the lost clock sample.
        db.retire();
        return "stopped";
      } finally {
        // Even a failed marker removal leaves only diagnostic access.
        phase = "compared";
      }
    },
    resume: (db: Database, receipts: Receipts) =>
      Effect.suspend(() => {
        ok(held.owns(db));
        return openEnrolment(
          db,
          structuredClone(records),
          receipts,
          transfer?.wire,
        );
      }),
    attach() {
      if (phase !== "compared") throw new Error("unresolved child transfer");
      const db = held.attach(compare);
      if (!held.owns(db)) return db; // Already withdrawn, diagnostics only.
      const checked = inspect(db, () => readReady(db));
      // A refused inspection closed and retired the previous connection.
      return Option.isSome(checked) ? db : held.attach("manual-comparison");
    },
    [Symbol.dispose]() {
      held[Symbol.dispose]();
    },
  };
}

export const setup = Effect.fnUntraced(function* (db: Database) {
  const { original: pending, now, clock, login, at } = yield* install(db);
  const initial = yield* handoff(db, pending);
  const ownerToken = yield* login(1);
  expect(
    yield* claimFirstOwner(request(ownerToken)).pipe(
      Effect.provideContext(yield* Layer.build(initial.visitor)),
      at,
    ),
  ).toBe("claimed");
  // Retain the terminal claim independently. The pending installation
  // snapshot alone permits any valid decision on the original reservation.
  const original = readReady(db, (current) => retained(current, pending));
  const owner = original.control.invitation?.record;
  const {
    visitor: services,
    reader,
    receipts,
    epoch,
  } = yield* handoff(db, original);
  const visitor = yield* Layer.build(services);
  const plan = original.inventory.resources.project;
  ok(owner?.state === "claimed" && plan);
  db.run(
    "CREATE TABLE enrolment (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)",
  );
  const nominee = "user:check";
  const platform = {
    team: "Platform",
    name: "Laranja",
    scope: "studio/laranja/production",
  };
  const origin = "https://" + owner.reservation.target.host;
  const { expected, measurement } = observedInstallation(
    owner.reservation,
    now * 1000,
  );
  const pin = { ...expected, platform, epoch: epoch() };
  const verified = yield* readInstalledPlatform(
    new Request(origin, {
      headers: { Origin: origin, "Cf-Access-Jwt-Assertion": ownerToken },
    }),
    { scope: platform.scope },
  ).pipe(
    Effect.provideService(OwnerControl, {
      ...Context.get(visitor, OwnerControl),
      verify: trackedAccess,
    }),
    Effect.provideService(InstallationVerifier, {
      current: () => pin,
      probe: (_, probeId) =>
        Effect.succeed({
          ...measurement,
          probeId,
          epoch: epoch(),
          project: {
            ...measurement.project,
            platform: {
              team: "Platform",
              name: "Laranja",
              scope: "studio/laranja/production",
            },
          },
        }),
    }),
    Effect.provideContext(visitor),
    at,
  );
  const scope = Scope.make(verified.scope);
  strictEqual(scope, pin.platform.scope);
  const policyVersion = "policy-1";
  const id = "a".repeat(32);
  const changeScope = { organizationId: "studio", projectId: "laranja" };
  const registration: Registration = {
    nomination: {
      id,
      owner: structuredClone(owner),
      scope,
      nominee,
      openedAt: now + 1,
      expires: (now + 120) * 1000,
      policyVersion,
    },
    project: { plan, scope },
    rules: {
      scope,
      policy: { ...policy, changeScope },
      observer: "service:observer.access",
      revoked: [],
      expiries: [{ principal: nominee, expires: (now + 90) * 1000 }],
      delegations: [],
    },
    policyVersion,
  };
  const records = yield* Schema.decodeUnknownEffect(EnrolmentRecords)({
    journal: journalIdentity(db),
    original,
    pin,
    registration,
  });
  const session = yield* beginEnrolment(db, records, receipts);
  yield* clock.setTime((now + 5) * 1000);
  const host = session.hostFor(db);
  const run = (input = session.confirm(), changes: Partial<Host> = {}) =>
    enrolApprover({ ...host, ...changes }, input).pipe(
      Effect.provideContext(visitor),
      at,
    );
  return {
    ...session,
    records,
    now,
    original,
    pending,
    reader,
    visitor,
    clock,
    at,
    host,
    run,
  };
});

// Rebuild the same host from independent operator records. A restart
// requires fresh services and a locally signed synthetic confirmation.
export function beginEnrolment(
  db: Database,
  records: typeof EnrolmentRecords.Type,
  receipts: Receipts,
) {
  return openEnrolment(db, records, receipts, null);
}

const openEnrolment = Effect.fnUntraced(function* (
  admitted: Database,
  records: typeof EnrolmentRecords.Type,
  receipts: Receipts,
  wire: string | null | undefined,
) {
  // A deferred bootstrap has no right to retire a serial successor.
  ok(!admitted.isClosed);
  const { original, pin, registration: retainedRegistration } = records;
  const { owner, scope, data } = Option.getOrThrow(
    inspect(admitted, () => {
      ok(admitted.admitted() && wire !== undefined && wire !== "");
      receipts.assertJournal(admitted, original);
      return readBaseline(admitted, records, baseline(records, wire));
    }),
  );
  // Only a confirmed insertion establishes history. An approved
  // nomination and a later verification watermark cannot do so.
  let retainedReceipt = data;
  const origin = "https://" + owner.reservation.target.host;
  const now = owner.boundAt;
  const registration = structuredClone(retainedRegistration);
  const { id } = registration.nomination;
  const recorded = (db: Database): typeof EnrolmentReceipt.Type | null => {
    ok(admitted.sameAdmission(db));
    return readSlot(db, original, scope, retainedReceipt);
  };
  // Reject a foreign attachment before entering its inspection boundary.
  const inspectCurrent = <A>(journal: Database, run: () => A) => {
    ok(admitted.sameAdmission(journal));
    return journal.inspect(run);
  };
  const assertCustody = (journal: Database, writer: typeof receipts) =>
    inspectCurrent(journal, () => writer.assertJournal(journal, original));
  const hostFor = (
    db: Database,
    current: Registration = registration,
    writer = receipts,
  ): Host & { recorded: () => ReturnType<typeof recorded> } => ({
    exclusive(effect) {
      // The writer arms cleanup on its own journal as it acquires the gate.
      // Reject a foreign session before it can touch that connection.
      assertCustody(db, writer);
      return writer.exclusive(effect, () => retainedReceipt);
    },
    beginVerification: (time, control) =>
      inspectCurrent(db, () => {
        writer.assertBound(db, time, control.store, original);
        return writer.beginVerification(db);
      }),
    verify: trackedAccess,
    platformPin: () => structuredClone(pin),
    registrationReader: (time, control) => {
      inspectCurrent(db, () => {
        writer.assertBound(db, time, control.store, original);
        recorded(db);
      });
      return () => structuredClone(current);
    },
    stop() {
      assertCustody(db, writer);
      quarantine(db);
    },
    prepareReceipt(proposal, guard, confirmInsert) {
      assertCustody(db, writer);
      const receipt = structuredClone(proposal);
      strictEqual(receipt.nomination.scope, scope);
      ok(isDeepStrictEqual(owner, receipt.nomination.owner));
      writer.prepareReceipt(
        db,
        Option.getOrThrow(encode(receipt)),
        guard,
        confirmInsert,
      );
    },
    insertIfCurrent(receipt) {
      assertCustody(db, writer);
      const data = Option.getOrThrow(encode(receipt));
      const inserted = writer.commit(db, data);
      // The journal accepts only the exact independently prepared bytes.
      // Keep them before returning control to the caller, even on reply loss.
      if (inserted) retainedReceipt = data;
      return inserted;
    },
    readback: () => {
      assertCustody(db, writer);
      return recorded(db);
    },
    // Historical recovery requires the independently retained receipt.
    recorded: () =>
      inspectCurrent(db, () => {
        writer.assertJournal(db, original);
        const receipt = recorded(db);
        if (receipt)
          ok(isDeepStrictEqual(receipt.nomination, current.nomination));
        return receipt;
      }),
  });
  const signIn = Effect.fnUntraced(function* (
    claims: JWTPayload = {},
    subject: string = "check",
    nomination: Registration["nomination"] = registration.nomination,
  ) {
    const digest = yield* nominationDigest(
      yield* Schema.decodeEffect(ApproverNomination)(nomination),
    );
    return yield* Effect.promise(() =>
      sign(subject, {
        email: "reviewer@example.org",
        email_verified: true,
        laranja_enrolment: digest,
        identity_provider_id: owner.reservation.provider,
        auth_time: now + 2,
        iat: now + 3,
        exp: now + 600,
        ...claims,
      }),
    );
  });
  const token = yield* signIn();
  const confirm = (jwt = token, headers: Record<string, string> = {}) =>
    new Request(origin + "/_enrol-approver", {
      method: "POST",
      headers: {
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        "Cf-Access-Jwt-Assertion": jwt,
        "X-Laranja-Nomination": id,
        ...headers,
      },
    });
  return { recorded, hostFor, registration, signIn, confirm };
});
