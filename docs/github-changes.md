# Connect a GitHub App to a Change

Use this path when contributors already work in GitHub. Compare two branches against one [outcome](changes.md) and export the selected commit. The App reads a single connected repository. It cannot push branches, merge a pull request or authorise a release. For projects without GitHub use [Cloudflare Artifacts](native-changes.md).

## Connect once

1. Register a GitHub App with read-only **Contents** and **Metadata**. Install it on the chosen repository. Subscribe to **Push** with JSON payloads if you have a webhook receiver. Use a separate webhook secret for this App.
2. On a trusted operator machine, supply the App's PEM signing key through `LARANJA_GITHUB_APP_PRIVATE_KEY` and the webhook secret through `LARANJA_GITHUB_WEBHOOK_SECRET`. Inject these values from a secret manager. Only the push command needs the webhook secret. Keep both out of repositories, shell history, arguments and receipts.
3. Set `LARANJA_GITHUB_CONNECTION` to a JSON string like the following. Record the numeric App ID, installation ID, owner account ID and repository ID from the trusted installation. The organisation and project IDs identify the Laranja project. Never derive this binding from a delivery or contributor file.

```json
{
  "scope": { "organizationId": "studio", "projectId": "welcome" },
  "connection": {
    "appId": 10,
    "installationId": 20,
    "accountId": 30,
    "repositoryId": 40,
    "repository": "studio/welcome"
  },
  "baseBranch": "main"
}
```

