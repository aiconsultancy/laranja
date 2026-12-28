import { Console, Effect, Schema } from "effect";

import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { inspectProduction } from "../../src/hosts/measure-site.ts";
import { Origin } from "../../src/hosts/release-origin.ts";
import { Generation, Principal, Ticket } from "../../src/release/index.ts";
import { Report } from "./authority.ts";
import { Target } from "./delivery.ts";

const site = [Origin, ProductionEnvironment, Principal] as const;
const configuration = Schema.Union([
  Schema.Tuple(site),
  Schema.Tuple([
    ...site,
    Schema.Literal("--confirm-mismatch"),
    Ticket.fields.artifactDigest,
  ]),
]);
const decode = Schema.decodeEffect(Schema.fromJsonString(Target), {
  onExcessProperty: "error",
});
const invalid = "Invalid observation input";

// Only the trusted installation supplies the origin, scope and observer.
// The execution record cannot select a destination or supply a verdict.
export const measureApplied = Effect.fn("observer.measureApplied")(function* (
  args: readonly string[],
  body: string,
  inspect: typeof inspectProduction = inspectProduction,
) {
  const [origin, scope, observer, , mismatch] =
    yield* Schema.decodeUnknownEffect(configuration)(args);
  const target = yield* decode(body);
  if (
    !observer.startsWith("service:") ||
    String(scope) !== target.scope ||
    target.generation === 0 ||
    target.plan.kind !== "static" ||
    !target.plan.evidence
  )
    return yield* Effect.fail(invalid);
  const generation = yield* Schema.decodeEffect(Generation)(target.generation);
  const expected = yield* Schema.decodeEffect(Ticket.fields.artifactDigest)(
    target.plan.release,
  );
  const observation = yield* inspect(origin, generation, expected, mismatch);
  return yield* Schema.decodeEffect(Report)({
    observer,
    target,
    ...observation,
  });
});

if (import.meta.main) {
  const main = Effect.gen(function* () {
    const [file, ...args] = Bun.argv.slice(2);
    if (!file) return yield* Effect.fail(invalid);
    const input = Bun.file(file);
    if (input.size > 4096) return yield* Effect.fail(invalid);
    const body = yield* Effect.tryPromise({
      try: () => input.text(),
      catch: () => invalid,
    });
    const report = yield* measureApplied(args, body);
    yield* Console.log(
      yield* Schema.encodeEffect(Schema.fromJsonString(Report))(report),
    );
  });
  await Effect.runPromise(
    main.pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          process.exitCode = 1;
          yield* Console.error(
            "No observation. The requested observation was inconclusive or the input is invalid. Check the target, public route and served files.",
          );
        }),
      ),
    ),
  );
}
