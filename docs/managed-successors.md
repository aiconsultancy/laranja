# Automate a private Laranja preview

Run one trusted `laranja watch-self` process per protected branch. A push dispatches a build. Open the resulting receipt in the [running installation](automatic-previews.md#find-a-preview) to review the candidate. A replacement, deleted branch or expiry retires its hostname, Worker, scratch bucket, Access application and probe identity. The build archive survives. The running installation continues serving traffic.

## Set up the operator once

Use a dedicated local Git clone with trusted settings, a private local state directory outside the clone and a separately reviewed CLI and Terraform template. The host needs Linux Docker, Git, Terraform 1.9 or later and access to the origin and Cloudflare. Keep the runner supervised and the clock synchronised. Do not share the state directory between hosts.

**Every tip of the watched branch is authorised to run code in your Cloudflare account.** Use a protected integration branch whose writers and merge checks you trust. Never point it at arbitrary PRs or forks. A preview gets no production bindings, but Workers have network egress. Prefer a separate account and registrable domain for previews. A subdomain alone cannot isolate parent-domain cookies.

Set `trusted` to an independently reviewed checkout. Use a new directory for each installation and branch.

```bash
umask 077
state="$HOME/.laranja/runners/platform"
mkdir -p "$state"
cp "$trusted/deploy/successor/main.tf" "$state/"
terraform -chdir="$state" init
```

Check the pinned Cloudflare provider and retain the generated lockfile. Only the trusted installer template belongs here. The runner creates a separate random directory and Terraform state for each preview. Never supply an existing deployment directory. The private state contains probe credentials. Protect it like the operator account and keep it available for recovery.

Write `site.json` inside the state directory. Use the actual Cloudflare account, zone ID and DNS zone name. The Access team slug, invited email and verified Access subject must describe the same enrolled reviewer. Use the [identity enrolment procedure](install-previews.md#enrol-the-reviewer) first. Lifetime is 60 to 86400 seconds.

```json
{
  "account_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "zone_id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "zone": "preview-example.org",
  "team": "example",
  "reviewer_email": "reviewer@example.org",
  "reviewer_subject": "verified-access-subject",
  "ttl_seconds": 86400
}
```

Supply secrets to the supervisor outside the checkout. Never put them into the proposal or site file.

- Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` for the preview account. The operator needs Workers Scripts, R2 Storage, Access Apps and Policies, Access Service Tokens write permissions and zone read access. The trusted operator can create and delete infrastructure. Restrict its account and zone and arrange credential renewal before expiry.
- Set `LARANJA_BUILD_BUCKET` to a [private archive](self-release.md#archive-the-build) in that account. Prefer a dedicated bucket. Never use a candidate bucket. Use one writer per build fingerprint.
- Set `LARANJA_ORIGIN`, `LARANJA_CLIENT_ID` and `LARANJA_CLIENT_SECRET` for the original installation’s preview runner with no production grants. Give Git only read access. The candidate receives its own Viewer policy and scratch bucket. Do not use an account where other applications accept any valid service token.

From the trusted runner clone, pass a reviewed proposal stored outside it. Run the command under a supervisor with restart enabled.

```bash
laranja watch-self ../change.json --branch main --state "$state"
```

The CLI prints JSON results to stdout and progress to stderr. Append `--once` for a single reconciliation under an external scheduler. It polls every 30 seconds in continuous mode. Consecutive failures back off to five minutes. A successful poll resets the delay. Only one process can reconcile a state directory at a time. Normal shutdown leaves the preview in place for the next run. Stopping the runner also stops expiry enforcement.

## What happens on a push

1. Resolve the exact origin ref and fetch its objects without checking out candidate code. Use the [managed builder](self-release.md#build-a-candidate-locally) to compile the Worker and native CLI, then verify both and the manifest in R2. The operator uploads the same local Worker bytes verified against R2.
2. Recheck the tip and save a lease before provisioning. Each lease gets a fresh hostname and separate resources. Terraform orders the Access gate before the route. The gateway checks JWTs from first upload. The operator disables alternate Worker URLs before attaching the route and verifies that setting before publication. Only the enrolled reviewer and a short-lived, candidate-only service identity get Viewer access.
3. Compare the deployed module to the build digest. Check anonymous denial, the probe identity, dashboard and denial of production status. A confirmed privacy violation starts retirement immediately. If a new hostname returns transient errors, the runner repeats only the verification checks. It waits eight seconds between attempts, with up to 13 attempts, 25 seconds per attempt and a two-minute overall deadline. A short lease can still expire during verification. Recheck the branch and expiry before announcing. No production credential goes to the candidate.
4. An unchanged live head reuses the lease. A changed tip retires the old deployment before the following poll builds its successor. A retired head stays retired until the tip changes. The original dashboard’s static review ticket has its own 24-hour lifetime. It may still list a removed preview. The ticket gives no authority to update Laranja.

These limits belong to the running CLI. A new build uses the installed runner’s verification policy until the [runner update](runner-updates.md) completes.

## Stop and recover

Stop the supervisor, then run the same command with `--retire` for immediate removal. Use the same state and branch. Retirement does not require the Git remote or proposal to be available. A transient Git error is not branch deletion. Expiry takes priority over polling.

The runner persists progress in `lease.json`. On interruption, rerun with the original trusted directory. An interrupted apply defaults to retirement on recovery. A completed apply with recorded IDs can resume verification. Check stderr for the failing Terraform step and inspect the private per-preview Terraform state if provisioning or teardown stalls. Keep the state and credentials until removal is confirmed. The runner removes its generated working directory after verified removal. Retain the root lease file. Never force-delete a non-empty bucket. Inspect any unexpected data and preserve it before retrying. If a provider write succeeded without saving state, reconcile ownership using the lease nonce and provider records before importing the resource or removing it manually. Never import an unrelated site.

If candidate verification exhausts its retries or reaches the deadline, the runner names the last failed check on stderr before retirement. A privacy failure still stops immediately. The label identifies where to start investigating. It cannot establish the root cause.

| Check | Inspect |
| --- | --- |
| `provider-subdomain`, `provider-module` | Alternate Worker URLs, provider permissions and whether the deployed module matches the archived digest. |
| `anonymous-root`, `anonymous-dashboard`, `anonymous-identity`, `anonymous-release` | DNS and certificate readiness, hostname and the Access gate on that path. An anonymous success requires immediate investigation. |
| `authenticated-identity`, `authenticated-dashboard`, `authenticated-release-denial` | The candidate-only probe, Viewer grant, expected dashboard and denial of production status. Keep production credentials off the candidate. |

Record the UTC time, revision and check. Confirm the lease reaches `retired` and that the generated resources are gone. The next poll can report `idle` for that same revision. It will not reprovision the retired preview. Keep the lease file and use the next reviewed change on the protected branch.

After teardown, the runner checks empty Terraform state and explicit missing-resource responses for the Worker and bucket and, when provisioned, the recorded domain, Access application and service token. Without saved IDs it checks the account inventory for the exact lease name or service. It never deletes untracked resources by name. An orphan or transient error leaves retirement pending. Do not reuse the hostname. Keep the archive and independent recovery route described in the [self-release plan](self-release.md).

## Test the template without provisioning

Use a temporary directory with an empty module fixture. The tests use a mock provider.

```bash
fixture=$(mktemp -d)
cp deploy/successor/*.tf deploy/successor/*.tftest.hcl "$fixture/"
touch "$fixture/gateway.mjs"
terraform -chdir="$fixture" init
terraform -chdir="$fixture" test
```
