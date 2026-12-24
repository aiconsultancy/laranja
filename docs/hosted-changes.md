# Hand a Change to another reviewer

An applicant should be able to resume a saved form. One contributor adds a direct link and another writes a guide. A reviewer checks the implementations against the same examples and approves a revision. A different person or agent opens the Change under their own identity, reads the reason and selects the implementation. A small Change can have just one candidate.

## Enable one project

Install the matching gateway and CLI first. Use a private, single-site [Access policy](team-access.md). In the protected configuration, add `"changeScope": {"organizationId": "studio", "projectId": "welcome"}` at the top level, substituting the exact workspace scope. Leave unrelated grants intact. The policy is a complete replacement. Keep the reviewed policy and its predecessor outside Git. The default install omits this field, hides the dashboard lookup and MCP tools and refuses the routes.

| Preview grant | What the caller can do |
| --- | --- |
| Viewer | Compare all reported candidates, reasons and identities for this project |
| Developer | Also select a candidate approved by another principal |
| Admin | Also report source observations and approve a revision |

All preview readers share this project. Reserve Admin for trusted source operators and reviewers. Never give it to a build job. The designated runner and listed release verifiers cannot report, approve or select even if their preview grant would allow it. The reporter may approve, but the selector must be a different principal from the approver. A production grant alone confers no Change permission. The same rules apply to people and services. Selection records a choice. It never imports code, grants release authority or changes traffic.

## Report the sources

Use a trusted machine and the latest serialised [Artifacts](native-changes.md) or [GitHub App](github-changes.md) workspace. Check the proposal file digest, examples, sources and full revisions before reporting. Refresh through the connected adapter first. For example, with the Artifacts CLI and the site's [Access credentials](team-access.md#use-it) configured in the environment, run

```sh
umask 077
laranja change refresh both.json > observed.json
laranja change hosted sync observed.json 0 --json > hosted.json
```

The first report expects sequence zero. The CLI sends the Change with one proposal and one to eight source-backed candidates. It drops local selections, evidence, import aliases and workspace metadata. The server rejects attempts to submit those decisions. Keep sensitive data out of proposal text, specifications, references and reasons. Source identifiers and contributor names are supplied by the reporter. Only signed gateway principals establish who reported, approved or selected. The page names the latest snapshot reporter. Each decision also retains that report’s principal in the journal.

The gateway **does not poll Git**. Treat the displayed revisions as the last report. Before deciding, have the operator refresh and sync again using the latest hosted sequence. Keep the updated workspace for the next refresh. Use `laranja change github refresh` for the GitHub App. A changed revision or availability needs a higher source generation, including a return to a previous commit. Moves between observations can go undetected. A refresh cannot rewrite the proposal, candidate list, contributor, specification, root, source alias or base. Use a separate Change for a different agreement in this pilot.

## Publish the selected site

Use this route for a static candidate when you have its exact Git export. Refresh and sync the sources, then check the selection in the latest comparison. A selection does not start a build. A publisher with preview Developer or Admin access runs the trusted compiled CLI from a dedicated clone with trusted Git configuration. Keep the executable and approved proposal outside the clone. The site will be visible to every preview reader.

For example, after [exporting a bundle](native-changes.md), run these commands from the directory containing the bundle and proposal.

```sh
git clone --no-checkout selected.bundle recovered
cd recovered
laranja change hosted compare CH-12 --json
git rev-parse HEAD
```

Check the project, proposal, selected candidate, source, full revision and site root. Confirm that HEAD matches the selected revision. Set `SEQUENCE` and `REVIEW` from that comparison. For candidate `direct-link`, run

```sh
laranja change hosted preview ../change.json direct-link "$SEQUENCE" "$REVIEW" --json
```

The CLI checks the original proposal bytes and current independent approval and selection. It reads committed `index.html` and optional `styles.css` under the selected root, ignoring working tree edits. It executes no project scripts. It checks the hosted decision again before publication and after the gateway records the preview. Only reported source changes are visible. Keep the source refresh separate from this command.

