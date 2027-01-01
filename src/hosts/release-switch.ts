import { Effect, Layer, Schema } from "effect";

import {
  ReleaseChecks,
  type ReleaseCommand,
  State,
  decideRelease,
  describeSwitch,
} from "../release/index.ts";
import type { verifier } from "./access.ts";
import { releaseSelection } from "./change-coordinator.ts";
import {
  create,
  error,
  load,
  put,
  validateReceipt,
} from "./preview-receipt.ts";
import type { readPilotRelease } from "./production-release.ts";
import {
  readEvidence,
  releaseFailure,
  sameSelection,
} from "./release-evidence.ts";
import {
  archiveRelease,
  readRecord,
  switchMetadata,
} from "./release-history.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
type Current = Effect.Success<ReturnType<typeof readPilotRelease>>;

/** The gateway authorises the actor for this action first. */
export const switchRelease = Effect.fn("release.switch")(function* (
  store: Store,
  { state, etag, release }: Current,
  cmd: typeof ReleaseCommand.Type,
  actor: Actor,
) {
  const pending =
    cmd.action === "promote"
      ? { id: cmd.evidence, proof: yield* readEvidence(store, cmd.evidence) }
      : undefined;
  const checks = Layer.succeed(ReleaseChecks, {
    evidence: (id) =>
      pending?.id === id
        ? Effect.succeed(pending.proof)
        : readEvidence(store, id),
    validateReceipt: (receipt) => validateReceipt(store, receipt),
    verifyArtifact: (digest) =>
      load(store, digest).pipe(
        Effect.map((bundle) => bundle !== undefined),
        Effect.mapError(releaseFailure),
      ),
    release: (generation) => readRecord(store, generation),
  });
  const next = yield* decideRelease(state, cmd, actor).pipe(
    Effect.provide(checks),
  );
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(State))(next);
  const customMetadata = yield* switchMetadata(
    describeSwitch(cmd, actor.principal),
  );
  if (release) yield* archiveRelease(store, state, release);
  // The final journal read admits forward traffic only after receipt and
  // bundle validation. Rollback restores a previously authorised release.
  if (pending) {
    const current = yield* releaseSelection(
      store,
      actor,
      pending.proof.receipt,
    );
    if (!sameSelection(current, pending.proof.selection)) return error(412);
  }
  const switched = yield* put(store, "release", body, {
    ...(etag === undefined ? create : { onlyIf: { etagMatches: etag } }),
    customMetadata,
  });
  return switched ? next : error(409);
});
