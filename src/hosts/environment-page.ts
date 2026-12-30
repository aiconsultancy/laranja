import { DateTime, Effect, Option, Schema } from "effect";

import type { Tags } from "./dashboard-changes.ts";
import {
  EnvironmentInput,
  type EnvironmentSession,
  type EnvironmentRead,
  type HeldGateway,
  type EnvironmentView,
} from "./environment-contract.ts";
import { form } from "./gateway-input.ts";

type View = typeof EnvironmentView.Type;
const path = "/p/environment";
const command = Schema.fromJsonString(EnvironmentInput);
const actions = {
  Request: "Request release",
  Approve: "Approve release",
  Start: "Start release",
  Deliver: "Deliver release",
  Cancel: "Cancel release",
  Observe: "Check production",
  Rollback: "Roll back production",
} satisfies Record<typeof EnvironmentInput.Type.action, string>;
const phases = {
  idle: "No release in progress",
  reserved: "Awaiting approval",
  approved: "Release approved",
  executing: "Release in progress",
  recovering: "Recovery in progress",
} satisfies Record<View["phase"], string>;

export const visitEnvironment = Effect.fn("dashboard.visitEnvironment")(
  function* (request: Request, environment: EnvironmentSession) {
    if (request.method === "GET") return yield* environment.get({});
    if (environment.recovery || request.method !== "POST") {
      environment.closeRecovery?.();
      return new Response(null, { status: 405 });
    }
    const fields = yield* form(request, 4096);
    const input = Schema.decodeUnknownOption(command)(fields.get("command"), {
      onExcessProperty: "error",
    });
    if (fields.size !== 1 || Option.isNone(input))
      return new Response(null, { status: 400 });
    yield* environment.act(input.value);
    return new Response(null, {
      status: 303,
      headers: { Location: path, "Cache-Control": "no-store" },
    });
  },
);

function actionForm(h: Tags, input: typeof EnvironmentInput.Type) {
  const encoded = Schema.encodeOption(command)(input);
  if (Option.isNone(encoded)) return h.p("Release action unavailable.");
  const label = actions[input.action];
  return h.details.class("action").children(
    h.summary(label + "…"),
    h.form
      .attr("method", "post")
      .attr("action", path)
      .children(
        h.input
          .attr("type", "hidden")
          .attr("name", "command")
          .attr("value", encoded.value),
        h.dl(
          h.dt("Operation"),
          h.dd(input.operation),
          h.dt("Expected generation"),
          h.dd(String(input.generation)),
          input.recovery ? h.dt("Restore artefact") : null,
          input.recovery ? h.dd(input.recovery.artifact) : null,
          h.dt(input.recovery ? "Recovery evidence and plan ID" : "Plan ID"),
          h.dd(input.planId),
        ),
        h.button.attr("type", "submit").children(label),
      ),
  );
}

function platformPanel(h: Tags, release: NonNullable<View["platform"]>) {
  const { gateway, runner } = release;
  const time = DateTime.make(release.observedAt).pipe(
    Option.map(DateTime.formatIso),
  );
  return h.div
    .class("connect platform")
    .children(
      h.h2("Platform release"),
      h.p(
        "Worker · ",
        gateway.phase,
        gateway.phase === "observed"
          ? " · " + gateway.version.slice(0, 8)
          : null,
      ),
      h.p(
        "Runner · ",
        runner.phase,
        runner.digest ? " · " + runner.digest.slice(0, 12) : null,
      ),
      Option.isSome(time)
        ? h.p(
            "Checked · ",
            h.time
              .attr("datetime", time.value)
              .children(time.value.slice(0, 19).replace("T", " ") + " UTC"),
          )
        : null,
      h.details(
        h.summary("Paired artefacts"),
        h.dl(
          h.dt("Change"),
          h.dd(release.target.changeId),
          h.dt("Worker version"),
          h.dd(gateway.version),
          h.dt("Worker SHA-256"),
          h.dd(gateway.digest),
          runner.digest ? [h.dt("Runner SHA-256"), h.dd(runner.digest)] : null,
          h.dt("Build fingerprint"),
          h.dd(release.fingerprint),
          h.dt("Approval"),
          h.dd(release.approval),
        ),
      ),
    );
}

function releaseEvidence(h: Tags, view: View) {
  const { current, previous, evidence } = view;
  return h.details(
    h.summary("Release evidence"),
    h.dl(
      view.direct ? h.dt("Direct delivery plan ID") : null,
      view.direct ? h.dd(view.direct.planId) : null,
      h.dt("Current artefact SHA-256"),
      h.dd(current ?? "None"),
      h.dt("Previous artefact SHA-256"),
      h.dd(previous ?? "None"),
      h.dt("Evidence ID"),
      h.dd(evidence ?? "None"),
    ),
  );
}

