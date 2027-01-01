import { Clock, DateTime, Effect, Option, Schema } from "effect";
import { Html, HtmlServer } from "effect/ui/html";

import { readEvents } from "./change-events.ts";
import {
  changeLookupStyle,
  comparisonContent,
  ReviewContext,
  comparisonStyle,
  type Tags,
} from "./dashboard-changes.ts";
import {
  outcomeContent,
  outcomePath,
  outcomeStyle,
  outcomeUrl,
} from "./dashboard-outcome.ts";
import {
  settingsContent,
  SettingsProps,
  settingsStyle,
} from "./dashboard-settings.ts";
import { style } from "./dashboard-style.ts";
import {
  EnvironmentRead,
  EnvironmentView,
  HeldGateway,
  recoveryRefusal,
  type EnvironmentSession,
} from "./environment-contract.ts";
import {
  environmentContent,
  environmentStyle,
  visitEnvironment,
} from "./environment-page.ts";
import { releaseUnread } from "./gateway-input.ts";
import { GithubRepository } from "./github-site.ts";
import { Handover } from "./handover.ts";
import { Comparison } from "./hosted-change.ts";
import { ObservationView } from "./observation.ts";
import { type OutcomeRelease, OutcomeView } from "./outcome-record.ts";
import { previewWarnings, type ProjectConfig } from "./project-config.ts";
import { ReleaseHistory } from "./release-history.ts";
import { Recent, Receipt, Command } from "./release.ts";
import type { RunnerStatus } from "./runner.ts";
import { WatchQuery } from "./watch-events.ts";

type Preview = (typeof Handover.Type.previews)[number];
type ReleaseAction = Extract<
  typeof Command.Type,
  { action: "promote" | "rollback" }
>;
function confirmAction(
  h: Tags,
  cmd: ReleaseAction,
  digest: typeof Receipt.Type.artifactDigest,
) {
  const promote = cmd.action === "promote";
  const encoded = Schema.encodeOption(Schema.fromJsonString(Command))(cmd);
  if (Option.isNone(encoded)) return h.p("Release command unavailable.");
  return h.details.class("action").children(
    h.summary(promote ? "Promote" : "Roll back"),
    h.form
      .attr("method", "post")
      .attr("action", "/p/")
      .children(
        h.b(
          promote
            ? "Replace production with this verified build?"
            : cmd.to === undefined
              ? "Restore the previous release?"
              : "Restore generation " + cmd.to + "?",
        ),
        h.dl(
          h.dt("Target artefact · SHA-256"),
          h.dd(digest),
          promote
            ? [
                h.dt("Verified candidate"),
                h.dd(cmd.candidateHead),
                h.dt("Evidence"),
                h.dd(cmd.evidence),
              ]
            : null,
        ),
        h.button
          .attr("name", "command")
          .attr("value", encoded.value)
          .children(promote ? "Confirm promotion" : "Confirm rollback"),
      ),
  );
}
function currentCheck(
  production: typeof Handover.Type.production,
  check?: typeof ObservationView.Type,
) {
  return check?.generation === production.generation &&
    check.current === production.current
    ? check
    : undefined;
}
function observationSummary(h: Tags, measured?: typeof ObservationView.Type) {
  const when = measured?.report && DateTime.make(measured.report.measuredAt);
  return measured && when && Option.isSome(when)
    ? h.p(
        "Independent check · ",
        DateTime.formatIso(when.value),
        " · ",
        measured.reason,
      )
    : h.p("No independent health observation is available.");
}
function productionPanel(
  h: Tags,
  { production, observation }: typeof Handover.Type,
  check?: typeof ObservationView.Type,
) {
  const { current, previous, generation, rollbackEligible } = production;
  const measured = currentCheck(production, check);
  return h.div
    .class("production list")
    .children(
      h.aside(h.h2("Production"), h.span("Generation " + generation)),
      h.article(
        h.div
          .class("live")
          .children(
            h.div(
              h.span(current ? "Live artefact" : "No live release"),
              h.code(current?.slice(0, 16) ?? "Awaiting first promotion"),
            ),
            previous
              ? h.div(
                  h.span("Previous artefact"),
                  h.code(previous.slice(0, 16)),
                )
              : null,
            h.div
              .class("health")
              .children("Health " + (measured?.status ?? observation)),
            current ? h.a.attr("href", "/").children("Open live ↗") : null,
          ),
        current
          ? h.details
              .class("lineage")
              .children(
                h.summary("Release details"),
                h.dl(
                  h.dt("Live artefact · SHA-256"),
                  h.dd(current),
                  production.currentEvidence
                    ? [h.dt("Live evidence"), h.dd(production.currentEvidence)]
                    : null,
                  previous
                    ? [h.dt("Previous artefact · SHA-256"), h.dd(previous)]
                    : null,
                  production.previousEvidence
                    ? [
                        h.dt("Previous evidence"),
                        h.dd(production.previousEvidence),
                      ]
                    : null,
                ),
                observationSummary(h, measured),
              )
          : null,
        rollbackEligible && previous
          ? confirmAction(h, { action: "rollback", generation }, previous)
          : null,
      ),
    );
}
const utc = (time: number) =>
  DateTime.make(time).pipe(
    Option.map(DateTime.formatIso),
    Option.getOrElse(() => ""),
  );
