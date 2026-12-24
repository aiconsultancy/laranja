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

const nextStep = {
  none: "",
  "check-route":
    "Check the production route and Access policy, then retry the probe.",
  "check-release":
    "Compare the expected and served digests before taking release action.",
  probe: "Ask an authorised verifier for a fresh check.",
  deploy: "A production Admin can promote a verified preview when ready.",
} satisfies Record<Observation["nextAction"], string>;

function evidence(h: Tags, observation: Observation) {
  const { status, reason, report, generation, current, nextAction } =
    observation;
  const measured = report
    ? DateTime.make(report.measuredAt).pipe(
        Option.map(DateTime.formatIso),
        Option.getOrElse(() => ""),
      )
    : "";
  return h.div.class("production list").children(
    h.aside(h.h2("Production check"), h.span("Generation " + generation)),
    h.article(
      h.div.class("live").children(
        h.b(
          {
            healthy: "Healthy",
            failed: "Check failed",
            mismatch: "Release mismatch",
            unknown: "Unknown",
          }[status],
        ),
        measured
          ? h.time
              .attr("datetime", measured)
              .children(measured.slice(0, 19).replace("T", " ") + " UTC")
          : null,
      ),
      h.p(
        explanation[reason],
        report?.result.kind === "failed"
          ? " HTTP " + report.result.status + "."
          : "",
      ),
      nextStep[nextAction] ? h.p(nextStep[nextAction]) : null,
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
          ? evidence(h, observation)
          : null,
    );
}

export const settingsStyle = `
.project-settings section{flex-wrap:wrap}.project-settings section>div{min-width:0}
.project-settings .connect dl{margin:12px 0;border-radius:8px}.project-settings .guidance{font:inherit;white-space:pre-wrap}
.config-diff{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:8px 20px}
.config-diff h3{margin:0;font-size:16px}.project-settings .links{margin-top:16px}
.project-settings .live{margin-bottom:8px}.project-settings .live time{font-size:14px}
@media(max-width:680px){.project-settings .import-fields input{font-size:16px}}
`;
