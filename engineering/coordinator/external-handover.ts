import { Clock, Effect, Option, Schema } from "effect";

import {
  grantsFor,
  Policy,
  Principal,
  type verifier,
} from "../../src/hosts/access.ts";
import { changeStreamId } from "../../src/hosts/change-coordinator.ts";
import { Scope as Destination } from "../../src/hosts/diagnostic-contract.ts";
import {
  type ChangeStreamId,
  Comparison,
  selectedPin,
} from "../../src/hosts/hosted-change.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { verified } from "../../src/hosts/preview-receipt.ts";
import {
  Bundle,
  type Command,
  Report as PreviewReport,
  submissionDigest,
} from "../../src/hosts/release.ts";
import {
  CandidatePin,
  ChangeScope,
  InputRegistration,
  planInputs,
} from "../../src/preview-plan/index.ts";
import { Receipt } from "../../src/release/index.ts";
import { recoveryClock } from "./hold-clock.ts";
import type { Storage } from "./incident-journal.ts";

// The host binds a single producer and exact immutable run attempt to the
// current service. The uploader may neither register nor select a producer.
const positive = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const InputDigest = digest.pipe(Schema.brand("ExternalInputDigest"));
const Target = Schema.Struct({
  ...ChangeScope.fields,
  serviceId: Destination.fields.serviceId,
  environment: Schema.Literal("preview"),
});
const target = Schema.decodeUnknownOption(Target, {
  onExcessProperty: "error",
});
const Run = Schema.Struct({
  producer: Principal.check(Schema.isPattern(/^service:/)),
  workflow: digest.pipe(Schema.brand("ExternalWorkflowDigest")),
  run: positive.pipe(Schema.brand("ExternalRunId")),
  attempt: positive.pipe(Schema.brand("ExternalRunAttempt")),
  serviceId: Target.fields.serviceId,
  environment: Target.fields.environment,
});
const CheckId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/),
).pipe(Schema.brand("ExternalCheckId"));
export const ExternalBinding = Schema.Struct({
  ...Run.fields,
  policy: Policy,
  inputs: InputRegistration,
  requiredChecks: Schema.NonEmptyArray(CheckId).check(
    Schema.isMaxLength(64),
    Schema.makeFilter((ids) => new Set(ids).size === ids.length),
  ),
  mode: Schema.Literal("external"),
  previousTriggerDisabled: Schema.Literal(true),
});
type Binding = typeof ExternalBinding.Type;
const count = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
export const ExternalReport = Schema.Struct({
  ...Run.fields,
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
  pin: CandidatePin,
  testedInputs: InputDigest,
  artifactDigest: Receipt.fields.artifactDigest,
  checks: Schema.NonEmptyArray(
    Schema.Struct({
      id: CheckId,
      outcome: Schema.Literals(["passed", "failed", "skipped"]),
    }),
  ).check(Schema.isMaxLength(64)),
  result: Schema.Literals(["passed", "failed"]),
  passed: count,
  failed: count,
  skipped: count,
}).check(
  Schema.makeFilter(
    (r) =>
      r.result === "failed" ||
      (r.passed > 0 &&
        r.failed === 0 &&
        r.skipped === 0 &&
        r.checks.every((c) => c.outcome === "passed")),
  ),
);
type Report = typeof ExternalReport.Type;
const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownOption(ExternalBinding, strict);
const same = Schema.toEquivalence(ExternalBinding);
const sameReport = Schema.toEquivalence(ExternalReport);
const readReport = Schema.decodeUnknownOption(ExternalReport, strict);
const sameRun = Schema.toEquivalence(Run);
const sameScope = Schema.toEquivalence(ChangeScope);
const sameTarget = Schema.toEquivalence(Target);
const samePin = Schema.toEquivalence(CandidatePin);
const sameComparison = Schema.toEquivalence(Comparison);
export class IntakeError extends Schema.TaggedError<IntakeError>()(
  "IntakeError",
  {
    reason: Schema.Literals(["denied", "mismatch", "unavailable", "conflict"]),
  },
) {}
const denied = () => IntakeError.make({ reason: "denied" });
const unavailable = () => IntakeError.make({ reason: "unavailable" });
const hostFailure = (cause: unknown) =>
  Schema.is(IntakeError)(cause) ? cause : unavailable();
