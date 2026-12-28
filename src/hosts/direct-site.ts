import { Effect, Schema } from "effect";

import { ChangeScope } from "../preview-plan/index.ts";
import {
  Generation,
  Principal,
  Receipt,
  type State,
} from "../release/index.ts";
import { Policy, type verifier } from "./access.ts";
import { Scope } from "./diagnostic-contract.ts";
import { bundleDigest } from "./import-site.ts";
import { observation, ObservationView } from "./observation.ts";
import { Origin } from "./release-origin.ts";
import type { Store } from "./store.ts";

// Only an already bounded, flat static upload. No paths, commands or Git metadata.
const limit = 2 * 1024 * 1024;
const files = Schema.Struct({
  "index.html": Schema.Uint8Array,
  "styles.css": Schema.optionalKey(Schema.Uint8Array),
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
  policy: Policy,
  testsRequired: Schema.Boolean,
  lockedTestsRequired: Schema.Boolean,
}).check(
  Schema.makeFilter(
    (b) =>
      b.policy.changeScope?.organizationId === b.organizationId &&
      b.policy.changeScope.projectId === b.projectId,
  ),
);

export const DirectSiteView = Schema.Struct({
  input: DirectSiteInput,
  principal: Principal,
  tests: Schema.Literal("Not run"),
  next: Schema.Literals(["provide-test-evidence", "review-plan"]),
  serving: Schema.Struct({
    current: ObservationView.fields.current,
    generation: Generation,
    status: ObservationView.fields.status,
    reason: ObservationView.fields.reason,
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

const inspectUpload = Effect.fnUntraced(function* (upload: unknown) {
  const decoded = yield* Schema.decodeUnknownEffect(
    files,
    strict,
  )(upload).pipe(Effect.mapError(invalid));
  const page = decoded["index.html"];
  const style = decoded["styles.css"];
  if (!page.length || page.byteLength + (style?.byteLength ?? 0) > limit)
    return yield* invalid();
  return yield* Effect.try({
    try: () => {
      const html = new Uint8Array(page);
      const css = style ? new Uint8Array(style) : null;
      for (const file of [html, css]) {
        if (!file) continue;
        const text = new TextDecoder("utf-8", { fatal: true }).decode(file);
        if (
          text.includes("\0") ||
          text.startsWith("version https://git-lfs.github.com/spec/v1")
        )
          throw invalid();
      }
      return bundleDigest(html, css);
    },
    catch: invalid,
  });
});

const sameDestination = Schema.toEquivalence(Schema.Struct(destination));
const sameBinding = Schema.toEquivalence(DirectSiteBinding);
const binding = (current: () => unknown) =>
  Effect.try({ try: current, catch: unavailable }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DirectSiteBinding, strict)),
    Effect.mapError(unavailable),
  );

interface Host {
  readonly current: () => unknown;
  readonly store: Store;
  readonly state: () => Effect.Effect<typeof State.Type, Response>;
  readonly verify: ReturnType<typeof verifier>;
}

// A read-only preparation check. Never issue a release receipt or make a
// release decision. Health describes the current deployment only.
export const reviewDirectSite = Effect.fn("site.reviewDirect")(function* (
  host: Host,
  request: Request,
  input: unknown,
  upload: unknown,
) {
  const registered = yield* binding(host.current);
  const plan = yield* Schema.decodeUnknownEffect(
    DirectSiteInput,
    strict,
  )(input).pipe(Effect.mapError(denied));
  if (
    !sameDestination(plan, registered) ||
    new URL(request.url).origin !== registered.origin
  )
    return yield* denied();
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    registered.policy,
  ).pipe(Effect.mapError(unavailable));
  const actor = yield* host.verify(raw, request).pipe(Effect.mapError(denied));
  if (!actor.allowed("promote")) return yield* denied();
  const digest = yield* inspectUpload(upload);
  if (digest !== plan.artifactDigest) return yield* invalid();
  const { current, generation, status, reason } = yield* observation(
    host.store,
    actor,
    host.state,
  )
    .get({})
    .pipe(Effect.mapError(unavailable));
  const confirmed = yield* host
    .verify(raw, request)
    .pipe(Effect.mapError(denied));
  if (confirmed.principal !== actor.principal || !confirmed.allowed("promote"))
    return yield* denied();
  const serving = yield* host.state().pipe(Effect.mapError(unavailable));
  const latest = yield* binding(host.current);
  if (
    !sameBinding(registered, latest) ||
    generation !== plan.generation ||
    serving.current !== current ||
    serving.generation !== generation
  )
    return yield* stale();
  return DirectSiteView.make({
    input: plan,
    principal: actor.principal,
    tests: "Not run",
    next:
      registered.lockedTestsRequired || registered.testsRequired
        ? "provide-test-evidence"
        : "review-plan",
    serving: { current, generation, status, reason },
  });
});
