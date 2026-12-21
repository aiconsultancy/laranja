import { Console, Effect, Layer, Schema } from "effect";

import { GitRef, Plan, PlanError, plan } from "../preview-plan/index.ts";
import { isolated } from "./build.ts";
import { cloud } from "./cloud.ts";
import { localGit } from "./git.ts";
import { preview } from "./preview.ts";

const usage =
  "Usage: laranja plan [--base <revision>] [--json]\n       laranja preview <proposal.json> --root <site> [--build | --cloudflare] [--json]";
const instructions = {
  arguments: usage,
  store:
    "Build store is busy, inaccessible or corrupt. Check ~/.laranja-builds-v1 and its locks.",
  build:
    "Isolated build failed. Check Docker, the pinned image and the 2 MiB site limit.",
  cloud:
    "Check CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN and your workers.dev subdomain.",
  publish: "Worker publication failed. Check the named preview in Cloudflare.",
  cleanup: "Preview removal failed. Remove the named preview in Cloudflare.",
  proposal:
    "Cannot read proposal. Supply a valid local JSON agreement up to 64 KiB. See examples/change.json.",
  static: "Choose a committed static site root from laranja plan.",
  asset:
    "Cannot read a regular committed asset. Check non-empty index.html and optional styles.css (16 MiB each).",
  listen: "Cannot start a loopback preview.",
  verify: "Preview failed its HTTP content check.",
  head: "Cannot resolve HEAD. Check Git supports --no-lazy-fetch and the repository has a commit. Each Git call has a 15-second timeout.",
  base: "Cannot resolve the base commit. Check the revision and local history.",
  tree: "Cannot read a complete Git tree. Check object availability, size and path encoding.",
  output: "Cannot encode the preview result.",
};
const invalid = () => PlanError.make({ phase: "arguments" });
const parse = Effect.fn("cli.parse")(function* (args: readonly string[]) {
  if (args[0] !== "plan") return yield* invalid();
  let json = false;
  let base: typeof GitRef.Type | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--json" && !json) json = true;
    else if (args[i] === "--base" && base === undefined) {
      base = yield* Schema.decodeUnknownEffect(GitRef)(args[++i]).pipe(
        Effect.mapError(invalid),
      );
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
  if (args[0] === "preview") return yield* preview(args);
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
    Effect.provide(Layer.mergeAll(localGit, isolated, cloud)),
    Effect.as(0),
    Effect.catchTag("PlanError", (error) =>
      Console.error(instructions[error.phase]).pipe(Effect.as(1)),
    ),
  ),
);
