# Manual outcome evidence

A proposal can include one manual percentage goal with a minimum target at or above the baseline. This goal measures a result where a higher value is better. Add `outcomeGoal` to the [proposal](changes.md#start-with-the-smallest-useful-proposal) before adoption. The proposal's existing `owner` owns the goal. The digest covers the exact proposal file bytes, including the goal. Omit the field for proposals that use other evidence. Upgrade strict proposal readers before publishing a proposal with the field.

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

### Dashboard

Open **Production outcome** from the workspace. Check the Change, generation, source and UTC window. Expand **Release pin** and save **Open pinned outcome** to review its measurement after a later deployment or rollback. The workspace link follows production.

Once the window closes, choose **Record measurement** if available. Enter the observation time in UTC and the measured percentage, for example `52` for 52% or `0.5` for 0.5%. Use a whole number or up to two decimal places. Check both before saving. To acknowledge a missed target, review the recorded result, explain why the shortfall is acceptable and choose **Accept shortfall**. Both entries are permanent. If the response is lost, reopen the same release link to check what was saved.

### CLI, MCP and project API

On the CLI, supply a JSON file for each operation. In MCP, send the same fields as tool arguments. Project API clients post `name` and `arguments` to `/p/project` using the tool name and fields from the same table.

| CLI | MCP | JSON fields |
| --- | --- | --- |
| `laranja outcome get release.json [--json]` | `get_outcome` | `changeId`, `release`, `generation` |
| `laranja outcome record measurement.json [--json]` | `record_outcome` | Release fields plus `observedAt` and `valueBasisPoints` |
| `laranja outcome accept decision.json [--json]` | `accept_outcome` | Measurement fields plus `reason` |

Use the production artefact digest for `release` and the generation in which that digest served the Change. Use Unix milliseconds for `observedAt`. The read returns `assessment`, `measurement`, `canRecord` and `canAccept`. The host rechecks grants and evidence on each write. If an outcome is `unknown` and `canRecord` is false, check your preview record grant and whether the serving time is proven. The response does not distinguish these two causes. After a conflict or lost response, read the same release pin and review the evidence before retrying.

The host checks the signed-in actor's preview and production read grants, including the coordinator's current production read controls when configured, and derives the project scope from Access. The session preserves the difference between denials and upstream service errors. The shared Access verifier currently returns a denial for some key-fetch failures. For the first measurement it resolves the exact live release's verified receipt and loads the adopted proposal by version and digest from its scoped Change journal. The release pointer's upload time in the pilot or the provider-acknowledged serving time in the coordinator must show that release was serving before the window opened. The timing check uses the active release authority, including the current writer epoch and fence when a handover is configured. The assessment stays `unknown` when the window's release timing cannot be proven. The retained measurement carries the original proposal version and digest, source revision, goal, recorder and times even after another candidate is selected.

- To record a completed measurement, supply `observedAt` and `valueBasisPoints`. The actor needs the existing preview record grant. The observation time must be at or after the window end and at or before the host's current time. Verify the timestamp and value before recording. The record is create-only and this workflow has no correction operation. Use `get` while the window is open or when data is missing.
- To accept a shortfall, supply the recorded observation's timestamp and value and a `reason`. The actor needs the existing Change approval grant. The acceptance records the authenticated principal and decision time alongside the original observation. The assessment stays `missed`.
- To retrieve retained evidence after rollback, submit the original production digest and generation. Capture the first measurement while the forward release is current and before starting the next delivery or a writer handover. Pause clears the coordinator timestamp and Restore updates the pilot pointer time. A window that already started can then lack proof. If a temporary storage failure prevented verification, retry the read once the store recovers. Later cutovers and rollbacks permit reads and acceptance of an earlier measurement only when the measurement was already recorded. Retained measurements and acceptances are create-only records in the project store. Identical retries by the same actor return the original audit, and changed inputs conflict. Retain the `outcomes/` records with the Change's audit history.

The shared assessment remains separate from build checks and independent live health. The release coordinator retains promotion and rollback authority.

## C-24 acceptance example

C-24 aims to improve onboarding completion. The baseline is 50% (5,000 basis points) and the target is 57.5% (5,750 basis points). The manual observation after the window is 52% (5,200 basis points). The assessment reports `missed` with a gain of two percentage points and 4% relative. Accepting that shortfall records the decision and keeps the `missed` result after rollback.

Run the synthetic example with the pinned Bun version.

```sh
bun test tests/outcome-evidence.test.ts tests/outcome-record.test.ts tests/outcome-dashboard.test.ts
```
