# Check the static production site

Open **Production check** in [project settings](project-config.md) to compare the expected generation and artefact with the last external observation. The dashboard shows a snapshot. Refresh before relying on a check. A successful request verifies the files served at the site root. The gateway Worker, the runner and a Change’s intended outcome each need their own evidence.

The site must have a configured project scope. Both preview read and production status permissions are required to read the observation through the project workspace. Only a designated verifier with preview read and production status access may submit a measurement. Production Admin disqualifies a verifier. Grant only the roles needed for the observer.

## Check from outside the gateway

Use the [site connection](team-access.md) for the intended installation. Run the probe as the verifier from a network that can reach the public site.

```sh
laranja observation get --json
laranja observation probe --json
```

The probe checks permission and reads the production target before sampling `/` and `/styles.css` without credentials. Each sample rejects redirects, limits the combined files to 2 MiB and has a ten-second limit. Successful responses and the optional stylesheet’s 404 must carry `X-Laranja-Generation` for the expected generation.

A route can briefly serve the previous files after it reports the new generation. The probe therefore starts a sample every 1.25 seconds, or as soon as a slower one finishes, and starts none after 18.75 seconds. Five consecutive samples with the expected generation and digest confirm the release and end the check. A wrong digest or an HTTP error is reported only if every sample in the window returned it, with at least five samples. Anything else is unreachable. A site that needs more than about 4.6 seconds for both files cannot be confirmed. The CLI submits the result once. Check the returned status even if the command succeeded.

The dashboard, CLI and MCP show the same current verdict and next action for the same caller. In the CLI and MCP response, read `reason`, `nextAction` and `canReport` together.

| Status | Finding | `nextAction` |
| --- | --- | --- |
| Healthy | Five consecutive samples confirmed the expected files and generation. | `none`. Assess the intended outcome separately. |
| Unhealthy | Every sample returned the same HTTP error. This describes the route, not the generation. | `check-route`. Inspect the production route from an external network. |
| Unhealthy | Every sample returned the same wrong digest under the expected generation. | `check-release`. Compare the expected and served digests. |
| Unreachable | The verifier could not confirm what the expected generation served. | `check-route`. Inspect the production route from an external network. |
| Unknown | No production release exists. | `check-release-status`. Read release status with `laranja status`. |
| Unknown | The report is missing, expired or from a verifier who lost permission. | `probe` if you can report, otherwise `ask-verifier`. |

For a route failure, check the public route and Access policy. After a repair, an authorised verifier must probe again to confirm recovery.

Use the next action to investigate the current observation. Release and rollback decisions continue through the existing protected release controls.

## Integrate a verifier

MCP exposes `get_observation` and `report_observation`. The latter accepts the same object as `laranja observation report <report.json>`. Use the target, generation and current digest from a fresh read. Set `measuredAt` to Unix milliseconds at the start of the final sample used for the result. Report exactly one result. The gateway cannot see how many samples you took, so apply the same window before reporting.

- `{"kind":"served","digest":"…"}` uses the digest of the bytes actually received. Check the generation header on the same responses before reporting. Use the [bundle digest algorithm](../src/hosts/import-site.ts) and retain an empty stylesheet as a file.
- `{"kind":"failed","status":503}` reports a specific HTTP error.
- `{"kind":"unreachable"}` reports an inconclusive probe, including redirects, timeouts, interrupted transfers and an unconfirmed serving generation.

The verifier is trusted to make the measurement. The gateway derives its identity and receipt time. Confirm that the returned `origin` is the public site you measured. Read, probe and view the result through the same public HTTPS origin. A hostname alias has its own observation. The target binds the origin used to reach the gateway, Access application, organisation, project, production generation and expected digest. A report expires 60 seconds after the final sample starts, including transfer time. Synchronise clocks. A future timestamp, stale target, older or repeated measurement or conflicting write requires a fresh read and probe. Losing verifier eligibility hides the evidence on subsequent reads. Reinstatement can restore a current verdict within the original time limit.

## Read retained incidents

In **Project settings**, the **Production check** shows the current verdict and the last reliable check when they describe different measurements. Find earlier and current release records in **Incident history**. Use **Incident link** to share a record with another production status reader. Open **Artefact and verifier** for the relevant digests and verifier identities.

