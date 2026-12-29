import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { Cause, Clock, Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";

import { claimFirstOwner } from "../src/hosts/first-owner.ts";
import { installationCommand } from "../src/hosts/installation-command.ts";
import {
  InstallationInspection,
  InstallationReader,
  InstallationTarget,
} from "../src/hosts/installation.ts";
import { InstallationVerifier } from "../src/hosts/verify-installation.ts";
import { request } from "./first-owner-fixture.ts";
import { pin, target } from "./installation-fixture.ts";
import {
  fresh,
  operator,
  readReady,
} from "./provision-installation-fixture.ts";
import { handoff } from "./provision-owner-fixture.ts";
import { sign } from "./site-fixture.ts";
import { observedInstallation } from "./verify-installation-fixture.ts";

const args = [
  "--account",
  target.account,
  "--host",
  target.host,
  "--owner",
  target.owner,
  "--version",
  target.version,
  "--json",
];
const inspect = installationCommand(["installation", "inspect", ...args]);
const verify = installationCommand(["installation", "verify", ...args]);
const install = (plan: string, options = args) =>
  installationCommand(["installation", "install", ...options, "--plan", plan]);
const refused = { exitCode: 1, stdout: "" } as const;
const read = Schema.decodeEffect(
  Schema.fromJsonString(InstallationInspection),
  { onExcessProperty: "error" },
);

test("launcher arguments resume the same protected installation, verify the pending owner and preserve the signed claim on repeat", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using first = fresh();
      const destination =
        yield* Schema.decodeEffect(InstallationTarget)(target);
      const clock = yield* TestClock.make();
      const at = Effect.provideService(Clock.Clock, clock);
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      yield* clock.setTime((now - 5) * 1000);
      ok(inspect.operation === "inspect" && verify.operation === "verify");
      const interrupted = operator(first, { stopAfter: "invite" });
      const before = yield* inspect.run.pipe(Effect.provide(interrupted.layer));
      expect(before.exitCode).toBe(0);
      const proposed = yield* read(before.stdout);
      ok(proposed.state === "new");
      expect(proposed).toEqual({
        ...destination,
        state: "new",
        plan: proposed.plan,
      });
      expect(interrupted.writes).toEqual([]);
      const command = install(proposed.plan);
      ok(command.operation === "install");
      expect(
        yield* command.run.pipe(Effect.provide(interrupted.layer), at),
      ).toEqual(refused);
      const pending = readReady(first).control.invitation;
      ok(pending);
      using db = first.reopen();
      const resume = operator(db);
      const partial = yield* inspect.run.pipe(Effect.provide(resume.layer));
      expect(yield* read(partial.stdout)).toEqual({
        ...proposed,
        state: "partial",
      });
      const installed = yield* command.run.pipe(
        Effect.provide(resume.layer),
        at,
      );
      expect(installed.exitCode).toBe(0);
      expect(yield* read(installed.stdout)).toEqual({
        ...destination,
        state: "installed",
      });
      expect(resume.writes).not.toContain("invite");
      const original = readReady(db);
      expect(original.control.invitation?.record).toEqual(pending.record);
      const { reservation } = pending;
      const { visitor, epoch } = yield* handoff(db, original);
      yield* clock.setTime(now * 1000);
      const verifyNow = (healthy: boolean) =>
        verify.run.pipe(
          Effect.provideService(InstallationVerifier, {
            current: () => ({
              ...observedInstallation(reservation, now * 1000).expected,
              epoch: epoch(),
            }),
            probe: (_, probeId) =>
              Effect.sync(() => {
                const { measurement } = observedInstallation(
                  reservation,
                  now * 1000,
                );
                return {
                  ...measurement,
                  probeId,
                  epoch: epoch(),
                  denied: healthy ? measurement.denied : [],
                };
              }),
          }),
          Effect.provide(visitor),
          at,
        );
      expect(yield* verifyNow(false)).toEqual(refused);
      const confirmation = (claim: string) => ({
        exitCode: 0 as const,
        stdout:
          JSON.stringify({
            ...target,
            healthy: true,
            protected: true,
            selfManaged: true,
            claim,
          }) + "\n",
      });
      expect(yield* verifyNow(true)).toEqual(confirmation("pending"));

      const token = yield* Effect.promise(() =>
        sign("owner", {
          identity_provider_id: reservation.provider,
          email_verified: true,
          auth_time: now - 1,
          iat: now,
          exp: now + 60,
        }),
      );
      expect(
        yield* claimFirstOwner(request(token)).pipe(
          Effect.provide(visitor),
          at,
        ),
      ).toBe("claimed");
      const changes = () => db.query("SELECT total_changes()").get();
      const count = changes();
      const repeat = yield* inspect.run.pipe(Effect.provide(visitor));
      expect(repeat).toEqual(installed);
      expect(yield* verifyNow(true)).toEqual(confirmation("claimed"));
      expect(changes()).toEqual(count);

      // Even a delayed install retry cannot reset an established owner.
      expect(yield* command.run.pipe(Effect.provide(resume.layer), at)).toEqual(
        installed,
      );
      expect(changes()).toEqual(count);
    }).pipe(Effect.scoped),
  ));

