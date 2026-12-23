import { DateTime, Option, Schema } from "effect";

import { GithubRepository } from "./github-site.ts";
import { type Recent, Receipt, Command, type State } from "./release.ts";
import type { RunnerStatus } from "./runner.ts";

type Promote = Extract<typeof Command.Type, { action: "promote" }>;
type Production = {
  readonly state: typeof State.Type;
  readonly offers: readonly (Promote | "unavailable" | undefined)[];
  readonly canRollback: boolean;
};
function confirmAction(
  cmd: Promote | Extract<typeof Command.Type, { action: "rollback" }>,
  digest: typeof Receipt.Type.artifactDigest,
) {
  const promote = cmd.action === "promote";
  const action = promote ? "Promote" : "Roll back";
  const target = promote
    ? "Replace production with this verified build?"
    : "Restore the previous release? This consumes the rollback target.";
  const encoded = Schema.encodeOption(Schema.fromJsonString(Command))(cmd);
  if (Option.isNone(encoded)) return "<p>Release command unavailable.</p>";
  const command = encoded.value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
  return `<details class="action"><summary>${action}</summary><form method="post" action="/p/">
 <b>${target}</b><dl><dt>Target artefact · SHA-256</dt><dd>${digest}</dd>
 ${promote ? `<dt>Verified candidate</dt><dd>${cmd.candidateHead}</dd><dt>Evidence</dt><dd>${cmd.evidence}</dd>` : ""}</dl>
 <button name="command" value="${command}">Confirm ${promote ? "promotion" : "rollback"}</button></form></details>`;
}
function productionPanel({ state, canRollback }: Production) {
  const { current, previous, generation } = state;
  const undo =
    canRollback && previous && state.previousEvidence && state.currentEvidence
      ? confirmAction({ action: "rollback", generation }, previous)
      : "";
  return `<div class="list production"><aside>Production<span>Generation ${generation}</span></aside>
 <article><div class="live"><div><span>${current ? "Live artefact" : "No live release"}</span><code>${current?.slice(0, 16) ?? "Awaiting first promotion"}</code></div>
 ${previous ? `<div><span>Previous artefact</span><code>${previous.slice(0, 16)}</code></div>` : ""}
 ${current ? '<a href="/">Open live ↗</a>' : ""}</div>${undo}</article></div>`;
}
function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
function snapshotForm(
  repository: typeof GithubRepository.Type,
  root: typeof Receipt.Type.root,
  label: string,
) {
  return `<form method="post" action="/p/import">
 <input type="hidden" name="repository" value="${escapeHtml(repository)}">
 <input type="hidden" name="root" value="${escapeHtml(root)}">
 <button class="secondary">${label}</button></form>`;
}
function expiryIso(r: typeof Receipt.Type) {
  return DateTime.make(r.expires).pipe(
    Option.map(DateTime.formatIso),
    Option.getOrElse(() => ""),
  );
}
function row(
  r: typeof Receipt.Type,
  production: Production | undefined,
  index: number,
  source: typeof GithubRepository.Type | undefined,
  canRefresh: boolean,
) {
  const entry = production?.offers[index];
  const offer = entry === "unavailable" ? undefined : entry;
  const live =
    production?.state.current === r.artifactDigest &&
    production.state.currentEvidence;
  const badge = live ? "In production" : offer ? "Verified" : "";

  const root = escapeHtml(r.root);
  const expiry = expiryIso(r);
  const title = source ? escapeHtml(source) : r.changeId;
  return `<article><div class="row"><div><b><bdi>${title}</bdi></b>${source ? "" : `<small>v${r.version}</small>`}${badge ? `<small class="badge">${badge}</small>` : ""}<p><bdi>${root}</bdi></p></div>
 <div><span>Revision</span><code>${r.head.slice(0, 10)}</code></div>
 <div><span>Expires · UTC</span><time datetime="${expiry}">${expiry.slice(5, 16).replace("T", " ")}</time></div>
 <a href="/p/${r.key}/" aria-label="Open preview for ${title} at ${r.head.slice(0, 10)}">Open preview ↗</a></div>
 <details><summary>Receipt</summary><dl><dt>Git revision</dt><dd>${r.head}</dd><dt>Proposal SHA-256</dt><dd>${r.proposalDigest}</dd><dt>Artefact SHA-256</dt><dd>${r.artifactDigest}</dd></dl></details>${entry === "unavailable" ? "<p>Verification unavailable. Refresh to check again.</p>" : ""}${offer ? confirmAction(offer, r.artifactDigest) : ""}${source && canRefresh ? snapshotForm(source, r.root, "Create fresh preview") : ""}</article>`;
}
const style = `
*{box-sizing:border-box}body{margin:0;background:#f8f8f5;color:#20221f;font:15px/1.5 system-ui,sans-serif}
main{width:min(980px,92%);margin:auto}header,section,aside{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{height:80px;border-bottom:1px solid #dedfd9;color:#63685f;font-size:13px}
strong{font-size:21px;letter-spacing:-.7px;color:#1b201c}strong:before{content:"";display:inline-block;width:19px;height:19px;background:#ff721e;border-radius:50% 45% 50% 50%;margin-right:8px;box-shadow:4px -9px 0 -6px #357355}
section{margin:44px 0 28px}h1{font-size:clamp(26px,4vw,36px);letter-spacing:-.05em;line-height:1.15;margin:0 0 7px}
p,footer,article span,summary{color:#626761}p{margin:3px 0;overflow-wrap:anywhere}
a{display:inline-block;font-weight:600;text-align:center;text-decoration:none;color:#222;border:1px solid #d5d6d1;padding:10px 15px;border-radius:9px;font-size:14px;background:white;white-space:nowrap}
a:hover{border-color:#e56616}.list{background:white;border:1px solid #dedfd9;border-radius:16px;overflow:hidden}
aside{background:#f1f2ed;font-weight:600;padding:14px 24px;font-size:14px}aside span{color:#246143}
article,.empty{border-top:1px solid #e4e6df;padding:22px 24px}
.row{display:grid;grid-template-columns:2fr 1.2fr 1.25fr auto;align-items:center;gap:16px}
.row a{background:#242824;color:white}.row a:hover{background:#444940}
b{font-size:17px;overflow-wrap:anywhere}small{margin-left:9px;color:#9e4007;background:#fff0df;padding:2px 6px;border-radius:5px}
article span{display:block;font-size:13px;margin-bottom:4px}time{font-variant-numeric:tabular-nums}summary{cursor:pointer;font-size:13px;width:fit-content;padding:6px 0}summary:hover{color:#9e4007}
dl{background:#f7f8f5;padding:12px;margin:0}dt{font-weight:600;font-size:13px}dd,code{font:14px/1.6 monospace;overflow-wrap:anywhere}dd{margin:0 0 9px}footer{margin:22px 0;font-size:13px}
.production{margin-bottom:20px}.live{display:flex;align-items:center;gap:12px 32px;flex-wrap:wrap}.live a{margin-left:auto}
.badge{color:#21593c;background:#e6f4eb}.action{margin-top:8px}.action summary,button{font:600 14px system-ui;cursor:pointer;border-radius:8px;padding:11px 16px}
.action summary{color:#863405;background:#fff2e6;list-style:none;border:1px solid #f4caa7}.action summary:hover{background:#ffe5cb}
.action[open] summary:after{content:" · Cancel"}
form{margin-top:12px}form dl{margin:10px 0}button{border:none;background:#a53c06;color:white}button:hover{background:#7a2c04}
.connect,.result{margin:0 0 24px;padding:24px;border:1px solid #dedfd9;border-radius:16px;background:#fff}
.connect h2{margin:0 0 5px;font-size:22px;letter-spacing:-.03em;line-height:1.2}.connect p{max-width:62ch}.connect p+p{margin-top:7px}
.import-fields{display:grid;grid-template-columns:2fr 1fr auto;align-items:end;gap:12px;margin:19px 0}
.import-fields label{min-width:0;font-size:14px;font-weight:600}.import-fields input{display:block;width:100%;margin-top:5px;border:1px solid #adafa7;border-radius:8px;padding:10px 12px;color:#20221f;font:inherit;font-weight:400;background:#fff}
.import-fields button{min-height:43px}.secondary{display:inline-block;background:#fff;color:#252924;border:1px solid #d5d6d1}.secondary:hover{background:#f8f8f5;border-color:#e56616}
.example{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px;padding-top:14px;border-top:1px solid #e4e6df}.example form{margin:0}.example p{font-size:14px}.example-label{font-size:14px;letter-spacing:0}.example-label:before{content:none}
.result{margin-top:28px}.result p{margin-bottom:16px}.result dl{margin:18px 0}.result dd:last-child{margin-bottom:0}.links{display:flex;gap:10px;flex-wrap:wrap}.primary{background:#a53c06;color:white;border-color:#a53c06}.primary:hover{background:#7a2c04}
:where(a,button,input,summary):focus-visible{outline:2px solid #a53c06;outline-offset:3px}
@media(max-width:680px){.connect,.result{padding:16px}.import-fields{grid-template-columns:1fr;gap:11px}.example{flex-wrap:wrap}.example form,.example button{width:100%}.result{margin-top:20px}}
@media(max-width:680px){.live a{margin-left:0}section{align-items:flex-start;margin:30px 0 20px}section p{font-size:14px}.row{grid-template-columns:1fr 1fr}.row div:first-child,.row a{grid-column:1/-1}article,aside{padding:16px}header{height:64px}a{padding:10px}summary{padding-top:12px}}
`;
function runnerPanel(r: typeof RunnerStatus.Type, time?: DateTime.Utc) {
  if (!r)
    return '<article class="production"><strong>Build runner</strong><p>No update staged.</p></article>';
  const ready =
    r.phase === "staged" &&
    time !== undefined &&
    r.expires > time.epochMilliseconds;
  const label = r.phase === "staged" && !ready ? "expired" : r.phase;
  return `<article class="production"><div class="live"><strong>Build runner</strong><span>Host report · ${label}</span></div>
 <p>Revision <code>${r.head.slice(0, 12)}</code> · CLI <code>${r.current.slice(0, 12)}</code> → <code>${r.candidate.slice(0, 12)}</code></p>
 <details class="action"><summary>${ready ? "Update runner" : "View update"}</summary>
 <dl><dt>Candidate SHA-256</dt><dd>${r.candidate}</dd><dt>Update ID</dt><dd>${r.id}</dd><dt>Activation deadline</dt><dd>${DateTime.formatIso(DateTime.makeUnsafe(r.expires))}</dd></dl>
 ${ready ? '<form action="/p/runner" method="post"><p>The runner will restart. If its health checks fail, the host restores the previous CLI.</p><input type="hidden" name="id" value="' + r.id + '"><button>Request update</button></form>' : ""}</details></article>`;
}
const welcomeRepository = GithubRepository.make("aiconsultancy/laranja");
const welcomeRoot = Receipt.fields.root.make("examples/welcome");

