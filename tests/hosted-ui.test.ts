import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  comparisonError,
  comparisonPage,
  dashboard,
} from "../src/hosts/dashboard.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";

const scope = { organizationId: "example", projectId: "welcome" };
const proposal = {
  changeId: "welcome-copy",
  version: 2,
  owner: "Example owner",
  intent: "Clarify the welcome page.",
  outcome: "Visitors can find the installation guide.",
  constraints: ["Use the existing public guide."],
  examples: ["Open the guide from the welcome page."],
  evidence: ["Record a browser check."],
};
const proposalDigest = "d".repeat(64);
const review = "e".repeat(64);
const candidate = {
  pin: {
    scope,
    changeId: proposal.changeId,
    version: proposal.version,
    proposalDigest,
    candidateId: "direct-link",
    contributor: "author-one",
    specification: 'Add a <script> and "link".',
    root: "site",
    base: "a".repeat(40),
    revision: "b".repeat(40),
    source: {
      scope,
      provider: "artifacts",
      connectionId: "example-connection",
      repositoryId: "welcome-site",
      ref: "refs/heads/direct-link",
    },
    generation: 1,
  },
  available: true,
  approval: null,
  approvalStatus: "missing",
  blockers: ["approval-missing"],
  nextActions: ["approve"],
};
const approval = {
  by: "user:reviewer",
  reason: "Verified the exact revision in a browser.",
  revision: candidate.pin.revision,
  generation: 1,
};
const selection = {
  candidateId: candidate.pin.candidateId,
  by: "user:selector",
  reason: "The guide is easiest to find with the direct link.",
  revision: candidate.pin.revision,
  generation: 1,
  current: true,
};
const example = {
  scope,
  proposal,
  proposalDigest,
  review,
  sequence: 12,
  reportedBy: "service:reporter.access",
  candidates: [candidate],
  selection: null,
};
const render = (data: unknown) =>
  Effect.runPromise(comparisonPage(Schema.decodeUnknownSync(Comparison)(data)));

test("dashboard offers an exact Change lookup only when configured", async () => {
  const withLookup = await Effect.runPromise(
    dashboard([], undefined, undefined, {
      canImport: false,
      changes: true,
      sources: new Map(),
    }),
  );
  expect(await withLookup.text()).toContain(
    '<form method="get" action="/p/changes">',
  );
  const withoutLookup = await Effect.runPromise(dashboard([]));
  expect(await withoutLookup.text()).not.toContain('action="/p/changes"');
});

test("one candidate can be reviewed and approved without scripts", async () => {
  const response = await render(example);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Security-Policy")).toContain(
    "form-action 'self'",
  );
  const html = await response.text();
  expect(html).toContain("Review candidate");
  expect(html).toContain(proposal.outcome);
  expect(html).toContain("Record a browser check.");
  expect(html).toContain("Awaiting approval");
  expect(html).toContain("Change handover");
  expect(html).toContain(example.reportedBy);
  expect(html).toContain(proposalDigest);
  expect(html).toContain(candidate.pin.revision);
  expect(html).toContain(candidate.pin.source.ref);
  expect(html).toContain("Add a &lt;script&gt;");
  expect(html).not.toContain("<script");
  expect(html).toContain('<form method="post" action="/p/changes">');
  expect(html).toContain('name="action" value="approve"');
  expect(html).toContain('name="candidateId" value="direct-link"');
  expect(html).toContain('name="changeId" value="welcome-copy"');
  expect(html).toContain('name="expected" value="12"');
  expect(html).toContain('name="review" value="' + review + '"');
  expect(html).toContain('name="reason"');
  expect(html).not.toContain('name="action" value="select"');
});

