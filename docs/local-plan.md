# Which services did this change touch?

Build the [local CLI](../README.md#try-a-local-preview-plan) on macOS or Linux using the pinned Bun version. Copy the executable to your preferred location. It only needs a recent Git supporting `--no-lazy-fetch` at runtime. Run it in a trusted local Git checkout, including a subdirectory.

```sh
laranja plan
laranja plan --base origin/main
laranja plan --base HEAD~1 --json
```

The first command lists candidates at the committed HEAD. The other commands compare two committed trees directly. The CLI resolves a local revision such as a full commit ID, branch or parent. Use branch names, tags, commit IDs or parent expressions. Options, colon syntax and reflog selectors are excluded. It never fetches missing history. Use an exact base commit for reproducible comparisons, especially when your branch and main have diverged. Staged and uncommitted edits are excluded.

For a change to a site alongside a Worker, the service rows might read

```text
unchanged  edge (worker)
preview  web (static) · web/index.html
```

- **preview** suggests inspecting a candidate. The reason is the first matching changed path in UTF-16 code unit order. A first import lists all candidates without a changed path.
- **unchanged** means no matching path changed. This does not establish that a cached build or test result is valid.
- **review** identifies a removed root or a change in its detected kind. The row shows the previous kind. Confirm the intended replacement before acting.

The JSON output contains `advisory: true`, `head`, `base`, `unmatched` and `services`. Each service has a root relative to the repository, a kind, an action and a nullable reason. The root directory is `.`. A missing base, invalid option or unreadable tree exits non-zero with a diagnostic on stderr and no plan on stdout. Omit the base option for first import.

## How matching works

By default the planner reads only names, modes and object IDs from Git. A regular Wrangler TOML, JSON or JSONC marker takes precedence over package.json, which takes precedence over index.html. Generated dist, node_modules and .git directories are excluded from discovery. A package might be a library or a workspace rather than an application.

Changed files count towards every containing candidate, including a root package. Changes to package.json, laranja.yaml or a recognised Bun, npm, pnpm or Yarn lockfile at the repository root select all candidates. Deleted files, renames and changes of executable mode count. A symlink cannot declare a service. Git submodules are compared by recorded revision only.

`unmatched` counts changed paths outside the detected roots and shared inputs. In a repository with no detected services, a root lockfile alone yields zero unmatched paths and no service rows. Check for cross-service dependencies even when the count is zero. This first planner cannot infer workspace imports, custom shared inputs or whether documentation feeds a build. Never use it to skip a required check or authorise a release.

Each Git command has a 15-second timeout. The CLI expects complete local trees, valid UTF-8 paths without control, format or line separator characters or backslashes, and at most 16 MiB of tree output per revision. It uses the local Git executable and configuration. It is an inspection tool for trusted checkouts, separate from the bootstrap installer.

## Inspect managed build suggestions

Run `laranja plan --json --detect` in a trusted local checkout. Add `--base origin/main` to compare revisions. The existing plan gains a `setup` field per service. Check the entries in `review` before choosing a build. A change of kind or a missing root requires review of the old service first.

For a package, look for a regular lockfile in the service or repository root. The CLI suggests Bun, npm, pnpm or Yarn when those markers agree and the package's own manager declaration, if present, names the same tool. For nested services, check intermediate workspace lockfiles and parent manager declarations separately. The hint ignores both. A Vite dependency suggests Vite. With the exact script `vite build`, the suggested default output is `dist`. Always confirm the output, even with an empty review list. Framework integrations and configuration can change it. The CLI reports only the names of nonblank `build` and `test` scripts. Review their contents and the package manager before running anything. Static folders suggest the service root as output. A Wrangler marker prompts a binding review. Worker rows skip inspection of adjacent package scripts and lockfiles. Null hints on these rows mean uninspected.

This opt-in check reads at most 16 current package manifests in service order from the same commit, including unchanged packages, using Git object IDs. The 16 MiB per-call Git limit applies. The parser accepts up to 64 KiB of UTF-8 JSON per manifest. An unreadable or malformed manifest, an unknown setup or a package outside this budget needs manual review. No dependency installation, configuration evaluation, script execution or provider lookup occurs. An empty review list gives no assurance of build success, secret availability, domain readiness or deployment permission.

## Inspect a managed Vite pipeline offline

Run `bun test tests/managed.test.ts tests/plan.test.ts` to compare the [generated sequence and overrides](../tests/managed.test.ts). The [planner](../src/preview-plan/internal/managed.ts) accepts `planManaged(discovery, catalog, choices?)`. Pass the result of `plan --json --detect` for one checkout. The host selects a managed service and supplies a trusted catalog for its exact commit and service root. Keep the catalog independent of candidate files. The host must check repository ownership, grants, the current revision and policy separately.

Discovery suggests `dist` for `vite build`. A Vite configuration may change the output directory. The host must independently confirm the output for the exact revision and set `confirmedOutput` to `dist` in the trusted catalog. Otherwise omit the field to hold for review. Other outputs need separate setup. The planner never evaluates candidate configuration.

Without a settings file, a detected Vite package with matching manager, build script and default output uses the first approved runner image. A detected test script suggests the first approved test. Preview smoke checks use their own list. The plan shows the test, one build, an isolated preview, smoke check, independent approval, identity, integrity, migration safety, readiness, traffic switch and live verification. Unchanged paths waive no checks.

To override the defaults, supply the same head and root in `choices`. Use a lowercase dotted registry hostname without a port and a lowercase repository path. Report directories use letters, digits, underscores and internal hyphens, with dots reserved for extensions in the final filename. Select a listed registry image pinned by SHA-256, an exact approved command ID and report path pair for each changed check, or a longer healthy interval. The catalog defines compatible options for that service. Command IDs refer to trusted jobs. Reports use relative paths within each job, with `null` for exit status alone. The healthy interval is 1 to 3,600 seconds and cannot fall below the catalog minimum. Invalid shapes fail with `arguments`. Unapproved combinations, stale selections and missing or ambiguous roots fail with `mismatch`.

A missing test script requires an explicit approved test when policy requires testing. A detected test without an approved job, missing required smoke check, absent image or unresolved setup returns `review` with reasons and no sequence. Unconfigured optional checks appear as `skipped`. If an optional test is available but there is no test script or override, the reason is `optional-unselected`. Other service kinds need review. The library produces advice only. It never runs commands, reads reports, proves health, grants approval or changes traffic. The CLI still stops at discovery.

## Plan registered inputs across repositories

Run `bun test tests/inputs.test.ts` for the [offline example](../tests/inputs.test.ts). The [planner](../src/preview-plan/internal/inputs.ts) takes a candidate pin and a complete list of contributions from trusted project configuration. A host must check availability, compare the pin with `currentCandidatePin`, check current grants, resolve authoritative refs and provide the complete immutable base and head trees for every source. This helper has no CLI binding yet.

Each contribution names a scoped source alias, exact base and head revisions and one to 64 distinct files or directories. Use `.` for a whole tree. Supply up to 16 repositories, once each per provider and connection. The primary source must match the candidate ref and revisions. Include the exact service root in its path list even when another selector covers it. The whole tree can be empty. The flat Git snapshots contain tracked entries only. Except for `.`, each selector must match an entry or a directory with a tracked descendant in at least one tree. An explicit empty Git subtree alone does not count. A missing selector stops the plan. A path present only in the base records a deletion. Every repository also contributes the root settings and lockfiles listed above.

Symlinks and submodules contribute the recorded entry only. Register their targets separately if they affect the build. When a link replaces a parent directory, a selected descendant appears as deleted. Select the parent to record the replacement too. The advisory result keeps both entry identities for each selected path, including modes, and every contributing revision even if the selected entries stayed identical. `changed` compares selected entries only. A different registration, candidate or revision can still invalidate evidence. Paths cannot authorise a read, select a release or waive a check.

## Compare managed test results offline

Run `bun test tests/managed-results.test.ts` for the [host rehearsal](../src/hosts/managed-results.ts). Supply `ManagedTestHost` to `selectManagedTest` for one managed service. It runs the existing recipe and input planners. Discovery must name the candidate’s exact base and head. A missing base stops selection. A recipe under review or a skipped test makes no result lookup. A planned test returns `needed` when the trusted store has no eligible result. A match returns `reused` with the original head, duration and passed or failed outcome. A reused failure remains a failure. A malformed or mismatched receipt returns an evidence error.

The versioned SHA-256 fingerprint covers the installation, organisation, project, service and root, the provider, connection and repository of every contribution, registered selectors, sorted committed paths, entry identities and deletion markers. It also covers the package manager, pinned image, selected command, report path, requirement and the host’s command, toolchain, runner, policy and trust digests. The command digest must cover the resolved job body, arguments and effective environment. Different deleted paths can force a fresh test on an otherwise identical tree. Include intermediate workspace locks, ancestor package manifests, tool configuration, Git attributes and every shared dependency in the registration. Branch names, PRs and commit labels can change without changing this fingerprint. Only use it for jobs independent of these labels and historical file contents.

The trusted host must independently bind the current discovery, catalog, fully resolved execution and complete input registration to the service. The lookup receives the current candidate pin separately from the result key. At lookup, recheck the complete setup including policy and trust against the current registration. Exclude runner failures, cancellations and timeouts. Check that the candidate is still current and verify the result’s origin, integrity, eligibility and caller access before returning it. A digest alone proves none of these. Never supply candidate claims as trusted results. An inconclusive read must fail. This advisory helper has no job execution, concurrent reservation, persistent cache, client integration or release authority. It does not replace preview smoke tests, deployment checks or required approvals.

## Coordinate matching test jobs offline

Run `bun test tests/managed-runs.test.ts` for the [SQLite host](../src/hosts/managed-runs.ts). Provision one private, durable database once with `initializeManagedRuns`. Use idle, dedicated autocommit connections with no unfinished statements. Open the same file with `PRAGMA journal_mode=DELETE`, `PRAGMA synchronous=EXTRA` and `PRAGMA fullfsync=ON` on each connection. This rehearsal supports only that configuration. Verify that the underlying filesystem, hardware and SQLite build honor durable sync before real use. The tests do not simulate power failure. Protect the file, its directory and all sidecars against changes, cloning, replacement and rollback. Never recreate the database after loss. Stop and reconcile it with independent runner records.

`reserveManagedTest` uses the same plan and fingerprint as the advisory lookup. Only the first insertion returns `reserved` with a run ID and the original candidate pin. Contenders reading a pending record see `waiting`. A busy database, an invalid storage profile or an exception in the host’s eligibility check can return `store`. After verifying the same intact database is available, repeat the lookup with fresh authority. Never dispatch after a store error. After a verified result they see `reused` with the original duration and outcome, even on a different eligible head. Review and skipped plans do not touch the database. A missing reply, interrupted test or unverifiable report leaves the job unresolved. Do not start a second run. There is no automatic takeover or timeout.

Only the trusted host may call these helpers. Hold current grants, registration, resolved inputs and policy stable across each operation. The synchronous `eligible` check must independently verify that complete snapshot and caller access, and validate the run origin and authenticated runner report before completion or reuse. Check reserve, wait, finish and reuse permissions separately. A reader can reuse verified results without permission to reserve another test. Pass `finishManagedTest` the original immutable setup, trusted run and its final test result. If the branch advances, independently establish that this original run remains eligible under current grants and policy or leave it pending for manual reconciliation. Exclude runner failures and cancellations. A matching retry can confirm the same result. A conflicting report cannot overwrite it. Neither the run ID nor the database grants permission. This offline store does not dispatch jobs, authenticate runners or authorize release.

### Record a managed command exit offline

Use `finishManagedCommand` in the same [SQLite host](../src/hosts/managed-runs.ts) only for an approved test with no report path. Supply the original reservation, exact resolved execution, measured duration in milliseconds, normal termination (`exited`) and exit code from the trusted runner. This adapter supports commands where 0 means passed and 1 means a confirmed test failure. Both outcomes are reusable under the same checks as other verified results.

Under the same policy and registration fence, the host’s synchronous `verified` callback must compare the complete exit record with independent authenticated runner evidence, including run identity, execution pins, duration and termination. Rule out setup failures, signals, timeouts, cancellation and infrastructure errors even when the numeric status matches. Keep the runner evidence independently. The stored result is a summary. Recheck current finish authority separately with `eligible`. Never accept these facts from candidate output or expose either completion function as a public endpoint.

Leave ambiguous runs pending. If the selected check expects a report, neither exit code is sufficient. Keep the reservation until the trusted host verifies the required report or an operator reconciles the run. The offline tests use synthetic execution pins and local Bun subprocesses. The command-only adapter does not dispatch candidate code, authenticate a real runner or parse report files.

Use the original immutable setup for `host.current` even after a head change. Verify the stored summary against the independent runner record again in `eligible` on reuse. A refusal by either callback returns `grant`. An exception returns `store`. Check both permissions and runner evidence during reconciliation. Never convert a raw exit directly to a final receipt for `finishManagedTest`. A successful exit alone cannot establish which tests actually ran. Require verified reports when that distinction matters.

### Record a Playwright JSON report offline

Run `bun test tests/managed-playwright.test.ts` with synthetic data. Use `finishManagedPlaywright` in the same [SQLite host](../src/hosts/managed-runs.ts) for a selected `.json` report. Supply `{ exit, path, bytes }` with the full verified command exit, exact approved path and original file bytes. Capture a new regular file in an isolated output directory for this run. Reject links, prior files, partial reads and files over 256 KiB before loading. Never treat a file under candidate control as authenticated.

The [reader](../src/hosts/managed-playwright.ts) accepts the Playwright 1.59.1 JSON file format from `--reporter=json` with `PLAYWRIGHT_JSON_OUTPUT_FILE`. Keep the original two-space UTF-8 output without a BOM or trailing newline. This profile supports one unsharded project, up to 32 levels of JSON containers, 1–256 distinct specs and one attempt per spec. Each test must expect to pass. Reports with retries, skips, interruptions, timeouts, step details, runner errors or inconsistent totals leave the reservation pending, as do missing or malformed reports. A clean pass requires exit 0. A completed test failure requires exit 1 and matching failure details. The trusted command duration covers the report duration.

Pin reporter, selection and invocation settings in the resolved execution. Under the same policy fence, `verifiedReport` must match the entire `ManagedPlaywrightEvidence` against independent authenticated evidence for the run, including exit, execution, path and SHA-256 of those exact bytes. Verify completeness against the planned tests and rule out infrastructure failure. Preserve that immutable record across retries and check it again on reuse. A self-consistent subset cannot establish completeness. The separate `eligible` check still controls completion and reuse. The database stores only the existing summary. Configuration metadata, error text, logs, annotations and attachment references stay private. The reader never opens attachment paths. Hosted jobs, XML reports, attachment storage and reruns are outside this rehearsal.
