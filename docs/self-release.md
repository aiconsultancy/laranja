# Laranja builds its next release

Our [first Change proposal](changes.md#start-with-the-smallest-useful-proposal) defines the operator outcome and the evidence required to verify it. We plan to run Laranja first for our own Platform team. The v1 test is whether a running Laranja can take a change from this public repository, build and preview its successor, promote the tested bytes and recover if the new version breaks sign-in.

**Status.** A [trusted branch runner](managed-successors.md) builds both artefacts, archives them in R2 and manages a private candidate. The [bootstrap launcher](bootstrap.md) can validate a plan locally. An independent operator can [promote and roll back the gateway](gateway-updates.md). Operators can [request a staged runner update](runner-updates.md). Dashboard scheduling and automated approval enforcement remain acceptance goals.

## Build a candidate locally

Use a trusted CLI built from a reviewed checkout using the [README](../README.md). Keep that binary outside the candidate tree. In a trusted local clone, check out the approved commit and supply its full object ID independently. The following example assumes the trusted CLI is on your path.

```sh
laranja build-self "$APPROVED_COMMIT" --json
```

The command requires Git and a trusted Linux Docker engine with BuildKit. It targets Linux on the CLI process architecture (arm64 or x64). It checks HEAD and reads committed blobs, so local edits cannot enter the build. Approval is the operator’s responsibility. Never bootstrap the trusted CLI from an unreviewed fork.

1. The builder checks the SHA-256 pins for `package.json`, `bun.lock` and `bunfig.toml` before Docker receives anything. Only those reviewed bytes enter the networked install stage. It uses a digest-pinned Bun image, a frozen lockfile and disabled install scripts. Even package metadata and version changes invalidate these pins. The installer encodes all three files in one shell command, so keep their combined size well below 96 KiB. To change dependencies, review those files and their pins in `src/hosts/self-build.ts` and bootstrap a new trusted CLI.
2. A non-root container with a read-only root, no network and no host mounts receives the committed TypeScript and configuration over stdin. The fixed recipe bundles the gateway for Workers with Node compatibility and compiles a native CLI. It accepts up to 4 MiB of encoded source, a 4 MiB module and a 128 MiB executable. Treat outputs as untrusted until independently verified.
3. Look for `workerPath`, `cliPath` and `manifestPath` in the receipt. The private local store at `~/.laranja-self-v1` publishes the manifest last. It records the head, toolchain image, target, build fingerprint and both SHA-256 digests. Repeat the command for the same commit and recipe to recheck both files and get `reused: true` without compiling.

A busy lock or damaged artefact stops the build. Wait for any active builder to finish. After an interrupted build, inspect the matching lock before removing it. Quarantine a damaged store and rebuild from the reviewed inputs. The local user and Docker daemon are trusted. A local manifest provides no independent release authorisation. The recipe requests disabled Bun macros. Treat compilation as potentially executing candidate code inside the offline container. The builder does not start the finished programs, upload them or promote them.

## Publish a pair and review a private successor

A trusted operator runs three steps. Keep the approved binary outside the candidate checkout and keep deployment credentials out of the builder. Use the same private local cache for all three steps. A build fingerprint identifies an entry in that trusted cache. It cannot authenticate its producer.

### Archive the build

After `build-self`, copy the fingerprint from the trusted receipt. From a separate trusted directory, provide the publisher with `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `LARANJA_BUILD_BUCKET`. Use a private R2 bucket in the installation account. Prefer a dedicated archive bucket. The token needs bucket domain reads and object reads and writes. A writer to the live gateway bucket could also replace release state. Keep that authority with the operator.

```sh
laranja archive-self "$APPROVED_COMMIT" "$FINGERPRINT" --json > archive.json
```

The command rechecks local bytes and refuses enabled public R2 hosting or any custom domain. Independently check for public proxies and untrusted bindings. The publisher reads each object, uploads only on an explicit missing-key response and compares the stored bytes. It writes the manifest last. The keys are `self/sha256/<digest>` and `self/builds/<fingerprint>.json`. Use one trusted writer per fingerprint. These are content-addressed conventions. R2 administrators can still replace or delete objects.

If the command fails midway, retain the receipt and rerun it. An existing mismatch requires investigation. Compare against the independently held digests before recovering. If an object exceeds the account’s single-request upload limit, stop without publishing a manifest. Multipart transfer is outside this command. Apply an explicit retention policy and keep recovery copies beyond the candidate’s reach.

### Run the archived Worker

Use a fresh hostname, new Terraform state and the [preview installer](install-previews.md) from the reviewed operator checkout. Set `private_candidate = true` in the new site’s inputs **before the first apply**. Keep it enabled for the site’s lifetime. Never repurpose the running installation. The entire candidate hostname requires Access. Its own bucket, audience and service tokens are separate. It cannot have production grants. Run only reviewed code and use synthetic data. An isolated bucket does not restrict Worker network egress.

Follow the installer through writing the Wrangler config. Verify the Access policy covers the bare hostname before attaching the route. Replace the installer’s local bundle step with the following in a fresh private directory. Use the independently retained build receipt as `build.json`. Confirm the account and bucket against the operator’s trusted configuration. Compare the approved commit, fingerprint and object keys with the independent local build receipt. Check all three downloads against the retained local files.

```sh
set -euo pipefail
umask 077
bucket=$(jq -er .bucket archive.json)
test "$bucket" = "$LARANJA_BUILD_BUCKET"
test "$(jq -er .head build.json)" = "$APPROVED_COMMIT"
test "$(jq -er .fingerprint build.json)" = "$FINGERPRINT"
test "$(jq -er .manifestKey archive.json)" = "self/builds/$FINGERPRINT.json"
test "$(jq -er .workerKey archive.json)" = "self/sha256/$(jq -er .moduleDigest build.json)"
test "$(jq -er .cliKey archive.json)" = "self/sha256/$(jq -er .cliDigest build.json)"
wrangler r2 object get "$bucket/self/builds/$FINGERPRINT.json" --remote --file manifest.json
cmp manifest.json "$(jq -er .manifestPath build.json)"
wrangler r2 object get "$bucket/$(jq -er .workerKey archive.json)" --remote --file "$site/gateway.mjs"
wrangler r2 object get "$bucket/$(jq -er .cliKey archive.json)" --remote --file laranja.cli
cmp "$site/gateway.mjs" "$(jq -er .workerPath build.json)"
cmp laranja.cli "$(jq -er .cliPath build.json)"
wrangler deploy --no-bundle --config "$site/wrangler.json"
terraform -chdir="$site" output -json policy | wrangler secret put ACCESS_POLICY --config "$site/wrangler.json"
```

Check the uploaded module digest, disabled alternate URLs and anonymous denial at the root, `/p/`, `/p/identity` and `/_release`. Complete reviewer enrolment on the new hostname. Confirm the preview reader can open the dashboard and cannot read production status. Never send live Access credentials to the candidate.

### Announce it on the running dashboard

Use only the original installation’s preview runner credentials and `LARANJA_ORIGIN` for this step. Supply the reviewed proposal and the independently checked HTTPS preview origin without a path.

```sh
laranja announce-self "$APPROVED_COMMIT" "$FINGERPRINT" change.json https://candidate.example.org --json
laranja previews
```

Open the matching Change on the running dashboard. The runner reports the candidate link and both digests. The CLI verifies the served review page on the original gateway. It never contacts the candidate or verifies the operator’s deployment claim. The ticket digest covers the review page alone. Do not register or promote that page as an update. The 24-hour review link can expire while the dedicated hostname remains active. To retire it, remove the candidate route and Worker first, verify the hostname no longer serves it, then revoke its credentials and remove its Access application. Follow the installer’s bucket retention instructions. The [automated runner](managed-successors.md) manages teardown for its own deployments.

## One public source

Develop reusable source, release tooling, tests and documentation here under Apache-2.0. A fresh checkout must contain everything a maintainer needs to build and verify a release, including pinned dependencies and synthetic examples. Installation-specific settings, credentials and recovery material belong to the operator. Release builds must never need a second private checkout.

We use GitHub for public contributions and discovery. Laranja will consume this repository through its GitHub adapter. Cloudflare Artifacts is the planned default for new Cloudflare projects. Each provider supplies revisions for a Change, which can have several competing solutions. The delivery plan also supports prebuilt artefacts. A private Git host is a later target. Hosting public repositories for other projects is a possible later product, outside v1.

## The first two releases

| Step | Evidence to keep |
| --- | --- |
| Bootstrap the first version | A maintainer builds the initial binaries from a reviewed public commit without an existing Laranja. Verify provenance and digests. Rehearse installation, upgrade and recovery with unpublished candidate pins before publishing the first release and its reviewed pins. An operator installs from those pins in a clean account, claims the owner once, enrols another approver and revokes the provisioning token. |
| Build the successor | The installed version connects this repository as a protected project. Accept a change through the normal dashboard, CLI or MCP contract. In an isolated builder, test the exact merge candidate and build once. Give the preview separate data and no production or updater credentials. A maintainer must approve the exact fork revision before it can run on private infrastructure. A new push invalidates that approval. |
| Choose the release | Compare integrated inputs with the tested candidate. Reuse matching evidence, rerun affected checks on mismatches and block the stamp until the selected main revision is green. Record source, checks, reviews, policy, plan and immutable artefact digests. Publish only verified outputs. |
| Update the installation | An authorised person or agent independent of the requester approves the exact plan. A separate updater rechecks identity, authority, generation, compatibility and digests before switching traffic. Verify the served version, protected route, sign-in and release history from outside the candidate. |
| Recover under failure | Deliberately break sign-in in a rehearsal. Restore the retained compatible version without the dashboard, application API or an active session. Confirm owner, grants, data and audit history survive. Repeat after interruption and prove only one update took effect. |

For a public contribution, the author cannot replace the policy, approve the change or select privileged build settings through the proposed revision. Keep the updater, its restricted credentials, trusted policy and last healthy receipt outside the workload being replaced. Retain an updater-owned copy of the compatible bytes and prove that the running installation cannot alter or delete it. Reject self-updates that would break rollback compatibility. If compatibility is uncertain during recovery, stop. A maintainer can build a reviewed forward fix through the independent bootstrap build path. Require independent operator approval and the same updater checks, even with sign-in down. Keep the previous recovery route available until independent verification succeeds.

Retiring a preview starts with withdrawing its backend grant and closing access to every hostname. Prove the healthy backend itself denies the retired identity alongside a successful authorised control request. Separately check that every former hostname denies access. A deletion receipt, timeout or server error cannot prove revocation. Block reuse and raise one incident if the result is uncertain.

## Hand over CI one job at a time

[Current checks and independent reviews](quality.md) still apply. Keep GitHub Actions responsible for each required check until a trusted replacement can report equivalent evidence for the same merge candidate, reject stale results and resume after failure. Prove the replacement on fixtures and recorded results before switching the required check. Give each job one active owner and a tested way back. Never run two complete pipelines for the same inputs. Other installations can use external CI, managed builds or direct deployment.

## What you can run today

Run this from a clean checkout. It needs Bash, jq and a SHA-256 tool. The test substitutes a local fixture for the release binary and makes no cloud changes.

```sh
bash bootstrap.sh plan --account aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --host deploy.example.org --owner owner@example.org
bash scripts/test-bootstrap.sh
```

Passing these checks demonstrates the launcher handover only. To call the milestone complete, repeat the full sequence with two real releases and the independent recovery path.
