import { DateTime, Option, Schema } from "effect";

import type { Tags } from "./dashboard-changes.ts";
import { ObservationView } from "./observation.ts";
import { ConfigPlan, ProjectConfig } from "./project-config.ts";

export const SettingsProps = Schema.Struct({
  config: ProjectConfig,
  plan: Schema.optionalKey(ConfigPlan),
  observation: ObservationView.pipe(Schema.NullOr, Schema.optionalKey),
});

type Config = typeof ProjectConfig.Type;
type Observation = typeof ObservationView.Type;
type Incident = Observation["incidents"][number];
type Report = Incident["first"];

function previewValues(
  h: Tags,
  values: Pick<Config, "guidance" | "warningHours">,
) {
  const { guidance, warningHours } = values;
  return h.dl(
    h.dt("Review guidance"),
    h.dd.class("guidance").children(guidance ? h.bdi(guidance) : "None"),
    h.dt("Expiry warning"),
    h.dd(
      warningHours === 0
        ? "Off"
        : warningHours +
            (warningHours === 1 ? " hour" : " hours") +
            " before expiry",
    ),
  );
}

function edit(h: Tags, config: Config) {
  if (!config.canEdit) return previewValues(h, config);
  return h.form
    .attr("method", "post")
    .attr("action", "/p/settings")
    .children(
      h.input
        .attr("type", "hidden")
        .attr("name", "expected")
        .attr("value", String(config.revision)),
      h.div
        .class("import-fields")
        .children(
          h.label(
            "Review guidance",
            h.input
              .attr("type", "text")
              .attr("name", "guidance")
              .attr("maxlength", "280")
              .attr("value", config.guidance)
              .attr("placeholder", "Check the links on mobile"),
          ),
          h.label(
            "Expiry warning (hours)",
            h.input
              .attr("type", "number")
              .attr("name", "warningHours")
              .attr("min", "0")
              .attr("max", "168")
              .attr("required", "")
              .attr("value", String(config.warningHours)),
          ),
          h.button
            .attr("type", "submit")
            .attr("name", "action")
            .attr("value", "plan")
            .children("Review settings"),
        ),
      h.p(
        "Everyone with preview access can read this guidance. Use 0 hours to turn off warnings.",
      ),
    );
}

function confirm(h: Tags, { current, apply }: typeof ConfigPlan.Type) {
  return h.form
    .attr("method", "post")
    .attr("action", "/p/settings")
    .children(
      h.div
        .class("config-diff")
        .children(
          h.div(h.h3("Current"), previewValues(h, current)),
          h.div(h.h3("Proposed"), previewValues(h, apply)),
        ),
      Object.entries(apply).map(([name, value]) =>
        h.input
          .attr("type", "hidden")
          .attr("name", name)
          .attr("value", String(value)),
      ),
      h.details(h.summary("Plan SHA-256"), h.code(apply.digest)),
      h.div
        .class("links")
        .children(
          h.button
            .attr("type", "submit")
            .attr("name", "action")
            .attr("value", "apply")
            .children("Apply settings"),
          h.a.attr("href", "/p/settings").children("Cancel"),
        ),
    );
}

const explanation = {
  matched: "The verifier received the expected production files.",
  "wrong-bytes": "The served files differ from the expected release.",
  "http-failure": "The production request failed.",
  unreachable: "The verifier could not reach the site. Its health is unknown.",
  "not-deployed": "No production release",
  missing: "This release has no independent check yet.",
  expired: "The last check is too old to confirm the current release.",
  revoked: "The previous verifier no longer has permission.",
} satisfies Record<Observation["reason"], string>;

function nextStep(h: Tags, action: Observation["nextAction"]) {
  switch (action) {
    case "none":
      return null;
    case "check-route":
      return h.p("Check the production route from an external network.");
    case "check-release":
      return h.p(
        "Compare the expected and served digests in Release evidence.",
      );
    case "probe":
      return h.p(
        "Run ",
        h.code("laranja observation probe"),
        " for a fresh check.",
      );
    case "ask-verifier":
      return h.p("Ask an authorised verifier for a fresh check.");
    case "check-release-status":
      return h.p("Check release status with ", h.code("laranja status"), ".");
  }
}