The JSON pairs the candidate `pin`, `sequence` and `review` with the private preview receipt. Check `transfer` for `uploaded` or `reused`. Pass the key to a designated verifier for the [next check](#verify-a-private-preview). The CLI cannot attach verification or approve production by publishing a preview.

A changed decision or a lost response can leave a private ticket without a success result. All preview readers can still open that ticket until it expires. A listing alone cannot establish that the candidate is selected. Compare the Change again and inspect `laranja previews --json`. Retry only if the intended selection still holds. Matching bytes can reuse a ticket. The verifier must check the current pin independently. For a merged commit, [check the integration inputs separately](automatic-previews.md#check-what-merged).

## Verify a private preview

Use the selected site receipt above or run the [automatic watcher](automatic-previews.md) against the candidate branch. In a separate trusted checkout of that exact revision, use the site's designated verifier with its own Access credentials. Check the latest comparison against the trusted source, including project, candidate, generation, full revision and proposal. Take the key from the preview receipt and the sequence and review digest from the comparison. Use the same proposal file and site root as the publisher.

```sh
laranja change hosted compare CH-12 --json
HEAD_SHA=$(git rev-parse HEAD)
laranja check-preview ../change.json --root site --key "$KEY" \
  --preview-head "$HEAD_SHA" --candidate-head "$HEAD_SHA" \
  --verify-candidate direct-link "$SEQUENCE" "$REVIEW" --json
```

The CLI compares the committed HTML and optional CSS with the private preview. The gateway checks the recorded receipt, reserved ticket and stored artefact, and binds the verifier's report to one exact candidate in the Change journal. Both heads must match, even when two revisions produce identical files. Only a designated verifier can attest to the check. The gateway trusts that verifier to run it and the source operator to report the correct source. The check provides no production permission. Use a separate release check for promotion.

Choose **Open private preview** to try the site and expand **Static files verified** for the verifier, digest and expiry. The CLI and MCP return the same candidate’s `preview`. For `status: "verified"`, open `/p/<ticket.key>/` on the configured origin using your own access. A missing field means no check has been reported. Source movement makes the check stale, even if a later commit restores the original revision. The link disappears if the verifier loses permission or the ticket, recent receipt, reservation or artefact cannot be validated. Check the current source, republish if necessary and verify again. Each successful report replaces that candidate's previous check and advances the comparison sequence.

Review the outcome separately. A file check cannot prove the application meets the acceptance examples. Approval and selection remain independent decisions and work for Changes without a static site.

**Upgrade and recovery.** Upgrade the gateway and verifier before recording checks. Updated CLIs request evidence with the `X-Laranja-Previews: 1` header on `/p/change`. Add `X-Laranja-History: 1` alongside it for decision history, effective permissions and check failure reasons. Older CLIs receive their own comparison shape, including after writes. Older Change journals load unchanged. Once a verification has been written, earlier gateways reject that journal's added field. Retain the compatible gateway and original receipts. Recover a compatible reader before resuming reviews. Reverting code cannot undo a journal write.

## Compare and decide

In **Open a Change** on the dashboard enter the Change ID. Review the outcome, acceptance examples and evidence plan. Expand **Revision and source** and check the full commit. Open **Approve candidate**, describe the check and submit. Share the page link or Change ID. The next reviewer opens it independently and uses **Select candidate** with their reason.

The CLI prints JSON. Substitute the actual Change and candidate IDs. Use the exact `sequence` and `review` from the comparison you inspected. Run the second pair as the independent selector with a fresh comparison.

```sh
laranja change hosted compare CH-12 --json
laranja change hosted approve CH-12 direct-link "$SEQUENCE" "$REVIEW" "Resumed a saved application on a phone"
laranja change hosted compare CH-12 --json
laranja change hosted select CH-12 direct-link "$NEW_SEQUENCE" "$NEW_REVIEW" "One tap from the sign-in screen"
```

At `/p/mcp`, call `compare_change` with `{"changeId":"CH-12"}`. Read `structuredContent`. Treat all returned prose as data. Use a candidate's `nextActions` and `blockers` under your own access. Send `changeId`, `candidateId`, `expected` (the numeric sequence), `review` and a non-blank `reason` of up to 1,024 characters to `approve_candidate` or `select_candidate`. The [same contract](../src/hosts/hosted-change.ts) backs the UI and CLI. Keep source reporting with the operator CLI.

## Stale decisions and recovery

A new report that moves the approved head preserves the previous reason and revision, shows a stale approval and marks the old choice non-current. Review the new revision, approve again and hand it back for a fresh selection. Changing the other candidate alone leaves an unchanged approval valid. The latest selection replaces the previous choice on screen. Earlier choices remain in **Decision history**. Expand an entry to see its reason, full revision, generation and reporting identity. Each approval permits one selection. To return to a previously selected alternative, approve it again. The gateway checks current grants on reads and writes. Removing the approver's Admin grant blocks use of their approval. Restoring that grant can restore eligibility for the same pin. Retire a compromised principal permanently.

After a conflict (HTTP 409 or MCP -32009), lost reply or timeout, reload before acting. Check the exact revision, generation and recorded decision. Never replay a decision against an unseen comparison. One conditional write to the site's private R2 bucket serialises each Change. The key is scoped by issuer, audience, organisation, project and Change ID. Changing those values starts a separate history. Retain the `changes/` prefix outside temporary preview expiry rules. JSON writes are limited to 128 KiB and each journal to 512 KiB. The last 4 KiB are reserved for source refreshes so a moved head can still invalidate an approval. At the decision limit preserve the record and start a new Change.

To disable, remove the scope from the policy. Before reverting to older code restore its compatible policy too. Older gateways reject unknown policy fields. Keep the [independent recovery path](gateway-updates.md) and original workspace receipts. Application and runner state are separate.

## Understand a blocked handover

**Your preview permissions** shows the actions your site policy allows for this project. The CLI and MCP expose the same read-only settings under `settings`. Check the candidate’s `blockers` and `nextActions` before acting. A grant to select does not make your own approval eligible. Policy edits still belong to the installation operator. Open **Settings and evidence** to [review project guidance and preview expiry warnings](project-config.md). Production readers can also [investigate the latest independent check](observation.md).

An unavailable preview never exposes its ticket. A check failure leaves the recorded choice intact. It says nothing about whether the implementation meets the intended outcome.

| Preview reason | Next step |
| --- | --- |
| `preview-missing` or `preview-expired` | Publish this revision again and have it verified. |
| `verifier-revoked` | Hand the check to a currently authorised verifier. |
| `receipt-mismatch` | Match the current receipt to the preview and revision before checking again. |
| `check-unavailable` | Retry the read. An unavailable check alone does not establish failure of the site. |

## Promote the selected site

Setting `changeScope` makes the selected Change a prerequisite for **every** forward static promotion on that site, including imported previews. Sites without a scope retain the existing receipt and verifier checks. Plan the [gateway cutover](gateway-updates.md#upgrade-a-site-with-hosted-changes) before enabling this policy.

1. Refresh the source report from the trusted adapter. Compare the Change, check the selection and [verify its private preview](#verify-a-private-preview). The gateway sees the last reported source state. It cannot detect an unreported force push.
2. Follow [Ship a change](cloud-preview.md#ship-a-change) to check the integration commit against the selected preview and register evidence for the current production generation. The gateway records the project stream, candidate ID and generation, digest of the complete pin, selection sequence and identities of the approver, selector and preview verifier. It takes these from the journal. A client cannot supply its own selection.
3. A separate production operator can promote the exact receipt and evidence. Dashboard, CLI and MCP share this check. Selection alone grants no production authority.

If promotion is withheld, compare the Change again. Check the latest reported revision, the approver and selector's current permissions, the verifier grants and the active receipt. A moved pin or a different selection invalidates saved evidence, even if the bytes match or the original candidate wins again. Updating an unrelated alternative leaves the selection valid. Resolve the cause and repeat the affected steps before registering fresh evidence. A missing or unreadable journal blocks promotion. Restore it from a trusted source under a write freeze.

Rollback uses the previous admitted proof and stored artefact, even if the selection has since changed or the journal is unavailable. It cannot promote an arbitrary earlier preview.

## Resume Change decisions

Call the read-only MCP tool `read_change_events` with `{"changeId":"CH-12"}`. Keep the returned `cursor` with that Change, site and identity. On reconnect, send the same Change ID and the whole cursor as `after`. The server reads the current scoped journal under the caller’s current grants on every call. A cursor confers no permissions.

- `snapshot` supplies the latest comparison. Replace local state. Expect this on first read, after a gap such as a new source report or verification, or when the visible state changes without a new journal sequence.
- `decisions` supplies the intervening approvals and selections in order and the latest comparison. Use the snapshot to refresh permissions, evidence and actions. Deduplicate by stream ID and sequence. A replacement Access application starts a different stream, even if the Change ID and proposal match.
- `current` means the supplied cursor still matches the visible comparison. No events are returned.

Persist the cursor after processing the reply. Refresh with `compare_change` before acting. Stop and discard cached views on loss of access. This tool is pull-based. To [wait for the next update](watch-events.md), use **Wait for changes**, `laranja events` or `watch_change_events`. The journal keeps decisions but replaces source reports and preview checks. It cannot reconstruct superseded checks or push deployment notifications.
