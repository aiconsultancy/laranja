# Laranja architecture

**Run your private stack as easily as a static site.** A person or an agent describes an outcome, compares working solutions and follows the selected release into production. Each client shows what is running, what changed, what needs attention and what the caller can do next.

This guide describes what runs today, the rules every change keeps and what to build next. It is a description, not a law. If it makes the product harder to use or stops an authorised agent from finishing its work, propose a change to it.

## What runs today

One Cloudflare Worker, the gateway, serves the public site, private previews and the dashboard. The CLI and MCP use the same gateway. Immutable files, evidence and release records live in one private R2 bucket. Cloudflare Access authenticates every private request.

| Part | How it works |
| --- | --- |
| [Previews](automatic-previews.md) | A watcher or an import publishes a static site to a private link that expires after 24 hours. |
| [Changes](hosted-changes.md) | A Change holds a proposal, its candidate solutions, approvals and the selection. Sources are [Cloudflare Artifacts](native-changes.md), a [GitHub App](github-changes.md) or local Git. |
| [Releases](cloud-preview.md#ship-a-change) | A verifier checks a preview. A different identity promotes it. One conditional R2 write switches production. |
| [History and rollback](cloud-preview.md#see-past-releases-and-roll-back) | Each release records who switched it, when and on what evidence. A production Admin can restore any earlier verified release. |
| [Observation](observation.md) and [outcomes](outcome-evidence.md) | A separate verifier measures the live files. A Change can record whether its goal was met. Neither blocks a release or a rollback. |
| [Gateway](gateway-updates.md) and [runner](runner-updates.md) updates | An operator CLI switches the gateway Worker. A supervisor on the build host switches the runner and restores the old one if it fails. |

A site is currently one `index.html` and an optional `styles.css`.

## Rules every change keeps

### People and agents are equal

An authorised agent must be able to complete its task unattended under its own identity. People and agents in the same role use the same permissions and checks. When a task needs independent verification, another authorised agent can do it. Treat a step that needs a human only because the caller is an agent as a defect.

### One release authority

The gateway is the only writer of an environment's release.

- **Two identities.** The verifier of a release and the identity that promotes it must differ. This stops a single mistake or stolen credential from reaching production. On a hosted Change, whoever approves a candidate also cannot select it.
- **Exact files.** Evidence is stored under its own hash and names the files by digest. Promotion and rollback both check the evidence and the stored bytes.
- **One atomic switch.** A release is a single conditional write that also records who made it. A request based on an old generation is refused, so nothing is lost when two callers race.
- **Rollback always available.** Any production Admin can restore an earlier verified release at any time. Never make rollback wait for health checks, a second person or the release that went wrong.
- **Safe to retry.** After a lost reply, the history shows whether the switch happened. Never repeat an external deployment without checking.

Keep gateway recovery outside the gateway. `rollback-self` and `reconcile-rollback-self` use the Cloudflare API, so they work when sign-in or the dashboard is broken.

### One contract for every client

Define each operation once in Effect Schema and use it for the dashboard, CLI and MCP. Decode identifiers into [domain types](quality.md#domain-values). Return the caller's permitted next actions. Check permissions again on every write. Keep projects and teams isolated.

### The unit of work is a Change

A Change keeps its ID across repository moves, rebases and rollback. Keep approval, selection, release and outcome separate. A new push invalidates approval of the old revision. A candidate cannot relax its own acceptance criteria.

### Untrusted code stays isolated

Build in an offline container with no deployment credentials. Keep deployment credentials out of the gateway and the candidate. Never connect a preview to production data.

## Build only what something uses

Add a mechanism when a real user journey needs it, in the same PR that puts it to use. A library that only its tests import is unfinished work. Before adding a check, a role or a recovery state, name the failure it prevents and who would meet it. If the answer is a state that the design itself creates, change the design.

Laranja is greenfield. Do not build importers, handover steps or compatibility paths for formats nobody uses. Keep the live site recoverable: a new gateway must read the stored release, and the previous gateway must still be able to run.

## What to build next

1. **Real sites.** Serve whole folders of built output, with images and scripts. Move the dashboard to its own hostname first, so a site's scripts can never act in it.
2. **Know when production breaks.** Check the live site on a schedule and tell the people and agents who can act.
3. **Install in one command.** Set up a new installation from a pinned release, then update it the same way.
4. **Open a Change with an ordinary role.** Today it needs account-level credentials.
5. **Private stacks.** Give each candidate its own frontend, Worker, private API and data, and remove them together.

LAR-2 tracks v1. Use the owning issue for current progress.

## Changing direction

Say what changes for users, what it replaces and how to go back. Get a maintainer's decision, record it on the owning issue and update this guide in the same PR. A prototype, a passing test suite or an earlier agent's wording does not settle a design.
