import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema, type SchemaAST } from "effect";

import { Policy, Principal, type verifier } from "../../src/hosts/access.ts";
import {
  abnormalTermination,
  Release,
  Role,
  Scope,
  Termination,
  Timestamp,
} from "../../src/hosts/diagnostic-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { Target } from "./delivery.ts";
import type { Scope as Environment } from "./environment.ts";
import { authenticatedActor } from "./identity.ts";
import { grant, Rules } from "./permissions.ts";

// Offline only. A report never supplies its own registration or identity.
export const Subject = Schema.Struct({ scope: Scope, release: Release });
type Subject = typeof Subject.Type;
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const IncidentId = digest.pipe(Schema.brand("CoordinatorIncidentId"));
export const maxSamples = 64;

// The redacted subset of diagnostic signals that proves a failure.
// An unreachable observer alone cannot establish a workload incident.
const RawSample = Schema.Struct({
  id: digest.pipe(Schema.brand("IncidentSampleId")),
  at: Timestamp,
  role: Role,
  signal: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("route"),
      route: Role,
      status: Schema.Int.check(
        Schema.isBetween({ minimum: 200, maximum: 599 }),
      ),
      outcome: Schema.Literals(["success", "failure", "unknown"]),
    }).check(
      Schema.makeFilter(
        ({ status, outcome }) =>
          status >= 400 || (status < 300 && outcome === "failure"),
      ),
    ),
    Schema.Struct({
      kind: Schema.Literal("termination"),
      ...Termination.fields,
    }).check(Schema.makeFilter(abnormalTermination)),
  ]),
});
const matchesRole = Schema.makeFilter(
  ({ signal, role }: typeof RawSample.Type) =>
    signal.kind !== "route" || signal.route === role,
);
export const Sample = RawSample.check(matchesRole);
const Reporter = Schema.Struct({
  principal: Principal.check(Schema.isPattern(/^service:/)),
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
});
const SignedSample = Schema.Struct({
  ...RawSample.fields,
  reporter: Reporter,
}).check(
  matchesRole,
  Schema.makeFilter(({ role }) => role === "serving"),
);
const SavedSample = Schema.Union([SignedSample, Sample]);
const Receipt = Schema.Struct({ target: Target, appliedAt: Timestamp });
const sameReceipt = Schema.toEquivalence(Receipt);
const Journal = Schema.Struct({
  receipt: Schema.optionalKey(Receipt),
  subject: Subject,
  samples: Schema.NonEmptyArray(SavedSample).check(
    Schema.isMaxLength(maxSamples),
    Schema.makeFilter(
      (samples) =>
        new Set(samples.map((sample) => sample.id)).size === samples.length,
    ),
  ),
});
type Journal = typeof Journal.Type;
const strict = { onExcessProperty: "error" } satisfies SchemaAST.ParseOptions;
const decodeReport = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Subject.fields,
    sample: Sample,
  }),
  strict,
);
const decodeJournal = Schema.decodeUnknownOption(Journal, strict);
const sameSubject = Schema.toEquivalence(Subject);
const sameSample = Schema.toEquivalence(Sample);
const sameSignedSample = Schema.toEquivalence(SignedSample);

export interface Storage {
  readonly transactionSync: DurableObjectStorage["transactionSync"];
  readonly kv: {
    readonly get: (key: string) => unknown;
    readonly put: (key: string, value: unknown) => void;
  };
}

type Source = "unsigned" | "signed";
const sourceOf = (sample: typeof SavedSample.Type): Source =>
  "reporter" in sample ? "signed" : "unsigned";
function boundToReceipt(owner: typeof Environment.Type, journal: Journal) {
  const { receipt, subject, samples } = journal;
  if (!receipt) return false;
  const { target, appliedAt } = receipt;
  const expected = targetSubject(owner, target, subject.scope);
  return (
    expected !== undefined &&
    sameSubject(expected, subject) &&
    samples.every((sample) => sample.at >= appliedAt)
  );
}

