# Install a private preview gateway

Start with a clean Laranja checkout and a new site in your own Cloudflare account. No existing Access application, team grants, bucket or Laranja deployment is required. This installs the preview gateway only. The [full control plane](bootstrap.md) has no published release yet.

## Prepare the account

Use a Cloudflare zone with a dedicated, unused hostname, R2 enabled, and a Zero Trust team with a working login method. Pick one verified reviewer email. Check for overlapping Access applications, cache rules, DNS records and Worker names before continuing. Use a fresh hostname per site. Existing gateways should follow [the upgrade instructions](team-access.md#upgrade-and-recover) instead.

Use Terraform 1.9 or newer, the pinned Bun, Wrangler 4, jq and Bash. Use scoped operator credentials for Access applications and policies, service tokens, R2, Workers and the target zone's custom domain. Keep them out of the runner. The [Terraform root](../deploy/preview/main.tf) creates two service tokens, an Access application with its own policies and a private bucket. Cloudflare usage charges may apply. Terraform state contains **both service secrets**. Use encrypted, access-controlled storage with locking and backup. Keep state, plans and operator files outside Git. Never run this workflow on a pull request checkout.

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

Review the plan including hostname and account. Stop if anything existing would be replaced. The application protects both `/p/*` and `/_release`. A separate policy allows the named reviewer to sign in. The generated Worker grants both services preview access and only the runner can publish. Production starts unassigned. Keep the public root empty until deliberately configuring [production roles](team-access.md).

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

## Connect the runner and agent

In the trusted provisioning environment, pipe each output directly to its own secret manager input. **Never print the JSON**. Replace the illustrative import commands below with your secret store's commands. Each object supplies LARANJA_ORIGIN, LARANJA_CLIENT_ID and LARANJA_CLIENT_SECRET. Keep identities separate. Monitor the token_expiry output. Rotate before the 90-day expiry and refresh the Worker policy and client secrets together.

```bash
terraform -chdir="$site" output -json credentials | jq -ce '.runner' | import_runner_secrets
terraform -chdir="$site" output -json credentials | jq -ce '.reader' | import_reader_secrets
```

Use the runner identity for [watch](automatic-previews.md). Use the reader for [MCP](automatic-previews.md#find-a-preview). Check the runner's identity has read and publish, and the reader has read only. Confirm a synthetic push appears on both surfaces. A ticket is private to the site's preview readers, so separate sites with different trust requirements.

To pause, stop the watcher and revoke the corresponding Access service token. Keep the bucket and state. Lifecycle rules remove tickets and reservations after two days. The assets prefix is retained for release integrity and rollback. Monitor storage usage. Remove the Worker route before retiring its Access protections. Terraform protects the bucket against routine destruction. Delete stored data only after reviewing retention requirements.
