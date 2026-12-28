import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema, type SchemaAST } from "effect";

import { Principal, type verifier } from "../../src/hosts/access.ts";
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
const IncidentId = digest.pipe(Schema.brand("CoordinatorIncidentId"));
const maxSamples = 64;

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
// Keep the original unsigned rehearsal readable. Reporters are never
// accepted from the wire, only attached after Access verification.
const SavedSample = Schema.Struct({
  ...RawSample.fields,
  reporter: Schema.optionalKey(Principal.check(Schema.isPattern(/^service:/))),
}).check(matchesRole);

const Journal = Schema.Struct({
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
const sameSample = Schema.toEquivalence(SavedSample);

interface Storage {
  readonly transactionSync: DurableObjectStorage["transactionSync"];
  readonly kv: {
    readonly get: (key: string) => unknown;
    readonly put: (key: string, value: unknown) => void;
  };
}

function load(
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
  const id = IncidentId.make(
    hash(
      [
        owner,
        scope.serviceId,
        scope.operation,
        release.generation,
        release.artifactDigest,
      ].join("/"),
    ),
  );
  const key = "incident:" + id;
  const value = storage.kv.get(key);
  if (value === undefined) return { id, key, saved: undefined };
  const saved = decodeJournal(value);
  if (Option.isNone(saved) || !sameSubject(subject, saved.value.subject))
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
  const loaded = load(storage, owner, subject);
  if (typeof loaded === "string") return loaded;
  return loaded.saved ? project(loaded.id, loaded.saved) : "missing";
}

// Unsigned rehearsal only. Sample IDs must be stable across retries and producers for this subject.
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
  return storage.transactionSync(() => append(storage, owner, subject, sample));
}

function append(
  storage: Storage,
  owner: typeof Environment.Type,
  subject: Subject,
  sample: typeof SavedSample.Type,
) {
  const loaded = load(storage, owner, subject);
  if (typeof loaded === "string") return loaded;
  const { saved, key, id } = loaded;
  const previous = saved?.samples.find((entry) => entry.id === sample.id);
  if (previous) return sameSample(previous, sample) ? "replay" : "conflict";
  if (saved && saved.samples.length >= maxSamples) return "full";
  const next: Journal = {
    subject,
    samples: saved ? [...saved.samples, sample] : [sample],
  };
  storage.kv.put(key, next);
  return project(id, next);
}

// An offline installation supplies one current registration independently
// of the request. Its target is the applied generation, not a reservation.
export const Registration = Schema.Struct({
  rules: Rules,
  target: Target,
  serviceId: Scope.fields.serviceId,
});
const decodeRegistration = Schema.decodeUnknownOption(Registration, strict);
const sameRegistration = Schema.toEquivalence(Registration);
const decodeTarget = Schema.decodeUnknownOption(Target, strict);
const sameTarget = Schema.toEquivalence(Target);

function servingSubject(
  owner: typeof Environment.Type,
  { rules, target, serviceId }: typeof Registration.Type,
) {
  const project = rules.policy.changeScope;
  if (
    !project ||
    [project.organizationId, project.projectId, "production"].join("/") !==
      owner ||
    rules.scope !== owner ||
    target.scope !== owner ||
    target.plan.kind !== "static" ||
    !target.plan.evidence
  )
    return;
  return Option.getOrUndefined(
    Schema.decodeOption(Subject)({
      scope: {
        ...project,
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
  return (
    Option.isSome(applied) &&
    sameTarget(target, applied.value) &&
    kv.get("pending") === undefined &&
    Schema.is(Timestamp)(since) &&
    since <= at &&
    at <= now &&
    now - at <= 30_000
  );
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
  return storage.transactionSync(() => {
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
    if (!freshApplication(storage.kv, target, sample.at, now)) return "denied";
    const result = append(storage, owner, expected, {
      ...sample,
      reporter: principal,
    });
    return typeof result === "string" ? result : "recorded";
  });
});
