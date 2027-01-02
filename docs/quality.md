# Quality checks

Pin Bun to the version in [`.bun-version`](../.bun-version). Run focused checks while developing. The full suite belongs to the pull request merge candidate. To reproduce it locally when diagnosing a failure, use the commands below. The platform’s build and deployment design remains independent of GitHub Actions.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
```

| Command | What it checks |
| --- | --- |
| `bun run format:check` | Oxfmt verifies formatting and import order. Use `bun run format` to apply changes. |
| `bun run typecheck` | Effect-aware tsrs checks shared code, tests and lint tooling using separate type environments. Use `bun run typecheck:tsc` for compiler parity when changing the toolchain. |
| `bun run lint` | Typed Oxlint rejects warnings, unused suppressions, discarded Effects, nested runners, unchecked values and unsafe boundaries. |
| `bun test ./tests` | Runs the Bun suite, including architecture checks and isolated examples for each custom lint rule. |
| `bun run test:tear --seed 42 --runs 3` | Runs short sequences of root marker and lockfile edits through the CLI against disposable Git repositories. The merge check uses this fixed seed to include the markerless case. |
| `bash scripts/test-quality.sh` | Checks TypeScript-only sources, unchecked indexing, unexecuted test callbacks and the PR declarations. |
| `bash scripts/test-bootstrap.sh` | Exercises the [bootstrap launcher](bootstrap.md) against an offline synthetic release. Requires Bash, jq and shasum or sha256sum. |

The [package manifest](../package.json) and lockfile pin the tools. Check the [Effect compatibility table](https://github.com/Effect-TS/tsgo) when upgrading TypeScript, Oxlint and its type-aware backend. Use the wrapper scripts to keep Effect diagnostics active. CI uses Linux with glibc.

## Effect AF engineering standards

The [local guide](../.guides/effect/README.md) describes the source layout. The [architecture test](../tests/architecture.test.ts) checks declared boundaries using the TypeScript parser, including type-only dependencies. It also fails on any file in `src/` that neither the CLI nor the gateway imports, directly or through other files. It cannot see an unused export, a file that is imported but pointless, or anything in `tools/`, so reviewers look for those. Add a real new entry point to `hostBridges` in the policy. Run `bun test tests/architecture.test.ts tests/effect-fence.test.ts` when changing the policy. The compiler rejects direct returns of an unevaluated Effect from a synchronous Bun test. Write inline test callbacks. Use a block with explicit assertions and await any asynchronous work, or return `Effect.runPromise(check)` directly or at the end of a pipe. Bun accepts a promise containing an unexecuted Effect, which can silently skip assertions. The second test feeds the real linter valid and invalid files together in one isolated directory. It requires the expected rule on each bad example and no findings on the controls.

The [Oxlint config](../oxlint.config.ts), [plugin](../tools/oxlint/effect-af.ts), architecture helpers and tests adapt [AICD Effect AF 1.1.0](https://github.com/aiconsultancy/skills-marketplace/tree/37b6c8b227403aa7d821f1f65bb0185308583ee7/plugins/effect-af/skills/effect-project-template) at `37b6c8b`. Keep the [MIT notice](../tools/oxlint/LICENSE) with copies. The plugin stays together to simplify review against its pinned upstream source. Pin Oxlint and its plugin types together. Run the checked-in wrapper commands so a missing tool fails locally.

For the optional developer tools, inspect [mise.toml](../mise.toml) and [prek.toml](../prek.toml), then run `mise trust`, `mise install` and `make deps`. Run `make hooks` for hygiene, a redacted Gitleaks scan of the Git index and offline workflow validation. Use `make hooks-install` to opt in on commit. Hooks run no application tests. `make check` is the explicit local reproduction of CI. Bun saves exact versions and normally waits 24 hours before resolving new releases. Review the [explicit toolchain exceptions](../bunfig.toml) when changing pins.

## Code boundaries

Keep shared application logic in `src/`. Expose dependencies through services and Layers. Use Effect Schema to decode incoming data and derive CLI, HTTP and MCP contracts. Preserve tagged failures, release resources in scope, propagate cancellation and bound retries. Check idempotency and redaction in review.

- Shared code has no Node or Bun ambient types. Web platform types supply streams and abort signals for Effect. Lint restricts direct host APIs and imports.
- Keep provider-specific Promise bridges in `src/adapters/`. Run Effects only at the actual entry points in `src/hosts/` or tests. Keep each supported host in its own type environment.
- Keep lint exceptions narrow and documented with a regression case. Static checks do not prove that an alias, indirect dependency or untested provider path is safe. Review those explicitly.

The pinned Effect HTTP client is marked unstable. The `effecttsgo/unstable-api-usage` exceptions in [Oxlint](../oxlint.config.ts) cover the Cloudflare and GitHub App adapters and their isolated HTTP contract tests. The signed `tests/outcome-record.test.ts` cases use `tests/outcome-client-fixture.ts` to run the CLI against the gateway without external network calls. The gateway recovery drill uses `tests/gateway-lockout-fixture.ts` to inject an offline provider and count deployment writes. Reassess the exceptions on each Effect upgrade. Keep the warning enforced elsewhere.

Effect 4.2.1 marks its UI APIs experimental. [The dashboard](../src/hosts/dashboard.ts) and its [Change view](../src/hosts/dashboard-changes.ts) share three line-specific exceptions to `effecttsgo/experimental-api-usage` for `Html.Tags`, `Html.component` and `HtmlServer.renderToHtml`. These helpers render the script-free release handover and candidate comparison on the server. Reassess all three exceptions on each Effect upgrade and remove them when the APIs stabilise. Run `bun test tests/hosted-ui.test.ts tests/hosted-change.test.ts tests/hosted-clients.test.ts tests/release-handover.test.ts tests/release.test.ts tests/dashboard-import.test.ts tests/runner.test.ts` locally to check visibility, release controls, imports and runner updates.

The gateway fixtures import the Effect UI server renderer, whose public types reference DOM elements. The test TypeScript project includes DOM declarations for this shared import graph. Run browser-dependent checks in a browser. Bun tests and the Worker still run without a browser DOM.

## Test the merge candidate once

Both required checks remain on protected main. GitHub tests the proposed merge of the PR with its base on open, new commits and reopen. The job verifies both parents and records the tree in the run summary. Strict status checks require an up-to-date branch. Refresh a stale branch before merging. Changes confined to README.md or Markdown under docs/ get the whitespace check only. Unknown paths run the suite. A separate declaration workflow handles edits without restarting tests. There is no push-to-main suite. Keep the required PR rule and strict checks enabled. Manual reruns and reopening a PR can still request another run.

## Run a review

[AGENTS.md](../AGENTS.md#reviews) says which reviews a change needs. Commit the change first. Then prepare two files:

- **`$ISSUE`** is the issue, exported from the tracker and not edited. For a GitHub issue, use `gh issue view <number> --json title,body,comments > "$ISSUE"`. If the request came in chat, quote it in the issue first.
- **`$NOTES`** is anything you add, such as the results of your checks or a discussion the reviewer needs. Leave out other reviewers' findings. Reviewers see it labelled as yours.

Build the prompt for the skill named in `$SKILL`. Stop if any part of it fails:

```sh
git fetch origin && {
  git show "origin/main:.agents/skills/$SKILL/SKILL.md" &&
  printf '\nThe request, quoted from the issue:\n\n' &&
  cat "$ISSUE" &&
  printf '\nAdded by the author of the change, not the requester:\n\n' &&
  cat "$NOTES" &&
  printf '\nFollow AGENTS.md. Finish with approved, approved-with-observations or changes-requested.\nThe change is this branch against origin/main:\n\n' &&
  git diff origin/main...HEAD
} > "$PROMPT"
```

Run it from the repository root, in a new session each time. One defect review uses Opus and the other uses Sol. Use either model for the thermo-nuclear reviews.

```sh
CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 claude -p --model claude-opus-5-6 --effort xhigh \
  --setting-sources "" --strict-mcp-config \
  --tools "Read,Grep,Glob,Bash" --allowedTools "Read,Grep,Glob" < "$PROMPT"

