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
const encodePointer = Schema.encodeEffect(Schema.fromJsonString(State));
const decodeOrder = Schema.decodeEffect(Schema.fromJsonString(Order), {
  onExcessProperty: "error",
});
const key = "release";
const backup = "migration:source";
const Source = Schema.Struct({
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
  if (bindings.HANDOVER === undefined && currentHandover(kv) === null) return;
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
    return storage.transactionSync(() => {
      const response = handover(kv, instruction);
      if (before === null && response.ok) {
        kv.put("applied", target);
        kv.put(
          backup,
          Source.make({ etag: pilot.etag, version: pilot.version }),
        );
      }
      return response;
    });
  }
  const source = readSource(kv);
  if (
    !source ||
    !before ||
    !Schema.is(Target)(applied) ||
    !exact(applied, target)
  )
    return conflict();
  const candidate = idlePointer(kv, scope);
  if (!candidate) return conflict();
  yield* verifyPilot(bindings.STORE, candidate).pipe(Effect.mapError(conflict));
  const fence = marker(source);
  const paused = pilot.text === fence;
  if (
    instruction._tag === "Pause" &&
    !paused &&
    (pilot.version !== source.version || pilot.etag !== source.etag)
  )
    return conflict();
  if (instruction._tag === "Activate" && !paused) return conflict();
  if (instruction._tag === "Restore" && !paused && before.writer !== "pilot")
    return conflict();

  // Close the SQLite gate first. On interruption the same instruction can
  // finish the conditional write, with both sides refusing new releases.
  yield* recheck;
  const response = storage.transactionSync(() => handover(kv, instruction));
  if (!response.ok || instruction._tag === "Activate") return response;
  const after = currentHandover(kv);
  if (!after || after.epoch !== instruction.epoch + 1) return conflict();
  // Import accepts canonical pilot bytes. A trailing newline on restoration
  // also fences delayed ETag writes when no promotion occurred.
  const desired =
    instruction._tag === "Pause"
      ? fence
      : (yield* encodePointer(after.pointer)) + "\n";
  if (pilot.text === desired) return response;
  if (instruction._tag === "Restore" && !paused) return conflict();
  yield* recheck;
  const saved = yield* Effect.tryPromise({
    try: () =>
      bindings.STORE.put(key, desired, { onlyIf: { etagMatches: pilot.etag } }),
    catch: conflict,
  });
  return saved ? response : conflict();
});
