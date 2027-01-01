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

Choose one service from `laranja plan --json --detect`. Compare its defaults with the choices committed in a manifest.

```sh
laranja plan --json --detect --catalog ../operator/catalog.json
laranja plan --json --detect --catalog ../operator/catalog.json --manifest laranja.yaml
```

With a catalog, the CLI prints a single advisory recipe or review from [planManaged](../src/preview-plan/internal/managed.ts). The first command ignores manifest settings. The second reads a regular Git blob named `laranja.yaml` at the supplied repository-relative path, even when run from a subdirectory. Prefix a leading dash with `./`, as in `--manifest ./-web/laranja.yaml`. Both use the same discovery rules. Each invocation pins HEAD once for discovery and any manifest, then checks HEAD again before printing. An optional `--base` changes the comparison only.

An operator must independently verify the repository, exact commit, service, output, compatible jobs and current policy. Store that service's catalog outside the checkout in a private, trusted directory. Use a single regular file without symbolic or hard links. Supply an absolute path or a path relative to the working directory. Use `..` only at the start, as in `../../operator/catalog.json`. The CLI rejects any directory in the supplied path that resolves into the current checkout. The operator must independently verify every link in the directory chain and exclude candidate-controlled locations such as sibling worktrees and a submodule's superproject. Keep the checkout, catalog and directory bindings stable throughout the check. The CLI checks location and pins. It cannot authenticate the file's author or establish exclusive custody. Do not copy policy from the candidate. Replace the illustrative commit and image digests below with independently verified values.

```json
{
  "head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "root": "web",
  "manager": "bun",
  "confirmedOutput": "dist",
  "images": [
    "registry.example.org/web@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "registry.example.org/web@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  ],
  "test": {
    "required": true,
    "approved": [
      { "command": "unit", "report": null },
      { "command": "coverage", "report": "reports/unit.xml" }
    ]
  },
  "previewSmoke": {
    "required": true,
    "approved": [{ "command": "browser", "report": "reports/smoke.json" }]
  },
  "healthySeconds": 30
}
```

The optional manifest has its own versioned mapping for one managed service. Use this profile separately from the project preferences accepted by `laranja config plan`. To keep both, place the managed manifest in a service directory and pass its repository-relative path. Include `version` and `root`. Omit other fields to keep defaults. Use decimal integers and JSON double-quoted strings on separate lines. Omit a report alongside an explicit command to select exit status alone. A report without a command is invalid. The CLI supplies the commit from Git. Never put a head pin, script body, secret or release gate in this mapping.

```yaml
version: 1
root: "web"
image: "registry.example.org/web@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
testCommand: "coverage"
testReport: "reports/unit.xml"
previewSmokeCommand: "browser"
previewSmokeReport: "reports/smoke.json"
healthySeconds: 60
```

Use UTF-8 without a BOM and at most 64 KiB per input. Catalog JSON permits indentation and requires the standard `JSON.stringify` spelling of numbers and strings. Keys must be unique. List each image once and each command ID once per check. Neither input permits extra fields. A malformed input, changed HEAD or disallowed choice exits with an error and no recipe. A review is an advisory result with reasons. Run `bun test tests/managed.test.ts tests/plan.test.ts` to exercise the [planner](../tests/managed.test.ts) and [CLI](../tests/plan.test.ts).

Discovery suggests `dist` for `vite build`. A Vite configuration may change the output directory. The host must independently confirm the output for the exact revision and set `confirmedOutput` to `dist` in the trusted catalog. Otherwise omit the field to hold for review. Other outputs need separate setup. The planner never evaluates candidate configuration.

Without a settings file, a detected Vite package with matching manager, build script and default output uses the first approved runner image. A detected test script suggests the first approved test. Preview smoke checks use their own list. The plan shows the test, one build, an isolated preview, smoke check, independent approval, identity, integrity, migration safety, readiness, traffic switch and live verification. Unchanged paths waive no checks.

The library call `planManaged(discovery, catalog, choices?)` requires the same head and root in any explicit `choices`. Use a lowercase dotted registry hostname without a port and a lowercase repository path. Report directories use letters, digits, underscores and internal hyphens, with dots reserved for extensions in the final filename. Select a listed registry image pinned by SHA-256, an exact approved command ID and report path pair for each changed check, or a longer healthy interval. The catalog defines compatible options for that service. Command IDs refer to trusted jobs. Reports use relative paths within each job, with `null` for exit status alone. The healthy interval is 1 to 3,600 seconds and cannot fall below the catalog minimum. Invalid shapes fail with `arguments`. Unapproved combinations, stale selections and missing or ambiguous roots fail with `mismatch`.

A missing test script requires an explicit approved test when policy requires testing. A detected test without an approved job, missing required smoke check, absent image or unresolved setup returns `review` with reasons and no sequence. Unconfigured optional checks appear as `skipped`. If an optional test is available but there is no test script or override, the reason is `optional-unselected`. Other service kinds need review. Planning never runs commands, reads reports, proves health, grants approval or changes traffic. Before execution, a trusted host must independently recheck the inputs, grants, policy and current revision.
