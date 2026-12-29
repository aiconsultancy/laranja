import { Clock, Effect, Option, Result, Schema } from "effect";

import { Policy, Principal, type verifier } from "../../src/hosts/access.ts";
import {
  DirectSiteArchive,
  DirectSiteBinding,
  directArchiveReader,
  directApplication,
} from "../../src/hosts/direct-site.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { verified } from "../../src/hosts/preview-receipt.ts";
import { Bundle } from "../../src/hosts/release.ts";
import type { Store } from "../../src/hosts/store.ts";
import { EvidenceId } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Change, Scope } from "./environment.ts";
import { authenticatedActor } from "./identity.ts";
import { Authority } from "./journal.ts";
import { grant, Rules } from "./permissions.ts";

// Offline, one host-owned direct service per environment. Only an independently
// retained successful archive result can enter this rehearsal. The upload
// request supplies neither the registration nor the verifier nomination.
export const DirectRegistration = Schema.Struct({
  binding: DirectSiteBinding,
  archive: DirectSiteArchive,
  rules: Rules,
  policyVersion: Authority.fields.policyVersion,
  reviewer: Principal,
  compatible: Schema.Literal(true),
});
type Registration = typeof DirectRegistration.Type;
const strict = { onExcessProperty: "error" } as const;
const read = Schema.decodeUnknownOption(DirectRegistration, strict);
const same = Schema.toEquivalence(DirectRegistration);
const samePolicy = Schema.toEquivalence(Policy);

function matches({ binding, archive, rules, reviewer }: Registration) {
  const { view } = archive;
  const { input } = view;
  return (
    view.application === directApplication(binding.policy) &&
    view.next === "review-plan" &&
    !binding.testsRequired &&
    !binding.lockedTestsRequired &&
    binding.revision === view.revision &&
    input.organizationId === binding.organizationId &&
    input.projectId === binding.projectId &&
    input.serviceId === binding.serviceId &&
    input.origin === binding.origin &&
    input.generation === view.serving.generation &&
    samePolicy(binding.policy, rules.policy) &&
    rules.scope ===
      [binding.organizationId, binding.projectId, binding.environment].join(
        "/",
      ) &&
    reviewer !== view.principal
  );
}

const deny = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
const encode = Schema.encodeEffect(Schema.fromJsonString(DirectSiteArchive));

// Two base64 fields, each padded independently, plus the fixed JSON envelope.
const maxEncoded = 4 * (Math.ceil((2 * 1024 * 1024) / 3) + 1) + 32;
const codec = Schema.fromJsonString(Bundle);
const unavailable = () =>
  new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
const confirm = Effect.fnUntraced(function* (
  store: Store,
  { binding, archive }: Registration,
  check: () => boolean,
) {
  const { artifactDigest } = archive.view.input;
  const reader = directArchiveReader(store, binding);
  const object = yield* Effect.tryPromise({
    try: () =>
      check() ? reader.get("assets/" + artifactDigest) : Promise.resolve(null),
    catch: unavailable,
  });
  if (
    !object ||
    !Number.isSafeInteger(object.size) ||
    object.size <= 0 ||
    object.size > maxEncoded
  )
    return yield* Effect.fail(deny());
  const raw = yield* Effect.tryPromise({
    try: () => (check() ? object.arrayBuffer() : Promise.resolve(null)),
    catch: unavailable,
  });
  if (!(raw instanceof ArrayBuffer) || raw.byteLength !== object.size)
    return yield* Effect.fail(deny());
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
    catch: deny,
  });
  const bundle = yield* Schema.decodeEffect(codec)(text, strict).pipe(
    Effect.mapError(deny),
  );
  if (
    (yield* Schema.encodeEffect(codec)(bundle).pipe(Effect.mapError(deny))) !==
      text ||
    !verified(bundle, artifactDigest)
  )
    return yield* Effect.fail(deny());
});

// Produce the existing Domain Request input for the isolated replay host.
// This is neither an approval nor a dispatch capability.
export const directReservation = Effect.fn("coordinator.directReservation")(
  function* (
    host: {
      readonly current: () => unknown;
      readonly store: Store;
      readonly verify: ReturnType<typeof verifier>;
      readonly scope: typeof Scope.Type;
    },
    request: Request,
    operation: unknown,
  ) {
    const latest = () =>
      Effect.try({ try: () => read(host.current()), catch: deny });
    const initial = yield* latest();
    if (Option.isNone(initial) || !matches(initial.value))
      return yield* Effect.fail(deny());
    const { rules, binding, archive, reviewer, policyVersion } = initial.value;
    if (
      host.scope !== rules.scope ||
      new URL(request.url).origin !== binding.origin ||
      request.method !== "POST"
    )
      return yield* Effect.fail(deny());
    let last = yield* Clock.currentTimeMillis;
    const actor = yield* authenticatedActor(
      rules.policy,
      request,
      host.verify,
    ).pipe(Effect.mapError(deny));
    if (actor.principal !== archive.view.principal || !actor.allowed("promote"))
      return yield* Effect.fail(deny());

    const op = yield* Schema.decodeUnknownEffect(Target.fields.operation)(
      operation,
    ).pipe(Effect.mapError(deny));
    const { artifactDigest, generation } = archive.view.input;
    const receipt = yield* encode(archive).pipe(Effect.mapError(deny));
    const evidence = EvidenceId.make(
      hash(["direct-site-v1", receipt, reviewer, policyVersion].join("\0")),
    );
    const target = yield* Schema.decodeEffect(Target)({
      scope: host.scope,
      operation: op,
      generation,
      plan: {
        kind: "static",
        release: artifactDigest,
        evidence,
        id: hash(["direct-request-v1", op, evidence].join("\0")),
      },
    }).pipe(Effect.mapError(deny));
    const registered = initial.value;
    const expires = rules.expiries.reduce(
      (end, row) =>
        row.principal === actor.principal || row.principal === reviewer
          ? Math.min(end, row.expires)
          : end,
      Number(actor.expires),
    );
    const clock = yield* Clock.Clock;
    // No yield between reading current authority and starting each I/O or
    // choosing the result. The host resolves a trusted synchronous snapshot.
    const check = () => {
      try {
        const before = clock.currentTimeMillisUnsafe();
        const current = read(host.current());
        if (Option.isNone(current) || !same(registered, current.value))
          return false;
        const requester = grant(
          rules,
          actor.principal,
          "Request",
          target,
          before,
        );
        if (
          !requester ||
          requester.delegation ||
          !grant(rules, reviewer, "Approve", target, before)
        )
          return false;
        // Only time can change within this synchronous turn. Check the
        // exact expiries again after decoding and comparing the directory.
        const now = clock.currentTimeMillisUnsafe();
        if (
          !(now >= before && before >= last) ||
          !actor.sessionActiveAt(before) ||
          !actor.sessionActiveAt(now) ||
          !Number.isSafeInteger(now) ||
          now >= expires
        )
          return false;
        last = now;
        return true;
      } catch {
        return false;
      }
    };
    const result = yield* Effect.result(confirm(host.store, registered, check));
    if (!check()) return yield* Effect.fail(deny());
    if (Result.isFailure(result)) return yield* Effect.fail(result.failure);
    return Change.make({
      ...target,
      actor: actor.principal,
      allowed: true,
      action: {
        _tag: "Request",
        compatible: true,
        proof: {
          id: evidence,
          promotionId: target.plan.id,
          release: artifactDigest,
          generation: target.generation,
          verifier: reviewer,
        },
      },
    });
  },
);
