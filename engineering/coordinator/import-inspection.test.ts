import { expect, test } from "bun:test";

import { Clock, Effect } from "effect";

import {
  covered,
  decodeRecord,
  signedImports,
  activate,
  restorePaused,
  drill,
  pause,
  unsignedImport,
  parties,
} from "./approval-site-fixture.ts";
import { expectStaged } from "./pilot-fixture.ts";
import { agent, human, scope } from "./signed-fixture.ts";

const service = "service:inspect.access";
const origin = "https://pilot.example.test";

test(
  "people and agents share one permission to inspect the pinned Import across restart",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const pin = yield* site.stage(site.importOrder, null);
        const starts = (yield* Clock.currentTimeMillis) - 1000;
        const window = {
          kind: "InspectImport",
          scope,
          order: pin,
          principal: service,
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
        yield* expectStaged(yield* read, false, pin, "legacy");
        for (const who of [human, agent, "service:other.access"])
          expect((yield* site.readImport(who, pin)).status).toBe(403);
        expect((yield* site.readImport(service, "0".repeat(64))).status).toBe(
          403,
        );
        expect((yield* site.readImport(service, pin, "{}")).status).toBe(400);
        expect(yield* site.snapshot).toEqual(before);
        yield* install({ ...window, principal: human });
        yield* expectStaged(
          yield* site.readImport(human, pin),
          false,
          pin,
          "legacy",
        );
        expect((yield* read).status).toBe(403);
        yield* install(window);
        for (const fault of ["refresh-import-order", "refresh-import-window"]) {
          yield* site.put(scope + "/approval-fault", fault);
          expect((yield* read).status).toBe(403);
          yield* expectStaged(yield* read, false, pin, "legacy");
        }
        for (const at of [window.expires - 1, window.expires]) {
          yield* site.put(scope + "/fixture-time", {
            phase: "after-provider",
            at,
          });
          expect((yield* read).status).toBe(at === window.expires ? 403 : 200);
        }
        const exp = Math.floor((starts + 120_000) / 1000);
        const short = new Request("https://coordinator.test/_import-status", {
          method: "POST",
          headers: {
            "X-Laranja-Order": pin,
            "Cf-Access-Jwt-Assertion": yield* keys.token(service, { exp }),
          },
        });
        expect((yield* host.request(scope, short.clone())).status).toBe(200);
        yield* site.put(scope + "/fixture-time", {
          phase: "after-provider",
          at: exp * 1000,
        });
        expect((yield* host.request(scope, short)).status).toBe(403);
        yield* site.time(window.expires);
        expect((yield* read).status).toBe(403);
        for (const change of [
          { expires: starts + 600_001 },
          { expires: starts + 1 },
          { starts: starts + 100_000 },
          { scope: "example/other/production" },
          { principal: "invalid" },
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
        const newline = yield* site.stageOrder(site.importOrder, site.earlier, {
          approval: parties,
          suffix: "\n",
        });
        expect((yield* site.readImport(human, newline)).status).toBe(409);
        yield* install({ ...window, order: newline });
        expect((yield* site.readImport(service, newline)).status).toBe(409);
        yield* site.configure(site.staffed);
        const signed = yield* site.stage(site.importOrder);
        expect((yield* site.approve(signed, parties.approver)).status).toBe(
          200,
        );
        const signedWindow = { ...window, order: signed };
        yield* install(signedWindow);
        expect((yield* site.approve(signed, parties.approver)).status).toBe(
          403,
        );
        for (const who of [human, service])
          expect((yield* site.submit(who, signed)).status).toBe(403);
        yield* site.configure(site.staffed);
        expect(yield* site.importPilot).toBe(signed);
        expect(yield* site.stage(site.importOrder, null)).toBe(pin);
        yield* install(window);
        // Same source, different order. A signed execution cannot prove this pin.
        expect((yield* read).status).toBe(409);
        const otherSigned = yield* site.stage(site.importOrder, covered);
        yield* install({ ...window, order: otherSigned });
        expect((yield* site.readImport(service, otherSigned)).status).toBe(409);
        expect(yield* site.stage(site.importOrder, null)).toBe(pin);
        yield* install(window);
        const signedState = yield* site.snapshot;
        const legacy = unsignedImport(signedState.storage, signed);
        const approvedKey = "handover:approval:" + signed;
        yield* site.loadSnapshot({
          ...legacy,
          [approvedKey]: signedState.storage[approvedKey],
        });
        expect((yield* read).status).toBe(409);
        yield* site.loadSnapshot(legacy);
        yield* expectStaged(yield* read, true, pin, "legacy");
        yield* site.loadSnapshot(signedState.storage);
        expect(yield* site.stage(site.importOrder)).toBe(signed);
        yield* install(signedWindow);
        yield* site.put(scope + "/fixture-time", {
          phase: "after-provider",
          at: window.expires,
        });
        expect((yield* site.readImport(service, signed)).status).toBe(403);
        const saved = yield* site.snapshot;
        for (const storage of [
          unsignedImport(saved.storage, signed),
          { ...saved.storage, "migration:executed-imports": undefined },
          { ...saved.storage, "migration:current-import": undefined },
          {
            ...saved.storage,
            "migration:current-import": {
              execution: saved.storage["handover:execution:" + signed],
              rawOrder: signed,
              version: "earlier",
            },
          },
          { ...saved.storage, ["handover:approval:" + signed]: undefined },
          {
            ...saved.storage,
            "migration:executed-imports": {
              legacy: null,
              executed: [otherSigned],
            },
          },
        ]) {
          yield* site.loadSnapshot(storage);
          expect((yield* site.readImport(service, signed)).status).toBe(409);
        }
        yield* site.loadSnapshot(saved.storage);
        yield* host.restartWithRelay({
          channel: "import-status",
          origin,
          orderDigest: signed,
        });
        const inspect = Effect.fnUntraced(function* (who: string) {
          return yield* host.operatorRequest(
            origin + "/p/coordinator-import-status",
            {
              "Cf-Access-Jwt-Assertion": yield* keys.token(who),
              "Content-Length": "0",
              "X-Laranja-Order": signed,
            },
          );
        });
        yield* expectStaged(yield* inspect(service), true, signed);
        expect(yield* site.snapshot).toEqual(saved);
        yield* install({ ...signedWindow, principal: human });
        yield* expectStaged(yield* inspect(human), true, signed);
        expect((yield* inspect(service)).status).toBe(503);
        const control = yield* host.control;
        for (const key of [scope + "/rules", scope + "/handover"]) {
          yield* Effect.promise(() => control.delete(key));
          expect(yield* Effect.promise(() => control.head(key))).toBeNull();
        }
        expect((yield* inspect(human)).status).toBe(503);
        yield* site.configure(site.staffed);
        expect(yield* site.stage(site.importOrder)).toBe(signed);
        yield* expectStaged(
          yield* site.readImport(human, signed),
          true,
          signed,
        );
        expect((yield* site.approve(signed, parties.approver)).status).toBe(
          200,
        );
        yield* expectStaged(
          yield* site.readImport(human, signed),
          true,
          signed,
        );
        const originalStaging = (yield* site.snapshot).storage[
          "migration:current-import"
        ];
        // The next policy and staging must follow the first approval.
        yield* site.configure(site.staffed);
        // The same bytes can be staged again under a new version and order.
        const store = yield* host.bucket;
        const rewritten = yield* Effect.promise(() =>
          store.put("release", site.bytes),
        );
        expect(rewritten.version).not.toBe(site.firstVersion);
        expect(yield* site.run(site.importOrder, site.imported, covered)).toBe(
          otherSigned,
        );
        yield* expectStaged(
          yield* site.readImport(human, otherSigned),
          true,
          otherSigned,
        );
        expect(yield* site.stage(site.importOrder)).toBe(signed);
        expect((yield* site.readImport(human, signed)).status).toBe(409);
        const latest = (yield* site.snapshot).storage;
        if (!originalStaging || typeof originalStaging !== "object")
          return yield* Effect.die("Missing comparison");
        yield* site.loadSnapshot({
          ...latest,
          "migration:current-import": {
            ...originalStaging,
            version: rewritten.version,
          },
          "migration:executed-imports": {
            legacy: null,
            executed: [signed, otherSigned],
          },
        });
        // All pins agree, but a superseded policy cannot have staged last.
        expect((yield* site.readImport(human, signed)).status).toBe(409);
        yield* site.loadSnapshot({
          ...latest,
          "migration:executed-imports": {
            legacy: null,
            executed: [signed, otherSigned],
          },
        });
        expect((yield* site.readImport(human, signed)).status).toBe(409);
        expect(yield* site.stage(site.importOrder, covered)).toBe(otherSigned);
        expect((yield* site.readImport(human, otherSigned)).status).toBe(409);
        expect(yield* site.stage(site.importOrder)).toBe(signed);
        yield* install(signedWindow);
        expect((yield* inspect(service)).status).toBe(503);
        yield* site.configure(site.staffed);
        yield* site.loadSnapshot(latest);
        const paused = yield* site.run(pause, site.paused);
        yield* site.pinReceipt(pause);
        expect((yield* site.readReceipt(human, paused)).status).toBe(200);
        yield* install(signedWindow);
        for (const who of [service, human])
          expect((yield* site.readReceipt(who, paused)).status).toBe(403);
      }),
    ),
  30000,
);

