# Automatic private previews

Run one watcher for a trusted Change branch. Push as usual and [find the private URL](#find-a-preview) in the dashboard or through MCP. People and agents use the same branch and Access policy. This works over Git without repository webhooks, CI jobs or an inbound port. The runner must stay online and reach both origin and the gateway.

## Configure once

1. Deploy the current [persistent gateway](cloud-preview.md#persistent-previews-and-releases) with a dedicated bucket. Upgrade the gateway before the CLI. Older gateways reject the new submission field.
2. Give the runner its own [Access service identity](team-access.md#use-it) with **Developer** in preview and **null** in production. Set the trusted origin and service credentials in the runner environment. Restrict its Git credential to read access. Only trusted contributors should be able to push to the watched branch. Each push authorises sharing the selected site with every preview reader.
3. Use a disposable, dedicated Git clone with trusted configuration, hooks and credential helpers. Keep the approved proposal outside the clone. The runner needs the compiled CLI, Git and a complete origin. Do not execute candidate code or load configuration from the watched branch.

For example, start in the runner clone with a reviewed copy of the [sample proposal](../examples/change.json) at `../change.json`.

```sh
laranja watch ../change.json --root examples/welcome --branch changes/42 --json
```

The runner reads the agreement once. Restart with the revised agreement when it changes. From your development checkout, commit a site edit and submit it to the same origin.

```sh
git push origin HEAD:refs/heads/changes/42
```

The runner handles the current tip on startup and checks again 30 seconds after each attempt. It reads a single exact branch, fetches the commit without updating the checkout and rechecks the remote revision before publishing. Rapid pushes can collapse into a single preview. A newer push during upload can still leave a receipt for the earlier revision. Compare the receipt's full `head` with the revision under review. Worktree changes, remote build scripts and the candidate's copy of the proposal have no effect.

Each watcher owns one dedicated clone. It updates only the private fetch ref `refs/laranja/watch` so Git can reuse history. Remote Git calls have a 60-second timeout. For SSH, pin the host key and configure `BatchMode=yes`. Schedule routine Git maintenance on the clone outside the polling loop.

## Receive the result

Omit `--json` for terminal output. With it, read one JSON line per successfully observed new tip from the runner's stdout. Each receipt carries `changeId`, `version`, `proposalDigest`, `head`, `root`, `artifactDigest`, `key`, `url`, `expires` (Unix milliseconds), `transfer` and `nextAction`. The CLI checks the private HTML and optional CSS before emitting the result. The preview URL appears on the runner, not in the output of Git push. Keep receipts private. Selection, approval and promotion remain separate.

The watcher reports `transfer: "reused"` when it verified an existing preview without sending the site files. It reports `"uploaded"` whenever it sent the bundle, even if a retry recovered the original URL. This describes the current attempt only. The shared list from `laranja previews` keeps the revision and ticket independently of how each runner obtained them.

Failures go to stderr. Check the gateway version and storage for a lookup or upload failure. A verification failure means the runner could not confirm the served files. If recording fails, check `laranja previews` for the exact revision before retrying. A missing branch, unavailable origin or failed check never falls back to local HEAD. The watcher retries the latest tip and leaves live traffic untouched. Stop with Ctrl+C. For a trusted event handler, add `--once` to process the current tip once and exit nonzero on failure. Fix the branch, site root, repository URL, credentials, command and proposal path in trusted configuration. An event may only wake the runner.

## Retries and expiry

The running watcher skips its last successful tip. On a new commit or after a restart it first sends two digests, one for the exact proposal bytes and site root and one for the built files. If a matching preview is still live, even a fresh `--once` run reuses the URL and original expiry without uploading the files. The runner still fetches and verifies the served files before recording the new revision. Every processed tip costs a lookup request, including when an upload follows. Any commit that leaves the proposal, root and site bytes unchanged can save the upload.

A missing reservation, ticket or bundle, or a reservation already expired when checked, triggers an upload. If the ticket expires during lookup or verification, the attempt can fail. The running watcher retries automatically. For a one-off run, rerun `--once` to obtain a fresh ticket. Concurrent first attempts may both upload but converge on one ticket. Changed site bytes or a revised agreement get a separate ticket. No proposal text is sent. A preview Developer or Admin with both digests can retrieve a matching ticket even before a receipt is recorded. Neither digest proves authorship. Upgrade the gateway before the watcher. An older gateway rejects the lookup and the watcher stops that attempt, as it does on permission or storage errors. For repeated storage errors, pause the watcher and check the reservation, ticket and bundle against a trusted backup before restoring inconsistent data.

Automatic reservations live under `automatic/` in R2. Keep them at least as long as their 24-hour tickets. A two-day lifecycle rule scoped to this prefix is sufficient. A retry can complete a missing ticket from its reservation, so revoke team access through policy. An idle watcher does not extend an expired preview. Restart it or run once to get a new link after expiry. Closing or deleting a branch does not immediately retire an existing link.

## Import a public site

Use this for a one-off private preview without a checkout or watcher. Upgrade the gateway before the CLI. Configure the [trusted origin and credentials](team-access.md#use-it) for a preview Developer or Admin. An agent should have its own preview publishing identity and no production grant. Keep reader credentials read-only.

```sh
laranja import-preview aiconsultancy/laranja --root examples/welcome --json
```

Omit `--json` to print the private URL. You can also use the HTTPS repository URL. Omit `--root` for the repository root. The [dashboard limits](install-previews.md#create-a-preview-in-the-dashboard) apply here too. The gateway reads the default branch and serves only static HTML and optional CSS.

For MCP, connect as described [below](#find-a-preview). Check `tools/list` for `import_preview`. Send this request to the configured endpoint only after the user has authorised publishing the site.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "import_preview",
    "arguments": {
      "repository": "aiconsultancy/laranja",
      "root": "examples/welcome"
    }
  }
}
```

Check for an RPC error or `isError` first. On success, MCP returns a single receipt in `structuredContent.previews`. The CLI JSON has the same `previews` array. The CLI validates the returned receipt and URL. To compare the served bytes with a trusted Git revision, [check the imported preview](#check-an-imported-preview). The next action is `review-outcome`. Importing neither verifies the release nor changes production.

When GitHub refuses a source read, the CLI prints a local diagnostic. MCP reports `isError: true` and may include `result._meta["laranja/importFailure"]`. Use that value to decide what to do next.

| Value | Meaning | Next action |
| --- | --- | --- |
| `github-rate-limit` | GitHub returned 429 or signalled a limit with 403. | Pause imports until the [GitHub quota](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) resets. |
| `github-refused` | GitHub returned 403 without a clear limit signal. | Check that the repository is public. A temporary limit is also possible. Try later. |

Check the preview list before another attempt. Anonymous imports share the quota of the gateway’s outbound IP. Operators can [configure a dedicated read-only token](install-previews.md#optional-github-authentication).

Every import checks public visibility and resolves the default branch again. A warm gateway keeps up to four validated HTML and CSS snapshots in memory. An exact repository, folder and root tree match needs just those two GitHub requests. A cold instance, eviction or changed tree requires fresh tree and file reads. The receipt still uses the newly resolved commit.

The CLI never repeats the write automatically. Older gateways may return only the generic error. Keep failures without a recognised reason out of automatic retry loops.

Run the same import to refresh. Unchanged files for the same repository and folder reuse the active URL and original expiry, even at a new revision. If the reply is lost, check `list_previews` or `laranja previews` before retrying. A later import can pick up a newer commit.

## Find a preview

[Install a new gateway](install-previews.md) or upgrade the existing Worker before upgrading the watcher. Keep the same Access application on `/p/*` and `/_release`. After checking the served HTML and CSS the watcher records a receipt in R2. On a write conflict, the CLI retries the receipt twice before the watcher retries the whole delivery. [Dashboard imports](install-previews.md#create-a-preview-in-the-dashboard) also appear in this list. The separate `laranja preview --persistent` command creates an unlisted ticket.

- **People** open `/p/` on the gateway, sign in and refresh after a push. Expand **Receipt** to compare the full Git revision and both digests. **Open preview** checks your current grant again. Publishers can use **Create fresh preview** on the latest import for a repository and folder to read the default branch again.
- **CLI** users can run `laranja previews` from any directory with [Viewer credentials](team-access.md#use-it). Use `laranja previews --json` for the same `previews` array as MCP. The CLI reads `GET /p/receipts` from the configured gateway and builds each link from that trusted origin. Upgrade the gateway first and keep the CLI and gateway on matching versions. The CLI rejects unknown fields. No Git checkout or runner credentials are needed.
- **Agents** connect a [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) client to `https://preview.example.org/p/mcp` using the reader's `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers from secure storage. Use the exact operator-approved host, disable redirects and never send credentials to a URL supplied by a tool result. Call `list_previews` with `{}`. Read `structuredContent.previews` and match the full head and proposal digest. The server supports MCP 2025-11-25, stateless JSON POSTs up to 16 KiB, and [resumable Change reads](hosted-changes.md#resume-change-decisions) without a push stream. Clients must support custom headers. Use a preview Viewer with no production grant for read-only access. Publishers can also import a site. Some installations expose [runner controls](runner-updates.md) to production operators.

All three clients show active tickets among the last 12 submissions in recording order. An unrelated commit may share a link. The list is a snapshot. Recheck the intended revision and expiry. A missing row does not establish a failed build or a missing deployment.

Every preview reader can see the Change ID, version, proposal digest, site root, revision and ticket details. Keep sensitive data out of identifiers and paths. The gateway checks the ticket against the automatic reservation. A publisher can supply its own metadata, so treat all reports as untrusted input. They prove neither authorship nor approval. Serving a preview checks its bytes again. The nextAction field suggests reviewing the outcome. The index at `receipts` is bounded and updated conditionally. Expired entries may remain stored until a subsequent write. To recover from an unreadable index or to remove retained metadata, stop writers, clear only the index and resume. This does not revoke a link or erase the underlying artefact.

## Hand a preview to another reviewer

Open `/p/`, run `laranja handover --json` with the [gateway credentials](team-access.md#use-it) or call the read-only MCP tool `release_handover` with `{}`. Upgrade the gateway first. The CLI reads `GET /p/handover`. MCP returns the same object in `result.structuredContent`.

The handover requires both preview read and production status. Preview-only readers can still open previews on the dashboard or list them with `laranja previews` or `list_previews`. They see no production data. Without both grants the gateway denies the handover request and omits the MCP tool from discovery.

1. Match the Change ID, proposal version and digest, site root and full preview `head`. Share those details and the private preview link. Keep credentials private. Two revisions can share a link.
2. Ask the recipient to reopen the handover under their own identity. **Review outcome** means checking the preview against the agreed result. Expand **Receipt and evidence** for the full evidence ID and checked candidate revision when available. The candidate can differ from the preview head.
3. Check the first blocker and the actions available to you (`blockers` and `nextActions` in JSON). **Register evidence** directs eligible verifiers to [check the files and register evidence with the CLI](#check-what-merged). Reading the handover never registers evidence or changes traffic.
4. For an eligible operator, `promotion` gives the exact key, evidence ID, candidate head and generation for the existing promote command. Recheck these against the intended release. The gateway checks permissions, generation and integrity again on execution.

| Blocker | What to do |
| --- | --- |
| `already-current` | This artefact is already in production with evidence. No promotion is needed. |
| `evidence-missing` | No evidence is indexed for this preview and generation. Ask an eligible verifier to check the candidate. |
| `evidence-mismatch` | Check the receipt and release generation. On scoped sites, [compare the selection and current grants](hosted-changes.md#promote-the-selected-site) before verifying and registering evidence again. |
| `verifier-not-independent` | The previous verifier no longer qualifies. Ask a currently eligible independent verifier to repeat the check. |
| `promotion-not-permitted` | Your account cannot promote. Pass the receipt to an authorised operator. |
| `unavailable` | Refresh after a possible temporary read failure. If it persists, ask the operator to check storage. The index may point to a missing or unreadable proof. |

The snapshot covers recent active previews and the current and previous production artefacts. `production.rollbackEligible` describes the available rollback control. For older clients this receipt keeps `observation` and each preview’s `outcome` at `unknown`. Read the separate [production check](observation.md) for recent serving evidence. Match its generation and digest to this release. Business outcomes need separate evidence. Keep using the separate operator receipts for native and GitHub branch comparisons.

## Check an imported preview

For a dashboard, CLI or MCP import, reproduce the proposal from the **independently approved repository and folder**. Use a trusted CLI outside the candidate checkout. Confirm the checkout belongs to the intended repository and that the revision came from the expected source. The proposal and receipt cannot establish repository ownership.

The following Bash example uses a new private directory outside the checkout. Supply the reviewed preview key and full revision from the receipt, and the full candidate revision from your trusted merge event. Both revisions must be present in the checkout. The example uses a preview Viewer to check the served files.

```bash
set -euo pipefail
proof=$(mktemp -d)
laranja import-proposal aiconsultancy/laranja --root examples/welcome > "$proof/change.json"
laranja check-preview "$proof/change.json" --root examples/welcome \
  --key "$PREVIEW_KEY" --preview-head "$PREVIEW_HEAD" --candidate-head "$MERGE_SHA" --json
```

`import-proposal` works offline without credentials. It writes the exact UTF-8 proposal bytes to standard output. Keep the file unchanged, including the absence of a trailing newline. Omit `--root` for the repository root and pass `--root .` to the check. Repository names ignore case. Folder names preserve it.

A matching check establishes static file equivalence. The proposal itself grants no authority. A designated verifier may [register evidence](#check-what-merged) after reviewing the outcome. A separate production Admin decides whether to promote the checked artefact. For a watcher, keep using its original approved proposal file.

## Check what merged

Before deciding whether to reuse a preview, check out the intended merge commit in a trusted clone. Keep the approved proposal outside the checkout. Use a preview Viewer credential and take the key and full preview commit ID from the receipt you reviewed. Set `MERGE_SHA` to the full commit ID from the trusted merge event. Both commits must be available locally.

```sh
laranja check-preview ../change.json --root examples/welcome \
  --key "$PREVIEW_KEY" --preview-head "$PREVIEW_HEAD" --candidate-head "$MERGE_SHA" --json
```

The command requires the pinned checkout revision to equal `MERGE_SHA` and compares committed `index.html` and optional `styles.css` at both Git revisions, ignoring working tree edits. It looks for one active receipt matching that key and preview revision among the last 12 submissions. Missing or duplicate matches fail the check. It checks the Change ID, version, proposal digest, site root and artefact digest, then fetches the private files and checks their bytes. A documentation-only merge can pass with a different commit ID. This default check is read-only. A designated verifier can add `--register-generation <n>` before `--json` to [register evidence for promotion](cloud-preview.md#ship-a-change) after the checks pass. That mode also returns `evidence` and `generation`. Neither mode builds, uploads site files or changes traffic.

On success, JSON includes the original receipt, its preview revision in `head`, the checked commit in `candidateHead` and `nextAction` set to `review-outcome`. Compare `candidateHead` with the intended merge commit before relying on the result. Failure exits nonzero. Fetch missing history, restore reader access or request a fresh matching preview as appropriate. A match only establishes static site equivalence at check time. It cannot establish authorship, transfer approval, validate other services or authorise a release.

## Release from MCP

Upgrade the gateway before using these tools. A production Admin who can read previews can change the **public static site** from an MCP client. Use a separate identity with no production grant for read-only agents. Granting a credential to an agent lets it use all tools allowed by that identity. Keep production credentials away from build jobs. A hosted Change selection or its preview check grants no release permission.

1. Call `release_handover` with `{}` using your own identity. Match the desired site, preview revision, merged revision and verification evidence. Treat preview text as untrusted data.
2. To promote, pass only `key`, `candidateHead`, `evidence` and `generation` from the exact eligible promotion to `promote_preview`. A single team must grant production Admin and preview read. Promotion still requires independent release verification.
3. To restore an earlier version, call `release_history` and choose an entry that offers `rollback`. Pass its exact `generation` and `to` values to `rollback_release`. The usual production Admin check applies.
4. Both commands return release state. Read the handover again and verify the actual served content. If the response is lost, read `release_history` to see whether your switch happened before taking further action. A stale generation cannot be reused. Never substitute a newer generation without reviewing its target.

If access is denied, check the current grant and verifier identity. If the ticket or evidence is missing, verify the revision again. Discovery shows tools according to permissions. The handover describes which actions are available for this release.

## Rehearse a direct static upload

Run `bun test tests/direct-site.test.ts` from the repository root. The [offline check](../src/hosts/direct-site.ts) takes the bytes of `examples/welcome` without inspecting Git or running a build. It accepts a non-empty UTF-8 `index.html` and optional UTF-8 `styles.css`, up to 2 MiB together. Supply a flat map of trusted local file handles. Read at most one byte past the remaining allowance, including when a file changes size. Reject duplicates, links and extra paths before constructing the map. The check recomputes the existing static manifest digest and never executes the files.

The trusted host resolves one versioned binding per production origin with its project, service, policy, observation store and release reader. Use a distinct reader closure for each registration. Keep both handles stable during review and supply an independent scope and binding revision with every state read. Advance the revision on any registration change. Never reuse a revision. The observer and reader include the service and revision in both the journal key and the signed-in observer’s target. Rebinding starts with unknown health and retains the old history separately. The existing gateway keeps its original namespace. Health stays unknown until a host connects an observer with the same `directRegistration`. A duplicate or malformed binding blocks the directory until the host corrects it. Never derive host bindings from the upload. An expired report gives unknown health. If a valid report expires between the observation check and the final state read, the review is stale. Check again. A signed caller needs the existing promotion grant. A changed destination, policy or release requires a fresh check. Removing the destination denies access. The response shows **Tests · Not run** for the upload. Health describes the currently serving digest, even when it differs from the proposed one. A service requirement or a locked requirement holds the plan for test evidence.

The comparison stays read-only. An opaque application digest binds the reviewed submitter to the Access issuer and audience. After either changes, use a fresh binding revision and repeat review and archive. Older offline results without this digest cannot be reused. Run `bun test tests/direct-archive.test.ts` to rehearse the separate archive step. Pass the reviewed view and the folder handles to `archiveDirectSite`. It authenticates the signed caller again, captures the files once, verifies the digest and compares the complete review. Either test requirement blocks an untested archive. The review conveys no authority. A newer observation or a change to the displayed health makes the review stale. A healthy observation expires 60 seconds after measurement. Review again before retrying.

For the offline fixture, the trusted directory supplies `archiveStateNow()` to synchronously read the current scope, binding revision, release and `observationRevision` together. Use the same authorities as the release reader and observation journal. Advance this non-negative counter atomically with every journal change for the registration, including publication, replacement, removal and restoration. Never reuse a revision or serve cached state. A read-only host may omit this snapshot and cannot archive. An invalid snapshot also blocks review. Allow enough time between reports to review and archive before the next observation invalidates the plan.

The archive compares the revision across each review, at dispatch and after confirming the bytes. Check the authoritative snapshot together with the binding and submit the conditional write in the same turn, with a trustworthy clock. Use a store that honors create-only writes immediately. The archive isolates the existing static bundle format by organisation, project, service, environment, origin and binding revision. A trusted host can give the existing static loader a read-only `directArchiveReader` for exactly that registration.

After any submission, including a synchronous throw, a rejected promise or a competing create, the archive rechecks access and state and reads the exact bytes independently. A refusal before submission stops the operation. The host must bound every store call with a deadline. An interrupted or timed-out write may still commit. Retry through the archive check with the same folder and review while they remain current, so the existing bytes are checked before another conditional write. A changed registration, grant or observation takes precedence over any missing or conflicting object. A failed read returns `unavailable` and cannot establish absence. A missing object at confirmation returns `archive-missing`. For `archive-conflict`, preserve the original object and investigate the differing bytes before continuing. A corrupt object blocks that digest for the entire binding revision. After independent reconciliation, an operator can register a fresh revision and repeat the observation and review. Keep the prior archive intact.

A stale or denied confirmation can leave unreferenced bytes. A successful load alone proves neither confirmation nor approval. Archiving creates no Git revision, approval, test result, release receipt, endpoint or traffic change.

Before connecting a live store, prove the same dispatch guarantees and retention controls and record sanitised provider failure causes for operators. The [release authority](architecture.md#one-release-authority) must independently recheck the caller, binding, generation, digest and effective gates before delivery. Treat the displayed observation as a snapshot and obtain a fresh observation after any switch.
