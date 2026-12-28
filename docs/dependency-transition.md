# Rehearsing the coordinator dependency transition

The protected watcher still builds the standard gateway and CLI with the three reviewed root pins. Its archive, update path and production bindings stay unchanged. LAR-11 adds a separate Linux build for the [private static promotion rehearsal](../engineering/coordinator/README.md#signed-static-promotions). The private coordinator module exports one Durable Object, `TrustedHost`. The public gateway keeps its own Worker and connects to the host through the external `ENVIRONMENTS` binding.

## Prepare a retained pair and a candidate

Use a trusted Linux builder with Docker, the [pinned Bun version](../.bun-version) and a clean clone of the reviewed revision. Keep a separately reviewed CLI with these commands on the operator machine. Bootstrap that CLI under the existing root recipe before changing any pins. Never run candidate code as the recovery tool.

The list of coordinator modules is compiled into the builder, so an older one can leave out a new module or stage one that is no longer used. Always let the trusted builder make a CLI from the reviewed revision first, then prepare the archive with that CLI. Set `APPROVED_COMMIT` to the full reviewed commit and run the whole block. It stops before running the new CLI if its digest does not match the receipt.

~~~bash
(
  set -eu
  archive=$(mktemp -d)
  receipt=$(laranja build-self "$APPROVED_COMMIT" --json)
  builder=$(jq -er .cliPath <<< "$receipt")
  echo "$(jq -er .cliDigest <<< "$receipt")  $builder" | sha256sum -c -
  "$builder" build-handover "$archive" "$APPROVED_COMMIT" > "$archive/receipt"
  jq . <<< "$receipt"
  jq .plan "$archive/receipt"
  echo "Archive $archive"
)
~~~

The pilot’s `moduleDigest` and `cliDigest` in the plan must match the receipt printed above it. They differ only if the revision also changes the build image or commands. In that case run `build-self` with the verified new CLI and compare with that receipt instead. A verifier accepts only the build image pinned in its own source, so a revision that changes the image also needs a separately reviewed verifier before you can rely on its archive.

The [builder](../src/hosts/self-build.ts) checks committed regular files at HEAD. Both profiles pin the exact root package.json, bun.lock and bunfig.toml. The coordinator also pins the nested package.json, bun.lock and Domain patch. Missing or substituted dependency inputs stop the build before compilation. Only those reviewed bytes enter the networked install stage. Frozen installs ignore lifecycle scripts. An unprivileged offline container receives the selected source and builds a native CLI and one Worker. The builder rejects missing coordinator sources and any export other than `TrustedHost`. Keep both profiles under the private archive, separate from the watcher's live store.

The [recovery plan](../src/hosts/recovery-pair.ts) binds the revision, build fingerprints, Linux architecture, image, Worker and CLI digests, exact manifest bytes and expected Worker binding contracts. Both profiles build the same revision. This pilot is a compatibility build. Compare its digest and binding contract with the installed version and retain the actual deployed backup separately. Inspect the files and plan independently. Retain the approved digest outside the archive along with the independent CLI, configuration and access to recovery credentials. A locally computed digest alone cannot authorise a switch.

Bind `PROVIDER` to a dedicated private R2 bucket for the static origin. For a fresh installation only the coordinator writes `origin/<scope>/current.json`. To import an existing pilot, the trusted migration operator first verifies the live pilot receipt and bytes, then uses a temporary grant limited to this isolated destination to create the matching origin record only if absent. Read it back and revoke that grant before Import. An existing mismatch stops handover. Keep the pilot as the only release writer until fenced. After staging only the coordinator writes the origin. Keep it separate from `STORE` (artefacts and desired state) and `CONTROL` (trusted policy). Verify all three bucket identities and the gateway’s namespace, scope and epoch against the installation plan before switching. The offline binding check confirms resource types only. Keep the independent verifier with its matching archive. A plan for a simulated provider cannot authorise this handover.

The signed coordinator requires outbound HTTPS to the trusted Access issuer’s certificate endpoint. Validate the installed audience, issuer and current grants with a real service identity before fencing the pilot. Verify refusal for an unauthorised principal. The recovery plan no longer includes a static JWKS binding. Keep a matching verifier for each archived plan.

## Verify recovery offline

Run the retained CLI outside the checkout with the private archive and the separately approved digest. The archive and both profile directories must be owned by the operator with mode 0700. Keep exclusive control of the directory until recovery finishes.

~~~bash
archive=ARCHIVE_PATH_PRINTED_ABOVE
approved_digest=SEPARATELY_APPROVED_DIGEST
laranja verify-recovery "$archive" "$approved_digest"
~~~

This rechecks the plan and all four archived artefacts without Git, Docker, sign-in or a provider call. If the candidate archive has been lost, set both variables as above and explicitly use the narrower check.

~~~bash
laranja verify-recovery "$archive" "$approved_digest" --pilot-only
~~~

This checks the approved plan and retained pilot only. The output includes `pilotOnly: true`. Both commands return verified paths for an operator. They do not execute files, change traffic or restore a database. Stop on any mismatch. The [existing gateway rollback procedure](gateway-updates.md#recover-independently) remains separate.

## Rehearse handover

Use a clean checkout and [both frozen installs](quality.md#quality-checks). The fast checks use synthetic compiler outputs. The workerd test uses disposable storage and signed local identities.

~~~bash
bun test tests/dependency-transition.test.ts tests/recovery-pair.test.ts tests/self-build.test.ts tests/self-update.test.ts
bun test tests/cloud.test.ts -t 'offline rollback'
(cd engineering/coordinator && bun test handover.test.ts trusted.test.ts)
~~~

Run the [writer handover](../engineering/coordinator/README.md#writer-handover) against an existing disposable release. Before moving a live installation, prove the actual binding inventory, independent observation, provider reconciliation and traffic recovery. Keep the existing authority and previous pair through the [cutover checks](architecture.md#migration-and-change-control) and rollback window.

## Check serving during recovery

Use only a disposable installation with its own storage, provider destination, signed test principals and private control channel. Keep the operator credentials outside the installation. Retain the deployed gateway version, its exact bytes and binding inventory, and the original release and evidence. Check the recovery copy independently before changing traffic.

1. Install the fence-aware gateway **before** Pause. Read the site through it and compare the HTML with the verified pilot release. Leave the old gateway available for recovery only after Restore.
2. Race a final pilot write against Pause. Require a conflict, repeat Import with the winner and pause again. Verify that a delayed conditional write fails. Probe the site during Pause, Activate and delivery. It should keep serving the imported HTML even if the coordinator is unavailable.
3. Switch the isolated provider to the candidate and discard its acknowledgement. Read the origin object directly. Record its R2 version and compare the target with the desired manifest and actual response bytes independently. Retry delivery and require the same deployment with one effective switch. Require a separate authorised observer to confirm it. A failure on the interrupted command must leave the site readable.
4. Attempt Restore with evidence missing and verify refusal. Supply the verified archive and restore the latest settled generation. Check the ordinary pointer and site bytes before returning traffic to the retained gateway version. Check its bindings, grants, audit history and receipt replay. A stale writer must remain unable to advance the release.
5. Remove the test endpoint, compute and storage. Confirm the pre-existing deployment is unchanged.

A malformed marker or a missing or corrupt bundle still stops serving. Never fall back to an arbitrary older snapshot. If restoration fails, keep the fence-aware reader installed and reconcile the provider and archived evidence before retrying.

## Restart and projection loss

Use a builder made from the reviewed revision, as described in [Prepare a retained pair and a candidate](#prepare-a-retained-pair-and-a-candidate). Keep a separate trusted verifier for the resulting handover archive.

In the disposable installation, withhold the provider reply **after** confirming the switch. Restart the environment object and compare its stable identity, new instance identifier and persisted pending operation. Expire the original runner and observer grants. Follow the [signed recovery procedure](../engineering/coordinator/README.md#recovery-after-a-provider-switch) and verify that the provider object version stays unchanged.

Rebuild the index while observation is pending. Check the three decisions and the delegated actor. After independent verification, remove only the disposable scope’s projection and confirm that History refuses it. Restart the same object, reconstruct the four ordered rows and compare them with the journal. Verify the served site, release pointer and historical receipt after Restore. Keep fault injection, operator credentials and test infrastructure outside the gateway and coordinator builds.
