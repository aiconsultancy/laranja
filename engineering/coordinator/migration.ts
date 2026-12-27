import type {
  DurableObjectState,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Option, Schema, Stream } from "effect";

import {
  encodeFence,
  fenceMaxSize,
  Principal,
  State,
} from "../../src/release/index.ts";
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
import { sha256, verifyPilot } from "./proof.ts";
import { type Bindings, confirmed } from "./worker.ts";

export interface TrustedBindings extends Bindings {
  CONTROL: R2Bucket;
  HANDOVER?: string;
}

const Order = Schema.Struct({
  operator: Principal,
  instruction: HandoverInstruction,
  target: Target,
});
const OrderPin = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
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
const maxPilotPointerSize = 64 * 1024;
const Source = Schema.Struct({
  instruction: HandoverInstruction.cases.Import,
  target: Target,
  etag: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
});
const sameSource = Schema.toEquivalence(Source);
const decodeSource = Schema.decodeUnknownOption(Source, {
  onExcessProperty: "error",
});
const readSource = (kv: SyncKvStorage) =>
  Option.getOrUndefined(decodeSource(kv.get(backup)));
const marker = (source: typeof Source.Type) =>
  encodeFence(source.version, source.instruction.original).pipe(
    Effect.mapError(conflict),
  );

const readPilot = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  maxSize = maxPilotPointerSize,
) {
  const item = yield* Effect.tryPromise({
    try: () => bucket.get(key),
    catch: conflict,
  });
  if (!item || item.size <= 0 || item.size > maxSize)
    return yield* Effect.fail(conflict());
  const bytes = yield* Effect.tryPromise({
    try: () => item.arrayBuffer(),
    catch: conflict,
  });
  if (bytes.byteLength !== item.size) return yield* Effect.fail(conflict());
  // Keep a BOM visible and reject invalid UTF-8 so text equality compares
  // the exact canonical bytes in R2.
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: conflict,
  });
  return { text, etag: item.etag, version: item.version };
});

// The pilot write path requires an ordinary State. Its serving path can read
// the imported snapshot from this marker while the writer remains fenced.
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
  ) {
    // A fresh environment requires exclusive ownership. A pilot pointer, even
    // an empty one, requires the existing handover protocol instead.
    const pilot = yield* Effect.tryPromise({
      try: () => bindings.STORE.head(key),
      catch: conflict,
    });
    if (pilot) return yield* Effect.fail(conflict());
    return;
  }
  const epoch = Schema.decodeUnknownOption(Schema.fromJsonString(Epoch))(
    request.headers.get("X-Laranja-Epoch"),
  );
  const source = readSource(kv);
  if (
    bindings.HANDOVER !== scope ||
    !source ||
    Option.isNone(epoch) ||
    !permits(kv, { scope, epoch: epoch.value, writer: "coordinator" })
  )
    return yield* Effect.fail(conflict());
  const expected = yield* marker(source);
  if ((yield* readPilot(bindings.STORE, fenceMaxSize)).text !== expected)
    return yield* Effect.fail(conflict());
});

const checkedOrder = Effect.fnUntraced(function* (
  { id }: Pick<DurableObjectState, "id">,
  bindings: TrustedBindings,
  request: Request,
) {
  const scope = bindings.HANDOVER;
  if (!Schema.is(Scope)(scope) || scope !== id.name)
    return yield* Effect.fail(deny());
  const pin = request.headers.get("X-Laranja-Order");
  if (!Schema.is(OrderPin)(pin)) return yield* Effect.fail(deny());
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
    return yield* Effect.fail(deny());
  // Require the nominated human and the existing direct production admin grant.
  const session = yield* authorize(bindings.CONTROL, request, {
    action: "Cancel",
    target,
  });
  if (session.principal !== operator) return yield* Effect.fail(deny());
  const orderPin = yield* sha256(record.text).pipe(Effect.mapError(conflict));
  if (pin !== orderPin) return yield* Effect.fail(conflict());
  const recheck = Effect.gen(function* () {
    if (
      (yield* controlRecord(bindings.CONTROL, orderKey)).version !==
      record.version
    )
      return yield* Effect.fail(conflict());
    yield* current(bindings.CONTROL, session);
  });
  return { scope, instruction, target, recheck };
});

