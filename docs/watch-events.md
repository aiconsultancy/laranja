# Wait for a Change

On the dashboard, open a Change and select **Wait for changes**. The page reloads when the comparison changes or after a wait of up to 15 seconds. From the CLI run `laranja events query.json --json`. In MCP call `watch_change_events` with the same JSON object. The original `read_change_events` tool still returns immediately.

A watch returns one [Change event page](hosted-changes.md#resume-change-decisions). Start with `{"changeId":"CH-12"}`. Keep the returned cursor with the signed-in identity and its project. After processing the page, send the same Change ID, the complete cursor as `after` and an optional `waitSeconds` from 0 to 15. Omit the wait for an immediate read.

- `snapshot` replaces the local comparison. This can happen when a preview expires without a new decision, a check changes, a grant changes the visible actions or the cursor crosses a gap.
- `decisions` carries a contiguous set of approvals and selections, plus the latest comparison. Deduplicate by stream and sequence.
- `current` means the comparison still matched the cursor at the last read. Keep the cursor for the next request.

A first read or changed comparison returns immediately. While the cursor matches, the gateway waits up to five seconds between checks, shortening the last interval to the remaining wait. There are at most four reads per request, including the initial one. A stalled request fails after 20 seconds. Cancelling the request stops the watch when the host forwards the disconnect signal. The timeout still applies on hosts that do not forward disconnects.

Every check goes through the authorised comparison reader. A cursor confers no permissions. The gateway rechecks the credential against the Access policy available to that request. A new gateway deployment can replace the policy for subsequent requests while an older request is finishing. On denial, discard the cached comparison and stop. On a transient error, back off and resume from the last processed cursor. Refresh the comparison before acting.

The watch covers the hosted Change journal and its visible preview evidence. It does not retain every superseded check, announce unrelated deployment phases or send background notifications after a request ends.