function load(
  receipt: typeof Receipt.Type | undefined,
  storage: Storage,
  owner: typeof Environment.Type,
  subject: Subject,
) {
  const { scope, release } = subject;
  const environment = [
    scope.organizationId,
    scope.projectId,
    scope.environment,
  ].join("/");
  if (owner !== environment) return "wrong-environment";
  // A role can change after cutover. It belongs on the sample, not the key.
  const target = [
    owner,
    scope.serviceId,
    scope.operation,
    release.generation,
    release.artifactDigest,
  ].join("/");
  // Keep unsigned rehearsal keys stable. Different applications must never
  // consume each other's incident, deduplication or acknowledgement slots.
  const signed = receipt !== undefined;
  const source = signed ? "signed" : "unsigned";
  if (
    signed &&
    storage.kv.get("signed-incident:" + hash("signed/" + target)) !== undefined
  )
    return "corrupt";
  const id = IncidentId.make(
    hash(
      receipt
        ? [
            "applied-v1",
            target,
            receipt.target.plan.id,
            receipt.target.plan.evidence,
            receipt.appliedAt,
          ].join("/")
        : target,
    ),
  );
  const key = (signed ? "signed-incident:" : "incident:") + id;
  const value = storage.kv.get(key);
  if (value === undefined) return { id, key, saved: undefined };
  const saved = decodeJournal(value);
  if (
    Option.isNone(saved) ||
    !sameSubject(subject, saved.value.subject) ||
    (signed
      ? !saved.value.receipt ||
        !sameReceipt(saved.value.receipt, receipt) ||
        !boundToReceipt(owner, saved.value)
      : saved.value.receipt !== undefined) ||
    saved.value.samples.some((sample) => sourceOf(sample) !== source)
  )
    return "corrupt";
  return { id, key, saved: saved.value };
}

function project(id: typeof IncidentId.Type, { subject, samples }: Journal) {
  // Preserve first arrival even when an older measurement arrives later.
  const first = samples[0];
  const latest = samples.reduce((last, sample) =>
    sample.at >= last.at ? sample : last,
  );
  const peakRestarts = samples.reduce<number | null>(
    (peak, { signal }) =>
      signal.kind === "termination"
        ? Math.max(peak ?? 0, signal.restarts)
        : peak,
    null,
  );
  return { id, ...subject, first, latest, count: samples.length, peakRestarts };
}

export function rebuildIncident(
  storage: Storage,
  owner: typeof Environment.Type,
  subject: Subject,
) {
  const loaded = load(undefined, storage, owner, subject);
  if (typeof loaded === "string") return loaded;
  return loaded.saved ? project(loaded.id, loaded.saved) : "missing";
}

// An internal projection still needs the operator's historical receipt.
// The incident key alone cannot distinguish restored deployment histories.
export function rebuildSignedIncident(
  storage: Storage,
  owner: typeof Environment.Type,
  expected: unknown,
) {
  const resolved = decodeRegistration(expected);
  if (Option.isNone(resolved)) return "corrupt";
  const registration = resolved.value;
  const subject = servingSubject(owner, registration);
  if (!subject) return "wrong-environment";
  const loaded = load(registration, storage, owner, subject);
  if (typeof loaded === "string") return loaded;
  if (!loaded.saved) return "missing";
  return project(loaded.id, loaded.saved);
}

// Unsigned rehearsal only. Sample IDs must be stable across retries.
// Never evict an accepted ID or replace evidence on conflict or overflow.
export function recordFailure(
  storage: Storage,
  owner: typeof Environment.Type,
  expected: Subject,
  role: typeof Role.Type,
  input: unknown,
) {
  const decoded = decodeReport(input);
  if (Option.isNone(decoded)) return "invalid";
  const { sample, scope, release } = decoded.value;
  const subject = { scope, release };
  if (!sameSubject(expected, subject) || role !== sample.role)
    return "mismatch";
  return storage.transactionSync(() =>
    append(undefined, storage, owner, subject, sample),
  );
}

function append(
  receipt: typeof Receipt.Type | undefined,
  storage: Storage,
  owner: typeof Environment.Type,
  subject: Subject,
  sample: typeof SavedSample.Type,
) {
  const source = receipt ? "signed" : "unsigned";
  if (sourceOf(sample) !== source) return "invalid";
  const loaded = load(receipt, storage, owner, subject);
  if (typeof loaded === "string") return loaded;
  const { saved, key, id } = loaded;
  const previous = saved?.samples.find((entry) => entry.id === sample.id);
  if (previous) {
    const identical =
      "reporter" in previous && "reporter" in sample
        ? sameSignedSample(previous, sample)
        : sameSample(previous, sample);
    return identical ? "replay" : "conflict";
  }
  if (saved && saved.samples.length >= maxSamples) return "full";
  const next: Journal = {
    ...(receipt && { receipt }),
    subject,
    samples: saved ? [...saved.samples, sample] : [sample],
  };
  storage.kv.put(key, next);
  if (receipt) confirmWrite(storage, owner, subject, next);
  return project(id, next);
}

