import { expect, test } from "bun:test";

import { Clock, Effect } from "effect";

import { drill, pause } from "./approval-site-fixture.ts";
import { expectStaged } from "./pilot-fixture.ts";
import { agent, human, scope } from "./signed-fixture.ts";

const service = "service:inspect.access";
const origin = "https://pilot.example.test";

test(
  "one service can only inspect the pinned Import across restart",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const pin = yield* site.stage(site.importOrder, null);
        const starts = (yield* Clock.currentTimeMillis) - 1000;
        const window = {
          kind: "InspectImport",
          scope,
          order: pin,
          service,
          issuer: keys.issuer,
          audience: keys.audience,
          starts,
          expires: starts + 600_000,
        };
        const install = (value: object) => site.put(scope + "/rules", value);
        const read = site.readImport(service, pin);
        expect((yield* read).status).toBe(403);
        yield* install(window);
        const before = yield* site.snapshot;
        yield* expectStaged(yield* read, false);
        for (const who of [human, agent, "service:other.access"])
          expect((yield* site.readImport(who, pin)).status).toBe(403);
        expect((yield* site.readImport(service, "0".repeat(64))).status).toBe(
          403,
        );
        expect((yield* site.readImport(service, pin, "{}")).status).toBe(400);
        for (const who of [human, service]) {
          expect((yield* site.submit(who, pin)).status).toBe(403);
          expect((yield* site.approve(pin, who)).status).toBe(403);
        }
        expect(yield* site.snapshot).toEqual(before);
        for (const fault of ["refresh-import-order", "refresh-import-window"]) {
          yield* site.put(scope + "/approval-fault", fault);
          expect((yield* read).status).toBe(403);
          yield* expectStaged(yield* read, false);
        }
        yield* site.time(window.expires);
        expect((yield* read).status).toBe(403);
        for (const change of [
          { expires: starts + 600_001 },
          { expires: starts + 1 },
          { starts: starts + 100_000 },
          { scope: "example/other/production" },
          { service: human },
          { audience: "b".repeat(64) },
          { ...site.staffed },
          { extra: 1 },
        ]) {
          yield* install({ ...window, ...change });
          expect((yield* read).status).toBe(403);
        }
        yield* install(window);
        const other = yield* site.stage(pause, null);
        expect((yield* read).status).toBe(409);
        yield* install({ ...window, order: other });
        expect((yield* site.readImport(service, other)).status).toBe(403);
        yield* site.configure(site.staffed);
        yield* site.importPilot;
        expect(yield* site.stage(site.importOrder, null)).toBe(pin);
        yield* install(window);
        const saved = yield* site.snapshot;
        yield* host.restartWithRelay({
          channel: "import-status",
          origin,
          orderDigest: pin,
        });
        const inspect = host.operatorRequest(
          origin + "/p/coordinator-import-status",
          {
            "Cf-Access-Jwt-Assertion": yield* keys.token(service),
            "Content-Length": "0",
            "X-Laranja-Order": pin,
          },
        );
        yield* expectStaged(yield* inspect, true);
        expect(yield* site.snapshot).toEqual(saved);
        yield* site.configure(site.staffed);
        expect((yield* inspect).status).toBe(503);
        yield* expectStaged(yield* site.readImport(human, pin), true);
      }),
    ),
  30000,
);