test("comparison presents the candidate eligible for selection and stale decisions", async () => {
  const alternate = {
    ...candidate,
    pin: {
      ...candidate.pin,
      candidateId: "navigation",
      specification: "Group the help links in a navigation menu.",
      revision: "c".repeat(40),
      generation: 2,
    },
    approval: { ...approval, revision: "f".repeat(40) },
    approvalStatus: "stale",
    blockers: ["approval-stale"],
    nextActions: [],
  };
  const response = await render({
    ...example,
    selection: {
      ...selection,
      candidateId: "navigation",
      revision: "f".repeat(40),
      current: false,
    },
    candidates: [
      {
        ...candidate,
        approval,
        approvalStatus: "current",
        blockers: [],
        nextActions: ["select"],
      },
      alternate,
    ],
  });
  const html = await response.text();
  expect(html).toContain("Compare candidates");
  expect(html).toContain("navigation");
  expect(html).toContain(alternate.pin.revision);
  expect(html).toContain("Approval stale");
  expect(html).toContain("Selection stale");
  expect(html).toContain(selection.by);
  expect(html).toContain(selection.reason);
  expect(html).toContain(approval.by);
  expect(html).toContain(approval.reason);
  expect(html).toContain('name="action" value="select"');
  expect(html.match(/<form\b/g)).toHaveLength(1);
});

test("read-only handover and denial pages carry no write affordance", async () => {
  const response = await render({
    ...example,
    selection,
    candidates: [
      {
        ...candidate,
        approval,
        approvalStatus: "current",
        blockers: ["already-selected"],
        nextActions: [],
      },
    ],
  });
  expect(response.headers.get("Content-Security-Policy")).toContain(
    "form-action 'none'",
  );
  const html = await response.text();
  expect(html).toContain("This revision is already selected.");
  expect(html).not.toContain("<form");

  for (const [status, message] of [
    [403, "Access denied"],
    [404, "Change unavailable"],
    [409, "Change review is stale"],
  ] satisfies ReadonlyArray<readonly [number, string]>) {
    const error = comparisonError(status);
    expect(error.status).toBe(status);
    expect(error.headers.get("Cache-Control")).toBe("no-store");
    expect(error.headers.get("Content-Security-Policy")).toContain(
      "form-action 'none'",
    );
    const errorPage = await error.text();
    expect(errorPage).toContain(message);
    expect(errorPage).not.toContain("<form");
    expect(errorPage).not.toContain(proposal.outcome);
  }
  const { changeId } = Schema.decodeUnknownSync(Comparison)(example).proposal;
  const stale = await comparisonError(409, changeId).text();
  expect(stale).toContain('href="/p/changes?changeId=welcome-copy"');
  expect(stale).not.toContain(review);
});

test("the handover explains lost checks and preserves the exact decision trail", async () => {
  const event = {
    ...approval,
    action: "approve",
    candidateId: "direct-link",
    sequence: 2,
    reportedBy: example.reportedBy,
    reason: "Opened <saved> form",
  };
  const page = await render({
    ...example,
    history: [event],
    candidates: [
      {
        ...candidate,
        preview: { status: "unavailable", reason: "preview-missing" },
      },
    ],
  });
  const html = await page.text();
  expect(html).toContain("Decision history");
  expect(html).toContain("Approved direct-link");
  expect(html).toContain("Opened &lt;saved&gt; form");
  expect(html).toContain("This preview is missing.");
  expect(html).not.toContain("Open private preview");
  for (const [reason, hint] of [
    ["verifier-revoked", "verifier no longer"],
    ["preview-expired", "expired"],
    ["receipt-mismatch", "receipt"],
    ["check-unavailable", "Try again"],
  ] as const) {
    const response = await render({
      ...example,
      candidates: [
        { ...candidate, preview: { status: "unavailable", reason } },
      ],
    });
    expect(await response.text()).toContain(hint);
  }
});

test("project permissions show the caller's effective preview actions only", async () => {
  const view = await render({
    ...example,
    settings: {
      origin: "site-policy",
      environment: "preview",
      canReport: false,
      canApprove: false,
      canSelect: true,
      canVerify: false,
    },
    candidates: [{ ...candidate, nextActions: [] }],
  });
  const html = await view.text();
  expect(html).toContain("Your preview permissions");
  expect(html).toContain("Compare revisions · Select");
  expect(html).not.toContain("Report sources");
  expect(html).not.toContain("Verify previews");
  expect(html).not.toContain("Select candidate");
});
