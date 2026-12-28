import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { Option, Schema, type SchemaAST } from "effect";

import {
  abnormalTermination,
  Release,
  Role,
  Scope,
  Termination,
  Timestamp,
} from "../../src/hosts/diagnostic-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import type { Scope as Environment } from "./environment.ts";

// Offline only. A future host must authenticate the producer and pin the
// operation, release, service and role independently of the supplied report.
export const Subject = Schema.Struct({ scope: Scope, release: Release });
type Subject = typeof Subject.Type;
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const IncidentId = digest.pipe(Schema.brand("CoordinatorIncidentId"));
const maxSamples = 64;

// The redacted subset of diagnostic signals that proves a failure.
// An unreachable observer alone cannot establish a workload incident.
export const Sample = Schema.Struct({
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
}).check(
  Schema.makeFilter(
    ({ signal, role }) => signal.kind !== "route" || signal.route === role,
  ),
);

const Journal = Schema.Struct({
  subject: Subject,
  samples: Schema.NonEmptyArray(Sample).check(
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

// Sample IDs must be stable across retries and producers for this subject.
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
  return storage.transactionSync(() => {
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
  });
}
