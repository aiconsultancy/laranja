# Automatic private previews

Run one watcher for a trusted Change branch. Push as usual and read the private URL in the runner output. People and agents use the same branch and Access policy. This works over Git without repository webhooks, CI jobs or an inbound port. The runner must stay online and reach both origin and the gateway.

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

Omit `--json` for terminal output. With it, read one JSON line per successfully observed new tip from the runner's stdout. Each receipt carries `changeId`, `version`, `proposalDigest`, `head`, `root`, `artifactDigest`, `key`, `url`, `expires` (Unix milliseconds) and `nextAction`. The CLI checks the private HTML and optional CSS before emitting the result. The preview URL appears on the runner, not in the output of Git push. Keep receipts private. Selection, approval and promotion remain separate.

Failures go to stderr. A missing branch, unavailable origin or failed check never falls back to local HEAD. The watcher retries the latest tip and leaves live traffic untouched. Stop with Ctrl+C. For a trusted event handler, add `--once` to process the current tip once and exit nonzero on failure. Fix the branch, site root, repository URL, credentials, command and proposal path in trusted configuration. An event may only wake the runner.

## Retries and expiry

The runner skips the last successful tip. On a new commit it sends the static files and a submission digest derived from the exact proposal bytes and site root. The gateway combines that digest with the verified artefact digest. Matching inputs reuse the same random ticket and original expiry, even across concurrent runners, unrelated commits and restarts. Changed site bytes or a revised agreement get a separate ticket. No proposal text is sent. The digest is a reuse hint, not proof of authorship.

Automatic reservations live under `automatic/` in R2. Keep them at least as long as their 24-hour tickets. A two-day lifecycle rule scoped to this prefix is sufficient. A retry can complete a missing ticket from its reservation, so revoke team access through policy. An idle watcher does not extend an expired preview. Restart it or run once to get a new link after expiry. Closing or deleting a branch does not immediately retire an existing link.
