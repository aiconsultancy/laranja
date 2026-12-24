import { DateTime, Option, Schema } from "effect";
import type { Html } from "effect/ui/html";

import { CandidateId } from "../preview-plan/index.ts";
import { Comparison, type PreviewFailure } from "./hosted-change.ts";
import { ProjectConfig } from "./project-config.ts";

// Keep the experimental Effect UI 4.2.1 tag vocabulary local to dashboard views.
// oxlint-disable-next-line effecttsgo/experimental-api-usage
export type Tags = Html.Tags<never>;
type View = typeof Comparison.Type;
type Candidate = View["candidates"][number];
type Action = Candidate["nextActions"][number];

const approvalLabel = {
  missing: "Awaiting approval",
  current: "Approved",
  stale: "Approval stale",
  revoked: "Approval revoked",
} satisfies Record<Candidate["approvalStatus"], string>;

const blockerMessage = {
  "source-unavailable": "The reported source is unavailable.",
  "unchanged-base": "The candidate still matches its base revision.",
  "approval-missing": "Check the revision against the acceptance examples.",
  "approval-stale": "Review the current revision before selection.",
  "approval-revoked":
    "The original reviewer no longer has approval permission.",
  "independent-selector-required":
    "A different authorised person or agent must select this candidate.",
  "approval-not-permitted": "Ask a preview Admin to approve it.",
  "selection-not-permitted":
    "Ask another preview Developer or Admin to select it.",
  "already-selected": "This revision is already selected.",
} satisfies Record<Candidate["blockers"][number], string>;

const actionLabel = {
  approve: "Approve candidate",
  select: "Select candidate",
} satisfies Record<Action, string>;

function status(h: Tags, label: string, current: boolean) {
  return h.span
    .class(current ? "change-pill current" : "change-pill")
    .children(label);
}

function proposalPanel(h: Tags, view: View) {
  const { proposal, proposalDigest } = view;
  return h.section
    .class("change-proposal")
    .attr("aria-labelledby", "proposal")
    .children(
      h.div
        .class("change-head")
        .children(
          h.h2.attr("id", "proposal").children("Proposal"),
          status(h, "Version " + proposal.version, false),
        ),
      h.p.class("change-outcome").children(proposal.outcome),
      h.p(proposal.intent),
      h.p.class("change-owner").children("Owner ", h.bdi(proposal.owner)),
      h.details(
        h.summary("Acceptance criteria and evidence plan"),
        h.div
          .class("change-criteria")
          .children(
            proposal.constraints.length
              ? h.div(
                  h.h3("Constraints"),
                  h.ul(proposal.constraints.map((item) => h.li(item))),
                )
              : null,
            h.div(
              h.h3("Acceptance examples"),
              h.ul(proposal.examples.map((item) => h.li(item))),
            ),
            h.div(
              h.h3("Evidence plan"),
              h.ul(proposal.evidence.map((item) => h.li(item))),
            ),
          ),
        h.dl(h.dt("Reported proposal SHA-256"), h.dd(proposalDigest)),
      ),
    );
}

function decisionForm(
  h: Tags,
  view: View,
  candidate: Candidate,
  action: Action,
) {
  return h.details.class("change-action").children(
    h.summary(actionLabel[action]),
    h.form
      .attr("method", "post")
      .attr("action", "/p/changes")
      .children(
        Object.entries({
          action,
          changeId: view.proposal.changeId,
          candidateId: candidate.pin.candidateId,
          expected: view.sequence,
          review: view.review,
        }).map(([name, value]) =>
          h.input
            .attr("type", "hidden")
            .attr("name", name)
            .attr("value", String(value)),
        ),
        h.label(
          action === "approve" ? "Approval reason" : "Selection reason",
          h.textarea
            .attr("name", "reason")
            .attr("required", "")
            .attr("maxlength", "1024")
            .attr("rows", "3"),
        ),
        h.button.attr("type", "submit").children(actionLabel[action]),
      ),
  );
}

function pinDetails(h: Tags, { pin }: Candidate) {
  return h.details(
    h.summary("Revision and source"),
    h.dl(
      h.dt("Revision"),
      h.dd(pin.revision),
      h.dt("Generation"),
      h.dd(String(pin.generation)),
      h.dt("Base revision"),
      h.dd(pin.base),
      h.dt("Contributor"),
      h.dd(pin.contributor),
      h.dt("Site folder"),
      h.dd(h.bdi(pin.root)),
      pin.source
        ? [
            h.dt("Source"),
            h.dd(pin.source.provider),
            h.dt("Connection"),
            h.dd(pin.source.connectionId),
            h.dt("Repository"),
            h.dd(pin.source.repositoryId),
            h.dt("Ref"),
            h.dd(h.bdi(pin.source.ref)),
          ]
        : null,
    ),
  );
}

