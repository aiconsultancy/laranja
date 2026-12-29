import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { type Brand, Clock, Context, Effect, Schema } from "effect";

import { OwnerControl, verifiedFirstOwner } from "../src/hosts/first-owner.ts";
import { InstallationRoleVerifier } from "../src/hosts/installation-roles.ts";
import {
  ProvisioningAudit,
  ProvisioningCheckpoint,
  ProvisioningHistory,
  ProvisioningHistoryJson,
  provisioningHistoryDigest,
  ProvisioningRetirement,
  verifyProvisioningRetirement,
} from "../src/hosts/provisioning-retirement.ts";
import {
  readInstalledPlatform,
  InstallationVerifier,
  VerificationPin,
  verifyInstallation,
} from "../src/hosts/verify-installation.ts";
import { target } from "./installation-fixture.ts";
import { roles, scope, setup } from "./installation-roles-fixture.ts";
import { fresh, readReady, save } from "./provision-installation-fixture.ts";
import { trackedAccess } from "./site-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Checkpoint = typeof ProvisioningCheckpoint.Type;
export type Contract = [
  Has<"ProvisioningHistoryPosition", Checkpoint["through"]>,
  Has<"ProvisioningHistoryDigest", Checkpoint["historyDigest"]>,
  Has<"InstallationCredentialId", Checkpoint["credential"]>,
  Has<"InstallationVerificationEpoch", Checkpoint["pin"]["epoch"]>,
];
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const rehearsal = Effect.fnUntraced(function* (
  db: ReturnType<typeof fresh>,
  steps = 1,
) {
  const {
    pin,
    inventory,
    clock,
    now,
    advanceEpoch,
    challenge,
    roleVerifier,
    calls,
    verifier: verification,
    visitor,
    login,
  } = yield* setup(db);
  const installation = yield* verifyInstallation(target).pipe(
    Effect.provideService(InstallationVerifier, verification),
    Effect.provideContext(visitor),
    Effect.provideService(Clock.Clock, clock),
  );
  const owner = yield* verifiedFirstOwner.pipe(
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
    owner,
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
    terminal: { at: confirmedAt, ...span },
  } satisfies typeof ProvisioningHistory.Encoded;
  const bytes = encode(history);
  for (let i = 0; i < steps; i++) advanceEpoch();
  const retired = yield* Schema.decodeUnknownEffect(VerificationPin)(
    verification.current(),
  );
  const checkpoint = {
    pin: retired,
    principal,
    credential,
    issuedAt,
    revokedAt,
    verifiedEpoch: pin.epoch,
    transition: "retirement-only",
    confirmedAt,
    state: "revoked",
    through: spans.length,
    historyDigest: provisioningHistoryDigest(bytes),
  } as const satisfies typeof ProvisioningCheckpoint.Encoded;
  yield* clock.setTime((now + 1) * 1000);
  const service: typeof InstallationRoleVerifier.Service = {
    ...roleVerifier,
    challenge: challenge((role) => role, { iat: now + 1, exp: now + 31 }),
  };
  const readOwner = Effect.gen(function* () {
    const origin = "https://" + target.host;
    const visitorRequest = new Request(origin, {
      headers: { Origin: origin, "Cf-Access-Jwt-Assertion": yield* login(1) },
    });
    return yield* readInstalledPlatform(visitorRequest, { scope }).pipe(
      Effect.provideService(OwnerControl, {
        ...Context.get(visitor, OwnerControl),
        verify: trackedAccess,
      }),
      Effect.provideService(InstallationVerifier, verification),
      Effect.provideContext(visitor),
      Effect.provideService(Clock.Clock, clock),
    );
  });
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
    readOwner,
  };
});
function pinned(
  checkpoint: typeof ProvisioningCheckpoint.Encoded,
  raw: string,
) {
  return {
    history: () => raw,
    current: () => ({
      ...checkpoint,
      historyDigest: provisioningHistoryDigest(raw),
    }),
  };
}
type Fixture = Effect.Success<ReturnType<typeof rehearsal>>;
const refused = Effect.fnUntraced(function* (run: ReturnType<Fixture["run"]>) {
  const error = yield* Effect.flip(run);
  expect(error.reason).toBe("evidence");
  expect(encode(error)).not.toContain("private-sentinel");
});

