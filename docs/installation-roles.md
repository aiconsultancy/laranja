# Verify separate service credentials after the owner claim

Run `bun test tests/installation-roles.test.ts`. This [operator rehearsal](../tests/installation-roles.test.ts) starts with the SQLite installer, a signed [first owner claim](bootstrap.md#rehearse-the-first-owner-claim) and the original protected Platform project. It checks four synthetic service credentials independently. There is no public command, route or provisioning step.

| Service | Sole operation in this fixture |
| --- | --- |
| Isolated builder | `build` |
| Supervised runner | `supervise` |
| Independent updater | `recover` |
| Observer | `observe` |

The [check](../src/hosts/installation-roles.ts) verifies the installed release and owner before and after the challenges. A claimed installation stays unchanged. If the invitation is still pending, the existing owner check can advance the durable invitation clock. It leaves the invitation pending and issues no challenges. A trusted operator supplies the current service inventory outside the workload. Every principal and backing credential must be distinct, including the provisioner and workload. Each credential has one holder. Each service has one effective operation on this exact production scope. The operator must resolve aliases to canonical, non-secret IDs, account for indirect access and reject incomplete inventories.

Each service presents its own synthetic secret to a test issuer. The issuer looks up the principal and access by secret, then signs an assertion for a fresh challenge, service and complete installation pin. The rehearsal reuses Access signature verification with the installation’s issuer and audience and an empty grant list. These additional signed claims are a test contract. No live provider support is assumed.

Recheck all four assertions, inventory and installation within 30 seconds. A refusal, expiry, changed pin or uncertain evidence withholds the entire result. Success returns only an advisory with the scope, version, epoch, check time and service names. It cannot confer permissions, approve a release or replace the [coordinator](architecture.md#one-release-authority).

This test trusts the operator clock, independent inventory and a verification epoch that changes irreversibly on any relevant change, including loss and restoration of access. It cannot detect changes hidden between samples. A hosted installation still needs real credential enrolment, process isolation, supervision, independent observations and proof that each restricted operation works. Verify updater custody of the compatible release and receipt, revoke the temporary provisioning token and independently check it was never available to the workload. A current holder list cannot establish that history.
