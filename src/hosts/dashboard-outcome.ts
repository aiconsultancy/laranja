import { DateTime } from "effect";

import type { Tags } from "./dashboard-changes.ts";
import type { OutcomeRelease, OutcomeView } from "./outcome-record.ts";

export const outcomePath = "/p/outcome";
export function outcomeUrl({
  changeId,
  release,
  generation,
}: typeof OutcomeRelease.Type) {
  return (
    outcomePath +
    "?" +
    new URLSearchParams({ changeId, release, generation: String(generation) })
  );
}

const label = {
  pending: "Window open",
  unknown: "Outcome unknown",
  met: "Target met",
  missed: "Target missed",
} satisfies Record<typeof OutcomeView.Type.assessment.status, string>;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
function time(h: Tags, ms: number) {
  const date = iso(ms);
  return h.time
    .attr("datetime", date)
    .children(date.replace("T", " ").replace(/(?:\.000)?Z$/, " UTC"));
}
const percent = (bp: number) => `${bp / 100}%`;
const signed = (value: number) => (value > 0 ? "+" : "") + value;

function measurementForm(h: Tags, release: typeof OutcomeRelease.Type) {
  return h.div.class("connect").children(
    h.h2("Record measurement"),
    h.p(
      "Use the stated source and an observation at or after the window end. Check both fields before saving. The measurement is permanent.",
    ),
    h.form
      .attr("method", "post")
      .attr("action", outcomeUrl(release))
      .children(
        h.div
          .class("outcome-fields")
          .children(
            h.label(
              "Observation time (UTC)",
              h.input
                .attr("type", "datetime-local")
                .attr("step", "0.001")
                .attr("name", "observedAt")
                .attr("required", ""),
            ),
            h.label(
              "Measured percentage",
              h.input
                .attr("type", "number")
                .attr("min", "0")
                .attr("max", "100")
                .attr("step", "0.01")
                .attr("name", "percent")
                .attr("required", ""),
            ),
          ),
        h.button
          .attr("type", "submit")
          .attr("name", "action")
          .attr("value", "record")
          .children("Record measurement"),
      ),
  );
}

function acceptForm(
  h: Tags,
  { context, observation }: NonNullable<typeof OutcomeView.Type.measurement>,
) {
  return h.div.class("connect").children(
    h.h2("Accept shortfall"),
    h.p("This decision is permanent. The assessment stays Target missed."),
    h.form
      .attr("method", "post")
      .attr("action", outcomeUrl(context.pin))
      .children(
        h.input
          .attr("type", "hidden")
          .attr("name", "observedAt")
          .attr("value", String(observation.observedAt)),
        h.input
          .attr("type", "hidden")
          .attr("name", "valueBasisPoints")
          .attr("value", String(observation.valueBasisPoints)),
        h.label(
          "Acceptance reason",
          h.textarea
            .attr("name", "reason")
            .attr("rows", "3")
            .attr("maxlength", "1024")
            .attr("required", ""),
        ),
        h.button
          .attr("type", "submit")
          .attr("name", "action")
          .attr("value", "accept")
          .children("Accept shortfall"),
      ),
  );
}

