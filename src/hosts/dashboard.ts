import { DateTime, Option } from "effect";

import type { Recent, Receipt } from "./release.ts";

function row(r: typeof Receipt.Type) {
  const root = r.root
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const expiry = DateTime.make(r.expires).pipe(
    Option.map(DateTime.formatIso),
    Option.getOrElse(() => ""),
  );
  return `<article><div class="row"><div><b>${r.changeId}</b><small>v${r.version}</small><p>${root}</p></div>
 <div><span>Revision</span><code>${r.head.slice(0, 10)}</code></div>
 <div><span>Expires · UTC</span><time datetime="${expiry}">${expiry.slice(5, 16).replace("T", " ")}</time></div>
 <a href="/p/${r.key}/" aria-label="Open preview for ${r.changeId} at ${r.head.slice(0, 10)}">Open preview ↗</a></div>
 <details><summary>Receipt</summary><dl><dt>Git revision</dt><dd>${r.head}</dd><dt>Proposal SHA-256</dt><dd>${r.proposalDigest}</dd><dt>Artefact SHA-256</dt><dd>${r.artifactDigest}</dd></dl></details></article>`;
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
@media(max-width:680px){section{align-items:flex-start;margin:30px 0 20px}section p{font-size:14px}.row{grid-template-columns:1fr 1fr}.row div:first-child,.row a{grid-column:1/-1}article,aside{padding:16px}header{height:64px}a{padding:10px}summary{padding-top:12px}}
`;
export function dashboard(entries: typeof Recent.Type) {
  const content =
    entries.length === 0
      ? '<p class="empty">No active previews. Push to a watched branch, then refresh this page.</p>'
      : entries.map(row).join("");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Change previews · Laranja</title><style>${style}</style></head>
 <body><main><header><strong>Laranja</strong><span>Private workspace</span></header>
 <section><div><h1>Change previews</h1><p>Review the exact revision before you promote.</p></div><a href="/p/">Refresh ↻</a></section>
 <div class="list"><aside>Recent submissions<span>${entries.length} active</span></aside>${content}</div>
 <footer>Runner reports · Last 12 submissions · Links expire 24 hours after issue</footer></main></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
