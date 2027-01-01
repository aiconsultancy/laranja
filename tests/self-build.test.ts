import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, Schema, type Brand } from "effect";

import { image, sha } from "../src/hosts/build.ts";
import { Origin } from "../src/hosts/cloud.ts";
import { localGit } from "../src/hosts/git.ts";
import { selfCard } from "../src/hosts/self-archive.ts";
import {
  SelfBuilder,
  dependencyPins,
  SelfManifest,
  buildPair,
  isLinuxCli,
  loadPair,
  unpack,
  selfInputs,
} from "../src/hosts/self-build.ts";
import {
  RepositoryPath,
  Revision,
  Snapshots,
  type Snapshot,
} from "../src/preview-plan/index.ts";

type Has<A extends Brand.Brand<"CliDigest">> = A;
export type Contract = Has<typeof SelfManifest.Type.cliDigest>;
const head = Revision.make("a".repeat(40));
test("self builds commit a pair once, verify both on reuse and fail closed on corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "laranja-pair-"));
  let calls = 0;
  const worker = Buffer.from("worker");
  const cli = Buffer.alloc(64);
  cli.writeUInt32BE(0x7f454c46);
  cli[4] = 2;
  cli[5] = 1;
  cli[18] = 183;
  return Effect.runPromise(
    Effect.gen(function* () {
      const run = buildPair(dir, head, "arm64", {
        dependencies: "",
        source: "source",
      });
      const first = yield* run;
      expect(first.reused).toBe(false);
      expect(String(first.fingerprint)).toBe(
        "0a18cf15e3fff5c992d1bfb35acee5b0c8b52979893f0a4cda8a977b01ba3f0a",
      );
      expect(
        (yield* Effect.flip(
          loadPair(dir, Revision.make("b".repeat(40)), first.fingerprint),
        )).phase,
      ).toBe("store");
      expect(sha(worker)).toBe(first.moduleDigest);
      expect(sha(cli)).toBe(first.cliDigest);
      expect(Schema.is(SelfManifest)({ ...first, cliDigest: "oops" })).toBe(
        false,
      );
      expect(readFileSync(first.workerPath)).toEqual(worker);
      expect(readFileSync(first.cliPath)).toEqual(cli);
      expect((yield* run).reused).toBe(true);
      expect(calls).toBe(1);
      const changed = yield* buildPair(dir, head, "arm64", {
        dependencies: "",
        source: "changed",
      });
      expect(changed.fingerprint).not.toBe(first.fingerprint);
      expect(calls).toBe(2);
      chmodSync(first.cliPath, 0o400);
      expect((yield* Effect.flip(run)).phase).toBe("store");
      chmodSync(first.cliPath, 0o700);
      writeFileSync(first.cliPath, "bad");
      expect((yield* Effect.flip(run)).phase).toBe("store");
      expect(calls).toBe(2);
    }).pipe(
      Effect.provide(
        Layer.succeed(
          SelfBuilder,
          SelfBuilder.of({
            compile: () =>
              Effect.sync(() => {
                calls++;
                return { worker, cli };
              }),
          }),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      ),
    ),
  );
});
test("reject malformed frames and binaries for another architecture", () => {
  const cli = Buffer.alloc(64);
  cli.writeUInt32BE(0x7f454c46);
  cli[4] = 2;
  cli[5] = 1;
  cli[18] = 183;
  const frame = Buffer.concat([Buffer.from("2 64\nok"), cli]);
  expect(isLinuxCli(cli, "arm64")).toBe(true);
  expect(isLinuxCli(cli.subarray(0, 4), "arm64")).toBe(false);
  expect(unpack(frame, "arm64")?.worker.toString()).toBe("ok");
  expect(unpack(frame, "x64")).toBeUndefined();
  expect(unpack(frame.subarray(0, -1), "arm64")).toBeUndefined();
  expect(unpack(Buffer.from("0 1\na"), "arm64")).toBeUndefined();
});

test("the builder refuses stale approvals and missing dependency pins before compilation", () => {
  const snapshot = Effect.succeed({ revision: head, files: new Map() });
  return Effect.runPromise(
    Effect.gen(function* () {
      expect(
        (yield* Effect.flip(selfInputs(Revision.make("b".repeat(40))))).phase,
      ).toBe("candidate");
      expect((yield* Effect.flip(selfInputs(head))).phase).toBe("dependencies");
    }).pipe(
      Effect.provideService(
        Snapshots,
        Snapshots.of({ head: snapshot, base: () => snapshot }),
      ),
    ),
  );
});

test("the builder refuses substituted or irregular inputs and stages only source files", () => {
  const prepare = (files: Snapshot["files"]) => {
    const snapshot = Effect.succeed({ revision: head, files });
    return selfInputs(head).pipe(
      Effect.provideService(
        Snapshots,
        Snapshots.of({ head: snapshot, base: () => snapshot }),
      ),
    );
  };
  const source = RepositoryPath.make("src/hosts/cli.ts");
  return Effect.runPromise(
    Effect.gen(function* () {
      const committed = yield* (yield* Snapshots).head;
      const entry = (path: typeof RepositoryPath.Type) => {
        const file = committed.files.get(path);
        if (!file) throw new Error("Missing " + path);
        return file;
      };
      const pinned = dependencyPins.map(([name]) => RepositoryPath.make(name));
      const files = new Map(
        [...pinned, source].map((path) => [path, entry(path)] as const),
      );
      const inputs = yield* prepare(files);
      expect(inputs.source).toStartWith("src/hosts/cli.ts ");
      expect(inputs.source.trimEnd().split("\n")).toHaveLength(1);
      for (const path of pinned) {
        expect(inputs.dependencies).toContain(" > " + path + " && ");
        for (const changed of [
          entry(source),
          { ...entry(path), regular: false },
        ])
          expect(
            (yield* Effect.flip(prepare(new Map(files).set(path, changed))))
              .phase,
          ).toBe("dependencies");
      }
      for (const [path, regular] of [
        [source, false],
        [RepositoryPath.make("src/hosts/cli.js"), true],
      ] as const)
        expect(
          (yield* Effect.flip(
            prepare(new Map(files).set(path, { ...entry(source), regular })),
          )).phase,
        ).toBe("self");
    }).pipe(Effect.provide(localGit)),
  );
});

test("the successor card contains only the approved origin, revision and public digests", () => {
  const data = SelfManifest.make({
    head,
    arch: "arm64",
    os: "linux",
    image,
    fingerprint: SelfManifest.fields.fingerprint.make(sha("build")),
    moduleDigest: SelfManifest.fields.moduleDigest.make(sha("js")),
    cliDigest: SelfManifest.fields.cliDigest.make(sha("cli")),
  });
  const html = selfCard(data, Origin.make("https://review.example.org"));
  expect(html).toContain('href="https://review.example.org/p/"');
  for (const field of [head, data.moduleDigest, data.cliDigest])
    expect(html).toContain(field);
  for (const bad of [
    "http://example.org",
    "https://example.org/",
    "https://user@example.org",
    'https://example.org"><script>',
  ])
    expect(Schema.is(Origin)(bad)).toBe(false);
});

test("the checked-out dependency files match the trusted self-build pins", () => {
  for (const [file, expected] of dependencyPins) {
    expect(sha(readFileSync(new URL("../" + file, import.meta.url)))).toBe(
      expected,
    );
  }
});
