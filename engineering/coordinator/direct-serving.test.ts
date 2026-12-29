import { expect, test } from "bun:test";

import { Clock, Effect, Schema, Stream } from "effect";

import {
  DirectSiteBinding,
  directArchiveReader,
} from "../../src/hosts/direct-site.ts";
import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import gateway from "../../src/hosts/gateway.ts";
import { inspectGeneration } from "../../src/hosts/site-probe.ts";
import { Report } from "./authority.ts";
import { Target } from "./delivery.ts";
import { manifestKey } from "./desired.ts";
import { DirectExecution } from "./direct-execution.ts";
import { scope } from "./direct-folder-fixture.ts";
import { fixture, json, rehearsal } from "./direct-test-fixture.ts";
import { Environment } from "./environment.ts";
import { measureApplied } from "./observe.ts";
import { namespace } from "./selected-fixture.ts";
import { originKey } from "./static-origin.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(DirectExecution));
const denied = () => Promise.reject(new Error("unexpected storage operation"));

test(
  "only a signed observer can settle the direct folder measured through the real gateway",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const { registration, owner, reviewer, send, reserve, approve, target } =
        yield* fixture(runtime, keys);
      const binding = yield* Schema.decodeEffect(DirectSiteBinding)(
        registration.binding,
      );
      const { origin } = binding;
      const policy = yield* json(binding.policy);
      const runner = yield* keys.token("service:runner.access");
      const start = yield* encode({ action: "Start", target });
      const deliver = yield* encode({ action: "Deliver", target });
      const path = "/_direct-run";
      const first = Target.make({
        ...target,
        generation: Target.fields.generation.make(1),
      });
      const inspect = Effect.gen(function* () {
        const reply = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/snapshot"),
        );
        expect(reply.status).toBe(200);
        return yield* Effect.promise(() => reply.text());
      });
      const fetchSite = Effect.fnUntraced(function* (url: string) {
        expect([origin + "/", origin + "/styles.css"]).toContain(url);
        const store = yield* runtime.bucket;
        return yield* Effect.promise(() =>
          gateway.fetch(new Request(url), {
            STORE: {
              ...directArchiveReader(store, binding),
              put: denied,
              head: denied,
            },
            ACCESS_POLICY: policy,
            ENVIRONMENT_SCOPE: scope,
            ENVIRONMENTS: namespace(runtime),
          }),
        );
      });
      expect(registration.archive.view.tests).toBe("Not run");
      expect((yield* send(owner, reserve)).status).toBe(200);
      expect((yield* send(reviewer, approve)).status).toBe(200);
      expect((yield* send(runner, start, path)).status).toBe(200);
      expect((yield* fetchSite(origin + "/")).status).toBe(404);
      const response = yield* send(runner, deliver, path);
      expect(response.status).toBe(200);
      const input = yield* Effect.promise(() => response.text());
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Target))(input),
      ).toEqual(first);
      const before = yield* inspect;
      const records = new Map(
        yield* Schema.decodeEffect(
          Schema.Tuple([Schema.String, Schema.Unknown]).pipe(
            Schema.Array,
            Schema.fromJsonString,
          ),
        )(before),
      );
      const phase = yield* Schema.decodeUnknownEffect(
        Environment.definition.state,
      )(records.get("state"));
      expect(phase).toMatchObject({
        _tag: "executing",
        ...first,
      });
      expect(records.get("count")).toBe(3);
      expect(records.get("applied")).toEqual(first);
      expect(records.has("pending")).toBe(false);
      const appliedAt = yield* Schema.decodeUnknownEffect(Schema.Natural)(
        records.get("appliedAt"),
      );
      expect(appliedAt).toBeGreaterThan(0);
      expect(appliedAt).toBeLessThanOrEqual(yield* Clock.currentTimeMillis);
      yield* runtime.restart;
      expect(yield* inspect).toBe(before);
      // Do not open the general host to direct commands or other reads.
      for (const route of [
        "/",
        "/_status",
        "/_observation",
        "/_platform",
        "/_handover",
        "/_import-status",
        "/_environment",
        "/_serving?rev=1",
        "/_recovery",
      ]) {
        const response = yield* runtime.request(
          scope,
          new Request("https://coordinator.invalid" + route, {
            method: "POST",
          }),
        );
        expect(response.status).toBe(404);
      }
      const store = yield* runtime.bucket;
      expect(
        (yield* runtime.request(
          scope,
          new Request("https://coordinator.invalid/_serving"),
        )).status,
      ).toBe(405);
      expect(
        (yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/_serving", { method: "POST" }),
        )).status,
      ).toBe(404);
      const files = yield* Effect.promise(() => store.list());
      const file = files.objects.find((obj) =>
        obj.key.endsWith("/assets/" + target.plan.release),
      );
      if (!file) return yield* Effect.die("missing scoped archive");
      const bytes = yield* Effect.promise(() => store.get(file.key));
      if (!bytes) return yield* Effect.die("missing direct assets");
      const original = yield* Effect.promise(() => bytes.text());
      // An unscoped pilot object cannot steer a direct service.
      yield* Effect.promise(() =>
        store.put("assets/" + target.plan.release, "{}"),
      );
      const seen: string[] = [];
      const get = Effect.fnUntraced(function* (url: string) {
        const served = yield* fetchSite(url);
        seen.push(url);
        const body = yield* Effect.promise(() => served.arrayBuffer());
        return {
          status: served.status,
          headers: Object.fromEntries(served.headers),
          stream: Stream.make(new Uint8Array(body)),
        };
      });
      const observer = registration.rules.observer;
      const identity = yield* keys.token(observer);
      const began = yield* Clock.currentTimeMillis;
      const measure = measureApplied(
        [origin, scope, observer],
        input,
        (site, generation, digest, mismatch) =>
          inspectGeneration({ get }, site, generation, digest, mismatch),
      );
      const measured = yield* measure;
      expect(measured).toMatchObject({
        healthy: true,
        observer,
        target: first,
      });
      expect(measured.observedAt).toBeGreaterThanOrEqual(began);
      expect(seen).toEqual(
        Array.from({ length: 5 }, () => [
          origin + "/",
          origin + "/styles.css",
        ]).flat(),
      );
      expect(yield* inspect).toBe(before);
      // A valid copy in the old namespace cannot substitute for damaged scoped bytes.
      yield* Effect.promise(() =>
        store.put("assets/" + target.plan.release, original),
      );
      yield* Effect.promise(() =>
        store.put(file.key, '{"html":"eA==","css":null}'),
      );
      for (const url of [origin + "/", origin + "/styles.css"])
        expect((yield* fetchSite(url)).status).toBe(503);
      yield* Effect.promise(() => store.delete(file.key));
      for (const url of [origin + "/", origin + "/styles.css"])
        expect((yield* fetchSite(url)).status).toBe(503);
      yield* Effect.promise(() => store.put(file.key, original));
      for (const url of [origin + "/", origin + "/styles.css"])
        expect((yield* fetchSite(url)).status).toBe(200);
      expect(yield* inspect).toBe(before);
      const control = yield* runtime.control;
      expect(
        yield* Effect.promise(() => control.head(scope + "/observation")),
      ).toBeNull();

      // Measure again after the fault. Only this authenticated POST can
      // settle the operation. Neither acknowledgement nor a GET can do so.
      const current = yield* measure;
      const submit = Schema.encodeEffect(Schema.fromJsonString(Report));
      const body = yield* submit(current);
      const callback = "/_direct-observe";
      const read = (token: string, body = "{}") =>
        send(token, body, "/_direct-view");
      const executing = yield* read(owner);
      expect(executing.status).toBe(200);
      expect(yield* Effect.promise(() => executing.json())).toMatchObject({
        phase: "executing",
        current: first.plan.release,
        health: "unknown",
        actions: [],
      });
      for (const token of [
        owner,
        reviewer,
        runner,
        yield* keys.token("service:other.access"),
      ])
        expect((yield* send(token, body, callback)).status).toBe(403);
      expect(yield* inspect).toBe(before);
      // Drop the reply without reading it. Recover the exact decision
      // twice across independent restarts, including its wire bytes.
      yield* send(identity, body, callback);
      const settled = yield* inspect;
      expect(settled).not.toBe(before);
      const responseBody = Effect.gen(function* () {
        yield* runtime.restart;
        const accepted = yield* send(identity, body, callback);
        expect(accepted.status).toBe(200);
        expect(accepted.headers.get("Cache-Control")).toBe("no-store");
        return yield* Effect.promise(() => accepted.text());
      });
      const receipt = yield* responseBody;
      expect(receipt).toBe(
        yield* json({
          result: "verified",
          generation: 1,
          operation: target.operation,
        }),
      );
      expect(yield* responseBody).toBe(receipt);
      expect(
        (yield* send(
          identity,
          yield* submit({ ...current, healthy: false }),
          callback,
        )).status,
      ).toBe(409);
      expect((yield* send(owner, reserve)).status).toBe(409);
      expect((yield* send(runner, deliver, path)).status).toBe(403);
      const decode = Schema.decodeEffect(
        Schema.fromJsonString(EnvironmentView),
      );
      const overview = yield* read(owner);
      expect(overview.status).toBe(200);
      expect(overview.headers.get("Cache-Control")).toBe("no-store");
      const view = yield* decode(yield* Effect.promise(() => overview.text()), {
        onExcessProperty: "error",
      });
      expect(view).toMatchObject({
        scope,
        current: target.plan.release,
        previous: null,
        changeId: null,
        candidate: null,
        evidence: target.plan.evidence,
        direct: {
          tests: "Not run",
          serviceId: binding.serviceId,
          planId: target.plan.id,
        },
        actions: [],
        health: "healthy",
        observedAt: current.observedAt,
        phase: "idle",
      });
      expect(view.history.map((row) => row.result)).toEqual([
        "verified",
        "executing",
        "approved",
        "reserved",
      ]);
      // The nominated preview reviewer has no production grant.
      expect((yield* read(reviewer)).status).toBe(403);
      for (const token of [runner, identity, yield* keys.token("user:unknown")])
        expect((yield* read(token)).status).toBe(403);
      expect((yield* read(owner, reserve)).status).toBe(400);
      expect(yield* inspect).toBe(settled);
      expect((yield* fetchSite(origin + "/")).status).toBe(200);
      const provider = yield* runtime.origin;
      const key = originKey(scope);
      const pointer = yield* Effect.promise(() => provider.get(key));
      if (!pointer)
        return yield* Effect.die("Missing provider acknowledgement");
      const pointerBytes = yield* Effect.promise(() => pointer.arrayBuffer());
      yield* Effect.promise(() => provider.delete(key));
      expect((yield* read(owner)).status).toBe(503);
      yield* Effect.promise(() => provider.put(key, pointerBytes));
      expect((yield* read(owner)).status).toBe(200);
      const restored = yield* runtime.bucket;
      yield* Effect.promise(() => restored.delete(manifestKey(first)));
      expect((yield* read(owner)).status).toBe(503);
      expect(yield* responseBody).toBe(receipt);
      expect(yield* inspect).toBe(settled);
    }),
  ),
  60000,
);
