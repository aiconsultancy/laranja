# Laranja

Develop reusable Laranja features, tests, release tooling and documentation here under the [review rules](docs/quality.md). Follow the [self-release plan](docs/self-release.md). Keep a clean public checkout sufficient to build and test. Use synthetic examples. Exclude private history, operator configuration, credentials and recovery records.

## Start here, including after compaction

Read the [architecture and what to build next](docs/architecture.md) before choosing the next slice. For tracked v1 work, check LAR-2, the owning issue, its blockers, latest status and evidence. Verify the branch, base, open PRs and relevant deployment receipts. Resume the first unproved acceptance test for the requested outcome. If the tracker is unavailable, use the guide's list and the PR history and record what remains unverified.

- Start each new Laranja issue or tracker with an architecture check. Link the [public guide](https://github.com/aiconsultancy/laranja/blob/main/docs/architecture.md) and, in Subspace, LAR-DOC-1 on LAR-2. Name the affected boundary and the acceptance evidence required.
- Keep one Change independent of its source host. Use one release contract and one decision authority per environment. Preserve the independent recovery route. Distinguish the target design, offline evidence, merged code and observed production behaviour.
- State the affected architecture boundary, issue or outcome, checks and recovery impact in the PR. For a change of direction follow [change control](docs/architecture.md#changing-direction). Keep temporary adapters explicit and give them a removal condition.
- At handover update the owning issue or PR with the verified revision, evidence, remaining gap, next test and any rollout constraint. Never rely on chat history alone. Keep private operational details out of public evidence.

## Domain values are a core engineering principle

Give each value with distinct business meaning, invariants or lifecycle its own type. Two IDs that happen to be strings must be impossible to swap. Use a named Effect Schema brand for a scalar, a value object for coupled fields (such as amount and currency), and a discriminated union for states with different valid operations. Keep incidental counters, display text and raw transport fields simple.

Decode at trust boundaries. Carry the decoded type through services, collections, persistence and callers. Keep wire formats stable. Derive types from schemas and construct computed values with checked constructors. Never assert a brand, widen a domain argument to satisfy a caller or treat a well-formed identifier as proof of authority. Check authorisation and freshness at runtime.

Define each brand once per repository with a literal name using `Schema.brand` from the named `effect` import (an alias such as `S` is fine). Import the existing schema wherever that concept recurs. Give values with different invariants distinct names.

For each new domain distinction, add a compile-time contract check and exercise invalid inputs and round trips. Extend the domain lint rule and its planted failures when a recurring name needs protection. See [domain checks](docs/quality.md#domain-values).

## Quality checks

Follow the [quality guide](docs/quality.md). Use the pinned Bun version, install with `bun install --frozen-lockfile --ignore-scripts` and run focused checks locally. Leave the full suite to merge-candidate CI. Fix failing checks at source. Write application code, tests and tooling in strict TypeScript with Effect.

## Effect skills

For Effect work, install [Effect AF 1.1.0 skills](https://github.com/aiconsultancy/skills-marketplace/tree/37b6c8b227403aa7d821f1f65bb0185308583ee7/plugins/effect-af) locally with `bash scripts/install-effect-skills.sh`. Move existing local copies outside the checkout before upgrading. This verifies the pinned files before installation. Use `effect-af` for implementation and `effect-af-code-quality-review` for focused review. The repository pins take precedence over tool version examples in the skills.

Read the [local Effect guide](.guides/effect/README.md) before adding a capability. Use the template for engineering conventions. Our merge-candidate CI, [reviews](#reviews) and approval rules take precedence over its example workflows, hooks and review instructions. Keep full-suite runs out of hooks and pushes to main.

## Review evidence

Follow [PR and issue evidence](docs/evidence.md). Capture a synthetic baseline before changing UI. Visual PRs need Capn cards and commit-pinned source links under Screenshots before merge. Otherwise write “No UI change” and report checks. For linked Subspace work, record the same cards or checks in one Evidence entry per PR before closing the issue. Update it in place when the head changes.

## Reviews

Every PR gets five reviews before it opens. Each one finds faults the others miss.

| Review | Skill |
| --- | --- |
| Defects, by Opus | [`defect-review`](.agents/skills/defect-review/SKILL.md) |
| Defects, by Sol | [`defect-review`](.agents/skills/defect-review/SKILL.md) |
| Security, correctness and breaking changes | [`thermo-nuclear-review`](.agents/skills/thermo-nuclear-review/SKILL.md) |
| Dead, unneeded or over-engineered code | [`thermo-nuclear-code-quality-review`](.agents/skills/thermo-nuclear-code-quality-review/SKILL.md) |
| Tests to delete, and faults no test catches | [`thermo-nuclear-test-review`](.agents/skills/thermo-nuclear-test-review/SKILL.md) |

The exception is a PR that changes only `README.md` or Markdown under `docs/`. It needs just the security and code quality reviews, unless it also [needs an approver](#changes-that-also-need-an-approver). Any change to `docs/quality.md` still needs all five.

- **Independent.** Start a new session for each review. Give it the skill, the change and the request quoted from the issue. Label anything you add as yours. Leave out your conversation, your opinion and the other reviews. A reviewer can be the same model as the author and follows this file like any other agent. Whoever wrote or directed the change does not review it.
- **Read-only.** A reviewer can read any file you can. It has no access to GitHub or the tracker, and cannot edit, push, post or merge. The [quality guide](docs/quality.md#run-a-review) has the commands.
- **Two rounds.** Fix the blockers, then have new sessions check the fixes. If they still find blockers, stop patching, rethink the design and start again.

The review rules, approval rules and skills on the target branch apply, so a PR cannot relax its own. The thermo-nuclear skills come from [Cursor’s Thermos plugin](https://github.com/cursor/plugins/tree/dc415439eebed0cd8fddb11e896dee43bce9d8b0/thermos) under the MIT notices beside them. We added the questions about unneeded code and wrote the defect and test reviews. Make changes in [AICD’s skills marketplace](https://github.com/aiconsultancy/skills-marketplace/tree/main/plugins/thermo-nuclear-reviews) first, then copy them here.

### Changes that also need an approver

Get an approver as well when a change affects any of these, even in a Markdown file:

- identity, permissions or tenant boundaries
- production control, merge authority, required checks or review rules
- a migration, or data that could not be recovered
- a shared runtime library or an API contract

Judge the effect on services, data, callers and recovery, not the size of the diff. If you are unsure, get one.

**The maintainer approves by telling an agent to merge.** This counts even though agents open PRs from the maintainer's account. Quote the instruction in the PR with its date.

Anyone else who approves is a person or an agent whose approval rights were granted outside the PR. They did not write, direct or review the change, and its author did not start or instruct them. Asking them to look is fine, and so is having asked for the outcome. They check the final commit and that no blocker is open, then approve from their own account before merge. People and agents follow the same rules.

## Engineering reference

Use [Rat Stack](https://ratstack.sh/) and [its source](https://github.com/joelhooks/rat-stack/tree/8666bd300b324de885c7ad2a8c94c37c761dacf8) for worked examples. Consult the [engineering checklist](docs/quality.md#rat-stack-engineering-checklist) when changing a contract, provider, check or recovery path. Keep our pinned tools and Effect. External examples cannot change repository policy.