// An offline installation supplies one current registration independently
// of the request. Its target is the applied generation, not a reservation.
export const Registration = Schema.Struct({
  rules: Rules,
  ...Receipt.fields,
  serviceId: Scope.fields.serviceId,
});
const decodeRegistration = Schema.decodeUnknownOption(Registration, strict);
const sameRegistration = Schema.toEquivalence(Registration);
const decodeTarget = Schema.decodeUnknownOption(Target, strict);
const sameTarget = Schema.toEquivalence(Target);

export function servingSubject(
  owner: typeof Environment.Type,
  { rules, target, serviceId }: typeof Registration.Type,
) {
  const project = rules.policy.changeScope;
  if (!project || rules.scope !== owner) return;
  return targetSubject(owner, target, { ...project, serviceId });
}

function targetSubject(
  owner: typeof Environment.Type,
  target: typeof Target.Type,
  {
    organizationId,
    projectId,
    serviceId,
  }: Pick<Subject["scope"], "organizationId" | "projectId" | "serviceId">,
) {
  if (
    [organizationId, projectId, "production"].join("/") !== owner ||
    target.scope !== owner ||
    target.plan.kind !== "static" ||
    !target.plan.evidence
  )
    return;
  return Option.getOrUndefined(
    Schema.decodeOption(Subject)({
      scope: {
        organizationId,
        projectId,
        environment: "production",
        serviceId,
        operation: target.operation,
      },
      release: {
        artifactDigest: target.plan.release,
        generation: target.generation,
      },
    }),
  );
}

// Match the signed production observer's 30-second freshness window.
function freshApplication(
  kv: Storage["kv"],
  target: typeof Target.Type,
  at: typeof Timestamp.Type,
  now: number,
) {
  const applied = decodeTarget(kv.get("applied"));
  const since = kv.get("appliedAt");
  if (
    Option.isSome(applied) &&
    sameTarget(target, applied.value) &&
    kv.get("pending") === undefined &&
    Schema.is(Timestamp)(since) &&
    since <= at &&
    at <= now &&
    now - at <= 30_000
  )
    return { target, appliedAt: since };
  return undefined;
}

// Only the registered observer can submit evidence for an acknowledged
// serving release. Never return incident history or make an Observe decision.
export const ingestFailure = Effect.fn("incident.ingestFailure")(function* (
  storage: Storage,
  owner: typeof Environment.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Request,
  input: unknown,
) {
  const initial = decodeRegistration(current());
  if (Option.isNone(initial)) return "denied";
  const expected = servingSubject(owner, initial.value);
  if (!expected) return "denied";
  const { rules, target } = initial.value;
  const actor = yield* authenticatedActor(rules.policy, request, verify).pipe(
    Effect.option,
  );
  if (Option.isNone(actor)) return "denied";
  const { principal, expires } = actor.value;
  const decoded = decodeReport(input);
  if (
    Option.isNone(decoded) ||
    !sameSubject(expected, decoded.value) ||
    decoded.value.sample.role !== "serving"
  )
    return "denied";
  const { sample } = decoded.value;
  const clock = yield* Clock.Clock;
  // An operation nomination refers to its base generation. Exclude its
  // participants even though the observer reports the applied generation.
  if (
    rules.delegations.some(
      ({ operation, agent, delegator }) =>
        operation === target.operation &&
        (agent === principal || delegator === principal),
    )
  )
    return "denied";
  return yield* Effect.try({
    try: () =>
      storage.transactionSync(() => {
        const latest = decodeRegistration(current());
        // Read the injected clock inside the synchronous transaction.
        const now = clock.currentTimeMillisUnsafe();
        if (
          Option.isNone(latest) ||
          !sameRegistration(initial.value, latest.value) ||
          now >= expires ||
          !grant(rules, principal, "Observe", target, now)
        )
          return "denied";
        const receipt = freshApplication(storage.kv, target, sample.at, now);
        if (!receipt || !sameReceipt(receipt, initial.value)) return "denied";
        const result = append(receipt, storage, owner, expected, {
          ...sample,
          reporter: {
            principal,
            issuer: rules.policy.issuer,
            audience: rules.policy.audience,
          },
        });
        return typeof result === "string" ? result : ("recorded" as const);
      }),
    catch: () => "unavailable" as const,
  }).pipe(Effect.catch((failure) => Effect.succeed(failure)));
});

