import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { sha } from "../src/hosts/build.ts";
import { localGit, readAsset } from "../src/hosts/git.ts";
import {
  buildPair,
  dependencyPins,
  loadPair,
  SelfBuilder,
  selfInputs,
} from "../src/hosts/self-build.ts";
import {
  PlanError,
  RepositoryPath,
  Revision,
  Snapshots,
  type Snapshot,
} from "../src/preview-plan/index.ts";

// Test expectations only. The trial stays outside the self-build install stage.
const trialPins = {
  "package.json":
    "d34d1901a0df21b2560ef5007b843ca5c69660b40869c20dccd940b60828f305",
  "bun.lock":
    "5a2cdbe52076f78ea204c20453bfa352b5554ab7f5718d97ce3120eb8c93b579",
  "patches/domain-beta-88.patch":
    "c1720e922b30a830e84cde154ebb3b1080a9421810bef1cf1812674a9c4e092f",
};
const trialPath = (name: string) =>
  RepositoryPath.make("engineering/coordinator/" + name);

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
  for (const name of Object.keys(trialPins)) {
    const path = trialPath(name);
    overlap.set(path, entry(committed.files, path));
  }
  return {
    original: { revision: Revision.make("a".repeat(40)), files },
    trial: { revision: Revision.make("b".repeat(40)), files: overlap },
  };
}).pipe(Effect.provide(localGit));

function prepare(snapshot: Snapshot) {
  const head = Effect.succeed(snapshot);
  return selfInputs(snapshot.revision).pipe(
    Effect.provideService(Snapshots, Snapshots.of({ head, base: () => head })),
  );
}

// Require the complete second set explicitly. Never fall back to the legacy
// profile when the requested trial is missing or has drifted.
const rehearse = Effect.fn("test.dependencyTransition")(function* (
  snapshot: Snapshot,
) {
  const inputs = yield* prepare(snapshot);
  for (const [name, digest] of Object.entries(trialPins)) {
    const file = snapshot.files.get(trialPath(name));
    if (!file?.regular || sha(yield* readAsset(file.entryIdentity)) !== digest)
      return yield* PlanError.make({ phase: "dependencies" });
  }
  return inputs;
});

test("the trial requires both complete sets and the old builder rejects root substitutions", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { original, trial } = yield* snapshots;
      expect((yield* Effect.flip(rehearse(original))).phase).toBe(
        "dependencies",
      );
      for (const name of Object.keys(trialPins)) {
        const path = trialPath(name);
        const files = new Map(trial.files);
        files.delete(path);
        expect((yield* Effect.flip(rehearse({ ...trial, files }))).phase).toBe(
          "dependencies",
        );
        files.set(path, entry(original.files, "bun.lock"));
        expect((yield* Effect.flip(rehearse({ ...trial, files }))).phase).toBe(
          "dependencies",
        );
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
        expect((yield* Effect.flip(rehearse(changed))).phase).toBe(
          "dependencies",
        );
      }
    }),
  ));

test("the old builder sees identical inputs during overlap and retains the original pair for recovery", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { original, trial } = yield* snapshots;
      const before = yield* prepare(original);
      expect(before.source).toStartWith("src/hosts/cli.ts ");
      const during = yield* rehearse(trial);
      expect(during).toEqual(before);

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
              compile: () =>
                Effect.succeed({
                  worker: Buffer.from("worker-" + snapshot.revision),
                  cli: Buffer.from("cli-" + snapshot.revision),
                }),
            }),
          ),
        );
      const retained = yield* save(original, before);
      const successor = yield* save(trial, during);
      expect(successor.fingerprint).not.toBe(retained.fingerprint);
      expect(
        (yield* Effect.flip(
          loadPair(dir, original.revision, successor.fingerprint),
        )).phase,
      ).toBe("store");
      const restored = yield* loadPair(
        dir,
        original.revision,
        retained.fingerprint,
      );
      expect(sha(restored.worker)).toBe(retained.moduleDigest);
      expect(sha(restored.cli)).toBe(retained.cliDigest);
      expect(yield* prepare(original)).toEqual(before);
    }).pipe(Effect.scoped),
  ));
