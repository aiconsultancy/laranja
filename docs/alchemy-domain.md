# Alchemy.Domain and release decisions

**Selected for v1.** [`@alchemy.run/domain`](https://alchemy.run/domain/) will govern one deployment environment. [Alchemy’s infrastructure API](https://alchemy.run/cli/api/) separately plans and applies changes. The quality toolchain can run without either package.

## Migration evidence

The [shared release slice](../src/release/index.ts) owns the static promotion and rollback decisions. The gateway supplies verified caller facts and reads and conditionally persists the release. The [offline model](../engineering/coordinator/environment.ts) exercises a separate candidate for the environment coordinator. It has no production binding or provider credentials. Keep its dependency lock separate until the trusted builder can consume and recover the new dependency set.

Run the [coordinator checks](quality.md#quality-checks) from a clean checkout. [Decision comparison](../engineering/coordinator/parity.test.ts) tests stale inputs, independence, revocation, changed inputs and the release selected after promotion and recovery. The static path treats an eligible verifier and a promoter as separate principals. The trial separates requester and approver. These are analogous constraints with different roles.

The static path commits the serving pointer in one write. One authorised principal can roll back the static pointer. The model requires a separate approver for recovery. It reserves, approves, starts and applies a synthetic observation. The fixture supplies authority and freshness. Independent observation and recovery from a stranded reservation remain unproved. It can record failed observation and a separate recovery request. No test yet establishes parity for those intermediate states, platform updates, runner receipts or a durable restart. Follow the [migration plan](architecture.md#migration-and-change-control) before changing authority.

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

## What the implementation must prove

1. Replay the table as stories in memory. Compare with a plain Effect decision function on exactly the same histories.
2. Enforce the rules in command handlers. Use [verification](https://alchemy.run/domain/verifying-models/) to look for self-approval, two simultaneous promotions and decreasing generations. Record any [unsupported cases](https://alchemy.run/domain/verifiable-code/) separately. A proof about model state cannot verify a live identity provider or cloud call.
3. Exercise disconnected runners, replayed events, revocation during review and a crash between the pointer write and deployment. Verify recovery against observed versions.
4. Evaluate the [Durable Objects host](https://alchemy.run/domain/cloudflare/) first. Repeat the histories on [Effect Cluster with PostgreSQL](https://alchemy.run/domain/effect-cluster/) for private hosting. Compare bundle size, dependencies, operational cost and recovery with the plain Effect version.

Keep one authority for deployment state. Revisit the choice if verification or recovery cannot be made dependable.
