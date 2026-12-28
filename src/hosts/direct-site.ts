import { DateTime, Effect, Schema } from "effect";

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
import { Origin } from "./release-origin.ts";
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

export const DirectSiteView = Schema.Struct({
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
  return bundleDigest(html, css);
});

const sameDestination = Schema.toEquivalence(Schema.Struct(destination));
const sameBinding = Schema.toEquivalence(DirectSiteBinding);
const BoundState = Schema.Struct({
  ...destination,
  revision: DirectSiteBinding.fields.revision,
  release: State,
});

// One trusted directory enumerates only registered destinations, never
// arbitrary hosts. Keep the resolved store and reader stable for this check.
interface Site {
  readonly binding: unknown;
  readonly store: Store;
  readonly state: () => Effect.Effect<unknown, Response>;
}
interface Host {
  readonly current: () => readonly Site[];
  readonly verify: ReturnType<typeof verifier>;
}
const resolve = Effect.fnUntraced(function* (host: Host, origin: string) {
  const sites = yield* Effect.try({
    try: () => host.current(),
    catch: unavailable,
  });
  const origins = new Set<string>();
  const services = new Set<string>();
  let found;
  for (const site of sites) {
    const registered = yield* Schema.decodeUnknownEffect(
      DirectSiteBinding,
      strict,
    )(site.binding).pipe(Effect.mapError(unavailable));
    const key = [
      registered.organizationId,
      registered.projectId,
      registered.serviceId,
    ].join("/");
    if (origins.has(registered.origin) || services.has(key))
      return yield* unavailable();
    origins.add(registered.origin);
    services.add(key);
    if (registered.origin === origin)
      found = { registered, site, store: site.store, state: site.state };
  }
  if (!found) return yield* denied();
  return found;
});
const readFailure = (e: Response) =>
  e.status === 409 ? stale() : unavailable();

function sameResources(
  a: Pick<Site, "store" | "state">,
  b: Pick<Site, "store" | "state">,
) {
  return a.store === b.store && a.state === b.state;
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

// A read-only preparation check. Never issue a release receipt or make a
// release decision. Health describes the current deployment only.
export const reviewDirectSite = Effect.fn("site.reviewDirect")(function* (
  host: Host,
  request: Request,
  input: unknown,
  upload: unknown,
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
  const digest = yield* inspectUpload(upload);
  if (digest !== plan.artifactDigest) return yield* invalid();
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
  const now = yield* DateTime.now;
  if (!sameSession(actor.principal, confirmed, now)) return yield* denied();
  if (
    !sameBinding(registered, latest.registered) ||
    !sameResources({ store, state }, latest) ||
    generation !== plan.generation ||
    serving.current !== current ||
    serving.generation !== generation ||
    (report && !currentMeasurement(report, now))
  )
    return yield* stale();
  return DirectSiteView.make({
    input: plan,
    revision: registered.revision,
    principal: actor.principal,
    tests: "Not run",
    next:
      registered.lockedTestsRequired || registered.testsRequired
        ? "provide-test-evidence"
        : "review-plan",
    serving: {
      current,
      generation,
      status,
      reason,
      ...(report ? { measuredAt: report.measuredAt } : {}),
    },
  });
});
