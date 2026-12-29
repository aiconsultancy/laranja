import { expect, test } from "bun:test";

import { Effect } from "effect";

import {
  drill,
  pause,
  restorePaused,
  decodeRecord,
  execution,
} from "./approval-site-fixture.ts";
import { human, reviewer, scope } from "./signed-fixture.ts";

test(
  "the standalone signed receipt relay preserves checked Restore evidence and uncertain Import after restart",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const imported = yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const orderDigest = yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        yield* site.pinReceipt(restorePaused);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(scope + "/handover"));
        const origin = "https://pilot.example.test";
        const url = origin + "/p/coordinator-receipt";
        const open = host.restartWithRelay({
          channel: "receipt",
          orderDigest,
          origin,
        });
        const headers = {
          "Cf-Access-Jwt-Assertion": yield* keys.token(human),
          "Content-Length": "0",
          "X-Laranja-Order": orderDigest,
        };
        const before = yield* site.snapshot;
        const { approvedAt } = yield* decodeRecord(
          execution(before, orderDigest),
        );
        const result = {
          order: orderDigest,
          approvedAt,
          receipt: before.storage["handover:receipt:2"],
          reopening: {
            _tag: "Confirmed",
            stamp: orderDigest + ":" + approvedAt,
          },
        };
        yield* open;
        const refused = yield* host.operatorRequest(url, {
          ...headers,
          "Cf-Access-Jwt-Assertion": yield* keys.token(reviewer),
        });
        expect(refused.status).toBe(503);
        expect(yield* Effect.promise(() => refused.text())).toBe("");
        const inspect = host.operatorRequest(url, headers);
        const good = yield* inspect;
        expect(good.status).toBe(200);
        expect(yield* Effect.promise<unknown>(() => good.json())).toEqual(
          result,
        );
        expect(yield* site.snapshot).toEqual(before);
        yield* site.loadSnapshot({
          ...before.storage,
          ["handover:execution:" + imported]: undefined,
          ["handover:approval:" + imported]: undefined,
        });
        const legacy = yield* site.snapshot;
        yield* open;
        const partial = yield* inspect;
        expect(partial.status).toBe(409);
        expect(partial.headers.get("Cache-Control")).toBe("no-store");
        expect(yield* Effect.promise<unknown>(() => partial.json())).toEqual({
          ...result,
          importExecution: "unverified",
        });
        expect(yield* site.snapshot).toEqual(legacy);
      }),
    ),
  30000,
);
