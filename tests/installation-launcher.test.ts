import { expect, test } from "bun:test";
import { ok } from "node:assert";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { claimFirstOwner, OwnerRecord } from "../src/hosts/first-owner.ts";
import { inspectInstallation } from "../src/hosts/installation.ts";
import { request } from "./first-owner-fixture.ts";
import { empty, pin, reader, target } from "./installation-fixture.ts";
import { launcherDigest } from "./installation-launcher-fixture.ts";
import {
  fresh,
  readReady,
  Snapshot,
} from "./provision-installation-fixture.ts";
import { handoff } from "./provision-owner-fixture.ts";
import { sign } from "./site-fixture.ts";

const prepare = Effect.fnUntraced(function* (root: string, native: boolean) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  // No fallback PATH or inherited credentials. The only download is local.
  for (const name of [
    "cat",
    "chmod",
    "dirname",
    "jq",
    "mktemp",
    "rm",
    "uname",
    Bun.which("sha256sum") ? "sha256sum" : "shasum",
  ]) {
    const path = Bun.which(name);
    ok(path);
    symlinkSync(path, join(bin, name));
  }
  if (!native) {
    symlinkSync(process.execPath, join(bin, "bun"));
    const observer = join(bin, "observe.ts");
    copyFileSync(
      join(import.meta.dir, "installation-signal-fixture.ts"),
      observer,
    );
    chmodSync(observer, 0o700);
  }
  const platform = process.platform + "-" + process.arch;
  const url =
    "https://github.com/aiconsultancy/laranja/releases/download/" +
    pin.version +
    "/laranja-" +
    platform;
  writeFileSync(
    join(bin, "curl"),
    [
      "#!/bin/bash",
      "set -eu",
      '[[ -z ${CLOUDFLARE_API_TOKEN:-} && "${!#}" == "' + url + '" ]]',
      "exec cat release",
    ].join("\n"),
    { mode: 0o700 },
  );
  copyFileSync(
    join(import.meta.dir, "../bootstrap.sh"),
    join(root, "bootstrap.sh"),
  );
  const release = join(root, "release");
  const built = yield* Effect.promise(() =>
    Bun.build({
      entrypoints: [join(import.meta.dir, "installation-launcher-fixture.ts")],
      target: "bun",
      ...(native
        ? {
            compile: {
              outfile: release,
              executablePath: process.execPath,
              autoloadDotenv: false,
              autoloadBunfig: false,
            },
          }
        : { banner: "#!/usr/bin/env observe.ts" }),
    }),
  );
  const [executable] = built.outputs;
  ok(built.success && executable && built.outputs.length === 1);
  if (!native)
    writeFileSync(
      release,
      new Uint8Array(yield* Effect.promise(() => executable.arrayBuffer())),
    );
  // For a native compile Bun's build output describes the embedded code.
  // Pin the complete executable on disk, including the host runtime.
  const digest = launcherDigest(release);
  writeFileSync(
    join(root, "bootstrap.lock"),
    [pin.version, platform, digest].join(" ") + "\n",
  );
  return { bin, digest };
});