test(
  "both inspection paths refuse malformed UTF-8 and a prefixed byte order mark",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const order = yield* site.stage(site.importOrder, null);
        const control = yield* host.control;
        const key = scope + "/handover";
        const record = yield* Effect.promise(() => control.get(key));
        if (!record) return yield* Effect.die("Missing staged order");
        const bytes = yield* Effect.promise(() => record.arrayBuffer());
        const starts = yield* Clock.currentTimeMillis;
        for (const prefix of [[0xef, 0xbb, 0xbf], [0xff]]) {
          const changed = new Uint8Array(prefix.length + bytes.byteLength);
          changed.set(prefix);
          changed.set(new Uint8Array(bytes), prefix.length);
          yield* Effect.promise(() => control.put(key, changed));
          yield* site.configure(site.staffed);
          expect((yield* site.readImport(human, order)).status).toBe(409);
          yield* site.put(scope + "/rules", {
            kind: "InspectImport",
            scope,
            order,
            principal: service,
            issuer: keys.issuer,
            audience: keys.audience,
            starts,
            expires: starts + 600_000,
          });
          expect((yield* site.readImport(service, order)).status).toBe(409);
        }
      }),
    ),
  30000,
);

test(
  "both paths reject a recovered source behind a retained execution",
  () =>
    drill((site, _host, keys) =>
      Effect.gen(function* () {
        const order = yield* site.importPilot;
        const initial = (yield* site.snapshot).storage;
        const since = yield* Clock.currentTimeMillis;
        for (const extra of [
          { applied: site.applied },
          {
            "handover:receipt:3": {
              instruction: { _tag: "Restore", scope, epoch: 3 },
            },
          },
          { "order:1": "later" },
          { "recovery:hold": true },
          { pending: site.applied },
          { dispatch: "later" },
        ]) {
          yield* site.loadSnapshot({ ...initial, ...extra });
          expect((yield* site.readImport(human, order)).status).toBe(409);
          yield* site.put(scope + "/rules", {
            kind: "InspectImport",
            scope,
            order,
            principal: service,
            issuer: keys.issuer,
            audience: keys.audience,
            starts: since,
            expires: since + 600_000,
          });
          expect((yield* site.readImport(service, order)).status).toBe(409);
          yield* site.configure(site.staffed);
        }
        yield* site.loadSnapshot(initial);
        const later = yield* site.stage(
          { ...site.importOrder, original: site.state, expected: site.state },
          parties,
          site.applied,
        );
        expect((yield* site.approve(later, parties.approver)).status).toBe(200);
        expect(yield* site.stage(site.importOrder)).toBe(order);
        const { storage } = yield* site.snapshot;
        const approval = storage["handover:approval:" + later];
        expect(approval).toBeDefined();
        yield* site.loadSnapshot({
          ...storage,
          ["handover:execution:" + later]: approval,
          "migration:executed-imports": {
            legacy: null,
            executed: [order, later],
          },
        });
        expect((yield* site.readImport(human, order)).status).toBe(409);
        const starts = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/rules", {
          kind: "InspectImport",
          scope,
          order,
          principal: service,
          issuer: keys.issuer,
          audience: keys.audience,
          starts,
          expires: starts + 600_000,
        });
        expect((yield* site.readImport(service, order)).status).toBe(409);
      }),
    ),
  30000,
);

