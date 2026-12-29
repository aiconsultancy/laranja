import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Layer, Schema } from "effect";

import { InstallationRoleVerifier } from "../src/hosts/installation-roles.ts";
import {
  ProvisioningAudit,
  ProvisioningCheckpoint,
  ProvisioningHistory,
  provisioningHistoryDigest,
  ProvisioningRetirement,
  verifyProvisioningRetirement,
} from "../src/hosts/provisioning-retirement.ts";
import {
  InstallationMeasurement,
  InstallationVerifier,
  VerificationPin,
  verifyInstallation,
} from "../src/hosts/verify-installation.ts";
import { target } from "./installation-fixture.ts";
import { roles, scope, setup } from "./installation-roles-fixture.ts";
import { fresh, readReady } from "./provision-installation-fixture.ts";
import { handoff } from "./provision-owner-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Checkpoint = typeof ProvisioningCheckpoint.Type;
export type Contract = [
  Has<"ProvisioningHistoryPosition", Checkpoint["through"]>,
  Has<"ProvisioningHistoryDigest", Checkpoint["historyDigest"]>,
  Has<"InstallationCredentialId", Checkpoint["credential"]>,
  Has<"InstallationVerificationEpoch", Checkpoint["pin"]["epoch"]>,
];
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const rehearsal = Effect.fnUntraced(function* (db: ReturnType<typeof fresh>) {
  const {
    pin,
    inventory,
    clock,
    now,
    original,
    challenge,
    fetchKeys,
    calls,
    probe,
  } = yield* setup(db);
  const instance = yield* handoff(db, original);
  const visitor = yield* Layer.build(instance.visitor);
  const installation = yield* verifyInstallation(target).pipe(
    Effect.provideService(InstallationVerifier, { current: () => pin, probe }),
    Effect.provideContext(visitor),
    Effect.provideService(Clock.Clock, clock),
  );
  const checkedAt = yield* clock.currentTimeMillis;
  const { principal, credential, holders } = inventory.provisioner;
  const issuedAt = (now - 90) * 1000;
  const revokedAt = checkedAt + 500;
  const confirmedAt = revokedAt + 1;
  const verified = {
    pin: yield* Schema.decodeEffect(VerificationPin)(pin),
    installation,
    checkedAt,
  };
  const span = {
    account: target.account,
    principal,
    credential,
    holders,
    workloadReadable: false,
  } as const;
  const boundary = checkedAt - 30_000;
  const spans = [
    { position: 1, from: issuedAt, until: boundary, ...span },
    { position: 2, from: boundary, until: checkedAt, ...span },
    { position: 3, from: checkedAt, until: confirmedAt, ...span },
  ] as const;
  const history = {
    verified,
    spans,
  } satisfies typeof ProvisioningHistory.Encoded;
  const bytes = encode(history);
  const retired = { ...pin, epoch: pin.epoch + 1 };
  const checkpoint = {
    pin: retired,
    principal,
    credential,
    issuedAt,
    revokedAt,
    verifiedEpoch: pin.epoch,
    confirmedAt,
    state: "revoked",
    through: spans.length,
    historyDigest: provisioningHistoryDigest(bytes),
  } as const satisfies typeof ProvisioningCheckpoint.Encoded;
  yield* clock.setTime((now + 1) * 1000);
  const service: typeof InstallationRoleVerifier.Service = {
    fetchKeys,
    challenge: challenge((role) => role, {
      pin: retired,
      iat: now + 1,
      exp: now + 31,
    }),
    current: () => ({
      ...inventory,
      pin: retired,
      greatestSecond: readReady(db).control.invitation?.greatestSecond,
    }),
  };
  const verification: typeof InstallationVerifier.Service = {
    current: () => ({ ...retired, epoch: instance.epoch() + 1 }),
    probe: (target, probeId) =>
      Effect.map(probe(target, probeId), (observed) => ({
        ...Schema.decodeUnknownSync(InstallationMeasurement)(observed),
        epoch: instance.epoch() + 1,
      })),
  };
  const run = (
    audit: Partial<typeof ProvisioningAudit.Service> = {},
    changes: Partial<typeof InstallationRoleVerifier.Service> = {},
    host: Partial<typeof InstallationVerifier.Service> = {},
  ) =>
    verifyProvisioningRetirement.pipe(
      Effect.provideService(ProvisioningAudit, {
        current: () => checkpoint,
        history: () => bytes,
        ...audit,
      }),
      Effect.provideService(InstallationRoleVerifier, {
        ...service,
        ...changes,
      }),
      Effect.provideService(InstallationVerifier, { ...verification, ...host }),
      Effect.provideContext(visitor),
      Effect.provideService(Clock.Clock, clock),
    );
  return {
    run,
    calls,
    history,
    bytes,
    checkpoint,
    inventory,
    service,
    verification,
    now,
  };
});
type Fixture = Effect.Success<ReturnType<typeof rehearsal>>;
const refused = Effect.fnUntraced(function* (run: ReturnType<Fixture["run"]>) {
  expect(yield* Effect.flip(run)).toMatchObject({ reason: "evidence" });
});

