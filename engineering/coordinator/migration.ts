import type {
  DurableObjectState,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Option, Schema } from "effect";

import { Principal, State } from "../../src/release/index.ts";
import { authorize, controlRecord, current, deny } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Scope, Generation, ReleaseId } from "./environment.ts";
import {
  currentHandover,
  Epoch,
  handover,
  idlePointer,
  HandoverInstruction,
  permits,
} from "./handover.ts";
import { verifyPilot } from "./proof.ts";
import { type Bindings, confirmed } from "./worker.ts";

export interface TrustedBindings extends Bindings {
  CONTROL: R2Bucket;
  JWKS: string;
  HANDOVER?: string;
}

const Order = Schema.Struct({
  operator: Principal,
  instruction: HandoverInstruction,
  target: Target,
});
const conflict = () => deny(409);
const exact = Schema.toEquivalence(Target);
const samePointer = Schema.toEquivalence(State);
export const hasImport = (kv: SyncKvStorage) => kv.get(backup) !== undefined;
const encodePointer = Schema.encodeEffect(Schema.fromJsonString(State));
const decodeOrder = Schema.decodeEffect(Schema.fromJsonString(Order), {
  onExcessProperty: "error",
});
const key = "release";
const backup = "migration:source";
const Source = Schema.Struct({
  instruction: HandoverInstruction.cases.Import,
  target: Target,
  etag: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
});
const readSource = (kv: SyncKvStorage) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Source)(kv.get(backup)));
const marker = (source: typeof Source.Type) =>
  "Paused for coordinator handover " + source.version;

const readPilot = Effect.fnUntraced(function* (bucket: R2Bucket) {
  const item = yield* Effect.tryPromise({
    try: () => bucket.get(key),
    catch: conflict,
  });
  if (!item?.size || item.size > 65536) return yield* Effect.fail(conflict());
  const text = yield* Effect.tryPromise({
    try: () => item.text(),
    catch: conflict,
  });
  return { text, etag: item.etag, version: item.version };
});

// The old gateway only writes after decoding a valid State and matching its
// ETag. While the disposable installation is paused it cannot serve this key.
export const checkWriter = Effect.fnUntraced(function* (
  kv: SyncKvStorage,
  bindings: TrustedBindings,
  request: Request,
  scope: typeof Scope.Type,
) {
  if (
    bindings.HANDOVER === undefined &&
    currentHandover(kv) === null &&
    !hasImport(kv)
  )
    return;
  const epoch = Schema.decodeUnknownOption(Schema.fromJsonString(Epoch))(
    request.headers.get("X-Laranja-Epoch"),
  );
  const source = readSource(kv);
  if (
    bindings.HANDOVER !== scope ||
    !source ||
    Option.isNone(epoch) ||
    !permits(kv, { scope, epoch: epoch.value, writer: "coordinator" }) ||
    (yield* readPilot(bindings.STORE)).text !== marker(source)
  )
    return yield* Effect.fail(conflict());
});

