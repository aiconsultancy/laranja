import { Console, Effect, Schema } from "effect";

import { Plan, PlanError, plan } from "../preview-plan/index.ts";
import { localGit } from "./git.ts";

const usage = "Usage: laranja plan [--base <revision>] [--json]";
const instructions = {
  arguments: usage,
  head: "Cannot resolve HEAD. Check Git supports --no-lazy-fetch and the repository has a commit. Each Git call has a 15-second timeout.",
  base: "Cannot resolve the base commit. Check the revision and local history.",
  tree: "Cannot read a complete Git tree. Check object availability, size and path encoding.",
  output: "Cannot encode the preview plan.",
};
const invalid = () => PlanError.make({ phase: "arguments" });
const parse = Effect.fn("cli.parse")(function* (args: readonly string[]) {
  if (args[0] !== "plan") return yield* invalid();
  let json = false;
  let base: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--json" && !json) json = true;
    else if (args[i] === "--base" && base === undefined) {
      base = args[++i];
      if (
        !base ||
        base.startsWith("-") ||
        base.includes(":") ||
        base.includes("@{")
      )
        return yield* invalid();
    } else return yield* invalid();
  }
  return { json, base };
});

function render(result: Plan) {
  const rows = [
    "Local preview plan · committed files only",
    "HEAD " + result.head,
  ];
  if (result.base) rows.push("Base " + result.base);
  for (const service of result.services) {
    const why = service.reason === null ? "" : " · " + service.reason;
    rows.push(
      service.action + "  " + service.root + " (" + service.kind + ")" + why,
    );
  }
  if (!result.services.length)
    rows.push("No site, Worker or package markers found.");
  if (result.unmatched)
    rows.push(
      String(result.unmatched) + " unmatched paths. Check shared inputs.",
    );
  rows.push("Advisory only. No tests, builds or deployments ran.");
  return rows.join("\n");
}

const main = Effect.fn("cli.main")(function* (args: readonly string[]) {
  if (args.length === 1 && args[0] === "--help")
    return yield* Console.log(usage);
  const { base, json } = yield* parse(args);
  const result = yield* plan(base);
  if (!json) return yield* Console.log(render(result));
  const output = yield* Schema.encodeEffect(Schema.fromJsonString(Plan))(
    result,
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  yield* Console.log(output);
});

process.exitCode = await Effect.runPromise(
  main(process.argv.slice(2)).pipe(
    Effect.provide(localGit),
    Effect.as(0),
    Effect.catchTag("PlanError", (error) =>
      Console.error(instructions[error.phase]).pipe(Effect.as(1)),
    ),
  ),
);
