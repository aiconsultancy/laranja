import { expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  rmdirSync,
  rmSync,
  readFileSync,
  chmodSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, Schema, type Brand } from "effect";

import { Compiler, compile, recipe, sha } from "../src/hosts/build.ts";
import { Build, Hosted, PlanError } from "../src/preview-plan/index.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
export type BuildTypes = [
  Has<"BuildFingerprint", typeof Build.Type.fingerprint>,
  Has<"ModuleDigest", typeof Build.Type.moduleDigest>,
  Has<"WorkerName", typeof Hosted.Type.worker>,
  Has<"CloudUrl", typeof Hosted.Type.url>,
];

const site = [
  { name: "index.html", bytes: Buffer.from("<p>hello</p>") },
] as const;
test("isolated builds reuse only verified inputs and refuse corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "laranja-build-"));
  let count = 0;
  const run = () => Effect.sync(() => Buffer.from("build-" + String(++count)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* compile(dir, site);
      expect(first.build.reused).toBe(false);
      const lock = join(dir, first.build.fingerprint + ".ref.lock");
      mkdirSync(lock);
      expect((yield* Effect.flip(compile(dir, site))).phase).toBe("store");
      rmdirSync(lock);
      const second = yield* compile(dir, site);
      expect(second.build.reused).toBe(true);
      expect(count).toBe(1);
      expect(sha(first.bytes)).toBe(second.build.moduleDigest);
      const changed = yield* compile(dir, [
        { name: "index.html", bytes: Buffer.from("new") },
      ]);
      expect(changed.build.fingerprint).not.toBe(first.build.fingerprint);
      expect(count).toBe(2);
      const path = join(dir, first.build.moduleDigest + ".mjs");
      expect(readFileSync(path)).toEqual(first.bytes);
      chmodSync(path, 0o600);
      writeFileSync(path, "tamper");
      expect(yield* Effect.flip(compile(dir, site))).toMatchObject({
        phase: "store",
      });
      expect(count).toBe(2);
      expect(readFileSync(path, "utf8")).toBe("tamper");
    }).pipe(
      Effect.provide(Layer.succeed(Compiler, Compiler.of({ bundle: run }))),
      Effect.ensuring(
        Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      ),
    ),
  );
});
test("the recipe treats the candidate only as data", () => {
  const bytes = Buffer.from('"; throw new Error("oops")');
  expect(
    recipe([...site, { name: "styles.css", bytes: Buffer.alloc(0) }]),
  ).not.toBe(recipe(site));
  expect(recipe([{ name: "index.html", bytes }])).not.toContain(
    "throw new Error",
  );
  expect(
    Schema.is(Build)({
      fingerprint: "bad",
      moduleDigest: "bad",
      reused: false,
    }),
  ).toBe(false);
});

test("a failed compiler leaves no reusable reference or stuck lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "laranja-failure-"));
  let count = 0;
  const layer = Layer.succeed(
    Compiler,
    Compiler.of({
      bundle: () =>
        Effect.suspend(() =>
          ++count === 1
            ? Effect.fail(PlanError.make({ phase: "build" }))
            : Effect.succeed(Buffer.from("retry")),
        ),
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      expect((yield* Effect.flip(compile(dir, site))).phase).toBe("build");
      expect((yield* compile(dir, site)).build.reused).toBe(false);
      expect((yield* compile(dir, site)).build.reused).toBe(true);
      expect(count).toBe(2);
    }).pipe(
      Effect.provide(layer),
      Effect.ensuring(
        Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      ),
    ),
  );
});