const optIn = process.env["LARANJA_TEST_NATIVE_BOOTSTRAP"];
ok(
  optIn === undefined || optIn === "1",
  "Set LARANJA_TEST_NATIVE_BOOTSTRAP=1 or leave it unset",
);
const builds = optIn ? ["bundle", "native"] : ["bundle"];
test.each(builds)(
  "the verified launcher resumes the same journal and reports only a verified owner state across processes (%s)",
  (build) =>
    Effect.gen(function* () {
      const seed = yield* Effect.acquireDisposable(Effect.sync(() => fresh()));
      const root = dirname(seed.filename);
      seed.close();
      const native = build === "native";
      const { bin, digest } = yield* prepare(root, native);
      const measure = () => ({
        ...pin,
        cliDigest: launcherDigest(join(root, "release")),
      });
      const proposed = yield* inspectInstallation(target).pipe(
        Effect.provide(reader(empty, measure())),
      );
      ok(proposed.state === "new");
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const run = (
        scenario: "interrupt" | "denied" | "normal",
        owner = target.owner,
      ) => {
        writeFileSync(join(root, "scenario"), scenario);
        writeFileSync(
          join(root, "clock"),
          String((scenario === "interrupt" ? now - 60 : now) * 1000),
        );
        writeFileSync(join(root, "calls"), "");
        if (!native) writeFileSync(join(root, "signals"), "");
        const result = Bun.spawnSync(
          [
            "/bin/bash",
            "./bootstrap.sh",
            "install",
            "--account",
            target.account,
            "--host",
            target.host,
            "--owner",
            owner,
          ],
          {
            cwd: root,
            env: {
              PATH: bin,
              HOME: root,
              TMPDIR: root,
              TMP: root,
              TEMP: root,
              CLOUDFLARE_API_TOKEN: "synthetic-only",
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 40_000,
            killSignal: "SIGKILL",
          },
        );
        if (!native)
          expect(readFileSync(join(root, "signals"), "utf8")).toBe(
            scenario === "interrupt" ? "install SIGKILL\n" : "",
          );
        const calls = readFileSync(join(root, "calls"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(" "));
        expect(new Set(calls.map(([, pid]) => pid)).size).toBe(calls.length);
        for (const [, , kind, measured] of calls) {
          expect(kind).toBe(build);
          expect(measured).toBe(digest);
        }
        const output = result.stdout.toString() + result.stderr.toString();
        expect(output).not.toContain("synthetic-only");
        if (result.exitCode !== 0) expect(output).not.toContain("Sign in");
        return {
          output,
          exit: result.exitCode,
          calls: calls.map(([command]) => command),
        };
      };
      const read = () => {
        using db = seed.reopen();
        return readReady(db);
      };
      const receipt = join(root, "original");
      const release = join(root, "release");
      const { size } = statSync(release);
      appendFileSync(release, "\n");
      const bad = run("normal");
      expect(bad.exit).toBe(1);
      expect(bad.output).toContain("release checksum mismatch");
      expect(bad.calls).toEqual([]);
      truncateSync(release, size);
      const interrupted = run("interrupt");
      expect(interrupted.output).toContain("install failed");
      expect(interrupted.exit).toBe(1);
      expect(interrupted.calls).toEqual(["inspect", "install"]);
      expect(readFileSync(join(root, "interrupting"), "utf8")).toBe("invite");
      expect(existsSync(receipt)).toBe(false);
      const partial = read();
      const pending = partial.control.invitation;
      ok(pending);
      expect(pending.record.state).toBe("pending");
      expect(pending.reservation.plan).toBe(proposed.plan);
      expect(partial.inventory.journal?.phase).toBe("reserved");
      const foreign = run("normal", "other@example.org");
      expect(foreign.exit).toBe(1);
      expect(foreign.calls).toEqual(["inspect"]);
      expect(read()).toEqual(partial);

      const denied = run("denied");
      expect(denied.output).toContain("verify failed");
      expect(denied.exit).toBe(1);
      expect(denied.calls).toEqual(["inspect", "install", "verify"]);
      const bytes = readFileSync(receipt, "utf8");
      const original = yield* Schema.decodeEffect(
        Schema.fromJsonString(Snapshot),
      )(bytes);
      expect(original.inventory.journal?.phase).toBe("complete");
      expect(original.control.invitation?.record).toEqual(pending.record);
      expect(read()).toEqual(original);

      const confirmed = (status: string) => {
        const result = run("normal");
        expect(result.output).toContain("Owner status: " + status);
        expect(result.output).toContain(
          "Sign in at https://" + target.host + "/",
        );
        expect(result.exit).toBe(0);
        expect(result.calls).toEqual(["inspect", "verify"]);
        expect(readFileSync(receipt, "utf8")).toBe(bytes);
      };
      confirmed("pending");
      const assertion = (subject: string) =>
        Effect.promise(() =>
          sign(subject, {
            identity_provider_id: pending.reservation.provider,
            email_verified: true,
            auth_time: now - 1,
            iat: now,
            exp: now + 600,
          }),
        );
      const clock = yield* TestClock.make();
      yield* clock.setTime(now * 1000);
      // Reconstruct the claim service and close its connection after each
      // request, so replay can only rely on the durable decision.
      const claim = (token: string) =>
        Effect.gen(function* () {
          const db = yield* Effect.acquireDisposable(
            Effect.sync(() => seed.reopen()),
          );
          const { visitor } = yield* handoff(db, original, measure);
          return yield* claimFirstOwner(request(token)).pipe(
            Effect.provide(visitor),
            Effect.provideService(Clock.Clock, clock),
          );
        }).pipe(Effect.scoped);
      expect(
        (yield* Effect.flip(claim(yield* assertion("other")))).reason,
      ).toBe("denied");
      expect(read().control.invitation?.record).toEqual(pending.record);
      const owner = yield* assertion("owner");
      expect(yield* claim(owner)).toBe("claimed");
      const claimed = read();
      expect(claimed.control.invitation?.record).toEqual(
        yield* Schema.decodeEffect(OwnerRecord)({
          state: "claimed",
          reservation: pending.reservation,
          authenticatedAt: now - 1,
          boundAt: now,
        }),
      );
      expect((yield* Effect.flip(claim(owner))).reason).toBe("conflict");
      expect(read()).toEqual(claimed);
      confirmed("claimed");
      expect(read()).toEqual(claimed);
      // The completed journal cannot stand in for the operator's receipt.
      renameSync(receipt, join(root, "retained"));
      const missing = run("normal");
      expect(missing.exit).toBe(1);
      expect(missing.calls).toEqual(["inspect", "verify"]);
      expect(existsSync(receipt)).toBe(false);
      expect(read()).toEqual(claimed);
    }).pipe(Effect.scoped, Effect.runPromise),
  optIn ? 120_000 : 60_000,
);
