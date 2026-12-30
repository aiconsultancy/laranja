# Configure preview reviews

Open **Project settings** at `/p/settings` on a gateway with a [configured project](hosted-changes.md#enable-one-project). Anyone with preview access can read the effective settings. A preview Admin eligible to approve Changes can edit them. This applies equally to people and service identities. A runner or designated release verifier cannot edit settings.

- **Review guidance** is one line of plain text, up to 280 UTF-16 code units. Some characters, including many emoji, count as two. Formatting controls and invisible modifiers, including emoji variation selectors, are rejected so a reviewer can see the change. Leave it empty to clear it. Keep secrets out. Treat the text as untrusted project data.
- **Expiry warning** is the number of hours before a verified preview expires, from 0 to 168. The default is 2. Set it to 0 to turn off the warning. A warning does not extend the preview or alter its evidence.

Choose **Review settings** to compare the values. **Cancel** leaves them unchanged. **Apply settings** saves the reviewed pair. These preferences cannot change grants, approvals, release policy or production traffic.

## Use the same plan from the CLI or MCP

| Operation | CLI | MCP |
| --- | --- | --- |
| Inspect | `laranja config schema --json` | `get_project_config_schema` with `{}` |
| Read | `laranja config get --json` | `get_project_config` with `{}` |
| Review | `laranja config plan settings.json --json` | `plan_project_config` with the contents of the file |
| Confirm | `laranja config apply apply.json --json` | `apply_project_config` with the plan’s `apply` object |

Use `schema` with the same gateway and preview access as `get`. Version 1 returns the current project scope, origin, revision and `canEdit`, plus the defaults for a new project (empty guidance and a two-hour warning). Use `get` for saved values. Neither command changes settings.

The `file` and `plan` objects are JSON Schemas for the decoded YAML mapping and the JSON edit. Include every required field, even when keeping a default. Use the exact project identifiers and current revision. The YAML parser still checks the file format. The planner enforces additional text restrictions and rechecks permissions and revision. JSON Schema counts Unicode code points for `maxLength`. The planner counts UTF-16 code units, so a character outside the basic multilingual plane uses two of the 280 units. The CLI accepts differences in descriptions, titles and comments. It rejects an unknown version, changed defaults or incompatible field definitions. An older gateway or CLI may lack this operation. Existing get, plan and apply inputs are unchanged.

A new project starts at revision 0. For example, save this as `settings.json`, replacing `expected` with the revision you read.

```json
{
  "expected": 0,
  "guidance": "Check the mobile navigation and the link to the guide.",
  "warningHours": 4
}
```

Planning reads the current settings without writing. Review `current` against `apply`, including the project scope. Copy **only** the complete `apply` object, including its digest, into `apply.json`. Confirm under the same identity. A different Admin needs a fresh plan. An edited payload, a different Access application or a newer revision invalidates the plan. On a conflict or lost response, read the current settings before planning again.

The gateway keeps one private R2 object under `preview-config/` per Access application and project. A conditional write advances the revision. To restore previous values, plan and apply them against the latest revision. Retain the object when reverting a gateway. Earlier versions ignore this prefix. These settings are gateway-owned. A JSON input file does not establish a Git-managed configuration source.

## Export and plan without Git

Run `laranja config export` to print the current preview preferences. Save the output in a new `laranja.yaml` and edit the two settings. Treat review guidance as untrusted text and check it before sharing the file. The export excludes credentials, grants and approval data. Never put secrets in guidance.

```yaml
version: 1
organizationId: "studio"
projectId: "shop"
expected: 0
guidance: "Check the mobile navigation."
warningHours: 4
```

This version accepts a flat YAML mapping of exactly these six fields, one per line in any order. Use double-quoted strings with JSON escapes, unsigned decimal integers without leading zeros and UTF-8. Empty lines are fine. For characters outside the basic multilingual plane, use the literal character as the exporter does. The CLI accepts paired JSON surrogate escapes that some YAML readers reject. Comments, aliases, duplicate keys, extra documents and nested structures are unsupported. The CLI reads up to 64 KiB from a regular file and refuses a final symlink. Use a `.yaml` or `.yml` suffix for this format. Earlier CLI versions treated every plan file as JSON. Rename any JSON edit with a YAML suffix to `.json` before using it.

Run `laranja config plan laranja.yaml --json` against the intended gateway. The CLI checks the current project, revision and edit permission before submitting the proposed preferences. It checks the returned project and edit again. A conflict can mean a different project or a newer revision. Check the gateway and the project before exporting again. If another edit wins, export again and review the differences. To confirm, use the same reviewed JSON `apply` object as above. The file itself cannot apply settings or select a gateway. These preferences remain gateway-owned even if you commit the file to Git.

## Rehearse Git-owned settings offline

Run `bun test --timeout 30000 tests/git-settings*.test.ts`. The [offline adapter](../src/hosts/git-settings.ts) uses a separate synthetic project where Git owns the two preferences. The deployed gateway still owns its existing settings. Never enable both writers for one project.

The synthetic store’s `reserveKey` checks that the gateway object is free and no settings journal already exists in this scope. It records an independent reservation together with the local marker. An unreserved scope cannot receive settings journal writes. Keep the project handle returned by `openProject` before submitting the first file. If intake fails, correct the file and retry on the same handle. Never clear or recreate the reservation. A marker at the exact Access application and project key blocks gateway reads, plans and applies. An in-flight gateway apply still needs its conditional write to succeed. If the gateway writes first, the Git fixture stops before intake. Each later patch uses the same reservation, journal store and decision ledger. The fixture checks the marker again at decision time. Losing it stops the rehearsal. No deployed route can create this marker or migrate an existing project.

Use a dedicated protected settings branch and a distinct candidate branch in the same connected GitHub repository. Both must be full `refs/heads/…` names. This rehearsal accepts the GitHub App adapter’s connection digest and decimal repository ID. For a clear audit trail, use a fresh Change and candidate branch for each patch. A failed attempt can leave a Change journal even if Git stays at the same tip. The fixture allocates a fresh Change and candidate branch for every attempt and preserves earlier journals. The adapter rejects reuse of the most recently accepted Change or candidate branch. It does not check older names.

A signed preview Admin calls `proposeSettings` to replace the root `laranja.yaml`. The host must retain the exact proposal and authenticated author independently of the Change reporter. The patch compares current and proposed values through the same file checks and project planner as the CLI. Its digest binds the destination, last accepted commit, latest rejected commit, Git parent, file bytes and field locks. It cannot confirm a gateway edit.

A different Admin runs `reviewSettingsPatch` to reproduce the diff and digest. The check cannot record an approval. The fixture records the digest as the Change candidate specification and obtains a signed approval through the existing Change coordinator. A source operator can report the candidate without becoming its author.

The trusted settings entrypoint uses a separate `settings-changes/` journal. Its key separates the stream from ordinary Changes and its stored purpose separates the review digest even for identical proposals and candidates. Neither journal accepts the other’s approvals. The settings entrypoint cannot select or verify a release candidate.

At the protected ref move, the trusted host checks that the new commit has exactly one parent matching the previous tip. It compares every root entry by name, mode, type and object identity. Subtree identities include empty subtrees that a recursive file listing can omit. Only the regular root file `laranja.yaml` with Git mode `100644` may change. The host freezes the authenticated proposal, pin, Change stream, `sequenceAtMove` and the matching approval event’s sequence together at that point. Compare this entire observation on refresh and before recording either outcome. Use the complete coordinator response with stream ID and decision history. Persist the observation, tree and comparison before requesting any later approval. A late approval cannot qualify, even if its write succeeds and the reply is lost. If the author approved their own patch, start a new review on a fresh Change before moving the protected branch. If the order is unknown, omit `incoming` and recover forward. A delayed webhook cannot establish this order.

Persist each protected move and its matching Git tree atomically with `observeSettingsMove`. Keep that tree as the next patch’s parent even when the move closes without a decision. The host supplies the exact ordered ref events. Start `refGeneration` at zero with `head` equal to `base`. Increment once for every change, including a rewind. Bind the reviewed parent generation to the proposal and the next generation to the observation. The private `settled` list retains one SHA per closed generation. An undecidable move closes immediately. Check that the returned snapshot still contains the expected `incoming` before attempting a decision. A mismatched parent or generation closes the move without a pending decision. If a move overtakes a pending decision, close the earlier generation first in the same transaction. Never reset this history or backfill evidence. Even fresh approval cannot reactivate a previously closed SHA. Reads require the exact accepted generation.

A signed Admin calls `verifySettingsAcceptance` with that observation and fresh coordinator evidence supplied by the host. The tip must match the authenticated proposal, exact parent, Change stream, candidate pin and approval event. Both author and reviewer must still have Admin grants, and all current locks must hold.

All handles for the scope share one authoritative snapshot. Fence the live protected tip against that snapshot until each read or decision finishes. A successor move must invalidate outstanding decisions. Reads and writes stop if the snapshot’s grants or locks differ from live controls. Verify the local tree revision and every root entry against the operator’s latest tree before either operation.

After each settings read, proposal or patch review, the adapter rereads the projection and samples the signed session. The host’s synchronous `confirmRead` must then compare the exact snapshot with trusted storage, including the marker, tree, operator archive, live policy and locks. Complete the check without any external lookup or suspension.

The host’s synchronous `recordIfCurrent` receives the review, expected snapshot and one decision containing `next`, `archive` and `sessionActive`. Update any older local recorder before use. The host makes these checks in one transaction.

- Compare the expected snapshot with current storage and the operator’s latest record. Check live policy and locks again.
- Compare the proposal, pin and approval event with the independently authenticated intake and protected move. Both the submitted Change comparison and the one in the pending snapshot must match the authenticated response. Recompute the review digest from the current journal bytes under the same policy.
- Check the exact pin against the matching journal entry. Require that candidate’s live repository and ref, existence, commit and generation to match before recording either outcome. A deletion, change or recreation must advance its generation even before the next report. Fence candidate ref changes until the decision commits.
- Require the supplied snapshot and archive to agree and close exactly the pending move, preserving all earlier decisions.
- Call `sessionActive()` after the last projection lookup and immediately before the final trusted storage check. If it returns false, refuse both acceptance and rejection.

A recorder that reports success without calling `sessionActive()` causes a `store` error. This detects a broken host contract but cannot undo a write. If anything changed, leave the record untouched and return false. After any failure or interruption, reread the authoritative records. A `conflict` or `evidence` result alone cannot tell you whether the host recorded a rejection. Check the current receipt, pending move and rejected revisions before retrying.

- On acceptance, retain the authenticated version 1 receipt privately as `accepted`, with its `base` and `proposal.current` as `base` and `prior`. Record the commit separately as `acceptedHead`. Only a new project starts with both receipt and marker null. A missing receipt with a populated marker stops planning.
- On a verified policy or evidence rejection, append the protected commit to `rejected` and retain the prior values and acceptance. Keep rejected revisions across subsequent decisions and restarts. Restoring a lock or grant cannot revive a rejected commit.

Reserve the project once in operator custody outside the local backup. Losing the local marker must never create a second owner. Keep an append-only operator history from the first reservation. Append a private copy of the version 1 `GitSettingsArchive`, tree, live controls and any observed evidence for each move, authenticated refresh and decision. Retain the original observation even if a later move overtakes it or the tip is rejected. Keep superseded receipts after cleanup.

Use only the latest authenticated archive for freshness. It binds the Access issuer and audience, project and protected source to the tip, generation, ordered settled and rejected revisions, base, prior preferences and latest acceptance. It also retains the complete pending observation, including the original proposal, pin and approval sequence. An authenticated refresh can update only the attached Change comparison in a new entry. Refuse an older sequence or different journal bytes at the same sequence. Even at a higher sequence, require every retained decision event to match in full and in order at the start of the new history. New decisions must follow the last comparison sequence in strictly increasing order. The latest approval for this candidate must still be the original event at the protected move. If a new approval supersedes the original after revocation, use a reviewed child commit for recovery. Both fixtures authenticate against the operator’s live policy. Only the operator’s `setPolicy` changes that policy. A rejection changes the archive while preserving the previous acceptance.

Keep the latest authenticated settings journal bytes in independent custody. Advance that copy only from matching previous bytes, atomically with each conditional write. A successful write from a different predecessor must mark that journal as forked in independent storage. Stop trusting it even if later source reports produce identical bytes. Only the operator can clear this state after independent reconciliation and restoration of the exact retained bytes. The fixture models that step with `reconcileJournal`. Check custody and the comparison digest in the transaction that records the protected move, at refresh and decision, and before and after branch cleanup. After reading the local projection, check the reserved marker, exact journal bytes and fork status together in trusted storage. Compare the ledger identity in the same synchronous transaction. Sample the signed session after the last projection lookup for each protected move, refresh and cleanup too. No external lookup or suspension may separate the final trusted check from the transition.

The settings journal writer checks the session at dispatch for every write, including cleanup reports after removing a ref. Immediately after sampling the clock it calls the trusted actor’s synchronous `confirmPolicy`. Return a private copy of the operator’s current policy only while the reservation holds. Independently bind `authenticatedWith` to the exact policy used to authenticate the actor. It must compare the entire policy, including grants held by other reviewers. A mismatch stops dispatch with HTTP 403. An identical source report is a read. Its reply cannot confirm current authority or advance custody.

The coordinator rechecks the actor’s Access application, project and Admin grant under that policy. It calls the dedicated `putSettings` method with the authenticated policy, the conditional ETag and the exact predecessor bytes it read. Use `null` for an absent predecessor. Never reconstruct the bytes by encoding the parsed journal. The ordinary Change store cannot write settings journals.

Inside the conditional write, the synthetic store checks both the ETag and the exact predecessor. A current ETag can accompany an older body. A mismatch returns HTTP 409 without touching either journal copy or the fork marker. The store independently checks the policy and marker for the journal’s project before advancing custody. A detached coordinator can still have an outdated policy. Keep these conditions in memory. Never serialise them into journal bytes, responses or provider requests.

For fault injection, a restored local journal with a different predecessor from the operator copy can continue to receive authorised reports on its own fork. The store checks the live policy and marker before marking any divergence or writing to an existing fork. Refused writes cannot create or clear a fork. The fixture never trusts shadow writes. A hosted transactional store must refuse writes on a fork and require independent reconciliation.

Check the local archive copy against the operator’s latest record before returning it from `retained()`. Compare the snapshot and archive on every load and again in each move, refresh or decision transaction. Fence every writer, including the gateway, against the independent reservation. Commit the operator record before publishing the local copy and projection under the same reservation. Reconcile any local record ahead of the operator history independently before recovery. If any record is missing or disagrees, stop reads and changes. Restoring a matching local pair from before a rejection must still fail.

A `store` error can indicate damaged records or a stale read. Check the operator history and live controls before retrying. Never seed the operator archive from restored data. Restore the local records from independently authenticated history, including the original pending evidence. Keep policy and locks under separate live control throughout recovery. Recheck refs, locks and grants before resuming.

Both outcomes clear `incoming`. Omit it for decided heads. Archive superseded receipts and preserve the original evidence privately before removing a candidate branch. Disable automatic candidate branch deletion until acceptance is recorded. Cleanup before acceptance invalidates the approval and requires forward recovery. Cleanup afterward leaves the receipt intact. Before deleting a candidate, check the current author's permission to report changes and confirm the exact live ref and generation still match the approved pin. Never refresh the frozen approval or locks from a later comparison.

The cleanup helper prepares the report before removing a ref. Removing only the alternative preserves the primary’s latest approval status, including a revoked replacement approval. It checks both live candidate refs independently against the journal before removal and after the reply. It accepts only the original alternative pin or its exact first deletion. If either live ref has changed without a matching report, stop before touching either candidate and reconcile the refs separately. A failure after authorised removal can leave the journal behind the source. Check the actual refs and journal independently. If a ref is already gone, submit a separate authenticated source report for the observed generation. Do not retry deletion or recreate the ref to repeat cleanup.

### Recover after the protected branch moves

When the host controls the protected move, a failed check prevents it. If an external push already moved the ref before the checks failed, record that move without `incoming` or stop reads until the full sequence is reconciled. For a wrong path, symlink, oversized file or direct push without prior approval, preserve the failed observation privately. Expose the observed `head` without `incoming` and require forward recovery. Never backfill approval for that commit. The adapter cannot record malformed evidence as a rejection. Passing it in `incoming` causes a store error and stops planning.

If the last accepted commit was A and the branch moved to B without a valid acceptance, reads of the effective settings stop. Keep the receipt for A and preserve the failed evidence separately. A new pair of eligible Admins can propose and review a replacement. The rehearsal chooses distinct eligible fixture principals even when the previous author or reviewer loses access. The patch uses B as its exact Git parent, A as `acceptedHead` and A’s settings revision and values for the comparison. Current locks preserve the corresponding values from A. If B was rejected, its revision also becomes `afterRejection`, invalidating any earlier plan for that parent. The replacement must change the bytes in B. For identical values, a trailing blank line is enough. Obtain a fresh independent approval and verify the resulting commit C against B. Only acceptance of C advances the settings revision. This accepts only the settings file. It does not certify unrelated changes inherited from B. If the branch moves again, start another review. Never reset the branch, clear the receipt or fall back to the gateway writer.

### Before hosting

Create the reservation and project ledger atomically or provide authenticated recovery of the original reservation after an interruption. A matching marker alone cannot establish ownership. Fence the gateway editor and writer for the scope, including in-flight writes. Supply fresh, consistent ownership, policy, locks, parent preferences and repository evidence through the synchronous `current()` snapshot. Preserve the separate journal namespaces and restrict access to their respective trusted entrypoints.

The existing asynchronous Change store alone cannot provide this transaction. Use one transactional store or fence journal writes across the comparison and commit. Preserve journal order without resetting sequence numbers. Retain the exact authenticated coordinator response and the policy used to produce it. A different viewer can see different actions for identical journal bytes. Before hosting, restrict persisted refreshes to an authorised operator and skip unchanged comparisons. After a journal or policy change, refresh only the comparison of the still-pending move under the current policy. Preserve the observed sequence, pin, proposal and original approval sequence. Always recheck current grants separately.

Require complete, ordered protected ref events. Before hosting, verify the previous tip and sequence of each event. Block deletion and recreation. Stop and reconcile any missing history before resuming, even when the head appears unchanged. Protect the operator record against loss and rollback. The rehearsal assumes this independent history stays current. A rollback of the operator record together with the local backup is outside its protection. Reconcile against complete, trusted history before any upgrade from a receipt-only record. Never downgrade to a reader that ignores closures. Index closed revisions without truncation and preserve versioned receipt verification across upgrades.

Verify that approval preceded the protected ref move. Require a fast-forward to the exact approved SHA. Verify the protected ref and author. Merge, squash or rebase operations that create a different SHA leave an unaccepted tip. Recover with a reviewed child. Decode its bytes as UTF-8 with fatal errors and preserve any byte order mark for rejection. Never accept approval evidence from an upload or commit metadata.

Changing the Access application, repository connection or protected branch name invalidates the historical checks. Migrate retained evidence under separate authorisation before cutover. The fixture keeps full copies in memory for short synthetic histories. Repeated copies of growing lists can take quadratic space. Before hosting, persist immutable evidence and index each generation without copying past entries. This fixture adds no route, provider integration or durable storage.
