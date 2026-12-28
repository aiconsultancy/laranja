import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { sha } from "../src/hosts/build.ts";
import { localGit } from "../src/hosts/git.ts";
import {
  buildPair,
  coordinatorEntry,
  dependencyPins,
  loadPair,
  SelfBuilder,
  selfInputs,
} from "../src/hosts/self-build.ts";
import {
  RepositoryPath,
  Revision,
  Snapshots,
  type Snapshot,
} from "../src/preview-plan/index.ts";

const trialPins = ["package.json", "bun.lock", "patches/domain-beta-88.patch"];
const trialRoot = "engineering/coordinator/";
const trialPath = (name: string) => RepositoryPath.make(trialRoot + name);

function entry(files: Snapshot["files"], name: string) {
  const file = files.get(RepositoryPath.make(name));
  ok(file, name);
  return file;
}

const snapshots = Effect.gen(function* () {
  const committed = yield* (yield* Snapshots).head;
  const files = new Map(
    [...dependencyPins.map(([name]) => name), "src/hosts/cli.ts"].map(
      (name) =>
        [RepositoryPath.make(name), entry(committed.files, name)] as const,
    ),
  );
  const overlap = new Map(files);
  for (const [path, file] of committed.files) {
    if (path.startsWith(trialRoot)) overlap.set(path, file);
  }
  return {
    original: { revision: Revision.make("a".repeat(40)), files },
    trial: { revision: Revision.make("b".repeat(40)), files: overlap },
  };
}).pipe(Effect.provide(localGit));

function prepare(snapshot: Snapshot, profile?: "coordinator") {
  const head = Effect.succeed(snapshot);
  return selfInputs(snapshot.revision, profile).pipe(
    Effect.provideService(Snapshots, Snapshots.of({ head, base: () => head })),
  );
}

test("the trial requires both complete sets and the old builder rejects root substitutions", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { original, trial } = yield* snapshots;
      expect((yield* Effect.flip(prepare(original, "coordinator"))).phase).toBe(
        "dependencies",
      );
      for (const name of trialPins) {
        const path = trialPath(name);
        const files = new Map(trial.files);
        files.delete(path);
        expect(
          (yield* Effect.flip(prepare({ ...trial, files }, "coordinator")))
            .phase,
        ).toBe("dependencies");
        files.set(path, entry(original.files, "bun.lock"));
        expect(
          (yield* Effect.flip(prepare({ ...trial, files }, "coordinator")))
            .phase,
        ).toBe("dependencies");
        files.set(path, { ...entry(trial.files, path), regular: false });
        expect(
          (yield* Effect.flip(prepare({ ...trial, files }, "coordinator")))
            .phase,
        ).toBe("dependencies");
      }

      for (const names of [
        ["package.json"],
        ["bun.lock"],
        ["package.json", "bun.lock"],
        ["bunfig.toml"],
      ]) {
        const files = new Map(trial.files);
        for (const name of names) {
          const replacement = name === "bunfig.toml" ? "package.json" : name;
          files.set(
            RepositoryPath.make(name),
            entry(trial.files, trialPath(replacement)),
          );
        }
        const changed = { ...trial, files };
        expect((yield* Effect.flip(prepare(changed))).phase).toBe(
          "dependencies",
        );
        expect(
          (yield* Effect.flip(prepare(changed, "coordinator"))).phase,
        ).toBe("dependencies");
      }
      const incomplete = new Map(trial.files);
      incomplete.delete(trialPath("static-origin.ts"));
      expect(
        (yield* Effect.flip(
          prepare({ ...trial, files: incomplete }, "coordinator"),
        )).phase,
      ).toBe("self");
      const path = trialPath("trusted.ts");
      const files = new Map(trial.files);
      files.set(path, { ...entry(trial.files, path), regular: false });
      expect(
        (yield* Effect.flip(prepare({ ...trial, files }, "coordinator"))).phase,
      ).toBe("self");
    }),
  ));

