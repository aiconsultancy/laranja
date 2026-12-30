import { expect, test } from "bun:test";

import { Clock, Effect } from "effect";

import { recoveryReader } from "../src/hosts/environment-contract.ts";
import { gatewayHandler } from "../src/hosts/gateway.ts";
import { PipelineDeadline, projectCommand } from "../src/hosts/project-cli.ts";
import { environmentSite } from "./environment-client-fixture.ts";
import { encode, get, list } from "./environment-stdio-client.ts";
import { heldGateway, heldWindow } from "./held-gateway-fixture.ts";
import { owner, trackedAccess } from "./site-fixture.ts";

const origin = "https://example.org";
test("a held session never selects an installed Pipeline reader", () =>
  Effect.gen(function* () {
    const { bindings } = environmentSite();
    const window = heldWindow(yield* Clock.Clock);
    Object.assign(bindings, { [recoveryReader]: window });
    let selected = 0;
    let reads = 0;
    const handle = gatewayHandler(trackedAccess, undefined, () => {
      selected++;
      return undefined;
    });
    bindings.ENVIRONMENTS = {
      getByName: () => ({
        async fetch() {
          reads++;
          return Response.json(heldGateway, {
            headers: { "Cache-Control": "no-store" },
          });
        },
      }),
    };
    const call = (frame: unknown) =>
      handle(
        new Request(origin + "/p/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Cf-Access-Jwt-Assertion": owner,
          },
          body: encode(frame),
        }),
        bindings,
      ).pipe(
        Effect.flatMap((response) => Effect.promise(() => response.json())),
      );
    expect(yield* call(list)).toMatchObject({
      result: { tools: [{ name: "get_environment" }] },
    });
    expect(yield* call(get)).toMatchObject({
      result: { structuredContent: heldGateway },
    });
    expect(window.active()).toBe(true);
    expect(
      yield* call({ ...get, params: { name: "get_pipeline", arguments: {} } }),
    ).toHaveProperty("error");
    expect(window.active()).toBe(false);
    expect(reads).toBe(1);
    expect(selected).toBe(0);
  }).pipe(Effect.runPromise));

test("an in-process Pipeline handoff cannot enter held authorization", () =>
  Effect.gen(function* () {
    const { bindings, inputs } = environmentSite();
    const window = heldWindow(yield* Clock.Clock);
    Object.assign(bindings, { [recoveryReader]: window });
    let authorizations = 0;
    const handle = gatewayHandler(
      (...args) => {
        authorizations++;
        return trackedAccess(...args);
      },
      undefined,
      () => undefined,
    );
    const read = projectCommand(["pipeline", "get", "--json"], {
      pipeline: {
        deadline: PipelineDeadline.make(
          (yield* Clock.monotonicTimeNanos) + 60_000_000_000n,
        ),
        identity: () => ({ origin, assertion: owner }),
        post: (input) => handle(input, bindings),
      },
    });
    expect((yield* Effect.flip(read)).phase).toBe("access");
    expect(window.active()).toBe(false);
    expect(authorizations).toBe(0);
    expect(inputs).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));