test("only the launcher vectors are accepted and no caller can supply a pin, credential, owner decision or provider facts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = "f".repeat(64);
      for (const argv of [
        [],
        ["inspect", ...args],
        ["installation", "claim", ...args],
        ["installation", "inspect", ...args.slice(0, -1)],
        ["installation", "install", ...args],
        ["installation", "install", "--plan", plan, ...args],
        ["installation", "install", ...args, "--plan", "abc"],
        ["installation", "inspect", ...args, "--plan", plan],
        ["installation", "verify", ...args, "--owner", target.owner],
        ...["--pin", "--token", "--claim", "--healthy"].map((flag) => [
          "installation",
          "install",
          ...args,
          "--plan",
          plan,
          flag,
          "synthetic",
        ]),
      ]) {
        const command = installationCommand(argv);
        ok(command.operation === "invalid");
        expect(yield* command.run).toEqual(refused);
      }
      ok(inspect.operation === "inspect");
      expect(
        yield* inspect.run.pipe(
          Effect.provideService(InstallationReader, {
            pin,
            read: () => Effect.die("sensitive provider failure"),
          }),
        ),
      ).toEqual(refused);
      const stopped = yield* Effect.exit(
        inspect.run.pipe(
          Effect.provideService(InstallationReader, {
            pin,
            read: () => Effect.interrupt,
          }),
        ),
      );
      expect(
        Exit.isFailure(stopped) && Cause.hasInterrupts(stopped.cause),
      ).toBe(true);
    }),
  ));

test("changed inputs and a changed executable invalidate the inspected plan before any write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const initial = operator(db);
      ok(inspect.operation === "inspect");
      const proposed = yield* read(
        (yield* inspect.run.pipe(Effect.provide(initial.layer))).stdout,
      );
      ok(proposed.state === "new");
      const changed = operator(db, {
        release: { ...pin, cliDigest: "c".repeat(64) },
      });
      const altered = (from: string, to: string) =>
        install(
          proposed.plan,
          args.map((value) => (value === from ? to : value)),
        );
      for (const [command, host] of [
        [altered(target.owner, "other@example.org"), initial],
        [altered(target.host, "another.example.org"), initial],
        [altered(target.account, "d".repeat(32)), initial],
        [altered(target.version, "v1.2.4"), initial],
        [install("a".repeat(64)), initial],
        [install(proposed.plan), changed],
      ] as const) {
        ok(command.operation === "install");
        expect(yield* command.run.pipe(Effect.provide(host.layer))).toEqual(
          refused,
        );
        expect(host.writes).toEqual([]);
      }
      expect(readReady(db).inventory.journal).toBeNull();
    }),
  ));
