# Promote a verified gateway and roll it back

Use a separate, reviewed Laranja CLI on a trusted operator machine. These commands switch the gateway Worker. They leave the runner CLI, application releases, Access applications, DNS, bucket contents and database schemas alone. Only use this path for reviewed, backwards-compatible updates to the standard gateway with one STORE bucket and one ACCESS_POLICY secret, standard usage and no custom limits, placement or static asset configuration. Verify storage compatibility, checks, review evidence, private preview access and the exact source before approval. A Worker rollback cannot reverse writes to storage.

Use one operator, one private directory per change and exclusive control of the Worker through verification or recovery. A local lock serialises commands in that directory. Cloudflare deployment writes have no conditional generation check here. Freeze dashboard edits, other deployers and secret rotations during the switch. Any other writer could race the final read or invalidate the recovery path. Leave the protected branch stable during approval.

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

The updater checks the remote head, local pair, existing private R2 objects and current preview module. It retains the previous code bundle and asks Cloudflare to upload an inactive version inheriting the exact deployed bindings. It compares the uploaded module with the preview digest and checks the deployment has not moved. Staging again creates another inactive version. Avoid repeated staging. [Cloudflare version retention](https://developers.cloudflare.com/workers/versions-and-deployments/) limits recovery. The backup contains code and binding metadata. Keep the installation configuration and original secrets independently.

## Approve and promote

An independent authorised maintainer must approve the exact plan including its SHA-256, source, artefacts, target, binding compatibility and recovery version. Record the decision separately. The digest identifies the plan. Authentication and separation of duties depend on who controls the operator credential. Never let a proposal supply its own approval. The CLI does not consult the review system or infer approval from CI.

~~~bash
laranja promote-self "$directory" "$approved_digest"
laranja status-self
~~~

Promotion rechecks the approved file, installation, candidate version, preview bytes, branch, lease and current deployment. It switches 100% of traffic and confirms the version, parent and approval message through provider history. A successful result confirms the provider switch only. Check the real public route, anonymous denial, signed-in dashboard, permissions and release history externally. Compare the recovery digest with the retained original gateway. Record the returned deployment ID and checks. Keep the running CLI pinned until separately reviewed.

## Recover independently

If a command loses its response, check status-self and Cloudflare history before acting. Never resubmit a deployment blindly. An unchanged history can mean the previous request is still in flight. Keep the change freeze until Cloudflare confirms the outcome of that attempt. Never retry while the outcome remains uncertain. If the approved version is active but unhealthy, obtain approval to restore its predecessor. Run the following outside the checkout with the same operator directory, account, Worker ID and an independent Workers Scripts credential. Git, R2 downloads, a live preview and a Laranja sign-in are unnecessary.

~~~bash
laranja rollback-self "$directory" "$approved_digest" "$current_deployment_id"
laranja status-self
~~~

Rollback requires the exact deployment, approved version, promotion message and predecessor. It creates a new deployment of the retained version. Repeat the external health and permissions checks. If history differs, the prior version is unavailable, or compatibility is uncertain, stop and use the independent [recovery procedure](self-release.md#the-first-two-releases). Retain the protected plan and backup through the recovery window, then prune them under the installation's retention policy.
