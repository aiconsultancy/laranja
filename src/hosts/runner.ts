import { Clock, DateTime, Effect, Schema } from "effect";

import { Revision } from "../preview-plan/index.ts";
import { Principal } from "./access.ts";
import type { Store } from "./store.ts";

export const CliDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("CliDigest"));
export const UpdateId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{32}$/),
).pipe(Schema.brand("RunnerUpdateId"));
const offer = {
  id: UpdateId,
  head: Revision,
  current: CliDigest,
  candidate: CliDigest,
  expires: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.brand("RunnerDeadline"),
  ),
};
const outcome = Schema.Literals(["activated", "restored", "failed"]);
const status = Schema.Union([
  Schema.Struct({ ...offer, phase: Schema.Literals(["staged", "expired"]) }),
  Schema.Struct({
    ...offer,
    phase: Schema.Union([Schema.Literal("requested"), outcome]),
    requestedBy: Principal,
  }),
]);
export const RunnerStatus = Schema.NullOr(status);
export const RunnerCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("stage"), ...offer }),
  Schema.Struct({ action: Schema.Literal("request"), id: UpdateId }),
  Schema.Struct({ action: Schema.Literal("expire"), id: UpdateId }),
  Schema.Struct({ action: outcome, id: UpdateId }),
]);
const key = "runner/update-v1";
const reject = (code: number) =>
  new Response(null, {
    status: code,
    headers: { "Cache-Control": "no-store" },
  });
const unavailable = () => reject(503);
function invalidOffer(
  command: Extract<typeof RunnerCommand.Type, { action: "stage" }>,
  prior: typeof RunnerStatus.Type,
  time: DateTime.Utc,
) {
  const now = time.epochMilliseconds;
  return (
    command.expires <= now ||
    command.expires > now + 86400000 ||
    command.current === command.candidate ||
    prior?.id === command.id ||
    (prior &&
      (prior.phase === "requested" || prior.phase === "staged") &&
      prior.expires > now)
  );
}
function permitted(
  command: typeof RunnerCommand.Type | undefined,
  controller: boolean,
  operator: boolean,
) {
  if (!command) return controller || operator;
  return command.action === "request" ? operator : controller;
}
const expire = Effect.fn("runner.expire")(function* (
  prior: typeof status.Type,
) {
  if (prior.expires <= (yield* Clock.currentTimeMillis)) {
    if (prior.phase === "staged")
      return status.make({ ...prior, phase: "expired" });
    if (prior.phase === "requested")
      return status.make({ ...prior, phase: "failed" });
  }
  return yield* Effect.fail(reject(409));
});
const readRunnerRecord = Effect.fn("runner.record")(function* (store: Store) {
  const item = yield* Effect.tryPromise({
    try: () => store.get(key),
    catch: unavailable,
  });
  const prior = item
    ? yield* Schema.decodeEffect(Schema.fromJsonString(status))(
        yield* Effect.tryPromise({
          try: () => item.text(),
          catch: unavailable,
        }),
        { onExcessProperty: "error" },
      ).pipe(Effect.mapError(unavailable))
    : null;
  const onlyIf = item
    ? { etagMatches: item.etag }
    : ({ etagDoesNotMatch: "*" } as const);
  return { onlyIf, prior };
});

// The environment coordinator authenticates the reader before this lookup.
export const readRunnerStatus = (store: Store) =>
  readRunnerRecord(store).pipe(Effect.map(({ prior }) => prior));
type RunnerPreflight = (
  id: typeof UpdateId.Type,
) => Effect.Effect<void, Response>;

const checkRequest = Effect.fnUntraced(function* (
  next: typeof status.Type,
  preflight: RunnerPreflight,
) {
  yield* preflight(next.id);
  if (next.expires <= (yield* Clock.currentTimeMillis))
    return yield* Effect.fail(reject(409));
});

export const runnerControl = Effect.fn("runner.control")(function* (
  store: Store,
  actor: {
    readonly principal: typeof Principal.Type;
    readonly controller: boolean;
    readonly operator: boolean;
  },
  command?: typeof RunnerCommand.Type,
  preflight?: RunnerPreflight,
) {
  if (!permitted(command, actor.controller, actor.operator))
    return yield* Effect.fail(reject(403));
  const { onlyIf, prior } = yield* readRunnerRecord(store);
  if (!command) return prior;
  const now = yield* Clock.currentTimeMillis;
  const stale = () => Effect.fail(reject(409));
  let next: typeof status.Type;
  if (command.action === "stage") {
    if (invalidOffer(command, prior, DateTime.makeUnsafe(now)))
      return yield* stale();
    const { head, id, current, candidate, expires } = command;
    next = { phase: "staged", head, id, current, candidate, expires };
  } else {
    if (!prior || prior.id !== command.id) return yield* stale();
    if (command.action === "expire") {
      next = yield* expire(prior);
    } else if (command.action === "request") {
      if (prior.phase !== "staged" || prior.expires <= now)
        return yield* stale();
      next = { ...prior, phase: "requested", requestedBy: actor.principal };
    } else {
      if (prior.phase !== "requested") return yield* stale();
      next = { ...prior, phase: command.action };
    }
  }
  const value = yield* Schema.encodeEffect(Schema.fromJsonString(status))(
    next,
  ).pipe(Effect.mapError(unavailable));
  if (preflight && command.action === "request")
    yield* checkRequest(next, preflight);
  const saved = yield* Effect.tryPromise({
    try: () => store.put(key, value, { onlyIf }),
    catch: unavailable,
  });
  if (!saved) return yield* stale();
  return next;
});
export const runnerRoute = Effect.fn("runner.route")(function* (
  request: Request,
  store: Store,
  actor: Parameters<typeof runnerControl>[1],
  preflight?: RunnerPreflight,
) {
  const json = (value: unknown) =>
    Response.json(value, {
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  if (request.method === "GET") return json(yield* runnerControl(store, actor));
  if (request.method !== "POST") return reject(405);
  const form =
    request.headers.get("content-type") === "application/x-www-form-urlencoded";
  if (
    form
      ? request.headers.get("origin") !== new URL(request.url).origin ||
        request.headers.get("sec-fetch-site") !== "same-origin"
      : request.headers.get("X-Laranja-Command") !== "1" ||
        request.headers.get("content-type")?.split(";")[0] !==
          "application/json"
  )
    return reject(403);
  const size = Number(request.headers.get("content-length"));
  if (!Number.isInteger(size) || size <= 0 || size > 2048) return reject(413);
  const body = yield* Effect.tryPromise({
    try: () => request.text(),
    catch: () => reject(400),
  });
  const parsed = Schema.decodeOption(Schema.fromJsonString(RunnerCommand))(
    body,
    { onExcessProperty: "error" },
  );
  if (form) {
    const params = new URLSearchParams(body);
    const id = Schema.decodeUnknownOption(UpdateId)(params.get("id"));
    if (id._tag === "None" || params.size !== 1) return reject(400);
    yield* runnerControl(
      store,
      actor,
      { action: "request", id: id.value },
      preflight,
    );
    return new Response(null, {
      status: 303,
      headers: { Location: "/p/", "Cache-Control": "no-store" },
    });
  }
  if (parsed._tag === "None") return reject(400);
  return json(yield* runnerControl(store, actor, parsed.value, preflight));
});
