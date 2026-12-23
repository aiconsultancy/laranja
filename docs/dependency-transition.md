# Rehearsing the coordinator dependency transition

During [decision replay](alchemy-domain.md), the existing builder continues to build the gateway and CLI from the root lockfile. Install the [coordinator trial](../engineering/coordinator/README.md) separately. Neither its packages nor its patch belong in the builder’s networked install stage.

Use a clean Git checkout and the [pinned Bun version](../.bun-version). Install both sets with the [frozen install commands](quality.md#quality-checks), then run the offline checks from the repository root.

```sh
bun test tests/dependency-transition.test.ts tests/self-build.test.ts tests/self-update.test.ts
bun test tests/cloud.test.ts -t 'offline rollback'
```

The [rehearsal](../tests/dependency-transition.test.ts) assembles two synthetic revisions from committed Git blobs. Both include the root dependency files and a single CLI source file. The trial adds its manifest, lock and patch. Only the test enforces the additional pins. The checks cover two cases.

- **Existing builder.** The [trusted CLI](../src/hosts/self-build.ts) checks the exact root `package.json`, `bun.lock` and `bunfig.toml`. Replacing the manifest, lock, both together or the Bun configuration fails before compilation.
- **Side-by-side trial.** The test requires the same root inputs plus the complete coordinator manifest, lock and Domain patch. It checks their exact digests independently. A missing or substituted trial file fails the rehearsal. The existing CLI receives identical dependency and source inputs with or without the trial.

The test supplies synthetic compiler output. It archives both pairs, rejects a mismatched revision and fingerprint, reloads the original Worker and CLI by digest and prepares the original inputs again. The separate [offline rollback test](../tests/cloud.test.ts) runs the recovery command against simulated provider responses, including a lost reply. Neither check switches traffic.

## Before changing the trusted pins

LAR-11 still needs a reviewed runtime dependency set and a compatible builder and independent recovery CLI. The current three-file recipe cannot stage the trial patch. If the patch is still required, include its exact bytes and path in the reviewed install recipe. Bootstrap the compatible tools while the existing pins still work. Prove frozen builds and recovery for both versions, including their bindings, on the intended host. Reject mixed sets and retain the prior pair and recovery records through the rollback window. Keep the existing writer in control until the [cutover checks](architecture.md#migration-and-change-control) pass.