const checkHelp = {
  "verifier-revoked":
    "The original verifier no longer has access. Ask a current verifier to check this revision.",
  "preview-expired":
    "This preview expired. Publish a new one and verify it against this revision.",
  "preview-missing":
    "This preview is missing. Republish this revision and ask the verifier to check it.",
  "receipt-mismatch":
    "The current receipt does not match this check. Confirm the preview and revision with the verifier.",
  "check-unavailable":
    "Laranja could not confirm the preview. Try again before requesting a new check.",
} satisfies Record<typeof PreviewFailure.Type, string>;

function previewPanel(h: Tags, { pin, preview }: Candidate) {
  if (!preview) return null;
  if (preview.status !== "verified")
    return h.p
      .class("change-notice")
      .children(
        preview.status === "stale"
          ? "The source changed. Verify a preview of this revision."
          : checkHelp[preview.reason ?? "check-unavailable"],
      );
  const { ticket, verifier } = preview;
  const expiry = DateTime.make(ticket.expires).pipe(
    Option.map(DateTime.formatIso),
    Option.getOrElse(() => ""),
  );
  return h.div.class("change-preview").children(
    h.a
      .attr("href", "/p/" + ticket.key + "/")
      .attr("aria-label", "Open private preview for " + pin.candidateId)
      .children("Open private preview ↗"),
    h.details(
      h.summary("Static files verified"),
      h.dl(
        h.dt("Verifier"),
        h.dd(verifier),
        h.dt("Artefact SHA-256"),
        h.dd(ticket.artifactDigest),
        h.dt("Expires"),
        h.dd(
          h.time
            .attr("datetime", expiry)
            .children(expiry.slice(0, 16).replace("T", " ") + " UTC"),
        ),
      ),
    ),
  );
}

function candidateCard(h: Tags, view: View, candidate: Candidate) {
  const { pin, approval, approvalStatus, blockers, nextActions } = candidate;
  return h.article.class("change-candidate").children(
    h.div
      .class("change-head")
      .children(
        h.h3(h.bdi(pin.candidateId)),
        status(h, approvalLabel[approvalStatus], approvalStatus === "current"),
      ),
    h.p.class("change-revision").children(h.code(pin.revision.slice(0, 12))),
    h.p.class("change-description").children(pin.specification),
    previewPanel(h, candidate),
    blockers.length
      ? h.ul
          .class("change-blockers")
          .children(blockers.map((blocker) => h.li(blockerMessage[blocker])))
      : null,
    approval
      ? h.details
          .attr("open", approvalStatus !== "current" ? "" : undefined)
          .children(
            h.summary("Approval record"),
            h.dl(
              h.dt("Reviewer"),
              h.dd(approval.by),
              h.dt("Reason"),
              h.dd.class("change-prose").children(approval.reason),
              h.dt("Approved revision"),
              h.dd(approval.revision),
              h.dt("Approved generation"),
              h.dd(String(approval.generation)),
            ),
          )
      : null,
    pinDetails(h, candidate),
    nextActions.map((action) => decisionForm(h, view, candidate, action)),
  );
}

function selectionRecord(h: Tags, selection: View["selection"]) {
  if (!selection)
    return h.p(
      "No candidate selected. A preview Admin approves a revision. A different Developer or Admin can then select it.",
    );
  return h.div(
    h.div
      .class("change-head")
      .children(
        h.h3(h.bdi(selection.candidateId)),
        status(
          h,
          selection.current ? "Selected" : "Selection stale",
          selection.current,
        ),
      ),
    h.p.class("change-description").children(selection.reason),
    h.dl(
      h.dt("Selected by"),
      h.dd(selection.by),
      h.dt("Selected revision"),
      h.dd(selection.revision),
      h.dt("Selected generation"),
      h.dd(String(selection.generation)),
    ),
  );
}

