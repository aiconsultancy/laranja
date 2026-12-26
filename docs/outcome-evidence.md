# Manual outcome evidence

A proposal can include one manual percentage goal. Add `outcomeGoal` to the [proposal](changes.md#start-with-the-smallest-useful-proposal) before adoption. The proposal's existing `owner` owns the goal. The digest covers the exact proposal file bytes, including the goal. Omit the field for proposals that use other evidence. Upgrade strict proposal readers before publishing a proposal with the field.

```json
{
  "outcomeGoal": {
    "metric": {
      "id": "onboarding-completion",
      "unit": "percent",
      "source": "onboarding-funnel",
      "window": { "start": 1798156800000, "end": 1799366400000 }
    },
    "baselineBasisPoints": 5000,
    "targetBasisPoints": 5750
  }
}
```

Window times are Unix milliseconds. Measurements use integer basis points, where 100 basis points equal one percentage point. A completed measurement yields `met` or `missed`. The assessment includes the percentage-point change and an exact relative percentage fraction. A zero baseline yields an undefined relative change. An unfinished window with no completed observation is `pending`. A completed window with missing data is `unknown`.

## Recording and reading

The internal project session exposes `outcomes.get`, `outcomes.record` and `outcomes.accept`. Each takes the Change ID, production artefact digest and release generation. The host checks the signed-in actor's preview and production read grants, including the coordinator's current production read controls when configured, and derives the project scope from Access. For the first measurement it resolves the exact live release's verified receipt and loads the adopted proposal by version and digest from its scoped Change journal. The retained measurement carries the original proposal version and digest, source revision, goal, recorder and times even after another candidate is selected.

- To record a completed measurement, supply `observedAt` and `valueBasisPoints`. The actor needs the existing preview record grant. The observation time must be at or after the window end and at or before the host's current time. Use `get` while the window is open or when data is missing.
- To accept a shortfall, supply the recorded observation's timestamp and value and a `reason`. The actor needs the existing Change approval grant. The acceptance records the authenticated principal and decision time alongside the original observation. The assessment stays `missed`.
- To retrieve retained evidence after rollback, submit the original production digest and generation. A fresh measurement starts from a forward release with a matching verified receipt. Retained measurements and acceptances are create-only records in the project store. Identical retries by the same actor return the original audit, and changed inputs conflict. Retain the `outcomes/` records with the Change's audit history.

The shared assessment remains separate from build checks and independent live health. The release coordinator retains promotion and rollback authority. Dashboard, CLI and MCP presentation and live verification are follow-up work.

## C-24 acceptance example

C-24 aims to improve onboarding completion. The baseline is 50% (5,000 basis points) and the target is 57.5% (5,750 basis points). The manual observation after the window is 52% (5,200 basis points). The assessment reports `missed` with a gain of two percentage points and 4% relative. Accepting that shortfall records the decision and keeps the `missed` result after rollback.

Run the synthetic example with the pinned Bun version.

```sh
bun test tests/outcome-evidence.test.ts tests/outcome-record.test.ts
```
