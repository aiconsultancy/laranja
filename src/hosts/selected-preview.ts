import { Console, Effect, Schema } from "effect";

import {
  CandidateId,
  CandidatePin,
  PlanError,
  Proposal,
} from "../preview-plan/index.ts";
import { gatewayControl } from "./cloud.ts";
import { ExpectedSequence } from "./hosted-change-cli.ts";
import {
  ChangeSequence,
  Comparison,
  ReviewDigest,
  selectedPin,
} from "./hosted-change.ts";
import { agreement, candidate, publishSite } from "./preview.ts";
import { Receipt } from "./release.ts";

const request = Schema.Tuple([
  Schema.NonEmptyString,
  CandidateId,
  ExpectedSequence,
  ReviewDigest,
]);
const result = Schema.Struct({
  ...Receipt.fields,
  pin: CandidatePin,
  sequence: ChangeSequence,
  review: ReviewDigest,
  url: Schema.String,
  transfer: Schema.Literals(["uploaded", "reused"]),
  nextAction: Schema.Literal("verify-candidate"),
});
const sameProposal = Schema.toEquivalence(Proposal);
const samePin = Schema.toEquivalence(CandidatePin);
const failure = (phase: PlanError["phase"]) => PlanError.make({ phase });

export const selectedPreview = Effect.fn("cli.selectedPreview")(function* (
  args: readonly string[],
) {
  const values = args.at(-1) === "--json" ? args.slice(0, -1) : args;
  const [path, id, sequence, review] = yield* Schema.decodeUnknownEffect(
    request,
  )(values).pipe(Effect.mapError(() => failure("arguments")));
  const change = yield* agreement(path);
  const query = new URLSearchParams({ changeId: change.proposal.changeId });
  const read = Effect.fn("preview.readSelection")(function* () {
    const view = yield* gatewayControl(
      "/p/change?" + query.toString(),
      Comparison,
    );
    if (view.sequence !== sequence || view.review !== review)
      return yield* failure("changed");
    if (
      view.proposalDigest !== change.proposalDigest ||
      !sameProposal(view.proposal, change.proposal)
    )
      return yield* failure("mismatch");
    const pin = selectedPin(view, id);
    if (!pin) return yield* failure("changed");
    return pin;
  });
  const pin = yield* read();
  const site = yield* candidate(pin.root);
  if (site.head !== pin.revision) return yield* failure("candidate");
  if (!samePin(pin, yield* read())) return yield* failure("changed");
  const { report, ticket } = yield* publishSite(change, site, true);
  // Publication and the Change journal are separate writes. A concurrent
  // decision can leave a private ticket but must not yield a successful handover.
  if (!samePin(pin, yield* read())) return yield* failure("changed");
  const output = yield* Schema.decodeUnknownEffect(result)({
    ...report,
    ...ticket,
    pin,
    sequence,
    review,
    nextAction: "verify-candidate",
  }).pipe(Effect.mapError(() => failure("output")));
  return yield* Console.log(
    yield* Schema.encodeEffect(Schema.fromJsonString(result))(output).pipe(
      Effect.mapError(() => failure("output")),
    ),
  );
});