function switchSummary({
  switched,
}: (typeof ReleaseHistory.Type.releases)[number]) {
  if (!switched) return "Not recorded";
  return switched.action === "promote"
    ? "Promoted by " + switched.by
    : "Rolled back to generation " + switched.restored + " by " + switched.by;
}
function historyRow(
  h: Tags,
  r: (typeof ReleaseHistory.Type.releases)[number],
  live: boolean,
) {
  const time = r.switchedAt === null ? "" : utc(r.switchedAt);
  return h.article(
    h.div
      .class("row")
      .children(
        h.div(
          h.b("Generation " + r.generation),
          live ? h.small("live") : null,
          h.p(h.bdi(switchSummary(r))),
        ),
        h.div(
          h.span("Change"),
          h.bdi(
            r.change?.changeId ??
              (r.evidence ? "Evidence unavailable" : "Not recorded"),
          ),
        ),
        h.div(
          h.span("Released · UTC"),
          time
            ? h.time
                .attr("datetime", time)
                .children(time.slice(0, 16).replace("T", " "))
            : "Not recorded",
        ),
      ),
    h.details
      .class("receipt")
      .children(
        h.summary("Release details"),
        h.dl(
          h.dt("Artefact · SHA-256"),
          h.dd(r.artifactDigest),
          r.change
            ? [
                h.dt("Preview revision"),
                h.dd(r.change.head),
                h.dt("Verified by"),
                h.dd(r.change.verifier),
              ]
            : null,
          r.evidence ? [h.dt("Evidence"), h.dd(r.evidence)] : null,
        ),
      ),
    r.rollback ? confirmAction(h, r.rollback, r.artifactDigest) : null,
  );
}
function historyPanel(h: Tags, history: typeof ReleaseHistory.Type | null) {
  const message = !history
    ? "Release history is unavailable. Refresh to check again."
    : history.generation
      ? "No releases were recorded in this range."
      : "Releases will appear here after the first promotion.";
  return h.div
    .class("list history")
    .children(
      h.aside(h.h2("Release history"), h.span("Newest first")),
      history?.releases.length
        ? history.releases.map((r) =>
            historyRow(h, r, r.generation === history.generation),
          )
        : h.p.class("empty").children(message),
      history && history.next !== null
        ? h.p
            .class("empty")
            .children(
              h.a
                .attr("href", "/p/?before=" + history.next)
                .children("Older releases"),
            )
        : null,
    );
}
const guidance = {
  "already-current": "In production",
  "evidence-missing": "Awaiting evidence",
  "evidence-mismatch": "Evidence mismatch",
  "verifier-not-independent": "New verifier needed",
  "promotion-not-permitted": "Verified · operator required",
  unavailable: "Verification unavailable",
} satisfies Record<Preview["blockers"][number], string>;
const explanation = {
  "already-current": "This artefact is already live.",
  "evidence-missing":
    "An independent verifier needs to check the candidate for this generation.",
  "evidence-mismatch":
    "Check the receipt and release generation. For a hosted Change, confirm the selection, approval and verified preview before registering again.",
  "verifier-not-independent":
    "Ask a different eligible verifier to repeat the check.",
  "promotion-not-permitted": "A production operator can review this evidence.",
  unavailable:
    "Refresh to check again. If the problem persists, check the evidence store.",
} satisfies typeof guidance;
function receiptPanel(h: Tags, r: typeof Receipt.Type, review?: Preview) {
  const proof = review?.evidence;
  const blocker = review?.blockers[0];
  return h.details
    .class("receipt")
    .children(
      h.summary(review ? "Receipt and evidence" : "Receipt"),
      blocker ? h.p(explanation[blocker]) : null,
      h.dl(
        h.dt("Change"),
        h.dd(r.changeId + " · v" + r.version),
        h.dt("Preview key"),
        h.dd(r.key),
        h.dt("Git revision"),
        h.dd(r.head),
        h.dt("Proposal SHA-256"),
        h.dd(r.proposalDigest),
        h.dt("Artefact SHA-256"),
        h.dd(r.artifactDigest),
        proof
          ? [
              h.dt("Candidate revision"),
              h.dd(proof.candidateHead),
              h.dt("Evidence"),
              h.dd(proof.id),
            ]
          : null,
      ),
    );
}
const Source = Schema.Struct({
  repository: GithubRepository,
  refresh: Schema.Boolean,
});
function reviewStatus(h: Tags, review: Preview) {
  const blocker = review.blockers[0];
  return h.div(
    h.div
      .class("review")
      .children(
        h.span
          .class(
            review.promotion ||
              blocker === "already-current" ||
              blocker === "promotion-not-permitted"
              ? "verified"
              : "pending",
          )
          .children(blocker ? guidance[blocker] : "Verified"),
        h.span("Outcome " + review.outcome),
      ),
    review.nextActions.includes("register-evidence")
      ? h.p
          .class("repair")
          .children(
            "Register evidence with ",
            h.code("laranja check-preview"),
            " and ",
            h.code("--register-generation"),
            " using the production generation shown above.",
          )
      : null,
  );
}
function previewRow(
  h: Tags,
  r: typeof Receipt.Type | Preview,
  source?: typeof Source.Type | null,
) {
  const review = "nextActions" in r ? r : undefined;
  const offer = review?.promotion;
  const title = source?.repository ?? r.changeId;
  const label = review?.nextActions.includes("review-outcome")
    ? "Review outcome"
    : "Open preview";
  const expiry = utc(r.expires);
  return h.article(
    h.div.class("row").children(
      h.div(
        h.b(h.bdi(title)),
        source ? null : h.small("v" + r.version),
        h.p(h.bdi(r.root)),
      ),
      h.div(h.span("Preview revision"), h.code(r.head.slice(0, 10))),
      h.div(
        h.span("Expires · UTC"),
        h.time
          .attr("datetime", expiry)
          .children(expiry.slice(5, 16).replace("T", " ")),
      ),
      h.a
        .attr("href", "/p/" + r.key + "/")
        .attr(
          "aria-label",
          label + " for " + title + " at " + r.head.slice(0, 10),
        )
        .children(label + " ↗"),
    ),
    review ? reviewStatus(h, review) : null,
    receiptPanel(h, r, review),
    offer ? confirmAction(h, offer, r.artifactDigest) : null,
    source?.refresh
      ? h.form
          .attr("method", "post")
          .attr("action", "/p/import")
          .children(
            h.input
              .attr("type", "hidden")
              .attr("name", "repository")
              .attr("value", source.repository),
            h.input
              .attr("type", "hidden")
              .attr("name", "root")
              .attr("value", r.root),
            h.button.class("secondary").children("Create fresh preview"),
          )
      : null,
  );
}
const Workspace = Schema.Union([Handover, Recent]);
export const dashboardEntries = (data: typeof Workspace.Type) =>
  "previews" in data ? data.previews : data;
