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

## Preview one candidate locally

Run the [compiled CLI](../README.md#try-a-local-preview-plan) in a trusted checkout. Try the [sample agreement](../examples/change.json) before supplying your own.

```sh
.local/bin/laranja preview examples/change.json --root examples/welcome --json
```

1. **Agree the outcome.** Supply a local UTF-8 JSON file up to 64 KiB, relative to the current directory or absolute. Use a short alphanumeric Change ID (hyphens and underscores allowed after the first character), a positive integer version, owner, intent, outcome, constraints, examples and evidence. Constraints can be empty. Include at least one example and one evidence item. The CLI rejects extra fields. Keep your agreed copy outside a candidate's control. The local CLI accepts the supplied agreement as input and cannot authenticate the owner or enforce amendment history.
2. **Choose the candidate.** Pick a static root from `laranja plan`, relative to the repository root. Use `.` for a root site. The preview reads the committed, non-empty `index.html` and optional sibling `styles.css` directly from one Git snapshot. Each must be a regular file up to 16 MiB. Use a relative stylesheet link. Other files stay private. The CLI runs no build scripts. The browser policy blocks scripts, forms and remote styles. Only review content you trust.
3. **Inspect the result.** The CLI binds to 127.0.0.1 on a random port and checks each served file over HTTP against its SHA-256 before printing the URL. Keep the process running while reviewing. Stop with Ctrl+C or SIGTERM. Treat the URL as private to the machine. Anyone on that machine with the URL can view the site. No cloud resources or credentials are required.

An agent reads one JSON line on stdout and keeps the child process alive. The receipt contains the full proposal (keep logs private), its raw file SHA-256 in `proposalDigest`, the Git `head`, service `root`, `artifactDigest`, temporary `url` and `nextAction` of `review-outcome`. To reproduce the artefact digest, concatenate one line per file in the order above. Each line contains its filename, one space, the lowercase hex SHA-256 of its bytes and a newline. SHA-256 that UTF-8 manifest and encode as lowercase hex. The address and proposal are excluded from this content digest.

Start another process for another candidate. Compare the same proposal digest and examples, even if a contributor reused the version number. Existing previews remain pinned when HEAD moves. A successful response proves byte delivery at startup only. Reviewers still need to assess the outcome. This local receipt grants no selection, promotion or release authority.

## Run the onboarding example offline

Run `bun test tests/onboarding.test.ts tests/outcome-record.test.ts`. The [C-24 proposal](../tests/outcome-studio-fixture.ts) sets eight checks for [two synthetic candidates](../tests/onboarding.test.ts). One restores a draft at sign-in. The other also requires a fresh link that works once. Redemption consumes the link even if the response is lost. After another interruption the applicant must save the fields again to get a new link. Each has a separate in-memory store. Both use the gateway’s Access verifier with locally signed test identities.

A new signed session stands in for another device. A test clock advances draft age without changing the verifier’s clock. These checks cover restored fields, expiry, account isolation and permission changes. They leave hosted sign-in, link delivery and database isolation for a deployment trial. The [measured outcome](outcome-evidence.md#c-24-acceptance-example) still misses its target even when both candidates pass.

## Compare candidates on Artifacts or GitHub

[Open a native Change](native-changes.md) to compare separate forks of a verified base, record manual evidence and export the selected revision. For existing GitHub branches, [connect a GitHub App](github-changes.md) to compare the same proposal against those commits. The operator keeps a private local receipt. A refresh checks the current source before further work.

## Keep the agreement stable

Bind each candidate and its evidence to a version of the agreed proposal. Authors can suggest amendments. Only an authorised decision can revise the agreement. Preserve the earlier version and reassess affected checks and approvals. A candidate cannot relax its own acceptance criteria or silently change the target after seeing results.

Compare working previews against the same examples. Record the selected revision, alternatives, trade-offs and decision maker. A new push or combination needs review for the new revision. Reuse matching technical inputs where policy permits. Keep selection, integration, release approval and traffic changes separate.

### Rehearse an amendment offline

Run `bun test tests/proposal-amendment.test.ts`. The [offline decision](../src/hosts/proposal-amendment.ts) uses synthetic signed Access identities and the project’s existing Change approval check. The reviewer must be a human with current approval permission, distinct from the drafter and each candidate author. The review digest binds that reviewer to the complete Change, proposed replacement and authenticated attribution. The receipt records the prior proposal, replacement, reason, reviewer, newly stale evidence and any displaced selection. Keep the receipt private. Review the new candidate pins before selecting again.

The trusted host must independently resolve the issuer, audience, draft author and all authenticated contributors at the exact revision and generation of every candidate. Resolve all human subjects to stable person IDs, including the reviewer and the responsible human for each service identity. Neither a second account nor a service account can make the same person independent. The Change records the person ID and the private receipt records the signed subject. Reject missing or ambiguous attribution. Never accept these facts from a candidate or reuse attribution from an earlier head. Re-read the current Change and verify the actor and grants at decision time. Serialise the decision with source updates and store the receipt and Change together. Keep the exact schema-encoded proposal bytes returned in the receipt. Their digest binds subsequent candidate pins. Reformatting the file changes its digest even when the fields match. The local example exercises the decision only. Hosted persistence and client integration remain open. Source sync still cannot adopt an amendment.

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
