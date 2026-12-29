# Verify separate service credentials after the owner claim

Run `bun test tests/installation-roles.test.ts`. This [operator rehearsal](../tests/installation-roles.test.ts) starts with the SQLite installer, a signed [first owner claim](bootstrap.md#rehearse-the-first-owner-claim) and the original protected Platform project. It checks four synthetic service credentials independently. There is no public command, route or provisioning step.

| Service | Sole operation in this fixture |
| --- | --- |
| Isolated builder | `build` |
| Supervised runner | `supervise` |
| Independent updater | `recover` |
| Observer | `observe` |

The [check](../src/hosts/installation-roles.ts) verifies the installed release and owner before and after the challenges. A claimed installation stays unchanged. If the invitation is still pending, the existing owner check can advance the durable invitation clock. It leaves the invitation pending and issues no challenges. A trusted operator supplies the current service inventory outside the workload. Every principal and backing credential must be distinct, including the provisioner and workload. Both the provisioner and workload must explicitly list zero operations and zero scopes in this post-claim inventory. Each credential has one holder. Each service has one effective operation on this exact production scope. The operator must resolve aliases to canonical, non-secret IDs, account for indirect access and reject incomplete inventories.

Each service presents its own synthetic secret to a test issuer. The issuer looks up the principal and access by secret, then signs an assertion for a fresh challenge, service and complete installation pin. The rehearsal reuses Access signature verification with the installation’s issuer and audience and an empty grant list. Each assertion lasts at most 30 seconds and cannot outlive its backing credential. Use an isolated audience before hosting so an assertion cannot be replayed as a gateway credential. These additional signed claims are a test contract. No live provider support is assumed.

Read the existing invitation clock watermark from the operator journal with the inventory. It must cover the owner binding and cannot exceed the entry time. Recheck all four assertions, inventory and installation within 30 seconds. Both installation checks, the four challenges and delivery share one ordered sequence of wall clock readings and one of monotonic readings. A clock reversal invalidates the run even if an expired assertion would appear valid again. A refusal, expiry, changed pin or uncertain evidence withholds the entire result. Success returns only an advisory with the scope, version, epoch, check time and service names. It cannot confer permissions, approve a release or replace the [coordinator](architecture.md#one-release-authority).

This test trusts the operator clock, independent inventory and a verification epoch that changes irreversibly on any relevant change, including loss and restoration of access. It does not advance the claimed owner’s watermark. It cannot detect changes hidden between samples or retain a later observation across runs. A hosted installation still needs real credential enrolment, process isolation, supervision, independent observations and proof that each restricted operation works. Verify updater custody of the compatible release and receipt, revoke the temporary provisioning token and independently check it was never available to the workload. A current holder list cannot establish that history.
