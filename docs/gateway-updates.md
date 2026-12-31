# Promote a verified gateway and roll it back

Use a separate, reviewed Laranja CLI on a trusted operator machine. These commands switch the gateway Worker. They leave the runner CLI, application releases, Access applications, DNS, bucket contents and database schemas alone. Only use this path for reviewed, backwards-compatible updates to the standard gateway with one STORE bucket, one ACCESS_POLICY secret, an optional [GITHUB_IMPORT_TOKEN secret](install-previews.md#optional-github-authentication), an optional [Cloudflare version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/) called CF_VERSION_METADATA, standard usage and no custom limits, placement or static asset configuration. Verify storage compatibility, checks, review evidence, private preview access and the exact source before approval. A Worker rollback cannot reverse writes to storage.

A gateway that already uses the [environment coordinator](platform-evidence.md) must also have an external `ENVIRONMENTS` Durable Object namespace for `TrustedHost` and a plain-text `ENVIRONMENT_SCOPE`. Staging inherits these bindings from the exact previous version. The updater checks the namespace and scope again at promotion. Missing members, changed targets and partial configurations block the update. This path cannot add or remove a coordinator.

Use one operator, one private directory per change and exclusive control of the Worker through verification or recovery. A local lock serialises changes in that directory. Cloudflare deployment writes have no conditional generation check here. Freeze dashboard edits, other deployers and secret rotations during the switch. Any other writer could race the final read or invalidate the recovery path. Leave the protected branch stable during approval.

## Upgrade a site with hosted Changes

Keep one release writer. The [selected site rehearsal](../engineering/coordinator/README.md#selected-site-delivery) uses a dedicated test store. It has no production authority. To put a site under the coordinator, [start a new environment](../engineering/coordinator/README.md#start-an-environment) with its own gateway and store.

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

For a **coordinated gateway only**, [prepare the private evidence](platform-evidence.md#prepare-a-gateway-check) and obtain the independent decision first. Check that `LARANJA_ORIGIN` is the approved production gateway. For this single `promote-self` process supply its Cloudflare API token and the Access credentials of one direct production Admin. A person sets `LARANJA_ACCESS_JWT`. An agent sets its own `LARANJA_CLIENT_ID` and `LARANJA_CLIENT_SECRET`. Setting both is refused. That identity also needs preview access from the same grant, and the policy must name a runner and set `changeScope` to this production project. It cannot be the nominated delegate for the operation. Use a trusted operator environment that can hold both credentials. If that is unavailable, stop before promotion.

Use a different identity from the one that approved the plan. The approval record does not name its approver, so Laranja cannot check this. Give the promoter no write access to CONTROL. The gateway and coordinator already running make this decision. Versions from before agents could promote still refuse them, so a person promotes the first update to a version that accepts agents.

The updater sends only that Access identity and the gateway plan reference to `POST /p/platform`. Only the Cloudflare client receives the API bearer token. A refusal, missing response or different approval stops the switch. The updater then checks the live deployment and lease again. An installation without coordinator bindings still uses the original Cloudflare-only procedure. Keep the observer in its own Access shell and keep recovery independent.

~~~bash
laranja promote-self "$directory" "$approved_digest"
laranja status-self
~~~

Promotion rechecks the approved file, installation, both versions and their bindings, preview bytes, branch, lease and current deployment. It switches 100% of traffic and confirms the version, parent and approval message through provider history. A successful result confirms the provider switch only. Check the real public route, anonymous denial, signed-in dashboard, permissions and release history externally. Compare the recovery digest with the retained original gateway. Record the returned deployment ID and checks. Keep the running CLI pinned until separately reviewed.

## Check which version is serving requests

Cloudflare can report a completed deployment while some requests still reach the previous version. A route added by the new version may briefly return 404. Keep writes paused during verification. Check the provider history first and use the exact Worker version UUID returned by the confirmed switch. Never take the expected version from the route being tested.

Run this read-only check from a separate shell with [Access credentials](team-access.md#use-it) and the configured production `LARANJA_ORIGIN`. The caller needs preview read and production status permissions. The installer’s verifier qualifies when verified promotion is enabled. Keep the Cloudflare operator token out of this shell.

~~~bash
laranja verify-self "$EXPECTED_VERSION"
~~~

The CLI reads `GET /p/gateway-version` with caching and redirects disabled. The gateway returns only its runtime version ID. Five consecutive matches over at least five seconds produce a JSON observation for this origin and client location. A stale version, HTTP 404 or HTTP 500 with Cloudflare error 1104 resets the count. The check stops after 16 attempts or 25 seconds. An Access denial, redirect or malformed reply stops it immediately.

Repeat from critical client networks. A local observation cannot establish global propagation, authorise a release or replace the sign-in and application checks. A failed observation leaves traffic untouched. Check `status-self`, the target hostname, permissions and the binding before repeating the read. Never repeat a promotion or rollback to retry verification.

Existing plans and recovery targets without metadata remain valid. A gateway without the route returns 404 and a missing or invalid binding returns 503. For these versions use provider history and the external checks above. Record time, method, path without private keys, response status and Ray ID when investigating mixed responses.

## Verify the gateway and owner sign-in independently

Run this check from a trusted checkout outside the installation being recovered. Use the approved production hostname and Access issuer, the expected Worker version from the confirmed switch, the approved module digest and the owner’s configured `user:` principal. Keep the report with the release or recovery receipt. The result describes one check from your location. Use [the serving version check](#check-which-version-is-serving-requests) for propagation across requests and client networks.

### Prepare the version and verifier inputs

In a separate provider shell, use your existing Cloudflare access to fetch the exact Worker version. Use the same `GET /client/v4/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules` request as the independent updater. Extract `.result` from the successful response and save it to a private file. The export can be up to 16 MiB and must contain one `gateway.mjs` module. [Independent updater](../src/hosts/self-update.ts)

Prepare a separate shell with the installation’s existing read-only verifier credentials in `LARANJA_CLIENT_ID` and `LARANJA_CLIENT_SECRET`. Verify the target arguments and local file paths before starting the browser check.

### Record a fresh owner sign-in

The owner opens a fresh browser session, opens the Network panel and navigates to `/p/identity` on the intended gateway. Sign in through the configured Access application using the owner’s own account. On the final successful `GET /p/identity` response, read `principal` and `read` from the JSON body and `X-Laranja-Gateway-Version` from the response headers. Record that header’s value as `servedVersion`. Take all three values from that same response. If the header is absent, omit `servedVersion` and report unknown. If the rollout is still propagating, repeat the fresh browser check after it settles. If the recovery revision has no version header, retain the origin-level sign-in evidence alongside provider verification. The version-specific sign-in check remains unknown. Repeating the request cannot establish the missing fact.

Write only the fields below to a private observation file. Set `observedAt` to the current UTC Unix time in milliseconds. This example uses a synthetic installation.

```json
{
  "origin": "https://deploy.example.org",
  "servedVersion": "a0a00000-0000-4000-8000-000000000001",
  "observedAt": 1798286400000,
  "kind": "identity",
  "principal": "user:example-owner",
  "read": true
}
```

When sign-in is refused, use `origin` and `observedAt` with the applicable evidence fields below. A login redirect, unexplained 403 or interrupted browser session leaves the owner check unknown. Keep the owner’s sign-in in their browser.

A refusal without a served version establishes an incident at the origin. During propagation, check the exact serving revision independently before attributing the incident to a release or considering rollback. The report fingerprint identifies the intended target.

| Confirmed refusal | Additional observation fields | Independent recovery path |
| --- | --- | --- |
| Access rejected the owner at the configured issuer | `"kind": "access-denied"` and the observed `issuer` | Use the independent Access administrator to verify the identity provider and restore the known-good Access application or policy. |
| Access admitted the request and a Worker request log confirms `/p/identity` returned 401 or 403 | `"kind": "gateway-denied"` and the HTTP `status` | Use the independent Cloudflare operator to check the gateway’s issuer, audience and policy. Restore the known-good gateway policy or recover the prior Worker if the release caused the refusal. |
| Gateway returned the owner identity with `read: false` | Record the `identity` observation shown above with `"read": false` | Check the owner’s membership and preview grant in the gateway policy. Restore the known-good restricted policy independently. |

For gateway recovery, follow the operator procedures for the restricted policy and compatible retained version. [Access and gateway policy](team-access.md#upgrade-and-recover), [Worker recovery](#recover-independently)

### Check the live gateway

Run the probe with pinned Bun immediately after recording the owner observation. These example identifiers are synthetic.

```sh
work=/absolute/path/to/private/check-directory
bun --no-env-file tools/owner-access-probe.ts \
  --origin=https://deploy.example.org \
  --issuer=https://team-example.cloudflareaccess.com \
  --owner=user:example-owner \
  --version=a0a00000-0000-4000-8000-000000000001 \
  --digest=0000000000000000000000000000000000000000000000000000000000000000 \
  --bundle="$work/worker-version.json" \
  --owner-observation="$work/owner-observation.json"
```

Use absolute local file paths. Supply an owner observation from the preceding five minutes. For recovery, also supply `--owner-after="$owner_after"` using the [confirmed recovery checkpoint](#reconcile-a-lost-rollback-reply). This rejects observations from the previous deployment even when the same Worker version has returned. Keep the provider export and the owner observation private. The probe reads verifier credentials from the environment, sends them only to the configured origin’s `/p/gateway-version` endpoint, and stops at any redirect. The report contains a timestamp, verdicts, fixed reason codes and HTTP statuses. It identifies the owner check as a manual browser observation. `targetFingerprint` is the SHA-256 of the UTF-8 origin, issuer, owner principal, expected Worker version and approved module digest, joined by newlines without a final newline. Recompute the fingerprint using those trusted inputs and confirm it matches the report’s `targetFingerprint`. After rollback, use the receipt’s `version` and the approved staged plan’s `plan.recoveryDigest`. The receipt’s `approval` identifies the approved plan file.

| Check | Evidence for a pass |
| --- | --- |
| Public HTTP | A successful anonymous response from `/`. |
| Protected route | Anonymous `/p/identity` returns a refusal or redirects to the configured Access login. |
| Served version | `/p/gateway-version` reports the exact expected Worker version. |
| Module digest | The provider export for that served version contains module bytes matching the approved SHA-256 digest. |
| Owner sign-in | The same browser response identifies the configured owner with preview read access and reports the expected Worker version. |

A different serving version, mismatched digest, public access to the identity route or a refused owner sign-in yields a failure. Missing input, lost connectivity and an unconfirmed version yield unknown for the affected check. A healthy public response can appear alongside a failed owner sign-in. The digest check links the Worker’s reported runtime version to independently exported provider bytes.

Exit `0` with `passed` means all checks passed. Exit `1` with `failed` means at least one check observed a failure. Exit `2` means evidence was incomplete or the input was rejected. An exit without an advisory JSON report is inconclusive. Keep reports together with the exact release and recovery receipts. For the recovery drill, record the failed owner sign-in while public HTTP is healthy, restore access through [the independent operator path](#recover-independently), and repeat the fresh owner sign-in and gateway check.

## Recover independently

If a command loses its response, check status-self and Cloudflare history before acting. Never resubmit a deployment blindly. An unchanged history can mean the previous request is still in flight. Keep the change freeze until Cloudflare confirms the outcome of that attempt. Never retry while the outcome remains uncertain. If the approved version is active but unhealthy, obtain approval to restore its predecessor. Run the following outside the checkout with the same operator directory, account, Worker ID and an independent Workers Scripts credential. Git, R2 downloads, a live preview and a Laranja sign-in are unnecessary.

~~~bash
laranja rollback-self "$directory" "$approved_digest" "$current_deployment_id"
laranja status-self
~~~

Before either traffic switch the independent CLI reads both Worker versions. It checks the approved module digests, STORE bucket, coordinator bindings and presence of the optional import secret. Staging, promotion and recovery require one `gateway.mjs` per version with canonical base64 content, as in the read-only reconciliation check. An older version can omit version metadata. If either version cannot be read or verified, keep writes frozen and use the independent recovery procedure. These checks cannot compare secret values or establish that a Worker enforces a coordinator hold.

Rollback requires the exact deployment, approved version, promotion message and predecessor. It creates a new deployment of the retained version. Repeat the external health and permissions checks. If history differs, the prior version is unavailable, or compatibility is uncertain, stop and use the independent [recovery procedure](self-release.md#the-first-two-releases). Retain the protected plan and backup through the recovery window, then prune them under the installation's retention policy.

### Reconcile a lost rollback reply

Keep writes frozen. Keep the original promoted deployment ID from the `rollback-self` command, even when `status-self` shows another deployment. Use the same private directory and independent provider credentials.

~~~bash
laranja reconcile-rollback-self "$directory" "$approved_digest" "$current_deployment_id"
~~~

The command reads the approved plan from the operator’s private directory (mode `0700`), verifies both Worker versions and checks that the active rollback immediately follows the exact promotion and its predecessor. It requires exclusive operator control but creates no lock or local record and sends no deployment write. If the exact rollback is confirmed, save the returned receipt. If the command cannot confirm it, keep the freeze and investigate provider history. **Do not resubmit the rollback.** A lost reply can mean the first write is still in flight.

This check covers Laranja’s single-module Worker builds. Confirm both versions contain only `gateway.mjs` before relying on it. The plan pins the main module digest and cannot attest extra modules. If a predecessor contains other modules, keep writes frozen and verify the full retained bundle independently.

After either rollback command returns a confirmed receipt, capture a checkpoint in Unix milliseconds on the trusted operator machine, before the owner signs in again.

~~~bash
owner_after=$(bun --no-env-file -e 'console.log(Date.now())')
~~~

[Repeat the independent checks](#verify-the-gateway-and-owner-sign-in-independently) with the receipt’s restored version, the approved `plan.recoveryDigest` as `--digest` and `--owner-after="$owner_after"`. Record the actual time of the new browser response on the same clock. A sample at or before the checkpoint is inconclusive, even if its version matches. Check that the report’s `ownerAfter` matches your checkpoint. A null value means no recovery boundary was enforced. An ordinary probe without that boundary cannot confirm recovery. The owner observation is a manual assertion. Keep the checkpoint, observation and report private with the receipt.

A provider receipt alone cannot establish owner access. If any check fails or remains unknown, keep writes paused. Reconcile the incident and receipt with the current release authority before resuming. This CLI does not perform that final step.

### Follow one owner lockout through recovery

When sign-in fails, keep writes frozen and use a trusted checkout outside
the affected installation. The original promoted deployment ID identifies
the incident, even after rollback changes the serving deployment. Keep a
private directory for this incident only and pass its absolute path. Use regular files of at most
64 KiB each. Preserve the originals separately.

| File | Source |
| --- | --- |
| `pins.json` | Independently checked operator inputs, as shown below |
| `plan.json` | Byte-for-byte copy of the approved `<approval>.json` from the updater |
| `promotion.json` | Original `promote-self` receipt |
| `failure.json` | First independent probe recording the owner denial and the version seen by the verifier |
| `rollback.json` | Confirmed rollback receipt from the updater or its read-only reconciliation |
| `recovery.json` | Independent probe targeting the restored version with the recovery checkpoint |

The deployment ID groups evidence for the investigation. When `denialScope`
is `origin`, the owner’s refusal carries no version. The verifier may have
reached a different Worker. Confirm propagation independently before
attributing the denial or deciding to roll back. A `worker-version` refusal
includes the version check on the owner’s identity response. Neither scope
establishes cause.

For the initial probe, use verifier credentials and `--bundle` to check the
promoted version and module digest. Record a millisecond checkpoint just
after promotion and pass it to the probe as `--owner-after` before collecting
a fresh browser observation. Without this boundary an older denial can fall
inside the probe window. This first checkpoint belongs to the failure probe.
Reserve `pins.json`’s `ownerAfter` for the separate rollback checkpoint.

Start with the first four files. Replace the example values with the target
used by the original probe, the independently approved plan digest and the
original promoted deployment ID.

~~~json
{
  "target": {
    "origin": "https://gateway.example.test",
    "issuer": "https://example.cloudflareaccess.com",
    "owner": "user:owner"
  },
  "approval": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "deployment": "3f0c9a52-7d1e-4b86-9a44-5e2d8c6b1f07"
}
~~~

~~~bash
bun --no-env-file tools/report-lockout.ts "$incident_directory"
~~~

After rollback, add the final two files and set `ownerAfter` in the top
level of `pins.json` to the numeric Unix millisecond checkpoint recorded
above. Run the same command again. A missing recovery observation keeps
the original denial visible. A missing or malformed checkpoint keeps the matching rollback receipt visible and recovery unverified. A new successful observation for the correct
version and digest advances the next action to `reconcile-coordinator`.

Exit 1 means a fresh probe still shows an owner denial. Inspect `recovery.denialScope` separately from the original denial. If the
verifier cannot confirm the version and bytes, `versionVerified` stays
false. Investigate access independently and keep writes frozen.
Exit 2 means incomplete or conflicting evidence, including a confirmed
incident pending recovery. Exit 3 means invalid arguments or required pins. Exit 0
means the local evidence agrees. The report relies on trusted receipts
and the owner’s manual observation. It cannot authenticate the records,
check current provider history or authorise resuming writes. Compare the
receipt with the current release authority before unfreezing.

### Rehearse without a live installation

Run `bun test tests/gateway-lockout.test.ts` from the public checkout. The drill uses a synthetic provider, an isolated operator directory and local owner observations. It interrupts the operator after the provider has applied the rollback and checks that repeated reconciliation makes no additional deployment. It exercises the operator workflow offline. A real recovery still requires an independent operator and fresh owner sign-in.
