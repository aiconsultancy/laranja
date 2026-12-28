import { Clock, Effect, Option, Schema } from "effect";

import {
  grantsFor,
  Policy,
  Principal,
  type verifier,
} from "../../src/hosts/access.ts";
import { Scope as Destination } from "../../src/hosts/diagnostic-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { verified } from "../../src/hosts/preview-receipt.ts";
import { Bundle } from "../../src/hosts/release.ts";
import {
  CandidatePin,
  ChangeScope,
  InputRegistration,
  planInputs,
} from "../../src/preview-plan/index.ts";
import { Receipt } from "../../src/release/index.ts";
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
const samePin = Schema.toEquivalence(CandidatePin);
export class IntakeError extends Schema.TaggedError<IntakeError>()(
  "IntakeError",
  {
    reason: Schema.Literals(["denied", "mismatch", "unavailable", "conflict"]),
  },
) {}
const denied = () => IntakeError.make({ reason: "denied" });
const unavailable = () => IntakeError.make({ reason: "unavailable" });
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

const checkBundle = Effect.fnUntraced(function* (
  upload: unknown,
  report: Report,
) {
  const bundle = yield* Schema.decodeUnknownEffect(Bundle)(upload, strict).pipe(
    Effect.mapError(mismatch),
  );
  if (
    bundle.html.length + (bundle.css?.length ?? 0) > 2_796_208 ||
    !verified(bundle, report.artifactDigest)
  )
    return yield* mismatch();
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

// A retry must match the immutable receipt and still be authorised. Red
// reports are retained as red. No build, approval, selection or release.
export const acceptExternal = Effect.fn("handover.acceptExternal")(function* (
  storage: Storage,
  host: Host,
  request: Request,
  submitted: unknown,
  upload: unknown,
) {
  if (request.method !== "POST") return yield* denied();
  const destination = target(host.destination);
  const snapshot = yield* Effect.try({
    try: () => decode(host.current()),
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
  const actor = yield* host.verify(raw, request).pipe(Effect.mapError(denied));
  if (actor.principal !== binding.producer) return yield* denied();
  const report = yield* Schema.decodeUnknownEffect(ExternalReport)(
    submitted,
    strict,
  ).pipe(Effect.mapError(mismatch));
  if (
    report.checks.length !== binding.requiredChecks.length ||
    !binding.requiredChecks.every((id) =>
      report.checks.some((c) => c.id === id),
    ) ||
    !sameRun(report, binding) ||
    !samePin(report.pin, binding.inputs.pin) ||
    report.issuer !== actor.issuer ||
    report.audience !== actor.audience
  )
    return yield* mismatch();
  yield* checkBundle(upload, report);
  const authoritative = readReport(yield* host.completed(binding));
  if (Option.isNone(authoritative) || !sameReport(report, authoritative.value))
    return yield* mismatch();
  if (report.testedInputs !== (yield* testedInputs(binding.inputs, host.read)))
    return yield* mismatch();
  const clock = yield* Clock.Clock;
  const address = key(report);
  const result = yield* Effect.try({
    try: () =>
      storage.transactionSync(() => {
        const saved = storage.kv.get(address);
        const previous = readReport(saved);
        const latest = decode(host.current());
        if (
          Option.isNone(latest) ||
          !same(binding, latest.value) ||
          !actor.sessionActiveAt(clock.currentTimeMillisUnsafe())
        )
          return denied();
        if (saved !== undefined) {
          if (Option.isNone(previous)) return unavailable();
          if (!sameReport(previous.value, report)) return conflict();
        } else {
          storage.kv.put(address, report);
          const stored = readReport(storage.kv.get(address));
          if (Option.isNone(stored) || !sameReport(stored.value, report))
            throw unavailable();
        }
        return { report, extraBuilds: 0 } as const;
      }),
    catch: unavailable,
  });
  if (Schema.is(IntakeError)(result)) return yield* result;
  return result;
});