const Props = Schema.Union([
  Schema.Struct({
    data: Workspace,
    sources: Source.pipe(Schema.NullOr, Schema.Array),
    canImport: Schema.Boolean,
    check: Schema.optionalKey(ObservationView),
    history: ReleaseHistory.pipe(Schema.NullOr, Schema.optionalKey),
  }),
  SettingsProps,
  Schema.Struct({ outcome: OutcomeView }),
  Schema.Struct({ environment: EnvironmentRead }),
  Schema.Struct({
    view: Comparison,
    context: Schema.optionalKey(ReviewContext),
  }),
]);
// Effect UI 4.2.1 is experimental. Recheck this server-only boundary on upgrade.
// oxlint-disable-next-line effecttsgo/experimental-api-usage
const Status = Html.component({
  name: "ReleaseStatus",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    if ("environment" in h.props)
      return environmentContent(h, h.props.environment);
    if ("config" in h.props) return settingsContent(h, h.props);
    if ("outcome" in h.props) return outcomeContent(h, h.props.outcome);
    if ("view" in h.props)
      return comparisonContent(h, h.props.view, h.props.context);
    const { data, sources, canImport } = h.props;
    const entries = dashboardEntries(data);
    return h.div(
      "previews" in data ? productionPanel(h, data, h.props.check) : null,
      h.div
        .class("list")
        .children(
          h.aside(
            h.h2("Recent submissions"),
            h.span(entries.length + " active"),
          ),
          entries.length
            ? entries.map((r, i) => previewRow(h, r, sources[i]))
            : h.p
                .class("empty")
                .children(
                  canImport
                    ? "Your first preview will appear here."
                    : "No active previews. Push to a watched branch, then refresh this page.",
                ),
        ),
      h.props.history === undefined ? null : historyPanel(h, h.props.history),
    );
  },
});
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
const changeLookup = `<div class="connect change-lookup" aria-labelledby="change-lookup-title">
 <h2 id="change-lookup-title">Open a Change</h2>
 <form method="get" action="/p/changes"><div class="import-fields">
 <label for="change-id">Change ID<input id="change-id" name="changeId" spellcheck="false" autocapitalize="none" maxlength="64" required></label>
 <button class="secondary">Open Change</button><a href="/p/settings">Settings and evidence</a></div></form></div>`;

