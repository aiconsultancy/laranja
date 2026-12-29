import { Buffer } from "node:buffer";

import { Clock, DateTime, Effect, Option, Result, Schema } from "effect";

import { ChangeScope } from "../preview-plan/index.ts";
import { Generation, Principal, Receipt, State } from "../release/index.ts";
import { Policy, type verifier } from "./access.ts";
import { Scope } from "./diagnostic-contract.ts";
import { bundleDigest, hash } from "./import-site.ts";
import {
  observation,
  currentMeasurement,
  ObservationView,
  ObservationInput,
  ObservationRegistration,
} from "./observation.ts";
import { verified } from "./preview-receipt.ts";
import { Origin } from "./release-origin.ts";
import { Bundle } from "./release.ts";
import type { Store } from "./store.ts";

// A flat set of named file handles. No paths, commands or Git metadata.
const limit = 2 * 1024 * 1024;
const files = Schema.Struct({
  "index.html": Schema.instanceOf(Blob),
  "styles.css": Schema.optionalKey(Schema.instanceOf(Blob)),
});
const strict = { onExcessProperty: "error" } as const;
const destination = {
  ...ChangeScope.fields,
  serviceId: Scope.fields.serviceId,
  origin: Origin,
  environment: Schema.Literal("production"),
};
export const DirectSiteInput = Schema.Struct({
  ...destination,
  generation: Generation,
  artifactDigest: Receipt.fields.artifactDigest,
});

// Host-owned, one static service per origin. Locked requirements survive
// service mode changes and cannot be supplied by an upload.
export const DirectSiteBinding = Schema.Struct({
  ...destination,
  revision: Schema.Natural.pipe(Schema.brand("DirectSiteBindingRevision")),
  policy: Policy,
  testsRequired: Schema.Boolean,
  lockedTestsRequired: Schema.Boolean,
}).check(
  Schema.makeFilter(
    (b) =>
      URL.canParse(b.origin) &&
      new URL(b.origin).origin === b.origin &&
      b.policy.changeScope?.organizationId === b.organizationId &&
      b.policy.changeScope.projectId === b.projectId,
  ),
);

export const directRegistration = ({
  serviceId,
  revision,
}: typeof DirectSiteBinding.Type) =>
  ObservationRegistration.make(hash([serviceId, revision].join("\0")));

const observationRevision = Schema.Natural.pipe(
  Schema.brand("DirectObservationRevision"),
);
const Application = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("DirectSiteApplication"));
export const directApplication = ({ issuer, audience }: typeof Policy.Type) =>
  Application.make(hash([issuer, audience].join("\0")));

export const DirectSiteView = Schema.Struct({
  application: Application,
  observationRevision: Schema.optionalKey(observationRevision),
  revision: DirectSiteBinding.fields.revision,
  input: DirectSiteInput,
  principal: Principal,
  tests: Schema.Literal("Not run"),
  next: Schema.Literals(["provide-test-evidence", "review-plan"]),
  serving: Schema.Struct({
    current: ObservationView.fields.current,
    generation: Generation,
    status: ObservationView.fields.status,
    reason: ObservationView.fields.reason,
    measuredAt: Schema.optionalKey(ObservationInput.fields.measuredAt),
  }),
});
export class DirectSiteError extends Schema.TaggedError<DirectSiteError>()(
  "DirectSiteError",
  {
    reason: Schema.Literals([
      "denied",
      "stale",
      "invalid-upload",
      "archive-conflict",
      "archive-missing",
      "unavailable",
    ]),
  },
) {}
const denied = () => DirectSiteError.make({ reason: "denied" });
const invalid = () => DirectSiteError.make({ reason: "invalid-upload" });
const unavailable = () => DirectSiteError.make({ reason: "unavailable" });
const stale = () => DirectSiteError.make({ reason: "stale" });

const readFile = Effect.fnUntraced(function* (file: Blob, remaining: number) {
  // Read at most one extra byte. Use intrinsic Blob methods even for a
  // subclass or lazy file whose advertised size changes before the read.
  const buffer = yield* Effect.tryPromise({
    try: () =>
      Blob.prototype.arrayBuffer.call(
        Blob.prototype.slice.call(file, 0, remaining + 1),
      ),
    catch: invalid,
  });
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > remaining) return yield* invalid();
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: invalid,
  });
  if (
    text.includes("\0") ||
    text.startsWith("version https://git-lfs.github.com/spec/v1")
  )
    return yield* invalid();
  return bytes;
});

