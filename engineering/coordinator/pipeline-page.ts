import { Effect, Schema } from "effect";
import { Html, HtmlServer } from "effect/ui/html";

import type { Tags } from "../../src/hosts/dashboard-changes.ts";
import { style } from "../../src/hosts/dashboard-style.ts";
import { ManagedTestHistory } from "../../src/hosts/managed-run-contract.ts";
import { PlanError } from "../../src/preview-plan/index.ts";

type Check = typeof ManagedTestHistory.Type.test;
type Attempt = Extract<Check, { runId: unknown }>;
type Review = Extract<Check, { reason: "review" }>;

const labels = {
  "root-changed": "Service root changed",
  "worker-bindings": "Worker bindings",
  "package-limit": "Package file too large",
  "package-unreadable": "Unreadable package file",
  "package-invalid": "Invalid package file",
  "package-manager": "Package manager",
  framework: "Framework",
  "build-script": "Build script",
  "test-script": "Test script",
  output: "Build output",
  "package-only": "Only package services are supported",
  "runner-image": "Runner image",
  test: "Test command",
  "preview-smoke": "Preview smoke check",
} satisfies Record<Review["reasons"][number], string>;

function headline(test: Check) {
  switch (test.status) {
    case "held":
      return test.reason === "review" ? "Setup needs review" : "No reservation";
    case "skipped":
      return "Skipped";
    case "waiting":
      return "Awaiting result";
    case "passed":
      return "Passed";
    case "failed":
      return "Failed";
  }
}

function guidance(h: Tags, test: Check) {
  switch (test.status) {
    case "held":
      return test.reason === "review"
        ? h.div(
            h.p("Review the setup before starting tests."),
            h.ul(test.reasons.map((key) => h.li(labels[key]))),
          )
        : h.p("There is no test reservation for these inputs.");
    case "skipped":
      return h.p(
        test.reason === "optional-unconfigured"
          ? "No optional test was configured."
          : "An optional test was available and left unselected.",
      );
    case "waiting":
      return h.p(
        "Reserved. No verified result has arrived. Worker activity is unknown.",
      );
    case "passed":
      return h.p(
        "The verified test result passed. Check preview readiness separately.",
      );
    case "failed":
      return h.p(
        "Review the failed test with the service owner before continuing.",
      );
  }
}

const duration = (ms: number) =>
  ms >= 1000 && ms % 1000 === 0 ? ms / 1000 + " s" : ms + " ms";

function attempts(h: Tags, test: Attempt) {
  const { previous } = test;
  return h.ol
    .class("attempts")
    .attr("role", "list")
    .children(
      previous
        ? h.li(
            h.div(h.b("First attempt"), h.p("Timed out · Worker stopped")),
            h.code(duration(previous.durationMs)),
          )
        : null,
      h.li
        .class(test.status)
        .children(
          h.div(h.b(previous ? "Retry" : "Test attempt"), h.p(headline(test))),
          "durationMs" in test ? h.code(duration(test.durationMs)) : null,
        ),
    );
}