function decisionTrail(h: Tags, history: View["history"]) {
  if (!history?.length) return null;
  return h.div
    .class("change-trail")
    .children(
      h.h3("Decision history"),
      h.ol(
        history.map((event) =>
          h.li(
            h.details(
              h.summary(
                h.bdi(
                  (event.action === "approve" ? "Approved " : "Selected ") +
                    event.candidateId,
                ),
                h.code(event.revision.slice(0, 12)),
              ),
              h.dl(
                h.dt("Reason"),
                h.dd.class("change-prose").children(event.reason),
                h.dt("Revision"),
                h.dd(event.revision),
                h.dt("Generation"),
                h.dd(String(event.generation)),
                h.dt("Source reported by"),
                h.dd(event.reportedBy),
              ),
            ),
            h.p("Record " + event.sequence + " · ", h.bdi(event.by)),
          ),
        ),
      ),
    );
}

function projectAccess(h: Tags, settings: View["settings"]) {
  if (!settings) return null;
  const capabilities = [
    "Compare revisions",
    ...(settings.canReport ? ["Report sources"] : []),
    ...(settings.canApprove ? ["Approve"] : []),
    ...(settings.canSelect ? ["Select"] : []),
    ...(settings.canVerify ? ["Verify previews"] : []),
  ];
  return h.details
    .class("change-access")
    .children(
      h.summary("Your preview permissions"),
      h.p(capabilities.join(" · ")),
      h.p(
        "The site policy sets these permissions. Each revision shows which actions are available now.",
      ),
    );
}

export const ReviewContext = Schema.Struct({
  guidance: Schema.NullOr(ProjectConfig.fields.guidance),
  expiring: Schema.Array(CandidateId),
  query: Schema.String,
});
function reviewTools(h: Tags, context: typeof ReviewContext.Type) {
  return h.div
    .class("review-tools")
    .children(
      h.div
        .class("links")
        .children(
          h.a.attr("href", "/p/settings").children("Settings and evidence"),
          h.form
            .attr("method", "post")
            .attr("action", "/p/events")
            .children(
              h.input
                .attr("type", "hidden")
                .attr("name", "query")
                .attr("value", context.query),
              h.button.class("secondary").children("Wait for changes · 15s"),
            ),
        ),
      context.guidance === null
        ? h.p
            .class("change-notice")
            .children(
              "Project guidance unavailable. Reload to check preview warnings.",
            )
        : context.guidance
          ? h.p("Project guidance · ", h.bdi(context.guidance))
          : null,
      context.expiring.length
        ? h.p
            .class("change-notice")
            .children(
              "Preview expiring soon · ",
              h.bdi(context.expiring.join(", ")),
            )
        : null,
    );
}
export function comparisonContent(
  h: Tags,
  view: View,
  context?: typeof ReviewContext.Type,
) {
  const { candidates, proposal, reportedBy, scope, selection, sequence } = view;
  const heading =
    candidates.length === 1 ? "Review candidate" : "Compare candidates";
  return h.div.class("change-page").children(
    h.section
      .class("change-intro")
      .children(
        h.div(
          h.p.class("change-id").children(h.bdi(proposal.changeId)),
          h.h1(heading),
          h.p(h.bdi(scope.organizationId + " / " + scope.projectId)),
        ),
        h.a.attr("href", "/p/").children("Back to dashboard"),
      ),
    context ? reviewTools(h, context) : null,
    proposalPanel(h, view),
    h.section
      .class("change-section")
      .attr("aria-labelledby", "candidates")
      .children(
        h.h2.attr("id", "candidates").children("Candidates"),
        h.div
          .class("change-grid")
          .children(
            candidates.map((candidate) => candidateCard(h, view, candidate)),
          ),
      ),
    h.section
      .class("change-handover")
      .attr("aria-labelledby", "handover")
      .children(
        h.h2.attr("id", "handover").children("Change handover"),
        selectionRecord(h, selection),
        decisionTrail(h, view.history),
        projectAccess(h, view.settings),
        h.p(
          "Share this page or give your agent the Change ID. Each reviewer signs in with their own permissions.",
        ),
        h.p(
          "Revisions reflect the latest report. Refresh the source before deciding. Selection leaves production unchanged.",
        ),
        h.p
          .class("change-owner")
          .children(
            "Latest report by ",
            h.bdi(reportedBy),
            " · Record ",
            String(sequence),
          ),
      ),
  );
}

export const changeLookupStyle = `.change-lookup .import-fields{display:flex;align-items:end;flex-wrap:wrap;margin:10px 0 0}.change-lookup .import-fields label{flex:1 1 190px;max-width:360px}`;

