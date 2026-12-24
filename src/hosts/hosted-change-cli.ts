import { Console, Effect, Schema, SchemaTransformation } from "effect";

import { Change, PlanError } from "../preview-plan/index.ts";
import { gatewayControl } from "./cloud.ts";
import {
  ChangeDecision,
  ChangeQuery,
  ChangeSequence,
  ChangeWrite,
  Comparison,
  SyncChange,
} from "./hosted-change.ts";
import { readAgreement } from "./preview.ts";

const failed = (phase: PlanError["phase"]) => PlanError.make({ phase });
const invalid = () => failed("arguments");
export const ExpectedSequence = Schema.String.check(
  Schema.isPattern(/^(0|[1-9][0-9]*)$/),
).pipe(Schema.decodeTo(ChangeSequence, SchemaTransformation.numberFromString));
const Workspace = Schema.fromJsonString(
  Schema.Struct({ change: Schema.Unknown }),
);
const matchesLength = (args: readonly string[], length: number) =>
  args.length === length ||
  (args.length === length + 1 && args.at(-1) === "--json");

const prepareWrite = Effect.fn("cli.hostedChangeWrite")(function* (
  args: readonly string[],
) {
  const [action, target] = args;
  if (action === "sync" && target && matchesLength(args, 3)) {
    const expected = yield* Schema.decodeUnknownEffect(ExpectedSequence)(
      args[2],
    ).pipe(Effect.mapError(invalid));
    const { source } = yield* readAgreement(target, 1024 * 1024);
    const workspace = yield* Schema.decodeEffect(Workspace)(source).pipe(
      Effect.mapError(() => failed("proposal")),
    );
    const change = yield* Schema.decodeUnknownEffect(Change)(workspace.change, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failed("proposal")));
    return yield* Schema.decodeEffect(SyncChange)({
      action,
      expected,
      change: { ...change, evidence: [], selections: [], legacyImports: [] },
    }).pipe(Effect.mapError(() => failed("proposal")));
  }
  if ((action !== "approve" && action !== "select") || !matchesLength(args, 6))
    return yield* invalid();
  const [, changeId, candidateId, sequence, review, reason] = args;
  const expected = yield* Schema.decodeUnknownEffect(ExpectedSequence)(
    sequence,
  ).pipe(Effect.mapError(invalid));
  return yield* Schema.decodeUnknownEffect(ChangeDecision)({
    action,
    changeId,
    candidateId,
    expected,
    review,
    reason,
  }).pipe(Effect.mapError(invalid));
});

function confirms(
  input: typeof ChangeDecision.Type,
  result: typeof Comparison.Type,
) {
  const row = result.candidates.find(
    (c) => c.pin.candidateId === input.candidateId,
  );
  if (
    !row ||
    result.sequence !== input.expected + 1 ||
    result.review === input.review ||
    row.approvalStatus !== "current"
  )
    return false;
  const record = input.action === "approve" ? row.approval : result.selection;
  if (
    !record ||
    record.reason !== input.reason ||
    record.generation !== row.pin.generation ||
    record.revision !== row.pin.revision
  )
    return false;
  return (
    input.action === "approve" ||
    (result.selection?.current &&
      result.selection.candidateId === input.candidateId)
  );
}

export const hostedChangeCommand = Effect.fn("cli.hostedChange")(function* (
  args: readonly string[],
) {
  const [action, value] = args;
  const input =
    action === "compare" && matchesLength(args, 2)
      ? yield* Schema.decodeUnknownEffect(ChangeQuery)({
          changeId: value,
        }).pipe(Effect.mapError(invalid))
      : yield* prepareWrite(args);
  const changeId = "change" in input ? input.change.changeId : input.changeId;
  const path = "/p/change";
  const result =
    "action" in input
      ? yield* gatewayControl(
          path,
          Comparison,
          yield* Schema.encodeEffect(Schema.fromJsonString(ChangeWrite))(
            input,
          ).pipe(Effect.mapError(invalid)),
        )
      : yield* gatewayControl(
          path + "?" + new URLSearchParams({ changeId }).toString(),
          Comparison,
        );
  if (result.proposal.changeId !== changeId) return yield* failed("release");
  if (Schema.is(ChangeDecision)(input) && !confirms(input, result))
    return yield* failed("release");
  const output = yield* Schema.encodeEffect(Schema.fromJsonString(Comparison))(
    result,
  ).pipe(Effect.mapError(() => failed("output")));
  return yield* Console.log(output);
});