function measuredTime(h: Tags, report: Report) {
  const measured = DateTime.make(report.measuredAt);
  if (Option.isNone(measured)) return null;
  const iso = DateTime.formatIso(measured.value);
  return h.time
    .attr("datetime", iso)
    .children(iso.slice(0, 19).replace("T", " ") + " UTC");
}

function reportResult({ result, current }: Report) {
  switch (result.kind) {
    case "failed":
      return "HTTP " + result.status;
    case "unreachable":
      return "Probe inconclusive";
    case "served":
      return result.digest === current
        ? "Expected files verified"
        : "Unexpected files served";
  }
}

function retainedCheck(h: Tags, { lastReliable, report }: Observation) {
  if (
    !lastReliable ||
    (report?.target === lastReliable.target &&
      report.measuredAt === lastReliable.measuredAt)
  )
    return null;
  return h.div
    .class("retained-check")
    .children(
      h.h3("Last reliable check"),
      h.p(
        "Generation " +
          lastReliable.generation +
          " · " +
          reportResult(lastReliable),
      ),
      h.p(measuredTime(h, lastReliable), " · ", h.bdi(lastReliable.verifier)),
    );
}

function incidentSample(
  h: Tags,
  label: string,
  report: Report,
  finding?: string,
) {
  return h.div(
    h.dt(label),
    h.dd(finding ? h.span(finding) : null, measuredTime(h, report)),
  );
}

function incidentEntry(
  h: Tags,
  generation: Observation["generation"],
  incident: Incident,
) {
  const { id, first, latest, count, recovered } = incident;
  const fragment = "incident-" + id;
  const current = first.generation === generation;
  const finding = reportResult(latest);
  const initialFinding = reportResult(first);
  return h.li
    .attr("id", fragment)
    .children(
      h.div
        .class("incident-heading")
        .children(
          h.div(
            h.h3(finding),
            h.p(
              (current ? "Current release" : "Earlier release") +
                " · Generation " +
                first.generation,
            ),
          ),
          h.p(recovered ? "Recovery verified" : "Recovery unverified"),
        ),
      h.dl
        .class("incident-samples")
        .children(
          incidentSample(
            h,
            "First report",
            first,
            initialFinding !== finding ? initialFinding : undefined,
          ),
          count > 1
            ? incidentSample(h, "Latest of " + count + " reports", latest)
            : null,
          recovered ? incidentSample(h, "Verified recovery", recovered) : null,
        ),
      h.div
        .class("incident-links")
        .children(
          h.details(
            h.summary("Artefact and verifier"),
            h.dl(
              h.dt("Expected artefact SHA-256"),
              h.dd(first.current),
              first.result.kind === "served"
                ? [
                    h.dt("First served artefact SHA-256"),
                    h.dd(first.result.digest),
                  ]
                : null,
              count > 1 && latest.result.kind === "served"
                ? [
                    h.dt("Latest served artefact SHA-256"),
                    h.dd(latest.result.digest),
                  ]
                : null,
              h.dt("First verifier"),
              h.dd(h.bdi(first.verifier)),
              count > 1
                ? [h.dt("Latest verifier"), h.dd(h.bdi(latest.verifier))]
                : null,
              recovered
                ? [h.dt("Recovery verifier"), h.dd(h.bdi(recovered.verifier))]
                : null,
            ),
          ),
          h.a.attr("href", "#" + fragment).children("Incident link"),
        ),
    );
}

function incidentHistory(h: Tags, { generation, incidents }: Observation) {
  if (incidents.length === 0) return null;
  return h.div
    .class("list incident-history")
    .children(
      h.aside(h.h2("Incident history")),
      h.ol
        .attr("role", "list")
        .children(
          incidents.map((incident) => incidentEntry(h, generation, incident)),
        ),
    );
}

