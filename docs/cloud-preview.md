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

## Persistent previews and releases

Use this experimental path for **one trusted operator, one public static site and one dedicated Worker and private R2 bucket**. Everyone with the operator secret can publish, promote and roll back. Only submit material already approved for public access. Preview and live paths share an origin. Keep sensitive data, cookies, untrusted contributions and other apps away from it. This slice has no team permissions, signing, release policy checks or private previews.

### Prepare once

1. Create a new private R2 bucket with no public URL. Give only the dedicated gateway write access. From a trusted Laranja checkout with frozen dependencies installed, build the fixed gateway.

   ```sh
   mkdir -p .local
   bun build src/hosts/gateway.ts --target browser --external 'node:*' --minify --outfile .local/gateway.mjs
   ```

2. Deploy that ES module to a fresh workers.dev Worker with compatibility date `2026-01-01`, `nodejs_compat`, an R2 binding named `STORE` and a secret named `TOKEN` containing 32 random bytes as 64 lower-case hex characters. Disable version preview URLs. Example Wrangler configuration in `.local/wrangler.jsonc` after replacing the two names with unused dedicated names.

   ```json
   {
     "name": "my-laranja-gateway",
     "main": "gateway.mjs",
     "compatibility_date": "2026-01-01",
     "compatibility_flags": ["nodejs_compat"],
     "workers_dev": true,
     "preview_urls": false,
     "r2_buckets": [{ "binding": "STORE", "bucket_name": "my-private-laranja-store" }]
   }
   ```

   Use `wrangler deploy --no-bundle --config .local/wrangler.jsonc` and `wrangler secret put TOKEN --config .local/wrangler.jsonc`. Keep the secret in a trusted operator environment as `LARANJA_TOKEN`. Set `LARANJA_ORIGIN` to the exact trusted origin, e.g. `https://my-laranja-gateway.example.workers.dev` without a trailing slash. Check it before supplying the token. Never use a Cloudflare API credential here or load settings from the candidate. Rotate both ends together if compromised.

### Ship a change

Run the trusted compiled CLI from the site repository. Use relative CSS links. The gateway serves the static inputs directly, so this path needs no Docker build. The CLI keeps proposal and Git metadata in the local receipt and sends only the static bundle and its manifest digest. Save the JSON receipt for review.

```sh
laranja preview examples/change.json --root examples/welcome --persistent --json
laranja status --json
laranja promote <preview-key> --generation 0 --json
# After reviewing a second preview
laranja promote <second-key> --generation 1 --json
laranja rollback --generation 2 --json
```

Use the key from the reviewed receipt and the generation you actually observed. The examples start with an empty store. Previews survive CLI exit and expire after 24 hours. The CLI checks the public HTML and CSS against the manifest before reporting success. Review the intended outcome separately.

R2 stores bundles under `assets/<digest>` using create-only writes. Each read checks the bytes. A random `previews/<key>` ticket identifies the bundle and expiry. Promotion validates the ticket and bundle, then conditionally writes the single `release` object using its ETag or an initial create condition. Rollback uses the previous digest even after preview expiry and consumes that rollback slot. Both advance the generation without rebuilding. Concurrent requests for HTML and CSS can straddle a cutover.

A conflict leaves the losing request unapplied. On a timeout or failed public check the write may already have succeeded. Check status and the live URL before deciding whether to roll back. Status reads the pointer only. A missing release object means an empty installation. Protect it against deletion and keep an independent backup of the bucket for recovery from operator error. Restore under a write freeze and rotate the token before resuming. Never reset a generation to retry a command.

Expiry stops serving a preview. Set an R2 lifecycle rule scoped to `previews/` for removal after two days. Bundles remain until operator cleanup and incur storage and per-request costs. Keep all referenced assets. To retire a disposable installation remove the Worker, revoke its secret and empty and delete only its dedicated bucket.