export const migrate = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
) {
  const { storage } = ctx;
  const { kv } = storage;
  const scope = bindings.HANDOVER;
  if (!Schema.is(Scope)(scope) || scope !== ctx.id.name) return deny();
  const orderKey = scope + "/handover";
  const record = yield* controlRecord(bindings.CONTROL, orderKey);
  const { operator, instruction, target } = yield* decodeOrder(
    record.text,
  ).pipe(Effect.mapError(conflict));
  if (
    instruction.scope !== scope ||
    target.scope !== scope ||
    !operator.startsWith("user:")
  )
    return deny();
  // Require the nominated human and the existing direct production admin grant.
  const session = yield* authorize(bindings.CONTROL, request, bindings.JWKS, {
    action: "Cancel",
    target,
  });
  if (session.principal !== operator) return deny();
  const recheck = Effect.gen(function* () {
    if (
      (yield* controlRecord(bindings.CONTROL, orderKey)).version !==
      record.version
    )
      return yield* Effect.fail(conflict());
    yield* current(bindings.CONTROL, session);
  });
  const pilot = yield* readPilot(bindings.STORE);
  const before = currentHandover(kv);
  const applied = kv.get("applied");
  if (!(yield* confirmed(bindings, target))) return conflict();
  if (instruction._tag === "Import") {
    const { original } = instruction;
    if (
      before !== null ||
      kv.get("state") !== undefined ||
      !samePointer(original, instruction.expected) ||
      original.current === null ||
      target.generation !== Generation.make(original.generation) ||
      target.plan.release !== ReleaseId.make(original.current) ||
      target.plan.evidence !== original.currentEvidence ||
      pilot.text !== (yield* encodePointer(original))
    )
      return conflict();
    yield* verifyPilot(bindings.STORE, original).pipe(
      Effect.mapError(conflict),
    );
    yield* recheck;
    // Import is a comparison, never a grant. A newer pilot snapshot can
    // replace this staged input until its exact version has been fenced.
    kv.put(
      backup,
      Source.make({
        instruction,
        target,
        etag: pilot.etag,
        version: pilot.version,
      }),
    );
    return Response.json(
      { writer: "pilot", epoch: 1, pointer: original },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const source = readSource(kv);
  if (!source) return conflict();
  if (instruction._tag === "Pause" && before === null) {
    if (
      instruction.epoch !== 1 ||
      !exact(target, source.target) ||
      kv.get("state") !== undefined
    )
      return conflict();
    yield* verifyPilot(bindings.STORE, source.instruction.original).pipe(
      Effect.mapError(conflict),
    );
    // Fence the pilot first. A lost comparison leaves it authoritative and
    // a lost reply can resume with this exact marker after a restart.
    if (pilot.text !== marker(source)) {
      if (pilot.version !== source.version || pilot.etag !== source.etag)
        return conflict();
      yield* recheck;
      const saved = yield* Effect.tryPromise({
        try: () =>
          bindings.STORE.put(key, marker(source), {
            onlyIf: { etagMatches: source.etag },
          }),
        catch: conflict,
      });
      if (!saved) return conflict();
    }
    yield* recheck;
    return yield* Effect.try({
      try: () =>
        storage.transactionSync(() => {
          if (!handover(kv, source.instruction).ok) throw conflict();
          kv.put("applied", target);
          const result = handover(kv, instruction);
          if (!result.ok) throw conflict();
          return result;
        }),
      catch: conflict,
    });
  }
  if (!before || !Schema.is(Target)(applied) || !exact(applied, target))
    return conflict();
  const candidate = idlePointer(kv, scope);
  if (!candidate) return conflict();
  yield* verifyPilot(bindings.STORE, candidate).pipe(Effect.mapError(conflict));
  const paused = pilot.text === marker(source);
  if (instruction._tag !== "Restore" && !paused) return conflict();
  if (instruction._tag === "Restore" && !paused && before.writer !== "pilot")
    return conflict();

  // Close the SQLite gate first. On interruption the same instruction can
  // finish the conditional write, with both sides refusing new releases.
  yield* recheck;
  const response = storage.transactionSync(() => {
    const latest = idlePointer(kv, scope);
    const serving = kv.get("applied");
    if (
      !latest ||
      !samePointer(latest, candidate) ||
      !Schema.is(Target)(serving) ||
      !exact(serving, target)
    )
      return conflict();
    return handover(kv, instruction);
  });
  if (!response.ok || instruction._tag !== "Restore") return response;
  const after = currentHandover(kv);
  if (!after || after.epoch !== instruction.epoch + 1) return conflict();
  // Import accepts canonical pilot bytes. A trailing newline on restoration
  // also fences delayed ETag writes when no promotion occurred.
  const desired = (yield* encodePointer(after.pointer)) + "\n";
  if (pilot.text === desired) return response;
  if (!paused) return conflict();
  yield* recheck;
  const saved = yield* Effect.tryPromise({
    try: () =>
      bindings.STORE.put(key, desired, { onlyIf: { etagMatches: pilot.etag } }),
    catch: conflict,
  });
  return saved ? response : conflict();
});
