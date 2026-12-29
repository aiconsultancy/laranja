import { expect } from "bun:test";
import { ok, strictEqual } from "node:assert";
import { isDeepStrictEqual } from "node:util";

import { Context, Effect, Layer, Option, Schema } from "effect";
import type { JWTPayload } from "jose";

import { claimFirstOwner, OwnerControl } from "../../src/hosts/first-owner.ts";
import {
  InstallationVerifier,
  readInstalledPlatform,
} from "../../src/hosts/verify-installation.ts";
import { request } from "../../tests/first-owner-fixture.ts";
import {
  type fresh,
  quarantine,
  readReady,
} from "../../tests/provision-installation-fixture.ts";
import {
  enrolmentSlot,
  handoff,
  install,
  retained,
} from "../../tests/provision-owner-fixture.ts";
import { policy, sign, trackedAccess } from "../../tests/site-fixture.ts";
import { observedInstallation } from "../../tests/verify-installation-fixture.ts";
import {
  ApproverNomination,
  enrolApprover,
  EnrolmentReceipt,
  type EnrolmentRegistration,
  nominationDigest,
} from "./approver-enrolment.ts";
import { Scope } from "./environment.ts";

type Registration = typeof EnrolmentRegistration.Encoded;
type Database = ReturnType<typeof fresh>;
type Host = Parameters<typeof enrolApprover>[0];
const codec = Schema.fromJsonString(EnrolmentReceipt);
const encode = Schema.encodeOption(codec);
const decode = Schema.decodeOption(codec, { onExcessProperty: "error" });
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
  // Only a confirmed insertion establishes history. An approved
  // nomination and a later verification watermark cannot do so.
  let retainedReceipt: string | undefined;
  const admitted = db;
  const recorded = (db: Database): typeof EnrolmentReceipt.Type | null => {
    ok(admitted.sameAdmission(db));
    let found: typeof EnrolmentReceipt.Type | null = null;
    readReady(db, (snapshot) => {
      retained(snapshot, original);
      const data = enrolmentSlot(db);
      ok(data === retainedReceipt);
      if (data === undefined) return;
      const receipt = Option.getOrThrow(decode(data));
      const { invitation } = snapshot.control;
      ok(invitation && invitation.greatestSecond >= receipt.recordedAt);
      ok(isDeepStrictEqual(receipt.nomination.owner, owner));
      strictEqual(receipt.nomination.scope, scope);
      strictEqual(data, Option.getOrThrow(encode(receipt)));
      found = receipt;
    });
    return found;
  };
  const assertCustody = (journal: Database, writer: typeof receipts) => {
    ok(admitted.sameAdmission(journal));
    writer.assertJournal(journal, original);
  };
  const hostFor = (
    db: Database,
    current = registration,
    writer = receipts,
  ): Host & { recorded: () => ReturnType<typeof recorded> } => ({
    exclusive: (effect) => writer.exclusive(effect, () => retainedReceipt),
    beginVerification: (time, control) => {
      ok(admitted.sameAdmission(db));
      writer.assertBound(db, time, control.store, original);
      return writer.beginVerification(db);
    },
    verify: trackedAccess,
    platformPin: () => structuredClone(pin),
    registrationReader: (time, control) => {
      writer.assertBound(db, time, control.store, original);
      recorded(db);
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
    // Historical recovery uses the independently retained nomination.
    recorded: () => {
      assertCustody(db, writer);
      const receipt = recorded(db);
      if (receipt)
        ok(isDeepStrictEqual(receipt.nomination, current.nomination));
      return receipt;
    },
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
  yield* clock.setTime((now + 5) * 1000);
  const host = hostFor(db);
  const run = (input = confirm(), changes: Partial<Host> = {}) =>
    enrolApprover({ ...host, ...changes }, input).pipe(
      Effect.provideContext(visitor),
      at,
    );
  return {
    recorded,
    now,
    original,
    pending,
    reader,
    visitor,
    clock,
    at,
    host,
    hostFor,
    registration,
    signIn,
    confirm,
    run,
  };
});
