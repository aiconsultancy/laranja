import { ok, strictEqual } from "node:assert";
import { realpathSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";

import { Effect, Schema } from "effect";

import { claimFirstOwner, OwnerControl } from "../src/hosts/first-owner.ts";
import { atClaimDispatch, request } from "./first-owner-fixture.ts";
import { fresh, Snapshot } from "./provision-installation-fixture.ts";
import { handoff, install, takeCustody } from "./provision-owner-fixture.ts";

export const receipt = Schema.fromJsonString(
  Schema.Struct({ original: Snapshot, now: Schema.Natural }),
);

function interrupt(phase: "writing" | "committed"): never {
  writeSync(1, "\n" + phase);
  process.kill(process.pid, "SIGKILL");
  throw new Error("expected process termination");
}

if (import.meta.main) {
  const phase = Schema.decodeUnknownSync(
    Schema.Literals(["writing", "committed"]),
  )(process.argv[2]);
  strictEqual(realpathSync(tmpdir()), process.cwd());
  await Effect.runPromise(
    Effect.gen(function* () {
      using seed = fresh();
      const { original, now, clock, login } = yield* install(seed);
      const installed = seed.serialize();
      using operator = takeCustody(seed, original);
      // The parent retains the original receipt before permitting a claim.
      writeSync(1, yield* Schema.encodeEffect(receipt)({ original, now }));
      using db = operator.resume(installed);
      const { visitor } = yield* handoff(db, original);
      if (phase === "writing") {
        // Only the owner record update touches data during a claim. Die
        // inside that transaction, after the independent clock commit.
        db.function("lose_supervisor", () => interrupt("writing"));
        db.run(`CREATE TEMP TRIGGER interrupt_claim AFTER UPDATE OF data ON installation
          BEGIN SELECT lose_supervisor(); END`);
      }
      const control = yield* OwnerControl.pipe(Effect.provide(visitor));
      const stopped = OwnerControl.of({
        ...control,
        store: {
          get: control.store.get,
          submitNow(...args) {
            const submitted = control.store.submitNow(...args);
            ok(submitted);
            strictEqual(phase, "committed");
            return interrupt("committed");
          },
        },
      });
      yield* claimFirstOwner(request(yield* login(1))).pipe(
        Effect.provideService(OwnerControl, stopped),
        Effect.provide(visitor),
        atClaimDispatch(clock, now, now + 5),
      );
    }).pipe(Effect.scoped),
  );
}
