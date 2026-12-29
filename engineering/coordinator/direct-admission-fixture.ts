import { Clock, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { commandBody } from "../../src/hosts/gateway-input.ts";
import { initialState } from "../../src/release/index.ts";
import { controlRecord, deny, Report } from "./authority.ts";
import {
  admitDirect,
  directHold,
  currentFolder,
  installFolder,
  retainedFolder,
  revisionKey,
} from "./direct-admission.ts";
import { DirectExecution, executeDirect } from "./direct-execution.ts";
import { observeDirect } from "./direct-observation.ts";
import { DirectIntent, DirectRegistration } from "./direct-reservation.ts";
import { directView } from "./direct-view.ts";
import { Scope } from "./environment.ts";
import { recoveryHoldKey } from "./host.ts";
import { journalKey } from "./journal.ts";
import { TrustedHost as Host } from "./trusted.ts";
import { seed } from "./worker.ts";

// Only the isolated Workerd harness can reach this stub. CONTROL transports
// synthetic installation data and faults. The SQLite copy alone is current.
const strict = { onExcessProperty: "error" } as const;
const fault = Schema.TaggedUnion({
  Replace: { registration: DirectRegistration },
  Hold: {},
  Damage: {
    key: Schema.Literals([
      "order:2",
      "order:9",
      "admit:other",
      "Approve:other",
      "Cancel:other",
      "Start:other",
      "Observe:other",
      "Approve:ship",
      "count",
      "state",
      "original",
      "appliedAt",
      "applied",
      "pending",
      "refresh:other",
      "handover:receipt:1",
      "recovery:reconcile:other",
      retainedFolder,
    ]),
  },
  Advance: { until: Schema.Natural },
});
const fixture = Schema.Struct({
  registration: DirectRegistration,
  beforeAdmission: Schema.optionalKey(fault),
});
const injection = "fixture:before-admission";
const codec = Schema.fromJsonString(
  Schema.Union([DirectIntent, DirectExecution, Report]),
);
const failed = () => deny(400);

const run = Effect.fnUntraced(function* (host: Host, request: Request) {
  const { ctx, bindings } = host;
  const { storage } = ctx;
  const { kv } = storage;
  const scope = Schema.decodeUnknownOption(Scope)(ctx.id.name);
  if (Option.isNone(scope)) return deny();
  if (
    request.url === "https://fixture.invalid/inspect" &&
    request.method === "GET"
  ) {
    const row = (n: number) => {
      const key = kv.get("order:" + n);
      return typeof key === "string" ? kv.get(key) : undefined;
    };
    return Response.json({
      current: kv.get(currentFolder),
      retained: kv.get(retainedFolder),
      state: kv.get("state"),
      count: kv.get("count"),
      request: row(1),
      approval: row(2),
      dispatch: kv.get("dispatch"),
      applied: kv.get("applied"),
      pending: kv.get("pending"),
      appliedAt: kv.get("appliedAt"),
      held:
        kv.get(recoveryHoldKey) !== undefined ||
        kv.get(directHold) !== undefined,
    });
  }
  if (
    request.method === "GET" &&
    request.url === "https://fixture.invalid/snapshot"
  )
    return Response.json(Array.from(kv.list({})));
  if (request.method !== "POST") return deny(405);
  if (request.url === "https://fixture.invalid/journal-fault") {
    kv.put("fixture:journal-fault", kv.get("fixture:journal-fault") !== true);
    return new Response(null);
  }
  const missing = [
    "applied",
    "count",
    "original",
    "state",
    "dispatch",
    "order:1",
    "order:2",
    currentFolder,
    recoveryHoldKey,
    directHold,
    "admit:ship",
    "Approve:ship",
  ].find((key) => request.url === "https://fixture.invalid/drop/" + key);
  if (missing) return kv.delete(missing) ? new Response(null) : deny(409);
  const occupied = () => Array.from(kv.list({ limit: 1 })).length !== 0;
  if (
    request.url === "https://fixture.invalid/lose-current" ||
    request.url === "https://fixture.invalid/lose-retired"
  ) {
    const folder = yield* Schema.decodeUnknownEffect(DirectRegistration)(
      kv.get(request.url.endsWith("current") ? currentFolder : retainedFolder),
      strict,
    ).pipe(Effect.mapError(failed));
    return kv.delete(revisionKey(folder)) ? new Response(null) : deny(409);
  }
  if (request.url === "https://fixture.invalid/lose-reservation")
    return kv.delete(retainedFolder) ? new Response(null) : deny(409);
  if (request.url === "https://fixture.invalid/lose-prior") {
    const prior = Array.from(kv.list({ prefix: "direct:revision:" })).find(
      ([, value]) => value === false,
    );
    return prior && kv.delete(prior[0]) ? new Response(null) : deny(409);
  }
  if (request.url === "https://fixture.invalid/orphans")
    return storage.transactionSync(() => {
      if (occupied()) return deny(409);
      kv.put("count", 3);
      kv.put("dispatch", true);
      kv.put("applied", "prior");
      return new Response(null);
    });
  if (request.url === "https://fixture.invalid/install") {
    const staged = yield* controlRecord(
      bindings.CONTROL,
      scope.value + "/fixture",
    );
    const { registration, beforeAdmission } = yield* Schema.decodeEffect(
      Schema.fromJsonString(fixture),
    )(staged.text, strict).pipe(Effect.mapError(failed));
    if (registration.rules.scope !== scope.value) return deny();
    return storage.transactionSync(() => {
      if (kv.get(recoveryHoldKey) !== undefined) return deny(409);
      // Never let seed replace surviving decisions or pointer metadata.
      if (
        (kv.get("original") === undefined || kv.get("state") === undefined) &&
        occupied()
      )
        return deny(409);
      const initialized = seed(kv, scope.value, initialState, false);
      if (initialized.ok) {
        if (!installFolder(kv, registration, initialized.status === 201))
          return deny(409);
        kv.put(injection, beforeAdmission ?? null);
      }
      return initialized;
    });
  }
  if (request.url === "https://fixture.invalid/freeze") {
    storage.transactionSync(() => {
      kv.put(recoveryHoldKey, { frozen: true });
      kv.put(directHold, true);
    });
    return new Response(null);
  }
  const interruption = ["manifest", "pointer", "provider", "none"].find(
    (point) => request.url === "https://fixture.invalid/stop/" + point,
  );
  if (interruption) {
    if (interruption === "none") kv.delete("fixture:stop");
    else kv.put("fixture:stop", interruption);
    return new Response(null);
  }
  if (
    request.url === "https://fixture.invalid/late" ||
    request.url === "https://fixture.invalid/late-auth" ||
    request.url === "https://fixture.invalid/late-return" ||
    request.url === "https://fixture.invalid/late-staged" ||
    request.url === "https://fixture.invalid/late-commit"
  ) {
    const at = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.Natural),
    )(
      yield* Effect.tryPromise({ try: () => request.text(), catch: failed }),
    ).pipe(Effect.mapError(failed));
    kv.put(
      request.url.endsWith("-return")
        ? "fixture:return"
        : request.url.endsWith("-staged")
          ? "fixture:staged"
          : request.url.endsWith("-commit")
            ? "fixture:commit"
            : request.url.endsWith("-auth")
              ? "fixture:auth"
              : "fixture:at",
      at,
    );
    return new Response(null);
  }
  const url = new URL(request.url);
  if (
    !["/_direct", "/_direct-run", "/_direct-observe", "/_direct-view"].includes(
      url.pathname,
    ) ||
    url.search
  )
    return deny(404);
  const raw = yield* commandBody(request, 4096);
  // The target grammar is ASCII. Refuse a stripped UTF-8 BOM too.
  if (raw.length !== Number(request.headers.get("content-length")))
    return failed();
  if (url.pathname === "/_direct-view") {
    if (raw !== "{}") return failed();
    const at = kv.get("fixture:at");
    if (typeof at !== "number")
      return yield* directView(ctx, bindings, request);
    const returned = kv.get("fixture:return");
    const fake = yield* TestClock.make();
    yield* fake.setTime(at);
    return yield* directView(
      ctx,
      bindings,
      request,
      typeof returned === "number" ? fake.setTime(returned) : Effect.void,
      kv.get("fixture:journal-fault") === true
        ? Effect.die("journal read failed")
        : Effect.void,
    ).pipe(Effect.provideService(Clock.Clock, fake));
  }
  const intent = yield* Schema.decodeEffect(codec)(raw, strict).pipe(
    Effect.mapError(failed),
  );
  if (
    (yield* Schema.encodeEffect(codec)(intent).pipe(
      Effect.mapError(failed),
    )) !== raw
  )
    return failed();

  if (Schema.is(DirectExecution)(intent) || Schema.is(Report)(intent)) {
    const observing = Schema.is(Report)(intent);
    if (url.pathname !== (observing ? "/_direct-observe" : "/_direct-run"))
      return failed();
    const stop = yield* Schema.decodeUnknownEffect(
      Schema.UndefinedOr(Schema.Literals(["manifest", "pointer", "provider"])),
    )(kv.get("fixture:stop")).pipe(Effect.mapError(failed));
    const commit = kv.get("fixture:commit");
    const at = kv.get("fixture:at");
    const clock = yield* Clock.Clock;
    const fake =
      typeof at === "number" || typeof commit === "number"
        ? yield* TestClock.make()
        : undefined;
    if (fake)
      yield* fake.setTime(
        typeof at === "number" ? at : clock.currentTimeMillisUnsafe(),
      );
    const source = fake ?? clock;
    const auth = kv.get("fixture:auth");
    const staged = kv.get("fixture:staged");
    const returned = kv.get("fixture:return");
    let stagedOnce = false;
    // The test can cross a deadline while staging or after the SQLite
    // callback. Neither fault affects the original authorization sample.
    const time: Clock.Clock =
      (typeof auth === "number" ||
        typeof staged === "number" ||
        typeof returned === "number") &&
      observing
        ? {
            currentTimeMillis:
              typeof auth === "number"
                ? Effect.succeed(auth)
                : source.currentTimeMillis,
            currentTimeMillisUnsafe: () => {
              if (
                kv.get(journalKey("Observe", intent.target.operation)) ===
                undefined
              )
                return source.currentTimeMillisUnsafe();
              if (stagedOnce && typeof returned === "number") return returned;
              stagedOnce = true;
              return typeof staged === "number"
                ? staged
                : source.currentTimeMillisUnsafe();
            },
            currentTimeNanos: source.currentTimeNanos,
            currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
            monotonicTimeNanos: source.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
            sleep: (duration) => source.sleep(duration),
          }
        : source;
    const beforeCommit =
      fake && typeof commit === "number" ? fake.setTime(commit) : Effect.void;
    const operation = Schema.is(Report)(intent)
      ? observeDirect(ctx, bindings, request, intent, beforeCommit)
      : executeDirect(ctx, bindings, request, intent, stop, beforeCommit);
    const response = yield* operation.pipe(
      Effect.provideService(Clock.Clock, time),
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (url.pathname !== "/_direct") return failed();
  const beforeAdmission = yield* Schema.decodeUnknownEffect(
    Schema.NullOr(fault),
  )(kv.get(injection), strict).pipe(Effect.mapError(failed));
  if (beforeAdmission?._tag === "Advance") {
    const clock = yield* TestClock.make();
    yield* clock.setTime(yield* Clock.currentTimeMillis);
    return yield* admitDirect(
      ctx,
      bindings,
      request,
      intent,
      clock.setTime(beforeAdmission.until),
    ).pipe(Effect.provideService(Clock.Clock, clock));
  }
  if (beforeAdmission?._tag === "Damage") {
    // Faults only exist during the synthetic request. Restore the injected
    // slot alone so any accidental admission remains visible to inspection.
    const { key } = beforeAdmission;
    const previous = kv.get(key);
    const damage = Effect.sync(() =>
      kv.put(
        key,
        key === "state"
          ? {
              _tag: "idle",
              staticScope: scope.value,
              generation: 1,
              live: null,
            }
          : "admit:other",
      ),
    );
    return yield* admitDirect(ctx, bindings, request, intent, damage).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (previous === undefined) kv.delete(key);
          else kv.put(key, previous);
        }),
      ),
    );
  }
  const change = Effect.suspend(() => {
    switch (beforeAdmission?._tag) {
      case "Replace":
        return beforeAdmission.registration.rules.scope === scope.value &&
          storage.transactionSync(() =>
            installFolder(kv, beforeAdmission.registration, false),
          )
          ? Effect.void
          : Effect.fail(deny(409));
      case "Hold":
        return Effect.sync(() =>
          storage.transactionSync(() => {
            kv.put(recoveryHoldKey, { damaged: true });
            kv.put(directHold, true);
          }),
        );
      case undefined:
        return Effect.void;
    }
  });
  return yield* admitDirect(ctx, bindings, request, intent, change);
});

export class TrustedHost extends Host {
  override fetch(request: Request) {
    // The test gateway gets the same private serving lookup as selected sites.
    // Forward no other method or path to the general coordinator.
    if (
      request.method === "POST" &&
      request.url === "https://coordinator.invalid/_serving"
    )
      return super.fetch(request);
    return this.ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(
        run(this, request).pipe(
          Effect.scoped,
          Effect.orElseSucceed((error) => error),
        ),
      ),
    );
  }
}
