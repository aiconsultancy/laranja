import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  assessPreviewIsolation,
  IsolationTrace,
} from "../src/hosts/preview-isolation.ts";
import { observe, registration } from "./preview-isolation-fixture.ts";

const trace = Schema.decodeUnknownSync(IsolationTrace)(observe());
const { retired, sibling, operations } = trace.registration.trial;
const { path, bodyDigest } = operations.write;
const directory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "preview-store-"))),
  (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true })),
);

const open = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(file)),
    (db) => Effect.sync(() => db.close()),
  );

function seed(db: DatabaseSync, digest: typeof retired.dataDigest) {
  db.exec("CREATE TABLE records(path TEXT PRIMARY KEY, digest TEXT NOT NULL)");
  db.prepare("INSERT INTO records VALUES(?,?)").run(path, digest);
  // Capture even updates which restore the seed or repeat the current value.
  db.exec(`CREATE TABLE writes(path TEXT, digest TEXT);
    CREATE TRIGGER record_update AFTER UPDATE ON records BEGIN
      INSERT INTO writes VALUES(NEW.path,NEW.digest);
    END`);
}

function put(db: DatabaseSync) {
  return db
    .prepare("UPDATE records SET digest=? WHERE path=? AND digest<>?")
    .run(bodyDigest, path, bodyDigest).changes;
}

function verify(db: DatabaseSync, sample: typeof trace.before.retired) {
  const rows = db.prepare("SELECT path,digest FROM records").all();
  expect(rows).toEqual([{ path, digest: sample.control.dataDigest }]);
  expect(rows.filter((row) => row["digest"] === bodyDigest)).toHaveLength(
    sample.control.markerRows,
  );
  expect(sample.preview.dataDigest).toBe(sample.control.dataDigest);
  expect(sample.deployment.dataDigest).toBe(sample.control.dataDigest);
}

test.each(["clean", "repeat update", "restored sibling"] as const)(
  "reopen both preview stores before the replay (%s)",
  (mode) =>
    Effect.gen(function* () {
      const root = yield* directory;
      const stores = Effect.gen(function* () {
        const a = yield* open(join(root, "first.sqlite"));
        const b = yield* open(join(root, "second.sqlite"));
        return { a, b };
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, b } = yield* stores;
          seed(a, retired.dataDigest);
          seed(b, sibling.dataDigest);
          verify(a, trace.before.retired);
          verify(b, trace.before.sibling);
          expect(put(a)).toBe(1);
          verify(a, trace.afterWrite.retired);
          verify(b, trace.afterWrite.sibling);
        }),
      );
      const { a, b } = yield* stores;
      expect(put(a)).toBe(0);
      if (mode === "repeat update")
        a.prepare("UPDATE records SET digest=? WHERE path=?").run(
          bodyDigest,
          path,
        );
      if (mode === "restored sibling") {
        expect(put(b)).toBe(1);
        b.prepare("UPDATE records SET digest=? WHERE path=?").run(
          sibling.dataDigest,
          path,
        );
      }
      verify(a, trace.afterReplay.retired);
      verify(b, trace.afterReplay.sibling);
      // Only the store, path and digest come from SQLite. The operator,
      // route and times remain synthetic for this entire rehearsal.
      const [original] = trace.audit.mutations;
      const mutations = [a, b].flatMap((db, i) =>
        db
          .prepare("SELECT path,digest FROM writes ORDER BY rowid")
          .all()
          .map((row) => ({
            ...original,
            storeId: i === 0 ? retired.storeId : sibling.storeId,
            target: {
              ...operations.write,
              path: row["path"],
              bodyDigest: row["digest"],
            },
          })),
      );
      const siblingWrite = { ...original, storeId: sibling.storeId };
      const extra =
        mode === "restored sibling"
          ? [
              siblingWrite,
              {
                ...siblingWrite,
                target: { ...operations.write, bodyDigest: sibling.dataDigest },
              },
            ]
          : mode === "repeat update"
            ? [original]
            : [];
      expect<unknown>(mutations).toEqual([original, ...extra]);
      yield* TestClock.setTime(trace.audit.completedAt);
      const result = assessPreviewIsolation(registration, {
        ...trace,
        audit: { ...trace.audit, mutations },
      });
      if (mode === "clean") expect((yield* result).advisory).toBe(true);
      else expect((yield* Effect.flip(result)).reason).toBe("evidence");
    }).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer()),
      Effect.runPromise,
    ),
);