test(
  "a normalising text reader cannot change the approved or executed order bytes",
  () =>
    drill((site, _host, keys) =>
      Effect.gen(function* () {
        const order = yield* site.stage(site.importOrder);
        expect((yield* site.approve(order, parties.approver)).status).toBe(200);
        const prefixed = yield* site.stageOrder(
          site.importOrder,
          site.earlier,
          {
            approval: parties,
            prefix: "\uFEFF",
          },
        );
        expect(prefixed).not.toBe(order);
        expect((yield* site.approve(prefixed, parties.approver)).status).toBe(
          409,
        );
        expect((yield* site.submit(human, order)).status).toBe(409);
        yield* site.put(scope + "/approval-fault", "strip-order-bom");
        expect((yield* site.approve(order, parties.approver)).status).toBe(409);
        expect((yield* site.submit(human, order)).status).toBe(409);
        expect(yield* site.stage(site.importOrder)).toBe(order);
        yield* expectStaged(yield* site.readImport(human, order), false, order);
        expect((yield* site.submit(human, order)).status).toBe(200);
        const { storage } = yield* site.snapshot;
        // A retained comparison from an older writer used different bytes.
        yield* site.loadSnapshot({
          ...storage,
          "migration:current-import": {
            execution: storage["handover:execution:" + order],
            rawOrder: "f".repeat(64),
            version: site.firstVersion,
          },
        });
        expect((yield* site.readImport(human, order)).status).toBe(409);
        const damaged = yield* site.snapshot;
        expect((yield* site.submit(human, order)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(damaged);
        const fence = yield* site.stage(pause);
        expect((yield* site.approve(fence)).status).toBe(200);
        const beforeFence = yield* site.snapshot;
        expect((yield* site.submit(human, fence)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(beforeFence);
        yield* site.stage(site.importOrder);
        const starts = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/rules", {
          kind: "InspectImport",
          scope,
          order,
          principal: service,
          issuer: keys.issuer,
          audience: keys.audience,
          starts,
          expires: starts + 600_000,
        });
        expect((yield* site.readImport(service, order)).status).toBe(409);
      }),
    ),
  30000,
);

test(
  "a Restore stamp survives rollback to an empty coordinator",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const order = yield* site.stage(site.importOrder, null);
        yield* expectStaged(
          yield* site.readImport(human, order),
          false,
          order,
          "legacy",
        );
        const bucket = yield* host.bucket;
        yield* Effect.promise(() =>
          bucket.put("release", site.bytes, {
            customMetadata: { approval: "a".repeat(64) },
          }),
        );
        expect((yield* site.readImport(human, order)).status).toBe(409);
        const starts = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/rules", {
          kind: "InspectImport",
          scope,
          order,
          principal: service,
          issuer: keys.issuer,
          audience: keys.audience,
          starts,
          expires: starts + 600_000,
        });
        expect((yield* site.readImport(service, order)).status).toBe(409);
      }),
    ),
  30000,
);

