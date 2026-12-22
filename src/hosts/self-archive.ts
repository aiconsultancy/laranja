import { join } from "node:path";

import { Effect, Schema } from "effect";

import { PlanError, Revision, PreviewReceipt } from "../preview-plan/index.ts";
import { sha, withBuildLock } from "./build.ts";
import { Origin, release, storeArchive } from "./cloud.ts";
import { agreement } from "./preview.ts";
import { Report } from "./release.ts";
import { loadPair, SelfManifest, selfDirectory } from "./self-build.ts";

const localPair = Effect.fn("self.localPair")(function* (
  args: readonly string[],
) {
  const head = Schema.decodeUnknownOption(Revision)(args[1]);
  const fingerprint = Schema.decodeUnknownOption(
    SelfManifest.fields.fingerprint,
  )(args[2]);
  if (head._tag === "None" || fingerprint._tag === "None")
    return yield* PlanError.make({ phase: "arguments" });
  const dir = yield* selfDirectory;
  return yield* withBuildLock(
    dir,
    join(dir, fingerprint.value + ".json"),
    loadPair(dir, head.value, fingerprint.value),
  );
});

export function selfCard(
  m: typeof SelfManifest.Type,
  origin: typeof Origin.Type,
) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Build ${m.head.slice(0, 8)} · Laranja</title>
<style>
body{margin:8vh auto;padding:0 6vw;max-width:680px;background:#fcfaf6;color:#24221f;font:17px/1.5 system-ui}
bdi{overflow-wrap:anywhere}header{font-weight:700;border-bottom:1px solid #d5d2cd;padding-bottom:24px}header span{color:#c44a06}
h1{font-size:clamp(34px,6vw,54px);line-height:1.04;letter-spacing:-.05em}
a{display:inline-block;background:#262320;color:white;padding:13px 20px;text-decoration:none;border-radius:8px;margin:6px 0 24px}
section{padding:16px 0;border-top:1px solid #ddd}code{display:block;font:14px/1.6 monospace;overflow-wrap:anywhere;margin-top:6px}
</style><header><span>●</span> Laranja · ${m.head.slice(0, 8)}</header>
<main><h1>Review the next version</h1><p>The runner reported this build for <bdi>${origin}</bdi>. Opening it leaves production unchanged.</p>
<a href="${origin}/p/" rel="noreferrer">Open preview dashboard ↗</a>
<section>Gateway Worker · SHA-256<code>${m.moduleDigest}</code></section>
<section>Linux ${m.arch} CLI · SHA-256<code>${m.cliDigest}</code></section>
<section>Source commit<code>${m.head}</code></section></main></html>`;
}

export const archiveSelf = Effect.fn("self.archiveCommand")(function* (
  args: readonly string[],
) {
  const isArchive = args[0] === "archive-self";
  const count = isArchive ? 3 : 5;
  const invalid = () => PlanError.make({ phase: "arguments" });
  if (args.length !== (args[count] === "--json" ? count + 1 : count))
    return yield* invalid();
  const pair = yield* localPair(args);
  if (isArchive) return yield* storeArchive(pair);
  const origin = yield* Schema.decodeUnknownEffect(Origin)(args[4]).pipe(
    Effect.mapError(invalid),
  );
  const proposalPath = args[3];
  if (!proposalPath) return yield* invalid();
  const change = yield* agreement(proposalPath);
  const report = yield* Schema.decodeEffect(Report)({
    head: pair.manifest.head,
    root: "Laranja/private-dashboard",
    changeId: change.proposal.changeId,
    version: change.proposal.version,
    proposalDigest: change.proposalDigest,
  }).pipe(Effect.mapError(invalid));
  const html = Buffer.from(selfCard(pair.manifest, origin));
  const artifactDigest = PreviewReceipt.fields.artifactDigest.make(
    sha("index.html " + sha(html) + "\n"),
  );
  const ticket = yield* release({
    action: "watch",
    report,
    artifactDigest,
    html: html.toString("base64"),
    css: null,
  });
  if (!("key" in ticket)) return yield* PlanError.make({ phase: "record" });
  return { ...report, ...ticket, previewOrigin: origin };
});