function evidence(h: Tags, observation: Observation) {
  const { status, reason, report, generation, current, nextAction } =
    observation;
  return h.div.class("production list").children(
    h.aside(h.h2("Production check"), h.span("Generation " + generation)),
    h.article(
      h.div.class("live").children(
        h.b(
          {
            healthy: "Healthy",
            unhealthy: "Unhealthy",
            unreachable: "Unreachable",
            unknown: "Unknown",
          }[status],
        ),
        report ? measuredTime(h, report) : null,
      ),
      h.p(
        explanation[reason],
        report?.result.kind === "failed"
          ? " HTTP " + report.result.status + "."
          : "",
      ),
      nextStep(h, nextAction),
      retainedCheck(h, observation),
      current
        ? h.details(
            h.summary("Release evidence"),
            h.dl(
              h.dt("Production origin"),
              h.dd(observation.origin),
              h.dt("Expected artefact SHA-256"),
              h.dd(current),
              report?.result.kind === "served"
                ? [h.dt("Served artefact SHA-256"), h.dd(report.result.digest)]
                : null,
              report ? [h.dt("Verifier"), h.dd(h.bdi(report.verifier))] : null,
            ),
          )
        : null,
    ),
  );
}

export function settingsContent(
  h: Tags,
  { config, plan, observation }: typeof SettingsProps.Type,
) {
  const { scope, revision, origin } = config;
  return h.div
    .class("project-settings")
    .children(
      h.section(
        h.div(
          h.h1("Project settings"),
          h.p(h.bdi(scope.organizationId + " / " + scope.projectId)),
        ),
        h.a.attr("href", "/p/").children("Back to dashboard"),
      ),
      h.div
        .class("connect")
        .children(
          h.h2(plan ? "Confirm preview settings" : "Preview settings"),
          h.p(
            (origin === "default" ? "Defaults" : "Project") +
              " · Revision " +
              revision,
          ),
          plan && config.canEdit ? confirm(h, plan) : edit(h, config),
        ),
      observation === null
        ? h.p
            .class("connect")
            .children("Production check unavailable. Reload to try again.")
        : observation
          ? [evidence(h, observation), incidentHistory(h, observation)]
          : null,
    );
}

export const settingsStyle = `
.project-settings section{flex-wrap:wrap}.project-settings section>div{min-width:0}
.project-settings .connect dl{margin:12px 0;border-radius:8px}.project-settings .guidance{font:inherit;white-space:pre-wrap}
.config-diff{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:8px 20px}
.config-diff h3{margin:0;font-size:16px}.project-settings .links{margin-top:16px}
.project-settings .live{margin-bottom:8px}.project-settings .live time{font-size:14px}

.retained-check{margin-top:12px;padding:12px;border-radius:8px;background:#122521;overflow-wrap:anywhere}
.retained-check h3,.incident-heading h3{margin:0;font-size:16px}
.retained-check p,.incident-heading p{font-size:14px}
.incident-history{margin-bottom:20px}
.incident-history ol{list-style:none;padding:0;margin:0}
.incident-history li{padding:18px 24px;border-top:1px solid #e4e6df;scroll-margin-top:12px}
.incident-history li:target{background:#fffaf3;box-shadow:inset 4px 0 #a53c06}
.incident-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:4px 24px;flex-wrap:wrap}
.incident-history .incident-samples{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:8px 16px;margin:12px 0;border-radius:8px}
.incident-samples dd{margin:1px 0 0;font:inherit}.incident-samples span,.incident-samples time{display:block;font-size:14px}
.incident-samples time{color:#626761}
.incident-links{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:8px 16px}
.incident-links details{grid-column:1;grid-row:1;min-width:0}.incident-links a{grid-column:2;grid-row:1;padding:6px 10px}
@media(max-width:680px){.project-settings .import-fields input{font-size:16px}.incident-history li{padding:14px 16px}.incident-history .incident-samples{grid-template-columns:1fr}}
`;
