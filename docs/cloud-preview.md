# Build and share a static preview

Start with the [local Change](changes.md#preview-one-candidate-locally). Run these commands from a trusted checkout using the [compiled CLI](../README.md#try-a-local-preview-plan). The build targets one committed static root with a non-empty `index.html` and optional `styles.css`, at most 2 MiB combined. Other files stay out of the build. Use a relative stylesheet link.

## Build locally

Install Docker and pull the pinned multi-platform image once on your trusted builder. The CLI never pulls it automatically.

```sh
docker pull oven/bun@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
.local/bin/laranja preview examples/change.json --root examples/welcome --build --json
```

The first invocation compiles a Worker module with Bun in a disposable Linux container. A fixed TypeScript handler embeds the selected files as base64 data. It never runs project commands, dependency installers or candidate code. The container runs as UID 1000 with a read-only root, a small temporary filesystem, no network, no checkout mount, dropped capabilities, and process, CPU, time and memory limits. The Docker client receives a restricted environment. Use a trusted Docker configuration and daemon. Keep credentials and proxy secrets out of daemon defaults. This recipe does not sandbox arbitrary builds.

The build command exits after printing its receipt. Run it twice and compare the receipts.

- `artifactDigest` identifies the same static manifest as the local preview. The proposal and revision remain separate evidence.
- `build.fingerprint` hashes the pinned image reference, compiler command and generated source with NUL separators. Identical inputs share a build across branches and proposals for this local user. A change to the site or recipe misses the cache.
- `build.moduleDigest` identifies the compiled module by SHA-256. `build.reused` indicates a verified cache hit. Neither grants release authority.

## Compare a selected preview across accounts offline

Run `bun test tests/preview-transfer.test.ts` for the [synthetic comparison](../tests/preview-transfer-fixture.ts). The command uses fixed examples and accepts no operator evidence. The test-only `compareTransfer` Effect reads three independent records through `TransferHost`. They are the current Change and approval for two named non-production previews, the passing test record with its exact module and assets, and the second account's authenticated readback. The operator must establish account eligibility, ownership, the complete binding inventory and test provenance independently. Verify the underlying resources independently. Separate names can refer to the same backend or store. Keep the approved resources and records stable throughout the check.

Both registrations must identify the selected proposal version, candidate, revision, generation and service. A local candidate may have no source alias. Both registrations and evidence records must still match its full pin. Check each installation, Worker, Preview ID, origin, operation, backend and store against its own registration. The two accounts must use separate previews, origins, operations, backends and stores. The comparison recomputes both SHA-256 digests, checks the exact module bytes and compares the canonical static bundle. This profile covers a single module up to 4 MiB, `index.html` and optional `styles.css` up to 2 MiB combined. Missing CSS differs from an empty file.

The fixture rereads the approval before reporting a match. It has no compiler, credentials, upload or release action. It cannot prove a live transfer, provider isolation or that an external system skipped a rebuild. The public URL command below uses a separate binding-free Worker.

## Publish a temporary public URL

Use a dedicated Cloudflare account with an existing workers.dev subdomain. Supply `CLOUDFLARE_ACCOUNT_ID` and a restricted `CLOUDFLARE_API_TOKEN` with Workers Scripts edit access through the operator environment. Do not put credentials in the checkout or command line. Only use this with content approved for public access. Anyone with the URL can view the site.

```sh
.local/bin/laranja preview examples/change.json --root examples/welcome --cloudflare --json
```

This command builds on a cache miss. It checks the stored module digest, uploads the exact bytes under a fresh random Worker name with no bindings and checks the ownership tag before enabling its workers.dev route. Each preview has a dedicated Worker. This does not change traffic on any existing application. The proposal stays local. The Worker serves static data with scripting, embedding and form submission disabled.

The CLI prints a receipt on stdout only after fetching the HTML and any stylesheet over HTTPS without API credentials or redirects and matching their digests. The process stays alive. Agents should read one LF-delimited line, keep the full receipt private, then send SIGTERM and wait for exit. Human users can omit `--json` and press Ctrl+C. Signals during publication may take time while the upload finishes. Check the exit status.

## Recovery and retention

The CLI prints the Worker name on stderr before upload. It checks the ownership tag before deletion on stop or a failed publication. A mismatch blocks deletion. The CLI retries transient removal failures up to twice, checks ownership again before every deletion, and asks the API to confirm absence. An abrupt kill, lost API response or expired credential may leave a Worker online. There is no independent expiry service. Inspect the printed name in the selected account after an abnormal exit, confirm ownership and remove the abandoned preview. Verify removal before treating access as withdrawn. Keep private applications on the local path until an access gate is available.

The local store is `~/.laranja-builds-v1` under the operating system user's home directory. The CLI takes an exclusive per-fingerprint lock, publishes read-only digest-named modules and matching input references using create-only links, then rereads and verifies the module. Concurrent calls for a busy key fail and can be retried. Corruption fails closed. Use a private local filesystem with hard links. The owner can still modify or remove files. This is a trusted single-user cache and provides no protection against a compromised host.

The cache persists until the operator removes it. Stop builds before cache maintenance. After an interrupted build, remove only the empty directory named `<fingerprint>.ref.lock` once you know its builder has stopped. To prune builds or investigate corruption, preserve receipts and move the cache directory aside. Rebuild from trusted inputs. Keep any bytes you still need. There is no remote store, replicated backup or promotion step in this command.

## Check two active private previews offline

Run the [isolation rehearsal](preview-isolation.md) before the separate revocation trial. It compares seeded reads on both candidates and an idempotent write through A’s current Preview and Deployment URLs.

## Rehearse private preview revocation offline

Run `bun test tests/preview-revocation.test.ts tests/preview-revocation-api.test.ts` with the pinned dependencies. The [advisory assessment](../src/hosts/preview-revocation.ts) checks synthetic evidence for the [private stack trial](architecture.md#delivery-and-operations). It makes no requests, changes no access and cannot approve cleanup or deployment.

### Register the trial

Supply two independently verified inputs. The operator registers the Change, a fresh run ID, the distinct preview, backend and store identities of both candidates, their original data markers and the complete hostname history. The observer authenticates the trace, including the replacement’s separate store and marker. Verify the issuer, audience, signature, validity and exact subject of the original assertion, the prior client session and the independent control. Assign separate random references to those three identities. Never submit credentials.

Require one moving Preview URL, at least one alternate hostname and a Deployment URL for each generation from zero through the current generation, including an older one. All generations must share the original preview ID, backend and store. Choose a different fixture if any generation lacks a deployment, for example after a source ref disappears. Register a separate canonical HTTPS origin for the private API. Use it for the original grant, its revocation and every direct API probe, including health. This rehearsal covers one API origin. Independently confirm it is the only ingress to the backend or test every additional ingress separately.

Register GET and PUT on one synthetic resource path and a separate GET health endpoint. Use the same resource path on every origin. The test store must return the last PUT body unchanged on GET. Hash the raw bytes with SHA-256. Require distinct digests for the retiring and sibling markers, the fixed PUT body and the replacement marker.

Before starting, confirm the access layer returns HTTP 403 for anonymous GET and PUT on every registered origin. A redirect to a sign-in page cannot satisfy this trial. Exclude query strings, redirects and method overrides. Tie each probe to the run, actor, registered target and concrete operation. The `route` field identifies the original registration even after hostname reuse. Verify the replacement’s actual binding separately. Record start and completion in Unix milliseconds on a common trusted clock. Every HTTP probe must have positive duration. Keep each round’s probes inside its bounds. Allow time between ordered events so their timestamps are strictly increasing. Require HTTP 200 on all successful probes, including PUT.

### Collect the observations

1. With the original client session, read both candidates’ markers. Read the retiring marker through every registered retiring preview URL with that session and on the API with the original Worker subject. Also verify that every registered origin denies anonymous GET and PUT while the grant is live. Complete all baseline GETs before any PUT. Use the fixed body for all PUTs and verify that the authorised writes succeed.
2. Revoke that subject’s backend grant. Then withdraw the client’s access at the retiring preview URLs, including the stable name through reuse. Keep its session and sibling access valid. Record both changes and complete the first denial round. Request removal by recorded preview ID. Wait for active propagation before repeating the denial round. For this run and preview ID, authenticate a continuous interval of active removal propagation and independently verify that the old preview remains present throughout. The interval must start after the request, strictly before the second round, and end strictly after that round but before confirmed absence. A queued request, a single status reading or a deletion receipt cannot establish this.
3. Independently confirm absence before reusing the stable hostname. Read it as the authorised control, verifying the new preview ID, separate backend, separate store and distinct data marker. Repeat the denial round. For the entire final round, independently monitor the binding and verify uninterrupted control reads of that same replacement and marker at the stable hostname. Two successful reads bracketing the denials are insufficient. Within that final round, start a second control read of the stable hostname strictly after the API read and write pairs and all anonymous and former-client probes have completed. Require the replacement’s identity and data again. Finally read the sibling with the original session and compare its identity and data to the baseline.

During the baseline and all three denial rounds, probe the registered API directly with anonymous GET and PUT and again with the original client session. Require HTTP 403 and an authenticated `access-denied` decision from the API access layer before the protected resource handles either operation. The client session alone has no API grant, even when it can still reach the preview.

For each denial round, the original API must explicitly deny both operations to the still-valid original subject with HTTP 403 because its grant was revoked. Require HTTP 403 for anonymous and former-client reads and writes on every registered retiring preview URL. For every denied route probe, including the anonymous baseline, correlate the request with authenticated access logs. Record `access-denied` only when the access layer rejected it before invoking the Worker. A forwarded backend 403 cannot establish that. The access layer must keep returning 403 even for old Deployment URLs after removal. Redirects, 404s and server failures cannot establish denial.

Verify continuous API health, authorised control reads of the fixed PUT body, successful control writes and unchanged sibling reads with the original session. Each of these four observation windows must cover every denial in that round. Set `verifiedThroughout` only with independent monitoring and repeated successful checks covering the entire window. A single slow request or gaps in monitoring are insufficient.

Inspect each denied response, including headers and body, for disclosure of protected data. Correlate each request with the independently verified mutation history of all affected stores, including delayed writes. Require no disclosure or mutation for either denied method. For every successful GET, including health checks and repeated control reads, verify that it caused no mutations anywhere in the fixture stores. Verify the actual store ID for each successful resource read or write. For every successful PUT, independently confirm application to the expected record in the registered store and exclude all other changes, including to a different record in the sibling store. Identical write bodies make a digest comparison alone insufficient. If a request cannot be accounted for, withhold the trace.

### Recover and verify

On any interruption or refusal, ensure both the backend grant and the client’s access at the retiring preview URLs are revoked. Keep both revoked, including on a reused stable hostname. If an anonymous or client request reached the private API, immediately block that ingress. Correct and independently verify the access controls before retrying. Discard the partial trace and retry with a fresh synthetic preview identity, a new grant, a fresh run ID and a new baseline. Use a fresh backend and store, or drain outstanding writes and independently verify the marker reset before reusing a test store. When reusing the stable hostname, use a different authorised client identity for that baseline.

The caller verifies run freshness, trace authenticity, monitoring, mutation history and inventory completeness. This offline assessment checks their reported results. There is no denial round between confirmed absence and hostname reuse. Continuous monitoring of the replacement starts at the final round, leaving a gap after the initial reuse read. Verify both intervals separately. Denial does not prove that the old deployments are gone. Before lifecycle automation, independently verify their absence, the new deployment URLs, denial of each Worker subject at the other backend, anonymous and client denial on the sibling and replacement APIs, continuous isolation and cleanup.

### Check backend teardown offline

Run `bun test tests/preview-retirement.test.ts` to extend the trial with the [backend retirement assessment](../src/hosts/preview-retirement.ts). It rechecks the full revocation trace. Keep the old API healthy through the last denial round. Only start backend teardown after the final sibling read and a separate operator decision.

Register the account, Worker, cluster, shared tunnel and database server with the trial. Independently register each allocation by Change, candidate, generation and preview ID. Use a later generation of the retiring candidate for the replacement. This synthetic trial requires three isolated allocations with distinct identifiers even across resource kinds and ignoring case. Use canonical provider IDs and lowercase version 4 UUIDs for Kubernetes UIDs. Keep only opaque IDs for credentials and secrets.

Use a trusted observer and the same clock as the revocation trial. Collect these observations in strict order and assess within 60 seconds of starting the baseline.

1. Before teardown, reconcile all three complete allocations with the provider records. Check ownership for every resource, including the namespace name and UID. Each allocation has one namespace, workload, volume, runner identity, secret, API backend, VPC Service, owned tunnel route, database, role and credential.
2. After teardown, verify absence by every registered retiring ID in the same scope. Check separately that the namespace name is vacant. Report `verified-absent` only after a conclusive provider lookup. A deletion receipt, empty list, failed lookup or new occupant cannot establish absence.
3. Reconcile the sibling and replacement allocations again. Make a fresh successful GET of the sibling marker with the same still-valid client session. Verify the store, marker and absence of mutation as above.

The observer must authenticate each complete snapshot, bind it to this fresh run and independently rule out concurrent changes, missed resources and delayed writes. Withhold evidence for other layouts. On interruption, mismatch or uncertainty, keep access revoked, block further reuse, retain redacted evidence and track one incident. Reconcile manually before any retry.

The assessment only compares reported facts. It makes no provider calls and authorises no deletion or reuse. A passing result covers the registered backend footprint at the observed times. Separately verify continuous health, deployment and URL retirement, Access, DNS and other grants, workspace export and retirement, and expiry handling.

### Check Deployment IDs and URL bindings offline

Run `bun test tests/preview-deployment-retirement.test.ts` for the [additional inventory comparison](../src/hosts/preview-deployment-retirement.ts). It requires the complete backend trial above, including the denial trace and final sibling read. Independently register one provider Deployment ID and Deployment URL per retiring generation. Map the moving Preview URL and each alternate to their generation’s deployment. Keep the same order as the registered routes, with at most 64 retiring origins. Pin the sibling and replacement’s current deployment, Deployment URL and stable Preview URL as well. Use distinct canonical IDs and distinct origins apart from the one stable name reused by the replacement.

Obtain three authenticated snapshots for the same account, Worker, Change and run. Use the existing clock and 60-second trial window.

1. After the first denial round and before requesting removal, confirm every retiring binding and the sibling’s current bindings by recorded identity.
2. After independently confirming preview absence and before reusing the name, look up the retired Preview ID, every old Deployment ID and every registered origin. Require verified absence of the IDs and vacancy of all retiring bindings. Vacancy means the provider maps that origin to no deployment. An outer access gate still denies requests.
3. After the last backend inventory check and before the fresh sibling read, repeat those lookups. Only the moving Preview URL can be rebound. Require it to point to the exact registered replacement. Reconcile the replacement’s Deployment URL and both original sibling bindings.

The sibling and replacement checks cover only their current Deployment URL and stable Preview URL. Verify older Deployment URLs and alternate hostnames separately. Never truncate a larger registration to fit the 64-origin limit.

The independent operator authenticates complete snapshots, verifies actual targets and rules out concurrent changes. A deletion receipt, failed lookup, or HTTP status cannot prove removal. Keep access revoked and investigate any gap manually. This synthetic comparison makes no requests and grants no permission to delete or reuse resources. It cannot verify DNS or Access cleanup, continuous isolation between snapshots, or live denial on new URLs. Prove these separately before automation.

## Persistent previews and releases

Use [team access](team-access.md) for private previews and a public live site. Only promote content approved for public access. Both paths share a dedicated origin. Continue to restrict inputs to trusted static content.

### Prepare once

1. Create a new private R2 bucket with no public URL. Give only the dedicated gateway write access. From a trusted Laranja checkout with frozen dependencies installed, build the fixed gateway.

   ```sh
   mkdir -p .local
   bun build src/hosts/gateway.ts --target browser --external 'node:*' --minify --outfile .local/gateway.mjs
   ```

2. Configure [Access and team grants](team-access.md#configure-the-site) before enabling traffic. Deploy the ES module with a dedicated custom domain and the private R2 binding. Example Wrangler configuration in `.local/wrangler.jsonc` after replacing the site, Worker and bucket names.

   ```json
   {
     "name": "my-laranja-gateway",
     "main": "gateway.mjs",
     "compatibility_date": "2026-01-01",
     "compatibility_flags": ["nodejs_compat"],
     "workers_dev": false,
     "routes": [{ "pattern": "site.example.org", "custom_domain": true }],
     "preview_urls": false,
     "r2_buckets": [{ "binding": "STORE", "bucket_name": "my-private-laranja-store" }]
   }
   ```

   Use `wrangler deploy --no-bundle --config .local/wrangler.jsonc` and `wrangler secret put ACCESS_POLICY --config .local/wrangler.jsonc`. [Set up the CLI identity](team-access.md#use-it) before continuing.

### Ship a change

For sites with `changeScope`, first refresh the source report and [verify the selected preview](hosted-changes.md#promote-the-selected-site). Use that receipt for registration. A previously saved offer without the selection binding cannot authorise promotion on a scoped site.

For a Terraform-managed site, [enable the release identities](install-previews.md#enable-verified-promotion) after upgrading the gateway.

Only an [automatic preview](automatic-previews.md) with a matching active receipt can be promoted. Manual `--persistent` links remain available for review. A developer can submit the same kind of automatic receipt through the API. The trusted verifier's Git check is the source of the candidate assertion. Existing key-only clients cannot promote after this upgrade. Back up the private bucket and policy. Remove production Admin grants on the old gateway, wait for propagation and let in-flight requests finish. Confirm the freeze before deploying the new gateway and CLI. Verify the upgraded gateway rejects key-only promotion before restoring production roles and configuring the [trusted verifier](team-access.md#configure-the-site). Never restore a gateway that accepts a bare key while production writes are enabled. The old gateway can ignore the added evidence fields and discard them on its next write.

1. With production read access, run `laranja status --json` and note the current generation, including zero on a new installation.
2. On the trusted verifier, use an approved proposal outside the checkout. Obtain the expected merge SHA from the trusted merge event. Check out that commit and make the reviewed preview commit available locally. Use the reviewed preview key and full preview SHA. Run the trusted CLI with the verifier identity.

```sh
laranja check-preview ../change.json --root examples/welcome \
  --key "$PREVIEW_KEY" --preview-head "$PREVIEW_HEAD" \
  --candidate-head "$MERGE_SHA" --register-generation "$GENERATION" --json
```

3. Review the result and outcome. Pass the exact evidence ID, candidate SHA, key, artefact digest and generation through a trusted channel to a different production administrator. Confirm the intended public content and commit. Run under the administrator's identity.

```sh
laranja promote "$PREVIEW_KEY" --candidate-head "$MERGE_SHA" \
  --evidence "$EVIDENCE_ID" --generation "$GENERATION" --json
laranja status --json
```

Compare `currentEvidence` and `current` with the registered evidence ID and artefact digest. The CLI also checks the public files. The gateway rechecks the verifier's grant, generation, key, candidate, unique active receipt, reservation, expiry and stored bytes before updating the single release pointer conditionally. A missing, expired or evicted receipt requires a fresh check and possibly a fresh preview. A newer release invalidates outstanding registrations for the old generation.

The gateway checks access and receipt eligibility during the request. On scoped sites it rereads the selection after checking the bundle and compares it with the registered proof. This last journal read is the admission point. The journal and release pointer are separate R2 objects. A later revocation, expiry or eviction from the recent list cannot cancel a write already admitted. Only the release pointer participates in the conditional write. A concurrent release that wins the race blocks this one. Stop new writes and drain in-flight requests before emergency maintenance.

R2 stores create-only bundles under `assets/<digest>` and immutable verification records under `verified/<id>`. The ID is the digest of the record, which includes the verifier principal and the full receipt. Keep both prefixes private, backed up and outside preview expiry rules. Registration retries with identical inputs and identity return the same ID. No build runs during promotion or rollback.

### See past releases and roll back

`laranja history` lists releases from the newest, ten at a time. Each entry shows the generation, who switched it and when, and the Change, revision and verifier behind it. Anyone who can read production status can use the command. The dashboard and the `release_history` MCP tool show the same list to those who can also read previews. Only a production Admin sees a rollback offer.

```sh
laranja history
laranja rollback --generation "$CURRENT_GENERATION" --to "$TARGET_GENERATION" --json
```

Any earlier verified release can be restored while its evidence and bundle remain in storage, even after its preview expires or its verifier loses access. Without `--to`, the command restores the release that the live one replaced. After a rollback that default is empty, because the release you just left may be faulty. Choose a target from the history instead.

A rollback is a new generation, so it appears in the history too. If a reply is lost, read the history to see whether your switch happened before you retry. Concurrent HTML and CSS requests can straddle a cutover.

The gateway saves the caller's identity in the same write that switches the release. Before the next switch it copies the outgoing release to `releases/<generation>`, which is never overwritten. Keep that prefix with `assets/` and `verified/`, private, backed up and outside preview expiry rules. Releases made by an older gateway show no caller. Those already replaced before the upgrade are missing from the list, except the one directly before the live release. An entry without evidence cannot be restored.

The list leaves out a missing or damaged record and marks evidence it cannot read. Restore the original object from a trusted backup. Registering a new preview cannot repair it.

A conflict leaves the losing request unapplied. On a timeout or failed public check the write may already have succeeded. Check status and the live URL before deciding whether to roll back. Status reads the pointer only. A missing release object means an empty installation. Protect it against deletion and keep an independent backup of the bucket for recovery from operator error. Restore under a write freeze and revoke old sessions and restore a generation above both the last live one and every number under `releases/` before resuming. Never reset a generation to retry a command.

Expiry stops serving a preview. Set an R2 lifecycle rule scoped to `previews/` for removal after two days. Bundles remain until operator cleanup and incur storage and per-request costs. Keep all referenced assets. To retire a disposable installation remove the Worker, retire its policy and empty and delete only its dedicated bucket.