// A nomination names the base generation while the monitor reports
// the applied generation. Check participants across the whole operation.
export function independentObserver({
  rules,
  target,
}: typeof Registration.Type) {
  return !rules.delegations.some(
    (d) =>
      d.operation === target.operation &&
      (d.agent === rules.observer || d.delegator === rules.observer),
  );
}

// A signed summary is visible only while every contributing observer
// remains eligible. Never derive it from just the first and last samples.
export function visibleSummary(
  storage: Storage,
  owner: typeof Environment.Type,
  registration: typeof Registration.Type,
  clock: Clock.Clock,
) {
  const subject = servingSubject(owner, registration);
  if (!subject) return;
  const loaded = load(registration, storage, owner, subject);
  if (typeof loaded === "string" || !loaded.saved) return;
  const { rules, target } = registration;
  const { issuer, audience } = rules.policy;
  const now = clock.currentTimeMillisUnsafe();
  if (
    !Schema.is(Timestamp)(now) ||
    !grant(rules, rules.observer, "Observe", target, now) ||
    !independentObserver(registration)
  )
    return;
  if (
    !loaded.saved.samples.every(
      (s) =>
        "reporter" in s &&
        s.at <= now &&
        s.reporter.principal === rules.observer &&
        s.reporter.issuer === issuer &&
        s.reporter.audience === audience,
    )
  )
    return;
  const { samples } = loaded.saved;
  const first = samples.reduce((a, b) => (a.at < b.at ? a : b));
  const latest = samples.reduce((a, b) => (a.at > b.at ? a : b));
  return {
    checkedAt: now,
    id: loaded.id,
    ...subject,
    firstAt: first.at,
    latestAt: latest.at,
    count: samples.length,
  };
}

// The host resolves a retained deployment and the current policy separately.
// A frozen operator journal is populated only through ingestFailure while
// that deployment is applied. The request supplies neither records nor IDs.
export const IncidentRecovery = Schema.Struct({
  registration: Registration,
  operator: Principal.check(Schema.isPattern(/^user:/)),
  appliedAt: Timestamp,
  replacedAt: Schema.NullOr(Timestamp),
}).check(
  Schema.makeFilter(
    ({ appliedAt, replacedAt, registration }) =>
      registration.appliedAt === appliedAt &&
      (replacedAt === null || replacedAt > appliedAt),
  ),
);
type Recovery = typeof IncidentRecovery.Type;
const readRecovery = Schema.decodeUnknownOption(IncidentRecovery, strict);
const sameRecovery = Schema.toEquivalence(IncidentRecovery);
function sameHistory(a: Journal, b: Journal) {
  return (
    a.receipt !== undefined &&
    b.receipt !== undefined &&
    sameReceipt(a.receipt, b.receipt) &&
    sameSubject(a.subject, b.subject) &&
    a.samples.length === b.samples.length &&
    a.samples.every((sample, index) => {
      const other = b.samples[index];
      return (
        other !== undefined &&
        "reporter" in sample &&
        "reporter" in other &&
        sameSignedSample(sample, other)
      );
    })
  );
}

function confirmWrite(
  storage: Storage,
  owner: typeof Environment.Type,
  subject: Subject,
  next: Journal,
) {
  const saved = load(next.receipt, storage, owner, subject);
  if (
    typeof saved === "string" ||
    !saved.saved ||
    !sameHistory(next, saved.saved)
  )
    throw new Error("unconfirmed incident write");
}