const inspectUpload = Effect.fnUntraced(function* (upload: unknown) {
  const decoded = yield* Schema.decodeUnknownEffect(
    files,
    strict,
  )(upload).pipe(Effect.mapError(invalid));
  const html = yield* readFile(decoded["index.html"], limit);
  if (!html.length) return yield* invalid();
  const style = decoded["styles.css"];
  const css = style ? yield* readFile(style, limit - html.byteLength) : null;
  return { html, css, digest: bundleDigest(html, css) };
});

const sameDestination = Schema.toEquivalence(Schema.Struct(destination));
const sameBinding = Schema.toEquivalence(DirectSiteBinding);
const BoundState = Schema.Struct({
  ...destination,
  revision: DirectSiteBinding.fields.revision,
  release: State,
});

const ArchiveState = Schema.Struct({
  ...BoundState.fields,
  observationRevision,
});
const sameRelease = Schema.toEquivalence(State);
const sameSnapshot = Schema.toEquivalence(ArchiveState);
const nextAction = (binding: typeof DirectSiteBinding.Type) =>
  binding.lockedTestsRequired || binding.testsRequired
    ? "provide-test-evidence"
    : "review-plan";

function stableObservation(
  start: typeof ArchiveState.Type | undefined,
  end: typeof ArchiveState.Type | undefined,
  serving: typeof State.Type,
) {
  if (!start || !end) return start === end;
  return sameSnapshot(start, end) && sameRelease(start.release, serving);
}

// One trusted directory enumerates only registered destinations, never
// arbitrary hosts. Keep the resolved store and reader stable for this check.
interface Site {
  readonly binding: unknown;
  readonly store: Store;
  readonly state: () => Effect.Effect<unknown, Response>;
  // Required only for archive submission. The directory supplies an atomic
  // snapshot of this binding, release and monotonic observation revision.
  readonly archiveStateNow?: () => unknown;
}
interface Host {
  readonly current: () => readonly Site[];
  readonly verify: ReturnType<typeof verifier>;
}
function resolveNow(host: Host, origin: string) {
  const sites = host.current();
  const origins = new Set<string>();
  const services = new Set<string>();
  let found;
  for (const site of sites) {
    const decoded = Schema.decodeUnknownOption(
      DirectSiteBinding,
      strict,
    )(site.binding);
    if (Option.isNone(decoded)) return unavailable();
    const registered = decoded.value;
    const key = [
      registered.organizationId,
      registered.projectId,
      registered.serviceId,
    ].join("/");
    if (origins.has(registered.origin) || services.has(key))
      return unavailable();
    origins.add(registered.origin);
    services.add(key);
    if (registered.origin === origin)
      found = { registered, site, store: site.store, state: site.state };
  }
  return found ?? denied();
}
const resolve = Effect.fnUntraced(function* (host: Host, origin: string) {
  const result = yield* Effect.try({
    try: () => resolveNow(host, origin),
    catch: unavailable,
  });
  if (Schema.is(DirectSiteError)(result)) return yield* result;
  return result;
});
function archiveSnapshot(
  site: Site,
  registered: typeof DirectSiteBinding.Type,
) {
  if (!site.archiveStateNow) return undefined;
  const decoded = Schema.decodeUnknownOption(
    ArchiveState,
    strict,
  )(site.archiveStateNow());
  if (Option.isNone(decoded)) return unavailable();
  const bound = decoded.value;
  if (
    !sameDestination(registered, bound) ||
    registered.revision !== bound.revision
  )
    return stale();
  return bound;
}
const snapshot = Effect.fnUntraced(function* (
  site: Site,
  registered: typeof DirectSiteBinding.Type,
) {
  const current = yield* Effect.try({
    try: () => archiveSnapshot(site, registered),
    catch: unavailable,
  });
  if (Schema.is(DirectSiteError)(current)) return yield* current;
  return current;
});
const readFailure = (e: Response) =>
  e.status === 409 ? stale() : unavailable();

type Registration = Pick<
  Effect.Success<ReturnType<typeof resolve>>,
  "store" | "state" | "registered"
>;
function sameRegistration(a: Registration, b: Registration) {
  return (
    a.store === b.store &&
    a.state === b.state &&
    sameBinding(a.registered, b.registered)
  );
}
function sameSession(
  principal: typeof Principal.Type,
  actor: Effect.Success<ReturnType<ReturnType<typeof verifier>>>,
  now: DateTime.Utc,
) {
  return (
    actor.principal === principal &&
    actor.allowed("promote") &&
    actor.sessionActiveAt(now.epochMilliseconds)
  );
}