export const comparisonStyle = `
.review-tools{margin:0 0 18px}.review-tools form{margin:0}.review-tools p{margin-top:12px}.change-page{padding-bottom:32px}.change-intro{margin:34px 0 24px}.change-id{font:600 13px/1.5 monospace;color:#863405;margin:0 0 5px}
.change-proposal,.change-section,.change-handover{display:block;margin:0 0 24px}.change-page h2,.change-page h3{margin:0;line-height:1.25;overflow-wrap:anywhere}
.change-page h2{font-size:20px;letter-spacing:-.03em}.change-page h3{font-size:16px}
.change-head{display:flex;align-items:baseline;justify-content:space-between;gap:7px 16px;flex-wrap:wrap}
.change-proposal{color:white;background:#1d322d;border-radius:16px;padding:24px}.change-proposal p,.change-proposal summary{color:#d8e6e0}
.change-proposal .change-outcome{font-size:clamp(20px,3vw,26px);font-weight:600;letter-spacing:-.03em;color:white;margin:10px 0 6px;max-width:65ch}
.change-proposal .change-owner,.change-owner{margin-top:12px;font-size:13px}.change-proposal details{border-top:1px solid #536963;margin-top:14px;padding-top:5px}
.change-proposal .change-pill,.change-proposal dl{color:#e0eae4;background:#122521}.change-proposal :focus-visible{outline-color:#ffc18b}
.change-criteria{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:10px 22px;margin-top:8px}
.change-criteria ul,.change-blockers{padding-left:19px;margin:6px 0 13px;overflow-wrap:anywhere}
.change-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));align-items:start;gap:14px;margin-top:11px}
.change-candidate,.change-handover{background:#fff;border:1px solid #dedfd9;border-radius:16px;padding:19px 24px;min-width:0}
.change-candidate .change-pill,.change-pill{display:inline-block;margin:0;border-radius:6px;padding:3px 8px;font-size:13px;background:#fff2e6;color:#863405}
.change-candidate .change-pill.current,.change-pill.current{background:#e8f4ec;color:#246143}
.change-candidate h3,.change-handover h3{min-width:0}.change-page dl{border-radius:8px}
.change-revision{margin:4px 0 9px}.change-description{white-space:pre-wrap;color:#20221f}.change-prose{white-space:pre-wrap;font:inherit}
.change-preview,.change-notice{margin:14px 0 10px;padding:12px 14px;border-radius:9px;font-size:14px}
.change-preview{background:#edf6f1}.change-preview a,.change-preview summary{color:#20573e}.change-preview summary{padding-bottom:0}
.change-notice{background:#fff2e6;color:#78340e;border-left:3px solid #d65b14}
.change-access{margin:12px 0}.change-access summary{font-weight:600;font-size:14px;color:#245b4e}.change-access p{font-size:14px}
.change-trail{margin:18px 0;border-block:1px solid #dedfd9;padding:16px 0}
.change-trail ol{padding:0 0 0 8px;list-style:none;margin:12px 0 0}
.change-trail li{position:relative;padding:0 0 10px 18px;border-left:1px solid #c8d7ce}
.change-trail li:last-child{padding-bottom:0;border-color:transparent}
.change-trail li:before{content:"";position:absolute;top:7px;left:-5px;width:9px;height:9px;border-radius:50%;background:#246143}
.change-trail summary{font-size:15px;font-weight:600;overflow-wrap:anywhere;padding:0}
.change-trail code{font-size:13px;font-weight:400;margin-left:10px;color:#626761}
.change-trail p{font-size:13px;margin:2px 0 0}
.change-blockers{color:#863405;font-size:14px;margin:10px 0 5px}
.change-action{margin-top:10px}.change-action summary{margin-top:8px;border:1px solid #f4caa7;border-radius:8px;padding:9px 13px;color:#863405;background:#fff2e6;font-weight:600;list-style:none}
.change-action summary::-webkit-details-marker{display:none}.change-action summary:hover{background:#ffe5cb}.change-action label,.change-action textarea{display:block;width:100%;margin-bottom:8px}
.change-action label{font-size:14px;font-weight:600}.change-action textarea{margin-top:5px;padding:8px 10px;border:1px solid #adafa7;border-radius:8px;font:inherit;font-weight:400;color:inherit;resize:vertical}
.change-action textarea:focus-visible{outline:2px solid #a53c06;outline-offset:3px}
.change-handover h2{margin-bottom:8px}.change-handover dl{margin:8px 0}.change-handover p+p{margin-top:8px}
@media(max-width:680px){.change-intro{flex-wrap:wrap;margin-top:24px}.change-proposal,.change-candidate,.change-handover{padding:16px}}
`;