test(
  "an interrupted Pause can recover a contradictory staging but cannot activate it",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const imported = yield* site.importPilot;
        const pin = yield* site.stage(pause);
        expect((yield* site.approve(pin)).status).toBe(200);
        yield* site.put(scope + "/approval-fault", "replace-rules");
        expect((yield* site.submit(human, pin)).status).toBe(403);
        const { storage } = yield* site.snapshot;
        const damaged = {
          execution: storage["handover:execution:" + imported],
          rawOrder: "f".repeat(64),
          version: site.firstVersion,
        };
        yield* site.loadSnapshot({
          ...storage,
          "migration:current-import": damaged,
        });
        expect(yield* site.run(pause, site.paused)).toBe(pin);
        yield* site.pinReceipt(pause);
        const partial = yield* site.readReceipt(human, pin);
        expect(partial.status).toBe(409);
        expect(
          yield* Effect.promise<unknown>(() => partial.json()),
        ).toMatchObject({ importExecution: "unverified", order: pin });
        const next = yield* site.stage(activate);
        expect((yield* site.approve(next)).status).toBe(200);
        const before = yield* site.snapshot;
        expect((yield* site.submit(human, next)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        expect(
          (yield* site.snapshot).storage["migration:current-import"],
        ).toEqual(damaged);
      }),
    ),
  30000,
);