const mismatch = () => IntakeError.make({ reason: "mismatch" });
const conflict = () => IntakeError.make({ reason: "conflict" });

// planInputs sorts repositories, paths and entries. Hash positional tuples,
// independent of the order of properties in submitted JSON. The full pin
// and workflow digest are also compared separately.
export const testedInputs = Effect.fn("handover.testedInputs")(
  function* (registration: unknown, read: Parameters<typeof planInputs>[1]) {
    const { contributions } = yield* planInputs(registration, read);
    const tuples = contributions.map(
      ({ source, base, revision, paths, files }) => [
        source.scope.organizationId,
        source.scope.projectId,
        source.provider,
        source.connectionId,
        source.repositoryId,
        source.ref,
        base,
        revision,
        paths,
        files.map(({ path, before, after }) => [path, before, after]),
      ],
    );
    const bytes = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(tuples);
    return InputDigest.make(hash(bytes));
  },
  Effect.mapError((error) =>
    Schema.isSchemaError(error) ||
    error.phase === "arguments" ||
    error.phase === "mismatch"
      ? mismatch()
      : unavailable(),
  ),
);

interface Host {
  readonly destination: unknown;
  readonly current: () => unknown;
  readonly verify: ReturnType<typeof verifier>;
  readonly read: Parameters<typeof planInputs>[1];
  // Independent authenticated producer records. No URL or reference from
  // the upload is passed to the reader.
  readonly completed: (binding: Binding) => Effect.Effect<unknown, IntakeError>;
}
function eligible({ producer, policy, inputs }: Binding) {
  return (
    policy.changeScope &&
    sameScope(policy.changeScope, inputs.pin.scope) &&
    policy.members.some((m) => m.principal === producer) &&
    grantsFor(policy, producer).length === 0 &&
    policy.runner !== producer &&
    !policy.verifiers?.includes(producer)
  );
}

const validBundle = (bundle: typeof Bundle.Type, report: Report) =>
  bundle.html.length + (bundle.css?.length ?? 0) <= 2_796_208 &&
  verified(bundle, report.artifactDigest) !== undefined;

// One private SQLite value pairs the receipt with the exact canonical
// upload. A red attempt has no reusable bytes. Never repair a legacy
// summary or damaged entry from a fresh upload.
const Archived = Schema.Struct({
  version: Schema.Literal(1),
  report: ExternalReport,
  bundle: Schema.NullOr(Bundle),
}).check(
  Schema.makeFilter(({ report, bundle }) =>
    report.result === "passed"
      ? bundle !== null && validBundle(bundle, report)
      : bundle === null,
  ),
);
const archived = Schema.decodeUnknownOption(Archived, strict);
const sameBundle = Schema.toEquivalence(Schema.NullOr(Bundle));

const checkBundle = Effect.fnUntraced(function* (
  upload: unknown,
  report: Report,
) {
  const bundle = yield* Schema.decodeUnknownEffect(Bundle)(upload, strict).pipe(
    Effect.mapError(mismatch),
  );
  if (!validBundle(bundle, report)) return yield* mismatch();
  return bundle;
});

function key(report: Report) {
  const {
    run,
    attempt,
    serviceId,
    environment,
    pin: { scope },
  } = report;
  return (
    "external-run:" +
    hash(
      [
        scope.organizationId,
        scope.projectId,
        serviceId,
        environment,
        run,
        attempt,
      ].join("\0"),
    )
  );
}

