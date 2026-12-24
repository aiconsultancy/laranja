# Compare implementations on Cloudflare Artifacts

A team wants returning applicants to find their saved application. One contributor proposes a direct link. Another proposes a short guide. Keep both solutions under the same [agreement](../examples/change.json) and compare the results before choosing one. The CLI uses Git and [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) throughout. No GitHub account, webhook, build runner or release credential is required.

## Prepare a workspace

Use a trusted operator machine with the [compiled CLI](../README.md#try-a-local-preview-plan) on PATH and Git. Choose a dedicated Artifacts namespace with a private repository named `welcome` and a populated default branch named `main`. Independently verify its commit and record the full hash. Give each contributor a separate working copy of that base. They can work offline.

Set `CLOUDFLARE_ACCOUNT_ID`, `LARANJA_ARTIFACTS_NAMESPACE` and a secret `CLOUDFLARE_API_TOKEN` with Artifacts read and write access in the operator environment. Keep the token out of candidate shells, tracked files and logs. Keep the operator clock synchronised. The grant check allows 30 seconds beyond the requested 15 minutes. A local operator holds provider authority. Contributor and reviewer names are attributions supplied by that operator. This CLI does not authenticate those people or grant team roles.

Keep the proposal, plan and receipts in a private directory outside the checkouts. Use a fresh Change ID within your organisation and project. Store the following as `plan.json`, replacing the sample hash. Supply one to eight distinct candidates.

```json
{
  "scope": { "organizationId": "studio", "projectId": "welcome" },
  "repository": "welcome",
  "base": "0123456789abcdef0123456789abcdef01234567",
  "candidates": [
    { "candidateId": "link", "contributor": "sam", "root": ".", "specification": "Link directly to the saved application." },
    { "candidateId": "guide", "contributor": "agent", "root": ".", "specification": "Explain how to resume on another device." }
  ]
}
```

```sh
umask 077
laranja change open change.json plan.json > opened.json
```

Check the output before continuing. Each isolated fork starts at the same verified base. The CLI reports fork names and IDs on stderr, retires bootstrap credentials and writes a JSON receipt to stdout. Scope and Change ID survive a repository move. Workspace identity includes the repository ID, so a replacement at the same address needs a fresh review.

## Submit and choose

Use an operator-controlled Git repository containing both reviewed local commits. Import the commits as Git objects without running contributor code. Set `LINK_SHA` and `GUIDE_SHA` to their full hashes. Use absolute receipt paths when running from the Git directory.

```sh
laranja change submit "$PRIVATE/opened.json" link "$LINK_SHA" > "$PRIVATE/first.json"
laranja change submit "$PRIVATE/first.json" guide "$GUIDE_SHA" > "$PRIVATE/both.json"
laranja change refresh "$PRIVATE/both.json" > "$PRIVATE/observed.json"
```

Serialise updates and keep the latest successful receipt. Each submission checks the base and candidate revisions, stages the exact commit in a temporary bare repository, checks ancestry and pushes only a fast-forward with an explicit lease. The CLI requests a short-lived write token for that fork and revokes it after use. An unchanged candidate at the original base cannot be selected.

Inspect both implementations against the agreed examples. Record what you actually observed. From the private directory run, for example,

```sh
laranja change select observed.json guide sam \
  "The guide covers a second device" \
  "A returning tester found the resume instructions on a phone" \
  selected.bundle > selected.json
git clone --no-checkout selected.bundle recovered
git -C recovered rev-parse HEAD
```

Check that the recovered commit matches `activeSelection.pin.revision`. Selection uses a separate read token to export the pinned Git history and verify ancestry. It preserves both candidates, the decision and the manual evidence. It leaves the base, integration, release permissions and traffic untouched.

## Recover and retire

- Refresh before acting on an event. Event delivery order carries no authority. The CLI rereads the source and rejects stale input before granting work. A changed or missing selected head clears `activeSelection` on refresh. The CLI refuses grants for a missing head while other observed forks remain usable. Earlier selections remain in `change.selections` as history. A move away and back between observations cannot be detected by polling.
- If a push response is lost, refresh the last successful receipt. Check the observed head before retrying. If selection fails after export, treat any bundle as unconfirmed. Keep the previous receipt and use a fresh bundle path.
- On SIGINT or SIGTERM the CLI stops Git and waits for revocation. Verify any reported grant ID before retrying. If a fork or token operation is interrupted, inspect the reported names and repository IDs in Artifacts. Revoke any remaining grants. Confirm ownership independently before removing a partial fork. An existing name is never silently adopted. If the base changed, compare against the new base in fresh workspaces.
- At closure, retain the receipt and verified export privately, revoke remaining grants and remove only the owned forks in Artifacts. Fork retirement is manual. Check the base is intact. The proposal and plan each have a 64 KiB input limit. Keep receipts below 1 MiB.

The local receipt is trusted operator state. Protect it against edits and concurrent writers. For existing repositories, the [GitHub App adapter](github-changes.md) reads connected branches. Shared persistence and authorised proposal adoption across clients remain separate work. The domain supports project-scoped legacy aliases without giving a public import any repository permission.
