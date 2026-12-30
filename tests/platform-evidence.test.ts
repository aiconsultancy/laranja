import { expect, test } from "bun:test";
import { ok } from "node:assert";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type Brand,
  Clock,
  ConfigProvider,
  DateTime,
  Effect,
  Schema,
} from "effect";

import { Policy } from "../src/hosts/access.ts";
import { image, sha } from "../src/hosts/build.ts";
import {
  changeStreamId,
  selectedPinDigest,
} from "../src/hosts/change-coordinator.ts";
import {
  IntegratedMain,
  IntegratedInputs,
  integratedCheckDigest,
  integratedInputsDigest,
} from "../src/hosts/integrated-stamp.ts";
import { platformEvidenceCommand } from "../src/hosts/platform-cli.ts";
import {
  PlatformApproval,
  PlatformEvidence,
  PlatformInstallation,
  PlatformRelease,
  PlatformTarget,
  platformTarget,
  verifyPlatformActivation,
  verifyPlatformEvidence,
} from "../src/hosts/platform-evidence.ts";
import {
  Deployment,
  SelfManifest,
  Update,
} from "../src/hosts/platform-receipts.ts";
import {
  comparePlatformStamp,
  PlatformStampRecord,
} from "../src/hosts/platform-stamp.ts";
import { planRecovery, verifyRecovery } from "../src/hosts/recovery-pair.ts";
import { CandidatePin, type SourceAlias } from "../src/preview-plan/index.ts";
import { EvidenceId } from "../src/release/index.ts";
import {
  compareInstallationSuccessor,
  InstalledBaseline,
} from "../tools/compare-installation-successor.ts";
import {
  comparePlatformRecovery,
  PlatformRecoveryRecord,
} from "../tools/compare-platform-recovery.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { setup } from "./installation-roles-fixture.ts";
import {
  buildFor,
  main as registered,
  baseline,
  first,
  green,
  evidence as mainEvidence,
} from "./integrated-stamp-fixture.ts";
import { fresh, readReady } from "./provision-installation-fixture.ts";
import { retireProvisioner } from "./provisioning-retirement-fixture.ts";
import { archive, platformArchive } from "./recovery-pair-fixture.ts";
import { fixture, owner, policy, sign } from "./site-fixture.ts";

type Has<K extends string, T extends Brand.Brand<K>> = T;
export type Contract = [
  Has<"GatewayDeployment", typeof InstalledBaseline.Type.deployment.id>,
  Has<"InstallationPlan", typeof InstalledBaseline.Type.pin.release.plan>,
  Has<"SourceRepositoryId", typeof InstalledBaseline.Type.source.repositoryId>,
  Has<"PlatformReleaseId", typeof PlatformRelease.Type.releaseId>,
  Has<"PlatformObservedAt", typeof PlatformRelease.Type.observedAt>,
  Has<"ProductionEnvironment", typeof PlatformTarget.Type.scope>,
  Has<"Revision", typeof PlatformTarget.Type.candidateHead>,
  Has<"ModuleDigest", typeof PlatformRelease.Type.gateway.digest>,
  Has<"CliDigest", NonNullable<typeof PlatformRelease.Type.runner.digest>>,
];

const scope = "studio/welcome/production";
const installation = Schema.decodeSync(PlatformInstallation)({
  account: "a".repeat(32),
  worker: "2".repeat(32),
  origin: "https://deploy.example.org",
});
const head = sha("integrated guide");
const next = "12345678-9999-4444-8111-333333333333";
const before = "12345678-0000-4000-8000-0123456789ab";
const deployment = (id: string, version: string) =>
  Schema.decodeSync(Deployment)({
    id,
    versions: [{ version_id: version, percentage: 100 }],
  });
const active = deployment("12345678-9999-4444-8111-555555555555", next);
const parent = deployment("12345678-9999-4444-8111-666666666666", before);