test("operator verifies a claimed installation before and after independent revocation without changing it", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, calls, checkpoint, bytes, now } = yield* rehearsal(db);
    const before = readReady(db);
    const codec = Schema.fromJsonString(ProvisioningHistory);
    expect(
      yield* Schema.encodeEffect(codec)(
        yield* Schema.decodeEffect(codec)(bytes),
      ),
    ).toBe(bytes);
    const report = yield* run();
    expect(yield* Schema.encodeEffect(ProvisioningRetirement)(report)).toEqual({
      scope,
      roles,
      advisory: true,
      version: target.version,
      epoch: checkpoint.pin.epoch,
      checkedAt: (now + 1) * 1000,
      provisioning: "revoked",
      workloadExposure: "none",
    });
    expect(yield* run()).toEqual(report);
    expect(new Set(calls.map((c) => c.id)).size).toBe(8);
    expect(readReady(db)).toEqual(before);
  }).pipe(Effect.scoped, Effect.runPromise));

test("current holders cannot establish continuous exclusive access or repair a past exposure", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, calls, history, bytes, checkpoint, inventory } =
      yield* rehearsal(db);
    const {
      verified,
      spans: [first, middle, last],
    } = history;
    const damaged = (change: object) => ({
      ...history,
      spans: [first, { ...middle, ...change }, last],
    });
    for (const invalid of [
      inventory.provisioner,
      {},
      { verified, spans: [first, last] },
      { verified, spans: [first, last, middle] },
      { verified, spans: [first, middle, middle, last] },
      {
        verified,
        spans: [first, middle, { ...last, until: checkpoint.revokedAt }],
      },
      { verified, spans: [first, middle, { ...last, workloadReadable: true }] },
      damaged({ from: middle.from + 1 }),
      damaged({ until: middle.until + 1 }),
      damaged({ position: 1 }),
      damaged({ principal: inventory.workload.principal }),
      damaged({ credential: inventory.updater.credential }),
      damaged({ account: "f".repeat(32) }),
      damaged({ workloadReadable: true }),
      damaged({ holders: ["provisioner", "workload"] }),
      damaged({ holders: [] }),
      damaged({ workloadReadable: undefined }),
      damaged({ token: "private-sentinel" }),
      {
        verified: {
          ...verified,
          installation: { ...verified.installation, claim: "pending" },
        },
        spans: history.spans,
      },
      {
        verified: {
          ...verified,
          installation: {
            ...verified.installation,
            owner: "other@example.org",
          },
        },
        spans: history.spans,
      },
      { verified: { ...verified, pin: checkpoint.pin }, spans: history.spans },
      {
        verified: {
          ...verified,
          pin: { ...verified.pin, alternates: ["https://other.example.org"] },
        },
        spans: history.spans,
      },
      {
        verified: { ...verified, checkedAt: checkpoint.revokedAt },
        spans: history.spans,
      },
      {
        verified: { ...verified, checkedAt: verified.checkedAt - 1000 },
        spans: history.spans,
      },
    ]) {
      const raw = encode(invalid);
      // Even a pinned export cannot excuse a contradiction in the history.
      yield* refused(
        run({
          history: () => raw,
          current: () => ({
            ...checkpoint,
            historyDigest: provisioningHistoryDigest(raw),
          }),
        }),
      );
    }
    const duplicate = bytes.replace(
      '"workloadReadable":false',
      '"workloadReadable":true,"workloadReadable":false',
    );
    yield* refused(
      run({
        history: () => duplicate,
        current: () => ({
          ...checkpoint,
          historyDigest: provisioningHistoryDigest(duplicate),
        }),
      }),
    );
    yield* refused(run({ history: () => undefined }));
    yield* refused(
      run({
        history: () => {
          throw new Error("private-sentinel");
        },
      }),
    );
    const excessive = " ".repeat(128 * 1024) + bytes;
    yield* refused(
      run({
        history: () => excessive,
        current: () => ({
          ...checkpoint,
          historyDigest: provisioningHistoryDigest(excessive),
        }),
      }),
    );
    const confirmedAt = checkpoint.confirmedAt + 1000;
    const future = encode({
      ...history,
      spans: [first, middle, { ...last, until: confirmedAt }],
    });
    yield* refused(
      run({
        history: () => future,
        current: () => ({
          ...checkpoint,
          confirmedAt,
          historyDigest: provisioningHistoryDigest(future),
        }),
      }),
    );
    expect(calls).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a missing or stale checkpoint, mixed identity and drift at service challenge withhold the advisory", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, history, checkpoint, inventory, service, verification, now } =
      yield* rehearsal(db);
    const before = readReady(db);
    yield* refused(run({ current: () => undefined }));
    for (const change of [
      { issuedAt: checkpoint.issuedAt - 1 },
      { revokedAt: checkpoint.confirmedAt + 1 },
      { confirmedAt: checkpoint.revokedAt - 1 },
      { confirmedAt: (now + 2) * 1000 },
      { through: 2 },
      { through: 257 },
      { verifiedEpoch: 1 },
      { state: "expired" },
      { state: "requested" },
      { historyDigest: "0".repeat(64) },
      { credential: inventory.workload.credential },
      { principal: inventory.updater.principal },
      { pin: { ...checkpoint.pin, epoch: checkpoint.pin.epoch + 1 } },
    ])
      yield* refused(run({ current: () => ({ ...checkpoint, ...change }) }));
    yield* refused(run({}, {}, { current: () => history.verified.pin }));
    for (const change of [
      { principal: "service:another.access" },
      { credential: "c".repeat(32) },
      { credential: inventory.workload.credential },
      { operations: ["provision"] },
    ]) {
      yield* refused(
        run(
          {},
          {
            current: () => ({
              ...inventory,
              pin: checkpoint.pin,
              provisioner: { ...inventory.provisioner, ...change },
            }),
          },
        ),
      );
    }
    let revoked = true;
    yield* refused(
      run(
        { current: () => (revoked ? checkpoint : undefined) },
        {
          challenge: (role, id) =>
            service.challenge(role, id).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  revoked = false;
                }),
              ),
            ),
        },
      ),
    );
    expect(revoked).toBe(false);
    let probes = 0;
    yield* refused(
      run(
        { history: () => (probes === 2 ? undefined : encode(history)) },
        {},
        {
          probe: (target, id) =>
            verification.probe(target, id).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  probes++;
                }),
              ),
            ),
        },
      ),
    );
    expect(probes).toBe(2);
    expect(readReady(db)).toEqual(before);
    db.run("INSERT INTO quarantine VALUES(1)");
    yield* refused(run());
  }).pipe(Effect.scoped, Effect.runPromise));
