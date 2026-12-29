# Wait for a Change

On the dashboard, open a Change and select **Wait for changes**. The page reloads when the comparison changes or after a wait of up to 15 seconds. From the CLI run `laranja events query.json --json`. In MCP call `watch_change_events` with the same JSON object. The original `read_change_events` tool still returns immediately.

A watch returns one [Change event page](hosted-changes.md#resume-change-decisions). Start with `{"changeId":"CH-12"}`. Keep the returned cursor with the signed-in identity and its project. After processing the page, send the same Change ID, the complete cursor as `after` and an optional `waitSeconds` from 0 to 15. Omit the wait for an immediate read.

- `snapshot` replaces the local comparison. This can happen when a preview expires without a new decision, a check changes, a grant changes the visible actions or the cursor crosses a gap.
- `decisions` carries a contiguous set of approvals and selections, plus the latest comparison. Deduplicate by stream and sequence.
- `current` means the comparison still matched the cursor at the last read. Keep the cursor for the next request.

A first read or changed comparison returns immediately. While the cursor matches, the gateway waits up to five seconds between checks, shortening the last interval to the remaining wait. There are at most four reads per request, including the initial one. A stalled request fails after 20 seconds. Cancelling the request stops the watch when the host forwards the disconnect signal. The timeout still applies on hosts that do not forward disconnects.

Every check goes through the authorised comparison reader. A cursor confers no permissions. The gateway rechecks the credential against the Access policy available to that request. A new gateway deployment can replace the policy for subsequent requests while an older request is finishing. On denial, discard the cached comparison and stop. On a transient error, back off and resume from the last processed cursor. Refresh the comparison before acting.

The watch covers the hosted Change journal and its visible preview evidence. It does not retain every superseded check, announce unrelated deployment phases or send background notifications after a request ends.

## Follow a production release

For a project with an environment coordinator, run `laranja environment events query.json --json` or call `get_environment_events` in MCP. Start with `{"operation":"release-guide"}`. Use the operation from the release actions or history. Poll again with the same operation and the returned cursor as `after`. Each call reads the current production view immediately and checks access again. Allow at least five seconds between polls. Back off after transient errors and stop once the operation settles (`verified`, `failed` or `cancelled`). If neither actions nor history contains the operation, check its ID before continuing. Stop and discard local state on denial.

Always replace the displayed view with `snapshot`. Health, blockers and permitted actions can change without a decision. A coordinator recovery hold can return a conflict (HTTP 409, MCP `-32009`) on both this read and `environment get`. Pause polling until the operator confirms reads are available. Resume with your last processed cursor only if the journal is intact. A cursor only tracks the journal. Keep it with this identity, installation and operation. Discard it after a restore or handover to another installation.

- In `snapshot` mode start from the returned history, newest first. The first call, empty history, an expired or ambiguous position and a different reader or operation all require a fresh start. The coordinator shows its latest 64 decisions. A missing operation can fall outside this window.
- In `resumed` mode `events` gives newer decisions for this operation in execution order. Save the new cursor even when the list is empty. On an interrupted read, retry from the last processed cursor and deduplicate by operation and result within this journal.

The events cover journal decisions, including who acted and any delegator. Delivery attempts, probes and platform updates have no separate events here. Check the current release and its observed health before acting. A cursor grants no access and cannot prove delivery or restore lost history.