const proof = {
  action: "register",
  generation: 3,
  candidateHead: head,
  verifier: "user:check",
  receipt: {
    changeId: comparison.proposal.changeId,
    version: comparison.proposal.version,
    proposalDigest: comparison.proposalDigest,
    head: candidate.revision,
    root: candidate.root,
    artifactDigest: sha("guide"),
    key: "1".repeat(32),
    expires: 1_900_000_000_000,
  },
  selection: {
    streamId: sha("stream"),
    candidateId: candidate.candidateId,
    generation: candidate.generation,
    pinDigest: sha("pin"),
    sequence: 12,
    selectedBy: "user:selector",
    approvedBy: "user:approver",
    verifiedBy: "user:reader",
  },
};

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const proofBytes = JSON.stringify(proof);
const capture = Effect.fnUntraced(function* (
  scope: string,
  proofBytes: string,
  built?: typeof SelfManifest.Type,
) {
  const now = yield* Clock.currentTimeMillis;
  const target = yield* platformTarget(scope, proofBytes);
  const manifest =
    built ??
    (yield* Schema.decodeEffect(SelfManifest)({
      head,
      fingerprint: sha("build inputs"),
      moduleDigest: sha("gateway"),
      cliDigest: sha("CLI"),
      arch: "arm64",
      os: "linux",
      image,
    }));
  const headOfPair = manifest.head;
  const update = yield* Schema.decodeEffect(Update)({
    worker: installation.worker,
    account: installation.account,
    name: "laranja-welcome",
    bucket: "welcome-store",
    previous: parent,
    recoveryDigest: sha("previous Worker"),
    next,
    manifest,
    lease: {
      nonce: "3".repeat(32),
      branch: "main",
      head: headOfPair,
      account: installation.account,
      zone: "example.com",
      fingerprint: manifest.fingerprint,
      digest: manifest.moduleDigest,
      expires: now + 1_800_000,
      phase: "ready",
      resources: {
        domain: "preview",
        application: "private",
        token: "probe-id",
      },
    },
  });
  const plan = yield* Schema.encodeEffect(Schema.fromJsonString(Update))(
    update,
  );
  const approval = sha(plan);
  const offer = {
    action: "stage",
    id: "4".repeat(32),
    current: sha("old CLI"),
    candidate: manifest.cliDigest,
    head: headOfPair,
    expires: now + 900_000,
  };
  const site = fixture(undefined, installation.origin);
  site.env.ACCESS_POLICY = yield* encode({
    ...policy,
    runner: "service:runner.access",
  });
  const host = yield* Effect.promise(() =>
    sign("", { common_name: "runner.access" }),
  );
  const control = Effect.fnUntraced(function* (
    command: unknown,
    token: string,
  ) {
    const reply = yield* Effect.promise(() =>
      site.call("/p/runner", command, token),
    );
    expect(reply.status).toBe(200);
    return yield* Effect.promise<unknown>(() => reply.json());
  });
  yield* control(offer, host);
  yield* control({ action: "request", id: offer.id }, owner);
  const report = yield* control({ action: "activated", id: offer.id }, host);
  const data = yield* Schema.decodeUnknownEffect(PlatformEvidence)({
    origin: installation.origin,
    target,
    plan,
    manifest: yield* Schema.encodeEffect(Schema.fromJsonString(SelfManifest))(
      manifest,
    ),
    promotion: {
      action: "promoted",
      approval,
      deployment: active.id,
      version: next,
    },
    status: {
      worker: installation.worker,
      name: update.name,
      active,
      parent,
      message: "Laranja promote " + approval,
    },
    observation: {
      origin: installation.origin,
      observation: "gateway-version",
      version: next,
      consecutiveMatches: 5,
      minimumObservationMillis: 5000,
    },
    offer,
    report,
    observedAt: now,
  });
  return { data, now, target, update, manifest };
});

const sample = capture(scope, proofBytes);

