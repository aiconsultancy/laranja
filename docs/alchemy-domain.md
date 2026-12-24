# Alchemy.Domain and release decisions

**Selected for v1.** [`@alchemy.run/domain`](https://alchemy.run/domain/) will govern one deployment environment. [Alchemy’s infrastructure API](https://alchemy.run/cli/api/) separately plans and applies changes. Both packages stay in the separately locked trial. The deployed gateway and CLI still use the root lockfile.

## Migration evidence

The [shared release slice](../src/release/index.ts) owns the static promotion and rollback decisions. The gateway supplies verified caller facts and reads and conditionally persists the release. The [offline model](../engineering/coordinator/environment.ts) exercises a separate candidate for the environment coordinator. It has no production binding or provider credentials. Keep its dependency lock separate until the trusted builder can consume and recover the new dependency set.

Run the [coordinator checks](quality.md#quality-checks) and [dependency transition rehearsal](dependency-transition.md) from a clean Git clone. LAR-10 compares decisions offline. Its synthetic inputs never authorise production. The same cases are acceptance fixtures for the LAR-11 durable host.

### How to interpret a replay

| History | Difference and resolution |
| --- | --- |
| [First deployment and legacy pointers](../engineering/coordinator/parity.test.ts) | Project the stored generation and serving digest into the [model snapshot](../engineering/coordinator/static-fixture.ts). Keep the original receipt unchanged. A missing proof grants no rollback, even after the next promotion. Allow a fresh verification of legacy bytes once. Reject another promotion of an already verified digest. |
| [Promotion and rollback](../engineering/coordinator/parity.test.ts) | The gateway can admit two decisions before the conditional write. The model blocks a competitor at reservation. Replay both serial orders and require the winner’s exact digest, generation and retained evidence. A caller with the losing generation must reload. |
| [Grants](../engineering/coordinator/grants.test.ts) | The authorised promoter maps to requester and the independent verifier to approver. Recheck both against current team grants. Removing the promoter or making the verifier a production admin blocks execution. A service identity with preview privileges alone cannot promote. |
| [Cancellation and observation](../engineering/coordinator/environment.test.ts) | An authorised operator can cancel a matching reservation before execution, even after revocation. A repeated operation ID returns its original receipt and cannot open it again. A new attempt needs a new ID. Once execution begins, reconcile it instead of cancelling. Accept a fresh observation only from a principal distinct from the requester, approver and executor. A failed attempt consumes a generation. Missing observation leaves the outcome unknown. |
| [Gateway](../engineering/coordinator/platform.test.ts) | Preserve the operator’s exact update digest, archived pair, source deployment and observed version. The updater relies on external approval. The model exercises the separate approval step. Recovery binds the original plan and the promoted deployment to a new operation. Refuse an unrelated deployment or stale observation. |
| [Runner](../engineering/coordinator/runner.test.ts) | The host names the offer by ID. The model also fingerprints its encoded contents, including both CLI digests, revision and expiry. A confirmed restoration keeps the previous CLI. The replay simulates an independent observation of the report. An actual host still needs to check the running executable. |

**Recovery policy.** One authorised operator can select the immediately preceding verified static pointer once. Its retained evidence identifies the rollback plan. The exact digest, evidence age, stored bytes and generation must match. This preserves the existing static permission. A gateway switch or other new execution plan follows the protected request and approval path. The independent recovery CLI and supervisor retain their emergency roles.

The host loads and hashes the original evidence bytes separately from the pointer. The model checks the evidence ID and artefact digest against that record on both promotion and rollback. Promotion also binds the candidate head, preview key, generation and verifier. A request cannot turn an ordinary execution target into a static site. Only a trusted static snapshot identifies the scope eligible for this recovery rule.

The [signed rehearsal](../engineering/coordinator/README.md#signed-static-promotions) applies these rules to static promotions in local workerd. It verifies synthetic Access assertions, resolves team grants and one-hop delegation, and journals the service and its human delegator separately. The runner must still establish current authority and the same verified candidate before each new write. A pending approval cannot survive policy replacement. Reconciliation can confirm a completed switch without repeating it. A separate observer reports health. The policy, import and report producers are test fixtures. The existing gateway remains the live authority.

The [fixture host](../engineering/coordinator/fixture.ts) scopes receipts by environment. The [local Durable Object](../engineering/coordinator/README.md#static-restart-rehearsal) persists accepted static decisions using the operation as the admission key. LAR-11 now covers replay across a local restart after reservation, cancellation, execution, failed observation and rollback. A missing observation leaves execution open. The [interruption rehearsal](../engineering/coordinator/README.md#interrupted-delivery-and-history) also covers a local R2 pointer, a synthetic provider that commits before losing its reply, and reconstruction of a D1 view from ordered decisions. The harness stops between effects and uses disposable local stores. It does not establish a live provider’s guarantees. A prediction alone cannot enforce single use. Prediction tests supply the starting snapshot and compare transitions. They cannot establish durable ordering or authenticate a provider. The host must derive the target, grants, plan, proof, observation and compatibility facts from trusted sources. Never accept these as client assertions. Keep the existing writers in charge of their respective targets until the [migration checks](architecture.md#migration-and-change-control) pass.

## One decision per environment

An [aggregate](https://alchemy.run/domain/aggregate/) holds the state and rules that must change together. Key it by organisation, project and environment. The dashboard, CLI and MCP all send the same commands. A human and an agent are distinct principals subject to the same checks. Keep one authority for reservations. The aggregate would take the place of hand-written coordination logic inside the environment object.

| Command | Decision | Recorded result |
| --- | --- | --- |
| Request R42 from generation 17 | Check the requester’s grant. Reserve operation P18 if idle. | Record the requester, environment, operation ID and immutable release inputs. |
| Repeat P18 or submit a competing request | Return the existing result for identical input. Reject a reused ID with different input or a competing promotion. | The original reservation remains. Staging is independent. |
| Approve P18 | Require another authorised principal. Bind the decision to the base generation, release digests, template and plan fingerprint. | Record the approver and exact plan approved. |
| Start generation 18 | Recheck both grants and compare a fresh plan with the approved one. Stop on revocation, stale generation or an uncertain comparison. | Authorise one execution. Changed inputs require fresh approval. |
| Verify generation 18 | Accept evidence only for the matching operation, generation and live versions. | Mark R42 verified only after the route and workload checks pass. |
| Recover R41 after failure | End the failed operation and use a new protected request with retained artefacts. | Generation 19 selects R41. A late success from 18 cannot complete 19. |

## From a decision to a deployment

A trusted runner creates the plan and releases its stage lock during review. Cloudflare Workflows handles waits and retries. The runner compares the new plan under a fresh lock, conditionally advances the desired pointer in R2 and applies the approved changes. A separate observer reports live health. An approval alone says nothing about whether traffic switched.

[Policy delivery can repeat](https://alchemy.run/domain/policy/). Persist operation and generation identifiers with execution results. On an interruption, read the current pointer and provider state before resuming. Never repeat an uncertain external write blindly. The model, object store and provider do not share a transaction.

## Remaining verification

1. Extend the [local writer handover](../engineering/coordinator/README.md#writer-handover) to a disposable cloud installation with an existing deployment. Cover the remaining gateway and runner histories. Compare settled versions, grants, generation and retained evidence before enabling writes.
2. Enforce the rules in command handlers. Use [verification](https://alchemy.run/domain/verifying-models/) to look for self-approval, two simultaneous promotions and decreasing generations. Record any [unsupported cases](https://alchemy.run/domain/verifiable-code/) separately. A proof about model state cannot verify a live identity provider or cloud call.
3. Exercise disconnected runners, replayed events, revocation during review and a crash between the pointer write and deployment. Verify recovery against observed versions.
4. Evaluate the [Durable Objects host](https://alchemy.run/domain/cloudflare/) first. Repeat the histories on [Effect Cluster with PostgreSQL](https://alchemy.run/domain/effect-cluster/) for private hosting. Compare bundle size, dependencies, operational cost and recovery with the plain Effect version.

Keep one authority for deployment state. Revisit the choice if verification or recovery cannot be made dependable.