The observation response contains the ten most recent incidents for this project and production origin, newest first. Consecutive unhealthy or unreachable reports for the same target share one incident ID while all contributing verifiers retain access. The next failure starts a separate incident after a contributing verifier loses access. After four distinct verifiers have contributed, reports from further verifiers update the current check without changing the open incident’s report count or history. The record keeps its first and latest reports and a count. Only a fresh check of the matching files for that same generation records a recovery. A later generation, including rollback to identical files, leaves the earlier incident in history. Read each report’s `generation` and `measuredAt` before using it as context.

`lastReliable` preserves the most recent report with a digest or HTTP error. It may predate the current generation or health verdict. If the verifier loses permission, its samples and any incident containing them are hidden until eligibility is restored. The record contains structured probe results and verifier identity.

One conditional write to the R2 journal under `observation-journals/` retains observations and incidents within the same project and Access application. The gateway checks the release immediately before writing. A failed generation check or conditional write leaves the committed evidence intact. If production advances after a measurement is accepted, the reply shows the new generation and the accepted sample remains in the previous generation’s evidence. If the reply is unavailable, reload before submitting another probe. Keep that prefix separate from temporary preview expiry rules. The previous `observations/` prefix held 60-second samples. After upgrading, run a fresh probe with the matching CLI and gateway release. This check is advisory. Recovery and traffic changes require the separate release controls.

## Collect evidence on first failure

Start containment independently. The [offline collector](../tools/collect-diagnostics.ts) takes the affected scope, candidate and serving release (or `null`). The caller triggers it once on first failure. Supply a `DiagnosticReader` with cancellable reads that return JSON arrays. Run `bun test tests/collect-diagnostics.test.ts` for a synthetic example.

The collector requests the two logs, route checks, events, configuration changes, terminations, resource peaks, Worker errors and traces in parallel. Each reader returns the exact output of `JSON.stringify` with at most one final LF, capped at 6 KiB of UTF-8 including that LF. Duplicate keys, lossy number encodings and extra whitespace invalidate the source. A failed, malformed, oversized or timed-out read leaves a gap in the snapshot. An empty array records a successful read with no observations. The single-document command still expects the original five sources and reads any of the four additional sources present.

The collector requests cancellation at ten seconds and waits for cleanup. Use only readers that honour interruption and release resources promptly. Blocking or uninterruptible readers can delay the snapshot indefinitely. Never wait for capture before containing a failure.

The 24-detail limit reserves an observation for each possible cause seen on the candidate up to and including the first failure. Later failures cannot evict this evidence. A cause remains a hypothesis. The age limit applies at final capture, including time spent waiting for cleanup. Record a request with no response as a failed dependency span. Only retain the returned snapshot. It includes restart counts and termination reasons, CPU and memory peaks, Worker error categories, and span types, durations and outcomes. For spans, set `at` to the completion or failure time. Excerpt classifications are observations only. HTTP spans add status and a fixed excerpt classification. A 5xx span always indicates failure. Ordinary request traces can include expected 4xx responses, so use the reported outcome for those. A dedicated route probe still treats every 4xx as a failure. As with logs, the raw text never appears. Keep both captures and collector inputs private. The fixtures simulate source access. Hosted collection, retention and incident routing remain separate work.

## Review an offline failure snapshot

Run `bun tools/diagnostic-snapshot.ts < input.json` with a scoped [fixture](../tests/diagnostic-snapshot.test.ts). Read `routeHistory.candidate` and `routeHistory.serving` separately, even when both share the same release. Each summary keeps the first and latest samples by measurement time, the count of accepted records including repeats, and the last reliable sample. These survive the 24-group limit on detailed observations. An absent serving release has a null history. An expected route with no accepted records has a zero count and null samples.

A 4xx or 5xx records an HTTP error even if the reported `outcome` says success. A 2xx needs an explicit success or failure to count as reliable. Redirects and informational responses never qualify. If either the status or outcome differs at one timestamp, that reading is `conflicting` even if both statuses indicate errors. An inconclusive or conflicting reading leaves earlier reliable evidence intact. The summary covers one input document and retains only timestamps, statuses and outcomes for each route. It cannot certify current health, establish customer impact or authorise recovery.

### Compare windows against an independent heartbeat

