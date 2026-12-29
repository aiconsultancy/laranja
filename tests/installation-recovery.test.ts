import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

import { type Brand, Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import {
  InstallationRecovery,
  InstallationRecoveryReceipt,
  InstallationRecoveryReport,
  verifyInstallationRecovery,
} from "../src/hosts/installation-recovery.ts";
import { InstallationRoleVerifier } from "../src/hosts/installation-roles.ts";
import { SelfManifest } from "../src/hosts/platform-receipts.ts";
import {
  planRecovery,
  verifyRecovery,
  verifiedRecoveryFiles,
} from "../src/hosts/recovery-pair.ts";
import { InstallationVerifier } from "../src/hosts/verify-installation.ts";
import { roles, scope, setup } from "./installation-roles-fixture.ts";
import { fresh, readReady } from "./provision-installation-fixture.ts";
import { retireProvisioner } from "./provisioning-retirement-fixture.ts";
import { archive } from "./recovery-pair-fixture.ts";

type Has<K extends string, T extends Brand.Brand<K>> = T;
type Receipt = typeof InstallationRecoveryReceipt.Type;
export type Contract = [
  Has<"InstallationSchemaDigest", Receipt["schema"]>,
  Has<"InstallationCredentialId", Receipt["updater"]["credential"]>,
  Has<"RecoveryApproval", Receipt["approval"]>,
];
const codec = Schema.fromJsonString(InstallationRecoveryReceipt);
const fixture = Effect.fnUntraced(function* (db: ReturnType<typeof fresh>) {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() =>
      realpathSync(mkdtempSync(join(tmpdir(), "laranja-retained-"))),
    ),
    (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true })),
  );
  const pilot = archive(directory, "pilot");
  const coordinator = archive(directory, "coordinator");
  const { head, moduleDigest, cliDigest } = pilot.manifest;
  const { approval, plan } = yield* planRecovery(
    directory,
    head,
    pilot.manifest.fingerprint,
    coordinator.manifest.fingerprint,
  );
  const instance = yield* setup(db, false, {
    revision: head,
    moduleDigest,
    cliDigest,
    coordinatorDigest: coordinator.manifest.moduleDigest,
  });
  const { pin, inventory, visitor, prove, verifier, roleVerifier, at } =
    instance;
  const { principal, credential } = inventory.updater;
  const schema = sha("synthetic installation schema");
  const approved = yield* Schema.decodeEffect(InstallationRecoveryReceipt)({
    pin,
    updater: { principal, credential },
    schema,
    approval,
    plan,
  });
  const receipt = join(directory, "installation.json");
  const bytes = yield* Schema.encodeEffect(codec)(approved);
  writeFileSync(receipt, bytes, { mode: 0o600 });
  const review = {
    approved,
    compatible: true,
    installedSchema: schema,
    holders: ["updater"],
  };
  const run = (
    authority: () => unknown = () => review,
    challenge = prove,
    path = directory,
  ) =>
    verifyInstallationRecovery.pipe(
      Effect.provideService(InstallationRecovery, {
        directory: path,
        current: authority,
      }),
      Effect.provideService(InstallationRoleVerifier, {
        ...roleVerifier,
        challenge,
      }),
      Effect.provideService(InstallationVerifier, verifier),
      Effect.provideContext(visitor),
      at,
    );
  return {
    ...instance,
    instance,
    run,
    directory,
    pilot,
    coordinator,
    bytes,
    receipt,
    review,
    approved,
  };
});
const refuse = Effect.fnUntraced(function* (
  check: ReturnType<Effect.Success<ReturnType<typeof fixture>>["run"]>,
) {
  expect((yield* Effect.flip(check)).reason).toBe("evidence");
});

test("verify the approved first pair and receipt against a claimed installation and all four credentials", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, approved, bytes, receipt, calls, now } = yield* fixture(db);
    const before = readReady(db);
    expect(yield* Schema.decodeEffect(codec)(bytes)).toEqual(approved);
    const result = yield* run();
    expect(
      yield* Schema.encodeEffect(InstallationRecoveryReport)(result),
    ).toEqual({
      advisory: true,
      version: approved.pin.release.version,
      scope,
      roles,
      checkedAt: now * 1000,
      epoch: approved.pin.epoch,
      approval: approved.approval,
    });
    expect(calls.map(({ role }) => role).sort()).toEqual([...roles].sort());
    expect(readFileSync(receipt, "utf8")).toBe(bytes);
    expect(readReady(db)).toEqual(before);
  }).pipe(Effect.scoped, Effect.runPromise));