const checkSite = Effect.fnUntraced(function* (
  host: Host,
  request: Request,
  input: unknown,
  capture: ReturnType<typeof inspectUpload>,
) {
  const { registered, site, store, state } = yield* resolve(
    host,
    new URL(request.url).origin,
  );
  const plan = yield* Schema.decodeUnknownEffect(
    DirectSiteInput,
    strict,
  )(input).pipe(Effect.mapError(denied));
  if (!sameDestination(plan, registered)) return yield* denied();
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    registered.policy,
  ).pipe(Effect.mapError(unavailable));
  const actor = yield* host.verify(raw, request).pipe(Effect.mapError(denied));
  if (!actor.allowed("promote")) return yield* denied();
  const start = yield* snapshot(site, registered);
  const files = yield* capture;
  if (files.digest !== plan.artifactDigest) return yield* invalid();
  const read = () =>
    Effect.try({
      try: () => state.call(site),
      catch: () => new Response(null, { status: 503 }),
    }).pipe(
      Effect.flatten,
      Effect.flatMap(Schema.decodeUnknownEffect(BoundState, strict)),
      Effect.mapError((e) =>
        e instanceof Response ? e : new Response(null, { status: 503 }),
      ),
      Effect.filterOrFail(
        (s) =>
          sameDestination(registered, s) && registered.revision === s.revision,
        () => new Response(null, { status: 409 }),
      ),
      Effect.map((s) => s.release),
    );
  const { current, generation, status, reason, report } = yield* observation(
    store,
    actor,
    read,
    directRegistration(registered),
  )
    .get({})
    .pipe(Effect.mapError(readFailure));
  const confirmed = yield* host
    .verify(raw, request)
    .pipe(Effect.mapError(denied));
  const serving = yield* read().pipe(Effect.mapError(readFailure));
  const latest = yield* resolve(host, registered.origin);
  const end = yield* snapshot(latest.site, registered);

  const now = yield* DateTime.now;
  if (!sameSession(actor.principal, confirmed, now)) return yield* denied();
  if (
    !sameRegistration({ registered, store, state }, latest) ||
    !stableObservation(start, end, serving) ||
    generation !== plan.generation ||
    serving.current !== current ||
    serving.generation !== generation ||
    (report && !currentMeasurement(report, now))
  )
    return yield* stale();
  const view = DirectSiteView.make({
    application: directApplication(registered.policy),
    ...(start ? { observationRevision: start.observationRevision } : {}),
    input: plan,
    revision: registered.revision,
    principal: actor.principal,
    tests: "Not run",
    next: nextAction(registered),
    serving: {
      current,
      generation,
      status,
      reason,
      ...(report ? { measuredAt: report.measuredAt } : {}),
    },
  });
  return {
    view,
    registered,
    store,
    state,
    files,
    confirmed,
    report,
    serving,
    now,
  };
});

// A read-only preparation check. Never issue a release receipt or make a
// release decision. Health describes the current deployment only.
export const reviewDirectSite = Effect.fn("site.reviewDirect")(function* (
  host: Host,
  request: Request,
  input: unknown,
  upload: unknown,
) {
  return (yield* checkSite(host, request, input, inspectUpload(upload))).view;
});

type Checked = Effect.Success<ReturnType<typeof checkSite>>;
const sameView = Schema.toEquivalence(DirectSiteView);

function archivePrefix(binding: typeof DirectSiteBinding.Type) {
  const namespace = hash(
    [
      binding.organizationId,
      binding.projectId,
      binding.serviceId,
      binding.environment,
      binding.origin,
      binding.revision,
    ].join("\0"),
  );
  return "direct/" + namespace + "/";
}

// A read can include bytes left by a failed confirmation. Loading bytes
// proves neither an archive confirmation nor permission to release them.
export function directArchiveReader(
  store: Store,
  binding: typeof DirectSiteBinding.Type,
): Pick<Store, "get"> {
  const prefix = archivePrefix(binding);
  return {
    get: (key) =>
      /^assets\/[a-f0-9]{64}$/.test(key)
        ? store.get(prefix + key)
        : Promise.resolve(null),
  };
}

