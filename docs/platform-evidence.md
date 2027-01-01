# Check platform evidence for one selected release

Use the trusted CLI to prepare private inputs for the [environment coordinator rehearsal](../engineering/coordinator/README.md). These commands read existing receipts, check the archived bytes and write local files. They cannot approve a plan, change traffic, request a runner update or establish that a live installation uses the coordinator.

## Prepare a gateway check

Start with the [independent gateway updater](gateway-updates.md). Keep its reviewed CLI, private directory and recovery bytes outside the candidate checkout. In a trusted clone with the correct Git origin, set the updater's Cloudflare configuration and `LARANJA_ORIGIN`. The directory must belong to you with mode 0700 and contain the original plan named by its SHA-256, the manifest named by its fingerprint and the matching Worker and executable Linux CLI.

Use the current selected site's original `verified/<evidence-id>` object from the private store as `$proof`. Preserve the exact bytes. Take `$scope` from the installation, for example `studio/welcome/production`. Confirm the verified integration revision is the protected `main` tip. It can differ from the selected preview's revision.

```bash
laranja platform-evidence prepare "$directory" "$digest" "$scope" "$proof"
```

Check the returned scope, Change, evidence ID, integration revision, proof generation and plan digest. The command verifies both local binaries against the manifest and compares the pair and manifest with the private archive. It checks the live deployment still matches the plan's predecessor. It leaves two private files in the directory.

- `review-<digest>-<evidence-id>.json` records the proposed installation, target and plan digest. An independent authorised maintainer must verify the exact plan, installation, compatibility and recovery path before admitting this record as the rehearsal's `<scope>/platform/approval`.
- `gateway-<digest>-<observedAt>.json` supplies the gateway check at `<scope>/platform/activation`. Refresh the observation by repeating preparation if review takes time.

Only the trusted rehearsal operator supplies the private CONTROL records. Keep them out of public requests, logs and source control. The coordinator must authenticate the caller and check the current selection separately. A digest or local preflight result grants no permission. Follow the [gateway approval procedure](gateway-updates.md#approve-and-promote) for any actual switch.

A coordinated `promote-self` rechecks permission immediately before the final deployment check. The origin, installed production scope and approval must match both the gateway and the coordinator’s trusted record. Supply both the operator API token and the Access credentials of one direct production Admin, a person or an agent, only to that trusted updater process, following the [credential split](gateway-updates.md#approve-and-promote). The [Workers version API](https://developers.cloudflare.com/api/workers/versions/methods/get/?lang=typescript) identifies the external Durable Object class, script and optional namespace, environment and dispatch namespace. The updater compares those fields and the scope after inheriting the bindings from the previous version.

## Observe the gateway and runner

Use the existing promotion receipt and the [supervisor's original offer](runner-updates.md#stage-and-request). Retain the offer before the timer archives it. Keep a separate Access shell with the production origin, preview read and production Admin grants and the runner feature enabled. The observer refuses a shell containing `CLOUDFLARE_API_TOKEN`. Use the version from the confirmed promotion receipt. Write a new private snapshot each time.

```bash
umask 077
laranja platform-evidence observe "$version" > "$snapshot"
```

This checks for five consecutive version matches over at least five seconds and reads the runner's protected status. A lost version observation records unknown serving status. A failed runner status request stops collection.

In the Cloudflare operator shell, supply the original promotion receipt, offer and snapshot through a trusted channel.

```bash
laranja platform-evidence "$directory" "$digest" "$scope" "$proof" \
  "$promotion" "$offer" "$snapshot"
```

The operator checks the deployment ID, version, parent and promotion message against fresh provider history. The runner's offer must identify the same integration revision and CLI digest. The command returns a release ID, gateway and runner details and observation time. Keep the corresponding local files private.

- `runner-<release-id>-<observedAt>.json` supplies `<scope>/platform/activation` only for an observed gateway and a staged or requested offer. The coordinator reads the runner status independently.
- `platform-<release-id>-<observedAt>.json` supplies `<scope>/platform/evidence`. Repeat observation and assembly after the supervisor reports a result. An activated report identifies the new CLI, a restored report identifies the previous CLI, and failed or unconfirmed reports assert no running digest.

Keep `main` and gateway traffic frozen until the [runner update completes](runner-updates.md#stage-and-request). Preparation, gateway promotion and collection for a pending or missing runner report require the approved integration revision to remain the protected tip. Once the supervisor reports `activated`, `restored` or `failed`, you can collect that outcome even if `main` has advanced. Collection still verifies the original approved revision, archived pair, gateway switch and matching offer. It creates no new activation input for a terminal report.

The platform snapshot must be less than 60 seconds old, measured from the start of the check. The coordinator also requires a healthy observation of the selected site within the last 30 seconds, current participant grants and a live selection. Keep the lease and runner offer live. If evidence expires, obtain fresh observations. Never replay a promotion or runner mutation to refresh evidence. Retain the original receipts and use [independent rollback](gateway-updates.md#recover-independently) or [host recovery](runner-updates.md#recovery) even when the coordinator or sign-in is unavailable.

For a longer rehearsal the original independent observer must probe the same applied target again. After writing the new report to the private observation key, sign a private `POST /_observation` with that exact `target` and `observedAt` in the body. The coordinator checks the writer, caller, provider, timestamp and unchanged outcome against the accepted decision. A report alone cannot renew health. A changed outcome blocks this preflight and needs separate investigation. Keep the original receipt and generation.
