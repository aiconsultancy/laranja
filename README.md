# Laranja

An open-source deployment platform for humans and agents, from [AICD](https://aicd.io).

Laranja is in the design phase. There is no installable release yet.

## Bootstrap

Try the [Bash bootstrap guide](docs/bootstrap.md) to check a first installation plan locally. The installer will hand control to a pinned release once one ships. Until then, `install` exits before downloading or provisioning anything.

## One release across the stack

Push a branch to preview a website. Add a Worker for edge logic and connect a private API when you need one. The first target is Cloudflare, with a scoped runner and health observer for private Kubernetes backends.

A developer should be able to start a preview in the dashboard, ask an agent to check its logs over MCP and promote the same build from the CLI. All three clients share release IDs, permissions and approval history.

## Proposed product behaviour

Laranja would choose the [review depth](AGENTS.md#risk-based-reviews) and test timing from the impact of a change. Under adaptive policy, a low-risk presentation edit could merge after review and run affected checks on main. A tenant boundary change would need three independent AI reviews, an authorised human and a verified integration candidate before merge. Optional decision models could raise the risk tier. Repository policy sets the minimum.

Each release stamp would bind one main revision to its policy, complete passing checks, review evidence and immutable artefact digests. A failed main starts a fix-forward investigation and blocks new stamps for failing revisions. Production keeps serving the last healthy release. Protected production promotion needs fresh environment checks and separate approval by an authorised human independent of the author. An agent could follow each phase through [MCP Events](https://modelcontextprotocol.io/extensions/events/overview).

The planner would reuse identical work and warn before saving a plan with suspected repetition, explaining the extra cost and a safe correction.

## Test each set of inputs once

In the proposed product, people and agents share one release plan. Declare the services, their inputs and the checks they need. Laranja decides which work to run and explains each decision.

- For verified merges, test affected services on a candidate that includes the current base. A change to a shared library selects its consumers.
- On main, compare actual inputs with available evidence. Reuse matching evidence across commit IDs. Keep failures visible and withhold results for changed inputs.
- Promote the verified artefact by digest. Check current permissions, migration safety, target state and health at each rollout.

**Current repository rules.** Every PR here still requires an up-to-date branch, [merge-candidate CI](docs/quality.md#test-the-merge-candidate-once) and the existing review declarations. Optimistic merging is a product proposal only.

## First milestone

- Build a trusted commit and give it a preview URL without requiring GitHub Actions.
- Show which versions are running in each environment.
- Promote the tested artefacts after the required checks and approvals.
- Verify the live application and support rollback to a retained release.

## Release design

Read the [Alchemy.Domain trial](docs/alchemy-domain.md) for a proposed way to enforce release decisions, independent approvals and recovery.

## Development checks

Use Bun 1.5.0. For an optional local reproduction of CI, run `bun install --frozen-lockfile --ignore-scripts`, then `bun run check`. The [quality guide](docs/quality.md) covers formatting, type checking, Effect diagnostics and tests. Follow the [risk-based review policy](AGENTS.md#risk-based-reviews). Both [Cursor reviews](AGENTS.md#cursor-code-reviews) and `bun run prepr` are mandatory before opening a PR.

For Effect work, `bash scripts/install-effect-skills.sh` installs the two [pinned guidance skills](AGENTS.md#effect-skills) locally.

## Licence

[Apache License 2.0](LICENSE)
