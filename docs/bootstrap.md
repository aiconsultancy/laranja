# Bootstrap Laranja

**Current status.** The Bash launcher, local plan and offline contract tests are available. This checkout has no published control plane or release CLI. The empty release list makes `install` stop before any download or cloud change. The login and self-management flow below is the implementation contract for the first release.

## Try the local plan

Run from a reviewed checkout of [the open-source repository](https://github.com/aiconsultancy/laranja). Use Bash on Linux, macOS or WSL.

```bash
bash bootstrap.sh plan \
  --account aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --host deploy.example.org \
  --owner owner@example.org
```

The local plan validates the account ID, hostname, owner address and platform and reports the pinned version if available. It cannot verify DNS, permissions or existing cloud resources. Run `bash scripts/test-bootstrap.sh` to exercise the release handover offline with synthetic inputs. Tests require `jq` and either `shasum` or `sha256sum`.

## Rehearse inspection offline

Run `bun test tests/installation.test.ts` with the pinned dependencies. The [inspection code](../src/hosts/installation.ts) uses a synthetic read-only provider in these tests. It has no live CLI binding yet. The plan binds the requested account, hostname, owner and version to the verified CLI digest, active zone, Access issuer, human subject and intended policy digest. Retry on the same platform with the same verified binary. A change to any of these inputs invalidates the plan.

Every inspection and confirmation needs fresh reads. Do not reuse cached evidence. The live adapter must obtain the verified CLI digest from an independent handover or by measuring the running executable.

The trusted reader must independently establish permissions and resolve the owner email to one eligible human in the configured provider. Bind that stable issuer and `user:<subject>` pair before provisioning. An unresolved subject or reassignment of the same address stops the retry. Only a fresh sign-in matching the reserved identity can claim ownership later. The intended policy digest covers the configured human identity provider and the desired Access rules. It stays fixed as provisioning progresses.

The reader must confirm that the selected zone is authoritative for the exact hostname, including any child delegation. Check existing DNS records and route bindings independently. Report a null hostname binding only for an available name. An existing binding needs a matching installation journal and plan. Confirm the coordinator and workflows have no public entry points. Create the staged gateway with alternate URLs disabled. If that cannot be confirmed, stop and reconcile outside the workload. Report a plan for a resource only after checking its identity and configuration against the independent installation journal. A label alone cannot establish ownership. Report `null` only for confirmed absence. Conflicts, ambiguous matches and failed checks stop inspection.

A reservation can resume with a staged gateway only after the reader confirms it serves no route. Any owned binding at this stage must be DNS only or inactive. Report a gateway with any active route as serving. A serving gateway requires complete ingress matching the plan and the intended policy digest, protection on every serving route and independent denial on alternate URLs, including preview and workers.dev addresses. A completed journal needs a serving gateway and the entire matching inventory. The launcher then skips provisioning and must still verify the site. Rechecking a plan confers no authority to write. The installer must reserve conditionally and recheck ownership as it provisions. These tests exercise neither live provisioning nor sign-in.

## Verify an installation offline

Run `bun test tests/verify-installation.test.ts`. The [verification step](../src/hosts/verify-installation.ts) compares independent observations with an operator-held release pin and the completed installation. It checks the CLI, Worker and coordinator digests, revision, served gateway version and protected project. The API, dashboard and coordinator must all be ready. The anonymous challenge must identify the exact Access application. Every registered alternate origin must independently show a verified policy denial. A bare redirect, HTTP error or unreachable route cannot demonstrate protection.

This rehearsal requires one to 32 alternate origins. The probe must start and finish during this request. A 30-second deadline covers verification, including owner reinspection. Adapters must bound calls and support interruption. The boundary converts probe defects to a generic evidence failure. Handle both installation and owner refusals before printing any result. Verification uses the existing first-owner status check. It can advance the durable invitation clock. A current pending invitation or a recorded claim permits the launcher response. Verification cannot claim an owner or establish a successful human sign-in.

The operator must derive the release pin from verified build and installation receipts and enumerate all alternate origins independently. Keep the installation, provider and operator inputs stable across inspection. The host must refuse a frozen installation and synchronously expose a non-reused epoch that advances on any change to the pin, routes, application, grants, registration, installation or owner state. Exclude ordinary forward clock observations from this epoch. Use a trustworthy clock. Independently validate the response bodies, serving identity and denial cause. Never copy expected values into a measurement. These host and network responsibilities are simulated. No live CLI adapter, sign-in link or published pins are added here.

## Rehearse the first owner claim

Run `bun test tests/first-owner.test.ts`. The [claim handler](../src/hosts/first-owner.ts) is offline and has no HTTP route. The fixture plans a new installation, verifies a complete inventory and derives one pending invitation from that inspection. Claims, revocations and eligibility checks each require a fresh inspection of the original installation. Ordinary inspection can accept complete ingress without application details. The owner operations require them. The trusted reader must independently establish the effective Access application on the exact protected hostname, including its issuer, audience and human identity provider. Derive the installer reservation from independent provisioning results, including the audience and provider. The installer’s reservation and the dedicated store must agree with each other and the verified target, plan, application and owner.

The fixture requires a same-origin POST to `/_claim` and verifies locally signed assertions with the existing Access verifier. Its signed `identity_provider_id`, `email_verified` and `auth_time` are synthetic requirements. Before connecting a live provider, independently prove equivalent evidence is available and bound to the same assertion. Stop if it is missing. Require a sign-in after the invitation opened and less than five minutes old at dispatch. Renewing a token cannot refresh the underlying sign-in. Check the invitation and assertion again immediately before dispatch, including the signed not-before time when present. The saved binding time records when the handler decided to bind the owner.

The operator supplies `InvitationTime` for one installation. It must atomically retain and return the greatest observed Unix second across all claim and operator processes, including after a restart. Missing or uncertain state stops the operation. Only trusted checks and authenticated requests can advance this value. After observed expiry, winding the clock back leaves the invitation unusable. The offline fixture models persistent storage in memory. Sample only while holding the installation lock. Run each callback once or fail before entry. Each time update must be durable before returning, even if a later call fails. Hold one installation lock across durable advancement, the final clock sample and the synchronous start of the conditional write. Release it before waiting for a reply. If the second changes during advancement, retain the observation and refuse this attempt. Before live use, prove this ordering across processes, bind the clock store to the installation and verify clock health independently. A jump into the future blocks operations until trusted time catches up. Preserve the journal and escalate to the operator. This check cannot detect unobserved elapsed time or a stalled clock.

Only the installer may seed a pending invitation and its initial time record together. If durable time is lost, freeze claims and recover independently. Never recreate the record from the current clock. Supply `InvitationOperator` only to a separate trusted operator process. Its offline `revokeFirstOwnerInvitation` operation accepts no visitor input and verifies the open window, reservation and pending state. A claim and a revocation must each match the pending record’s ETag on write. The first conditional write wins. The operator’s `submitNow` adapter must prepare the conditional request first, then call the supplied guard at submission under the lock. A refusal stops the write. A pass requires immediate synchronous submission without further work or retry. The reply can arrive later. Require an explicit applied result and matching readback. A failed ETag precondition means conflict. Treat an ambiguous response as unconfirmed even if another writer saved identical bytes. A denial alone cannot establish expiry. Status is a snapshot. A concurrent transition can settle while inventory is being checked. If the operator suspects adapter misbehaviour, freeze the installation and independently reconcile even after a denial. Always recheck at dispatch. For live use also protect installed configuration against drift between inspection and submission. After expiry or revocation, stop for operator recovery. Reissue requires fresh installation verification and a new window for the same reserved identity, conditional on the expired or revoked record. Never repeat a prior window or pending ETag. Never reset a claimed record. Reissue is outside this drill.

After a conflict, interrupted reply or mismatched readback, use `operatorInvitationRecord` with the original reservation. This read needs only the operator service. It reports the stored state, so `pending` alone cannot establish eligibility. An interrupted write may still land after a pending read. Only a terminal record or a confirmed conditional replacement settles that race. An error leaves the claim unconfirmed. Keep responses uniform for visitors. The verifier denies access on signing-key outages too, so check provider availability independently before diagnosing identity failure. Before live use, prove the provider supplies a canonical lowercase email and equivalent signed evidence. Set an invitation lifetime limit and separate the durable binding lookup from checking the original plan after upgrades. This drill does not grant application roles, enrol an approver or authorise a release.

## First install when a release ships

1. Check out the exact reviewed release commit. Inspect `bootstrap.sh` and `bootstrap.lock` together. Use a Cloudflare account with a managed DNS zone, a dedicated unused hostname and a configured Access identity provider. Confirm the intended owner can authenticate and has an independently resolvable subject. If needed, have them sign in with the intended provider first. Cloudflare-only hosting requires neither Kubernetes nor a running Laranja instance.
2. Run the local plan with the real account ID, bare lowercase hostname and one lowercase owner email. Review the destination. Use the same values for `install`. The command can provision billable resources.
3. Supply a short-lived, account-scoped `CLOUDFLARE_API_TOKEN` from a secret manager in the operator environment. The release must list the minimum permissions for its plan. Keep the token out of command arguments, configuration, logs and chat. The installer needs Bash 3.2+, curl, jq and a SHA-256 tool.

```bash
bash bootstrap.sh install \
  --account "$ACCOUNT_ID" \
  --host "$LARANJA_HOST" \
  --owner "$OWNER_EMAIL"
```

4. Open the verified HTTPS address and sign in through Cloudflare Access as the named owner. The first owner sees the default organisation, the Platform team and its protected **Laranja** project. Confirm the installed version, health and recovery instructions. Enrol a second authorised approver before the first protected change. Revoke the temporary provisioning token and remove it from the shell. A successful bootstrap never gives the running web app that token.

## Release boundary

The checkout is the trust anchor. A maintainer adds one line per supported build to `bootstrap.lock` with three space-separated fields, the exact `vMAJOR.MINOR.PATCH` tag, the platform and the lowercase SHA-256 digest. Platforms are `linux-x64`, `linux-arm64`, `darwin-x64` and `darwin-arm64`. Publish the matching standalone `laranja-<platform>` binaries in the OSS GitHub release. The binary contains the reviewed deployment logic and matching control-plane artefacts. Verify provenance and all builds before committing pins. Do not fetch a checksum from the same untrusted download or select a moving branch at runtime.

The launcher downloads one binary over HTTPS into a private temporary directory and verifies its digest before execution. It invokes `laranja installation <operation> --account ID --host HOST --owner EMAIL --version TAG --json`. Only the verified CLI needs the operator credential. Use bounded provider timeouts. Never include a secret in an error or result.

| Operation | Required behaviour |
| --- | --- |
| `inspect` | Read-only. Check account, zone, Access policy, permissions, ownership and existing resources. Reject conflicts, ambiguous state, an incompatible release or a different owner. Return one JSON object with the matching `account`, `host`, `owner`, `version` and `state`. For `new` or `partial` include a non-secret `plan` identifier of 1–128 ASCII letters, digits or underscores. For `installed` skip all writes. |
| `install --plan ID` | Recompute and compare the plan, reserve the installation and create or resume only matching resources. Journal progress outside the new service. Fail on changed inputs or foreign resources. Configure protected ingress before serving the Worker. Provision the API and dashboard, environment coordinator, workflows and data stores. Seed the protected project with its installed revision and pending owner exactly once. Return success only when verification can start. |
| `verify` | Read back the live target independently. Check the exact release, service health, Access challenge, rejection of alternate public routes and protected project registration. Return one JSON object with matching `account`, `host`, `owner` and `version`, boolean `healthy`, `protected` and `selfManaged` all true, and `claim` equal to `pending` or `claimed`. Only then print the sign-in link using the original hostname. |

The initial installation reserves one named owner. Verify the [Cloudflare Access assertion](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) at the origin, including signature, configured issuer, application audience and validity window. Only the configured human identity provider and verified owner email can claim the pending invitation. Bind the issuer and subject atomically on first sign-in. Deny a different visitor, a service token or a replay. Retrying the installer cannot reset the binding or add an administrator.

## How Laranja manages itself

The [v1 self-release test](self-release.md) starts where installation ends. The installed version builds its successor from the public repository. A protected updater must be able to restore service even if this installation cannot accept requests.

The Platform team sees Laranja alongside other projects. It can review a pinned update, stage it, inspect the plan, approve, watch health and restore a retained compatible release. The dashboard, CLI and MCP share one policy and audit record. Treat Laranja as protected by default. An agent cannot approve its own change or use a project deployment to change Access, grant itself permissions or delete the recovery path.

Keep the privileged updater independent of the Worker being replaced. It accepts a limited release operation for this installation, verifies approved artefacts and current grants, applies the change, then checks the protected route and sign-in independently. Keep the updater, credentials, Access policy, ownership record and last-known-good deployment receipt outside the replaceable workload. Avoid relying on the candidate to report its own success.

If setup stops, inspect the provider state and retry the same verified checkout and inputs. A conflict requires operator investigation. If a later upgrade breaks login, recover through the independent operator path using the retained receipt and known-good compatible artefacts. Preserve Access and existing data. [Worker rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) cannot restore a database. Stop for a reviewed forward fix if schema compatibility is uncertain. Bootstrap never doubles as an upgrade, ownership reset or uninstall command.

Before publishing the first pin, rehearse a clean install in an isolated account, interrupt and resume provisioning, race two owner claims, reject an unauthorised visitor, repeat a completed install without mutation, then upgrade and recover with the dashboard unreachable. Record the observed release, identity checks and audit trail.

For an existing Linux systemd runner, see [Install runner updates](runner-updates.md).
