# Check for duplicate managed tests before saving

For [delivery and operations](architecture.md#delivery-and-operations), run [checkManagedDuplicate](../src/hosts/managed-duplicate.ts) before saving a plan. The offline helper compares one proposed managed test with one active trigger for the same selected service. It never saves the plan, suppresses a job, reuses a result or authorises a release. Client integration remains open.

Supply a trusted `ManagedTriggerHost` with these responsibilities.

- In `current`, check access before returning both complete [managed test setups](local-plan.md#compare-managed-test-results-offline) and an optional past measurement. Read authoritative state again on each call. The same candidate generation may have different refs and revisions. A different project, service, candidate or primary repository needs a separate selection.
- In `confirmed`, independently verify the full snapshot, including the resolved executions. Check that the triggers are distinct and would both schedule this work if saved. Exclude edits that replace the existing trigger. Never infer overlap from matching commands, keys or client claims.
- For a measurement, verify the original run, execution, result and elapsed milliseconds together against trusted runner evidence, including any required report. Use `null` in the absence of a measurement. Refuse unverifiable evidence, cancellations and timeouts. A failed test can still illustrate cost.
- In `authorized`, require current permission for both setups and any measurement. In `read`, recheck access for each contributing repository and supply complete immutable trees. Keep the selection, trees, evidence and grants stable through delivery. The helper rechecks permission and confirmation around tree reads and rereads the snapshot before returning advice. A failed comparison gives no answer.

When both tests are planned, the [comparison](../src/hosts/managed-integration.ts) recomputes both scoped fingerprints. A `duplicate` means both triggers would request the same work. Its cost is either the measured duration of one matching active run in milliseconds or `unknown`. Future savings and financial cost remain unknown. A `different` result means the inputs differ. A `held` result identifies a skipped test or a recipe awaiting review. Only the advice leaves the trusted host. Keep commands, input paths, pins, keys and run records private.

Run `bun test tests/managed-duplicate.test.ts` for the [synthetic examples](../tests/managed-duplicate.test.ts).