test("one scoped release links an approved integrated build to the observed gateway and signed runner path", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { data, target, now, manifest, update } = yield* sample;
      const verified = yield* verifyPlatformEvidence(
        data,
        target,
        installation,
        DateTime.makeUnsafe(now),
      );
      expect(verified.target.evidence).toBe(EvidenceId.make(sha(proofBytes)));
      expect(verified.gateway).toEqual({
        version: update.next,
        deployment: active.id,
        digest: manifest.moduleDigest,
        phase: "observed",
      });
      expect(verified.runner).toEqual({
        id: data.offer.id,
        digest: manifest.cliDigest,
        phase: "activated",
      });
      const line = yield* Schema.encodeEffect(
        Schema.fromJsonString(PlatformRelease),
      )(verified);
      expect(line).not.toContain("probe-id");
      expect(line).not.toContain("user:owner");
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(PlatformRelease))(
          line,
        ),
      ).toEqual(verified);
      expect(
        Schema.is(PlatformRelease)({ ...verified, releaseId: "bad" }),
      ).toBe(false);
      expect(Schema.is(PlatformRelease)({ ...verified, observedAt: -1 })).toBe(
        false,
      );

      for (const phase of ["restored", "failed", "requested", null] as const) {
        const report = phase ? { ...data.report, phase } : null;
        const reread = yield* verifyPlatformEvidence(
          { ...data, report, observation: null },
          target,
          installation,
          DateTime.makeUnsafe(now),
        );
        expect(reread.releaseId).toBe(verified.releaseId);
        expect(reread.gateway.phase).toBe("unknown");
        expect(reread.runner.phase).toBe(
          phase === "requested" || !phase ? "unknown" : phase,
        );
        expect(reread.runner.digest).toBe(
          phase === "restored" ? data.offer.current : null,
        );
      }
    }),
  ));

test("reject a different Change, environment, approval, integrated revision, deployment or supervisor offer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { data, now, target, update } = yield* sample;
      const { selection: _selection, ...unscoped } = proof;
      yield* Effect.flip(platformTarget(scope, yield* encode(unscoped)));
      const other = sha("not this build");
      const time = DateTime.makeUnsafe(now);
      for (const pin of [
        {
          ...installation,
          account: PlatformInstallation.fields.account.make("8".repeat(32)),
        },
        {
          ...installation,
          worker: PlatformInstallation.fields.worker.make("8".repeat(32)),
        },
        {
          ...installation,
          origin: PlatformInstallation.fields.origin.make(
            "https://elsewhere.example.com",
          ),
        },
      ]) {
        const denied = yield* Effect.flip(
          verifyPlatformEvidence(data, target, pin, time),
        );
        expect(denied.reason).toBe("mismatch");
      }
      const expired = yield* Effect.flip(
        verifyPlatformEvidence(
          {
            ...data,
            offer: { ...data.offer, expires: now },
            report: { ...data.report, expires: now },
          },
          target,
          installation,
          time,
        ),
      );
      expect(expired.reason).toBe("stale");
      const integration = yield* platformTarget(
        scope,
        yield* encode({ ...proof, candidateHead: candidate.revision }),
      );
      const wrongHead = yield* Effect.flip(
        verifyPlatformEvidence(
          { ...data, target: integration },
          integration,
          installation,
          time,
        ),
      );
      expect(wrongHead.reason).toBe("mismatch");
      const reject = (patch: object) =>
        Effect.flip(
          verifyPlatformEvidence(
            { ...data, ...patch },
            target,
            installation,
            time,
          ),
        );
      for (const changed of [
        { origin: "https://other.example.com", observation: null },
        { target: { ...target, changeId: "other" } },
        { target: { ...target, scope: "studio/other/production" } },
        { target: { ...target, evidence: other } },
        { target: { ...target, generation: 4 } },
        { target: { ...target, candidateHead: candidate.revision } },
        { manifest: data.manifest + " " },
        { plan: data.plan + " " },
        { promotion: { ...data.promotion, action: "rolled-back" } },
        { status: { ...data.status, parent: active } },
        { status: { ...data.status, message: "Laranja promote " + other } },
        { status: { ...data.status, active: deployment(active.id, before) } },
        {
          observation: {
            ...data.observation,
            origin: "https://other.example.com",
          },
        },
        { observation: { ...data.observation, version: before } },
        { observation: { ...data.observation, consecutiveMatches: 1 } },
        { offer: { ...data.offer, head: candidate.revision } },
        { offer: { ...data.offer, candidate: other } },
        { report: { ...data.report, current: other } },
        { report: { ...data.report, id: "9".repeat(32) } },
        { report: { ...data.report, expires: now + 1 } },
        { observedAt: now - 60000 },
        { observedAt: now + 1 },
        { unexpected: true },
      ]) {
        yield* reject(changed);
      }
      for (const lease of [
        { ...update.lease, branch: "feature" },
        { ...update.lease, head: candidate.revision },
        { ...update.lease, fingerprint: other },
        { ...update.lease, digest: other },
        { ...update.lease, account: "8".repeat(32) },
        { ...update.lease, expires: now },
        { ...update.lease, phase: "retired" },
      ]) {
        const plan = yield* encode({ ...update, lease });
        const approval = sha(plan);
        yield* reject({
          plan,
          promotion: { ...data.promotion, approval },
          status: { ...data.status, message: "Laranja promote " + approval },
        });
      }
    }),
  ));