Run `bun test tests/monitor-routes.test.ts` to replay the [offline monitor](../tools/monitor-routes.ts). Pass `monitorRoutes` the operator’s watch, the independent receiver’s last heartbeat receipt (or `null`) and up to three raw diagnostic input streams in time order. The watch pins the scope, candidate, serving release (or `null`) and service principal. The receiver supplies the authenticated sender alongside each stream and timestamps the heartbeat for those same pins. The fixtures simulate that boundary. The monitor does no sign-in, polling, notification or deployment.

Use one capture per attempt. Each stream has the snapshot’s 64 KiB and five-second limits. Captures must predate or match the start of the check. Each routes source must have a valid capture interval starting after the preceding capture. Supply at most one timestamp per route within that interval. The caller retains responsibility for closing any unused stream. Replayed, foreign or rejected windows stop the comparison and leave earlier evidence as history. The monitor accepts only the `routes` source. Encode the document with `JSON.stringify` and at most one final LF. Duplicate keys, extra sources and noncompact encodings fail the comparison. The general snapshot command still accepts formatted JSON. Its output now includes `routeStartedAt`, the validated start time or `null`.

This offline comparison assumes synchronised clocks. At the end of the check, both the heartbeat and the latest route sample must be less than 60 seconds old. An absent, invalid or expired heartbeat recommends `alert-observer-loss` and makes both statuses unknown even when the last probes passed. With a current heartbeat, each route can be healthy, unhealthy, unknown or unreachable. A missing or inconclusive sample leaves earlier reliable evidence available for investigation. The monitor recommends a hold on uncertainty or failure. It prioritises observer loss, rejected windows, then serving route problems before candidate problems. Check both route statuses. A healthy comparison leaves progression unassessed. The environment’s release controls still decide whether to proceed.

### Check a renewal deadline offline

Run `bun test tests/monitor-expiry.test.ts`. For each credential, domain or certificate, the independent operator supplies [monitorExpiry](../tools/monitor-expiry.ts) with a private watch, the route observer’s independent heartbeat receipt and its latest authenticated retest. Use the same scope, release pins and service identity as the route monitor. Assign a permanent numeric slot per dependency and pin the renewal owner, warning time and expiry in Unix milliseconds. Replace the watch whenever the dependency changes. Never reuse the same pins for a replacement. Keep names, tokens, hostnames and provider messages out of the records.

The warning starts at the configured instant, even after a successful check. The result gives the affected service, deadline, risk, owner and test to repeat. A successful test cannot extend a deadline. An expired dependency requires restoration and a new test. An absent or stale heartbeat takes priority for investigation while the deadline remains visible. Both the heartbeat and the matching test must be less than 60 seconds old. A retest for an earlier watch cannot clear a warning on a renewed dependency.

Supply plain decoded records from the trusted receiver under a reliable clock. Verify the watch, permissions, observer identity, test provenance and latest sample independently. Keep the report private to an authorised operator. This offline comparison performs no provider checks, scheduling or notification. It cannot resolve an incident or authorise a release or recovery.

### Read a renewal warning as the owner

Run `cd engineering/coordinator && bun test ./renewal-warning.test.ts`. This [local pull](../engineering/coordinator/renewal-warning.ts) covers one human owner and one registered production service. The operator retains the installation, Access issuer and audience, team and complete watch separately from the directory. Independently authenticate the installation’s account, gateway Worker and origin. Take the request origin and synchronous delivery sink from the same trusted private session. The Access assertion authenticates the principal, issuer and audience. The verifier derives the origin from the request URL.

Resolve the current assignment, production registration, heartbeat and retest from trusted private records. Verify their provenance and completeness, including the serving operation, generation and digest. A rollout watch naming a different candidate operation is refused even when the serving digest matches. The observer must remain eligible and independent of every delegation for the operation. Supply only evidence from the current release, recorded at or after application. Use `null` for a missing observation. Invalid evidence, including a previous release’s pulse, withholds even an expired deadline. Keep the independent deadline monitor running and investigate refusals privately.

Use the tracked Access verifier and a reliable clock. Hold the directory and policy stable from the final read through delivery. The pull verifies a private copy of the original assertion. A changed record during verification, an expired or revoked grant, a different team or service, or a different assertion at handoff withholds the entire warning. Access through another team cannot substitute for production status through the assigned team. A newer pulse during verification also requires a fresh pull. A refusal cannot establish whether a failing sink received the warning.