test("the builder stages a separate coordinator pair while retaining legacy recovery", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { original, trial } = yield* snapshots;
      const before = yield* prepare(original);
      expect(before.source).toStartWith("src/hosts/cli.ts ");
      const during = yield* prepare(trial);
      const coordinator = yield* prepare(trial, "coordinator");
      expect(during).toEqual(before);
      expect(coordinator.profile).toBe("coordinator");
      const names = coordinator.source
        .trimEnd()
        .split("\n")
        .map((line) => line.split(" ")[0]);
      // The build container receives only these files. A module that the Worker
      // imports and the builder does not stage stops every coordinator build.
      const { metafile } = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [coordinatorEntry],
          target: "browser",
          packages: "external",
          metafile: true,
        }),
      );
      ok(metafile);
      const imported = Object.keys(metafile.inputs);
      const isTrial = (name = "") => name.startsWith(trialRoot);
      expect(new Set(names.filter(isTrial))).toEqual(
        new Set([...imported.filter(isTrial), trialPath("tsconfig.json")]),
      );
      expect(
        imported.filter((name) => !isTrial(name) && !name.startsWith("src/")),
      ).toEqual([]);
      // Listing a synthetic module must not be enough to ship it.
      expect(
        names.filter((name = "") =>
          /(?:fixture|\.test|\/trial-[^/]*)\.ts$/.test(name),
        ),
      ).toEqual([]);
      expect(names).toContain("src/hosts/cli.ts");
      for (const name of trialPins) {
        expect(coordinator.dependencies).toContain(
          " > " + trialPath(name) + "\n",
        );
        expect(names).not.toContain(trialPath(name));
      }

      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-transition-"))),
        (root) =>
          Effect.sync(() => rmSync(root, { recursive: true, force: true })),
      );
      // Use synthetic compiler output with the real fingerprint, archive and
      // recovery checks. No Docker or provider access.
      const save = (snapshot: Snapshot, inputs: typeof before) =>
        buildPair(dir, snapshot.revision, "arm64", inputs).pipe(
          Effect.provideService(
            SelfBuilder,
            SelfBuilder.of({
              compile: ({ profile }) =>
                Effect.succeed({
                  worker: Buffer.from("worker-" + (profile ?? "pilot")),
                  cli: Buffer.from("cli-" + snapshot.revision),
                }),
            }),
          ),
        );
      const retained = yield* save(original, before);
      const successor = yield* save(trial, during);
      const signed = yield* save(trial, coordinator);
      expect(successor.fingerprint).not.toBe(retained.fingerprint);
      expect(signed.fingerprint).not.toBe(successor.fingerprint);
      expect(signed.cliDigest).toBe(successor.cliDigest);
      expect(
        (yield* Effect.flip(
          loadPair(dir, original.revision, successor.fingerprint),
        )).phase,
      ).toBe("store");
      expect(
        (yield* Effect.flip(loadPair(dir, trial.revision, signed.fingerprint)))
          .phase,
      ).toBe("store");
      expect(
        (yield* Effect.flip(
          loadPair(dir, trial.revision, successor.fingerprint, "coordinator"),
        )).phase,
      ).toBe("store");
      const loaded = yield* loadPair(
        dir,
        trial.revision,
        signed.fingerprint,
        "coordinator",
      );
      expect(loaded.manifest.profile).toBe("coordinator");
      expect(loaded.manifestBytes).toEqual(readFileSync(signed.manifestPath));
      expect(sha(loaded.worker)).toBe(signed.moduleDigest);
      const restored = yield* loadPair(
        dir,
        original.revision,
        retained.fingerprint,
      );
      expect(sha(restored.worker)).toBe(retained.moduleDigest);
      expect(sha(restored.cli)).toBe(retained.cliDigest);
      expect(restored.manifestBytes.toString()).not.toContain('"profile"');
      expect(yield* prepare(original)).toEqual(before);
    }).pipe(Effect.scoped),
  ));