test("operator assembly refuses tampered private plan or binary before any provider read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { data, manifest } = yield* sample;
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-platform-"))),
        (path) =>
          Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      );
      const plan = join(root, data.promotion.approval + ".json");
      const promoted = join(root, "promotion.json");
      const staged = join(root, "offer.json");
      const evidence = join(root, "verified.json");
      writeFileSync(plan, data.plan + " ");
      writeFileSync(promoted, yield* encode(data.promotion));
      writeFileSync(staged, yield* encode(data.offer));
      writeFileSync(evidence, proofBytes);
      writeFileSync(join(root, manifest.fingerprint + ".json"), data.manifest);
      writeFileSync(join(root, manifest.moduleDigest + ".mjs"), "gateway");
      writeFileSync(join(root, manifest.cliDigest + ".cli"), "different CLI", {
        mode: 0o500,
      });
      const command = platformEvidenceCommand([
        "platform-evidence",
        root,
        data.promotion.approval,
        scope,
        evidence,
        promoted,
        staged,
        join(root, "snapshot.json"),
      ]);
      expect((yield* Effect.flip(command)).phase).toBe("update");
      writeFileSync(plan, data.plan);
      expect((yield* Effect.flip(command)).phase).toBe("store");
      expect(
        readdirSync(root).some((name) => name.startsWith("platform-")),
      ).toBe(false);
    }).pipe(Effect.scoped),
  ));

test("gate an exact selected plan before switching the gateway or requesting its matching runner", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { data, now, target, update } = yield* sample;
      const time = DateTime.makeUnsafe(now);
      const approved = PlatformApproval.make({
        target,
        installation,
        approval: data.promotion.approval,
      });
      const gateway = {
        kind: "gateway",
        plan: data.plan,
        manifest: data.manifest,
        live: update.previous,
        observedAt: now,
      };
      const { report: _report, target: _target, ...observed } = data;
      const runner = { kind: "runner", ...observed };
      const { action: _action, ...fields } = data.offer;
      const staged = { ...fields, phase: "staged" } as const;
      expect(
        yield* verifyPlatformActivation(gateway, target, approved, time, null),
      ).toEqual(approved);
      expect(
        yield* verifyPlatformActivation(runner, target, approved, time, staged),
      ).toEqual(approved);
      for (const changed of [
        { ...gateway, plan: data.plan + " " },
        { ...gateway, manifest: data.manifest + " " },
        { ...gateway, live: active },
        { ...gateway, observedAt: now - 60000 },
        { ...runner, observation: null },
        { ...runner, report: staged },
        { ...runner, status: { ...data.status, active: parent } },
        { ...runner, observedAt: now - 60000 },
      ])
        yield* Effect.flip(
          verifyPlatformActivation(changed, target, approved, time, staged),
        );
      for (const status of [
        data.report,
        null,
        {
          ...staged,
          id: PlatformEvidence.fields.offer.fields.id.make("6".repeat(32)),
        },
      ]) {
        yield* Effect.flip(
          verifyPlatformActivation(runner, target, approved, time, status),
        );
      }
      const different = yield* platformTarget(
        scope,
        yield* encode({ ...proof, generation: 4 }),
      );
      expect(
        (yield* Effect.flip(
          verifyPlatformActivation(gateway, different, approved, time, null),
        )).reason,
      ).toBe("mismatch");
      const expired = DateTime.makeUnsafe(update.lease.expires);
      expect(
        (yield* Effect.flip(
          verifyPlatformActivation(gateway, target, approved, expired, null),
        )).reason,
      ).toBe("stale");
    }),
  ));

