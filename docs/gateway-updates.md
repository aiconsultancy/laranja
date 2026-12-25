# Promote a verified gateway and roll it back

Use a separate, reviewed Laranja CLI on a trusted operator machine. These commands switch the gateway Worker. They leave the runner CLI, application releases, Access applications, DNS, bucket contents and database schemas alone. Only use this path for reviewed, backwards-compatible updates to the standard gateway with one STORE bucket, one ACCESS_POLICY secret, an optional [GITHUB_IMPORT_TOKEN secret](install-previews.md#optional-github-authentication), an optional [Cloudflare version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/) called CF_VERSION_METADATA, standard usage and no custom limits, placement or static asset configuration. Verify storage compatibility, checks, review evidence, private preview access and the exact source before approval. A Worker rollback cannot reverse writes to storage.

A gateway that already uses the [environment coordinator](platform-evidence.md) must also have an external `ENVIRONMENTS` Durable Object namespace for `TrustedHost` and a plain-text `ENVIRONMENT_SCOPE`. A fenced handover can add a plain-text positive integer `ENVIRONMENT_EPOCH`. Staging inherits these bindings from the exact previous version. The updater checks the namespace, scope and epoch again at promotion. Missing members, changed targets and partial configurations block the update. This path cannot add or remove a coordinator.

Use one operator, one private directory per change and exclusive control of the Worker through verification or recovery. A local lock serialises commands in that directory. Cloudflare deployment writes have no conditional generation check here. Freeze dashboard edits, other deployers and secret rotations during the switch. Any other writer could race the final read or invalidate the recovery path. Leave the protected branch stable during approval.

## Upgrade a site with hosted Changes

Keep one release writer. The [selected site rehearsal](../engineering/coordinator/README.md#selected-site-delivery) uses a dedicated test store. It has no production authority. The [writer handover](dependency-transition.md#rehearse-handover) exercises an unscoped installation. Keep the gateway in charge until that handover and recovery have been proved for the scoped site.

Do not use a rolling update for the first switch to [selected release evidence](hosted-changes.md#promote-the-selected-site) on an existing site. Pause registration and production writes. Wait for policy propagation, drain requests and back up the store and policy. Retire any writer that skips selection checks and any reader that rejects the new proofs. Rehearse restoring the installation with a build that enforces selection. Verify saved offers without a selection fail, then register fresh evidence before reopening production writes. Keep the scope enabled.

## Stage without switching traffic

Set CLOUDFLARE_ACCOUNT_ID, LARANJA_WORKER_ID (the existing gateway's 32-character Worker ID), LARANJA_BUILD_BUCKET and a securely supplied CLOUDFLARE_API_TOKEN. Staging needs Worker scripts read/write, build object read and bucket domain reads. The operator credential can replace the gateway. Never put it in a proposal, candidate or application binding. Keep a separate recovery credential available without signing into Laranja.

In a trusted Git clone with the correct origin, create an empty 0700 directory outside the clone. Copy these files through an authenticated channel from the [protected runner](managed-successors.md). Take only these files and keep them private.

- The ready lease.json from the runner state. Check its branch, account, preview, head, fingerprint and expiry against the intended project.
- From the runner's ~/.laranja-self-v1 directory, the matching fingerprint.json and the module and CLI named by their respective digest with .mjs and .cli extensions. Preserve the executable bit on the CLI. Never run the candidate CLI as the updater.

~~~bash
laranja status-self
laranja stage-self "$directory" > "$directory/staged"
jq . "$directory/staged"
~~~

The updater checks the remote head, local pair, existing private R2 objects and current preview module. It retains the previous code bundle and asks Cloudflare to upload an inactive version inheriting the deployed STORE and ACCESS_POLICY bindings. When present, GITHUB_IMPORT_TOKEN is inherited from the same previous version. Staging and promotion reject a change in its presence. Older updaters reject the extra secret, so retain a compatible updater before enabling it. Rollback restores the selected version’s bindings. Check token validity again after recovery. New uploads also declare CF_VERSION_METADATA and check that Cloudflare returned it. Keep a reviewed updater with version metadata support for staging, promotion and recovery. The updater compares the uploaded module with the preview digest and checks the deployment has not moved. Staging again creates another inactive version. Avoid repeated staging. [Cloudflare version retention](https://developers.cloudflare.com/workers/versions-and-deployments/) limits recovery. The backup contains code and binding metadata. Keep the installation configuration and original secrets independently.

## Approve and promote

An independent authorised maintainer must approve the exact plan including its SHA-256, source, artefacts, target, binding compatibility and recovery version. Record the decision separately. The digest identifies the plan. Authentication and separation of duties depend on who controls the operator credential. Never let a proposal supply its own approval. The CLI does not consult the review system or infer approval from CI.

For a **coordinated gateway only**, [prepare the private evidence](platform-evidence.md#prepare-a-gateway-check) and obtain the independent decision first. Check that `LARANJA_ORIGIN` is the approved production gateway. For this single `promote-self` process supply both its Cloudflare API token and a direct human administrator’s `LARANJA_ACCESS_JWT`. Leave `LARANJA_CLIENT_ID` and `LARANJA_CLIENT_SECRET` unset. Use a trusted operator environment that can hold both credentials. If that is unavailable, stop before promotion.

The updater sends only the Access cookie and the gateway plan reference to `POST /p/platform`. Only the Cloudflare client receives the API bearer token. A refusal, missing response or different approval stops the switch. The updater then checks the live deployment and lease again. An installation without coordinator bindings still uses the original Cloudflare-only procedure. Keep the observer in its own Access shell and keep recovery independent.

~~~bash
laranja promote-self "$directory" "$approved_digest"
laranja status-self
~~~

Promotion rechecks the approved file, installation, candidate version, preview bytes, branch, lease and current deployment. It switches 100% of traffic and confirms the version, parent and approval message through provider history. A successful result confirms the provider switch only. Check the real public route, anonymous denial, signed-in dashboard, permissions and release history externally. Compare the recovery digest with the retained original gateway. Record the returned deployment ID and checks. Keep the running CLI pinned until separately reviewed.

## Check which version is serving requests

Cloudflare can report a completed deployment while some requests still reach the previous version. A route added by the new version may briefly return 404. Keep writes paused during verification. Check the provider history first and use the exact Worker version UUID returned by the confirmed switch. Never take the expected version from the route being tested.

Run this read-only check from a separate shell with [Access credentials](team-access.md#use-it) and the configured production `LARANJA_ORIGIN`. The caller needs preview read and production status permissions. The installer’s verifier qualifies when verified promotion is enabled. Keep the Cloudflare operator token out of this shell.

~~~bash
laranja verify-self "$EXPECTED_VERSION"
~~~

The CLI reads `GET /p/gateway-version` with caching and redirects disabled. The gateway returns only its runtime version ID. Five consecutive matches over at least five seconds produce a JSON observation for this origin and client location. A stale version, HTTP 404 or HTTP 500 with Cloudflare error 1104 resets the count. The check stops after 16 attempts or 25 seconds. An Access denial, redirect or malformed reply stops it immediately.

Repeat from critical client networks. A local observation cannot establish global propagation, authorise a release or replace the sign-in and application checks. A failed observation leaves traffic untouched. Check `status-self`, the target hostname, permissions and the binding before repeating the read. Never repeat a promotion or rollback to retry verification.

Existing plans and recovery targets without metadata remain valid. A gateway without the route returns 404 and a missing or invalid binding returns 503. For these versions use provider history and the external checks above. Record time, method, path without private keys, response status and Ray ID when investigating mixed responses.

## Recover independently

If a command loses its response, check status-self and Cloudflare history before acting. Never resubmit a deployment blindly. An unchanged history can mean the previous request is still in flight. Keep the change freeze until Cloudflare confirms the outcome of that attempt. Never retry while the outcome remains uncertain. If the approved version is active but unhealthy, obtain approval to restore its predecessor. Run the following outside the checkout with the same operator directory, account, Worker ID and an independent Workers Scripts credential. Git, R2 downloads, a live preview and a Laranja sign-in are unnecessary.

~~~bash
laranja rollback-self "$directory" "$approved_digest" "$current_deployment_id"
laranja status-self
~~~

Rollback requires the exact deployment, approved version, promotion message and predecessor. It creates a new deployment of the retained version. Repeat the external health and permissions checks. If history differs, the prior version is unavailable, or compatibility is uncertain, stop and use the independent [recovery procedure](self-release.md#the-first-two-releases). Retain the protected plan and backup through the recovery window, then prune them under the installation's retention policy.
