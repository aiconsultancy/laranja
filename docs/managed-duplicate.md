# Check for duplicate managed tests before saving

For [delivery and operations](architecture.md#delivery-and-operations), run [checkManagedDuplicate](../src/hosts/managed-duplicate.ts) before saving a plan. The offline helper compares one proposed managed test with one active trigger for the same installation, project, service, candidate generation, root and primary repository. The refs and revisions may differ. It never saves the plan, suppresses a job, reuses a result or authorises a release. Client integration remains open.

## Confirm trigger overlap

Use a separate trusted `ManagedTriggerHost` instance for each comparison. Bind both trigger identities privately. Load authoritative configuration, grants and runner evidence before the synchronous checks. Keep them current and stable through delivery.

- In `current`, check access and reread both complete [managed test setups](local-plan.md#compare-managed-test-results-offline) and the optional past measurement. Supply `null` when no measurement is available.
- In `confirmed`, independently verify both setups and any resolved executions. Check that saving would leave two distinct triggers enabled for the same event. Confirm that both would schedule work for that event **if both tests were runnable**. This check requires no execution. A skipped test or a recipe awaiting review can still have an enabled trigger. Leave recipe eligibility to the planner. Reject replacements, disabled triggers and disjoint events even when the setups match.
- In `authorized`, require current permission for both setups and any measurement. In `read`, recheck access for each contributing repository and supply complete immutable trees. The helper rechecks permission and confirmation around tree reads and rereads the snapshot before returning advice.
- In `verifiedRun`, confirm that the selected active trigger produced this exact run. Check its execution, result and elapsed milliseconds together against trusted runner evidence, including any required report. Return false on uncertainty, cancellations or timeouts. A failed test can still illustrate cost.

## Interpret the advice

A `held` result identifies a skipped test or a recipe awaiting review. When both sides are held, the proposed side takes precedence. When both tests are planned, the [comparison](../src/hosts/managed-integration.ts) recomputes both scoped fingerprints. A `different` result means the inputs differ. A `duplicate` means both triggers would request the same work.

Only a verified run matching the active trigger’s exact current pin, execution, fingerprint and result key can supply its duration in milliseconds. An older pin, an ineligible run or missing proof leaves the duplicate warning in place with `unknown` cost. Future savings and financial cost remain unknown.

Loss of access or a malformed or changing snapshot stops the comparison, including when a measurement changes during the check. The `changed` phase also covers incompatible selections such as different candidate generations. Check the selection before retrying. Keep commands, input paths, pins, keys and run records private.

Run `bun test tests/managed-duplicate.test.ts` for the [synthetic examples](../tests/managed-duplicate.test.ts).

The [command replay rehearsal](../tests/managed-command-replay.test.ts) runs a fixed Bun test, reopens its journal and compares two synthetic triggers before requesting the integrated test. A matching pass or failure shows the recorded elapsed time. Contradicting the exit result, changing the measured duration or withdrawing the in-memory report verification record hides the cost. Replacing or disabling the proposed trigger or changing its event prevents advice. Changing the lock file requires a second run. The trigger bindings and permissions are fixtures. Advice never decides reuse. The journal requires current grants and a verified original report.

Run `bun test tests/managed-command-replay.test.ts` with the pinned Bun version.
