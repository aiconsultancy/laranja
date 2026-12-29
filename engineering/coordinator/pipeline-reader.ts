import type { DatabaseSync } from "node:sqlite";

import { Clock, Effect, Option, Schema } from "effect";

import { Policy } from "../../src/hosts/access.ts";
import type { PipelineReader } from "../../src/hosts/gateway.ts";
import { ManagedTestHistory } from "../../src/hosts/managed-run-contract.ts";
import { ChangeScope } from "../../src/preview-plan/index.ts";
import { PipelineBinding, readPipeline } from "./managed-pipeline.ts";

const strict = { onExcessProperty: "error" } as const;
const binding = Schema.decodeUnknownOption(PipelineBinding, strict);
const policy = Schema.decodeOption(Schema.fromJsonString(Policy), strict);
const samePolicy = Schema.toEquivalence(Policy);
const sameBinding = Schema.toEquivalence(PipelineBinding);
const sameScope = Schema.toEquivalence(ChangeScope);
const denied = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });

// In-process only. The gateway and the reader share the tracked verifier.
// Keep the original assertion inside this host. Never forward a client URL,
// cookie, body or arbitrary headers to a selected service.
export function pipelineReader(
  db: DatabaseSync,
  host: Parameters<typeof readPipeline>[1],
): PipelineReader {
  return (actor, request, currentPolicy) => {
    const endpoint = actor.requestOrigin;
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (
      !token ||
      !actor.allowed("read") ||
      !actor.changeScope ||
      request.method !== "POST" ||
      (request.url !== endpoint + "/p/project" &&
        request.url !== endpoint + "/p/mcp")
    )
      return;
    const scope = actor.changeScope;
    const saved = binding(host.current());
    if (Option.isNone(saved)) return;
    const { destination, policy: expected } = saved.value;
    if (
      destination.origin !== endpoint ||
      !sameScope(scope, destination.pin.scope) ||
      expected.issuer !== actor.issuer ||
      expected.audience !== actor.audience
    )
      return;
    const permitted = () =>
      !request.signal.aborted &&
      Option.exists(policy(currentPolicy()), (live) =>
        samePolicy(expected, live),
      ) &&
      host.permitted(actor.principal, destination) === true &&
      host.canDiscloseHistory(actor.principal, destination) === true &&
      Option.exists(binding(host.current()), (live) =>
        sameBinding(saved.value, live),
      );
    if (!permitted()) return;
    return Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const start = clock.currentTimeMillisUnsafe();
      if (!permitted() || !actor.sessionActiveAt(start))
        return yield* Effect.fail(denied());
      const query = new Request(endpoint + "/pipeline", {
        headers: { "Cf-Access-Jwt-Assertion": token },
        signal: request.signal,
      });
      const result = yield* Effect.result(
        readPipeline(db, host, query).pipe(
          Effect.flatMap((response) =>
            Effect.tryPromise(() => response.json()),
          ),
          Effect.flatMap((data) =>
            Schema.decodeUnknownEffect(ManagedTestHistory)(data, strict),
          ),
        ),
      );
      if (!permitted()) return yield* Effect.fail(denied());
      const now = clock.currentTimeMillisUnsafe();
      if (
        now < start ||
        !actor.sessionActiveAt(now) ||
        result._tag === "Failure"
      )
        return yield* Effect.fail(denied());
      return result.success;
    }).pipe(Effect.catchDefect(() => Effect.fail(denied())));
  };
}