function page(
  title: string,
  content: string,
  status = 200,
  canPost = false,
  extraStyle = "",
) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Laranja</title><style>${style}${extraStyle}</style></head>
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
  readonly history?: typeof ReleaseHistory.Type | null | undefined;
  readonly check?: typeof ObservationView.Type | undefined;
  readonly canImport: boolean;
  readonly changes?: boolean;
  readonly showEnvironment?: boolean;
  readonly showOutcome?: boolean;
  readonly sources: ReadonlyMap<
    typeof Receipt.Type,
    typeof GithubRepository.Type
  >;
};

function renderWorkspace(props: typeof Props.Type) {
  // Serve static markup only. Recheck this experimental renderer on Effect upgrades.
  // oxlint-disable-next-line effecttsgo/experimental-api-usage
  return HtmlServer.renderToHtml(Status, props, { budget: 0 });
}

export const dashboard = Effect.fn("dashboard.render")(function* (
  data: typeof Workspace.Type,
  runner?: typeof RunnerStatus.Type,
  time?: DateTime.Utc,
  {
    canImport,
    changes,
    sources,
    check,
    showEnvironment,
    showOutcome,
    history,
  }: Imports = {
    canImport: false,
    sources: new Map(),
  },
) {
  const entries = dashboardEntries(data);
  const seen = new Set<string>();
  const origins = entries.map((r) => {
    const repository = sources.get(r);
    if (!repository) return null;
    const id = repository.toLowerCase() + "/" + r.root;
    const refresh = canImport && !seen.has(id);
    seen.add(id);
    return { repository, refresh };
  });
  const { html, failures } = yield* renderWorkspace({
    data,
    sources: origins,
    ...(check ? { check } : {}),
    ...(history === undefined ? {} : { history }),
    canImport,
  });
  if (failures.length || !html)
    return page(
      "Release status unavailable",
      '<h1>Release status unavailable</h1><a href="/p/">Refresh</a>',
      503,
    );
  const connect = entries.length
    ? `<details class="add"><summary>Connect repository</summary>${connectPanel()}</details>`
    : connectPanel();
  const refresh = '<a href="/p/">Refresh ↻</a>';
  const links = `<div class="links">${showEnvironment ? '<a href="/p/environment">Production release</a>' : ""}${showOutcome ? `<a href="${outcomePath}">Production outcome</a>` : ""}${refresh}</div>`;
  return page(
    "Change previews",
    `<section${showOutcome ? ' class="outcome-navigation"' : ""}><div><h1>Change previews</h1><p>Open private previews and review the exact revision.</p></div>${links}</section>
 ${changes ? changeLookup : ""}
 ${canImport ? connect : ""}
 ${html}
 ${runner === undefined ? "" : runnerPanel(runner, time)}
 <footer>Last 12 submissions · Links expire 24 hours after issue</footer>`,
    200,
    true,
    (changes ? changeLookupStyle : "") +
      (showOutcome ? ".outcome-navigation{flex-wrap:wrap}" : ""),
  );
});