test(
  "tied Imports must agree with the policy that admitted Pause",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const earlier = yield* site.importPilot;
        yield* site.configure(site.staffed);
        const bucket = yield* host.bucket;
        const { version } = yield* Effect.promise(() =>
          bucket.put("release", site.bytes),
        );
        const latest = yield* site.run(
          site.importOrder,
          site.imported,
          covered,
        );
        const paused = yield* site.run(pause, site.paused);
        yield* site.pinReceipt(pause);
        yield* site.configure(site.staffed);
        const { storage } = yield* site.snapshot;
        const execution = (pin: string) =>
          decodeRecord(storage["handover:execution:" + pin]);
        const { approvedAt } = yield* execution(paused);
        const first = { ...(yield* execution(earlier)), approvedAt };
        const second = { ...(yield* execution(latest)), approvedAt };
        const tied = {
          ...storage,
          ["handover:execution:" + earlier]: first,
          ["handover:approval:" + earlier]: first,
          ["handover:execution:" + latest]: second,
          ["handover:approval:" + latest]: second,
          "migration:current-import": {
            execution: second,
            rawOrder: latest,
            version,
          },
        };
        yield* site.loadSnapshot(tied);
        expect((yield* site.readReceipt(human, paused)).status).toBe(200);
        yield* site.loadSnapshot({
          ...tied,
          "migration:current-import": undefined,
        });
        expect((yield* site.readReceipt(human, paused)).status).toBe(200);
        // The index claims the first policy was last. The second policy
        // could not also have admitted Pause afterwards, with or without a pin.
        for (const pin of [
          { execution: first, rawOrder: earlier, version },
          undefined,
        ]) {
          yield* site.loadSnapshot({
            ...tied,
            "migration:executed-imports": signedImports(earlier, latest),
            "migration:current-import": pin,
          });
          const partial = yield* site.readReceipt(human, paused);
          expect(partial.status).toBe(409);
          expect(
            yield* Effect.promise<unknown>(() => partial.json()),
          ).toMatchObject({ importExecution: "unverified" });
          const next = yield* site.stage(activate);
          expect((yield* site.approve(next)).status).toBe(200);
          const before = yield* site.snapshot;
          expect((yield* site.submit(human, next)).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
      }),
    ),
  30000,
);