// Re-resolve the exact directory and release synchronously before dispatch.
// No async state read may separate this comparison from a create-only put.
function dispatchFailure(host: Host, checked: Checked, clock: Clock.Clock) {
  const current = resolveNow(host, checked.registered.origin);
  if (Schema.is(DirectSiteError)(current)) return current;
  const bound = archiveSnapshot(current.site, current.registered);
  if (Schema.is(DirectSiteError)(bound)) return bound;
  if (!bound) return unavailable();
  if (
    !sameRegistration(checked, current) ||
    checked.view.observationRevision !== bound.observationRevision ||
    !sameRelease(checked.serving, bound.release)
  )
    return stale();
  const now = DateTime.makeUnsafe(clock.currentTimeMillisUnsafe());
  if (!sameSession(checked.view.principal, checked.confirmed, now))
    return denied();
  if (
    now.epochMilliseconds < checked.now.epochMilliseconds ||
    (checked.report && !currentMeasurement(checked.report, now))
  )
    return stale();
  return undefined;
}

const compareArchive = Effect.fnUntraced(function* (
  checked: Checked,
  key: string,
  body: string,
) {
  const saved = yield* Effect.tryPromise({
    try: () => checked.store.get(key),
    catch: unavailable,
  });
  if (saved === null) return false;
  // Canonical Bundle JSON contains only ASCII. Bound the read, then compare
  // every byte to the already verified encoding, including null vs empty CSS.
  if (!saved) return yield* unavailable();
  if (saved.size !== body.length)
    return yield* DirectSiteError.make({ reason: "archive-conflict" });
  const bytes = yield* Effect.tryPromise({
    try: () => saved.arrayBuffer(),
    catch: unavailable,
  });
  if (!(bytes instanceof ArrayBuffer)) return yield* unavailable();
  if (!Buffer.from(body).equals(Buffer.from(bytes)))
    return yield* DirectSiteError.make({ reason: "archive-conflict" });
  return true;
});

export const DirectSiteArchive = Schema.Struct({
  archived: Schema.Literal(true),
  view: Schema.Struct({ ...DirectSiteView.fields, observationRevision }),
});

export const archiveDirectSite = Effect.fn("site.archiveDirect")(function* (
  host: Host,
  request: Request,
  review: unknown,
  upload: unknown,
) {
  const expected = yield* Schema.decodeUnknownEffect(
    DirectSiteView,
    strict,
  )(review).pipe(Effect.mapError(denied));
  const prepare = Effect.fnUntraced(function* (
    capture: ReturnType<typeof inspectUpload>,
  ) {
    const checked = yield* checkSite(host, request, expected.input, capture);
    if (
      checked.view.principal !== expected.principal ||
      checked.view.next !== "review-plan"
    )
      return yield* denied();
    const { observationRevision } = checked.view;
    if (observationRevision === undefined) return yield* unavailable();
    if (!sameView(checked.view, expected)) return yield* stale();
    return { ...checked, view: { ...checked.view, observationRevision } };
  });
  const first = yield* prepare(inspectUpload(upload));
  const { html, css, digest } = first.files;
  const bundle = {
    html: Buffer.from(html).toString("base64"),
    css: css === null ? null : Buffer.from(css).toString("base64"),
  };
  if (!verified(bundle, digest)) return yield* invalid();
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Bundle))(
    bundle,
  ).pipe(Effect.mapError(invalid));
  const key = archivePrefix(first.registered) + "assets/" + digest;
  const clock = yield* Clock.Clock;
  // Missing and conflicting objects reveal archive state too. A changed
  // registration or observation takes precedence over every read outcome.
  const readCurrent = Effect.fnUntraced(function* (checked: Checked) {
    const outcome = yield* Effect.result(compareArchive(checked, key, body));
    const failure = yield* Effect.try({
      try: () => dispatchFailure(host, checked, clock),
      catch: unavailable,
    });
    if (failure) return yield* failure;
    if (Result.isFailure(outcome)) return yield* outcome.failure;
    return outcome.success;
  });
  if (!(yield* readCurrent(first))) {
    const refusal = yield* Effect.tryPromise({
      try: () => {
        const failure = dispatchFailure(host, first, clock);
        if (failure) return Promise.resolve(failure);
        // The executor runs synchronously. A throw after committing is as
        // ambiguous as a rejected promise. Both require fresh readback.
        return new Promise<unknown>((resolve) => {
          resolve(
            first.store.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } }),
          );
        }).then(
          () => undefined,
          () => undefined,
        );
      },
      catch: unavailable,
    });
    if (refusal) return yield* refusal;
  }
  const fresh = yield* prepare(Effect.succeed(first.files));
  if (
    fresh.now.epochMilliseconds < first.now.epochMilliseconds ||
    !sameRegistration(first, fresh) ||
    !sameRelease(first.serving, fresh.serving)
  )
    return yield* stale();
  if (!(yield* readCurrent(fresh)))
    return yield* DirectSiteError.make({ reason: "archive-missing" });
  return DirectSiteArchive.make({ archived: true, view: fresh.view });
});