test("current approval, schema compatibility and updater custody are independent of stored bytes", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, review, approved, calls, inventory, receipt } =
      yield* fixture(db);
    const { updater, pin } = approved;
    for (const patch of [
      { compatible: false },
      { compatible: "unknown" },
      { installedSchema: sha("new schema") },
      { holders: ["updater", "workload"] },
      { holders: ["provisioner"] },
      { approved: null },
      { approved: { ...approved, schema: "invalid" } },
    ])
      yield* refuse(run(() => ({ ...review, ...patch })));
    for (const patch of [
      { approval: sha("stale") },
      { updater: { ...updater, credential: inventory.workload.credential } },
      { updater: { ...updater, principal: inventory.builder.principal } },
      { pin: { ...pin, epoch: pin.epoch + 1 } },
      {
        pin: {
          ...pin,
          platform: { ...pin.platform, scope: "other/laranja/production" },
        },
      },
      { pin: { ...pin, alternates: ["https://other.example.org"] } },
      ...[
        { plan: sha("other") },
        { host: "other.example.org" },
        { account: "b".repeat(32) },
        { revision: "b".repeat(40) },
        { version: "v2.0.0" },
        { moduleDigest: sha("new worker") },
        { coordinatorDigest: sha("new coordinator") },
        { cliDigest: sha("new CLI") },
        { gatewayVersion: "12345678-0000-4000-8000-0123456789ac" },
      ].map((field) => ({
        pin: { ...pin, release: { ...pin.release, ...field } },
      })),
    ]) {
      // A matching receipt isolates the independent approval and live checks.
      const mixed = yield* Schema.decodeUnknownEffect(
        InstallationRecoveryReceipt,
      )({
        ...approved,
        ...patch,
      });
      writeFileSync(receipt, yield* Schema.encodeEffect(codec)(mixed));
      yield* refuse(run(() => ({ ...review, approved: mixed })));
    }
    expect(calls).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test("refuse a noncanonical or nonprivate directory before opening the plan or issuing challenges", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, directory, calls, approved } = yield* fixture(db);
    const plan = join(directory, approved.approval + ".json");
    const parent = join(directory, "parent");
    symlinkSync(dirname(directory), parent, "dir");
    // Make a plan read visible on filesystems tracking access time.
    utimesSync(plan, 1, 2);
    const previous = statSync(plan).atimeMs;
    for (const path of [
      join(parent, basename(directory)),
      directory + "/.",
      relative(process.cwd(), directory),
      join(directory, "absent"),
      directory + "\0",
    ])
      yield* refuse(run(undefined, undefined, path));
    chmodSync(directory, 0o750);
    yield* refuse(run());
    chmodSync(directory, 0o700);
    expect(statSync(plan).atimeMs).toBe(previous);
    expect(calls).toHaveLength(0);
    yield* run();
  }).pipe(Effect.scoped, Effect.runPromise));

test("restoring exact bytes cannot revive a receipt after the custody epoch advances", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, review, approved, receipt, calls, coordinator, advanceEpoch } =
      yield* fixture(db);
    const { epoch } = yield* run();
    calls.length = 0;
    advanceEpoch();
    const bytes = readFileSync(coordinator.workerPath);
    rmSync(coordinator.workerPath);
    writeFileSync(coordinator.workerPath, bytes, { mode: 0o600 });
    yield* refuse(run());
    expect(calls).toHaveLength(0);
    const renewed = yield* Schema.decodeEffect(InstallationRecoveryReceipt)({
      ...approved,
      pin: { ...approved.pin, epoch: epoch + 1 },
    });
    writeFileSync(receipt, yield* Schema.encodeEffect(codec)(renewed));
    expect((yield* run(() => ({ ...review, approved: renewed }))).epoch).toBe(
      renewed.pin.epoch,
    );
    expect(calls).toHaveLength(4);
  }).pipe(Effect.scoped, Effect.runPromise));

