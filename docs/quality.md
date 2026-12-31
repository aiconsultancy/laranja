# Quality checks

Pin Bun to the version in [`.bun-version`](../.bun-version). Run focused checks while developing. The full suite belongs to the pull request merge candidate. To reproduce it locally when diagnosing a failure, use the commands below. The platform’s build and deployment design remains independent of GitHub Actions.

```sh
bun install --frozen-lockfile --ignore-scripts
(cd engineering/coordinator && bun install --frozen-lockfile --ignore-scripts)
bun run check
(cd engineering/coordinator && bun run check)
```

| Command | What it checks |
| --- | --- |
| `bun run format:check` | Oxfmt verifies formatting and import order. Use `bun run format` to apply changes. |
| `bun run typecheck` | Effect-aware tsrs checks shared code, tests and lint tooling using separate type environments. Use `bun run typecheck:tsc` for compiler parity when changing the toolchain. |
| `bun run lint` | Typed Oxlint rejects warnings, unused suppressions, discarded Effects, nested runners, unchecked values and unsafe boundaries. |
| `bun test ./tests` | Runs the Bun suite, including architecture checks and isolated examples for each custom lint rule. |
| `bun run test:tear --seed 42 --runs 3` | Runs short sequences of root marker and lockfile edits through the CLI against disposable Git repositories. The merge check uses this fixed seed to include the markerless case. |
| `(cd engineering/coordinator && bun run check)` | Checks the isolated Domain model and compares shared release decisions with synthetic inputs. CI runs this once alongside the root suite. |
| `bash scripts/test-quality.sh` | Checks TypeScript-only sources, unchecked indexing, unexecuted test callbacks and the PR declarations. |
| `bash scripts/test-bootstrap.sh` | Exercises the [bootstrap launcher](bootstrap.md) against an offline synthetic release. Requires Bash, jq and shasum or sha256sum. |

