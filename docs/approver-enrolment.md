# Rehearse second approver enrolment

After the [owner claim](bootstrap.md#rehearse-the-first-owner-claim), the independent operator nominates a different human for the protected Platform project. Run `bun test engineering/coordinator/approver-enrolment.test.ts` with both workspaces installed. The [offline handler](../engineering/coordinator/approver-enrolment.ts) records one enrolment receipt before the first protected change. It has no hosted route and grants no permissions.

## Confirm the nomination

The operator checks that the two people are independent, resolves the nominee’s stable issuer and subject, and retains the exact claimed record and verified installation plan. Bind a fresh, unique nomination ID to that record, the nominee, the production project scope, the current policy version and a limited window starting after the claim. Resolve the project and policy independently of the visitor. Never reuse a nomination ID or policy version for changed evidence. Withdraw a nomination by removing it from the trusted registration.

The nominee signs in again and confirms that ID in a same-origin POST. The existing Access verifier checks the assertion. This test also requires signed `laranja_enrolment`, `auth_time`, `identity_provider_id` and `email_verified` claims for that exact nomination and a single application audience. The sign-in must follow nomination and be less than five minutes old at submission. A refreshed session alone cannot confirm. These claims are synthetic. Before live use, prove equivalent signed confirmation, control of the protected origin and independent identity checks, including aliases. Keep assertions out of the journal.

The [coordinator rules](../engineering/coordinator/permissions.ts) require a designated verifier with preview access, no production Admin grant and a current, unrevoked permission. The drill excludes the observer, runner and anyone involved in a delegation. Independent emergency rollback requires a separate production Admin. The receipt cannot satisfy either a release approval or an emergency rollback. The [release authority](architecture.md#one-release-authority) must still check participants and their current grants against the exact plan.

## Recover after interruption

Keep the registration and receipt outside the workload. Under the shared installation lock, compare the live inventory, claimed binding, project, nomination and current rules with the reviewed snapshot. Require an empty receipt slot. Run the supplied time guard once, immediately before a single synchronous conditional insert. The grant and nomination must cover the whole submission second. Preserve the installation clock even on refusal. Recheck all evidence on a retry.

The synthetic operator compares in-memory policy data and uses one SQLite journal. Competing confirmations produce one receipt. A missing reply or readback leaves the result unconfirmed. Stop and read the private slot independently, comparing the entire receipt to the original nomination. Never clear or replace it. If evidence is uncertain, keep protected work closed and reconcile through the operator. Live cross-process locking, clock health, receipt custody and enforcement before the first protected change remain unproved.
