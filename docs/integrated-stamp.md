# Rehearse a release stamp on main

Run `bun test tests/integrated-stamp.test.ts`. This [offline rehearsal](../tests/integrated-stamp.test.ts) tests the [release selection step](self-release.md#the-first-two-releases). Its synthetic main accepts later merges while a check is red. The [operator check](../src/hosts/integrated-stamp.ts) records the first unresolved failure of each required job. A repeat failure, missing result or skip keeps it open. Only a later verified pass for that job closes it.

The fixture requires both `quality` and `release-model` to pass on the selected main revision, even if neither has an open failure. It accepts one authoritative outcome per job and revision. Reviews and optional CI cannot fill a gap. It refuses to reuse a pass across revisions. Rerun checks on the exact integrated inputs after a mismatch.

## Operator boundary

The independent operator supplies a verified green baseline and up to 128 consecutive first-parent integrations on the same registered main branch. Supply the complete history or stop. Never drop older rows to fit. Authenticate the ref, source, check producers and their final outcomes independently of candidate code. Pin the latest integrated inputs and history digest outside that history. Advance the verification epoch on every relevant change, including withdrawal and restoration of authority. An unavailable or inconsistent source withholds the result.

Each outcome binds the exact review subject, suite execution, plan and available build manifest. The subject includes project, repository, base, integrated revision, diff and review policy. The trusted execution covers the check recipe, image, toolchain, runner, execution policy and trust scope. The operator must independently establish the build fingerprint from the integrated source, dependencies and trusted build recipe, and verify the plan digest including its target and compatibility constraints.

Obtain the digest of the complete verified review set from the independent review authority for that same subject. This presumes all applicable review requirements have been met, including distinct eligible reviewers and any required independent human. A declaration, a proposed review tier or a digest alone cannot establish that fact. The test substitutes trusted operator records for provider authentication and review collection.

The advisory stamp includes the pin, required checks and verified review digest. It requires the standard Worker and Linux CLI pair. The check locks the local build index, reloads the manifest, verifies both files by digest and checks the CLI architecture before rechecking the operator pin. Keep those bytes immutable outside the workload. The separately built coordinator is outside this rehearsal.

No stamp is published. There is no branch rule change, CI replacement, production approval or traffic switch. A hosted path still needs authenticated source and review adapters, durable history and atomic publication against current authority. Keep the existing protected checks and the [independent update and recovery path](self-release.md#the-first-two-releases).