export function outcomeContent(h: Tags, view: typeof OutcomeView.Type) {
  const { assessment, measurement, canRecord, canAccept } = view;
  const { status, context, observation } = assessment;
  const { pin, metric, owner, baselineBasisPoints, targetBasisPoints } =
    context;
  const relative =
    "relativePercent" in assessment ? assessment.relativePercent : null;
  const acceptance = "acceptance" in assessment ? assessment.acceptance : null;
  const changeUrl = "/p/changes?changeId=" + encodeURIComponent(pin.changeId);
  return h.div
    .class("outcome-page")
    .children(
      h.section(
        h.div(
          h.h1("Production outcome"),
          h.p(pin.changeId, " · Generation ", String(pin.generation)),
        ),
        h.a.attr("href", changeUrl).children("Open Change"),
      ),
      h.div
        .class("list outcome-summary")
        .children(
          h.aside(
            h.h2(h.bdi(metric.id)),
            h.span.class("outcome-status " + status).children(label[status]),
          ),
          h.article(
            h.dl
              .class("outcome-values")
              .children(
                h.div(h.dt("Baseline"), h.dd(percent(baselineBasisPoints))),
                h.div(h.dt("Target"), h.dd(percent(targetBasisPoints))),
                h.div(
                  h.dt("Observed"),
                  h.dd(
                    observation?.valueBasisPoints == null
                      ? "—"
                      : percent(observation.valueBasisPoints),
                  ),
                ),
              ),
            "percentagePointChange" in assessment
              ? h.p(
                  signed(assessment.percentagePointChange),
                  " pp · ",
                  relative
                    ? `${signed(relative.numerator)}${relative.denominator === 1 ? "" : "/" + relative.denominator}% relative`
                    : "Relative change undefined (zero baseline)",
                )
              : h.p(
                  status === "pending"
                    ? "Record after the window closes."
                    : canRecord
                      ? "No completed measurement is available."
                      : "Recording requires permission and proof this release was serving before the window opened. Check both with the project owner.",
                ),
            h.dl
              .class("outcome-facts")
              .children(
                h.dt("Source"),
                h.dd(h.bdi(metric.source)),
                h.dt("Owner"),
                h.dd(h.bdi(owner)),
                h.dt("Window"),
                h.dd(
                  time(h, metric.window.start),
                  " to ",
                  time(h, metric.window.end),
                ),
                measurement
                  ? [
                      h.dt("Observed at"),
                      h.dd(time(h, measurement.observation.observedAt)),
                      h.dt("Recorded by"),
                      h.dd(
                        h.bdi(measurement.recordedBy),
                        " · ",
                        time(h, measurement.recordedAt),
                      ),
                    ]
                  : null,
              ),
            h.details(
              h.summary("Release pin"),
              h.dl(
                h.dt("Production artefact · SHA-256"),
                h.dd(pin.release),
                h.dt("Source revision"),
                h.dd(pin.revision),
                h.dt("Proposal v" + pin.version + " · SHA-256"),
                h.dd(pin.proposalDigest),
              ),
              h.a
                .class("outcome-pinned")
                .attr("href", outcomeUrl(pin))
                .children("Open pinned outcome"),
            ),
          ),
        ),
      acceptance
        ? h.div
            .class("connect outcome-acceptance")
            .children(
              h.h2("Shortfall accepted"),
              h.p(
                h.bdi(acceptance.actor),
                " · ",
                time(h, acceptance.decidedAt),
              ),
              h.p(h.bdi(acceptance.reason)),
            )
        : null,
      canRecord ? measurementForm(h, pin) : null,
      canAccept && measurement ? acceptForm(h, measurement) : null,
    );
}

export const outcomeStyle = `
.outcome-page{padding-bottom:32px}.outcome-page section{flex-wrap:wrap}
.outcome-summary{margin-bottom:20px}.outcome-summary h2{overflow-wrap:anywhere;min-width:0}
.outcome-summary .outcome-status{border-radius:20px;padding:4px 11px;background:#e4e6df;white-space:nowrap}
.outcome-summary .outcome-status.missed{background:#ffead6;color:#813b08}.outcome-summary .outcome-status.met{background:#dcefe1;color:#246143}
.outcome-values{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;padding:0;overflow:hidden;border:1px solid #e4e6df;border-radius:10px;background:#e4e6df}
.outcome-values>div{background:#f7f8f5;padding:12px clamp(8px,2vw,20px)}.outcome-values dd{font:650 clamp(20px,4vw,32px)/1.3 system-ui;margin:0;font-variant-numeric:tabular-nums;letter-spacing:-.04em}
.outcome-summary article>p{margin-top:10px}.outcome-facts{background:transparent;padding:16px 0 0}.outcome-facts dd{font:inherit}
.outcome-summary details dl{border-radius:8px}.outcome-fields{display:grid;grid-template-columns: 1.15fr 1fr;gap:12px;max-width:560px}
.outcome-page form label{display:block;min-width:0;font-size:14px;font-weight:600}.outcome-page :is(input:not([type=hidden]),textarea){display:block;width:100%;margin-top:5px;border:1px solid #adafa7;border-radius:8px;padding:10px 12px;color:#20221f;font:inherit;font-weight:400;background:#fff}.outcome-page textarea{resize:vertical}.outcome-page form button{margin-top:14px}
.outcome-page textarea:focus-visible{outline:2px solid #a53c06;outline-offset:3px}.outcome-pinned{margin-top:8px}
.outcome-acceptance p+p{white-space:pre-wrap}
@media(min-width:681px){.outcome-facts{display:grid;grid-template-columns:120px 1fr;gap:6px}.outcome-facts dd{margin:0}}
@media(max-width:480px){.outcome-fields{grid-template-columns:1fr}.outcome-page form button{width:100%}.outcome-summary .outcome-status{white-space:normal;text-align:center}}
`;