function pipeline(h: Tags, history: typeof ManagedTestHistory.Type) {
  const { scope, serviceId, changeId, candidateId, head, test } = history;
  const attempt = "runId" in test ? test : undefined;
  return h.div
    .class("pipeline")
    .children(
      h.section(
        h.div(
          h.p
            .class("place")
            .children(
              scope.organizationId,
              " / ",
              scope.projectId,
              " / Preview",
            ),
          h.h1("Pipeline · ", h.bdi(serviceId)),
          h.p(
            "Change ",
            changeId,
            " · ",
            candidateId,
            " · ",
            h.code(head.slice(0, 12)),
          ),
        ),
      ),
      h.div
        .class("check")
        .children(
          h.div
            .class("check-head")
            .children(
              h.h2("Managed test"),
              h.span(
                "required" in test
                  ? test.required
                    ? "Required"
                    : "Optional"
                  : "Setup",
              ),
            ),
          h.div
            .class("grid")
            .children(
              h.div
                .class("summary")
                .children(
                  h.b
                    .class("result-label " + test.status)
                    .children(headline(test)),
                  guidance(h, test),
                  attempt
                    ? h.p
                        .class("match")
                        .children(
                          attempt.match === "same-candidate"
                            ? "Same candidate"
                            : "Different candidate pin · Matching inputs",
                          " · ",
                          h.code(attempt.originHead.slice(0, 12)),
                        )
                    : null,
                ),
              attempt ? attempts(h, attempt) : null,
            ),
          h.details(
            h.summary("Revision and evidence IDs"),
            h.dl(
              h.dt("Installation"),
              h.dd(history.installationId),
              h.dt("Proposal version"),
              h.dd(String(history.version)),
              h.dt("Candidate generation"),
              h.dd(String(history.generation)),
              h.dt("Candidate revision"),
              h.dd(head),
              attempt
                ? [
                    h.dt("Test revision"),
                    h.dd(attempt.originHead),
                    h.dt("Run ID"),
                    h.dd(attempt.runId),
                  ]
                : null,
              attempt?.previous
                ? [h.dt("Timed-out run ID"), h.dd(attempt.previous.runId)]
                : null,
            ),
          ),
        ),
      h.footer(
        "Read-only preview history. Release and production health are checked separately.",
      ),
    );
}

// Static Effect UI only. Recheck the experimental renderer on upgrade.
// oxlint-disable-next-line effecttsgo/experimental-api-usage
const Pipeline = Html.component({
  name: "ManagedPipeline",
  props: ManagedTestHistory,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => pipeline(h, h.props),
});

const rules = `
.pipeline{overflow-wrap:anywhere}
.place,.match,.check-head span{font-size:13px;font-weight:600}
.place{margin-bottom:12px}
.check{background:#fff;border:1px solid #d9ddd5;border-radius:16px;overflow:hidden}
.check-head,.attempts li{display:flex;align-items:center;justify-content:space-between;gap:12px}
.check-head{padding:16px 24px;background:#f0f2eb;border-bottom:1px solid #dedfd9}
.check h2{margin:0;font-size:17px;letter-spacing:-.03em}
.check-head span{color:#4d554d}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:32px;padding:24px}
.result-label{font-size:26px;letter-spacing:-.035em;color:#664414}
.failed,.failed p{color:#a52a21}.passed,.passed p{color:#17603c}
.match{margin-top:16px}
.attempts{padding:0;margin:0;list-style:none}
.attempts li{border-left:3px solid #9a6b27;padding:4px 0 4px 16px}
.attempts li.failed{border-color:#b63424}.attempts li.passed{border-color:#287c54}
.attempts b{color:#20221f}.attempts p{font-size:14px;margin:0}
.attempts li+li{margin-top:14px}
.attempts code{white-space:nowrap;font-variant-numeric:tabular-nums}
.check details{border-top:1px solid #e4e6df;padding:10px 24px}
.check summary{font-weight:600;color:#853606;font-size:14px}
.check dl{margin:6px 0;border-radius:8px}
@media(max-width:680px){
.grid{display:block;padding:18px}.attempts{margin-top:20px}
.check-head{padding:14px 18px}.check details{padding:10px 18px}
.result-label{font-size:23px}
}`;

export const renderPipeline = Effect.fnUntraced(function* (
  history: typeof ManagedTestHistory.Type,
) {
  // oxlint-disable-next-line effecttsgo/experimental-api-usage
  const { html, failures } = yield* HtmlServer.renderToHtml(Pipeline, history, {
    budget: 0,
  });
  if (!html || failures.length)
    return yield* PlanError.make({ phase: "store" });
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pipeline · Laranja</title><style>${style}${rules}</style></head>
<body><main><header><strong>Laranja</strong><span>Private workspace</span></header>${html}</main></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex",
      },
    },
  );
});