function admittedHistory(
  storage: Storage,
  owner: typeof Environment.Type,
  recovery: Recovery,
  subject: Subject,
  clock: Clock.Clock,
) {
  const { registration, appliedAt, replacedAt } = recovery;
  const retained = load(registration, storage, owner, subject);
  if (typeof retained === "string") return;
  if (retained.saved) {
    const summary = visibleSummary(storage, owner, registration, clock);
    if (
      retained.saved.receipt?.appliedAt !== appliedAt ||
      !summary ||
      (replacedAt !== null && summary.latestAt >= replacedAt)
    )
      return;
  }
  return retained;
}

function mergeSamples(source: Journal, destination: Journal | undefined) {
  if (!destination) return source;
  const samples: [typeof SavedSample.Type, ...(typeof SavedSample.Type)[]] = [
    ...destination.samples,
  ];
  for (const sample of source.samples) {
    const earlier = samples.find((entry) => entry.id === sample.id);
    if (earlier) {
      if (
        !("reporter" in earlier) ||
        !("reporter" in sample) ||
        !sameSignedSample(earlier, sample)
      )
        return;
    } else {
      if (samples.length === maxSamples) return "full";
      samples.push(sample);
    }
  }
  return { ...destination, samples };
}

function retainedTarget(
  storage: Storage,
  { registration, appliedAt }: Recovery,
) {
  const applied = decodeTarget(storage.kv.get("applied"));
  return (
    Option.isSome(applied) &&
    sameTarget(registration.target, applied.value) &&
    storage.kv.get("appliedAt") === appliedAt &&
    storage.kv.get("pending") === undefined
  );
}

function admittedOperator(recovery: Recovery, now: typeof Timestamp.Type) {
  const {
    operator,
    registration: { rules, target },
    replacedAt,
  } = recovery;
  return (
    (replacedAt === null || replacedAt <= now) &&
    grant(rules, operator, "Rollback", target, now) &&
    grant(rules, rules.observer, "Observe", target, now)
  );
}

// The snapshot is immutable and authenticated independently of the caller.
// Reconciliation only adds historical evidence, never a current health report.
export const reconcileIncident = Effect.fn("incident.reconcile")(function* (
  storage: Storage,
  snapshot: Storage,
  owner: typeof Environment.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Request,
) {
  const initial = yield* Effect.try({
    try: () => readRecovery(current()),
    catch: () => "denied" as const,
  }).pipe(Effect.orElseSucceed(() => Option.none()));
  const recovery = Option.getOrUndefined(initial);
  if (!recovery || request.method !== "POST") return "denied";
  const { operator, registration } = recovery;
  const { rules } = registration;
  const expected = servingSubject(owner, registration);
  if (!expected) return "denied";
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    rules.policy,
  ).pipe(Effect.option);
  if (Option.isNone(raw)) return "denied";
  const actor = yield* verify(raw.value, request).pipe(Effect.option);
  if (Option.isNone(actor) || actor.value.principal !== operator)
    return "denied";
  const clock = yield* Clock.Clock;
  const started = clock.currentTimeMillisUnsafe();
  if (!Schema.is(Timestamp)(started) || !admittedOperator(recovery, started))
    return "denied";
  const run = Effect.try({
    try: () =>
      storage.transactionSync(() => {
        if (!retainedTarget(snapshot, recovery)) return "denied";
        const source = admittedHistory(
          snapshot,
          owner,
          recovery,
          expected,
          clock,
        );
        if (!source?.saved) return "denied";
        const into = admittedHistory(storage, owner, recovery, expected, clock);
        if (!into) return "denied";
        const next = mergeSamples(source.saved, into.saved);
        const latest = readRecovery(current());
        const now = clock.currentTimeMillisUnsafe();
        if (
          Option.isNone(latest) ||
          !sameRecovery(latest.value, recovery) ||
          !actor.value.sessionActiveAt(now) ||
          !Schema.is(Timestamp)(now) ||
          now < started ||
          !admittedOperator(recovery, now) ||
          source.saved.samples.some((s) => s.at > now)
        )
          return "denied";
        if (!next) return "conflict";
        if (next === "full") return next;
        if (into.saved && sameHistory(into.saved, next)) return "replay";
        storage.kv.put(into.key, next);
        confirmWrite(storage, owner, expected, next);
        return "recorded";
      }),
    catch: () => "unavailable" as const,
  });
  return yield* run.pipe(Effect.catch((failure) => Effect.succeed(failure)));
});