export function outcomeError(
  status: number,
  release?: typeof OutcomeRelease.Type,
  unproven = false,
) {
  const messages: Readonly<Record<number, readonly [string, string]>> = {
    400: [
      "Check the outcome request",
      "Check the UTC time, percentage or reason. Use up to two decimal places and a leading zero for values below 1, for example 0.5 or 52.75.",
    ],
    403: ["Access denied", "Check your preview and production permissions."],
    404: [
      "Outcome unavailable",
      "Production may have moved, or this release has no accessible goal or saved measurement. Check the current release before recording a result.",
    ],
    405: ["Outcome unavailable", "Open the outcome from the workspace."],
    409: [
      "Outcome could not be saved or loaded",
      "Reload the pinned outcome to check the release, measurement and saved decision.",
    ],
  };
  const [title, message] = (unproven
    ? [
        "Release timing unproven",
        "The release must have been serving before the window opened.",
      ]
    : messages[status]) ?? [
    "Outcome temporarily unavailable",
    "Reload the outcome to check the saved evidence before trying again.",
  ];
  const reload =
    release && status !== 403
      ? status === 404
        ? `<a href="${outcomePath}">View current outcome</a>`
        : `<a href="${escapeHtml(outcomeUrl(release))}">Reload outcome</a>`
      : "";
  return page(
    "Production outcome",
    `<div class="result"><h1>${title}</h1><p>${message}</p><div class="links">${reload}<a href="/p/">Back to workspace</a></div></div>`,
    status,
  );
}

export const outcomePage = Effect.fn("dashboard.outcome")(function* (
  outcome: typeof OutcomeView.Type,
) {
  const { html, failures } = yield* renderWorkspace({ outcome });
  return failures.length || !html
    ? outcomeError(503)
    : page(
        "Production outcome",
        html,
        200,
        outcome.canRecord || outcome.canAccept,
        outcomeStyle,
      );
});

function environmentError(status: number, session: EnvironmentSession) {
  if (session.recovery) {
    session.closeRecovery?.();
    return page(
      "Gateway recovery",
      '<div class="result"><h1>Recovery unconfirmed</h1><p>' +
        recoveryRefusal +
        "</p></div>",
      status,
    );
  }
  const message =
    status === 403
      ? "You do not have permission for this action."
      : status === 409
        ? "The release action was refused. Review the current generation and plan."
        : "Refresh and check the release history before taking further action.";
  return page(
    "Production release",
    '<div class="result"><h1>Check production release</h1><p>' +
      message +
      '</p><a href="/p/environment">Refresh</a></div>',
    status,
  );
}
export const environmentPage = Effect.fn("dashboard.environment")(function* (
  request: Request,
  session: EnvironmentSession,
) {
  const environment = yield* visitEnvironment(request, session).pipe(
    Effect.catch((response) => Effect.succeed(response)),
  );
  if (environment instanceof Response) {
    if (!session.recovery && environment.status < 400) return environment;
    const refusal = environmentError(
      environment.status >= 400 ? environment.status : 503,
      session,
    );
    if (session.recovery) yield* releaseUnread(environment);
    return refusal;
  }
  const view = Schema.decodeOption(
    session.recovery ? HeldGateway : EnvironmentView,
    { onExcessProperty: "error" },
  )(environment);
  if (Option.isNone(view)) return environmentError(503, session);
  const { html, failures } = yield* renderWorkspace({
    environment: view.value,
  });
  return failures.length || !html
    ? environmentError(503, session)
    : page(
        session.recovery ? "Gateway recovery" : "Production release",
        html,
        200,
        view.value.actions.length > 0,
        environmentStyle,
      );
});