Before the warning time the owner receives nothing. Once due, the owner sees the service scope, dependency kind and slot, deadline, check time, risk and monitor advice. A missed heartbeat keeps its priority. No recipient, release bytes, link or raw observation appears in the warning. A fresh pull repeats the checks. This rehearsal has no hosted endpoint, outbound sender, acknowledgement or release authority.

### Check a service dependency offline

Run `bun test tests/monitor-dependency.test.ts`. Give [monitorDependency](../tools/monitor-dependency.ts) the operator’s watch, the independent heartbeat receipt and up to three authenticated probes in increasing order of measurement time. Pin the same route scope, release pair and observer as above, plus the dependency kind, owner and permanent slot. Assign a new slot when the endpoint, identity, test or other binding changes. For a runner, also pin the approved CLI digest.

Record whether the observer could read the intended Git repository, confirm a test webhook at its receiver, pull the expected registry artefact or reach the expected backend through the tunnel. A webhook enqueue acknowledgement alone cannot show delivery. Use `failed` for a confirmed failure, including a runner known to be unavailable. An available runner requires the digest of the executable actually running. A different digest gives `version-skew`. Use `unreachable` for inconclusive contact.

Verify the full sequence before selecting at most three probes. Include the latest attempt and the last reliable probe, even after repeated contact failures. For example, after a version mismatch and four missed contacts, supply the mismatch and the two newest misses in time order. Keep the intervening records separately. If there is no reliable probe, supply the latest attempts alone. Stop on any gap in the receiver’s records.

A rejected or repeated probe stops the comparison. Disregard subsequent results and treat any earlier accepted evidence as history only. When `latest` is null, check the receiver’s records before investigating the provider. The `risk` field names the possible consequence even on a pass. Only a matching latest probe and heartbeat both under 60 seconds old can give a current result. Loss of heartbeat recommends `alert-observer-loss`. Investigate the reported risk with the owner and repeat the indicated test. A pass leaves progression unassessed.

The trusted receiver verifies permissions, identity, provenance, slot bindings, ordering and completeness before supplying plain records under synchronised clocks. Keep provider messages and secrets out of the samples. This private advisory performs no polling, retention, alert delivery or release action. It cannot establish customer impact or decide recovery.

## Production release evidence

A [coordinator observer](../engineering/coordinator/README.md#independent-production-observation) uses a separate service identity with no team grants, verifier role or runner role. The gateway returns `X-Laranja-Generation` on production HTML and stylesheet responses, including an absent optional stylesheet. The external probe checks this value on both responses before comparing the bundle digest. This distinguishes a rollback from an older route serving the same content. Preview URLs omit the header. The dashboard’s project check remains separate and cannot settle a release.

By default the coordinator observer uses the same window and reports only agreement. A negative report would settle the release as failed, and a later healthy check could not correct it. If the window ends without five consecutive matches, there is no report. An unsettled release stays in flight with unknown health. A settled release loses its healthy status once the last observation is 30 seconds old. The observer can run again. Evidence for a release already settled as failed cannot be renewed, and rollback does not need it. The coordinator requires the report within 30 seconds of the final sample’s start. Observation alone cannot trigger a deployment or rollback. If the route consistently serves a specific wrong bundle, an operator can request [independent confirmation](../engineering/coordinator/README.md#persistent-wrong-files) before a separately authorised rollback. Never infer failure from missing observation.

## Release the observation contract

Ship the gateway, CLI and MCP client from the same revision. Upgrade the coordinator observer’s checkout before any live handover. An older observer takes one sample and can still settle a healthy release as failed. An empty environment and a missing, expired or revoked report for a reader use new action names. Mixed revisions can reject these replies during decoding. A decoding error leaves health unknown.

The [standard rolling update](gateway-updates.md) requires compatible contracts, so exclude this change from that path. For a controlled installation, pause observation submissions and drain clients before switching the gateway and replacing the clients. Check the same reader and verifier views through all three clients before resuming probes. If checks fail, keep submissions paused and restore the matching gateway and clients together. Keep the independent recovery CLI and receipt available throughout.
