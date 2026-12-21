import { expect, test } from "bun:test";

import { type Brand, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import worker, { type Store } from "../src/hosts/gateway.ts";
import { State, Ticket } from "../src/hosts/release.ts";

type Has<T extends string, V extends Brand.Brand<T>> = V;
export type Contract = [
  Has<"ReleaseGeneration", typeof State.Type.generation>,
  Has<"ArtifactDigest", NonNullable<typeof State.Type.current>>,
  Has<"PreviewKey", typeof Ticket.Type.key>,
  Has<"PreviewExpiry", typeof Ticket.Type.expires>,
];
function fixture() {
  const values = new Map<string, string>();
  const STORE: Store = {
    async get(key) {
      const value = values.get(key);
      return value === undefined
        ? null
        : { etag: sha(value), text: async () => value };
    },
    async put(key, value, { onlyIf }) {
      const old = values.get(key);
      if (
        old === undefined
          ? !("etagDoesNotMatch" in onlyIf)
          : !("etagMatches" in onlyIf) || sha(old) !== onlyIf.etagMatches
      )
        return null;
      values.set(key, value);
      return {};
    },
  };
  const TOKEN = "a".repeat(64);
  const call = (path: string, body?: unknown, token = TOKEN) =>
    worker.fetch(
      new Request(
        "https://example.com" + path,
        body
          ? {
              method: "POST",
              headers: {
                "content-length": String(JSON.stringify(body).length),
                authorization: "Bearer " + token,
              },
              body: JSON.stringify(body),
            }
          : {},
      ),
      { STORE, TOKEN },
    );
  const send = (body: unknown, token?: string) =>
    call("/_release", body, token);
  const stage = async (html: string) => {
    const response = await send({
      action: "preview",
      html: Buffer.from(html).toString("base64"),
      css: null,
      artifactDigest: sha("index.html " + sha(html) + "\n"),
    });
    return Schema.decodeUnknownSync(Ticket)(await response.json());
  };
  return { values, call, send, stage };
}
test("persistent snapshots, racing promotions and one-step rollback", async () => {
  const { stage, call, send, values } = fixture();
  const a = await stage("first"),
    b = await stage("second");
  expect((await call("/")).status).toBe(404);
  const promote = (key: typeof Ticket.Type.key, generation: number) =>
    send({ action: "promote", key, generation });
  expect((await promote(a.key, 0)).status).toBe(200);
  expect((await promote(b.key, 0)).status).toBe(409);
  const results = await Promise.all([promote(b.key, 1), promote(b.key, 1)]);
  expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  expect(await (await call("/")).text()).toBe("second");
  expect(await (await call("/p/" + a.key + "/")).text()).toBe("first");
  values.delete("previews/" + a.key);
  expect((await promote(a.key, 2)).status).toBe(404);
  const result = await send({ action: "rollback", generation: 2 });
  expect(Schema.decodeUnknownSync(State)(await result.json()).generation).toBe(
    State.fields.generation.make(3),
  );
  expect(await (await call("/")).text()).toBe("first");
  expect((await send({ action: "rollback", generation: 3 })).status).toBe(409);
});
test("reject unauthorised, malformed, expired or corrupt releases", async () => {
  const { stage, call, send, values } = fixture();
  expect((await send({ action: "status" }, "wrong")).status).toBe(403);
  expect((await send({ action: "rollback", generation: -1 })).status).toBe(400);
  expect(
    (
      await send({
        action: "preview",
        html: "YQ==",
        css: null,
        artifactDigest: "0".repeat(64),
      })
    ).status,
  ).toBe(400);
  expect(values.size).toBe(0);
  const a = await stage("test");
  const path = "/p/" + a.key + "/";
  values.set("previews/" + a.key, JSON.stringify({ ...a, expires: 1 }));
  expect((await call(path)).status).toBe(410);
  const b = await stage("test");
  values.set("assets/" + b.artifactDigest, "{}");
  expect(
    (await send({ action: "promote", key: b.key, generation: 0 })).status,
  ).toBe(503);
  expect((await call("/")).status).toBe(404);
});
test("reuse one bundle and fail closed on corruption or expiry", async () => {
  const { stage, values, call, send } = fixture();
  const a = await stage("same");
  const b = await stage("same");
  expect(a.key).not.toBe(b.key);
  expect(values.size).toBe(3);
  values.set("previews/" + a.key, JSON.stringify({ ...a, expires: 1 }));
  expect(
    (await send({ action: "promote", key: a.key, generation: 0 })).status,
  ).toBe(410);
  expect(
    (await send({ action: "promote", key: b.key, generation: 0 })).status,
  ).toBe(200);
  expect((await call("/styles.css")).status).toBe(404);
  expect((await call("/release")).status).toBe(404);
  values.set(
    "assets/" + b.artifactDigest,
    JSON.stringify({ html: "YQ==", css: null }),
  );
  expect((await call("/")).status).toBe(503);
  expect((await call("/p/" + b.key + "/")).status).toBe(503);
});
