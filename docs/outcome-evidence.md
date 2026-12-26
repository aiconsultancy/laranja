# Manual outcome evidence

The shared release API evaluates a manual percentage observation against the adopted goal for one Change. The caller loads the goal and exact release from an authorised read path. The context pins the organisation, project, environment, Change, proposal version and digest, source revision, artefact digest and release generation. It also fixes the metric, source, measurement window, owner, baseline and minimum target.

Measurements use integer basis points, where 100 basis points equal one percentage point. A completed measurement yields `met` or `missed`. The report includes the percentage-point change and an exact relative percentage fraction. A zero baseline yields an undefined relative change. An unfinished window or an interim observation yields `pending`. Missing data for a completed window yields `unknown`.

The decision path supplies any recorded acceptance separately. Acceptance applies to the exact goal context and original completed observation. The report retains the miss, observation, actor, reason and decision time. Read historical evidence against its original context after rollback.

The evaluator works on supplied data and returns outcome facts. Callers handle access, storage and display. Present build checks and live health alongside the assessment. The release coordinator retains promotion and rollback authority.

## C-24 acceptance example

C-24 aims to improve onboarding completion. The baseline is 50% (5,000 basis points) and the target is 57.5% (5,750 basis points). The manual observation after the window is 52% (5,200 basis points). The assessment reports `missed` with a gain of two percentage points and 4% relative. Accepting that shortfall records the decision and keeps the `missed` result.

Run the synthetic example with the pinned Bun version.

```sh
bun test tests/outcome-evidence.test.ts
```
