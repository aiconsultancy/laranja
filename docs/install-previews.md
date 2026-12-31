# Install a private preview gateway

Start with a clean Laranja checkout and a new site in your own Cloudflare account. No existing Access application, team grants, bucket or Laranja deployment is required. The default install grants preview access only. [Verified promotion](#enable-verified-promotion) is optional. The [full control plane](bootstrap.md) has no published release yet.

## Prepare the account

Use a Cloudflare zone with a dedicated, unused hostname, R2 enabled, and a Zero Trust team with a working login method. Pick one verified reviewer email. Check for overlapping Access applications, cache rules, DNS records and Worker names before continuing. Use a fresh hostname per site. Existing gateways should follow [the upgrade instructions](team-access.md#upgrade-and-recover) instead.

Use Terraform 1.9 or newer, the pinned Bun, Wrangler 4, jq, curl and Bash. Use scoped operator credentials for Access applications and policies, service tokens, R2, Workers and the target zone's custom domain. Keep them out of the runner. The [Terraform root](../deploy/preview/main.tf) creates two preview service tokens, an Access application with its own policies and a private bucket. Cloudflare usage charges may apply. Terraform state contains **all secrets it creates**, including managed production credentials. Use encrypted, access-controlled storage with locking and backup. Keep state, plans and operator files outside Git. Never run this workflow on a pull request checkout.

Confirm write access for service tokens and Access applications and policies, including when you can already list them. Check bucket lifecycle and Worker custom domain permissions too. A successful plan alone cannot confirm write access. If an apply fails with a 403, preserve the working directory and state, correct the operator permissions and plan again against the same state so Terraform can reuse resources it already created.

Run these blocks in one private Bash session. From a trusted checkout, first run the offline provider tests. Initialising downloads the pinned provider. Use a separate working directory and state for each site.

```bash
set -euo pipefail
umask 077
site="$HOME/.laranja/sites/preview.example.org"
mkdir -p "$site"
cp deploy/preview/{main.tf,.terraform.lock.hcl,access.tftest.hcl} "$site/"
terraform -chdir="$site" init
terraform -chdir="$site" validate
terraform -chdir="$site" test
```

Configure secure state before applying. Set these inputs in the site's private `terraform.tfvars`. Replace every example. Use the slug from your own team domain.

```hcl
account_id     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
host           = "preview.example.org"
team           = "example"
reviewer_email = "reviewer@example.org"
```

## Deploy

Review the plan including hostname and account. Stop if anything existing would be replaced. The application protects both `/p/*` and `/_release`. A separate policy allows the named reviewer to sign in. The generated Worker grants both services preview access and only the runner can publish. With the default settings production starts unassigned. Keep the public root empty until deliberately configuring [verified promotion](#enable-verified-promotion).

```bash
terraform -chdir="$site" apply
terraform -chdir="$site" output -json wrangler > "$site/wrangler.json"
bun install --frozen-lockfile --ignore-scripts
bun run build:cli
bun build src/hosts/gateway.ts --target browser --external 'node:*' --minify --outfile "$site/gateway.mjs"
wrangler deploy --no-bundle --config "$site/wrangler.json"
terraform -chdir="$site" output -json policy | wrangler secret put ACCESS_POLICY --config "$site/wrangler.json"
```

Before sign-in, check in a private window that `/p/`, `/p/identity` and `/p/mcp` require Access. An unauthenticated request to `/_release` must also be challenged or denied. Stop if private content is visible. Keep caching and alternate Worker URLs disabled.

## Enrol the reviewer

Sign in as the invited reviewer at `https://preview.example.org/p/identity`. This route verifies the Access token and reports only the caller's principal and preview permissions. Expect both flags to be false. The first caller never becomes an administrator. Verify the reviewer's identity separately before copying the part **after** `user:` into `reviewer_subject` in the same private inputs file. Never copy their JWT. Apply again and refresh the secret.

```bash
terraform -chdir="$site" apply
terraform -chdir="$site" output -json policy | wrangler secret put ACCESS_POLICY --config "$site/wrangler.json"
```

Check for `read: true`, `publish: false`, then visit `/p/`. An empty list confirms the gateway can read the new store. A 403 after successful login points to the issuer, audience, secret or grant. A 503 calls for checking the STORE binding and private bucket. Validate identity and permissions again after changing the reviewer, and revoke the old user's sessions and grant.

## Create a preview in the dashboard

Sign in at `https://preview.example.org/p/`. You need **Developer** or **Admin** in preview. If **Connect repository** is missing, [enable publishing for the verified reviewer](#enable-dashboard-publishing) first.

1. Choose **Try the example** to preview `aiconsultancy/laranja` at `examples/welcome`. For your own site, enter a public GitHub repository as `owner/repo` or `https://github.com/owner/repo`. Enter the folder containing `index.html`, or leave it blank for the repository root. Choose **Connect repository**.
2. Check the revision and expiry, then choose **Open private preview**. Share that link with people who have preview access to the site. All preview readers can see the repository and folder in the dashboard.
3. Return to `/p/` and expand **Receipt** for the full commit ID and digests. After a push, choose **Create fresh preview** to read the default branch again. If the files are unchanged for the same repository and folder, Laranja reuses the active link and its original expiry. After 24 hours or if the row is gone, enter the repository and folder again.

The gateway reads one pinned commit through GitHub’s public API. It needs no GitHub credentials, build runner or webhook. Only a non-empty `index.html` and optional `styles.css` are served. Use regular UTF-8 files totalling at most 2 MiB. Scripts cannot run. Images, dependencies, symbolic links and Git LFS pointers are unsupported. Keep the folder path within 512 characters and four levels. Choose a static folder outside `.git`, `node_modules` and `dist`, without a package or Wrangler manifest. If GitHub is busy or rate-limited, retry later.

Each import records a [shared preview receipt](automatic-previews.md#find-a-preview) using a generated proposal for the repository and folder. The dashboard looks up the source under `automatic/imports/`, covered by the two-day lifecycle. A missing source record leaves the receipt readable. Importing never changes production or registers release evidence. For automatic updates and release verification against your own approved proposal, [configure a watcher](automatic-previews.md).

### Optional GitHub authentication

If imports regularly hit the [shared GitHub limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), configure one dedicated [fine-grained token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) on the gateway. Choose **Public repositories** with read-only access, no extra permissions and a short expiry. Check the grants yourself. Laranja checks the token format and cannot verify its permissions. Never reuse a development or administrator token. Authenticated requests share the owner's quota. Imports still require a public repository.

First deploy a gateway and retain a separate [updater](gateway-updates.md) supporting `GITHUB_IMPORT_TOKEN`. Check the target installation and use the hidden prompt below. [Changing a Worker secret](https://developers.cloudflare.com/workers/configuration/secrets/) deploys a new version immediately. Keep the token out of configuration files, Terraform, client arguments and logs.

```bash
wrangler secret put GITHUB_IMPORT_TOKEN --config "$site/wrangler.json"
```

Verify the serving version and try the example. Rotate with the same command before expiry. A bad credential blocks imports without an anonymous retry. To resume anonymous reads, use `wrangler secret delete GITHUB_IMPORT_TOKEN --config "$site/wrangler.json"`, verify again and revoke the unused token on GitHub.

### Enable dashboard publishing

The Terraform installer enrols a human as preview Viewer, including when that person is a production operator. Publishing grants permission to create previews and record receipts through the API as well as the dashboard. Keep the default for people who only need to review.

For a Terraform-managed site, [enrol the reviewer](#enrol-the-reviewer) first. In the private provisioning session, set `subject` to the independently verified `reviewer_subject` without `user:`. The following filter checks that exact membership and adds a separate preview-only team for that person. It leaves service identities and production grants unchanged. Use the complete reviewed policy for your site if it has other custom grants, since each secret update replaces the whole policy.

```bash
set -eo pipefail
subject='verified-reviewer-subject'
policy=$(terraform -chdir="$site" output -json policy |
  jq -ce --arg principal "user:$subject" '
    select(any(.members[]; .principal == $principal))
    | select(all(.grants[], .members[]; .team != "dashboard-publishers"))
    | .members += [{principal: $principal, team: "dashboard-publishers"}]
    | .grants += [{team: "dashboard-publishers", preview: "Developer", production: null}]
  ')
printf '%s' "$policy" | wrangler secret put ACCESS_POLICY --config "$site/wrangler.json"
unset policy
```

Confirm `read: true` and `publish: true` at `/p/identity` and check that the reader service still has `publish: false`. Apply this filter again on each policy refresh that should retain publishing. To revoke the additional grant, refresh from the unmodified Terraform policy and verify `publish: false`.

## Connect the runner and agent

In the trusted provisioning environment, pipe each output directly to its own secret manager input. **Never print the JSON**. Replace the illustrative import commands below with your secret store's commands. Each object supplies LARANJA_ORIGIN, LARANJA_CLIENT_ID and LARANJA_CLIENT_SECRET. Keep identities separate. Monitor the token_expiry output. Rotate before the 90-day expiry and refresh the Worker policy and client secrets together.

```bash
terraform -chdir="$site" output -json credentials | jq -ce '.runner' | import_runner_secrets
terraform -chdir="$site" output -json credentials | jq -ce '.reader' | import_reader_secrets
```

Use the runner identity for [watch](automatic-previews.md). Use the reader to [list previews over MCP](automatic-previews.md#find-a-preview). For [imports](automatic-previews.md#import-a-public-site), provision a separate agent identity with preview Developer access. The default installer does not create that additional identity. Manage its Access application rule and team membership in your private installation configuration. A refresh from the default Terraform policy replaces manual grants. Check the runner's identity has read and publish, and the reader has read only. Confirm a synthetic push appears on both surfaces. A ticket is private to the site's preview readers, so separate sites with different trust requirements.

To pause, stop the watcher and revoke the corresponding Access service token. Keep the bucket and state. Lifecycle rules remove tickets and reservations after two days. The assets prefix is retained for release integrity and rollback. Monitor storage usage. Remove the Worker route before retiring its Access protections. Terraform protects the bucket against routine destruction. Delete stored data only after reviewing retention requirements.

## Enable verified promotion

Leave this off for a preview-only site. To let a trusted verifier register evidence and a different operator promote or roll back, first complete [the gateway upgrade and release freeze](cloud-preview.md#ship-a-change) if upgrading an existing deployment. Use this option only when Terraform owns the site's complete policy. Refreshing the secret replaces any manual grants. The policy and credential outputs are separate for delivery, but anyone with Terraform state access can obtain **both release identities** in the default configuration. Restrict state and provisioning access accordingly.

Start with a working preview-only installation. Keep production writes frozen and use the trusted checkout. Rebuild and deploy the gateway, then use the existing reader identity to check the release contract before granting production access. The new gateway rejects a key-only promotion as malformed (400). The older gateway would accept that format and then deny the reader (403). The synthetic key below has no live target. If the check fails, stop and confirm the gateway version, hostname and reader access.

```bash
bun build src/hosts/gateway.ts --target browser --external 'node:*' --minify --outfile "$site/gateway.mjs"
wrangler deploy --no-bundle --config "$site/wrangler.json"
origin=$(terraform -chdir="$site" output -json credentials | jq -er '.reader.LARANJA_ORIGIN')
code=$(terraform -chdir="$site" output -json credentials |
  jq -er '.reader | "CF-Access-Client-Id: \(.LARANJA_CLIENT_ID)\nCF-Access-Client-Secret: \(.LARANJA_CLIENT_SECRET)"' |
  curl -sS -H @- -H 'Content-Type: application/json' -H 'X-Laranja-Command: 1' \
    --data '{"action":"promote","key":"00000000000000000000000000000000","generation":0}' \
    -o /dev/null -w '%{http_code}' "$origin/_release")
test "$code" = 400
```

1. In the site's private `terraform.tfvars`, set `enable_verified_promotion = true`. Keep the same protected state, hostname, reviewer subject and account. Use the current Terraform files and production-capable gateway from the same trusted release.
2. Run `terraform -chdir="$site" plan`. For an existing default installation expect two additional service tokens and an Access application policy update. Stop on unexpected replacement or destruction. Apply the reviewed changes, then refresh the Worker policy from the same state.

```bash
terraform -chdir="$site" apply
terraform -chdir="$site" output -json policy | wrangler secret put ACCESS_POLICY --config "$site/wrangler.json"
```

3. Deliver the two new sensitive outputs to separate secret stores. Replace these example import commands with your own. Never send either credential to a build job, the preview runner or the reviewer. The original `credentials` output still contains only the runner and reader.

```bash
terraform -chdir="$site" output -json verifier_credentials | import_verifier_secrets
terraform -chdir="$site" output -json operator_credentials | import_operator_secrets
```

4. Verify each identity through `/p/identity`. Both should report preview read access and no publishing access. The verifier can read release status and register evidence from a trusted checkout. Only the operator can promote and roll back. The identity endpoint cannot establish those release permissions. On a disposable site with synthetic content, follow [the release procedure](cloud-preview.md#ship-a-change). Check that the operator is denied registration and the verifier is denied promotion with otherwise valid arguments. Confirm the generation stays unchanged on denial before promoting as the operator. Rotate each service token before its 90-day expiry.

## Use an independently managed verifier

For [signed handover](../engineering/coordinator/README.md#handover-approval), the verifier must control its own credentials. Before enabling verified promotion, have the independent service create a fresh, dedicated Access service token in the same account under separate administration. Record its token UUID and client ID in the protected site configuration. The service keeps the secret throughout.

Separate the installer from both release actors. The installer holds the Cloudflare provisioning API credential and protected Terraform state. Deliver only the operator client credentials to the operator. The installer remains trusted. Keep service token management, Access policy writes and Worker deployment rights away from both release actors. Remove temporary provisioning access and verify that neither actor can issue or rotate the other’s token. If one administrator can still act as both, keep approval closed.

```hcl
enable_verified_promotion = true
external_verifier = {
  id        = "12345678-1234-1234-1234-123456789abc"
  client_id = "example.access"
}
```

Follow the promotion steps above with one new managed token, the operator. Skip the verifier secret export. Stop on any plan creating a verifier token. Before installing a promotion policy, require its sole verifier to match the independently supplied client ID. Terraform reads the external token metadata and checks the ID pair, enabled status and expiry at plan time. Recheck before dispatch. Confirm the Access policy and the sole verifier grant against the independent service’s authenticated identity. Verify the operator cannot retrieve or rotate its credential, change the verifier service or approve the order. Check role history and prior state backups separately. A matching ID pair cannot establish custody. Never reuse a formerly managed token.

Freeze writes and close all handover channels before changing identities. Preserve the journal and recovery records. If a signed operation is pending or depends on the previous grants, reconcile it before changing policy. To switch from managed credentials, complete both shutdown stages below first. Never apply a plan that deletes a still-attached token. Review the new identities and regenerate any unsigned orders before reopening access.

### Shut down an external verifier

Use the [shutdown procedure](#disable-verified-promotion) with these changes. The two-token state and deletion checks there apply only to installer-managed tokens.

1. Freeze writes, close the channels, revoke coordinator grants and remove both release roles from the Worker as below. If the verifier is unavailable, proceed with revocation immediately. Check the operator denials and reader access. Record the missing verifier check.
2. An expired or missing verifier can block every apply while promotion is on. Skip the separate observer retirement apply. In stage 1 keep `external_verifier`, disable promotion and set `retain_release_tokens = true`. In that same apply, if observation was enabled, disable it and set `retain_observer_token = true`. If runner updates were enabled, stop the controller, disable updates and set `retain_controller_token = true`. Use retention flags only for installed tokens. Keep the operator and any retained observer and controller in managed state. Refresh the Worker with the resulting preview-only policy. Read back the applied Access application and confirm all detached token UUIDs are absent. Independently verify the policy supplied to the deployed Worker version omits both principals and release grants. Retain the deployment receipt. Stop on any unexpected access.
3. Clear `external_verifier` when setting `retain_release_tokens = false` in stage 2. Clear any observer and controller retention flags at the same time. Expect deletion of the operator and any explicitly retained observer and controller. Verify those tokens are gone. Confirm retirement of the external token separately with the custodian or authoritative provider records. If the old client is unavailable, require independent confirmation of revocation across Access, the Worker and coordinator before resuming writes. A missing reply proves nothing.

Never remove the setting while promotion is enabled, which would create a managed replacement.

## Give the coordinator an independent observer

On a site with verified promotion enabled, set `enable_coordinator_observer = true` in the protected installer directory. Review the Terraform plan before applying. Expect one new service token and an in-place addition to the site's Access service policy. Stop if the application audience, existing identities, gateway policy or bucket would change. Leave the option off for preview-only installations.

Deliver the sensitive `observer_credentials` output directly to the independent observer's secret store. Keep it separate from the runner, verifier and operator. Never print it in CI. The observer can authenticate to Access and has no team grants. In the coordinator's CONTROL rules, set `observer` to `service:<client_id>` and give that principal exactly one future expiry in Unix milliseconds bounded by the token lifetime. Extract just the principal with `terraform -chdir="$site" output -json observer_credentials | jq -er '"service:" + .LARANJA_CLIENT_ID'`. On rotation, update the principal and expiry together. Exclude it from delegations, runner and verifier assignments. Check that release status is denied. [Verify observation separately](../engineering/coordinator/README.md#independent-production-observation) before relying on health. Provisioning a token alone does not establish health or transfer release ownership.

When retiring the observer, follow both steps even if verified promotion stays enabled. Revoke the observer in CONTROL first. Set `enable_coordinator_observer = false` and `retain_observer_token = true` together and apply the reviewed detachment. From the observer host, verify the old identity can no longer reach this application. Check the reader still works. Other applications that accept any account service token could still admit a detached identity. Then clear `retain_observer_token` and apply the deletion. Avoid re-enabling with a retained token, which would restore the same identity.

## Disable verified promotion

[Retire the observer](#give-the-coordinator-an-independent-observer) first if enabled.

Stop release clients. While Terraform still has both release identities, refresh the live policy without them. Keep the existing protected shell settings, including `set -euo pipefail`.

```bash
terraform -chdir="$site" output -json policy |
  jq -ce 'del(.verifiers)
    | .members |= map(select(.team != "verifier" and .team != "operator"))
    | .grants |= map(select(.team != "verifier" and .team != "operator"))' |
  wrangler secret put ACCESS_POLICY --config "$site/wrangler.json"
```

Keep writes frozen throughout. Allow in-flight requests to finish. Check `laranja status` with each release identity repeatedly while the reader can still run `laranja previews`. As a local check, require ten consecutive pairs of explicit denials at least a second apart from each release client network. Restart the count on any unexpected response. We observed a successful read after both clients had already seen a denial. One location cannot prove global propagation. A network failure does not establish revocation.

Cloudflare rejects deleting tokens still referenced by an Access policy (12139). Terraform can schedule deletion first. Use two reviewed applies with the updated module in the same site directory and the original state. If a direct disable already failed with 12139, verify both tokens still exist in state and in Access before continuing. Stop on missing tokens, unexpected changes or replacements.

1. In `terraform.tfvars` set `enable_verified_promotion = false` and `retain_release_tokens = true`. Review the plan. Expect only an in-place Access policy update and output changes. Apply it, then refresh the secret from the preview-only policy as shown below. This intermediate setting retains both tokens in state and removes them from Access, Worker grants and credential outputs. Complete deletion promptly. Until then, these tokens could still work with unrelated applications that accept any valid account token. Use it only during shutdown. On a fresh site it would create two unused tokens.
2. Check both old clients are denied and the reader still works. Set `retain_release_tokens = false`, keeping promotion disabled. Repeat the commands below. Expect only the two release tokens to be destroyed and their expiry entries removed. If interrupted after detachment, keep promotion disabled and complete deletion before re-enabling. Re-enabling early would restore the old identities.

```bash
# Review the interactive plan before confirming each stage.
terraform -chdir="$site" apply
terraform -chdir="$site" output -json policy | wrangler secret put ACCESS_POLICY --config "$site/wrangler.json"
```

After stage 2, confirm neither token remains in Access. Check explicit denial with the old credentials, then remove them from clients. Verify preview access and the live site. Terraform alone does not update the Worker secret. Stored releases and evidence survive. Re-enabling after deletion creates fresh identities.

## Diagnose a new hostname

When switching gateway versions, [check the serving version](gateway-updates.md#check-which-version-is-serving-requests) before using new routes. A brief 404 can mean a request reached the previous version. Check the exact path and existing receipts before attempting another import.

Check DNS resolution from the runner first. A cached negative answer can persist after the record appears. For an HTTP 500, retain the UTC time, path without private keys, Cloudflare Ray ID and error code. Correlate with Worker traces without saving credentials. We observed `error code: 1104` shortly after deployment on a route with no storage or authentication work and no matching invocation in the tail. A missing trace alone cannot identify the cause.

The CLI repeats a gateway read at most twice, 250 ms apart, for HTTP 500 with that exact trimmed body. This covers receipt listing, status, automatic lookup and file checks within the existing command timeout. This rule never repeats a write. After an uncertain promotion or rollback, check status and served bytes before deciding what to do.

## Enable dashboard releases for one reviewer

Deploy the updated gateway first. With verified promotion enabled, set `release_operator_subject` in the private Terraform inputs to the exact verified `reviewer_subject`. Review the plan, apply it and refresh the Worker policy as above. This grants the human production Admin and preview Viewer, including CLI access to those same operations. The reader service stays read-only. The verifier remains separate. Leave the input unset for a read-only reviewer.

Remove the operator input and refresh the Worker policy to revoke this grant. Do this before changing reviewers or disabling promotion. A retained matching input would grant authority again on re-enable. Allow for propagation and revoke Access sessions when removing access.

Visit `/p/` in a modern browser. Production shows the generation and artefact digests. Open a preview and check the outcome. After an independent verifier [registers evidence](cloud-preview.md#ship-a-change), refresh and choose **Promote**. Compare the full candidate revision, digest and evidence ID with the trusted handover before confirming. **In production** means matching bytes, even if another revision built them. Choose **Roll back** to review and restore the previous verified artefact once. After a change, check the new generation and open the live page. On an uncertain result, check status before retrying.

Registration now indexes the latest proof for a receipt and generation under `automatic/offers/`, covered by the existing two-day lifecycle. Repeat verification for pre-upgrade previews or a changed generation. The pointer only helps discovery. The gateway rechecks the immutable proof and all release conditions on submission. A failed index write can leave a valid proof without a dashboard action. Repeat registration after checking status. The dashboard accepts only same-origin browser forms with Origin and Fetch Metadata headers. CLI clients continue using the JSON command endpoint.
