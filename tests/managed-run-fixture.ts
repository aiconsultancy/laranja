import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { initializeManagedRuns } from "../src/hosts/managed-runs.ts";

export const open = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(path)),
    (db) => Effect.sync(() => db.close()),
  ).pipe(
    Effect.tap((db) =>
      Effect.sync(() =>
        db.exec(
          "PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON",
        ),
      ),
    ),
  );
export const database = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-managed-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  const path = join(root, "tests.sqlite");
  yield* open(path).pipe(Effect.flatMap(initializeManagedRuns), Effect.scoped);
  return path;
});