test("operator verifies a claimed installation before and after independent revocation without changing it", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, calls, checkpoint, bytes, now } = yield* rehearsal(db);
    const before = readReady(db);
    const codec = ProvisioningHistoryJson;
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
      { terminal: { ...history.terminal, workloadReadable: true } },
      { terminal: { ...history.terminal, at: checkpoint.confirmedAt - 1 } },
      {
        terminal: {
          ...history.terminal,
          credential: inventory.updater.credential,
        },
      },
      { terminal: { ...history.terminal, holders: ["workload"] } },
      {
        verified: {
          ...verified,
          owner: {
            ...verified.owner,
            reservation: {
              ...verified.owner.reservation,
              audience: "f".repeat(64),
            },
          },
        },
      },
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
      const raw = encode({ ...history, ...invalid });
      // Even a pinned export cannot excuse a contradiction in the history.
      yield* refused(run(pinned(checkpoint, raw)));
    }
    const duplicate = bytes.replace(
      '"workloadReadable":false',
      '"workloadReadable":true,"workloadReadable":false',
    );
    yield* refused(run(pinned(checkpoint, duplicate)));
    yield* refused(run({ history: () => undefined }));
    yield* refused(run(pinned(checkpoint, encode(inventory.provisioner))));
    yield* refused(
      run({
        history: () => {
          throw new Error("private-sentinel");
        },
      }),
    );
    const excessive = encode({
      ...history,
      verified: {
        ...verified,
        pin: {
          ...verified.pin,
          release: {
            ...verified.pin.release,
            version: "v1.2." + "0".repeat(128 * 1024),
          },
        },
      },
    });
    const unbounded = Schema.fromJsonString(ProvisioningHistory);
    expect(
      yield* Schema.encodeEffect(unbounded)(
        yield* Schema.decodeEffect(unbounded)(excessive),
      ),
    ).toBe(excessive);
    yield* Effect.flip(Schema.decodeEffect(ProvisioningHistoryJson)(excessive));
    yield* refused(run(pinned(checkpoint, excessive)));
    const confirmedAt = checkpoint.confirmedAt + 1000;
    const future = encode({
      ...history,
      spans: [first, middle, { ...last, until: confirmedAt }],
      terminal: { ...history.terminal, at: confirmedAt },
    });
    yield* refused(run(pinned({ ...checkpoint, confirmedAt }, future)));
    const issuedAt = verified.owner.reservation.openedAt * 1000 + 1;
    const late = encode({
      ...history,
      spans: [{ ...first, from: issuedAt }, middle, last],
    });
    yield* refused(run(pinned({ ...checkpoint, issuedAt }, late)));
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
      { transition: "other-change" },
      { transition: undefined },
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

test("intervals ending just before issuer confirmation cannot establish custody at confirmation", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, checkpoint, history } = yield* rehearsal(db);
    const bytes = encode({ verified: history.verified, spans: history.spans });
    yield* refused(run(pinned(checkpoint, bytes)));
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([0, 3])(
  "only one verified retirement transition may separate matching pins (%i epoch changes)",
  (steps) =>
    Effect.gen(function* () {
      using db = fresh();
      const { run, calls } = yield* rehearsal(db, steps);
      yield* refused(run());
      expect(calls).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("an equally fresh but different durable claim cannot reuse earlier verification", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, calls } = yield* rehearsal(db);
    const snapshot = readReady(db);
    const invitation = snapshot.control.invitation;
    ok(invitation?.record.state === "claimed");
    const { record } = invitation;
    save(db, {
      ...snapshot,
      control: {
        ...snapshot.control,
        invitation: {
          ...invitation,
          record: { ...record, authenticatedAt: record.authenticatedAt - 1 },
        },
      },
    });
    yield* refused(run());
    expect(calls).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a later protected owner read advances time without invalidating the exact claim", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, readOwner, now } = yield* rehearsal(db);
    const before = yield* run();
    expect((yield* readOwner).healthy).toBe(true);
    expect(Number(readReady(db).control.invitation?.greatestSecond)).toBe(
      now + 1,
    );
    expect(yield* run()).toEqual(before);
  }).pipe(Effect.scoped, Effect.runPromise));
