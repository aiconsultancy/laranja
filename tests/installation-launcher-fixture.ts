import { ok, strictEqual } from "node:assert";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";

import { Clock, Config, Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";

import { sha } from "../src/hosts/build.ts";
import { installationCommand } from "../src/hosts/installation-command.ts";
import { InstallationReader } from "../src/hosts/installation.ts";
import { InstallationVerifier } from "../src/hosts/verify-installation.ts";
import { pin, reader } from "./installation-fixture.ts";
import {
  operator,
  readReady,
  Snapshot,
} from "./provision-installation-fixture.ts";
import { InstallationJournal } from "./provision-journal.ts";
import { handoff } from "./provision-owner-fixture.ts";
import { observedInstallation } from "./verify-installation-fixture.ts";

const receipt = Schema.fromJsonString(Snapshot);
const launch = Effect.gen(function* () {
  strictEqual(realpathSync(tmpdir()), process.cwd());
  ok((yield* Config.String("CLOUDFLARE_API_TOKEN")) === "synthetic-only");
  const file = process.argv[1];
  ok(file);
  const measure = () => ({ ...pin, cliDigest: sha(readFileSync(file)) });
  const command = installationCommand(process.argv.slice(2));
  appendFileSync("calls", command.operation + " " + process.pid + "\n");
  if (command.operation === "invalid") return yield* command.run;
  const mode = yield* Schema.decodeUnknownEffect(
    Schema.Literals(["interrupt", "denied", "normal"]),
  )(readFileSync("scenario", "utf8"));
  const at = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Natural))(
    readFileSync("clock", "utf8"),
  );
  const clock = yield* TestClock.make();
  yield* clock.setTime(at);
  const timed = Effect.provideService(Clock.Clock, clock);
  using db = InstallationJournal.forLauncher();
  const original = existsSync("original")
    ? yield* Schema.decodeEffect(receipt)(readFileSync("original", "utf8"), {
        onExcessProperty: "error",
      })
    : undefined;
  if (command.operation === "inspect") {
    if (!original)
      return yield* command.run.pipe(
        Effect.provide(reader(readReady(db).inventory, measure())),
      );
    const services = yield* handoff(db, original, measure);
    return yield* command.run.pipe(
      Effect.provideService(InstallationReader, services.reader),
    );
  }
  if (command.operation === "verify") {
    ok(original);
    const { invitation } = original.control;
    ok(invitation);
    const { visitor, epoch } = yield* handoff(db, original, measure);
    const { expected } = observedInstallation(
      invitation.reservation,
      at,
      measure().cliDigest,
    );
    return yield* command.run.pipe(
      Effect.provideService(InstallationVerifier, {
        current: () => ({ ...expected, epoch: epoch() }),
        probe: (_, probeId) =>
          Effect.sync(() => {
            const live = readReady(db).control.invitation;
            ok(live);
            const { measurement } = observedInstallation(
              live.reservation,
              at,
              sha(readFileSync("release")),
            );
            return {
              ...measurement,
              probeId,
              epoch: epoch(),
              challenge:
                mode === "denied"
                  ? { ...measurement.challenge, status: 403 }
                  : measurement.challenge,
            };
          }),
      }),
      Effect.provide(visitor),
      timed,
    );
  }
  ok(!original);
  const installer = operator(db, {
    release: measure(),
    measure,
    ...(mode === "interrupt" && { stopAfter: "invite" }),
  });
  const result = yield* command.run.pipe(
    Effect.provide(installer.layer),
    timed,
  );
  if (mode === "interrupt" && installer.writes.includes("invite")) {
    // The seed transaction has committed. Lose this installer before its reply.
    process.kill(process.pid, "SIGKILL");
    return yield* Effect.die("expected interruption");
  }
  if (result.exitCode === 0)
    writeFileSync(
      "original",
      yield* Schema.encodeEffect(receipt)(readReady(db)),
      { flag: "wx" },
    );
  return result;
});

if (import.meta.main) {
  const result = await Effect.runPromiseExit(launch.pipe(Effect.scoped));
  process.exitCode = Exit.isSuccess(result) ? result.value.exitCode : 1;
  if (Exit.isSuccess(result) && result.value.exitCode === 0)
    writeSync(1, result.value.stdout);
}