test("the Access observer refuses a session holding deployment credentials", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* Effect.flip(
        platformEvidenceCommand(["platform-evidence", "observe", next]),
      );
      expect(result.phase).toBe("update");
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ CLOUDFLARE_API_TOKEN: "fixture" }),
        ),
      ),
    ),
  ));

const captureFor = (source: typeof SourceAlias.Encoded) =>
  Effect.gen(function* () {
    const { merge, operator } = yield* buildFor(source);
    const built = yield* merge(baseline, first, green);
    const { subject, pair } = built.inputs;
    const integrated = subject.candidate;
    ok(integrated.source && pair);
    const preview = yield* Schema.decodeEffect(CandidatePin)({
      ...integrated,
      base: "3".repeat(40),
      source: { ...integrated.source, ref: "refs/heads/candidate" },
      revision: "d".repeat(40),
    });
    const { issuer, audience } = yield* Schema.decodeEffect(Policy)(policy);
    const selection = {
      ...proof.selection,
      candidateId: preview.candidateId,
      generation: preview.generation,
      streamId: changeStreamId(
        { issuer, audience },
        preview.scope,
        preview.changeId,
      ),
      pinDigest: yield* selectedPinDigest(preview),
    };
    const evidence = yield* encode({
      ...proof,
      candidateHead: first,
      selection,
      receipt: {
        ...proof.receipt,
        changeId: preview.changeId,
        version: preview.version,
        proposalDigest: preview.proposalDigest,
        root: preview.root,
        head: preview.revision,
      },
    });
    const { data, now, target, update } = yield* capture(
      [source.scope.organizationId, source.scope.projectId, "production"].join(
        "/",
      ),
      evidence,
      pair,
    );
    const approval = data.promotion.approval;
    const inputs = yield* Schema.decodeEffect(IntegratedInputs)({
      ...built.inputs,
      plan: approval,
    });
    const digest = yield* integratedInputsDigest(inputs);
    const checks = built.checks.map(({ job, result }) => {
      const check = { job, result, inputs: digest };
      return { ...check, receipt: integratedCheckDigest(check) };
    });
    const entry = { inputs, checks };
    const { snapshot: main } = yield* mainEvidence([entry]);
    const record = yield* Schema.decodeEffect(PlatformStampRecord)({
      main,
      approved: { target, installation, approval },
      issuer,
      audience,
      preview,
      evidence,
    });
    expect(yield* Schema.encodeEffect(PlatformStampRecord)(record)).toEqual(
      record,
    );
    const host = yield* operator([entry]);
    return { operator, host, record, data, now, update, built, checks };
  });