The operator owns this configuration and a private receipt directory. Run the [compiled CLI](../README.md#try-a-local-preview-plan) with Git on PATH. The adapter verifies the installation, suspension state and owner before asking GitHub for a [short-lived installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app). It checks the returned permissions and repository list before reading code. New operations get fresh grants and retire them after use. An expired ref read can restart once with a fresh grant. An explicit 401, 403 or 429 stops the operation even at expiry. Keep the operator clock synchronised. The [public site importer](install-previews.md#optional-github-authentication) has separate settings and never receives the App grant.

If a token request times out, returns an unreadable grant or the process is killed mid-request, GitHub may have issued a token that the CLI cannot revoke. Stop automatic retries. Check the App installation and allow any outstanding token to expire before resuming. GitHub installation tokens last one hour. For an urgent incident, the installation owner can suspend access after assessing the impact on other users.

## Compare existing branches

Have contributors push their own branches. Choose a verified full base commit and save the following as `plan.json`, replacing the sample hash and branch names. Use one to eight distinct branches in the connected repository. Each needs its own candidate ID and specification. Fork pull requests are outside this adapter.

```json
{
  "base": "0123456789abcdef0123456789abcdef01234567",
  "candidates": [
    { "candidateId": "link", "branch": "resume/link", "contributor": "sam", "root": ".", "specification": "Show a direct link." },
    { "candidateId": "guide", "branch": "resume/guide", "contributor": "agent", "root": ".", "specification": "Explain how to continue on a different device." }
  ]
}
```

Keep a copy of the agreed [proposal](../examples/change.json) in the private directory. Use a new output file for every command and retain the last successful receipt. Serialise updates per Change, including deliveries during manual review.

```sh
umask 077
laranja change github open change.json plan.json > opened.json
laranja change github refresh opened.json > observed.json
```

Read `change.candidates` to see both revisions and their availability. Each candidate has to descend from the pinned base. If the base advances, review the combined inputs and open a fresh comparison. A new head or a missing candidate branch invalidates its active decision while preserving history. If the installation, repository or project changes, verify the connection independently before starting over.

## Receive signed pushes

An existing receiver can pass a saved [GitHub webhook](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) to the CLI. This command consumes files and does not start a public listener. Save the original request body byte for byte in `body.bin` (up to 25 MiB). Pass the values of `x-github-delivery`, `x-github-event` and `x-hub-signature-256` in a JSON object with those lower-case keys in `headers.json`. Protect both files and remove them after processing.

```sh
laranja change github push observed.json headers.json body.bin > next.json
```

The signature covers the raw body. Matching pushes trigger a fresh read of the connected branches. The receiver never chooses the commit from the payload. Save the receipt atomically before acknowledging the delivery. Keep the previous receipt on failure. Check the reported cause before retrying. Back off on transient read errors. If any branch diverges or GitHub redirects a renamed branch, the comparison stops. Restore the branch to a descendant of the base or archive the receipt and reopen the comparison with the remaining branches. The last 256 accepted delivery IDs and body digests survive a restart.

- `updated` means a candidate observation changed. Check the new revision and any stale review.
- `unchanged` means the current refs were already recorded.
- `duplicate` and `ignored` skip the provider read. They provide no new evidence about branch state.

No webhook dispatches a build or a release. Use `refresh` after a gap, when a receiver restarts, or when polling without webhooks. A move away and back between reads can go unobserved.

### Rehearse a managed reservation offline

Run `bun test tests/managed-start.test.ts`. The rehearsal uses a synthetic signed push, a simulated App read and a private [managed test database](local-plan.md#coordinate-matching-test-jobs-offline). One service already has an approved job request for one connected candidate. A matching push prompts a lookup. It supplies neither the job request nor the revision.

Before reservation, refresh the connected workspace again under the operator’s exclusive control. Check availability and the full candidate pin, including its generation, against the queued request. Match every approved repository, ref, base, head and selected file or directory before reading any trees. If main advanced, update the branch and review a new comparison. If the branch moved or disappeared, stop and check its latest state before queuing new work.

Keep grants, refs, registration and execution inputs stable through the final eligibility check and SQLite insertion. Advance the fence epoch on every change, including loss and reacquisition or branch recreation at the same commit. Repeated reads alone cannot establish that guarantee. Retain the latest successful Change observation even on refusal. For this queued job, a failed or interrupted observation or admission retires the request. Even a fresh signed delivery for the original commit cannot revive it.

The [operator fixture](../tests/managed-start-custody.ts) provisions one request in the same private SQLite file as the reservation. The exclusive operator first stops retries in memory, then reopens the file and confirms a durable stop before any provider read. The operator permits another attempt only after confirming a reopening update. If the file cannot be opened or the initial stop cannot be saved, keep the operator stopped even after storage recovers. Losing that operator requires independent reconciliation before a replacement can use the database. The exclusive operator checks the original approval and epoch against independent current evidence. It saves each successful Change observation while admission remains closed. A refusal or interruption leaves that stop in place. With a current fence and successful storage, rejected signatures and ignored or duplicate deliveries make no observation and leave the prior request intact. The operator validates each update inside its transaction. The provider reads remain interruptible, then the operator finishes saving a returned observation before accepting cancellation.

Mark delivery complete only after SQLite confirms the reservation or an existing match. The rehearsal injects a synthetic partial checkpoint containing the exact pending run but no completed delivery. This artificial case exercises the wait decision. In the actual path the operator saves the run reference and delivery history together after the reservation commits. Losing the reply after that update produces a duplicate on redelivery. With fresh evidence the same request can only wait for that run. It cannot replace a missing run or adopt another. A changed epoch retires the request. If the reservation commits but the operator cannot record the run, preserve the closed record and reconcile both tables independently. Never reseed a missing or malformed record on restart.

This tests connection reopen and interrupted reads with one exclusive operator and trusted storage. Independent grants and provider fencing are simulated. It does not cover rollback or replacement of the database, process termination, a hosted receiver or job dispatch.

## Select and export

When reviewing, save the full commit SHA from the candidate’s `revision` in the receipt you inspected. Set `REVIEWED_SHA` to that value. Supply it even if a newer receipt arrived. If it differs, inspect the replacement commit before giving it fresh evidence. Record the reviewer, reason and actual outcome evidence.

```sh
laranja change github select observed.json guide "$REVIEWED_SHA" sam \
  "The guide covers a second device" "The tester found the resume instructions" \
  selected.bundle > selected.json
git clone --no-checkout selected.bundle recovered
git -C recovered rev-parse HEAD
```

The CLI rechecks the branches before and after the read-only export. It verifies the fetched branch, commit and ancestry. Compare the recovered revision with `activeSelection.pin.revision`. Treat a bundle left behind after a failed command as unconfirmed. If revocation fails, follow the same expiry precautions as for an unconfirmed token request. Reviewer and contributor labels are operator-supplied attribution. The local receipt relies on operator trust. Team approval requires separate authentication. It carries no deployment permissions.
