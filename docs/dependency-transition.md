# Rehearsing the coordinator dependency transition

The protected watcher still builds the standard gateway and CLI with the three reviewed root pins. Its archive, update path and production bindings stay unchanged. LAR-11 adds a separate Linux build for the [private static promotion rehearsal](../engineering/coordinator/README.md#signed-static-promotions). A coordinator module is a Durable Object test host with a simulated provider. It cannot replace the public gateway.

## Prepare a retained pair and a candidate

Use a trusted Linux builder with Docker, the [pinned Bun version](../.bun-version) and a clean clone of the reviewed revision. Keep a separately reviewed CLI with these commands on the operator machine. Bootstrap that CLI under the existing root recipe before changing any pins. Never run candidate code as the recovery tool.

~~~bash
head=$(git rev-parse HEAD)
archive=$(mktemp -d)
laranja build-handover "$archive" "$head" > "$archive/receipt"
jq '.plan' "$archive/receipt"
~~~

The [builder](../src/hosts/self-build.ts) checks committed regular files at HEAD. Both profiles pin the exact root package.json, bun.lock and bunfig.toml. The coordinator also pins the nested package.json, bun.lock and Domain patch. Missing or substituted dependency inputs stop the build before compilation. Only those reviewed bytes enter the networked install stage. Frozen installs ignore lifecycle scripts. An unprivileged offline container receives the selected source and builds a native CLI and one Worker. The candidate module must export only TrustedHost and TrialProvider. Keep both profiles under the private archive, separate from the watcher's live store.

The [recovery plan](../src/hosts/recovery-pair.ts) binds the revision, build fingerprints, Linux architecture, image, Worker and CLI digests, exact manifest bytes and expected Worker binding contracts. Both profiles build the same revision. This pilot is a compatibility build. Compare its digest and binding contract with the installed version and retain the actual deployed backup separately. Inspect the files and plan independently. Retain the approved digest outside the archive along with the independent CLI, configuration and access to recovery credentials. A locally computed digest alone cannot authorise a switch.

## Verify recovery offline

Run the retained CLI outside the checkout with the private archive and the separately approved digest. The archive and both profile directories must be owned by the operator with mode 0700. Keep exclusive control of the directory until recovery finishes.

~~~bash
laranja verify-recovery "$archive" "$approved_digest"
~~~

This rechecks the plan and all four archived artefacts without Git, Docker, sign-in or a provider call. If the candidate archive has been lost, explicitly use the narrower check.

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