test("match the independently verified stamp to the selected site and both platform receipts", () =>
  Effect.gen(function* () {
    const { operator, host, record, data, now, update, built, checks } =
      yield* captureFor(registered);
    const {
      main,
      preview,
      evidence,
      issuer,
      approved: { approval, target },
    } = record;
    const { inputs } = main;
    const {
      pair,
      subject: { candidate: integrated },
    } = inputs;
    ok(pair && integrated.source);
    const compare = (
      saved: unknown = record,
      reports: unknown = data,
      time = now,
      source = host,
    ) =>
      comparePlatformStamp(saved, reports, DateTime.makeUnsafe(time)).pipe(
        Effect.provideService(IntegratedMain, source),
      );
    const matched = yield* compare();
    expect(matched).toMatchObject({
      advisory: true,
      history: main.history,
      reviews: main.reviews,
      release: {
        target,
        approval,
        fingerprint: pair.fingerprint,
        gateway: { phase: "observed", digest: pair.moduleDigest },
        runner: { phase: "activated", digest: pair.cliDigest },
      },
    });
    for (const value of [
      "probe-id",
      preview.specification,
      "user:owner",
      issuer,
    ])
      expect(yield* encode(matched)).not.toContain(value);
    const denied = Effect.fnUntraced(function* (
      read: ReturnType<typeof compare>,
    ) {
      expect((yield* Effect.flip(read)).phase).toBe("evidence");
    });
    for (const patch of [
      { evidence: evidence + " " },
      { audience: "7".repeat(64) },
      { unexpected: true },
      { preview: { ...preview, revision: first } },
      { preview: { ...preview, base: baseline } },
      { preview: { ...preview, source: integrated.source } },
      { preview: { ...preview, contributor: "other" } },
      { main: { ...main, epoch: main.epoch + 1 } },
      { main: { ...main, inputs: { ...inputs, plan: sha("other") } } },
      {
        main: {
          ...main,
          inputs: { ...inputs, pair: { ...pair, cliDigest: sha("other") } },
        },
      },
      { approved: { ...record.approved, approval: sha("other") } },
      {
        approved: {
          ...record.approved,
          target: { ...target, scope: "studio/other/production" },
        },
      },
    ])
      yield* denied(compare({ ...record, ...patch }));
    for (const patch of [
      { observation: null },
      { report: null },
      { report: { ...data.report, phase: "restored" } },
      { target: { ...target, generation: target.generation + 1 } },
      { offer: { ...data.offer, candidate: sha("other") } },
    ])
      yield* denied(compare(record, { ...data, ...patch }));
    const plan = yield* Schema.encodeEffect(Schema.fromJsonString(Update))({
      ...update,
      recoveryDigest: SelfManifest.fields.moduleDigest.make(
        sha("different recovery"),
      ),
    });
    const alternate = sha(plan);
    const reports = {
      ...data,
      plan,
      promotion: { ...data.promotion, approval: alternate },
      status: { ...data.status, message: "Laranja promote " + alternate },
    };
    const consistent = yield* verifyPlatformEvidence(
      reports,
      target,
      installation,
      DateTime.makeUnsafe(now),
    );
    expect(String(consistent.approval)).toEqual(alternate);
    yield* denied(compare(record, reports));
    yield* denied(compare(record, data, now + 60000));
    yield* denied(compare(record, data, now - 1));
    yield* denied(compare(record, data, now, yield* operator([built])));
    yield* denied(
      compare(record, data, now, {
        ...host,
        verifiedReviews: () => Effect.succeed(null),
      }),
    );
    const pending = { inputs, checks: checks.slice(0, 1) };
    yield* denied(
      compare(
        { ...record, main: (yield* mainEvidence([pending])).snapshot },
        data,
        now,
        yield* operator([pending]),
      ),
    );
  }).pipe(Effect.scoped, Effect.runPromise));