const authorize = Effect.fnUntraced(function* (host: Host, request: Request) {
  if (request.method !== "POST") return yield* denied();
  const { destination, snapshot } = yield* Effect.try({
    try: () => ({
      destination: target(host.destination),
      snapshot: decode(host.current()),
    }),
    catch: unavailable,
  });
  if (
    Option.isNone(destination) ||
    Option.isNone(snapshot) ||
    !sameScope(destination.value, snapshot.value.inputs.pin.scope) ||
    destination.value.serviceId !== snapshot.value.serviceId ||
    !eligible(snapshot.value)
  )
    return yield* denied();
  const binding = snapshot.value;
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    binding.policy,
  ).pipe(Effect.mapError(unavailable));
  const verification = recoveryClock(yield* Clock.Clock, 0);
  // Include key retrieval even if a host supplies the system clock verifier.
  yield* verification.clock.currentTimeMillis;
  const actor = yield* host
    .verify(raw, request)
    .pipe(
      Effect.provideService(Clock.Clock, verification.clock),
      Effect.mapError(denied),
    );
  if (actor.principal !== binding.producer) return yield* denied();
  const current = () => {
    const latest = decode(host.current());
    const destinationNow = target(host.destination);
    const now = verification.clock.currentTimeMillisUnsafe();
    if (
      !Option.exists(latest, (value) => same(binding, value)) ||
      !Option.exists(destinationNow, (value) =>
        sameTarget(destination.value, value),
      ) ||
      !verification.validAt(actor.sessionActiveAt, now, now)
    )
      throw denied();
  };
  return { binding, actor, current };
});

type Session = Effect.Success<ReturnType<typeof authorize>>;
function matchesBinding(report: Report, { binding, actor }: Session) {
  return (
    report.checks.length === binding.requiredChecks.length &&
    binding.requiredChecks.every((id) =>
      report.checks.some((c) => c.id === id),
    ) &&
    sameRun(report, binding) &&
    samePin(report.pin, binding.inputs.pin) &&
    report.issuer === actor.issuer &&
    report.audience === actor.audience
  );
}

const completed = Effect.fnUntraced(function* (
  host: Host,
  session: Session,
  submitted?: Report,
) {
  const { binding } = session;
  const report = Option.getOrUndefined(
    readReport(yield* host.completed(structuredClone(binding))),
  );
  if (
    !report ||
    !matchesBinding(report, session) ||
    (submitted && !sameReport(report, submitted))
  )
    return yield* mismatch();
  if (report.testedInputs !== (yield* testedInputs(binding.inputs, host.read)))
    return yield* mismatch();
  return report;
});

type Reader = {
  readonly transactionSync: Storage["transactionSync"];
  readonly kv: Pick<Storage["kv"], "get">;
};

function archive(
  access:
    | { readonly action: "read"; readonly storage: Reader }
    | {
        readonly action: "submit";
        readonly storage: Storage;
        readonly bundle: typeof Bundle.Type | null;
      },
  current: () => void,
  report: Report,
) {
  const { storage } = access;
  const address = key(report);
  return Effect.try({
    try: () =>
      storage.transactionSync(() => {
        current();
        const saved = storage.kv.get(address);
        if (saved === undefined) {
          if (access.action === "read") throw unavailable();
          current();
          access.storage.kv.put(address, {
            version: 1,
            report,
            bundle: access.bundle,
          });
        }
        const entry = archived(
          saved === undefined ? storage.kv.get(address) : saved,
        );
        current();
        if (Option.isNone(entry)) throw unavailable();
        if (!sameReport(entry.value.report, report)) throw conflict();
        if (
          access.action === "submit" &&
          !sameBundle(entry.value.bundle, access.bundle)
        )
          throw unavailable();
        return entry.value;
      }),
    catch: hostFailure,
  });
}

// A retry must match the immutable receipt and still be authorised. Red
// reports are retained as red. No build, approval, selection or release.
export const acceptExternal = Effect.fn("handover.acceptExternal")(function* (
  storage: Storage,
  host: Host,
  request: Request,
  submitted: unknown,
  upload: unknown,
) {
  const session = yield* authorize(host, request);
  const report = yield* Schema.decodeUnknownEffect(ExternalReport)(
    submitted,
    strict,
  ).pipe(Effect.mapError(mismatch));
  if (!matchesBinding(report, session)) return yield* mismatch();
  const bundle = yield* checkBundle(upload, report);
  yield* completed(host, session, report);
  yield* archive(
    {
      action: "submit",
      storage,
      bundle: report.result === "passed" ? bundle : null,
    },
    session.current,
    report,
  );
  return { report, extraBuilds: 0 } as const;
});