function recoveryContent(h: Tags, view: typeof HeldGateway.Type) {
  const { installed, promoted, restored } = view.gateway;
  const time = DateTime.make(view.recordedAt).pipe(
    Option.map(DateTime.formatIso),
    Option.getOrElse(() => "unknown"),
  );
  const selection = (label: string, item: typeof installed) =>
    h.details(
      h.summary(
        label +
          " · Generation " +
          item.generation +
          " · " +
          item.version.slice(0, 8),
      ),
      h.dl(
        h.dt("Worker version"),
        h.dd(item.version),
        h.dt("Deployment"),
        h.dd(item.deployment),
      ),
    );
  return h.div
    .class("environment")
    .children(
      h.section(
        h.div(h.h1("Gateway recovery"), h.p(h.bdi(view.scope))),
        h.a.attr("href", path).children("Refresh"),
      ),
      h.div
        .class("connect platform")
        .children(
          h.h2("Writes on hold"),
          h.p(
            "The gateway returned to the installed version. An independent operator must review the recovery before writes resume.",
          ),
          h.p(
            "Recorded · ",
            h.time
              .attr("datetime", time)
              .children(time.slice(0, 19).replace("T", " ") + " UTC"),
          ),
          h.details(
            h.summary("Incident · " + view.incidentEvidence.slice(0, 12)),
            h.dl(h.dt("Incident evidence"), h.dd(view.incidentEvidence)),
          ),
        ),
      h.div
        .class("connect platform")
        .children(
          h.h2("Gateway history"),
          selection("Installed", installed),
          selection("Promoted", promoted),
          selection("Restored", restored),
        ),
      h.div
        .class("connect platform")
        .children(
          h.h2("Application · Generation " + view.generation),
          h.p("Check release health separately."),
          h.details(
            h.summary(view.operation),
            h.dl(
              h.dt("Artefact SHA-256"),
              h.dd(view.current),
              h.dt("Plan ID"),
              h.dd(view.planId),
              h.dt("Evidence ID"),
              h.dd(view.evidence),
            ),
          ),
        ),
    );
}

export function environmentContent(h: Tags, view: typeof EnvironmentRead.Type) {
  if ("writes" in view) return recoveryContent(h, view);
  const { current, changeId, candidate, history } = view;
  return h.div.class("environment").children(
    h.section(
      h.div(h.h1("Production release"), h.p(h.bdi(view.scope))),
      h.div
        .class("links")
        .children(
          h.a.attr("href", "/p/").children("Back to dashboard"),
          h.a.attr("href", path).children("Refresh"),
        ),
    ),
    h.div.class("production list").children(
      h.aside(
        h.h2("Generation " + view.generation),
        h.span.class("health " + view.health).children(
          {
            healthy: "Healthy",
            unhealthy: "Unhealthy",
            unknown: "Health unknown",
          }[view.health],
        ),
      ),
      h.article(
        h.div
          .class("live")
          .children(
            view.direct
              ? h.b("Direct delivery · ", h.bdi(view.direct.serviceId))
              : h.b(phases[view.phase]),
            view.direct ? h.span("Tests · ", view.direct.tests) : null,
            changeId
              ? h.a
                  .attr(
                    "href",
                    "/p/changes?changeId=" + encodeURIComponent(changeId),
                  )
                  .children("Change " + changeId)
              : null,
          ),
        view.direct ? h.p(phases[view.phase]) : null,
        view.observedAt
          ? h.p(
              "Observed · ",
              DateTime.make(view.observedAt).pipe(
                Option.map(DateTime.formatIso),
                Option.getOrElse(() => "unknown"),
              ),
            )
          : null,
        candidate ? h.p("Candidate · ", h.bdi(candidate)) : null,
        h.p(
          current
            ? "Current artefact · " + current.slice(0, 12)
            : "No production artefact",
        ),
        releaseEvidence(h, view),
      ),
    ),
    view.platform ? platformPanel(h, view.platform) : null,
    h.div.class("connect").children(
      h.h2("Next steps"),
      view.blockers.map((reason) => h.p(h.bdi(reason))),
      view.actions.length
        ? view.actions.map((input) => actionForm(h, input))
        : h.p("No actions available to you for this release."),
    ),
    h.div
      .class("list")
      .children(
        h.aside(h.h2("Release history")),
        history.length
          ? history.map((entry) =>
              h.article(
                h.div
                  .class("live")
                  .children(
                    h.b(entry.operation),
                    h.span("Generation " + entry.generation),
                  ),
                h.p(
                  entry.result,
                  " · ",
                  h.bdi(entry.actor),
                  entry.delegator ? " for " + entry.delegator : null,
                ),
              ),
            )
          : h.p.class("empty").children("No release history yet."),
      ),
  );
}

export const environmentStyle = `
.environment{padding-bottom:32px}.environment section{flex-wrap:wrap}.environment section>div{min-width:0}
.environment .production .live{margin-bottom:8px}.environment .live span{margin:0 0 0 auto}
.environment .healthy:before{background:#75d7a2}.environment .unhealthy:before{background:#ff986a}
@media(min-width:850px){.platform dl{display:grid;grid-template-columns:150px 1fr;gap:6px}.platform dd{margin:0}}
.environment .connect dl{border-radius:8px}.environment .action[open] summary:after{content:""}
`;
