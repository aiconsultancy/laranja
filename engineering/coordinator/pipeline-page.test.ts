import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { ManagedTestHistory } from "../../src/hosts/managed-run-contract.ts";
import { pin } from "../../tests/inputs-fixture.ts";
import { setup } from "../../tests/managed-fixture.ts";
import { renderPipeline } from "./pipeline-page.ts";

const head = hash("signup-site-candidate").slice(0, 40);
const run = {
  runId: "00b31b3e-f8dd-45a6-8a2e-0623ee1f4c51",
  required: true,
  originHead: head,
  match: "same-candidate",
} as const;
const page = Effect.fnUntraced(function* (
  test: typeof ManagedTestHistory.Encoded.test,
) {
  const history = yield* Schema.decodeEffect(ManagedTestHistory)({
    advisory: true,
    installationId: setup.installationId,
    serviceId: setup.serviceId,
    scope: pin.scope,
    changeId: pin.changeId,
    candidateId: pin.candidateId,
    version: pin.version,
    generation: pin.generation,
    head,
    test,
  });
  const result = yield* renderPipeline(history);
  return yield* Effect.promise(() => result.text());
});

test("Pipeline distinguishes the timeout cost from the verified failed retry", () =>
  Effect.gen(function* () {
    const previous = {
      runId: "7e7eaf6a-64a8-4a2d-b7f6-4f9812c3abba",
      durationMs: 30000,
      reason: "timeout",
    } as const;
    const html = yield* page({
      ...run,
      status: "failed",
      durationMs: 412,
      previous,
    });
    for (const text of [
      "First attempt",
      "Timed out",
      "Worker stopped",
      "30 s",
      "Retry",
      "Failed",
      "412 ms",
      previous.runId,
      run.runId,
      "Required",
    ])
      expect(html).toContain(text);
    expect(html.indexOf("30 s")).toBeLessThan(html.indexOf("412 ms"));
    expect(html).not.toContain("Passed");
  }).pipe(Effect.runPromise));

test("Pipeline separates held, optional, waiting and verified outcomes", () =>
  Effect.gen(function* () {
    const held = yield* page({
      status: "held",
      reason: "review",
      reasons: ["test-script", "runner-image"],
    });
    expect(held).toContain("Setup needs review");
    expect(held).toContain("Runner image");
    expect(held).toContain("Test script");
    expect(held).not.toContain("Run ID");
    const missing = yield* page({
      status: "held",
      reason: "unreserved",
      required: true,
    });
    expect(missing).toContain("No reservation");
    expect(missing).not.toContain("Skipped");
    const optional = yield* page({
      status: "skipped",
      reason: "optional-unconfigured",
      required: false,
    });
    expect(optional).toContain("Skipped");
    expect(optional).toContain("Optional");
    expect(optional).not.toContain("Passed");
    const pending = yield* page({
      ...run,
      status: "waiting",
      reason: "awaiting-verified-result",
    });
    expect(pending).toContain("Worker activity is unknown");
    expect(pending).not.toContain("Timed out");
    const earlier = yield* page({
      ...run,
      status: "passed",
      match: "matching-inputs",
      durationMs: 1501,
      originHead: pin.revision,
    });
    for (const text of [
      "Passed",
      "Different candidate pin · Matching inputs",
      head,
      pin.revision,
      "1501 ms",
      "Check preview readiness separately",
    ])
      expect(earlier).toContain(text);
  }).pipe(Effect.runPromise));