function connectPanel() {
  return `<div class="connect" aria-labelledby="connect-title">
 <h2 id="connect-title">Connect repository</h2>
 <p>Create a one-off snapshot from a public GitHub repository’s default branch. The preview serves only <code>index.html</code> and optional <code>styles.css</code>. Changes won’t sync automatically.</p>
 <p>People with access to previews on this Laranja site can open the link.</p>
 <form method="post" action="/p/import">
 <div class="import-fields">
 <label for="repository">GitHub repository<input id="repository" name="repository" placeholder="HTTPS GitHub URL or owner/repo" spellcheck="false" autocapitalize="none" required></label>
 <label for="root">Site folder<input id="root" name="root" value="." spellcheck="false" autocapitalize="none" aria-describedby="folder-hint"></label>
 <button>Connect repository</button></div>
 <p id="folder-hint">Leave the site folder blank or use <code>.</code> for the repository root.</p></form>
 <div class="example"><p><strong class="example-label">Welcome example</strong><br><code>${welcomeRepository} · ${welcomeRoot}</code></p>
 ${snapshotForm(welcomeRepository, welcomeRoot, "Try the example")}</div></div>`;
}
function page(title: string, content: string, status = 200, canPost = false) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Laranja</title><style>${style}</style></head>
 <body><main><header><strong>Laranja</strong><span>Private workspace</span></header>${content}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action '${canPost ? "self" : "none"}'`,
        "Referrer-Policy": "same-origin",
        "X-Robots-Tag": "noindex",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
type Imports = {
  readonly canImport: boolean;
  readonly sources: ReadonlyMap<
    typeof Receipt.Type,
    typeof GithubRepository.Type
  >;
};

export function dashboard(
  entries: typeof Recent.Type,
  production?: Production,
  runner?: typeof RunnerStatus.Type,
  time?: DateTime.Utc,
  { canImport, sources }: Imports = { canImport: false, sources: new Map() },
) {
  const shownSources = new Set<string>();
  const rows = entries.map((r, i) => {
    const source = sources.get(r);
    const sourceId = source && `${source.toLowerCase()}/${r.root}`;
    const canRefresh =
      canImport && sourceId !== undefined && !shownSources.has(sourceId);
    if (canRefresh) shownSources.add(sourceId);
    return row(r, production, i, source, canRefresh);
  });
  const content = entries.length
    ? rows.join("")
    : `<p class="empty">${canImport ? "Your first preview will appear here." : "No active previews. Push to a watched branch, then refresh this page."}</p>`;
  return page(
    "Change previews",
    `<section><div><h1>Change previews</h1><p>${canImport ? "Open private previews and review the exact revision." : "Review the exact revision before you promote."}</p></div><a href="/p/">Refresh ↻</a></section>
 ${canImport ? connectPanel() : ""}
 ${production ? productionPanel(production) : ""}
 ${runner === undefined ? "" : runnerPanel(runner, time)}
 <div class="list"><aside>Recent submissions<span>${entries.length} active</span></aside>${content}</div>
 <footer>Last 12 submissions · Links expire 24 hours after issue</footer>`,
    200,
    true,
  );
}

export function importError(status: number, message: string) {
  return page(
    "Repository connection failed",
    `<div class="result"><h1>Couldn’t create a preview</h1><p>${escapeHtml(message)}</p><a href="/p/">Back to dashboard</a></div>`,
    status,
  );
}

export function importSuccess(
  receipt: typeof Receipt.Type,
  repository: typeof GithubRepository.Type,
) {
  const expiry = expiryIso(receipt);
  return page(
    "Private preview ready",
    `<div class="result"><h1>Your private preview is ready</h1><p>Share the preview link with people who have access to previews on this Laranja site.</p>
 <dl><dt>GitHub repository</dt><dd><bdi>${escapeHtml(repository)}</bdi></dd>
 <dt>Site folder</dt><dd><bdi>${escapeHtml(receipt.root)}</bdi></dd>
 <dt>Revision</dt><dd>${receipt.head.slice(0, 10)}</dd>
 <dt>Expires</dt><dd><time datetime="${expiry}">${expiry.slice(0, 16).replace("T", " ")} UTC</time></dd></dl>
 <div class="links"><a class="primary" href="/p/${receipt.key}/">Open private preview ↗</a><a href="/p/">Back to dashboard</a></div></div>`,
  );
}

export function releaseError(status: number) {
  const messages: Record<number, string> = {
    403: "Access denied. Check your production permissions and sign in again.",
    409: "The release changed or the target is no longer available. Review production before trying again.",
    410: "The preview expired. Request a fresh preview.",
    412: "The evidence no longer matches. Verify the candidate again.",
  };
  const message =
    messages[status] ??
    "The result is uncertain. Check production before retrying.";
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Release check · Laranja</title><style>${style}</style><main><header><strong>Laranja</strong></header><section><div><h1>Check the release</h1><p>${message}</p></div></section><a href="/p/">Review production</a></main></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
    },
  );
}
