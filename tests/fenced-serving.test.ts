import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import {
  decodeFence,
  encodeFence,
  fenceMaxSize,
  State,
} from "../src/release/index.ts";
import { fixture, sign } from "./site-fixture.ts";

type Has<T extends string, V extends Brand.Brand<T>> = V;
export type FenceVersionContract = Has<
  "PilotSourceVersion",
  Effect.Success<ReturnType<typeof decodeFence>>["version"]
>;

test("the fenced pointer serves the verified release while production commands stop", async () => {
  const { call, env, send, values, verified } = fixture();
  const live = await verified("live", 0, "p { color: red }");
  expect((await send(live.promote)).status).toBe(200);
  const state = Schema.decodeUnknownSync(State)(
    await (await send({ action: "status" })).json(),
  );
  const candidate = await verified("candidate", 1);
  const fence = await Effect.runPromise(encodeFence("r2-v1", state));
  const put = env.STORE.put.bind(env.STORE);
  let releaseWrites = 0;
  env.STORE.put = async (key, body, options) => {
    if (key === "release" && ++releaseWrites === 1) {
      const current = await env.STORE.head(key);
      if (!current) throw new Error("Missing release pointer");
      expect(
        await put(key, fence, { onlyIf: { etagMatches: current.etag } }),
      ).not.toBeNull();
    }
    return put(key, body, options);
  };
  expect((await send(candidate.promote)).status).toBe(409);
  expect(values.get("release")).toBe(fence);
  const before = new Map(values);

  expect(Schema.decodeOption(Schema.fromJsonString(State))(fence)._tag).toBe(
    "None",
  );
  const decoded = await Effect.runPromise(decodeFence(fence));
  expect(decoded.pointer).toEqual(state);
  expect(fence).toBe(
    JSON.stringify({
      _tag: "PilotWriterFence",
      version: "r2-v1",
      pointer: state,
    }),
  );
  for (const path of ["/", "/index.html"]) {
    const response = await call(path, undefined, "");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("live");
  }
  expect(await (await call("/styles.css", undefined, "")).text()).toBe(
    "p { color: red }",
  );
  expect((await call("/p/")).status).toBe(409);
  for (const command of [
    { action: "status" },
    { action: "rollback", generation: 1 },
    candidate.promote,
  ]) {
    expect((await send(command)).status).toBe(409);
  }
  expect((await send(candidate.register, await sign("check"))).status).toBe(
    409,
  );
  expect(releaseWrites).toBe(1);
  expect(values).toEqual(before);
  const preview = "/p/" + candidate.key + "/";
  expect((await call(preview, undefined, "")).status).toBe(403);
  expect(await (await call(preview)).text()).toBe("candidate");
});

test("the serving path rejects malformed fences and missing or corrupt artefacts", async () => {
  const { call, send, values, verified } = fixture();
  const live = await verified("live", 0);
  expect((await send(live.promote)).status).toBe(200);
  const pointer = Schema.decodeUnknownSync(State)(
    await (await send({ action: "status" })).json(),
  );
  const fields = { _tag: "PilotWriterFence", version: "r2-v1", pointer };
  const fence = await Effect.runPromise(encodeFence(fields.version, pointer));
  for (const malformed of [
    JSON.stringify({ ...fields, ...pointer }),
    JSON.stringify({ ...fields, _tag: "unknown" }),
    JSON.stringify({ ...fields, version: "" }),
    JSON.stringify({ ...fields, version: "r2-v1\n" }),
    JSON.stringify({ ...fields, version: "x".repeat(fenceMaxSize) }),
    JSON.stringify({ ...fields, pointer: { ...pointer, unexpected: true } }),
    JSON.stringify({ ...fields, pointer: { ...pointer, current: null } }),
    fence.replace('"version":', '"version":"other","version":'),
    "\uFEFF" + fence,
  ]) {
    values.set("release", malformed);
    expect((await call("/")).status).toBe(503);
    expect((await send({ action: "status" })).status).toBe(503);
  }

  values.set("release", fence);
  const asset = "assets/" + live.artifactDigest;
  values.set(asset, '{"html":"YQ==","css":null}');
  expect((await call("/")).status).toBe(503);
  values.delete(asset);
  expect((await call("/")).status).toBe(503);
});