test("changed or missing receipt, modules, CLIs, manifests or plan withhold the advisory", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, directory, receipt, pilot, coordinator, approved, calls } =
      yield* fixture(db);
    const { approval } = approved;
    const alias = join(directory, "workload-copy");
    for (const path of [
      receipt,
      pilot.workerPath,
      pilot.cliPath,
      pilot.manifestPath,
      coordinator.workerPath,
      coordinator.cliPath,
      coordinator.manifestPath,
      join(directory, approval + ".json"),
    ]) {
      const bytes = readFileSync(path);
      const mode = statSync(path).mode & 0o777;
      linkSync(path, alias);
      yield* refuse(run());
      rmSync(alias);
      chmodSync(path, mode | 0o040);
      yield* refuse(run());
      chmodSync(path, mode | 0o200);
      writeFileSync(path, Buffer.concat([bytes, Buffer.from(" ")]));
      yield* refuse(run());
      writeFileSync(path, bytes);
      chmodSync(path, mode);
    }
    rmSync(receipt);
    yield* refuse(run());
    writeFileSync(receipt, yield* Schema.encodeEffect(codec)(approved), {
      mode: 0o600,
    });
    expect(calls).toHaveLength(0);
    yield* run();
    calls.length = 0;
    rmSync(coordinator.workerPath);
    expect(
      yield* verifyRecovery(directory, approval, "pilot-only"),
    ).toMatchObject({ pilotOnly: true });
    yield* refuse(run());
    expect(calls).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test("withdrawal or archive damage during signed role checks invalidates the run", () =>
  Effect.gen(function* () {
    using db = fresh();
    const { run, prove, review, coordinator } = yield* fixture(db);
    let withdrawn = false;
    yield* refuse(
      run(
        () => (withdrawn ? undefined : review),
        (role, id) => {
          withdrawn = true;
          return prove(role, id);
        },
      ),
    );
    expect(withdrawn).toBe(true);
    let removed = false;
    yield* refuse(
      run(
        () => review,
        (role, id) => {
          if (role === "updater") {
            rmSync(coordinator.cliPath);
            removed = true;
          }
          return prove(role, id);
        },
      ),
    );
    expect(removed).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  "gateway",
  "gateway CLI",
  "coordinator",
  "coordinator CLI",
  "revision",
])(
  "a valid full archive for another %s cannot cover the installed release",
  (change) =>
    Effect.gen(function* () {
      using db = fresh();
      const { run, directory, receipt, pilot, approved, review, calls } =
        yield* fixture(db);
      const head =
        change === "revision"
          ? SelfManifest.fields.head.make("d".repeat(40))
          : pilot.manifest.head;
      const gateway = archive(directory, "pilot", {
        head,
        ...(change === "gateway"
          ? { worker: Buffer.from("other gateway") }
          : {}),
        ...(change === "gateway CLI" ? { cli: Buffer.alloc(64, 1) } : {}),
      });
      const coordinator = archive(directory, "coordinator", {
        head,
        ...(change === "coordinator"
          ? { worker: Buffer.from("other coordinator") }
          : {}),
        ...(change === "coordinator CLI" ? { cli: Buffer.alloc(64, 1) } : {}),
      });
      const other = yield* planRecovery(
        directory,
        head,
        gateway.manifest.fingerprint,
        coordinator.manifest.fingerprint,
      );
      expect(other.approval).not.toBe(approved.approval);
      yield* verifyRecovery(directory, other.approval);
      const mixed = { ...approved, ...other };
      writeFileSync(receipt, yield* Schema.encodeEffect(codec)(mixed));
      yield* refuse(run(() => ({ ...review, approved: mixed })));
      expect(calls).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("retiring the provisioner separates the first recovery receipt from a later independent operator approval", () =>
  Effect.gen(function* () {
    using db = fresh();
    const {
      instance,
      run,
      approved,
      receipt,
      bytes,
      review,
      directory,
      calls,
    } = yield* fixture(db);
    const original = yield* run();
    const installation = readReady(db);
    const retirement = yield* retireProvisioner(instance);
    const advisory = yield* retirement.run();
    expect(advisory.epoch - original.epoch).toBe(1);
    expect(advisory.provisioning).toBe("revoked");
    const previousIds = new Set(calls.map((c) => c.id));
    expect(previousIds.size).toBe(8);
    const prove = retirement.service.challenge;
    calls.length = 0;
    yield* refuse(run(() => review, prove));
    expect(calls).toHaveLength(0);

    // Independent operator decision. Keep the first archive intact and
    // use a separate updater-only directory for the replacement receipt.
    instance.advanceEpoch();
    const renewed = yield* Schema.decodeEffect(InstallationRecoveryReceipt)({
      ...approved,
      pin: { ...approved.pin, epoch: advisory.epoch + 1 },
    });
    const updated = { ...review, approved: renewed };
    const next = yield* Effect.acquireRelease(
      Effect.sync(() =>
        realpathSync(mkdtempSync(join(tmpdir(), "laranja-renewed-"))),
      ),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    for (const file of yield* verifiedRecoveryFiles(
      directory,
      approved.approval,
    )) {
      const copy = join(next, relative(directory, file));
      mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
      writeFileSync(copy, readFileSync(file), {
        mode: statSync(file).mode & 0o700,
        flag: "wx",
      });
    }
    yield* refuse(run(() => updated, prove, next));
    const replacement = join(next, "installation.json");
    writeFileSync(replacement, yield* Schema.encodeEffect(codec)(renewed), {
      mode: 0o600,
      flag: "wx",
    });
    yield* refuse(run(() => updated, prove, directory));
    yield* refuse(run(() => undefined, prove, next));
    expect(calls).toHaveLength(0);
    yield* verifyRecovery(next, approved.approval);
    expect(instance.verifier.current()).toEqual(renewed.pin);

    const report = yield* run(() => updated, prove, next);
    expect(yield* instance.clock.currentTimeMillis).toBe(report.checkedAt);
    expect(report.checkedAt).toBeGreaterThanOrEqual(advisory.checkedAt);
    expect(new Set(calls.map((c) => c.id)).size).toBe(4);
    expect(calls.every((c) => !previousIds.has(c.id))).toBe(true);
    yield* verifyRecovery(directory, approved.approval);
    expect(report.approval).toBe(original.approval);
    expect(report.epoch - advisory.epoch).toBe(1);
    expect(calls.map((c) => c.role).sort()).toEqual([...roles].sort());
    expect((yield* Effect.flip(retirement.run())).reason).toBe("evidence");
    expect(readFileSync(receipt, "utf8")).toBe(bytes);
    expect(readReady(db)).toEqual(installation);
  }).pipe(Effect.scoped, Effect.runPromise));