The [package manifest](../package.json) and lockfile pin the tools. Check the [Effect compatibility table](https://github.com/Effect-TS/tsgo) when upgrading TypeScript, Oxlint and its type-aware backend. Use the wrapper scripts to keep Effect diagnostics active. CI uses Linux with glibc.

## Effect AF engineering standards

The [local guide](../.guides/effect/README.md) describes the source layout. The [architecture test](../tests/architecture.test.ts) checks declared boundaries using the TypeScript parser, including type-only dependencies. Run `bun test tests/architecture.test.ts tests/effect-fence.test.ts` when changing the policy. The compiler rejects direct returns of an unevaluated Effect from a synchronous Bun test. Write inline test callbacks. Use a block with explicit assertions and await any asynchronous work, or return `Effect.runPromise(check)` directly or at the end of a pipe. Bun accepts a promise containing an unexecuted Effect, which can silently skip assertions. The second test feeds the real linter valid and invalid files together in one isolated directory. It requires the expected rule on each bad example and no findings on the controls.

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

## Review evidence

Follow the [risk table](../AGENTS.md#risk-based-reviews) on the trusted base. A review covers a specific change. A commit, test run, PR checkbox or model name alone cannot establish that an independent reviewer approved it.

For Opus, verify Claude Code 2.1.280 or newer and a signed-in session. Use the ask-opus skill or the same read-only invocation below from the repository root. Supply a reviewed, sanitised prompt on stdin. Include the committed diff, constraints and observed test results. Ask for an independent verdict with file references. Never attach credentials or raw logs. Safe mode disables project customisations. Verify that property in the installed CLI. Keep the JSON response private.

```sh
claude -p --model claude-opus-5-6 --effort xhigh --safe-mode \
  --tools "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --no-session-persistence --output-format json < "$REVIEW_PROMPT"
```

Check the error fields, non-empty result and model usage. For Sol, explicitly request a fresh read-only `gpt-6.2-sol` subagent at xhigh against the same committed range. Keep each reviewer blind to the other's findings. Record a safe evidence reference such as the repository, head and ordinal of a private review record. Never post raw session identifiers. A reviewer that could access only part of the diff must identify the gap.

Use one row per attempt, including superseded attempts. Record the reviewed base, head and policy revision, plus the time in UTC and a non-secret reference to the reviewer output. For external reviews, distinguish a contributor's declaration from independently verified provenance. Keep raw prompts and reports out of public PRs. Verify the returned model and a completed response. A timeout, fallback to another model or missing result leaves that slot open.

Record **approved**, **approved with observations**, **changes requested**, **blocked** or **inconclusive**. Only the first two can count, and observations must be explicitly non-blocking. Resolve blocking findings through the original review or an authorised dispute process. A majority cannot silently cancel a blocker. Keep each verdict tied to the revision actually reviewed.

Today the agent follows this procedure and reports evidence on the PR. The executable declaration check validates the Cursor lines and applicable defect-review declarations against the head SHA. It cannot authenticate reviewer identities, count independent verdicts or change GitHub merge rules. A reviewer’s recommendation cannot authorise a release.

## When to repeat a review

Inspect the delta first. Use the smallest check that can establish the fix. Record the original head, new head, changed scope, verification and who checked it. Never relabel an old verdict as a review of a new SHA.

- For low-risk wording, links, examples and presentation corrections after non-blocking findings, check the changed lines and relevant links or rendering locally. Keep prior evidence for unchanged scope. Skip further model calls.
- For a blocker, request focused verification of the fix from the responsible reviewer or an authorised independent replacement. Other unaffected verdicts stand. Preserve the finding and its resolution.
- For changed behaviour or a new risk, reassess and obtain fresh coverage for affected responsibilities. If the base changed, compare the effective diffs and dependencies. Repeat the full review when the earlier scope cannot be established, the change is cross-cutting or trusted policy requires it. Never reuse revoked authority or bypass a required current-head approval.

Current-head Cursor declarations attest to combined coverage after both checklists have been applied. Independent verdicts keep their own SHAs. Branch checks still apply to every new head.

## Rat Stack engineering checklist

Use these references to guide implementation and review. Prefer a focused compiler check, lint fixture or behaviour test over a new dependency.

- [Contracts](https://ratstack.sh/lore/one-capability-every-surface) and [next actions](https://ratstack.sh/lore/hateoas). Define each operation’s inputs, results, errors and approval metadata in Effect Schema. Separate contracts from handlers. Exercise the same success, refusal and allowed actions through every supported interface. Check permission again when executing.
- [Infrastructure](https://ratstack.sh/lore/infrastructure-as-effects) and [removable components](https://ratstack.sh/README.md). Keep provider bindings in adapters and Effect Layers. Check that removing an optional provider leaves the core usable. Removing a required binding should fail validation before deployment.
- [The fence](https://ratstack.sh/systems/fence). Give each new enforcement rule at least one permitted and one rejected example under the actual tool. Exercise duplicate work, missing evidence and privilege boundaries where appropriate. Keep checks scoped to their inputs.
- [Durability](https://ratstack.sh/systems/durability) and [deployment incidents](https://ratstack.sh/lore/shitrat-war-stories). Test interruption, replay and lost observations. A network failure at the observer cannot prove the workload failed. Check response status and decode the result before declaring success.

## Before opening any pull request

1. Fetch the target branch. Commit the intended changes on a feature branch. Assess risk. Run both [Cursor reviews](../AGENTS.md#cursor-code-reviews) against the full diff and resolve blockers. Obtain independent AI verdicts when required by the tier. For later commits, follow the reuse limits above. High and Critical also require approval from an independent [authorised approver](../AGENTS.md#risk-based-reviews), a person or an agent who is not one of the two AI reviewers, before merge.
2. Copy the [PR template](../.github/pull_request_template.md) outside the working tree. Record the results, mark each completed review with `[x]` and replace applicable `HEAD_SHA` fields with the full output of `git rev-parse HEAD`.
3. Run `bun run prepr /path/to/pr-body.md`. This checks the clean tree, declarations and whitespace against `origin/main` (override with `BASE_REF`). Open the PR only after it passes, using the same body. Repeat after any new commit.

GitHub checks the declarations on PR creation, edits and new commits. The check compares the applicable lines with the PR head. It verifies the contributor’s declaration. The contributor remains responsible for performing both reviews and documenting the findings.

## Defect review declarations

Every agent records independent Opus and Sol defect reviews before a PR changing files outside README.md and docs Markdown. Changes to docs/quality.md also require both reviews, as does any other Markdown change whose tier requires them. Use xhigh effort for both reviewers, including critical work. High and critical changes require approval from an independent authorised approver, a person or an agent, before merge. Declarations attest to coverage through the named head. Keep original verdicts and hashes in the evidence table and apply the follow-up rules above. Never count the same principal twice. GitHub checks the declaration format against the base script. A pass does not show that the tier’s reviews were done. Maintainers verify reviewer identity, evidence and approvals. The PR workflow itself can change in a candidate. Treat workflow changes as critical and inspect them against the trusted base before approval.

Only PRs targeting main produce the required Laranja quality check. Title and description edits run declarations alone. After retargeting a PR to main, reopen it or push a new commit to test the new candidate. A missing quality check still blocks merging. Keep edited events out of the quality workflow because a skipped run can displace the required status. Run `bash scripts/test-reviews.sh` for focused fixtures.

## Domain values

The compiler checks the actual domain contracts in `tests/domain.test.ts` during type checking. The tests also exercise decoding and the wire representation. The Oxlint rule `effect-af/no-primitive-domain` flags direct primitive annotations on selected domain fields, parameters and aliases in source. This includes readonly arrays, literal field names and constructor parameters. A computed key like `[projectId]` is dynamic, so the variable name alone does not trigger a finding. The planted cases in `tests/effect-fence.test.ts` prove the rule runs. It cannot infer business meaning from arbitrary names or prove the origin of a string.

Start with a validating schema, apply a distinct brand, and derive the TypeScript type from its decoded value. Use the encoded form only for wire data. Validate the complete object at ingress and keep its types until serialisation. For example, two hashes may pass the same format check while identifying different things. A brand prevents accidental substitution after decoding. Runtime checks must still verify the hash against the correct input.

The architecture test checks direct `Schema.brand("ProjectId")` calls across `src` during the existing TypeScript syntax tree walk. It recognises named imports from `effect`, including `Schema as S`. It rejects nonliteral names and reports both files when a name is reused. Keep this import convention. The check is syntactic and does not resolve shadowing, indirect calls or re-exports.
