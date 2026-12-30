import type { DatabaseSync } from "node:sqlite";

import { Clock, Effect, Option, Schema } from "effect";

import { Policy } from "../../src/hosts/access.ts";
import { ManagedTestHistory } from "../../src/hosts/managed-run-contract.ts";
import type { PipelineReader } from "../../src/hosts/project-route.ts";
import { ChangeScope } from "../../src/preview-plan/index.ts";
import {
  PipelineBinding,
  checkedPipeline,
  consistentPipeline,
  sessionPermits,
} from "./managed-pipeline.ts";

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
  host: Parameters<typeof checkedPipeline>[1],
): PipelineReader {
  return (actor, request, currentPolicy, clock, authorized) => {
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
    if (Option.isNone(saved) || !consistentPipeline(saved.value)) return;
    const { destination, policy: expected } = saved.value;
    if (
      destination.origin !== endpoint ||
      !sameScope(scope, destination.pin.scope) ||
      expected.issuer !== actor.issuer ||
      expected.audience !== actor.audience
    )
      return;
    let allowed = () => true;
    const permitted = () =>
      authorized() &&
      sessionPermits(host) &&
      request.headers.get("Cf-Access-Jwt-Assertion") === token &&
      !request.signal.aborted &&
      Option.exists(policy(currentPolicy()), (live) =>
        samePolicy(expected, live),
      ) &&
      host.permitted(actor.principal, destination) === true &&
      host.canDiscloseHistory(actor.principal, destination) === true &&
      Option.exists(binding(host.current()), (live) =>
        sameBinding(saved.value, live),
      );
    const current = () => {
      if (!permitted() || !allowed()) return false;
      // The gateway samples the same session and clock after the grant
      // checks. A thrown sample must also invalidate later discovery.
      return sessionPermits(host) && authorized() && !request.signal.aborted;
    };
    if (!current()) return;
    const read = Effect.gen(function* () {
      if (!current()) return yield* Effect.fail(denied());
      const query = new Request(endpoint + "/pipeline", {
        headers: { "Cf-Access-Jwt-Assertion": token },
        signal: request.signal,
      });
      const result = yield* Effect.result(
        checkedPipeline(
          db,
          {
            current: () =>
              Option.exists(binding(host.current()), (live) =>
                sameBinding(saved.value, live),
              )
                ? saved.value
                : undefined,
            reader: (who) => host.reader(who),
            verify: (...args) =>
              Effect.suspend(() =>
                current() ? host.verify(...args) : Effect.fail(denied()),
              ),
            canDiscloseHistory: (who, destination) =>
              host.canDiscloseHistory(who, destination),
            sessionCurrent: () => sessionPermits(host) && authorized(),
            permitted: (who, destination) =>
              who === actor.principal &&
              permitted() &&
              host.permitted(who, destination) &&
              authorized(),
          },
          query,
        ).pipe(
          Effect.provideService(Clock.Clock, clock),
          Effect.flatMap(({ response, current }) => {
            allowed = current;
            return Effect.tryPromise({
              try: () => response.json(),
              catch: denied,
            });
          }),
          Effect.flatMap((data) =>
            Schema.decodeUnknownEffect(ManagedTestHistory)(data, strict),
          ),
        ),
      );
      if (!current() || result._tag === "Failure")
        return yield* Effect.fail(denied());
      return result.success;
    }).pipe(Effect.catchDefect(() => Effect.fail(denied())));
    return { read, current };
  };
}
