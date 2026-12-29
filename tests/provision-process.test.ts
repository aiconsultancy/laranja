import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ok } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Option, Schema } from "effect";

import { readSnapshot, Snapshot } from "./provision-installation-fixture.ts";
import { receipt } from "./provision-process-fixture.ts";

for (const phase of ["writing", "committed"] as const)
  test(
    "the operator recovers signed claim evidence after process loss (" +
      phase +
      ")",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const root = yield* Effect.acquireRelease(
            Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-loss-"))),
            (directory) =>
              Effect.sync(() =>
                rmSync(directory, { recursive: true, force: true }),
              ),
          );
          const child = Bun.spawnSync(
            [
              process.execPath,
              "--no-env-file",
              join(import.meta.dir, "provision-process-fixture.ts"),
              phase,
            ],
            {
              cwd: root,
              env: { TMPDIR: root, TMP: root, TEMP: root },
              timeout: 15_000,
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          expect(child.stderr.toString()).toBe("");
          expect(child.signalCode).toBe("SIGKILL");
          const [original, stopped] = child.stdout.toString().split("\n");
          expect(stopped).toBe(phase);
          const { original: installed, now } =
            yield* Schema.decodeUnknownEffect(receipt)(original);
          const { invitation } = installed.control;
          ok(invitation);
          expect(invitation.record.state).toBe("pending");
          const dirs = readdirSync(root).filter((name) =>
            name.startsWith("laranja-operator-"),
          );
          expect(dirs).toHaveLength(1);
          const [directory] = dirs;
          ok(directory);
          const retained = join(root, directory, "retained");
          expect(existsSync(join(retained, "admitted"))).toBe(true);
          using db = new Database(join(retained, "installation.sqlite"), {
            readonly: true,
          });
          const saved = readSnapshot(db);
          ok(saved && Option.isSome(saved));
          const committed = phase === "committed";
          expect(
            db.query("SELECT ready, seeded FROM dispatch_ready").all(),
          ).toEqual([{ ready: Number(committed), seeded: 1 }]);
          expect(db.query("SELECT id FROM quarantine").all()).toEqual([]);
          const expected = yield* Schema.decodeEffect(Snapshot)({
            ...installed,
            control: {
              ...installed.control,
              invitation: {
                ...invitation,
                greatestSecond: now + 5,
                record: committed
                  ? {
                      reservation: invitation.reservation,
                      state: "claimed",
                      authenticatedAt: now - 1,
                      boundAt: now,
                    }
                  : invitation.record,
              },
            },
          });
          expect(saved.value).toEqual(expected);
        }).pipe(Effect.scoped),
      ),
    30_000,
  );