// Host-only readback. The producer selects neither a destination nor a key.
// No upload, builder or fallback to an earlier attempt is available here.
export const loadExternal = Effect.fn("handover.loadExternal")(function* (
  storage: Reader,
  host: Host,
  request: Request,
) {
  return yield* readPassing(storage, host, yield* authorize(host, request));
});

const readPassing = Effect.fnUntraced(function* (
  storage: Reader,
  host: Host,
  session: Session,
) {
  const report = yield* completed(host, session);
  if (report.result !== "passed") return yield* mismatch();
  const { bundle } = yield* archive(
    { action: "read", storage },
    session.current,
    report,
  );
  if (!bundle) return yield* unavailable();
  return { report, bundle, extraBuilds: 0 } as const;
});

// An operator-controlled read pairs each signed comparison with the
// independent gateway policy that served it. Neither comes from CI.
const GatewayRead = Schema.Struct({ view: Comparison, policy: Policy });

// The host reads the current Change independently of both the producer
// and its attestation. This prepares a private command for a separate
// publisher. Never return the bytes or publisher authority to the producer.
export const prepareExternalPreview = Effect.fn(
  "handover.prepareExternalPreview",
)(function* (
  storage: Reader,
  host: Host & {
    readonly comparison: Effect.Effect<
      { readonly view: unknown; readonly policy: unknown },
      IntakeError
    >;
    readonly expected: Pick<typeof Comparison.Type, "sequence" | "review"> & {
      readonly streamId: typeof ChangeStreamId.Type;
    };
  },
  request: Request,
) {
  const session = yield* authorize(host, request);
  const { streamId, sequence, review } = host.expected;
  const { pin } = session.binding.inputs;
  if (streamId !== changeStreamId(session.actor, pin.scope, pin.changeId))
    return yield* conflict();
  const read = Effect.gen(function* () {
    const { view, policy } = yield* Schema.decodeUnknownEffect(GatewayRead)(
      yield* host.comparison,
      strict,
    ).pipe(Effect.mapError(unavailable));
    if (
      policy.issuer !== session.actor.issuer ||
      policy.audience !== session.actor.audience ||
      !eligible({ ...session.binding, policy })
    )
      return yield* denied();
    if (view.streamId !== streamId || !view.settings || !view.history?.length)
      return yield* conflict();
    return view;
  });
  const before = yield* read;
  const selected = selectedPin(before, pin.candidateId);
  if (
    before.sequence !== sequence ||
    before.review !== review ||
    !selected ||
    !samePin(selected, pin) ||
    before.selection?.by === session.actor.principal ||
    before.candidates.some(
      (row) =>
        row.pin.candidateId === pin.candidateId &&
        row.approval?.by === session.actor.principal,
    )
  )
    return yield* conflict();
  const { report, bundle, extraBuilds } = yield* readPassing(
    storage,
    host,
    session,
  );
  const current = yield* read;
  if (!sameComparison(before, current)) return yield* conflict();
  const preview = yield* Schema.decodeEffect(PreviewReport)({
    changeId: pin.changeId,
    version: pin.version,
    proposalDigest: pin.proposalDigest,
    root: pin.root,
    head: pin.revision,
  }).pipe(Effect.mapError(mismatch));
  yield* Effect.try({ try: session.current, catch: hostFailure });
  return {
    report,
    preview,
    extraBuilds,
    streamId,
    sequence: current.sequence,
    review: current.review,
    command: {
      action: "preview",
      artifactDigest: report.artifactDigest,
      submission: submissionDigest(preview),
      ...bundle,
    } satisfies typeof Command.Type,
  } as const;
});