test("bind a completed platform stamp to the claimed installation and the predecessor of both updates", () =>
  Effect.gen(function* () {
    using db = fresh();
    const instance = yield* setup(db, false, {
      revision: baseline,
      moduleDigest: sha("previous Worker"),
      cliDigest: sha("old CLI"),
      coordinatorDigest: sha("coordinator"),
    });
    const retired = yield* retireProvisioner(instance);
    const retirement = yield* retired.run();
    const prior = readReady(db);
    const source = {
      ...registered,
      scope: { organizationId: "studio", projectId: "laranja" },
    };
    const original = yield* Schema.decodeUnknownEffect(InstalledBaseline)({
      pin: retired.checkpoint.pin,
      owner: retired.history.verified.owner,
      retirement,
      worker: "2".repeat(32),
      name: "laranja-welcome",
      bucket: "welcome-store",
      deployment: parent,
      arch: "arm64",
      source,
    });
    expect(yield* Schema.encodeEffect(InstalledBaseline)(original)).toEqual(
      original,
    );
    yield* instance.clock.setTime(retirement.checkedAt + 10_000);
    const { host, record, data, now } = yield* captureFor(source).pipe(
      instance.at,
    );
    const compare = (
      base: unknown = original,
      reports: unknown = data,
      time = now,
      operator = host,
    ) =>
      compareInstallationSuccessor(
        base,
        record,
        reports,
        DateTime.makeUnsafe(time),
      ).pipe(Effect.provideService(IntegratedMain, operator));
    const matched = yield* compare();
    expect(matched).toMatchObject({
      advisory: true,
      history: record.main.history,
      reviews: record.main.reviews,
      release: {
        target: record.approved.target,
        approval: record.approved.approval,
        gateway: { phase: "observed", version: next },
        runner: { phase: "activated", digest: data.offer.candidate },
      },
    });
    const { pin, owner, source: main } = original;
    const line = yield* encode(matched);
    for (const value of [
      pin.release.plan,
      pin.release.cliDigest,
      owner.reservation.ownerPrincipal,
      owner.reservation.target.owner,
      original.worker,
      original.bucket,
      owner.reservation.audience,
    ])
      expect(line).not.toContain(value);

    const denied = Effect.fnUntraced(function* (
      read: ReturnType<typeof compare>,
    ) {
      expect((yield* Effect.flip(read)).phase).toBe("evidence");
    });
    // Both installation records agree. Only the platform record differs.
    for (const fields of [
      { account: "8".repeat(32) },
      { host: "another.example.org" },
    ]) {
      const other = yield* Schema.decodeEffect(InstalledBaseline)({
        ...original,
        pin: { ...pin, release: { ...pin.release, ...fields } },
        owner: {
          ...owner,
          reservation: {
            ...owner.reservation,
            target: { ...owner.reservation.target, ...fields },
          },
        },
      });
      yield* denied(compare(other));
    }
    for (const patch of [
      { retirement: { ...retirement, version: "v2.0.0" } },
      { worker: "7".repeat(32) },
      { name: "laranja-other" },
      { bucket: "other-store" },
      { deployment: deployment(active.id, before) },
      { arch: "x64" },
      { owner: { ...owner, state: "pending" } },
      { retirement: { ...retirement, checkedAt: owner.boundAt * 1000 } },
      { retirement: { ...retirement, checkedAt: now } },
      { retirement: { ...retirement, epoch: retirement.epoch + 1 } },
      {
        pin: {
          ...pin,
          platform: { ...pin.platform, scope: "other/laranja/production" },
        },
      },
      { source: { ...main, repositoryId: "foreign" } },
      { source: { ...main, connectionId: "other" } },
      { source: { ...main, ref: "refs/heads/another" } },
      { unexpected: true },
      ...[
        { issuer: "https://other.cloudflareaccess.com" },
        { audience: "7".repeat(64) },
        { plan: sha("other") },
      ].map((fields) => ({
        owner: { ...owner, reservation: { ...owner.reservation, ...fields } },
      })),
      ...[
        { revision: "c".repeat(40) },
        { moduleDigest: sha("foreign") },
        { cliDigest: sha("foreign") },
        { gatewayVersion: next },
      ].map((fields) => ({
        pin: { ...pin, release: { ...pin.release, ...fields } },
      })),
    ])
      yield* denied(compare({ ...original, ...patch }));
    // The independently approved stamp alone cannot identify the original executable.
    const current = sha("another installation's CLI");
    const foreign = {
      ...data,
      offer: { ...data.offer, current },
      report: { ...data.report, current },
    };
    expect(
      (yield* comparePlatformStamp(
        record,
        foreign,
        DateTime.makeUnsafe(now),
      ).pipe(Effect.provideService(IntegratedMain, host))).advisory,
    ).toBe(true);
    yield* denied(compare(original, foreign));
    const other = yield* captureFor(registered).pipe(instance.at);
    yield* denied(
      compareInstallationSuccessor(
        original,
        other.record,
        other.data,
        DateTime.makeUnsafe(other.now),
      ).pipe(Effect.provideService(IntegratedMain, other.host)),
    );
    yield* denied(compare(original, data, now + 60000));
    yield* denied(
      compare(original, data, now, {
        ...host,
        verifiedReviews: () => Effect.succeed(null),
      }),
    );
    const cli = join(host.directory, data.offer.candidate + ".cli");
    rmSync(cli);
    writeFileSync(cli, "damaged", { flag: "wx", mode: 0o500 });
    yield* denied(compare());
    expect(readReady(db)).toEqual(prior);
  }).pipe(Effect.scoped, Effect.runPromise));

