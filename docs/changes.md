# Change-driven development

**Change-driven development. Outcome-defined. Evidence-verified.**

A Change describes what should become true, for whom and why. It ties that agreement to the solutions tried, the decision to ship and the result people actually experienced. A branch, pull request or deployment can be replaced without losing the Change.

This is a product principle and a design for the shared dashboard, CLI and MCP contract. The [local planner](local-plan.md) currently compares committed trees. It cannot verify an outcome.

## Start with the smallest useful proposal

For a typo, “People see the correct product name on the welcome screen” and a screenshot may be enough. For a risky migration, specify the data invariants, recovery drill and evidence the reviewer will need. Let agents draft the details and ask the owner only about consequential gaps. A team can work entirely in Laranja or link an existing tracker.

The proposal records intent, intended outcomes, constraints, acceptance examples and the evidence required to decide. A candidate owns its implementation specification. Different specifications can satisfy the same proposal. One candidate is enough.

For example, our [self-release test](self-release.md) starts with this proposal.

| Question | Agreement |
| --- | --- |
| Why change anything? | An operator should be able to update Laranja without risking permanent lockout. |
| What should they be able to do? | Install once, use Laranja to ship its successor and recover even if sign-in fails. |
| What must stay true? | Preserve data, grants, audit history and an independent path to a compatible retained build. |
| How do we test it? | Break owner sign-in while the health endpoint stays green. Recover with the dashboard offline and repeat after an interruption. |
| What would convince us? | A matching release digest, an independently verified owner session and a recovery receipt showing one effective restoration. |

## Keep the agreement stable

Bind each candidate and its evidence to a version of the agreed proposal. Authors can suggest amendments. Only an authorised decision can revise the agreement. Preserve the earlier version and reassess affected checks and approvals. A candidate cannot relax its own acceptance criteria or silently change the target after seeing results.

Compare working previews against the same examples. Record the selected revision, alternatives, trade-offs and decision maker. A new push or combination needs review for the new revision. Reuse matching technical inputs where policy permits. Keep selection, integration, release approval and traffic changes separate.

## Follow one Change through production

**Proposed → Exploring → Implementing → Evaluating → Selected → Released → Observing → Verified**

If work stops, record **Abandoned** and why. If an authorised person or agent accepts a miss, close as **Shortfall accepted**. Neither counts as Verified.

These are milestones, not eight approval gates. A simple change can pass through several at once. A failed trial can return to exploration. A rollout can be reversed while the Change stays open.

| Evidence | Decision |
| --- | --- |
| Technical | Did the candidate satisfy the agreed examples and constraints? Identify the exact revision and checks, including anything skipped. |
| Operational | Is that release serving correctly? Verify the digest and user journey independently. An unreachable observer leaves health unknown. |
| Outcome | Did the intended result occur? Use the agreed evidence, from a human observation to a measured target. Record what remains uncertain. |

For a measured outcome, agree on the source, eligible population, baseline, target, owner and observation window in the proposal before implementation. Distinguish relative percentages from percentage points. For example, a 15% relative increase from 50% requires 57.5%. Reaching 52% is a 4% relative increase. A before-and-after comparison alone cannot establish cause.

Keep an incomplete window pending and missing evidence unknown. A missed target invites investigation, a linked follow-up or an explicit decision to accept the shortfall. Record the reason and retain the miss. Never relabel it as verified or trigger a rollback solely because the business target was missed. A live safety failure follows the recovery policy independently.

Technical and operational evidence are core v1 capabilities. Show the outcome and support a manual evidence record where appropriate. Automated business analytics are a later, optional integration. Teams can release without an analytics account, extra workflow, formal specification or waiting period.
