# Laranja architecture

**Run your private stack as easily as a static site.** A person or an agent describes an outcome, compares working solutions and follows the selected release into production. Each client shows what is running, what changed, what needs attention and what the caller can do next.

This document records the agreed design, the current implementation and the order for closing the gaps. Read it when starting or resuming work. The [delivery order](#delivery-order) is stable across sessions. Use the owning issue for current progress. A new deployment or an experiment alone cannot change these decisions.

## What runs today

The public pilot builds a Worker and a native Bun CLI, archives immutable bytes in R2, provisions a private preview and verifies it through Cloudflare Access. It has **three distinct operations**.

| Operation | Current authority and evidence | Gap to close |
| --- | --- | --- |
| [Static site](automatic-previews.md) | The gateway checks grants, receipts and evidence. A conditional R2 write advances a single release generation. An eligible verifier must be distinct from the promoter. | The release key is installation-wide. The import path derives identity from a GitHub repository and folder. It cannot represent competing solutions to one outcome. |
| [Gateway](gateway-updates.md) | A protected branch watcher on a Linux host builds in isolation. Terraform provisions a private candidate. An independent operator CLI rechecks the approved plan, archived pair, live deployment and recovery bytes before switching traffic. | An application generation does not describe the serving gateway version. Record the deployment receipt and observed version against the same Change. |
| [Runner](runner-updates.md) | The host stages a matching CLI. An operator requests it via dashboard, CLI or MCP. A separate supervisor verifies readiness and restores the previous binary on failure. | Link the running binary, offer and recovery report to the platform release while retaining the host’s independent rollback capability. |

The [native Change CLI](native-changes.md) keeps a scoped proposal, alternatives and decisions in an operator-held receipt. It forks a verified Artifacts base, submits commits and exports a selected candidate without GitHub. The [GitHub App adapter](github-changes.md) reads an explicitly connected repository into the same Change contract and processes saved signed pushes. Both CLI paths require serialised local receipts. Hosted release authority remains separate.

The TypeScript gateway runs on a Cloudflare Worker. It uses Effect UI to render production status and preview rows on the server at `/p/`. The page shell, import form and runner panel retain their script-free HTML templates. With preview read and production status, the dashboard, CLI and MCP share one Effect Schema for the static site [release handover](automatic-previews.md#hand-a-preview-to-another-reviewer). Preview-only readers see no production data. The handover adds no writes. The gateway still checks each release command before changing traffic.

With an explicit project scope, the [hosted Change coordinator](hosted-changes.md) accepts an operator report from either source adapter. Effect UI, CLI and MCP compare the same pins, approve a revision and let a different principal select it. A trusted publisher can [preview a selected static site](hosted-changes.md#publish-the-selected-site) from a pinned Git checkout. The CLI rereads the selection around publication. A designated verifier can bind a private static preview and its byte check to one exact candidate generation. The three clients expose the ticket only while validation succeeds. One conditional R2 journal serialises each Change independently of the environment release decision. Reports are snapshots. A moved head becomes stale on the next sync. For scoped static releases, the gateway binds the selected pin and its verified receipt to release evidence. It checks the decision again before admitting promotion. A trusted verifier checks integration inputs when the merge SHA differs. Source polling, proposal amendments and atomic coordination across journals and releases remain open.

The [signed environment rehearsal](../engineering/coordinator/README.md#selected-site-delivery) takes the original gateway proof and bundle through Alchemy.Domain in a local Durable Object. It checks the current selection before each external write and rebuilds D1 history after an observed switch. The [shared production view](../engineering/coordinator/README.md#production-clients) and the signed rollback path use that same coordinator. The gateway verifies HTML and CSS against the coordinator’s acknowledged target without a provider call on settled reads. Pending switches still require provider confirmation. A [nominated recovery operator](../engineering/coordinator/README.md#if-the-rollback-operator-loses-access) can complete the exact reserved rollback if the first operator loses authority before dispatch. The [static origin](../engineering/coordinator/README.md#static-origin) uses a separate R2 bucket with conditional writes and read-back. The local signed test runs it in Workerd with a synthetic observer. Fault injection uses a separate fixture. Production still uses the gateway writer. LAR-4 requires a live single-writer handover before activating the coordinator.

The [paired platform rehearsal](../engineering/coordinator/README.md#worker-and-runner-authority) checks the selected release before the independent updater switches the Worker or the gateway requests the runner CLI. The three clients read redacted paired evidence from that environment. The signed coordinator still relies on an independent operator to admit the exact plan and publish trusted records. Provider mutation and supervisor recovery remain separate. The hosted installation has not switched to this path.

For a Change with a [manual percentage goal](outcome-evidence.md), the dashboard, CLI and MCP share one assessment tied to the production digest and generation. Recording a result or accepting a shortfall adds evidence. Neither operation grants release authority or changes live health.

MCP can also list and import previews, read the handover and inspect and request runner updates. Eligible operators can [promote or roll back static sites](automatic-previews.md#release-from-mcp) through the same release writer as the dashboard and CLI. Hosted comparisons include the decision history, preview check failures and the caller’s effective preview permissions. Agents can [resume decisions](hosted-changes.md#resume-change-decisions) from the Change journal and reload the latest comparison after a gap. The [project operations](../src/hosts/project-operations.ts) declare input and output schemas, tool metadata, CLI commands and grant checks together. The dashboard renders the same service results. Operators can [plan and confirm project preferences](project-config.md), [wait for a Change](watch-events.md) and [check production files independently](observation.md). Observations are short-lived measurements from a separate verifier. They cannot approve a release or prove the intended outcome. Continuous observation, Git-managed settings, deployment-phase notifications and automatic recovery remain open. The public bootstrap is a [launcher](bootstrap.md), with independent installation and recovery still to prove.

## Target architecture

```mermaid
flowchart TD
  clients["Effect UI · Bun CLI · MCP"] --> api["Access identity + shared Effect API"]
  api --> change["Change · proposal · candidates · evidence"]
  sources["Artifacts · GitHub App · local Git"] --> change
  change --> build["Optional build or trusted artefact intake"]
  build --> archive["R2 immutable artefacts and manifests"]
  archive --> env["Environment Durable Object · Alchemy.Domain"]
  api --> env
  env --> pointer["R2 conditional desired revision"]
  env --> work["Workflows and Queues · scoped execution"]
  work --> targets["Cloudflare edge · private Kubernetes"]
  targets --> observe["Independent health observer"]
  observe --> env
  env --> index["D1 history and incident views"]
  index --> api
```

Arrows show information flow. Storage never grants permission. Only the environment coordinator decides whether a release command can proceed. Introduce durable waits and queued dispatch when the corresponding operation needs them. Keep one owner for each retry and one trigger per service.

### The unit of work is a Change

A stable Change ID survives repository moves, rebases, superseded candidates and rollback. Version the proposal with owner, intent, outcomes, constraints, acceptance examples and evidence plan. A person or agent can draft an amendment. Adoption requires a separate authorised decision and a record of what evidence became stale. The candidate cannot relax its own acceptance criteria.

A candidate records its specification, contributor, base, immutable revision, source roots, build inputs, tests and artefact digests. A single candidate and manual outcome evidence suffice for small changes. Preserve alternatives and the selection reason when there are several. Keep selection, integration, release authorisation and traffic changes separate. A push invalidates approvals tied to the old head. A combined candidate needs its own review. A passing build, healthy serving version and achieved outcome answer different questions.

### One source contract

Use Cloudflare Artifacts for new Cloudflare projects. Fork a verified base into isolated, short-lived candidate workspaces. Revoke access on closure and support Git export. A native Change must work without GitHub. Keep GitHub for public contributions and existing repositories through a GitHub App. Verify signed deliveries, repository and installation ownership, re-read authoritative refs and deduplicate late or repeated events. Use short-lived installation credentials scoped to connected repositories. Never expose those grants to arbitrary URL imports or fall back anonymously on refusal.

Keep local Git available. Store provider identifiers as scoped aliases. Migrate legacy receipts without conflating projects or assigning new authority to old links. [Public static imports](install-previews.md#optional-github-authentication) are a compatibility path. Their optional public-only credential and bounded cache do not constitute an installation connection.

### One contract for people and agents

**Design requirement.** An authorised agent must be able to complete its task unattended under its own identity.
People and agents in the same role use the same permissions and checks.
An independent authorised agent can verify another agent’s work.
Test the full workflow through recovery and cleanup without human approval,
interactive sign-in or a manual command on the agent’s behalf.

Authenticate through Cloudflare Access first. Resolve the individual human or service principal and any delegation server-side. An organisation owns connections and destinations. A team owns a project grouping services, possibly across repositories. Roles and collaboration grants apply to a project and environment. Bind each target to an allowed account, cluster or namespace. A path filter selects work and confers no rights.

Use one Effect Schema contract for Effect UI, CLI JSON and MCP. Decode identifiers into domain types. Return the Change, proposal version, candidate, target, operation, evidence, observed health with time, blockers and permitted next actions. Recheck permissions on every write. Redact secrets and separate the actor from any delegator. Configuration files and client commands share validation, planning, approval and revision checks. Git-owned settings change through a reviewed patch. Authorise resumable MCP events at delivery too. Reload current state after gaps.

### One release authority

For an uncertain pilot Import, the installation owner may delegate the
[staged status check](../engineering/coordinator/README.md#check-an-uncertain-import)
to one authenticated person or agent for one environment and exact order for up to
ten minutes. This lets automation reconcile a lost reply without a human
session. The original operator remains on the order. The temporary window
grants no command or approval rights. Close it after inspection and retire
this path with pilot handover.
Signed pilot handover accepts a person or agent with the same direct role.
The approver must be independent of both requester and operator. The
[handover rehearsal](../engineering/coordinator/README.md#handover-approval)
covers service identities through Restore. Each installation must establish
independent custody before enabling these roles.

1. **Prepare.** Record the target, artefacts, policy, verified inputs, compatibility and plan digest. Use [Alchemy.Domain](alchemy-domain.md) for release decisions inside one Durable Object per organisation, project and environment. An infrastructure adapter may use Alchemy to plan and apply resources. It cannot approve them.
2. **Reserve and authorise.** Journal the operation ID and exact inputs. An identical retry returns the prior outcome. Reject conflicting reuse, stale generation and competing reservations. When approval is required, bind it to a distinct authorised principal and the exact plan. Recheck both grants, evidence and freshness at execution.
3. **Execute.** Store immutable manifests in R2. Advance the desired pointer conditionally. Bind dispatch to the operation, generation and digest. After interruption, compare the journal, pointer and provider state before repeating an external action. A queue acknowledgement cannot establish success.
4. **Observe and recover.** An independent observer verifies the actual version, readiness and authorised route. Lost observation means unknown health. Ignore stale callbacks. Record recovery as a new generation selecting compatible retained bytes. Preserve failing evidence. Rebuild D1 projections from durable records. A stale projection cannot authorise an action.

Keep the bootstrap, independent updater, trusted policy and recovery bytes outside the replaceable workload. If sign-in fails while HTTP health is green, an operator must still restore access. Record the exact recovery receipt and reconcile it with the coordinator before ordinary writes resume.

### Delivery and operations

Direct delivery, external CI and Laranja-managed builds are per-service choices. Record skipped tests honestly. Reuse trusted results only for matching source, dependencies, toolchain, recipe, policy and trust scope. Explain duplicate work and its cost. Keep live migration safety, identity, integrity and readiness checks. For Laranja itself, stamp only verified integrated inputs. A merge alone never switches traffic. Keep the existing protected checks until a replacement proves equivalent enforcement. Risk scoring and decision models remain optional.

For a private stack, route the edge Worker through Workers VPC and an outbound tunnel to a scoped Kubernetes backend. A whole-stack candidate gets an isolated frontend, Worker identity, private API, namespace and seeded data. Reuse unchanged verified bytes while isolating runtime resources. Never bind a preview to production. Verify the exact backend identity, revoke access first on closure and independently prove denial and cleanup. Keep unrelated candidates working.

Surface one incident across clients. Preserve bounded, redacted logs, events, probes and restart evidence. Distinguish suspected cause from observed facts. Hold unhealthy candidates before traffic moves. After cutover, recover automatically only within explicit policy and compatibility limits. Keep the operator’s next decision small and verify the outcome separately.

## Delivery order

These are acceptance boundaries. Each may take several PRs. The issue tracker holds the current handover. Contributors without tracker access can follow the same order and record evidence in their PR.

| Order | Work | Evidence required to finish |
| --- | --- | --- |
| 1 · LAR-10 | Shared release contract and decision replay | Extract the gateway’s decisions. Exercise the selected Domain model offline. Compare the same histories, including legacy state, races, grant changes and recovery. Resolve discrepancies before changing writers. |
| 2 · LAR-11 | Environment coordinator and storage migration | Prove restart and one effective execution across crashes. Rebuild indexes. Rehearse cutover and recovery under real storage and permission constraints. |
| 3 · LAR-12 | Change identity and source adapters | Run two Artifacts solutions without GitHub. Repeat through a scoped GitHub App. Prove export, revocation, ref changes and stale approval rejection. |
| 4 · LAR-13 | Effect UI, CLI and MCP parity | Hand a Change between people and agents. Show the same scoped actions, blockers, evidence and history. Exercise denials, settings and event resumption. |
| 5 · LAR-4 | End-to-end release | From a clean checkout, build once and promote the verified site and Worker bytes. Use the same release contract to ship the platform, including runner receipts. |
| 6 · LAR-5 | Incidents and independent recovery | Lose observation, fail after cutover and break sign-in. Recover with the dashboard unavailable. Keep evidence and outcome history. |
| 7 · LAR-6 | Independent install and private stack | Install a pinned release, claim the owner once, ship its successor, restore access and run two isolated private candidates. Retire one and prove the other stays healthy. |

LAR-2 groups v1. LAR-3 established the earlier model and local tests. It does not certify the hosted path. After v1, LAR-7 groups managed container targets (LAR-8) and portable hosting, advanced scaling and agent workflows (LAR-9). Keep AWS optional.

## Migration and change control

During replay the existing writer stays authoritative. Shadow decisions have no provider credentials or write path. Before changing dependencies or bindings, prove the pinned builder and independent recovery CLI understand both versions. Preserve original receipts and compare legacy state with the new representation. Pause writes, drain or reconcile outstanding operations, fence the former writer and activate one coordinator. Verify the serving version, grants and history before reopening writes. If the check fails, reconcile external effects and restore a single compatible writer without rewinding generations.

For any proposed deviation, identify the affected invariant, user impact, alternatives, migration, recovery and acceptance test. Obtain a maintainer decision and update this document, owning issue and checks together. Record temporary exceptions with an owner and removal condition. Do not infer a permanent decision from a prototype, passing CI or a successful rollout.
