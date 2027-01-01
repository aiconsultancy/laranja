# Laranja

**Run your private stack as easily as a static site.**

An open-source deployment platform for humans and agents, from [AICD](https://aicd.io).

**[Change-driven development. Outcome-defined. Evidence-verified.](docs/changes.md)** Agree what should improve and how to tell. Laranja is designed to let people and agents try different solutions against that agreement, follow the selected release into production and check whether it helped.

**Our v1 milestone is to [build Laranja on Laranja](docs/self-release.md).** Install the first release once, then use it to build, preview and ship the next one from this public repository. An independent updater must still be able to recover the installation if sign-in breaks.

Development is under way. There is no installable release yet. See the [architecture guide](docs/architecture.md) for what runs today and the evidence required for v1.

## Create a private preview in the dashboard

On an [installed gateway](docs/install-previews.md#create-a-preview-in-the-dashboard), sign in at `/p/` with preview Developer or Admin access. Choose **Try the example** to preview this repository’s welcome page. For your own static site, enter a public GitHub repository and site folder, then choose **Connect repository** and **Open private preview**.

The gateway takes a snapshot of `index.html` and optional `styles.css` from the default branch. The link lasts up to 24 hours and requires preview access. Choose **Create fresh preview** to check for changes. For automatic updates, [set up a watcher](docs/automatic-previews.md).

You can also [import the same site from the CLI or MCP](docs/automatic-previews.md#import-a-public-site). With preview publishing access, run `laranja import-preview aiconsultancy/laranja --root examples/welcome` or call `import_preview` with the same repository and folder. All three clients share the private link when the files are unchanged. A verifier can [reproduce the proposal and check the served files](docs/automatic-previews.md#check-an-imported-preview) without another import.

To [hand a preview to another reviewer](docs/automatic-previews.md#hand-a-preview-to-another-reviewer), run `laranja handover --json` or call `release_handover` through MCP. Each caller sees the release evidence, blockers and next steps allowed by their own grants. Eligible operators can [promote and roll back from MCP](docs/automatic-previews.md#release-from-mcp). Run `laranja history` to see [who released what, and restore any earlier release](docs/cloud-preview.md#see-past-releases-and-roll-back).

With [hosted Changes](docs/hosted-changes.md) enabled, open a Change in the dashboard, run `laranja change hosted compare CH-12 --json` or call `compare_change`. Approve a revision and hand it to another person or agent for selection. Open **Decision history** to see who chose which revision. From a trusted clone, [publish the selected static site](docs/hosted-changes.md#publish-the-selected-site) and pass its private preview to a verifier. Agents can [resume after a disconnect](docs/hosted-changes.md#resume-change-decisions).

Choose **Settings and evidence** to [configure preview reviews](docs/project-config.md) or inspect the [latest external production check](docs/observation.md). From a Change, [wait for an update](docs/watch-events.md) from another person or agent. The same operations are available through the CLI and MCP.

## Try a local preview plan

Build a standalone CLI from this checkout with Bun 1.5.0. It uses local Git metadata and works without a cloud account or a hosted Git service.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build:cli
.local/bin/laranja plan
.local/bin/laranja plan --base HEAD~1 --json
```

To [build Laranja’s gateway Worker and Linux CLI](docs/self-release.md#build-a-candidate-locally), use a trusted CLI on your path outside the candidate clone. With Docker running, check out the approved revision in that clone and run `laranja build-self "$APPROVED_COMMIT" --json`. Supply the full commit ID from the approval independently of the checkout. For continuous delivery, [watch a protected branch](docs/managed-successors.md) to dispatch builds and automatically provision and retire private previews. For a manual run, [archive both outputs and announce a private preview](docs/self-release.md#publish-a-pair-and-review-a-private-successor) on the running installation.

[Read the plan](docs/local-plan.md) to see which sites, Workers and packages a commit touches. This is a read-only estimate. It does not execute build scripts, deploy a preview or prove that tests passed.

## Try a Change preview

To compare two implementations without GitHub, [open one Change on Cloudflare Artifacts](docs/native-changes.md). Each contributor gets an isolated fork. You can export the chosen revision as a Git bundle. Teams already on GitHub can [compare branches with a read-only GitHub App](docs/github-changes.md).

From the same checkout, open the sample [proposal](examples/change.json) and preview its committed welcome page.

```sh
.local/bin/laranja preview examples/change.json --root examples/welcome
```

Open the printed loopback URL and check whether someone on a phone can see how to resume their application. Press Ctrl+C to stop. Use `--json` for the [proposal, revision, verified artefact digest and next action](docs/changes.md#preview-one-candidate-locally). This first local preview supports static HTML and CSS.

## Share a Cloudflare preview

Use [the isolated build guide](docs/cloud-preview.md) to prepare Docker and an operator account. Add `--build` to compile and store the Worker locally, or `--cloudflare` to share a temporary **public** workers.dev URL. The CLI checks the served bytes before showing the URL. Keep the command running and press Ctrl+C to remove the preview.

For a public static site, [configure a persistent R2 gateway](docs/cloud-preview.md#persistent-previews-and-releases). Use `--persistent` for a private 24-hour review. For production, [register the verified automatic preview](docs/cloud-preview.md#ship-a-change) against the intended merge revision and release generation, then promote those exact bytes with a separate administrator. The persistent gateway uses [team grants and Cloudflare Access](docs/team-access.md) for private previews. Promoted content stays public.

## Preview a branch automatically

[Set up a watcher](docs/automatic-previews.md) once on a trusted runner. After a push, open `/p/`, run `laranja previews` or call `list_previews` over MCP to [review the same private preview](docs/automatic-previews.md#find-a-preview). [Install a gateway in your own Cloudflare account](docs/install-previews.md) with a fresh Access application and private storage.

```sh
laranja watch ../change.json --root examples/welcome --branch changes/42
```

## Bootstrap

Try the [Bash bootstrap guide](docs/bootstrap.md) to check a first installation plan locally. The installer will hand control to a pinned release once one ships. Until then, `install` exits before downloading or provisioning anything.

## One release across the stack

Push a branch to preview a website. Add a Worker for edge logic and connect a private API when you need one. The first target is Cloudflare, with a scoped runner and health observer for private Kubernetes backends.

A developer should be able to start a preview in the dashboard, ask an agent to check its logs over MCP and promote the same build from the CLI. All three clients share release IDs, permissions and approval history.

## Choose who builds

**CI is optional.** Today a watcher or an import publishes a static site from Git. The design lets you choose how each service gets its artefact.

- **Direct deployment** lets a person or agent supply a local build without Git or a pipeline. The dashboard can show a healthy site alongside “Tests · Not run”.
- **External CI** lets GitHub Actions, a private runner or another provider deliver an existing build. A passing result requires trusted evidence linking the producer, run and tested inputs to the exact artefact digest.
- **Managed CI** lets Laranja detect the project or run your build command and reuse matching results.

A new language only needs to produce a supported output. In each mode the design calls for verifying the artefact, caller and destination and reporting progress through the dashboard, CLI and [MCP Events](https://modelcontextprotocol.io/extensions/events/overview).

Self-hosted operators choose their own languages, review requirements, merge strategy and release gates. Laranja can leave PRs entirely with the repository. Risk scoring is optional. **Decision models are off by default.** No model account or API key is required. An operator can enable advisory suggestions or explicitly allow escalation to additional review.

## Configure a service

The proposed file, MCP tools, CLI and dashboard share the same settings, permissions and approvals. This example would deploy a local build and notify an agent as the deployment progresses.

```yaml
version: 1
project: marketing
environment: production
services:
  site:
    delivery: direct
    ci: "off"
    risk: "off"
    decisionModel: "off"
    notifications:
      deploymentPhases: all
```

An agent could discover settings with `config.schema`, read their effective values and origin with `config.get`, then preview a change with `config.plan`. The proposed `config.apply` operation rechecks the revision, plan, permissions and approvals. Where Git owns the configuration, it proposes a patch for review. Where Laranja owns it, an authorised change can apply directly. Store references to secrets in the file.

## How we want to run Laranja itself

Our design for this project favours testing each affected input set once. The planner should explain duplicate work and its cost. Under our proposed adaptive policy, a small change could merge optimistically and run checks on main. A tenant boundary change would require a verified candidate, two independent AI reviews at xhigh and an independent authorised approver, a person or an agent.

A release stamp would require complete passing evidence for the selected main revision, its review history, policy and artefact digests. If main goes red we fix forward while the last healthy release serves traffic. Protected production promotion would require fresh checks and independent approval by an authorised person or agent. Other installations can choose different rules.

**Current repository rules.** Every PR here still requires an up-to-date branch, [merge-candidate CI](docs/quality.md#test-the-merge-candidate-once) and the existing review declarations. Optimistic merging is a product proposal only.

## What our first release must prove

- Build a trusted commit and give it a preview URL without requiring GitHub Actions.
- Show which versions are running in each environment.
- Promote the tested artefacts after the required checks and approvals.
- Verify the live application and recover a compatible release with the dashboard and API offline.
- Repeat from a clean public checkout without any private source or build scripts.

## Development checks

Use Bun 1.5.0. For an optional local reproduction of CI, run `bun install --frozen-lockfile --ignore-scripts`, then `bun run check`. The [quality guide](docs/quality.md) covers formatting, type checking, Effect diagnostics and tests. Follow the [risk-based review policy](AGENTS.md#risk-based-reviews). Both [Cursor reviews](AGENTS.md#cursor-code-reviews) and `bun run prepr` are mandatory before opening a PR.

For Effect work, `bash scripts/install-effect-skills.sh` installs the three [pinned guidance skills](AGENTS.md#effect-skills) locally.

## Licence

[Apache License 2.0](LICENSE)