codex exec --model gpt-6.2-sol -c 'model_reasoning_effort="xhigh"' \
  --sandbox read-only --ignore-user-config --ignore-rules \
  --disable apps --disable plugins - < "$PROMPT"
```

Both can read any file you can, and the Git history, but cannot change anything. They skip saved permissions, hooks and connected services, any of which could let a reviewer push or post. Opus also skips saved memory, which could hold the author's notes. They cannot run most tests or reach GitHub and the tracker, so put what they need in your notes.

Record each attempt in the [PR template](../.github/pull_request_template.md), including ones that failed or were superseded. Keep the prompts and reports out of public PRs and give a safe reference to each one. A review counts when it covered the whole change and ended in **approved** or **approved-with-observations**. Other reviewers cannot outvote a blocker. The maintainer can settle one. Quote that decision in the PR.

## When to repeat a review

- **After fixing a blocker**, repeat the review that found it. Repeat another review only if the fix changes something it covered.
- **After correcting wording, links or examples**, check the changed lines yourself.
- **After updating from the target branch**, repeat a review only if the update touches something the change depends on.

Keep the original verdict and commit in the evidence table and add a row for the follow-up.

## Rat Stack engineering checklist

Use these references to guide implementation and review. Prefer a focused compiler check, lint fixture or behaviour test over a new dependency.

- [Contracts](https://ratstack.sh/lore/one-capability-every-surface) and [next actions](https://ratstack.sh/lore/hateoas). Define each operation’s inputs, results, errors and approval metadata in Effect Schema. Separate contracts from handlers. Exercise the same success, refusal and allowed actions through every supported interface. Check permission again when executing.
- [Infrastructure](https://ratstack.sh/lore/infrastructure-as-effects) and [removable components](https://ratstack.sh/README.md). Keep provider bindings in adapters and Effect Layers. Check that removing an optional provider leaves the core usable. Removing a required binding should fail validation before deployment.
- [The fence](https://ratstack.sh/systems/fence). Give each new lint rule or gate script at least one permitted and one rejected example under the actual tool. A check that is itself a test needs none. Exercise duplicate work, missing evidence and privilege boundaries where appropriate. Keep checks scoped to their inputs.
- [Durability](https://ratstack.sh/systems/durability) and [deployment incidents](https://ratstack.sh/lore/shitrat-war-stories). Test interruption, replay and lost observations. A network failure at the observer cannot prove the workload failed. Check response status and decode the result before declaring success.

## Before opening any pull request

1. Commit the change on a feature branch, update it from the target branch and complete its [reviews](../AGENTS.md#reviews).
2. Copy the [PR template](../.github/pull_request_template.md) outside the working tree. Record the results, mark each completed review with `[x]` and replace each `HEAD_SHA` with the full output of `git rev-parse HEAD`.
3. Run `bun run prepr /path/to/pr-body.md`. This checks the clean tree, declarations and whitespace against `origin/main` (override with `BASE_REF`). Open the PR with the same body once it passes. Repeat after any new commit.

GitHub checks the same declarations with the target branch's script when a PR opens, changes or is edited. That proves the lines are there for this commit. It cannot prove the reviews happened, so whoever approves the PR checks the evidence. A PR can change the workflow that runs the check. Compare workflow changes with the target branch before approving them.

Only PRs targeting main produce the required Laranja quality check. Title and description edits run declarations alone. After retargeting a PR to main, reopen it or push a new commit to test the new candidate. A missing quality check still blocks merging. Keep edited events out of the quality workflow because a skipped run can displace the required status. Run `bash scripts/test-reviews.sh` after changing the declaration check.

## Domain values

The compiler checks the actual domain contracts in `tests/domain.test.ts` during type checking. The tests also exercise decoding and the wire representation. The Oxlint rule `effect-af/no-primitive-domain` flags direct primitive annotations on selected domain fields, parameters and aliases in source. This includes readonly arrays, literal field names and constructor parameters. A computed key like `[projectId]` is dynamic, so the variable name alone does not trigger a finding. The planted cases in `tests/effect-fence.test.ts` prove the rule runs. It cannot infer business meaning from arbitrary names or prove the origin of a string.

Start with a validating schema, apply a distinct brand, and derive the TypeScript type from its decoded value. Use the encoded form only for wire data. Validate the complete object at ingress and keep its types until serialisation. For example, two hashes may pass the same format check while identifying different things. A brand prevents accidental substitution after decoding. Runtime checks must still verify the hash against the correct input.

The architecture test checks direct `Schema.brand("ProjectId")` calls across `src` during the existing TypeScript syntax tree walk. It recognises named imports from `effect`, including `Schema as S`. It rejects nonliteral names and reports both files when a name is reused. Keep this import convention. The check is syntactic and does not resolve shadowing, indirect calls or re-exports.