test("the recovery archive needs both exact profiles for the stamped platform pair", () =>
  Effect.gen(function* () {
    const { host, record, data, now } = yield* captureFor(registered);
    const { pair } = record.main.inputs;
    ok(pair);
    const { directory, coordinator, recovery } = yield* platformArchive(
      host.directory,
      pair,
    );
    const platform = record.approved;
    const retained = PlatformRecoveryRecord.make({ platform, ...recovery });
    const roundtrip = yield* Schema.encodeEffect(PlatformRecoveryRecord)(
      retained,
    );
    expect(roundtrip).toEqual(retained);
    const compare = (
      pin: unknown = retained,
      reports: unknown = data,
      index = host.directory,
      root = directory,
    ) =>
      comparePlatformRecovery(
        root,
        pin,
        record,
        reports,
        DateTime.makeUnsafe(now),
      ).pipe(
        Effect.provideService(IntegratedMain, { ...host, directory: index }),
      );
    const refused = Effect.fnUntraced(function* (
      probe: ReturnType<typeof compare>,
    ) {
      expect((yield* Effect.flip(probe)).phase).toBe("evidence");
    });
    const result = yield* compare();
    expect(result.recovery).toEqual({
      approval: recovery.approval,
      coordinatorDigest: coordinator.manifest.moduleDigest,
    });
    expect(yield* encode(result)).not.toContain(directory);
    expect(yield* encode(result)).not.toContain(platform.installation.account);
    const { plan } = recovery;
    const manifest = {
      ...plan.coordinator.manifest,
      moduleDigest: sha("different"),
    };
    const target = { ...platform.target, scope: "studio/other/production" };
    for (const kind of ["alternate", "reformatted"] as const) {
      const other = yield* platformArchive(host.directory, pair, kind);
      const pin = { platform, ...other.recovery };
      yield* refused(compare(pin, data, host.directory, other.directory));
    }
    for (const patch of [
      { plan: { ...plan, coordinator: { ...plan.coordinator, manifest } } },
      { platform: { ...platform, target } },
      { platform: { ...platform, approval: sha("other") } },
      { approval: sha("other") },
      { plan: { ...retained.plan, version: 2 } },
      { unexpected: true },
    ])
      yield* refused(compare({ ...retained, ...patch }));
    yield* refused(compare(retained, { ...data, report: null }));
    // A complete, independently readable archive still cannot live under
    // the mutable build index. The reverse layout uses the pilot below.
    const nested = join(host.directory, "recovery");
    cpSync(directory, nested, { recursive: true });
    yield* verifyRecovery(nested, recovery.approval);
    yield* refused(compare(retained, data, host.directory, nested));
    const missing = join(host.directory, "missing");
    const locked = join(host.directory, pair.fingerprint + ".json.lock");
    for (const index of [missing, join(directory, "pilot")])
      yield* refused(compare(retained, data, index));
    expect(readdirSync(host.directory)).not.toContain("missing");
    mkdirSync(missing, { mode: 0o700 });
    yield* refused(compare(retained, data, missing));
    mkdirSync(locked);
    yield* refused(compare());
    rmSync(locked, { recursive: true });
    expect(yield* compare()).toEqual(result);
    // A valid but different CLI can pass the generic recovery verifier.
    const other = archive(directory, "coordinator", {
      head: pair.head,
      cli: Buffer.alloc(64, 1),
    });
    const changed = yield* planRecovery(
      directory,
      pair.head,
      pair.fingerprint,
      other.manifest.fingerprint,
    );
    yield* verifyRecovery(directory, changed.approval);
    yield* refused(compare({ platform, ...changed }));
    archive(directory, "coordinator", { head: pair.head });
    expect(yield* compare()).toEqual(result);
    rmSync(coordinator.workerPath);
    yield* verifyRecovery(directory, recovery.approval, "pilot-only");
    yield* refused(compare());
  }).pipe(Effect.scoped, Effect.runPromise));