const verifiedSource = Effect.fnUntraced(function* (
  kv: Pick<SyncKvStorage, "get">,
  store: R2Bucket,
  pilot: Effect.Success<ReturnType<typeof readPilot>>,
  instruction: typeof HandoverInstruction.cases.Import.Type,
  target: typeof Target.Type,
) {
  const { original } = instruction;
  if (
    currentHandover(kv) !== null ||
    kv.get("state") !== undefined ||
    !samePointer(original, instruction.expected) ||
    original.current === null ||
    target.generation !== Generation.make(original.generation) ||
    target.plan.release !== ReleaseId.make(original.current) ||
    target.plan.evidence !== original.currentEvidence ||
    pilot.text !== (yield* encodePointer(original))
  )
    return yield* Effect.fail(conflict());
  const source = Source.make({
    instruction,
    target,
    etag: pilot.etag,
    version: pilot.version,
  });
  yield* marker(source);
  yield* verifyPilot(store, original).pipe(Effect.mapError(conflict));
  return source;
});

export const importStatus = Effect.fnUntraced(function* (
  ctx: Pick<DurableObjectState, "id"> & {
    readonly storage: { readonly kv: Pick<SyncKvStorage, "get"> };
  },
  bindings: TrustedBindings,
  request: Request,
) {
  const { instruction, target, recheck } = yield* checkedOrder(
    ctx,
    bindings,
    request,
  );
  if (instruction._tag !== "Import") return conflict();
  const { body } = request;
  if (body !== null) {
    // Workerd can expose an empty POST as a stream. Read at most one data
    // chunk. Bound the wait because TrustedHost serialises all operations.
    const first = yield* Stream.fromReadableStream({
      evaluate: () => body,
      onError: () => deny(400),
    }).pipe(
      Stream.filter((chunk) => chunk.byteLength > 0),
      Stream.runHead,
      Effect.timeout("1 second"),
      Effect.mapError(() => deny(400)),
    );
    if (Option.isSome(first)) return deny(400);
  }
  const { kv } = ctx.storage;
  const pilot = yield* readPilot(bindings.STORE);
  if (!(yield* confirmed(bindings, target))) return conflict();
  const source = yield* verifiedSource(
    kv,
    bindings.STORE,
    pilot,
    instruction,
    target,
  );
  const saved = kv.get(backup);
  if (saved !== undefined) {
    const staged = decodeSource(saved);
    if (Option.isNone(staged) || !sameSource(source, staged.value))
      return conflict();
  }
  const latest = yield* readPilot(bindings.STORE);
  if (latest.version !== pilot.version || latest.etag !== pilot.etag)
    return conflict();
  yield* recheck;
  return Response.json(
    { staged: saved !== undefined },
    { headers: { "Cache-Control": "no-store" } },
  );
});

export const migrate = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
) {
  const { storage } = ctx;
  const { kv } = storage;
  const { scope, instruction, target, recheck } = yield* checkedOrder(
    ctx,
    bindings,
    request,
  );
  const pilot = yield* readPilot(bindings.STORE);
  if (!(yield* confirmed(bindings, target))) return conflict();
  if (instruction._tag === "Import") {
    const source = yield* verifiedSource(
      kv,
      bindings.STORE,
      pilot,
      instruction,
      target,
    );
    yield* recheck;
    // Import is a comparison, never a grant. A newer pilot snapshot can
    // replace this staged input until its exact version has been fenced.
    kv.put(backup, source);
    return Response.json(
      { writer: "pilot", epoch: 1, pointer: instruction.original },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const before = currentHandover(kv);
  const applied = kv.get("applied");
  const source = readSource(kv);
  if (!source) return conflict();
  const expectedMarker = yield* marker(source);
  const paused = pilot.text === expectedMarker;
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
    if (!paused) {
      if (pilot.version !== source.version || pilot.etag !== source.etag)
        return conflict();
      yield* recheck;
      const saved = yield* Effect.tryPromise({
        try: () =>
          bindings.STORE.put(key, expectedMarker, {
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
          kv.delete("appliedAt");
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