export function settingsError(status: number) {
  const message =
    status === 409
      ? "The settings changed. Review the latest values before applying again."
      : status === 403
        ? "You do not have permission for this action."
        : status === 400
          ? "Check the guidance and warning hours."
          : "Reload to confirm the saved values before trying again.";
  return page(
    "Project settings",
    "<section><div><h1>Check project settings</h1><p>" +
      message +
      '</p></div><a href="/p/settings">Reload</a></section>',
    status,
  );
}
export const settingsPage = Effect.fn("dashboard.settings")(function* (
  props: typeof SettingsProps.Type,
) {
  const { html, failures } = yield* renderWorkspace(props);
  return failures.length || !html
    ? settingsError(503)
    : page("Project settings", html, 200, props.config.canEdit, settingsStyle);
});
const reviewContext = Effect.fn("dashboard.reviewContext")(function* (
  view: typeof Comparison.Type,
  config: typeof ProjectConfig.Type | null,
) {
  const { cursor } = yield* readEvents(view, undefined);
  const query = yield* Schema.decodeEffect(WatchQuery)({
    changeId: cursor.changeId,
    after: cursor,
    waitSeconds: 15,
  });
  return {
    guidance: config?.guidance ?? null,
    expiring: config
      ? previewWarnings(config, view, yield* Clock.currentTimeMillis)
      : [],
    query: yield* Schema.encodeEffect(Schema.fromJsonString(WatchQuery))(query),
  };
});
export const comparisonPage = Effect.fn("dashboard.comparison")(function* (
  view: typeof Comparison.Type,
  config?: typeof ProjectConfig.Type | null,
) {
  const context =
    config !== undefined
      ? yield* reviewContext(view, config).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
  const { html, failures } = yield* renderWorkspace({
    view,
    ...(context ? { context } : {}),
  });
  if (failures.length || !html) return comparisonError(503);
  return page(
    "Change review",
    html,
    200,
    !!context ||
      view.candidates.some(({ nextActions }) => nextActions.length > 0),
    comparisonStyle,
  );
});

export function comparisonError(
  status: number,
  changeId?: typeof Comparison.Type.proposal.changeId,
) {
  const messages: Readonly<Record<number, readonly [string, string]>> = {
    400: [
      "Check the Change request",
      "Enter a valid Change ID or reopen the Change before submitting a decision.",
    ],
    403: [
      "Access denied",
      "Check your project permissions before trying again.",
    ],
    404: ["Change unavailable", "Check the Change ID and your project access."],
    409: [
      "Change review is stale",
      "Reopen the Change to check the latest revision, approvals and available actions.",
    ],
    413: [
      "Change record full",
      "Ask the operator to preserve this record and open a new Change.",
    ],
    422: [
      "Check the Change decision",
      "Reopen the Change and give a reason between 1 and 1,024 characters.",
    ],
  };
  const [title, message] = messages[status] ?? [
    "Change review unavailable",
    "Reopen the Change to check its current state before trying again.",
  ];
  const reopen =
    (status === 409 || status === 503) && changeId
      ? `<a class="primary" href="/p/changes?changeId=${encodeURIComponent(changeId)}">Reload Change</a>`
      : "";
  return page(
    title,
    `<div class="result"><h1>${title}</h1><p>${message}</p><div class="links">${reopen}<a href="/p/">Back to dashboard</a></div></div>`,
    status,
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
  const expiry = utc(receipt.expires);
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
