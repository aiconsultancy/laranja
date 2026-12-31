# Offline release coordinator trial

The [Environment aggregate](environment.ts) uses Alchemy.Domain to record reservation, approval, execution and observation decisions. Each explicit `organisation/project/environment` scope has its own generation and command receipts. Only the in-memory host retains the event stream. Synthetic histories run in Domain’s in-memory host and a local SQLite-backed Durable Object.

From the repository root, using the Bun version in [`.bun-version`](../../.bun-version), run these commands.

```sh
bun install --frozen-lockfile --ignore-scripts
cd engineering/coordinator
bun install --frozen-lockfile --ignore-scripts
bun run check
```

The root install provides the shared compiler and formatter. The nested lockfile pins Alchemy.Domain and Alchemy `2.0.0-beta.88` with Effect `4.2.1`. The Apache-2.0 Alchemy.Domain package ships its own licence. The [local patch](patches/domain-beta-88.patch) lets optional Query success metadata explicitly hold `undefined` under strict declaration checking. The Node platform and React type packages satisfy Alchemy's declarations. The nested dev dependencies include Miniflare and Worker types. The restart tests launch workerd on loopback and remove the temporary store on exit. They need no Cloudflare account or deployed bindings.

See the [comparison table and recovery policy](../../docs/alchemy-domain.md#how-to-interpret-a-replay) for static, gateway and runner histories. The [builder rehearsal](../../docs/dependency-transition.md) uses committed Git blobs.

The [replay](environment.test.ts) checks independent approval, monotonically increasing generations, changed plans, revoked grants and stale observations. Competing requests leave one reservation. An accepted command retried with the same ID and input returns its original receipt, including after settlement. An accepted ID reused with different input is rejected within its environment. A receipt records what happened at that point in the event stream.

The [grant comparison](grants.test.ts) uses synthetic signed identities and the gateway’s own policy checks. Other tests inject grants, plan identities, compatibility and observation freshness as trusted fixtures. A live adapter would need to establish those facts, persist the event stream and receipts, and safely reconcile uncertain writes. The in-memory replay does not establish restart recovery or provider behaviour.

## Offline incident replay

From this directory, run `bun test ./incident-journal.test.ts ./incident-intake.test.ts`. The [trial](incident-journal.ts) uses a disposable SQLite database to group individual HTTP failures and abnormal terminations by environment, service, operation, generation and artefact digest. The first accepted sample stays first. The latest uses measurement time, with the last arrival breaking ties. Restart counts are cumulative readings, so the view reports the highest observed count. The journal accepts 64 distinct samples per incident. Once the count reaches 64, the latest reading and restart peak can go stale. The journal refuses additions at capacity and still recognises retries and conflicting IDs.

The authenticated rehearsal uses local Access keys and a trusted registration for one production service and static target. It accepts serving reports from the registered observer. The coordinator checks the current observation grant and token expiry on every submission, including retries. It rejects a changed registration, a pending switch, a different applied target and measurements before acknowledgement, in the future or more than 30 seconds old. Participants in a delegation for this operation cannot report on it. The journal stores the verified principal, Access issuer and audience alongside each sample. Reusing a sample ID with another identity or different evidence conflicts. A denied retry after a lost reply leaves the original submission’s outcome unconfirmed.

The fixtures supply registration, applied state and stable sample IDs. The unsigned replay keeps its original keys. Authenticated reports have separate storage, projections and capacity. The Access signature verifies caller identity. It does not sign the body. Retain the operation’s full delegation history in the registration. Before hosting, verify all historical participants against the journal, confirm the provider target independently and align the token and transaction clocks. Candidate workspace checks and other producers remain separate work. This trial has no hosted route, notification or release authority. It leaves [gateway observation history](../../docs/observation.md#read-retained-incidents) unchanged.

### Recover observations after an outage offline

Run `bun test ./incident-reconcile.test.ts`. While the application is unavailable, the independent operator retains an isolated journal using the same signed observer intake, 30-second freshness check and applied deployment receipt. Freeze that snapshot before recovery. The host supplies the exact operator, current policy, original deployment and historical serving interval. The nominated human must still have a direct production Admin grant. Every sample must still belong to an eligible observer in the same Access application. Preserve all delegation history.

Signed journals now retain the exact applied target and acknowledgement time. Supply both independently in the registration for intake, rebuild and delivery. A distinct acknowledgement time, plan or evidence ID creates a separate signed incident even after restoration of the same operation, generation and bytes. Preserve the original acknowledgement time for retries. Keep conflicting evidence separately. Older signed rehearsal rows without this binding block intake and recovery for that subject until independently reconciled. Preserve them for independent inspection.

Set `replacedAt` to the first instant the old deployment became ineligible, including the start of a pending switch. Use `null` only for an uninterrupted, still eligible deployment. Retain any overlapping or over-capacity snapshot as a linked archive for operator inspection. Never trim accepted evidence to make an import fit.

The rehearsal imports the retained journal into the original incident in one SQLite transaction. Existing evidence stays first. Conflicting IDs, changed deployment evidence, missing authority or too many samples stop the import. An identical retry is safe after a lost reply. Delivery and acknowledgement IDs stay unchanged across imports for the same applied receipt. These observations cannot establish current health, create a second release writer or authorise recovery.

The two databases and historical registration are synthetic. Before hosting, establish the deployment and its serving interval independently, authenticate and isolate the immutable snapshot and verify its provenance. Never accept journal data or registration from the caller. Serialise current grants and registration changes with the transaction. Bind the request to the intended import, require a trusted clock, protect browser actions against forgery and audit the operator decision separately. Retain the source journal, receipts and acknowledgements across reversions. Earlier code looks up the old key and could start a duplicate journal and reminder.

If a switch aborts, keep observations spanning the interruption for independent inspection. This import accepts only one uninterrupted serving interval.

Before reverting code or restoring a journal, follow these steps.

1. Pause deployment and switch writers, application intake, reconciliation, notice reads, delivery, acknowledgements and retries. Drain active operations. Preserve the resulting state separately, including outstanding requests and independent destination records. Continue independent observation in a separate journal. Freeze a copy before importing it later.
2. Compare the snapshot with the preserved journal, provider state and independent records. Reconcile every later change, including acknowledgements, reserved attempts and offers with lost replies. Check the original operation and delivery IDs at the destination. A missing reply cannot justify a retry or refund an attempt. Preserve all history and generation numbers. Archive and independently reconcile legacy rows before retiring their keys. Never transfer an acknowledgement between deployment receipts.
3. Restore the reconciled state atomically from one consistent SQLite snapshot or in a single transaction. Include pending switches, applied deployments and their original `appliedAt` times, incident history, acknowledgements, retry budgets and transport receipts. Verify the complete result against the independent records. If verification fails, retain the preserved state and repeat reconciliation from it.
4. For each legacy delivery ID, independently establish the exact applied receipt, recipient, destination and corresponding new delivery ID. Verify that both the sender and destination honour the original work acknowledgement, transport receipt, spent attempts, retry deadline and deduplication history under that ID. Do not issue a fresh reminder to test this. This rehearsal has no legacy migration. Keep delivery suspended wherever continuity cannot be proved.
5. Keep every path paused if any outcome or record remains uncertain. Verify every reader and writer, including background jobs and retries, uses the same receipt-aware format before resuming. Keep signed paths paused throughout a reversion to incompatible code.

### Read a private incident notice offline

Run `bun test ./incident-notice.test.ts` here. A trusted host assigns one specific incident to a private inbox for a principal and team. On every read, verify the recipient under the current issuer and audience. Recheck direct production access through the nominated team, recipient expiry, current registration and observer eligibility inside the transaction. Withhold the entire notice if the assignment changed or an earlier sample belongs to an observer that is no longer eligible.

The recipient gets the incident ID, service and operation scope, affected release, first and latest measurement times and sample count. These times bound the retained measurements even if they arrived out of order. At 64 samples the journal is full and the summary stops advancing. A runner identity needs its own team grant to read a notice. That grant prevents it from executing a release under the coordinator's separation rules. These summaries describe historical evidence. They confer no action or claim of current health. The host supplies the exact recorded service and target, retains participant history and resolves the assignment independently of the caller and report. This trial sends no notification and registers no endpoint. Before hosting, distinguish storage faults from refusals in redacted operator diagnostics. External destinations still require delivery-time checks, redelivery controls and acknowledgement.

Run `bun test ./incident-delivery.test.ts` to poll and acknowledge a private reminder. The host resolves one assignment. Polling returns a pending notice and a stable delivery ID until that recipient acknowledges it. Deduplicate by this ID on the client, including after a lost response. The ID binds the incident, recipient, team and Access application. It carries no authority. Acknowledgement records a recipient decision for the incident as a whole. It cannot certify receipt of particular samples, resolve the incident or affect recovery.

Both commands recheck the same current rights as the historical read. The coordinator stores only the acknowledgement ID and time under `incident-ack:` in the same transactional storage. A repeat returns the original receipt. Poll again after an uncertain reply. A 403 can mean that storage failed after committing. Investigate corrupt or future-dated receipts independently and preserve them. Retain the receipt with the journal across restarts and reversions. A new measurement leaves the reminder acknowledged and remains visible through the historical read. Use a trusted clock, a stable mapping of issuer and subject to recipient, durable storage and a host that never reuses incident identities. For services, keep each signed `common_name` unique within its issuer and never reassign it while reminders are retained.

Run `bun test ./incident-command.test.ts` for the offline browser request. The host chooses the exact HTTPS endpoint and the current inbox independently. Its trusted listener supplies its own origin, the original case-sensitive HTTP method and the complete unmodified origin-form request target. Supply all original header occurrences as pairs before joining, replacing or selecting fields. This rehearsal refuses repeated names regardless of case. Check those values before constructing a Fetch request. Fetch can turn `post /other/../reminder` into `POST /reminder`. Never reconstruct the originals from a Fetch request or forwarded headers. Keep this boundary disabled where the listener cannot supply them.

Send a same-origin POST with `Origin`, `Sec-Fetch-Site: same-origin`, `X-Laranja-Command: 1` and `Content-Type: application/json`. The host requires the exact byte length and limits the body read to 256 bytes and one second. Use [DeliveryRequest](incident-notice.ts) to encode `{"action":"poll"}` or an acknowledgement carrying the delivery ID. The host refuses duplicate fields and alternate encodings. Each response is uncached. Refusals have no body.

Access authenticates the principal and leaves the request body unsigned. The assigned recipient may be a human or service. Browser headers alone establish neither identity nor authority. Before hosting, protect the browser origin, isolate the trusted Access ingress and preserve the original headers and bytes through admission. Dispose of unread bodies. Stream cancellation may stall. Enforce an independent transport deadline, interrupt the outstanding operation on expiry and redact unexpected faults at the outer host boundary with an empty, uncached response. This exercise registers no route and covers no outbound sender, retry scheduler or escalation.

### Escalate a missed recovery approval offline

Run `bun test ./incident-escalation*.test.ts` here. The trusted operator retains the original consent request, incident, team, primary deadline and nominated backup with a separate deadline. Once the primary deadline passes, the operator must stage exact consent naming that backup for the same held order. A missed deadline alone leaves the original request in place. Keep the backup window inside the original order and operator session.

The [private reminder](incident-escalation.ts) checks the authenticated incident, aggregate state, execution receipt with its recorded authority, applied target and time, hold, policy version and canonical controls. Decode the original UTF-8 bytes with `fatal: true` and `ignoreBOM: true` to preserve any leading byte order mark for rejection. At delivery, recheck the nomination, the grants of all three participants and the absence of a decision. The backup must be a different human from the operator and primary approver, with production Admin access through the nominated team. Group repeated polls by the reminder ID. Supply the retained nomination, source target and policy history independently of the current controls on every poll, including after restart. Never reissue different deadlines for the same hold and backup. Treat a repeated ID with changed content as a conflict. Acknowledging the ordinary incident leaves the approval pending. Always use the independent approval channel for the decision.

This rehearsal handles the first acknowledged promotion or rollback from a retained live release while observation is pending. Rebuild the aggregate from the ordered journal, including earlier cancelled reservations. Recheck the executor and any takeover against that history. Later generations, reconciled switches and every settled state require independent inspection. Keep the hold in place.

The trusted host must independently verify the starting pointer, source target, writer gate and journal integrity. Retain the exact versioned rules and actual time of each check independently of the current assignment. Supply `history` in chronological order.

- Include two rows per cancelled reservation. Use the time of Request or the last recheck at Approve, then the time of Cancel.
- For a promotion, include one row at Start, which rechecks Request and Approve.
- For a rollback, include one row at admission and another at the recorded takeover time if a successor took over.

Supply one `candidates` entry per distinct promotion evidence ID, including cancelled reservations. Retain the verified facts from [verifyCandidate](proof.ts) with the receipt expiry and, for projects with Change selection, the complete selection. Independently validate the immutable bytes, current candidate, compatibility and live selection at each original check. The replay compares the proof to the journal and rechecks receipt expiry, selection roles and participant grants at the recorded admission and promotion dispatch times. The same evidence ID must always identify the same selection or its absence. If checks under different scopes require incompatible facts for one ID, withhold the reminder and reconcile them independently. A rollback uses retained bytes and needs no current candidate.

Supply a separate `dispatch` record with the time, rules, policy version, actor, execution target and session expiry of the attempt that authorised the provider write. After a lost reply, keep this record even when a later attempt acknowledged the switch. Verify the signed session and its validity at dispatch independently. The applied timestamp alone cannot establish dispatch authority. A rollback retry may use new rules.

For a takeover, include `dispatch.beforeAcknowledge` with the actual time and active versioned rules observed after provider success and before the coordinator acknowledged the switch. The host must independently verify that this check used the same signed session, target and policy as dispatch, with the writer fence still active. The dispatch session must remain valid through that check. At takeover, dispatch and this final check the nominated successor must be eligible and the original executor ineligible. Ordinary delivery has no such final check.

Supply the Access verifier in `tracked` mode so JWT validation and the subsequent identity check use the same request clock as the signed summary and delivery. A rewind between any of these samples withholds the reminder. Check the recipient and all three approval participants before replay and again at delivery. The current observer must be independent of the retained execution and all checked selection participants, even across policy changes. A cancelled request alone creates no execution role, but any selection it relied on still counts.

The offline reminder transaction accepts up to 256 journal commands, 256 policy history entries and 256 candidate records. The scan pages through the actual keys and rejects unrelated recovery or refresh records. Keep each authenticated rules document within the coordinator's 64 KiB limit. Withhold delivery and inspect independently if any budget is exceeded. Never truncate history to fit. These limits leave ordinary incident delivery and the authoritative release journal unchanged.

The backup deadline is an upper bound. An expired or revoked participant grant can stop reminders earlier. The deadline cannot revoke staged consent. To enforce a decision cutoff the operator must withdraw consent under the same fence before another approval can proceed.

A lapsed or revoked primary grant invalidates the original nomination. Keep the hold in place while the operator independently reconciles the pending request and current policy before choosing another approval path.

This rehearsal uses synthetic held records and signed observer and recipient assertions. The host must supply trustworthy staging times, an immutable original nomination and a consistent view of the current controls under the operator fence. Withdraw the assignment on cancellation. Neither a reminder nor its deadline grants authority. There is no route, external sender or recovery write.

### Retry a service delivery offline

Run `bun test ./incident-transport.test.ts`. A configured destination service presents an Access-signed bearer assertion with a POST to request one delivery attempt. This fixture verifies the assertion only. Each attempt requires the same private inbox assignment, current grants, session and eligible observer as the historical read. The in-memory destination groups offers by the existing delivery ID. The offer contains only that ID, the incident ID, release and operation scope. It stays the same as measurements accumulate.

The transfer command allows three offers per delivery, at least five seconds apart. This budget does not limit historical reads or ordinary inbox polls. Use the inbox poll to recover the delivery ID if all offers were lost. The final waiting interval ends with a status check. A lost response spends an attempt. After the final interval, surface `exhausted` for investigation. The service can still submit a late receipt for its delivery. A verified receipt stops retries and records when the service confirmed delivery. A separate acknowledgement claims the work and also suppresses future offers. Neither resolves an incident or starts recovery. Recheck the same ID after an uncertain reply.

Retain the `incident-transport:` records with the journal and acknowledgements across restarts and reversions. Use a trustworthy clock and durable, serialised storage. Never reuse or reassign a destination service identity within its Access application. This fixture exercises a signed pull contract. It has no outbound sender, timer, public route or human notification. Before hosting, bind commands to the authenticated body, keep responses private and uncached, enforce destination isolation, and prove provider acceptance and deduplication independently.

## External CI handover offline

Run `bun test ./external-handover.test.ts` here. A signed service submits a static preview report and the original HTML and CSS bundle. The host fixes the project, service, workflow, run and attempt. It admits external delivery only with the previous trigger disabled. The configured service must be a current member with no team grants. Its registration permits only this handover. Runners and designated verifiers are ineligible. The rehearsal compares the report with a separate completed-run record, recomputes the tested inputs from pinned trees and checks the exact bundle digest. The report must include exactly one result per registered check, in the same order as the independent record. A pass requires every check to pass, at least one passing test, no failures and no skips. A failed report still requires a complete bundle and all check results. This trial cannot record a failure before a bundle exists.

The local SQLite transaction stores a version 1 record for each organisation, project, service, preview environment, run and attempt. A pass retains the report and canonical base64 HTML and optional CSS together. The bundle limit is 2 MiB of decoded bytes. Absent CSS and an empty file have different digests. A failure records the report with a null bundle. Reserve run numbers per destination across producer changes. A different producer cannot reclaim the same run and attempt.

After a lost acknowledgement or restart for a passing run, use `loadExternal` inside the trusted host with fresh authentication for the same registered producer. Keep the original issuer and audience. Rotation requires independent reconciliation of older runs. Readback returns `mismatch` for a failed run. To confirm that failure, resubmit its original report and bundle. The host chooses the attempt from the current binding. It accepts no upload or storage key for this read. It compares the complete saved report with the independently authenticated completed run and rechecks the bundle digest. An identical submission retry confirms the original result without writing. Both paths repeat the tested input checks, verify trigger ownership and recheck the binding and signed session under the SQLite lock. Use the Access verifier in tracked mode. No builder runs. Keep the bytes private to the host. This fixture adds no download endpoint, selection, integration or release authority.

Run `bun test ./external-preview.test.ts` to take that bundle through the signed private preview gateway. Keep the original Change stream ID, sequence and review digest fixed across publication retries. Verification advances the sequence and review. If the verification reply is lost, read the Change back before proceeding. The operator supplies `prepareExternalPreview` with these values and an authenticated comparison reader. Request both `X-Laranja-Previews: 1` and `X-Laranja-History: 1` as the same publisher each time. Pair the response with the independent gateway policy that served it. The operator must authenticate and protect this pairing. Preparation checks the supplied policy and producer registration for matching scope, issuer, audience and a producer listed as a member with no grants in both policies. It cannot discover an undisclosed gateway policy.

Preparation checks the stream ID for that Access application, project and Change. The complete comparison, including history, settings and any preview state, must remain unchanged around archive readback. The selected candidate must match every field of the registered pin. The producer may neither approve nor select that candidate. The rehearsal reopens a file-backed archive and denies publication and preview reads by the producer. A different publisher sends the prepared command twice, gets one ticket and records the receipt. The verifier checks the served HTML and CSS and binds the preview to the original selection. A signed head change during the completed-run lookup blocks preparation even after the archive returns valid bytes. No builder or production switch runs.

In the same exercise the signed agent calls `watch_change_events` on MCP before and after the verifier binds the ticket. A changed head replaces the snapshot with stale preview and approval evidence. A cursor cannot give the producer access or preserve the agent’s read after withdrawal. The client must replace its cached view at verification and on a head change. Both replies carry a snapshot and an empty event list. Production delivery has its own [operation history](../../docs/watch-events.md#follow-a-production-release).

Keep the command, bundle and detailed failure reasons inside the trusted publisher. Return only a generic failure to the producer. Preparation confers no authority. The host must keep the selection, source refs, bindings and grants stable through publication. Check the selection again after publication and before recording or verifying a receipt. A change between those writes can leave a private ticket. Stop, reconcile the ticket and selection independently, and prepare again from fresh evidence. The test uses an isolated preview store for one project and service. It does not provide atomic publication across journals, a hosted route or a cleanup worker.

Protect the complete database against loss, replacement and rollback. Preserve earlier report-only rows and any damaged archives for independent reconciliation. Neither a read nor a retry can upgrade or repair them. A missing row cannot prove that a run was never accepted. Stop intake if custody is uncertain. Older readers cannot use version 1 records. Retain the compatible reader and verified backups before any downgrade.

Before wiring a route, limit request sizes, isolate storage by destination and authenticate the provider independently. The single-value SQLite rehearsal does not prove that hosted storage can hold the full encoded bundle. Verify archive limits and durable publication before hosting. Independently attest the revision, tested inputs, artefact digest and check results under the approved workflow. Never fill gaps from the upload or binding. Version the producer receipt and input digest format before connecting producers. Confirm the previous trigger has actually stopped and verify fresh refs and authorised trees for every repository. Keep the active binding, authenticated records and grants stable through intake and readback. The fixtures simulate those provider and host responsibilities.

## Static restart rehearsal

Run `bun test binding.test.ts restart.test.ts` here after both frozen installs. The [harness](runtime.ts) builds the Worker, addresses an object by its full environment name, disposes the runtime and opens a new one against the same directory. It only restarts between completed calls. The [binding test](binding.test.ts) checks the original pointer and refuses a different seed. The [histories](restart.test.ts) compare settled decisions with the shared static service, including a lost observation and a stale callback.

The [object](worker.ts) uses the aggregate’s synchronous prediction and reply to commit one accepted command, receipt and resulting snapshot in a SQLite transaction. Request and rollback claim the same admission key. Each later phase has its own slot. A repeat with identical decoded facts returns the historical reply, even after settlement. Conflicting reuse returns 409. A refusal leaves the slot free for a corrected command. No receipt expires in this trial.

The snapshot and seed contain only plain data. Introduce explicit storage codecs before adding transformed fields. Time is fixed to match the prediction fixtures. Use a trusted clock before making time-based decisions. SQLite records the accepted commands in order for projection rebuilds.

This adapter lets us seed the pilot’s static snapshot directly. The pinned Domain Cloudflare host imports events, and the aggregate has no legacy seed event. Reassess the adapter when testing that host with the required providers and receipt retention. Keep the restart cases for either implementation.

The harness supplies the seed and already resolved facts, including grants, proof and observations. It has no public handler, live credentials or connection to a deployment account. Keep these test messages private. Before serving clients, authenticate each caller and resolve current authority and evidence independently, including permission to retrieve prior receipts.

## Static origin

The [trusted entry point](trusted.ts) binds the [signed host](host.ts) to a private R2 bucket named `PROVIDER`. Keep that bucket separate from `STORE` and `CONTROL`. The [origin adapter](static-origin.ts) conditionally creates or replaces `origin/<scope>/current.json` after the coordinator has checked the desired manifest, authority and predecessor. It confirms the exact target by reading it back. The gateway still serves the verified bundle from `STORE` using the coordinator’s acknowledgement. The origin record alone cannot prove health.

Run `bun test static-origin.test.ts selected.test.ts` here for competing writes, interrupted confirmation and signed delivery across restart. The other rehearsals use an instrumented [SQLite fixture](trial-provider.ts) excluded from the trusted build.

Before Import, independently verify the pilot’s current bytes and receipt, then stage matching desired and origin records in isolation while the pilot owns writes. Stop on any mismatch. Follow the [writer handover](#writer-handover) and retain independent recovery. Building the module does not provision these resources or transfer authority.

## Interrupted delivery and history

Run `bun test interruption.test.ts desired.test.ts provider.test.ts projection.test.ts` from this directory. Miniflare supplies local R2, D1 and two separate SQLite objects. The provider is synthetic. The test stops at explicit boundaries and reopens the store in a new workerd process. It simulates a lost reply after a committed switch. It does not kill a live cloud request.

The seed fixes the rehearsal mode. Ordinary fixtures exercise only the decision model. A seed with `dispatch: "promotion"` exercises the following path for an approved static promotion. The unsigned harness cannot dispatch a rollback. Use the [signed host](#independent-static-rollback) to exercise that operation. A missing pointer or conflicting provider leaves execution open even on an unhealthy callback. Stop dispatch and reconcile the independent records before resuming. The synthetic provider and desired pointer start empty, even when a legacy snapshot supplies the release generation. Importing an existing external deployment is a separate migration test.

| Last durable effect | What a retry does |
| --- | --- |
| [Start receipt](journal.ts) | Resume the executing operation. Compare scope, operation, generation and the entire plan, including the artefact digest and proof reference. |
| [R2 manifest or pointer](desired.ts) | Require identical immutable bytes. Create a missing first pointer conditionally or replace the exact prior target by ETag. Read the winner if the write loses. |
| [Provider switch](trial-provider.ts) with a lost reply | Check the pointer and manifest, then read the separate provider. A matching target needs no write. Only the exact predecessor permits a conditional switch. A conflict stops delivery. |
| Confirmed switch | Leave health unknown until an independent observation. Check both R2 and provider state again before accepting the observation. |
| Missing or incorrect [D1 history](projection.ts) | Rebuild one scope in an atomic batch from the [ordered journal](journal.ts). Replaying a receipt adds no row. A failed batch preserves the existing view. No release decision reads D1. |

The tests call delivery and rebuild explicitly. They serialise short operations per environment. The trial rebuilds up to 64 accepted commands per scope in one batch. Larger rebuilds return 413 before enumerating entries, preserving the previous view and allowing further decisions. Every test starts with an empty D1 store. An oversized injected view fails validation instead of showing a partial history. Before production, remove the harness-only fault controls, page larger histories, establish trusted facts at execution, and test the actual provider’s conditional write and read-back guarantees. Keep the existing writer in control through the [cutover rehearsal](../../docs/architecture.md#migration-and-change-control).

## Signed static promotions

Run `bun test identity.test.ts permissions.test.ts proof.test.ts trusted.test.ts desired.test.ts projection.test.ts`. The [signed host](host.ts) starts with an empty environment. The harness binds it **instead of** the fixture host. A caller submits an action and target (scope, operation, base generation and plan). Observation uses the executing generation. The host rejects caller-supplied actors, grant flags, health, seeds and interruption controls.

The [identity adapter](identity.ts) uses the gateway’s Access verifier and issuer-scoped remote key cache. The issuer and audience come from trusted rules. Cloudflare signing key rotation uses the issuer’s certificate endpoint. Missing keys or a failed verification deny the command. Only the local harness intercepts the synthetic issuer’s certificate request. The test operator supplies scoped policy, current import, archived evidence, HTML and independent observation through a separate local R2 binding. Only this fixture operator can change those inputs. The operator asserts the delegation and the report. The human does not create the delegation through this protocol. The observer authenticates to ask the host to accept the report. The host uses its own clock. Each participant needs a current, unrevoked grant with an expiry.

| Action | Required authority |
| --- | --- |
| Request | A production admin with preview access in the same grant, or a service nominated by such a human. The service needs preview Developer or Admin on their shared team. The single hop covers only this operation, generation and exact plan until expiry. |
| Approve | The verifier identified in the evidence, with preview access and no production Admin role. Neither delegation participant may approve. |
| Cancel | Until execution starts, a production admin with a current grant can cancel a matching reservation even if the requester loses access. |
| Start and Deliver for a promotion | A dedicated runner service. The [host](authority.ts) rechecks previous participants, signed expiries, delegation, policy version and [candidate bytes](proof.ts) at Start and before each external write. |
| Rollback and Deliver for a rollback | A person or service with a direct production Admin grant. Ordinary Deliver stays with the initiating operator. The private procedure below covers a lost grant. |
| Observe | A separate observer service with a report matching the confirmed switch. The report must be no earlier than confirmation, no later than now and at most 30 seconds old. |

Accepted commands record actor, optional delegation, assertion expiry and policy version. Tokens stay out of storage. History distinguishes actor and delegator. A retry needs current authority and the same actor and delegation to read a receipt. It cannot renew approval. Replacing the policy, even with identical contents, invalidates pending promotion approvals. A currently authorised runner may still read back a completed switch without writing again.

Before each desired write, Deliver checks that the provider still serves the recorded predecessor, including the empty origin for a first deployment. An unexplained switch seen at that check stops delivery. Hold the external provider fence through proof verification and the write. A switch after the check can otherwise leave desired evidence for an unacknowledged target. After reading proof, Deliver checks the next manifest before moving the desired pointer. It checks both records before dispatch and again before acknowledging the provider. The signed writer and grant checks follow these reads. After provider readback, the host rechecks writer ownership between policy version checks. At the SQLite acknowledgement it samples time again and checks the signed session and current grant. A refusal leaves the pending switch intact. A fresh authorised retry can confirm the exact desired pointer, manifest and serving target without the original archive. Reconcile retains its independent Admin path. A replacement rollback operator still needs a current nomination and the original operator must remain ineligible.

Before a new Start or Rollback, the host checks the applied record against the provider, desired pointer and current manifest. For a first Start the origin and pointer must be empty. The next manifest must be absent or match the exact execution bytes, including the operation ID. A conflict leaves a promotion cancellable and a rollback unreserved. The environment view checks the same records and the recovery archive before offering Rollback. An unavailable offer does not hide recorded history.

The [restart cases](trusted.test.ts) exercise two teams, revocation after approval and after Start, changed evidence, a withdrawn grant after the desired pointer and an independent observation. A denied write after Start leaves execution open for reconciliation. This includes a signed approval expiring between the pointer and the switch. The private model returns refusals as a reason in the response body. Check the decision as well as the HTTP status. A check cannot recall an in-flight write or atomically lock policy, R2 and a provider together. Production needs a trusted importer and observer, bounded calls, reconciliation of blocked executions and a fenced handover. This trial has no public route or production authority.

## Selected site delivery

Run `bun test selected.test.ts` here. The test uses an isolated R2 store with the gateway as preview publisher and the signed Durable Object as the only release writer. A human approves a candidate, an agent selects it and the verifier registers the preview against a distinct integration revision. The test supplies the integration assertion and observation. It runs the actual gateway handlers and a local provider that records the switched target.

For a policy with `changeScope`, the target must match that organisation and project in production. CONTROL holds the trusted nomination, compatibility decision and time-limited permissions. STORE holds the original evidence, Change journal, active receipt, ticket, reservation and HTML/CSS bundle. The host checks these at reservation, approval, start and before each external write. A saved decision cannot override a changed selection or withdrawn grant. The test checks the desired pointer, one provider switch, the observation and the same plan on every rebuilt D1 row. Recovery verifies retained bytes and proof after a source move. This test does not dispatch a rollback.

Use a fresh store with one release writer. The gateway still records previews and Change decisions. A release pointer appearing there blocks new delivery. The check cannot lock out another process. The handover below covers the unscoped fixture. The unscoped HTML fixture remains for isolated decision tests.

## Check Access before writer handover

Before seeding PROVIDER, use `access-probe.ts` as a temporary, separate Worker.
Bind `ENVIRONMENTS` to the private signed TrustedHost namespace and pin
`SITE_ORIGIN` and `ENVIRONMENT_SCOPE` to the installation and production scope.
Use only an unused exact `/p/coordinator-check` route covered by the existing
Access application. Disable workers.dev, preview URLs, logs and other triggers.
Keep the pilot serving and writing throughout.

Reserve exclusive access to the rules key through cleanup. Confirm anonymous
traffic meets Access and each test identity reaches the existing identity
endpoint as itself. With the rules key absent, an operator
must fail closed. Create `<scope>/rules` in CONTROL only if absent, using
the installation policy, the separate observer, short expiries for the test
principals and no delegations. Send GET requests with each caller's own Access
credentials. Expect 204 for an authorised operator and 403 for the grantless
observer. Require an empty, no-store probe response. A denial from Access
itself is inconclusive. The probe forwards only the Access assertion to signed status.
It returns no state. A 503 includes unavailable or non-initial state.
A pass proves a permitted read of generation zero. It cannot prove successful
import, independent observation or authority to write.

Remove only the rules object created for this check, after verifying its
version. Confirm the operator loses access, remove the exact route and
temporary Worker and check the pilot again. Stop on concurrent changes.
A staged provider without an applied acknowledgement can return 503 before
authorisation, so complete this check before staging the provider.

## Handover approval

Import, Pause, Activate and Restore each need at least two independent identities.
Agree the roles before storing it, because any edit changes its digest. The
example below is spaced for reading. Store the exact compact text that
`JSON.stringify` writes. Any other form cannot be approved, because a repeated
key could show the approver a different order from the one that runs.

~~~json
{
  "operator": "user:operator",
  "instruction": { "_tag": "Pause", "scope": "example/app/production", "epoch": 1 },
  "target": {
    "scope": "example/app/production",
    "operation": "example-release",
    "generation": 17,
    "plan": { "kind": "static", "id": "…", "release": "…", "evidence": "…" }
  },
  "approval": { "requester": "user:requester", "approver": "user:approver" }
}
~~~

| Role | Must currently hold | Does |
| --- | --- | --- |
| Requester | A direct Request grant. The operator can also be the requester. | Asks for the step. |
| Approver | A direct Approve grant, so a listed verifier with preview access and no production Admin role. Cannot be the requester or the operator. | Signs off on the exact order under their own identity. |
| Operator | A direct production Admin grant. | Runs the approved order. |

For new orders, name the operator as requester. Approval permits a future
request. The operator authenticates that request by submitting the exact
approved digest. No request is attributed to the operator by approval alone.
This pairing is required whenever a service participates. The operator then
needs preview access and production Admin in the same team. That role also
permits normal Request and Cancel. Limit its scope and duration. Earlier all-human
orders may still name a separate requester by nomination.

Each role accepts a person or service with its own Access identity and
direct grant. Keep approval credentials independent of the operator and
requester. The runner, observer and delegated authority are ineligible.
Naming an approver in the order is not approval.

Before upgrading, close any active relays and check the direct grants of
existing services. Review prior role assignments across policy versions.
A service previously assigned as runner, observer or delegate can change roles
when rules are replaced. Keep approval custody independent across changes.
Confirm the configured project matches the production
scope before upgrading with no promotion in flight. A mismatch blocks every
step including Restore, ordinary Import inspection and delivery under the
same handover rules. Replacing rules invalidates pending authority.
Keep the order and rules under exclusive custody. Use
a compatible recovery build once a service participates because earlier
builds cannot validate that history. Do not downgrade after a service
execution or service Restore attempt. Older coordinators can block further releases, Restore and reads. Unsigned legacy Imports retain their
original human operator. Run `bun test ./signed-handover.test.ts` for the
unattended rehearsal including receipt reads and Restore.

1. Set the short-lived rules first. Replacing the rules, even with identical
   contents, ends every approval given under the old ones.
2. [Store the order](#nominated-admin-channel) and give the approver its exact
   text and digest.
3. Deploy the separate [approval relay](approval-channel.ts) with the same
   pinned binding, scope, origin and order digest as the Admin relay below.
   Expose only the exact `/p/coordinator-approval` route, with the same
   restrictions.
4. The approver checks the step, environment, epoch, target and identities. They
   calculate the SHA-256 digest from the exact text they reviewed and send that
   value using their own Access identity. Do not rely on a digest somebody else sent.
5. Remove the approval route and relay. The operator then uses the Admin relay
   with the same order.

~~~sh
cloudflared access curl "$site/p/coordinator-approval" -X POST -H "Content-Length: 0" -H "X-Laranja-Order: $digest"
~~~

A `200` returns the order digest, step, approver and the time the approver’s
login ends, in Unix milliseconds. The approval lasts until then unless the
rules end it sooner. The [coordinator](handover-approval.ts) stores the
approval with the order and the approver’s authority. It changes nothing else.
It checks the approval before a step starts and again before each write.

**If the approval reply is lost**, the approval may or may not be stored. No
step has run. The same approver repeats the same request. An identical decision
in the same millisecond returns its receipt without writing. A replacement,
including a renewal after expiry, must follow every retained decision for
that order. This includes the execution, Restore attempts and the confirmed
reopening, even for a backup order. Preserve damaged records for independent
reconciliation. On a conflict, verify the clock before retrying. Check the
approver’s login and grants, the rules, the order version and that the stored
text is compact JSON with no trailing newline.

A later approval cannot resolve contradictory records. Before a renewal
or transition, Restore checks each order named by the retained attempts or
confirmation. Restore saves the closing order and checked R2 fence version
in the SQLite transaction that closes the coordinator. Even before the
first reopening attempt, a replacement version with identical bytes
blocks approval, inspection and submission, including a new backup order.
Preserve the records and reconcile them independently.

Earlier rehearsal builds saved just the closing order digest or only the
unique Restore execution. With no saved attempt or confirmation, renewal,
inspection and retry require the expected unstamped R2 marker. A closing
approval alone cannot corroborate a stamp. These builds first recorded the
fence version at the first reopening attempt. Verify custody and the original
version independently before resuming an older Restore. The coordinator
cannot detect an identical replacement across restarts before that attempt.
Keep the compatible recovery build available throughout handover.

Before closing the coordinator or reopening the pilot, Restore replays
the application journal with the same timing checks as receipt inspection.
An earlier writer can lack signed Pause or Activate approvals.
The retained transitions and release decisions must still agree. A policy
version cannot return after another version has replaced it.
Matching timestamps for one order must name the same decision.
An attempt stamp cannot appear twice. Preserve the journal and reconcile a
conflict before retrying. Run `bun test ./handover-renewal.test.ts` here.

**If an approval lapses during a step**, the step stops as it does when the
operator loses access. The pilot may already be fenced with neither side able
to write. If the requester or approver lost access, correct the rules first.
Replace the Admin relay with the approval relay, have the approver renew the
same order, then restore the Admin relay and have the operator repeat it.

**The last check admits each write.** Import, Pause, Activate and Restore
compare the desired records and serving target again after reading proof.
Pause checks the source version after rechecking approval, before writing
the fence. Pause, Activate and Restore check the unstamped fence and its
R2 version after proof and approval checks. Restore repeats that check
before reopening the pilot. The rules and the release pointer are
separate R2 objects. A revocation that lands while an admitted write is in
flight cannot cancel it. Pause can then leave the pilot fenced with no writer.
It cannot leave two. For an urgent revocation replace the rules first, then stop
the relay, wait for outstanding requests and compare R2 with SQLite. For a
planned change let requests finish first.

**While its approval is current, an order can be repeated.** One approval of an
Import stages at most one R2 version of the pilot. Staging another version
under the same order requires a strictly later approval, even if the pilot
published identical bytes. After the latest completed Pause, Activate or
Restore, the same order returns its original receipt, even once a newer
release has started. A saved receipt must match the complete transition
chain and current SQLite gate. A completed Pause or Activate also needs
the R2 fence intact, including on a retry under a replacement order.

**Do not publish a pilot release until Restore returns 200 and SQLite
confirms the reopening.** An open R2 pointer alone is insufficient. Restore
reopens the pilot once. The coordinator saves the approval and fence version
before writing to R2. It stamps the object with the approval. If the reply
or confirmation is lost, compare R2, SQLite and the provider’s observed
target, then repeat the order. The stamp identifies the winning approval.

Any other write removes the stamp, including a later pilot release. If the
reopening was not confirmed first, losing the stamp can permanently prevent
confirmation. The order then returns 409 and the outcome stays unknown.
The same happens if somebody fenced the pilot again. Once a reopening is
confirmed, no order can write another.

**To close the pilot again, write a new fence.** Do this only while the pilot
is open after Restore.

1. Hold pilot releases, stop the relay and wait for outstanding requests.
2. Read the R2 `release` object. Save it with its metadata and ETag.
3. If it holds a fence, stop. The pilot is already closed. Never wrap that
   pointer again, because the fence from Pause can hold an older release than
   the one Restore returns. If that original fence is still there, repeat the
   order. Otherwise reconcile by hand as described below.
4. Confirm that SQLite has committed Restore. Encode the pointer you just read
   with [`encodeFence`](../../src/release/index.ts) and a version that has never
   been used, such as `recovery-` and a random ID.
5. Write the fence with `If-Match` set to the saved ETag. If R2 refuses, start
   again from step 2. Never write it unconditionally.

The pilot keeps serving that release and accepts no new one. Never put the
original fence back. R2 compares content, so a Restore already in flight could
overwrite an identical copy. It cannot overwrite a new version.

**If the outcome stays unknown, reconcile it by hand.** Keep the relay stopped
and pilot releases on hold. Save the R2 object with its metadata and the
coordinator’s storage as evidence. A surviving `approval` value starts with the
digest of the order that reopened the pilot.

No order can reopen a replaced fence. That needs a manual write, approved by
somebody other than the person who makes it.

1. Confirm that SQLite holds the Restore receipt and blocks new coordinator releases.
2. Account for every held, failed or timed-out pilot release, fence write and
   Restore attempt. A manual write can bring back an ETag that a delayed one
   still expects.
3. Choose the pointer whose generation, release digest and evidence match both
   the provider and the latest verified release. It is the one inside the
   current fence or, if the pilot has published nothing since Restore, the one
   in the Restore receipt. Prove that from independently saved object copies,
   metadata and operator records. Check `previous` and `previousEvidence`
   against those independent records too, including when either is absent.
   Do not assume R2 retains earlier versions.
   A missing stamp proves nothing. If neither pointer matches or the history
   is unclear, leave the pilot fenced and escalate.
4. Write that pointer as compact JSON followed by one newline, with `If-Match`
   set to the current fence’s ETag. If R2 refuses, stop.

**Before a live Pause**, rehearse [read-only receipt inspection](#inspect-a-saved-handover-receipt)
through a reviewed private binding. Keep the executable relay closed during
inspection. Confirm each nominated operator can sign in as a direct Admin.
Losing that login or grant removes access to that operator’s receipts.
A backup approver cannot take over inspection.

Count distinct executed Import orders before Pause. Inspection can check
64 executions and the coordinator keeps them permanently. At most 61 Import
digests leave room for Pause, Activate and Restore. If the count is higher
or uncertain, keep the pilot in control and escalate without deleting records.

Choose and rehearse a tool that sends `If-Match` for conditional
writes. Retain the exact bytes and digest of each order before replacing it,
including any backup orders. Save the R2 `release` bytes, version, ETag and
any approval stamp before Pause and immediately before and after each later
replacement. Recheck after a lost reply. Keep these records independently.
Before Pause, arrange to retain the coordinator’s SQLite records throughout
the handover, including the release journal, acknowledgement time
(`appliedAt`), recovery decisions, original Observe and any refresh.

While Restore is unresolved, inspect and save the receipt and reopening
evidence **before each approval renewal**. The approval reply omits
`approvedAt`. It cannot reconstruct a stamp. A renewal can displace the
last evidence needed to return the stamps.

An older Import may have staged the source before execution records existed.
Retain the [Import status](#check-an-uncertain-import), the original order
and the matching R2 and provider evidence before Pause. Status alone cannot
prove who staged the source. If the history is uncertain, leave the pilot
in control and escalate. Never repeat an uncertain Import or rewrite its
record to fill the gap.

**The coordinator records what each approval admitted.** It keeps the approval
behind the latest Import staging, each SQLite transition and the R2 write that
reopens the pilot. Renewing an approval does not replace the record of a
transition or the reopening. The approval that admitted Pause’s R2 fence is not
recorded separately.

**Arrange a backup approver before Pause.** Restore also needs a second person.
Give the backup a verifier grant and an expiry that covers the whole window. If
the first approver is unavailable, store a new order that names the backup.
Without an approver, a paused installation cannot use this route to restore.

An older order without `approval` can only be inspected with the Import check
below. Nobody can approve or run it. Resolve its outcome before issuing
any new order.

The coordinator compares identities. Before granting roles, confirm that the
operator, requester and approver accounts belong to the intended participants.

### Inspect a saved handover receipt

Hold releases, close the approval and execution relays and drain outstanding
requests. Retain every original order and its digest, including orders naming a
backup approver. To inspect Pause, Activate or Restore, copy the exact order
that committed the SQLite transition to `<scope>/handover-receipt` in CONTROL.
If the committing order is uncertain, inspect the retained copies for that
step one at a time. A 409 is inconclusive, even if another order succeeded.
Never restore an executable order to `<scope>/handover` just to inspect it.
For Import use the [separate check](#check-an-uncertain-import).

Keep exclusive control of the inspection key from creation through cleanup.
Create it only if absent, record its version and check the version again
before deleting it. A check followed by a delete is not atomic. If the
version changes or exclusive control is lost, stop without deleting it.

The original nominated operator needs a current direct production Admin grant
and their own Access login. Through the private TrustedHost binding for that
scope, send an empty `POST /_handover-receipt` with the signed
`Cf-Access-Jwt-Assertion` and the original digest in `X-Laranja-Order`.
Inspection checks the current order copy and rules again before returning.
It neither needs nor renews an approval. Keep the assertion out of logs.

For an isolated rehearsal, run `bun test ./receipt-channel.test.ts ./admin-channel.test.ts`
in this directory. The [temporary reader](receipt-channel.ts) takes the same
two headers on an empty non-browser `POST /p/coordinator-receipt`. Use a
separate bundle with one pinned `SITE_ORIGIN`, `ENVIRONMENT_SCOPE` and
`ORDER_DIGEST`, and the private `ENVIRONMENTS` binding to that TrustedHost.
Keep the normal Access application in front of it. The caller cannot select
another operation. The reader sends only the assertion and order header.
It preserves the checked 200 or the explicit 409 warnings below. Denials
by the coordinator, empty conflicts, timeouts and unexpected replies return
an empty 503. They give no evidence of what happened. A timeout does not
cancel outstanding coordinator work. Drain it before removing controls.

This test uses synthetic sign-ins and local storage. It installs no route.
Before live use, independently verify the deployment and bindings, measure
the history scan under the five-second relay timeout and rehearse denial
and removal. Keep the reader private, temporary and exclusive to the
approved inspection. Close it and verify denial before releasing the
inspection key. Keep execution and approval closed throughout.

Compare the returned order digest, approval time, instruction, epoch, phase
and pointer with your records. Pause and Activate receipts may be historical.
The coordinator checks the chain of SQLite receipts up to the current gate.
A 200 requires an Import execution with the same instruction and target.
Older stagings may have left no execution. A successful response cannot
establish that the retained list includes every Import or pilot label.
Executions do not record the R2 version or ETag. If identical bytes were
staged twice, inspection cannot establish which approval staged a particular
version. A staged generation cannot exceed the final Import generation.
Each generation must name one manifest target and one pilot pointer across
stagings. Evidence IDs must agree on release and proof. Among retained
coordinator proofs, a promotion command digest must name one evidence ID.
Every rollback to coordinator-promoted evidence needs the exact Request
proof, including the verifier and base generation. An imported target
can predate the journal. Its proof must agree with the staged release and
predate every staging that used it. Import does not verify the pilot manifest’s plan ID against that digest.
The reply does not verify the current serving target. For pending or
confirmed Restore attempts, inspection compares the retained evidence
with R2 as described below.

After a coordinator delivery, inspection needs `appliedAt` and the matching
Observe once the operation settles. A pending observation stays readable.
While the imported pointer is still applied, a retained Start must be the
one executing promotion, even when it reuses the pilot operation label.
A refresh cannot replace a missing or invalid original report. After Restore,
an advanced target needs a healthy result. Inspection replays the signed
journal from the imported pointer through the same release model, comparing
each position and reply, the count, the applied target and the final
snapshot. Missing, duplicate or unindexed decisions prevent a successful read.

Earlier acknowledgement times were overwritten. The reader checks the
remaining time bounds on both successful and failed switches. Settlement
must precede the next admission, including later cancelled attempts.
Each cancellation needs its signed Request, any approval and the Admin
cancellation. The Admin may have used a replacement policy.

A refresh can follow the next Start but must precede dispatch. Promotion
dispatch requires the original policy and grants. Rollback may use new
rules, but a retained takeover must name the actual rollback operator.
If one policy spans rollback dispatch through a renewal, Reconcile,
Observe or inspection, the dispatcher must have been eligible under those rules.
These checks allow events in the same millisecond. Inspection cannot
recover replaced grants, authenticate archived bytes or detect a wholesale
replacement with consistent history. The reader checks auxiliary records
attached to relevant switches. It does not inventory every unrelated key.

Work grows linearly with retained rows. Inspection reads keys in fixed
pages, retains policy uses and proof bindings, and tracks cancelled
operation IDs until the generation advances. The 64-row projection limit
does not truncate inspection. Measure the longest history and maximum
cancellations per generation against the host budget
before using this synchronous check on a live coordinator.

Creating a direct seed requires empty coordinator storage and no pilot
pointer. Orphaned handover executions and transition receipts also block
direct delivery after Start, even if a legacy Restore has no closing digest.
Preserve those records and reconcile the existing writer before retrying. The first accepted
Request stores its seed and reservation together. A refusal leaves an empty
installation eligible for a later signed Import.

Secure independent exclusive operator custody for every admission and
mutation, including handover, recovery and work on an older seed. Drain
outstanding writes and fence competing writers. Keep writer ownership,
the candidate, evidence, selection and CONTROL policy stable through
each SQLite commit and external mutation. During Import, hold the pilot
pointer stable while comparing and staging it. A new R2 version during
proof verification stops staging even when the bytes are identical.

A signed Import execution must retain its matching approval, including
after replacement. Keep independent copies. A missing approval requires
reconciliation. Never convert an incomplete signed staging to legacy data.
For a versioned Restore close, the coordinator saves the full attempt
history with the winner, even for one attempt. The same transaction
records the count on the close. Once recorded, the count requires a
matching confirmation for renewal, readback and retry. A versioned close without that
count still accepts a full competing history of at least two attempts.
A bare winner on a versioned close cannot prove that no earlier attempts
were lost. Preserve the records and reconcile independently before
upgrading. Never remove the version or substitute a guessed count.

Superseded attempts without independent confirmation can leave inspection inconclusive
even after a different attempt succeeds. This includes repeated renewals
of the same Restore order. Check R2 and the operator records.
Before writing R2, Restore checks that SQLite can store the full
confirmation for any possible winner. A capacity failure leaves the
fence and earlier attempts intact. Preserve the journal and reconcile
independently. Never remove attempts to make room.

An earlier writer may already have reopened R2 before this capacity check
existed. For a legacy close with competing attempts, confirmation stores
the fence version, zero-based winner position and ordered approvals in
one SQLite tuple. The winner occupies its original position only. The
reader also accepts old winner-only records for legacy closes without a
version. Such records cannot establish earlier attempts. The preflight
uses the actual confirmation format for the close being retried. Earlier
readers cannot interpret the tuple or the new versioned closing record.
Before upgrade or rollback, verify the recovery reader against the retained
records. Run `bun test ./restore-legacy.test.ts` here. Before hosting, measure
the maximum number of renewed attempts as well as long release journals.
Checking a full confirmation for each possible winner takes quadratic
work as the number of attempts grows. Before hosting, verify the host
persists SQLite attempts before sending R2 writes and pending deliveries
before sending provider switches. Test a crash during each external call.
These offline restarts happen between calls. If the confirmation
transaction fails after R2 reopens, the signed host returns 503. Keep
writes paused, inspect the stamp and retained attempts, and retry the
exact order under the same controls. A matching stamp lets the retry
confirm without a second R2 write.

Keep a trusted, nondecreasing clock across requests and restarts. A new
acknowledgement must never predate the preceding accepted observation or
its refresh. Signed delivery and reconciliation check the preceding
generation and its evidence. Reconcile a missing or contradictory record
independently before retrying. Approval renewals check retained decisions
for the same order. Keep the clock continuous across different orders too, including
a backup Restore. If the clock moves backwards, suspend writes and
reconcile stored times before resuming. Signed inspection and frozen
conversion can refuse a contradictory timeline.

For each new Request, Approve, Start and Rollback, the coordinator checks
ownership before proof verification and again between two CONTROL version
checks. Start and Rollback sample the provider, desired pointer and next
manifest after proof verification, inside that final policy window. The
coordinator samples time after the last external read and again inside
SQLite. The signed session, grants and any required promotion proof must
still be valid at that sample. Exact receipt retries remain read-only.
Signed handover transitions also check the operator session, exact stored
approval and all three grants inside SQLite. Pause checks them immediately
before its conditional R2 write too. If Pause expires after the R2
fence lands, keep it in place and resume with the approved order. Restore
checks authority before recording a reopening attempt and again when
confirming it in SQLite. An expiry after the pilot write can leave a
stamped but unconfirmed reopening. Inspect it before retrying the order.
Cancel, Observe and observation refresh check their own session and grant
inside SQLite. These three commands check ownership once before the decision,
so keep the writer stable through commit. Cancel needs no promotion proof.
Observation reports must still be within the 30-second window at that sample.
Observe checks the acknowledged switch and replays both release slots
before settlement. Refresh and health projection check the original signed
observation against reconciliation. A later report cannot extend the
original deadline for acknowledging that switch.

The environment object serializes signed commands and SQLite journal
updates for that environment. Its lock does not cover the provider, the
Change writer, R2 or CONTROL publishers. Hold the external provider fence
through admission, delivery and acknowledgement. Keep the desired pointer,
manifests, Change selection and controls stable except for the admitted
writes. Platform preflight checks writer ownership and the exact activation,
approval and policy versions after the final selection lookup. Keep those
records and runner status stable through the independent updater's action.
R2 and SQLite cannot commit atomically. Repeated reads cannot establish
exclusive custody or prevent a delayed publication. If custody is uncertain,
stop and reconcile the actual writer independently.

Use fresh coordinator operation IDs. Some providers reserve each switch
label, even though a static origin compares generations. Before Request,
Rollback, Approve or Start, the signed coordinator checks the final Import
source (including legacy sources) and earlier executed Import orders. It
refuses a known collision with 409. An unused approval does not reserve a
label. While the acknowledgement still names the imported generation, it
must agree with the source.

Each new signed staging transaction saves the distinct executed Import order
digests under `executed` in `migration:executed-imports`. Its `legacy`
field retains an independent copy of the exact superseded unsigned
source or explicit `null` when none exists. The index, sources and
execution commit together. Renewing the same order consumes one entry.
Back up this key and compare it with the signed executions and independent
records.
A missing or inconsistent index on a signed history blocks restaging, a new
Pause, Activate and new Request, Rollback, Approve and Start admissions.
A landed Pause can still finish, and Restore keeps its independent checks.
Read-only diagnosis remains available. A surviving index that disagrees
with a readable signed history gives a partial 409 receipt marked
`importExecution: "unverified"`. Older receipts without this key can
still attest the retained decisions. They cannot establish completeness.

**Do not install on a signed history that predates this index**, including
an earlier rehearsal with a bare digest array. Preserve the complete
snapshot. A successful receipt alone cannot establish compatibility.
An installation without a usable index may lose Rollback after a failed
observation when Restore is also unavailable. The running writer never
fills in a missing index from local rows. Arrange a separately reviewed adoption or
keep a compatible writer under exclusive custody. If the index and all executions are lost,
a surviving `migration:current-import` still blocks new releases and Rollback.
Deliver and ResumeRollback require readable Import reservations before
new writes, even after Start. Acknowledging an already confirmed switch
and Restore retain their independent checks. Losing all three records can
resemble a pre-approval source.
Never infer such a source from uncertain custody. The separately pinned
conversion for oversized histories below has its own reservation format.

When a signed Import replaces a source staged before execution records,
the same transaction saves the earlier source once under
`migration:legacy-source`. Its label stays reserved. It proves no approval
and grants no authority. A successful signed receipt for a later Import
does not attest that legacy staging. The coordinator cannot recover earlier
stages already overwritten by old versions. Keep this key in backups. An unreadable
source blocks replacement. Keep the pilot authoritative before fencing and
escalate for independent reconciliation.

Import reserves three slots in the signed receipt reader's 64-execution
budget for Pause, Activate and Restore. A 62nd distinct Import execution
returns 409 without replacing the staged source. A renewed approval of
the same order can reuse its slot. In a trusted coordinator export, count
the keys with prefix `handover:execution:` before fencing. Count every
row, including renewals stored under a different digest. Exclude unused
`handover:approval:` rows. Alert well before 61. If the pilot
advances again and a new order is needed at capacity, automated transfer
cannot continue. Keep the pilot authoritative and escalate for a reviewed
migration. Never delete records to make room.

Before fencing the pilot, Pause checks capacity, the staging records and
the proposed initial coordinator state. Existing seed data, handover
receipts, journal rows or reservation metadata block a fresh fence. Pause
and Activate check recorded approvals and renewals against their effective
windows, policy history and grants before advancing. Approval can happen
early, but execution must fit in order. A Pause whose grant ended before
the last Import approval blocks Activate. Both steps reject an orphaned
journal, reopening record or reservation index. A lost
fence reply can still complete Pause so Restore remains available.
Earlier Import executions without the final staging block transfer. A fresh
Activate requires exactly one signed Pause execution matching the saved
receipt and target. A legacy Import can still proceed through a signed
Pause. If an older paused installation has no Pause execution, preserve the
fence and investigate before continuing. Never fabricate missing evidence.

Restore keeps its independent checks. Missing Pause or Activate executions
do not by themselves prevent a separately approved return to the pilot.
In that case receipt inspection remains inconclusive even after Restore.
Verify the actual writer and serving version independently.

Before Activate, check provider history for occupied labels, including
earlier stages that the pilot overwrote. Before an upgrade or downgrade,
check every in-flight Start and Rollback against provider history and verify
both readers understand all retained records, including any legacy source.

Before installing the writer, inspect a complete frozen export without
writing. Record its pin, current phase and preflight results as a required
installation gate. Count all `handover:execution:` keys. Require
`linkedJournalEvidence(frozenStore(rows))` to pass. Check the journal,
pilot pointer, gate, provider and actual writer independently. Use the
checks for the observed phase and stop on any disagreement.

- Before Pause, verify the pilot owns writes and there is no coordinator
  seed, journal, gate, reopening or reservation index. For a staged Import,
  verify the complete staging chain, current pointer and approvals. Require
  at most 61 executions before fencing. If a fence already landed without
  a Pause receipt, keep it in place and reconcile the exact Pause using
  the original writer before installing this version. Measure the complete
  interrupted Restore retry as well as the first close.
- While paused, verify the fence and imported state against the original
  target. Before Activate require at most 62 executions including one
  matching signed Pause execution. Check the approvals, policy windows
  and remaining Activate conditions above. Keep Restore available.
- With the coordinator active, require
  `importedOperations(frozenStore(rows), scope, { now, policy })` to resolve on the proposed
  snapshot using current time and the authenticated policy snapshot.
  Verify every expected reservation and the proposed recovery ID.
  On a frozen copy check `inspectTransfer` in Restore mode and
  `orderedPolicies` against the proposed approval and actual current rules.
  Record whether the current phase allows Restore and what is needed
  before closing. Rehearse a retry under a backup order as well.
  Follow the conversion procedure below for long histories.
- After Restore, keep coordinator writes disabled. Check the Restore and
  reopening records and verify the serving target and pilot ownership.
  A completed handover cannot be activated again.

An older writer could leave `state` with `count: 0` after refusing the
first Request. On a pilot-owned installation this still blocks Import,
even if the journal is empty. Check for `state`, `original`, `count`,
`dispatch` and `applied` before Import. Preserve the entire export, leave
the pilot in control and independently verify there were no accepted
decisions or external effects. Require a reviewed reconciliation and a
verified clean coordinator installation before retrying signed Import.
Never clear a seed on the strength of the counter alone.

For both direct and imported installations, check the last applied
generation against the retained admission, execution, health and signed
observation records during frozen preflight. Include any later refresh,
reconciliation and rollback takeover. If these records disagree, preserve
both stores and reconcile independently before changing writers. A damaged
predecessor can prevent both normal delivery and recovery.

Active installations with up to 64 readable executions do not use the
oversized-history converter. Verify signed Import index compatibility
before installing, including on histories within that limit.
At exactly 64, a legacy installation can still Restore when otherwise
eligible. This commits execution 65. Signed inspection then refuses even
the Restore receipt. Before releasing the pilot, verify the SQLite Restore
and reopening records and the stamped R2 pointer independently.

Without a converted index, a label lookup reads at most 64 executions plus
one overflow row. A live lookup on a converted installation replays the
retained history once before probing the index. Losing a signed Import
approval blocks new offers and admissions even when the index is intact.
Switch checks, including Rollback and Deliver offers, page through all
retained executions. They check one policy history from the earliest retained Import
through Pause, Activate, the application journal and the current policy.
Observation refresh, health projection and platform preflight also check
that history, including the Admin grant for a retained Reconcile under
the current policy. Deliver checks grants and proof expiry again after
replay, before a fresh desired write or dispatch.
Measure the longest retained history before hosting, including repeated
reads through dispatch and acknowledgement.
Restore records the digest of the closing order in the same transaction
as its execution. Before closing or reopening, Restore pages through all
retained executions, including converted histories. It checks signed
decisions when present, release and recovery records, and policy order.
Legacy transitions can lack signed approvals. A malformed execution blocks
Restore even if the pilot remains fenced. Damage confined to the label
reservation index need not prevent Restore.
A retry or backup order checks the closing execution and every
retained attempt, including the original fence version and the order
of attempts across separate approvals. The closing approval must cover the
last applicable observation, refresh and reconciliation before reopening
can proceed, even under a backup order. A damaged order
or conflicting attempt stops reopening. Preserve both stores for independent
reconciliation. For a journal already closed by an older writer without
this index, the fallback reads up to 65 executions plus one overflow row.
Stop before upgrade if an interrupted legacy Restore lacks a readable
closing execution. The index cannot reconstruct it. Keep the pilot fenced
and preserve both stores until independent reconciliation.
This limit applies to completed as well as interrupted older Restores.
Beyond it, receipt replay and renewal refuse. Reconcile independently
before upgrading.
Before installation, measure the first Restore and retries with the longest
expected histories and attempts. Each candidate winner requires a capacity
check against the full attempt history. Measure Deliver and ResumeRollback
with the longest histories and largest supported bundles against the host
time limit.
Signed receipt inspection keeps its 64-execution limit even after conversion.
A remaining reservation header or boundary proves the history exceeded the
limit. Inspection refuses even if a partial restore lost the older executions.
Generated offers try at most 64 names per plan, counting both pilot and
journal collisions, and require permission for the chosen name. When all
are claimed, use a fresh, independently verified ID with the signed command.
The environment view rechecks ownership and the CONTROL version after proof
reads. A policy change denies the read. Expired proofs and grants withdraw
affected offers. A fresh Deliver requires the promotion proof and recorded
participants through the final policy sample, or the retained archive for
a rollback. The dedicated promotion runner has no team grants and cannot
read the environment view. Use its private signed command. If the provider
already serves the exact pending target and the desired pointer and
manifest agree, the current executor can acknowledge that switch without
a new dispatch. A new acknowledgement requires the exact pending dispatch
record in SQLite, even if the provider and desired state already agree.
Signed switch checks replay the ordered journal from the imported or empty
seed and compare the retained live and rollback slots. A closing Restore
order, reopening attempts or a confirmation contradict an active writer.
Keep both stores intact for independent reconciliation. A takeover claim
must follow settlement of the prior release. A later refresh can follow
the claim. Reconcile missing actions against the journal before retrying,
even when Request or Approve remains available. Replay cost grows with
history. Measure it on the target host before enabling delivery.

If the pending record is missing, preserve the journal and reconcile the discrepancy
independently. Never manufacture a pending record. When rollback stalls,
check both the desired pointer and the manifest. After dispatch, neither
can be recreated to complete the switch.

If the view cannot confirm the coordinator writer, it withholds actions.
History remains readable only while provider readback agrees with the
journal and the reader remains authorised. A pilot that advances the
provider can cause a 503. Check the owner, epoch and pilot fence first.
The pilot may still own writes. If the view reports occupied or unverified
labels, check staging and provider history before choosing a new label.
An authorised operator can cancel an existing colliding reservation while
the coordinator owns writes.
An in-flight collision also shows a warning. A Deliver offer cannot prove
that a provider will accept a reused label. Check provider history before
acting and preserve the original journal for reconciliation.

#### Active installations with more than 64 handover executions

**Do not install this writer on an unconverted long history.** A fresh
Rollback will refuse even after a failed observation, when Restore also
refuses. [The offline rehearsal](legacy-import.ts) models a prerequisite
for that upgrade. It provides no hosted installer or permission to write.
If conversion refuses, keep the existing writer in place and reconcile the
frozen evidence before proceeding.

1. Freeze the sole coordinator writer. Keep the independent recovery route.
   Reconcile the journal, fence, provider and retained approvals. Retain the
   complete frozen coordinator export as compact UTF-8 JSON with a separately
   held SHA-256 pin. A pin calculated from a candidate cannot prove completeness.
2. Run `upgradeLegacyImport` with those exact bytes, scope, trusted pin and
   the independently verified `FrozenPolicy`. Supply the current scoped
   rules, their exact storage version and the inspection time in milliseconds
   under the same freeze. The converter shares receipt inspection's checks
   on execution windows, renewals, grants, journal replay, retained proofs
   and observations. Older exports may lack signed Pause or Activate executions.
   Each present transition must be unique and match its receipt and target.
   Missing signatures never establish approval. Orphaned refresh or recovery
   rows, a recovery hold or reopening record block conversion.
   Both converters refuse an unacknowledged Start or Rollback under a staged
   label. Independently resolve it before upgrading. Check earlier settled
   switches against provider history too. Conversion cannot certify them.
   If the **latest acknowledgement** reused a staged operation label at a
   higher generation, the ordinary converter refuses. Only for a verified
   static installation, keep the origin and desired store frozen too.
   Run `upgradeLegacyStaticImport` with the same inputs and the
   independently identified stores. The actual
   static origin, desired pointer and immutable manifest must match the exact
   applied target in the journal. The static converter limits both pointers
   to 4 KiB each. Keep the label reserved. A matching target
   proves neither health nor approval. Rehearse a fresh signed Rollback
   after a failed observation. For other providers or any missing proof,
   stop and use independent recovery.
   The conversion preserves all originals and adds immutable reservations to
   the same snapshot. Compare the entire result independently before atomic
   installation under the freeze. Refuse missing, conflicting or unreadable
   history. Never truncate the export or invent a missing approval.
3. Before allowing writes, check the installed snapshot against the reviewed
   result and rehearse recovery. Measure host cost through projection, admission
   and the refreshed view. Two plans can require up to 128 successor lookups
   per projection. Retain both snapshots. To revert, reconcile later
   decisions and provider state first and use a reviewed compatible writer.
   Never restore an earlier snapshot over subsequent commands.

This relies on trustworthy, immutable coordinator records. The header binds
the pin, epoch and scoped sources. Its `inventory` field also commits to
every executed Import order digest in key order. The live admission or
offer compares the digest of its full replay before probing any label.
Losing an execution blocks admission even if another order used the
same label. The frozen lookup without a live policy is only for an
independently verified copy. Earlier rehearsal headers without this
field require a new conversion from the independently pinned original
export under the same freeze. Never derive the field from a suspect copy.

Each occupied label and a final terminator record the preceding occupied
label. One sorted successor lookup proves a
name lies inside an open interval or is already taken. A missing boundary
cannot widen the adjacent interval. Each live lookup must also agree with
the labels replayed from the retained stagings. A damaged lookup or a
disagreement blocks that name.
No projection, approval or new writer can populate this prefix at runtime.
A substituted snapshot or lost custody requires independent reconciliation.

Exact retries and Cancel retain their checks. Cancel a colliding reservation
before Start. Before upgrading, reconcile any in-flight Start or Rollback
against the imported labels. Deliver and ResumeRollback require proof
that the operation is free before writing, including on a retry. If a
collision or damaged history blocks progress, preserve the pending record
and reconcile with the independent recovery copy. A provider-confirmed
pending target can still be acknowledged without another dispatch.
An unreadable index after activation can also block Rollback while a failed
observation prevents Restore. Keep the independent recovery route available.
Run `bun test ./writer-admission.test.ts ./import-custody.test.ts ./imported-operation.test.ts ./legacy-import.test.ts ./handover-receipt.test.ts ./rollback.test.ts` here.

If the latest coordinator acknowledgement reuses the source label or any
retained staging label, inspection returns an empty 409. Keep writes paused
and verify the actual provider history independently. A later 200 after
another release cannot resolve the earlier ambiguity. If Restore leaves that
acknowledgement in place, the conflict persists. During an operator
recovery hold even receipt reads return 409. Preserve the hold and all
associated records, including `recovery:gateway-applied-at`,
`recovery:gateway-approval`, `recovery:gateway-dispatch` and
`recovery:gateway-reconciliation`. Any one of these records blocks
switches and Restore. There is no automatic unfreeze.

A rules version identifies one write to the scoped policy. The approvals
and renewals for executed or attempted orders, retained release decisions
and inspection must fit an order in which no replaced version becomes
current again. Inspection checks roles against the rules where the version
still matches. For older versions only the retained role assignments can
be compared. Inspection skips unused orders and cannot tell when an
unrecorded policy change happened.

Approval windows must allow the steps and attempts to run in order.
Every signed Import execution requires a matching approval, even after
supersession. Renewal cannot replace a missing Import approval. Preserve
both stores and reconcile independently. For other executed transitions,
the execution can prove its decision even when the separate approval row
is missing. The check then uses the decision’s recorded expiry. A lost
renewal could have shortened the window. Reconcile any missing records with
your independent copies before relying on the timing.

A stamp needs the exact decision in the SQLite execution or the separate
retained approval. A later renewal alone cannot prove an earlier stamp.

Only if the remaining checks pass, a 409 can include the checked receipt
with either or both of these warnings.

- `"importExecution": "unverified"` means no Import execution survives or
  the saved Import index or staging evidence conflicts with the surviving executions.
  The later receipt cannot establish complete Import provenance. Preserve
  the snapshot and compare it with independent records.
- `"reopeningEvidence": "unverified"` means a renewal displaced an approval
  needed to corroborate a reopening stamp. The reply omits all reopening
  details, including any claim of confirmation.

Keep writes on hold and reconcile those records with independent evidence.
Other conflicts, including contradictory records or more than 64 executions
including earlier Import stagings, return no receipt. Inspection also returns
an empty 409 if an older writer recorded a renewal before its original
decision, or if a renewal in the same millisecond records different authority
such as a new token expiry. Preserve the records and reconcile the timing
independently.

A Restore receipt requires the gate to be `restored`, which blocks new
coordinator releases. An earlier R2 write can still land late, even if the
fence looks unchanged. For a pending or confirmed attempt, the recorded
fence cannot name the R2 version containing the reopened bytes. While
the marker is present, a pending attempt must name that exact version.
A pending attempt requires the exact fence, the reopened bytes or a later
readable pilot generation. Only the exact reopened bytes may carry a stamp.
It must match a retained attempt and, once confirmed, the recorded winner.
Before returning a confirmed Restore, inspection requires the reopened pointer or
a later pilot generation. A conflicting stamp on the original reopened bytes
blocks the receipt. Closing the pilot again also makes that historical
confirmation unavailable. Save it before applying a new fence.
An absent stamp or later release
cannot independently verify the winner. Account for outstanding writes
and check R2 separately.

| Restore `reopening` | What SQLite recorded |
| --- | --- |
| `NoRecord` | No saved attempt or confirmation. Inspection found the expected unstamped marker. The R2 outcome is still unknown. |
| `Unconfirmed` | The original fence version and every attempted approval stamp. Compare them with saved R2 metadata and operator records. Reading never confirms a write. |
| `Confirmed` | The stamp that reopened the pilot. Confirmation clears the pending key and preserves competing attempts. Later writes may have changed R2. |

Each stamp is the order digest, a colon and the approval time in Unix
milliseconds. A different approval may have reopened the pilot. A refusal,
missing order or unexpected reply leaves the result unknown. Keep writes on
hold. No receipt authorises a retry or a manual write.

Run the model and signed inspection checks here to cover restart and
recovery after lost replies.

~~~sh
bun test handover-snapshot.test.ts handover-history.test.ts handover-timing.test.ts handover-policy.test.ts handover-receipt.test.ts handover.test.ts reopening.test.ts hold.test.ts
~~~

## Nominated Admin channel

Use the reviewed, digest-checking coordinator build. Keep the one-time
[Admin relay](admin-channel.ts) separate from the gateway and the workload.
Before each step, the operator verifies the serving generation, retained
proof, desired records, origin and the exact instruction. Store the order
as canonical UTF-8 JSON without a BOM under `<scope>/handover` in CONTROL.
Record its R2 version. Keep exclusive control through cleanup and use
conditional writes. Set short-lived rules for the nominated direct
Admin, the requester, the approver and the independent observer. Never grant
the observer a release role. Have that exact order
[approved](#handover-approval) before deploying this relay.

Pin the temporary Worker to the verified external TrustedHost namespace
(`ENVIRONMENTS`), `ENVIRONMENT_SCOPE`, `SITE_ORIGIN` and `ORDER_DIGEST`
(lowercase SHA-256 of that exact order text). Use only the exact
`/p/coordinator-admin` route behind the same Access application. Disable
workers.dev, preview URLs, logging and other triggers. Verify the binding,
deployed versions and anonymous redirect. Remove the route and Worker after
the step. Do not carry the relay into the next order.

The nominated Admin must independently check the step, environment, epoch,
operator, target and digest. Use the same empty POST for service and human
callers on both approval and execution routes. A service authenticates
through Access with its own credentials from the secret manager. A person
can use the command below. For services, send the same empty POST with
`Content-Length: 0`, `X-Laranja-Order` and the Access service headers
from the secret manager using a non-browser client such as curl with
`--header @-`. Do not send Origin or Sec-Fetch headers. Some fetch clients
add these automatically. Keep sessions separate and disable verbose traces.

~~~sh
cloudflared access curl "$site/p/coordinator-admin" -X POST -H "Content-Length: 0" -H "X-Laranja-Order: $digest"
~~~

The relay accepts no browser commands or supplied snapshot. The coordinator
checks the order digest, caller, approval and grants again. Compare the receipt
with the reviewed pointer and expected writer and epoch. Import returns pilot
at 1, Pause returns paused at 2 and Activate returns coordinator at 3. Restore
returns pilot at the instruction epoch plus one. SQLite can commit Restore
while R2 is still fenced. Reconcile both before retrying the same order.
A receipt can be historical. Verify the fence, serving bytes and actual writer independently
before proceeding. A missing or unexpected response means the outcome is
unknown, including a failed recheck after a write. Reconcile before retrying
the identical order while its approval is current. Never advance on a timeout
or enable both writers.
Retire only the exact temporary order and grants after checking their versions.

### Rehearse a lost Import reply locally

Run `bun test trusted.test.ts -t "an existing release moves"` from this
directory. The signed Workerd drill mounts one bundled relay at a time
against the same private Durable Object namespace. It discards the Admin
reply, restarts with only the inspection route, checks that an expired
grant leaves the outcome unknown and reissues the grant for the same
operator and order. The pilot can still write. The coordinator cannot
take over from this check. The drill uses synthetic identities and local
storage. It cannot establish the state of a hosted installation.

Run `bun test handover-approval.test.ts` for refused, expired and withdrawn
approvals. It also drops the Admin reply for Pause, Activate and Restore, then
repeats each order and requires the same receipt with no further writes. Run
`bun test reopening.test.ts` for interrupted Restores, new recovery fences and
the manual write.

### Check an uncertain Import

If the Import reply is missing, keep the exact order. Remove the Admin relay
and its route. Close approval and execution.
Use the separate [read-only relay](import-status-channel.ts) with the same
verified binding, scope, origin and order digest. Expose only the exact
`/p/coordinator-import-status` route behind the same Access application, with
workers.dev, preview URLs, logging and other triggers disabled. With ordinary rules the
nominated Admin checks the order and uses their own Access login.

~~~sh
cloudflared access curl "$site/p/coordinator-import-status" -X POST -H "Content-Length: 0" -H "X-Laranja-Order: $digest"
~~~

For a scoped check, grant the same [inspection permission](import-inspection.ts)
to a person or agent using their own Access identity. Automate setup and cleanup under the
installation’s policy owner identity. Give the inspector a separate identity
without CONTROL access. Check coordinator compatibility and rollback first.
Reserve both CONTROL keys exclusively. If earlier temporary controls remain,
close their routes, settle outstanding requests and archive the exact records.
Verify ownership and versions before retiring those temporary controls.
Stop on an active policy or uncertain ownership. Create each new record
only if absent. Stage the original unchanged order at
`<scope>/handover` and the compact JSON below at `<scope>/rules` in the
shown field order without a trailing newline. Substitute the production scope, SHA-256 of the original
order bytes, principal, verified Access issuer and application
audience, and a fresh interval in Unix milliseconds of at most ten minutes.

~~~json
{"kind":"InspectImport","scope":"example/app/production","order":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","principal":"service:inspect.access","issuer":"https://example.cloudflareaccess.com","audience":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","starts":1900000000000,"expires":1900000600000}
~~~

Use the same empty POST for either identity. An agent uses its own service
credentials from the secret manager and must already have Access to the
route. A person uses their own Access session. Keep credentials and assertions out of logs. Only the
status handler accepts this window. It checks both storage versions and
the session and window deadlines before returning. Freeze control changes
through the read since separate storage reads cannot lock both records.
Arrange automatic cleanup even on error. Remove the route and relay,
verify and remove only the two owned versions and confirm closure.
Retire any temporary Access admission and credentials. Never mix this window
with normal rules or replace a live policy. Reinstalling rules changes their
version and requires fresh approval for any subsequent command.

For a signed order both paths require matching execution and approval
history and the current staging digest at the front of the Import index.
Each new staging records the exact executed approval, raw order digest and R2 version together at
`migration:current-import` in the same transaction. All three must match.
This extra record grants no authority. If present it must agree with the
source, index and last feasible execution before replaying or replacing
Import, starting a new Pause or activating the coordinator. A contradictory
record produces an unverified receipt. A downgrade that restages Import
without updating the supplemental evidence can cause this conflict. Freeze
writes, preserve the snapshot, original order, approvals, R2 object versions
and provider receipts, and compare them with independent recovery copies.
Restore only a corroborated, consistent snapshot under the recovery plan.
Do not delete the conflicting record or retry with a new approval.
An already fenced Pause can still finish so the operator can Restore. A missing record leaves signed
presence inconclusive, including after a no-op that stored no new staging.
Give the inspector the original order type alongside its digest and record that type with the result.
An earlier order cannot establish presence after a new staging, even if the
pilot bytes are identical. A signed installation without the index gives an
inconclusive result. Preserve its evidence for independent reconciliation. Different orders with identical
content cannot substitute for one another. Orders from before signed
approvals can only establish the presence or absence of a matching source
comparison. Any surviving signed approval blocks that legacy check. They cannot establish which request stored it. An index that disagrees with
the saved executions leaves the check inconclusive.

Upgrade both the status relay and coordinator before submitting an Import
that needs version 2 evidence. The check reconciles retained comparisons
with the current pilot generation. A signed result checks policy ordering and available grant evidence.
It cannot recover superseded rules or authorise Pause. A rollback of
either side makes the check inconclusive. Require HTTP `200`, `version: 2`,
the pinned digest in `order` and the expected `orderType` (`signed` or
`legacy`). Reject older bare answers. A result with `staged: true` confirms the exact Import comparison is in the
coordinator and matches the current verified pilot pointer, R2 version and
ETag, retained bytes, desired records and provider target. A `200` with
`staged: false` confirms the comparison is absent at the time of the check.
Any other response leaves the outcome unknown. A stored comparison cannot
identify a particular dispatch. The check makes no writes and grants no
authority to Pause. Verify the fence, serving bytes and actual writer
independently before proceeding. Remove the read-only route and relay after
the check.

An absent comparison is a point-in-time result. A request still in transit
could arrive later. Keep the pilot as sole writer. Account for outstanding
requests, verify the approved order and pilot again and obtain current
authority and approval before any repeat. If the old controls have expired, use
a fresh approved inspection window with the same exact order and nominated Admin.
Never revive expired grants. If the pilot or staged comparison differs,
establish the current verified source and review a new Import order before
replacing the staged comparison. Never infer absence from an error.

## Writer handover

Run `bun test handover.test.ts handover-approval.test.ts reopening.test.ts trusted.test.ts` here after both frozen installs. The [integration test](migration-fixture.ts) starts with a nonempty pilot pointer at generation 16, staged HTML bundles and evidence, an equivalent desired manifest and a simulated provider serving that target. The pilot has one installation-wide R2 release key. Bind HANDOVER to exactly one organisation/project/environment in a **disposable** store.

1. An operator places a [scoped instruction](migration.ts), target, nominated operator, requester and independent approver in CONTROL. The approver [approves that exact order](#handover-approval). The nominated operator must then authenticate with a current direct production admin grant. The private handover call does not accept a replacement snapshot in the request body. Import compares the expected and actual canonical pilot pointer, archived data and confirmed target.
2. The pilot advances to generation 17 after the first comparison. A stale pause fails and the pilot keeps control. Repeat Import with the newly confirmed target. Pause fences the R2 key before committing the imported SQLite state. If the reply is lost, the stored comparison identifies the same fence after restart. A conditional replacement of the pilot release key prevents a delayed write using the former ETag. The [fence](../../src/release/internal/serving.ts) binds the R2 source version to a nested snapshot of the verified site. Only the gateway’s static serving path can use that snapshot. It checks the bundle digest on each read. A release command requires an ordinary top-level pointer and cannot use the fence as write authority.
3. Activate checks the fence and target before enabling the coordinator. Each signed command that can change state needs the current writer epoch. Prior receipts remain readable with current authority. The [SQLite gate](handover.ts) serialises transitions with the same object that owns release decisions.
4. Restore requires a settled, independently observed target, matching provider and desired state, and the pilot-format assets and evidence for the resulting pointer. The test stages these archive bytes separately. Close the coordinator gate before conditionally returning the key to the pilot. Preserve the latest verified generation, original snapshot and prior receipts. Reopening the pilot ends this rehearsal.

Use the read-only Import check after an uncertain Import. For subsequent steps, reconcile before retrying the same instruction. Historical receipts cannot reactivate a writer. If the pilot wins before fencing, recheck its state and repeat the comparison. Once fenced, keep the installation paused and reconcile any change before proceeding. The rehearsal accepts a canonical initial pointer and HTML-only releases. It writes JSON with a trailing newline on restoration to distinguish an unchanged pointer from its original ETag. Never use this fixture as a live migration script. Keep the fence-aware gateway serving until Restore has put the ordinary pointer back. An older gateway cannot read the fence. A production rollout still needs verified archive transfer, a supported provider adapter and recovery from failed observations.

## Independent static rollback

People and services use the same signed commands under their own identities.
Check direct production Admin grants before upgrading. Project-bound service admins
gain rollback, reconciliation and history access. An operation delegation
precludes direct recovery by that agent even if the generation changes.
The runner and observer cannot act as admins. Keep the observer separate
from the initiating, replacement and reconciling operators across rotations.
After a service acts, retain a coordinator that understands its receipts.
Earlier hosts reject this history and block subsequent releases and Restore.
Service recovery requires an explicit `changeScope`. Verify that the project
matches the production scope before upgrading. Enabling this binding also
requires a verified Change selection for new promotions. Reconcile, History and
Rebuild reject anyone named as the agent for that operation, even under a
malformed nomination naming a person. Existing human reconciliation
receipts retain their original permission check. Run
`bun test service-recovery.test.ts` for both paths through the production origin.

Run `bun test rollback.test.ts` here. This local rehearsal calls the private [signed host](host.ts) directly. It needs a valid Access assertion, the coordinator, the archive, the provider and an independent observer. It works without the dashboard, the active preview, the Change journal or the original publisher.

1. Choose a new operation ID and the current base generation. After a successful release, use its retained predecessor. After a failed observation, use the last independently verified release. With no verified target, stop. The static plan has `kind: "static"`, the retained bundle digest as `release` and the retained evidence ID as **both** `evidence` and `id`.
2. Send `POST /` with `action` set to `Rollback` and the exact `target` containing scope, operation, base generation and plan. Include the active writer epoch during handover. The coordinator compares the applied target, desired pointer, manifest and provider. It checks the original evidence and bundle in STORE. The receipt says `executing` at the next generation. The operation remains in `recovering` until observed.
3. As the same operator, send `Deliver` with the original target and base generation. Each external write requires current authority and verified retained bytes. After a lost reply, retry the same operation. The provider accepts only the expected predecessor or the exact prior switch.
4. An independent observer checks the served version and health, supplies a fresh report and sends `Observe` with the **new** generation. Successful rollback consumes the one-step recovery target. Keep the failed release and the recovery in the journal. Rebuild D1 from that journal if needed.

### If the rollback operator loses access

Use the private signed host. Keep the original account revoked. Read the executing target from the accepted rollback. It must include the same scope, operation, **new** generation and complete retained plan. An expired login or conflicting delegation alone does not qualify while the original operator still holds active production Admin access.

1. Check the provider and desired state. If a switch may already have reached the provider, use Reconcile below. If its outcome is uncertain, keep the writer fenced until the provider confirms the target.
2. In the trusted `<scope>/rules` record set `rollbackRecovery` to `{ target, successor, expires }`. Use the executing target, the chosen direct production Admin principal and a short expiry in Unix milliseconds. Preserve the rest of the rules. Only the trusted policy operator can issue this nomination.
3. The nominated admin sends `POST /_recovery` with `{ "action": "ResumeRollback", "target": … }`, their own Access assertion and the current writer epoch for an imported site. The coordinator checks the journal and retained proof. After reading the archive it checks the serving predecessor, desired pointer and manifest inside the final ownership and policy checks. The SQLite claim rechecks the signed session, grants and nomination. A refusal at this point leaves the claim open. An accepted claim records both operators and fences ordinary delivery for this operation. It cannot change the approved bytes or allocate another generation.
4. After a lost reply check for a completed switch first. Reconcile a pending switch against the live target. If no dispatch was attempted, retry the same nomination and target. A recorded successor cannot be replaced by editing the nomination. After acknowledgement, an independent observer verifies the served files and signs Observe. Remove the temporary nomination once settled.

ResumeRollback and Reconcile check that the recorded claim still matches and the acknowledgement cannot predate it. If the clock moves backwards, verify the time, the saved claim and the provider before retrying. ResumeRollback rechecks the retained archive after dispatch. If the archive becomes unavailable and the switch is pending, use Reconcile against the exact confirmed target. A refusal can also arrive after dispatch if authority expires before acknowledgement. Check the actual target even after a 403. Save the private response with the incident record. It identifies the original operator, successor and claim time. History preserves the original decision and observer.

If a provider rejected the write and still serves the predecessor, Reconcile cannot acknowledge the switch. Keep writes fenced, preserve both targets and the provider record, and escalate to the independent operator. The same restriction applies if the recorded successor also loses authority before dispatch. Do not clear the pending marker or edit the receipt to retry. This rehearsal has no automated recovery for those cases.

## Recovery after a provider switch

Use the private signed host. Run `bun test reconcile.test.ts history.test.ts trusted.test.ts` here. The fault provider in the test entry point commits a switch and withholds its reply. The trusted build excludes that entry point.

Send `POST /_recovery` with the signed assertion and a body containing only `action` and `target`. The target includes the exact scope, operation, **executing generation** and plan from Start or Rollback. Observe uses this same executing generation. Request, Approve, Start, Rollback and Deliver use the preceding base generation. These three actions require a current, directly granted production admin in that scope. They share the Cancel permission check without issuing a cancellation. ResumeRollback uses the rollback permission and the nomination above. Keep recovery restricted to direct admins if cancellation rights change.

| Action | Evidence required | Result |
| --- | --- | --- |
| Reconcile | The executing operation, recorded Start or Rollback, a matching pending dispatch or acknowledgement, exact desired pointer, immutable manifest and live provider target. Supply the active writer epoch during handover. | Recheck the dispatch record or existing acknowledgement inside SQLite before recording the operator and acknowledging the switch. Retries preserve the original observation window. The separate operator receipt records when the admin reconciled the switch. No provider or R2 writes. The result remains `awaiting-observation`. |
| History | The current generation and matching Start or Rollback. Compare every scoped D1 row with the ordered journal. | Return the matching rows. A missing, stale or unreadable projection returns 409. |
| Rebuild | The same journal checks. | Replace only the named scope in an atomic D1 batch, check the readback and return the rows. |

History and Rebuild both return 413 when the scoped journal exceeds 64 decisions. This limit does not stop the coordinator from recording further decisions. Only the coordinator projects this scope. The pilot has no D1 writer. The operator receipt stays in SQLite outside the decision rows and the build archive.

A runner with an expired grant cannot resume delivery. If a switch already happened, an admin can reconcile it without reviving the original permissions. A current runner can still confirm an exact prior switch through Deliver. Every new external write needs fresh execution authority. Never infer a switch from desired state alone.

If the observer disappears, keep the release open and health unknown. During handover the pilot keeps serving the imported snapshot. Assign a separate observer in trusted policy. Check the real version and response before providing a fresh report and signing Observe. The original requester, approver and executor remain ineligible to observe even after a role change. Check settlement, archive the verified evidence, then restore the pilot. A D1 row cannot approve a release or supply a health report.

If the provider disagrees or the switch never happened, keep the pilot fenced and reconcile the discrepancy independently. After a failed observation, check whether a [verified recovery target](#independent-static-rollback) is available. This recovery path cannot force a deployment, withdraw a partially executed plan or perform an automatic rollback.

## Independent production observation

Run the [observer](observe.ts) on a separate host with a trusted installation configuration. Pin the public HTTPS origin, production scope and designated service identity outside the candidate. Supply the exact applied execution Target from the trusted origin, including its operation, generation, static plan and evidence. Use the reviewed checkout with both frozen installs. The probe needs no cloud credentials.

```bash
bun engineering/coordinator/observe.ts "$target_file" "$origin" "$scope" "$observer" > "$report"
```

The observer [samples the site](../../docs/observation.md#check-from-outside-the-gateway) until the reported generation and the served bytes agree five times in a row. A route can briefly serve the previous HTML after the new version appears. Check the exit status. If the window ends without five matches in a row, for example because of a persistent mismatch, HTTP errors or redirects, there is no report. An unsettled release stays in flight with unknown health. Run the observer again. If the site never agrees, keep the release unsettled and investigate the origin independently. See [persistent wrong files](#persistent-wrong-files) before attempting recovery. Observing again never repeats a deployment. The output contains no authority. The trusted control publisher checks the target and designated observer before staging the exact report at `<scope>/observation` in CONTROL. Never give the observer general write access to that bucket. Authenticate the designated observer separately for the existing private Observe or [refresh](../../docs/platform-evidence.md) command within 30 seconds of the last sample’s start. The host checks the same execution, current policy, observation time and writer epoch. An imported pilot snapshot has no signed observation receipt. Settle a fresh coordinated release before using platform evidence.

### Persistent wrong files

Use this procedure only for an acknowledged static promotion still awaiting observation. For an already verified release, use the rollback procedure directly. If a rollback itself cannot be verified, keep writes on hold and reconcile the provider and archive independently.

A signed negative observation **permanently settles this execution as failed**. Never automate this step. After allowing for propagation, independently compare the applied target, provider and public route. Confirm the exact generation on both responses and calculate the [bundle digest](../../src/hosts/import-site.ts) of the wrong files. Keep the target, measurements, digest and exact command with the incident. The report itself carries only the target, observer, time and verdict. Review the irreversible decision before starting the fresh window.

For example, from the checkout root with both independently captured files, run the following command. Omit the last argument only for a generation-confirmed 404 on the stylesheet. Keep an empty stylesheet as a file.

```sh
bun -e 'import { bundleDigest } from "./src/hosts/import-site.ts"
const [page, css] = Bun.argv.slice(1)
console.log(bundleDigest(await Bun.file(page).bytes(), css ? await Bun.file(css).bytes() : null))' index.html styles.css
```

Verify that a compatible, previously verified release and its evidence are available for recovery.

Only after that investigation, have the independent observer repeat the check against that exact target and wrong digest.

```sh
bun engineering/coordinator/observe.ts "$target_file" "$origin" "$scope" "$observer" --confirm-mismatch "$wrong_digest" > "$report"
```

This separate check emits a negative report only if **every sample** in a fresh window returns those same wrong bytes under the applied generation, with at least five samples. If the digest equals the planned digest, the site converges, a sample fails or the files vary, stop. There is no report. Use the ordinary observer again. Missing observation alone cannot establish failure.

Persistent HTTP errors, redirects and varying files still leave the release in flight. There is no automatic rollback.

On success, check the target and negative result against the reviewed decision, then use the same trusted publisher and signed Observe procedure above. If the report expires, repeat the measurement. Check the failed receipt before a separately authorised direct Admin starts [independent static rollback](#independent-static-rollback). The currently assigned observer cannot request rollback. Verify the retained files under the new generation with the ordinary observer. This procedure cannot recover a missing archive or a disputed provider switch.

## Production clients

Run `bun test selected.test.ts` here. The signed local exercise requests a release in the dashboard, approves it through MCP, delivers it as the trusted runner, reads the actual site and checks history through the CLI transport. The provider and observer are fixtures.

Bind the private environment namespace as `ENVIRONMENTS` with `ENVIRONMENT_SCOPE` set to the policy’s `organisation/project/production` path. An imported environment also needs the trusted `ENVIRONMENT_EPOCH` from the fenced handover. Never expose the namespace, its internal routes or the epoch header directly to a client. In this mode the gateway refuses direct promotion and rollback. Only the provider-confirmed target can serve traffic. Keep existing installations on the current writer until handover is rehearsed.

Open `/p/environment`, run `laranja environment get --json` or call `get_environment`. Check the Change, generation and plan. Use one returned action unchanged in `laranja environment act <action.json> --json` or `act_environment`. Refresh after a conflict or a lost response. The coordinator derives the target again, checks grants and dispatches through the signed command path. A rollback first reserves recovery. The same operator then confirms delivery. Runner and observer use their separate signed service commands. The view shows up to 64 recent decisions. Fresh observation requires a matching report from the assigned observer within 30 seconds. Missing or stale observation leaves health unknown.

## Worker and runner authority

Run `bun test platform.test.ts rollback.test.ts` here. The test observes the selected static site, checks a separately reviewed Worker plan through the gateway and requests the matching runner from the same environment. It rejects a moved selection, drifted plan and superseded offer. Recovery independently verifies the bytes served through the gateway after rollback. The platform records use synthetic Cloudflare and supervisor data.

Follow the [private platform evidence procedure](../../docs/platform-evidence.md). A coordinated installation uses `POST /p/platform` to check the gateway plan and the existing runner controls to request the paired CLI. Both checks use the private `/_platform` route. The decision depends on the signed release journal, active participants, current selection, installation, exact pair and fresh observation. The caller cannot supply those records. The independent updater still performs the provider mutation and checks deployment history. The supervisor owns local restoration. A successful preflight cannot establish either outcome or cancel a write that is already in flight.

Dashboard, CLI and MCP show the redacted platform result inside the environment view only while its evidence matches the release and live runner state. Use the independent operator path to reconcile missing evidence. These checks do not install the coordinator, manage CONTROL credentials or activate a site.

Use CONTROL to revoke release authority. The Access policy on the gateway grants access to the project interface. Update both policies together when removing access. The signed coordinator checks CONTROL independently before every release action. When no switch is pending, the static route reads the acknowledged target from the sole writer’s SQLite state. The gateway still verifies the R2 bundle on each request. A pending switch requires live provider confirmation. A newly switched target also needs its desired pointer and manifest. An unresolved switch or inconsistent acknowledgement fails closed. Status and control reads still consult the provider, so successful static reads cannot establish health.

Run `bun test serving.test.ts rollback.test.ts` here. This protects settled serving from provider read failures. It still requires a responsive coordinator and R2. Keep out-of-band writers disabled and check status for drift before taking any recovery action.

### Reserve an archived folder offline

Run `bun test ./direct-reservation.test.ts` here after installing both locked dependency sets. The fixture takes a [direct upload](../../docs/automatic-previews.md#rehearse-a-direct-static-upload) through signed review and archive, then authenticates the submitting principal again. It reads back both files from the scoped archive, checks the effective test requirements and nominates a separate eligible verifier. The direct evidence ID covers the confirmed archive view, reviewer and policy version. The plan binds the operation and evidence. The view still says **Tests · Not run**. There is no Git head or build claim.

One trusted host owns a single direct service in this isolated environment. It independently retains the successful archive result, resolves the current compatible binding, rules and verifier, and owns the stable store handle. To reserve, the caller supplies only the operation ID and Access request. Advance the binding revision on every service, Access issuer, audience or mode change, and use a new policy version whenever rules change. Never derive these values from caller input. Retain the exact versioned registration to interpret the evidence. Require reliable object sizes, bound all reads and preserve immutable bytes. This adapter refuses delegated requests until the journal can retain their attribution. The serving observation describes the earlier review only.

Run `bun test ./direct-approval.test.ts` for the independent decision. The host retains the exact registration, accepted Request and reservation receipt outside caller control. The nominated verifier supplies a separate signed Access assertion and confirms the full target, including the operation, scope, base generation and plan. Access authenticates the principal. It does not sign the target. Reconstruct the original Request and compare the entire retained record, including both grants. Refuse changes even under the same policy version. Both reservation and approval refuse an operation with a delegation or a requester listed among the verifiers.

Before and after checking the archived bytes, read the current state from the same Workerd journal. Require an unchanged reservation or the same already-approved operation for a lost reply. Recheck the verifier session, current binding and both participants’ grants throughout preparation. If the record is missing, the session expires or the state changes, withhold approval. An identical approved retry still needs current authority. Read the journal state after a retry. If cancellation commits while a retry is in transit, the journal can return the historical approval receipt while the environment is idle. That receipt cannot authorise execution.

These two fixtures submit prepared commands to an unsigned Workerd journal. They demonstrate generation checks, conflicts and cancellation. They cannot enforce the original Access expiry. Never expose their unsigned interface.

### Admit a signed folder reservation and approval offline

Run `bun test ./direct-admission.test.ts` here for the first release in a fresh environment. The [isolated test host](direct-admission-fixture.ts) verifies Access for each Request and Approve. Each caller confirms the full target. A trusted installer stages one successful registration in the environment’s SQLite storage. The test bucket transports setup data and simulated faults. First installation requires empty storage. If either the original pointer or the environment state is missing, preserve any surviving records and reconcile before retrying. Keep the installer and inspection controls private to the test harness.

The policy version in the target identifies the entire registration. The installer records each used version in SQLite alongside the current registration. Repeating the exact current registration is safe. Every change requires a never-used version, including restoring old grants. Keep the version markers with the journal across restarts. The current marker binds the current registration and every retired key. Losing any marker, a decision or its retained registration stops installation and admission. Preserve the surviving records even on a 403. The synthetic hold commits two stop records together. Either surviving record blocks admission and installation. This does not cover loss of both. The rehearsal allows 256 versions per environment. Before reaching capacity, stop externally and preserve the full history. A refused update cannot revoke the previous grants. This consistency check cannot detect a coordinated rewrite or rollback of the entire database. Preserve older journals without these markers for independent reconciliation.

The [admission check](direct-admission.ts) reads the immutable archive and checks for a pilot pointer before entering SQLite. It requires exclusive ownership of the fresh environment and a stable archive. External storage is outside the transaction. Inside one transaction the host checks the exact registration, current grants, session deadlines, hold and environment state, then records the Domain decision. The original pointer must be empty. Both journal indexes must contain exactly the decisions for the current phase, including on retries. An orphan key or contradictory receipt stops admission. The Request retains the full registration. Both decisions retain the principal, policy version and original Access expiry. Neither of these decisions dispatches work or changes serving.

After a lost reply, retry the same action and target with a current login. A retry cannot renew expired authority. A delayed Request can return its original reservation receipt after approval only while both original sessions remain valid. Check the journal separately for the current phase. If authority has changed or a reply is uncertain, preserve the journal and reconcile before attempting a replacement. Before hosting, protect browser actions against forgery and require the exact canonical request body before admission. Prove cancellation under current authority, independent observation and rollback of the archived bytes. Keep Git-selected sites on their existing selection checks.

### Deliver the approved folder to the static origin offline

Run `bun test ./direct-execution.test.ts`. After the independent Request and Approve decisions, only the registered runner service can send signed Start and Deliver requests for that original target. The [direct execution adapter](direct-execution.ts) reconstructs the original Request from the archived folder, verifies all recorded decisions and checks the current registration, grants, deadlines and archive. An exact Start advances the generation from zero to one in the same Domain journal. The runner must find a fresh environment with an empty origin, no pilot pointer and no prior desired pointer or first manifest.

Deliver uses the coordinator’s existing manifest, conditional desired pointer and [static origin](static-origin.ts) with separate local R2 buckets. The runner still submits the original target. The coordinator derives the generation to apply. Retry the same command after interruption only under unchanged authority. An observed switch can be acknowledged without another provider write. The coordinator checks authority at the recorded acknowledgement time, including the observer grant. A refusal or lost reply can follow an external switch or a committed acknowledgement. Check the journal and origin separately. A refreshed login cannot extend the original Start, Request or approval. A successful response proves the pointer and origin selection. It leaves the operation executing with health unknown. After Start, use the execution commands for retries. Admission no longer returns the earlier decisions. Verify the served HTML and CSS independently before settlement.

Use one exclusive host and a trusted clock. Keep the registration, grants and archive stable for each command. After Start the installer refuses changes. Freeze execution before revoking a grant or changing registration. The synthetic operator can write both hold records between commands. After expiry, a hold or uncertain evidence, retain the journal, original archive, desired and origin records and reconcile independently. Do not clear the hold or reseed. The installer, fault and clock controls are for this test alone. There is no public runner endpoint, live serving route, automatic recovery or change to Git selection.

Run `bun test ./direct-serving.test.ts` to exercise the [gateway](../../src/hosts/gateway.ts) with the signed folder rehearsal. The test binds its private serving lookup to the same coordinator after restart. The test installation gives the gateway a reader scoped to the registered service’s archive prefix. Corrupt or missing bytes cannot fall back to a pilot copy. The observer confirms the served generation and derives the digest from five matching HTML and CSS samples. The gateway transport is local. Measurement alone leaves health unknown and the test result at “Not run”.

Only the designated service can submit the measured [report](./observe.ts) with its signed Access assertion to the fixture’s private `/_direct-observe` endpoint. Obtain the session before measuring. Send canonical JSON without the CLI’s trailing newline. A new report must cover the exact acknowledged target and be less than 30 seconds old at the final synchronous authorisation check under the SQLite write lock. This fixture refuses a new report aged exactly 30,000 milliseconds. The older selected-site reader accepts equality. The coordinator checks the journal, frozen registration, grant, session, desired pointer and provider before recording its decision. Keep those resources stable under the same exclusive writer as delivery. No dashboard action or release permission follows from a report.

Run `bun test ./direct-observation.test.ts` for failures and refusals. Storage can finish after the decision. A late return yields an empty 503 and may already have recorded the decision. Never infer absence from a refused or missing reply. Verify the host clock and storage timing before hosting. Save the exact report before submission. An identical authorised retry reads the saved decision without refreshing its time. A new measurement cannot retrieve that receipt. After grant expiry even a fresh session cannot recover it here. Preserve the journal for an independent operator. A failed observation retains the applied target for investigation. The service has no previous verified release. Do not retry delivery, replace the registration or reset the journal. Keep the service frozen and reconcile independently. This rehearsal has no hosted observer route, continuous health check or automatic recovery.

The [direct view](direct-view.ts) uses the shared production environment schema. Request it with a signed POST of `{}` to the isolated fixture’s `/_direct-view` path. The current reader needs both preview read and production status. A reviewer nomination alone grants neither. The response includes the service, plan, evidence, operation history and applied digest. No Change or candidate is inferred. Tests remain “Not run” for this folder. The first read requires an acknowledged delivery. Until the independent check settles it, the operation shows `executing`, unknown health and no observation time or actions. An observation at least 30 seconds old gives unknown health and retains its original timestamp and decision history.

The view rechecks the journal, writer, desired pointer, manifest and provider. A saved receipt is historical and can still be recovered if this read fails. Keep the same exclusive installation and trusted clock as for delivery. The read cannot settle an operation, repeat a test, refresh health or authorise any action. There is no hosted route.

Run `bun test ./direct-events.test.ts` here for the [local stdio rehearsal](direct-events.test.ts). A signed service reader calls [`get_environment_events`](../../docs/watch-events.md#follow-a-production-release) through the gateway with the operation ID. It saves the cursor, disconnects and reconnects after the coordinator restarts. A separate signed observation adds exactly one decision, `verified` or `failed`. Retrying the old cursor repeats that decision. The new cursor returns no further events. A different authorised reader or operation gets a fresh snapshot. A reviewer without production access cannot subscribe. Withdrawal at the local output check withholds even a successful response.

The operator keeps the service registration, journal, grants and clock under exclusive control. The in-process stdio test uses synthetic observation results. It exercises polling across a restart, without background notifications, a hosted service or a public CLI connection. The [serving check](direct-serving.test.ts) tests the actual measurements separately.

### Stop ordinary writes during an operator recovery offline

Run `bun test ./hold.test.ts`. After a signed switch the independent operator can stop writes in the same SQLite environment object, even before the first observation, after a failed observation or while the next release awaits execution. The hold targets the applied switch, which may differ from the last healthy release. The [test-only host](hold-fixture.ts) accepts a direct signed request from the nominated human production Admin. The operator stages the exact applied target, gateway deployment, approved plan digest, policy version and deadline independently. The request and staged order must match the canonical encoding byte for byte. The receipt binds the release operation and generation. An identical authorised retry returns the saved receipt. Expiry or withdrawal can prevent a retry but cannot lift the hold.

The signed coordinator checks for the stop before routing commands, including replays, platform preflight, observation, recovery and handover. Only the internal serving lookup remains available. Preserve the environment journal. Even a damaged hold blocks writes. Never delete the record, rewind the database or revert to a coordinator that ignores the hold. A missing reply or unreadable receipt leaves the outcome uncertain. Keep external changes stopped. Recheck the exact order independently before retrying.

Only the isolated Workerd profile can set the hold. There is no live endpoint, provider rollback or release of the hold here. The trial assumes a trusted operator supplied the independently verified deployment and plan, a healthy clock, durable storage and exclusive control of policy, order and writer changes. Before hosting, protect operator requests independently of the workload, drain and fence in-flight writers across every external path, verify all recovery versions enforce the stop and prove durable admission after a storage fault. Recovery requires separate approval. Keep the stop through provider reconciliation, fresh owner sign-in and independent checks of the restored version and bytes. Only the coordinator may resume ordinary writes after recording the exact recovery and new generation.

### Approve one independent gateway rollback offline

Run `bun test ./hold-approval.test.ts`. In the isolated hold profile the operator stages a second order after recording the hold. It names a different human production Admin and includes the exact saved hold, plan digest and affected deployment. An authenticated confirmation of these bytes records one approval. The coordinator checks the current writer, target, original session deadline, both grants and control versions. The hold alone never grants recovery permission. A changed policy, expired authority or ambiguous reply leaves writes stopped. Never resend a provider mutation to recover a missing reply.

The test operator uses the approved plan directory and synthetic provider under exclusive control. Two concurrent approvals yield one decision, followed by one independent CLI rollback. The hold still refuses ordinary writes after restart and provider reconciliation. No deployment route exposes this fixture. Access authenticates the signer only. The operator must independently protect the approval channel and both staged orders. Before hosting, enforce the dispatch checkpoint, revalidate authority and installation compatibility at the external write, and prove recovery from lost approvals. Verify owner sign-in and reconcile under the current coordinator before resuming.

Freeze both orders, both pre-hold evidence objects and the policy before confirmation. The sole control writer must refuse edits through the decision, independent rollback and reconciliation, even when a reply goes missing. The rehearsal attempts concurrent withdrawal, replacement and cancellation under this operator fence. Bucket version checks alone cannot serialize an external edit with a coordinator transaction. Without the fence, do not proceed.

### Checkpoint the independent rollback at dispatch

Run `bun test ./hold-gateway.test.ts ./hold-approval.test.ts` for the fresh-installation rehearsal. The operator retains the original gateway installation receipt independently of provider history. Before the hold, the operator publishes that receipt, the approved plan, its promotion receipt and a fresh provider history together in the create-only `recovery-gateway` control object. The operator also retains the original origin, issuer, owner, failed probe, promotion and plan in `recovery-incident`. The order and independent consent pin the digest of each object's exact bytes. Even a consistent replacement incident and recovery for another owner or origin must fail.

Check evidence age immediately before the hold. A history observation more than 30 seconds old still allows the emergency stop. The order and its pins are immutable, so a stale observation permanently prevents approval on this hold. Keep writes stopped and seek independent recovery.

This rehearsal accepts only an owner probe reporting `gateway-denied` while the public HTTP and protected route checks pass. Other denials and identity failures require separate investigation. The operator and approver must independently confirm that the original probe still describes an active denial for this exact owner and origin. The coordinator compares the settled application and its evidence with the applied target before consent, dispatch and reconciliation. Even when the retained checkpoint is null, a valid live application time later than the failure prevents approval and dispatch. If the held application has a valid application time, approval and dispatch require it to match the live acknowledgement and be no later than the failed probe’s owner checkpoint. This rejects a failure from before the application advanced.

Missing evidence cannot prevent the emergency stop. Approval, dispatch, reconciliation and replay require both pins and both matching records. Earlier holds without both pins and older dispatches without a gateway reservation require independent inspection. Leave the stop in force.

The [gateway check](hold-gateway.ts) accepts only a fresh installation and its first promotion. It checks the account, Worker, scope, archive, retained deployment and digest, plan approval and exact switch. The operator must observe the complete provider history within 30 seconds before the hold and keep exclusive control through recovery. The nested plan must match its approved digest and canonical schema encoding. Even an approved plan with extra whitespace fails this encoding check. A two-entry listing alone cannot prove the original installation. Reject imports, unknown migrations, longer histories and any change to the witnessed deployments. A live installation needs an authenticated baseline and durable generation history before using this path.

The coordinator assigns gateway generation zero to that installation and one to the verified promotion. It reserves generation two for the retained version once, in the existing dispatch record. The promotion deployment identifies this one recovery. Requests supply no generation number for the gateway. The synthetic transport compares the complete history again at the switch. The application’s generation and pending operation are untouched.

In the same isolated rehearsal the original operator confirms the exact stored decision under a fresh signed request at the synthetic provider write boundary. The coordinator rechecks both staged orders, target, original sessions, current policy and both Admin grants under the same operator fence. One transaction records the checkpoint and a deadline bounded by both grants, all three sessions and the order. The operator checks the proposed mutation and the returned decision. At the synthetic switch the transport rechecks the affected deployment, deadline and cancellation signal. Hold, approval and dispatch use the tracked clock for JWT validation before key retrieval and require nondecreasing clock samples from signed verification through the final policy check and SQLite transaction. Each request must stay inside its signed issue, not-before and expiry bounds. Isolated clock faults cover both a backward jump before the policy check and a late dispatch with expired sessions or grants. Keep all control versions and provider writers frozen. Never use a saved response to start another request.

A committed checkpoint stays consumed even if the request is cancelled, the permit expires or the reply is lost. Even after restart a second request cannot release it. Keep the environment stopped, inspect the operator records and reconcile provider history without another mutation. The checkpoint cannot establish whether a switch happened.

Run `bun test ./hold-approval.test.ts -t "lost provider reply"` for the integrated interruption. The fixture bundles two versions of the gateway locally with a synthetic public response. One breaks the identity audience. Workerd runs the active provider export after comparing its bytes with the approved digest. The public route, signed version probe and original and recovered owner checks use a loopback listener. Two extra negative controls use in-process responses. The fixture supplies public signing keys, isolated storage and a synthetic policy. It supplies version metadata only when declared in the export. Run `bun test ./lockout-runtime.test.ts` to check missing metadata, a missing namespace, a different writer, unsupported namespace qualifiers and the wrong scope. No real browser, provider account or public traffic participates.

The synthetic provider moves traffic. The harness interrupts the operator CLI task before it receives the POST reply. After a coordinator restart, two read-only checks of the original promotion recover the same rollback receipt. A receipt alone, an earlier owner response or a response with a missing or incorrect version leaves recovery unverified. A fresh protected response must show both the owner and the restored version. The probe also checks the route and approved module digest. The resulting [advisory report](../../docs/gateway-updates.md#follow-one-owner-lockout-through-recovery) still requires coordinator reconciliation. Ordinary writes stay blocked.

Both gateway exports declare the same synthetic production scope and coordinator namespace. The fixture accepts the unqualified synthetic namespace only. It maps that namespace to the same Workerd coordinator for both modules and keeps gateway storage separate. Before the hold, a signed owner cancels a reservation through `POST /p/project` and obtains a second cancellation offer. After the lost reply, the first request through the restored gateway submits that offer. The coordinator returns 409 with the same hold and the reservation intact. A wrong audience returns 403 at the gateway. A private observer records calls across all objects and paths in the coordinator namespace. It confirms the cancellation reached the held object and the wrong-audience request reached none. The cancellation remains blocked after fresh owner sign-in and after two further restarts. The operator retry makes no second provider mutation request.

The synthetic transport models a single trusted operator with a healthy clock and exclusive control of credentials. A mismatched test audience models the original identity denial. These are local builds from one revision. Before hosting, prove the live transport guard and deployed bindings, exercise lost replies with the CLI still running, verify actual owner sign-in and reconcile before reopening.

### Reconcile the original gateway incident while writes stay held

The same lost-reply test records the incident and its recovery in the held environment’s SQLite storage. The independent operator retains the approved plan, original promotion and failed owner probe before the hold. After the switch the operator independently reads back the deployment, checks the restored gateway and captures a fresh owner identity and version in one response. A final provider history read must corroborate the exact rollback receipt. Keep the complete three-entry response in the confirmation. The coordinator rejects shorter and longer histories before projecting any entries. Both history checks expect the exact synthetic provider fields. A live adapter would need to validate provider metadata and preserve every entry in order.

The isolated coordinator accepts `/_reconcile-recovery` only from the original operator with a fresh signed request. It rechecks current grants, policy, applied operation and generation, hold, approval and consumed dispatch. Approval, dispatch and reconciliation replay the fresh application journal from generation zero to verify the retained release and evidence, including during execution or after a failed observation. This replay checks state, receipts and signed observation times against the hold. With a null checkpoint, replay uses any valid live acknowledgement as the earliest possible observation time. Only an unknown live time permits a lower bound of zero for emergency inspection. While the original acknowledgement is known, a report can be sampled before a later Reconcile. Once another generation replaces that time or it becomes unknown, a report predating the remaining reconciliation receipt is ambiguous. Stop for independent inspection in that case. An orphaned reconciliation also blocks new consent. The check relies on the operator to preserve the original journal and its historical grant decisions. The release must agree with the serving view and the original application time retained in the hold transaction. The emergency stop still works if the application time is missing, invalid or in the future, or if a stray checkpoint already exists. In each case the hold records a null checkpoint. Only application generation one can use this fallback for independent restoration, and reconciliation still refuses. A valid live time later than the failure or hold blocks approval and dispatch even with a null checkpoint. The coordinator must also be able to order the journal’s policy windows through the hold. A reconciliation receipt for an undispatched successor blocks progress. Reconciliation and replay require the original time to be valid and no later than the failure checkpoint. Earlier holds without this checkpoint require independent inspection. The request must match the pinned original incident and the independent post-recovery confirmation in operator-controlled storage. The coordinator checks the approved module digests and versions through the [same incident verification](../../tools/lockout-incident.ts) as the operator. It checks the provider’s previous deployment, promotion and rollback in order. The initial gateway denial applies to the origin. The application’s own health and generation stay separate.

The operator keeps exclusive control of policy, provider writes, evidence and the clock throughout the rehearsal. Only the operator can publish the gateway evidence, incident and confirmation. The coordinator checks the incident time against the hold. It relies on the operator to retain the original before that hold and to read the final provider history after sign-in. If the coordinator cannot read back its new confirmation, the transaction rolls back and returns 503. The operator can retry the identical reconciliation within the original window. A successful response records the first confirmation once. An exact authorised retry after restart returns that record. Both require the original decision and dispatch window to remain valid and the provider recovery checkpoint to be at most 30 seconds old. Missing, stale or conflicting evidence leaves the hold in place. Preserve the records for independent inspection if the window closes. A late retry cannot distinguish a lost confirmation reply from a refusal.

The create-only reconciliation record links the reserved gateway generation to the exact new deployment and restored version. SQLite keeps deployment IDs, versions, the dispatch and evidence digests. Preserve the separate `recovery-gateway` object for the installation account, Worker, archive bucket and archive digest. The drill discards the first successful acknowledgement, recovers the same record on retry and checks it again after restart. A separate failed readback rolls back the confirmation without releasing the dispatch reservation.

The original operator can inspect the saved reconciliation in this isolated rehearsal. For a standalone read, use a fresh session for the POST to `/_recovery-status` with the exact `RecoveryQuery` encoding of `ReadGatewayRecovery`, the application target and the original incident digest. Keep the same controls frozen and use the same short window as reconciliation. The reply identifies the application, installed, promoted and restored gateway deployments, reconciliation time and incident. Writes stay held for independent review. It omits identities, probes and operator records. Read within 30 seconds of the owner checkpoint and before the dispatch or any approval expires. The server accepts a still-valid assertion. A 403 or 409 can also mean missing, stale or inconsistent evidence. A 503 is inconclusive about the existence of the reconciliation. Keep a reliable clock across requests, since a reset could revive an expired window. Keep writes held and investigate with the independent operator. This read cannot fill a slot, repeat a dispatch or unfreeze the writer.

#### Compare held recovery across clients

Run `bun test ./hold-approval.test.ts -t "lost provider reply|readback-hold"` here for the [local operator rehearsal](hold-client-fixture.ts). Only the separate readback-failure test replaces incident and confirmation evidence. The successful comparison keeps its own store frozen. All three clients invoke the gateway handler in process. Only the coordinator behind it restarts. The local recovery namespace must return a direct 200, exact compact held JSON in schema order without a byte order mark, at most 16 KiB, with `Content-Type: application/json` (optionally with UTF-8 charset) and `Cache-Control: no-store`. The operator binding and gateway must share the same module instance for the private recovery symbol. A separately built gateway cannot recognise that symbol and may still expose ordinary write routes. Confirm the exact single-tool recovery catalogue before the first read. Stop on any mismatch. This does not test a network transport or the deployed gateway bundle.

1. Keep the original incident digest, application target, gateway evidence, signed identity and frozen policy under independent operator control. Start the elapsed clock before sampling `ownerAfter`, before sign-in or the recovery probe. Use a trusted monotonic clock that counts suspension. Retain the original window and wall-clock readings across client sessions and coordinator restarts. The test simulates suspension with an offset. It does not verify a system clock during real sleep.
2. Compare the dashboard at `/p/environment`, the `laranja environment get --json` request and HTTP MCP `get_environment` before and after restart. Check the incident and held application against the operator’s records. Compare the installed, promoted and restored gateway deployments separately. The coordinator supplies the reconciliation timestamp `recordedAt` from its saved receipt. Compare the full UTC value in the dashboard time element’s `datetime` attribute. The visible text omits milliseconds. Check application health independently.
3. Keep the same grants, approval and dispatch deadlines and 30-second confirmation window through final output. Forward the exact original signed assertion with its original deadline across both restarts. A new signed session cannot renew the confirmation. The operator gateway permits the dashboard read and the project and MCP endpoints for that one tool. Missing bindings and a mixed writer epoch fail closed. The fixture uses the ordinary CLI parser with a private in-process handler bound to the operator’s origin and assertion. It ignores CLI connection settings. The public CLI has no recovery switch.
4. Keep HTTP replies private until the independent operator host checks the same window and hands them to the client synchronously. Retain the same operator binding across all three comparisons.

**Host duties.** Forward every disconnect to the original signal. Use intact same-runtime Request and AbortSignal objects with working native accessors. Bound signing-key lookup, transport lookup and dispatch so they settle promptly even after disconnect. A stalled transport prevents cleanup from finishing. Keep an interruption guard around the read and client handoff. The signed adapter retains the shared window through its resource cleanup and returns the private reply synchronously after a final check. From that return the host owns the reply and must recheck live authority before delivery.

**Effect upgrade check.** The offline signed adapter and recovery gateway read the pinned Effect 4.2.1 fiber’s private `_interruptedCause` data property while the reader is registered. An interruption can precede both the request’s abort signal and completion of the masked fiber. Other readers must see it before the interrupted reader resumes. Missing or non-data properties cause refusal. Before changing Effect, verify this representation and rerun the scheduler and concurrency cases in `hold-recovery-input.test.ts` and `tests/environment-recovery-authorization.test.ts`, including interruption before and during handoff. The check covers the registered reader only. A masked parent can delay cancellation of a child reader. Forward cancellation directly to the request signal and keep the host’s immediate continuation synchronous. A wrapper that waits or runs cleanup before receiving the reply must independently recheck the window.

**Request handling.** The gateway receives a frozen copy of the operator binding, so a change during sign-in cannot redirect the assertion. The local adapter checks the pinned assertion and rechecks the live binding after transport lookup, before reading input and immediately before dispatch. Neither the gateway namespace nor the signed Workerd transport follows redirects. All signed status queries, including standalone probes, require POST with an intact request body of at most 64 KiB. Invalid request metadata and missing bodies fail locally. The adapter reports an input refusal before dispatch. A transport failure can cover either lookup or a request that has reached the coordinator. Keep writes held and reconcile independently on either failure.

**Interruption and cleanup.** A private dependent signal lets the gateway and signed adapter observe disconnects even if an earlier listener stops propagation. Each request stays under observation through its final admission check. During that interval the shared window checks the live source even when a sibling tries to deliver inside an earlier listener. A disconnect after completion does not revoke a successful request.

On interruption the gateway closes the window, starts cancelling unread input and waits for both cancellation and pending JWT verification, including signing-key lookup. When refusing a request before reading its body, the gateway closes the window first and joins cancellation of the untouched input. The adapter cancels stalled input on abort and joins both cancellation and any pending transport lookup. Interrupting a read closes the shared window and signals the Workerd fetch, including while it waits for headers. The adapter masks interruption during response acquisition. Both the gateway and adapter wait for outstanding requests to finish, including cancellation of unread bodies that arrive late. After cleanup the adapter checks the binding, abort signal and operator window before returning success.

**Evidence.** Only a 200 with the expected canonical recovery record keeps the window open. Check the exact project response, MCP tool catalogue and both MCP representations against the operator’s pinned evidence before delivery. A leading byte-order mark also invalidates a canonical reply. The host compares dashboard bytes to the same renderer’s output for the pinned record before delivery. The rehearsal checks the rendered fields against the CLI output. A missing namespace, writer epoch, failed read or CLI failure closes the window across all clients and coordinator restarts. The rehearsal keeps one successful window across both restarts and uses separate windows for independent failures, including each client’s refusal before reconciliation.

**Stop on refusal.** If the gateway reports a refused action or stale input during this read, treat the recovery evidence as unconfirmed. Keep writes held and reconcile independently. Do the same after withdrawal, clock regression, loss of the operator process or its clock state, or any mismatch or expired authority. Discard queued replies. With an established operator context and status permission, the recovery dashboard and MCP tool show the same stop instruction on a refused read. Apply it also to generic MCP protocol errors and empty 403 or 503 replies. Missing status permission, a closed or expired window and incomplete or mixed bindings can produce an empty reply. Keep this handler private. Any refused request closes the window, including a request to an unrelated path. A disconnect or deadline during cleanup can replace an earlier refusal with a 503. Forward only GET on `/p/environment` and POST on `/p/project` or `/p/mcp` to this private handler. Answer GET and DELETE on `/p/mcp` with 405 at the host before forwarding. Filter incidental browser requests such as `/favicon.ico` at the host. Show the stop instruction independently if a dashboard refresh returns an empty 503 after expiry. Only the exact MCP initialization acknowledgement can receive 202 without closing the window. Surface the held CLI’s `HeldReadError.guidance` directly. Its `notificationFailed` flag remains set even when a second stop notification succeeds. Never apply the ordinary CLI’s retry instructions to this error. Do not retry a release action to recover a missing read.

**Local stdio.** The [gateway test](../../tests/environment-recovery-gateway.test.ts) connects stdio to the in-process recovery handler with a synthetic namespace. It negotiates the protocol with fixed adapter metadata, lists the one available tool and checks the pinned record. If the client omits discovery, held stdio verifies the same single-tool catalogue once before forwarding its first read. This internal exchange shares the operator window, has its own deadline and never creates an extra client reply. If a later client request uses the internal request ID, the adapter assigns it a fresh upstream ID and echoes the original ID to the client. Fault tests also use injected replies. Recovery HTTP and stdio require the JavaScript JSON serializer spelling with optional whitespace around tokens. Alternate escapes, duplicate keys and byte-order marks close the window. Initialization accepts only `name` and `version` in `clientInfo`. Extra tool parameters such as `_meta` close the window. Give each recovery request an intact, unlocked body. A private recovery binding disables Pipeline selection. An incoming Pipeline handoff closes the recovery window before cleanup.

All gateway command and stdio readers, including ordinary sessions, require fixed, unshared byte chunks. Use standard Uint8Array or Buffer instances from the same runtime. The reader rejects custom prototypes, shared or resizable storage and chunks that define their own length property. Invalid byte storage ends a stdio session. The trusted operator host must do all of the following.

- Pin the complete `HeldGateway` in `EnvironmentStdio.recovery.expected`. Discovery rejects mixed catalogues. Ordinary CLI and stdio sessions reject held replies.
- Construct one `recoveryWindow` with the suspension-aware clock, the original `operatorCheckpoint` taken at `ownerAfter` and the earliest exclusive expiry of the signed assertion, grants, approval and dispatch. Pass the same object as the private gateway’s symbol binding `[recoveryReader]`, the held CLI session’s `window` and `EnvironmentStdio.recovery.window` across all readers and restarts. A new window cannot inherit an earlier refusal. Discard all pending replies on loss of this process or its clock state.
- Recheck authority at dispatch, including after starting a deadline. Close the window before cancelling an invalid namespace reply. Both clients resolve the synchronous sink first and check the window on both sides of `current()` before delivery. Stdio also checks JWT activity. Serialise delivery under the operator fence. Enforce the original confirmation, binding and grant windows through delivery in `current()` as well. The signed rehearsal separately checks a five-second assertion through the gateway and coordinator, then moves the reader’s wall clock to its expiry during CLI delivery. All three prepared replies must be withheld.
- The gateway signals refusal through its response and the closed window. The HTTP host must poll `window.active()` independently and show the stop instruction immediately on refusal. Each poll samples the clock and can permanently close the window. A cancellation join has no upper bound if its producer never settles. CLI and stdio clients close the shared window before notifying the host through `refuse()`. Keep this notification synchronous, idempotent and nonthrowing. If it fails, stop all clients and reconcile independently even if the immediate retry succeeds. No queued success may escape, including when a client cancels during input cleanup at clean EOF. Only a safe local error may still be delivered. Keep private diagnostics out of CLI errors.
- Register CLI read, input, post and output-capacity joins in their supplied scopes. The clients inspect the returned record before joining. If a finalizer registered directly in a supplied scope fails, the client closes the shared window before the next finalizer can stall. A successful join can run alongside other readers. Rerun the blocked finalizer cases in `tests/environment-recovery-sharing.test.ts` when upgrading Effect.
- A producer must call `refuseOperator` with its recovery binding before any private cleanup that could hide a failure, including nested scopes, work inside a single finalizer and failed output waits. This closes the shared window synchronously before notifying the host. The clients cannot detect a private failure before the producer signals it.
- Allow less than ten seconds for each private gateway request, operator CLI read, stdio exchange and output wait. The timer closes the window before interruption. Deadline and delivery checks share one history of wall and elapsed time. Check both clocks at each registered join boundary, including between consecutive finalizers. Any observed rewind permanently invalidates the window. If stdio cannot send a safe error, including after a rewind, the host must display the stop instruction itself. While a producer is waiting or joining, every sibling checks its outstanding deadline before delivery, even if the timer has yet to fire. The signed CLI calls the gateway handler in the same Effect and waits for its namespace request to stop. Cleanup must finish before the command returns.
- Stop after any failed request, inconsistent reply or protocol error, including a forbidden tool, malformed frame, batch, unsupported version or method. The only notification accepted is the expected initialization acknowledgement. Recovery stdio reads ahead within the 128-frame session limit, with one ordered writer. On receipt of a complete frame, a parse error, invalid envelope or cancellation notification closes the shared window even during a blocked output wait. This can preempt initialization in the same input batch. The ordered dispatcher checks method, parameters and session state. The reader cannot act on bytes the input producer has yet to supply or on an incomplete frame. Signal cancellation directly with `refuseOperator` if it is known earlier. A fresh request ID cannot reopen it. Start another session only after independent reconciliation and rechecking the original controls.

The offline rehearsal trusts the independent operator’s retained evidence, exclusive provider control, durable storage and the owner’s observation. It does not authenticate a live provider response or reopen writes. The restored gateway still refuses the pending cancellation after reconciliation.

### Read a managed test attempt

Run `bun test ./managed-pipeline.test.ts` for the offline signed read. The operator binds a single preview origin, installation, service and current candidate before authentication. The local handler accepts only a GET to that origin’s `/pipeline` or `/pipeline/view` with no query or body. It has no hosted route. Supply the tracked Access verifier from `pipelineAccess(load)` and require both preview read and an independent grant for this exact destination. Before opening a reader, require separate permission to learn whether any run exists for matching inputs across all origins and attempts. Refuse even a request that would have returned an empty history if the principal lacks that permission. The reader must also check the particular attempts and origin before disclosing details.

If `setup.choices` overrides the recipe, retain the operator’s independent approval in `approvedChoices` with its original `destination` and `choices`. The destination includes the origin, installation, service, environment and full candidate pin. A proposal change requires fresh approval even at the same commit. Never attach a new destination to cached choices. The host authenticates the approval and checks it is still valid. Omit both fields for the default recipe.

Use a private query-only connection to the [managed test journal](../../docs/local-plan.md). Supply the reader as a record of bound functions. The host must authenticate every source tree and keep the registration, policy, supervisor, evidence, permissions (including each attempt’s eligibility and origin grant) and clock stable through delivery. Stop if that fence fails. The handler samples the binding and signed session at verification, before source and history access and after cleanup for successful reads. Failed history lookups return a uniform grant refusal. Before delivering a successful read it also rechecks the selected key, current attempt and any earlier timeout. Supply a separate `canDiscloseAttempt` for the live attempt grant. Keep permission checks local and free of private evidence reads. Sample all grants from a single stable policy snapshot. Bind the session deadline to the earliest expiry across those grants. Independent leases changing during a synchronous sample are unsupported. Refuse the reader if the host cannot hold that fence. The reader calls `eligible` only during verification, separated from grant sampling by an interruption check. The delivery guard checks only grants. Supply both `verifiedTimeout` for evidence and `canDiscloseTimeout` for permission to reveal the earlier attempt. Missing permission withholds the entire retry history. The host keeps the underlying timeout proof and supervisor confirmation valid through delivery. The final permission check does not repeat those evidence checks. A sample cannot detect a hidden change that was reversed between checks. After expiry or interruption start a fresh read.

The JSON response distinguishes a verified test failure from a missing result. It omits command details, logs, grants and operator identities. It cannot prove job dispatch or actual reuse. No job starts and no release changes. Disconnect interrupts cooperative work and waits for cleanup. Direct HTML and JSON reads suppress scheduler yields through each source read. Keep synchronous traversal bounded and make asynchronous reads interruptible. A private `grant` refusal can mean a changed binding, inconsistent discovery or catalog pins, rejected evidence or an unconfirmed supervisor history as well as a lost permission. All failed history lookups, including interruption and storage faults, now return the same `grant` refusal. This prevents a delayed error from revealing history after access expires. A `store` failure can still indicate a setup fault before lookup. Investigate with the operator before retrying. A stalled read needs cancellation by the local caller. Keep error details private and recheck the session before forwarding any response to another client.

Use an isolated local browser profile with service workers disabled and only the local viewer open. Have the trusted local caller supply the verified `Cf-Access-Jwt-Assertion` header only for the intended top-level navigation, an exact GET to `/pipeline/view` on the same local origin for a read-only HTML view with the same signed permissions and final session check. A bare browser navigation without that header is refused. The page distinguishes a missing reservation, a pending result, skipped tests and a verified outcome. Expand **Revision and evidence IDs** to compare full revisions and run IDs. An earlier timeout and its retry have separate durations. Matching inputs can refer to a different candidate, generation or proposal version and do not establish that the current candidate ran a test. Check preview readiness and release health separately. The page has no script, external resource or action.

### Compare Pipeline in the CLI and MCP

Run `bun test ./pipeline-clients.test.ts ./pipeline-binding.test.ts ./pipeline-client-clock.test.ts ./pipeline-delivery.test.ts ./pipeline-admission.test.ts ./managed-pipeline.test.ts` for the local signed client rehearsal. The operator supplies `pipelineReader(db, host)` as the third argument to `gateway` for MCP and `gatewayHandler` for the CLI in the same process, with the same tracked verifier, origin, private journal and policy as the HTML view. Use a plain object with its own methods for the host and `pipelineAccess(load)` for both verifications.

Tracked local handlers recheck the session on entry and suppress automatic scheduler yields during the entire handler, including work resumed after I/O. Explicit yields, I/O and interruption remain available. Keep synchronous work bounded. Untracked handlers use the normal scheduler.

The operator must meet these requirements throughout each request.

- Supply a trusted local key transport that observes cancellation through body consumption. Return a key set of at most 64 KiB with status 200. The verifier cancels error and oversized bodies and waits for cleanup. Complete teardown before the fetch or body promise settles. Detached work cannot be joined. Every verification on this local gateway loads keys independently and waits for the lookup to settle on disconnect or timeout. Budget for repeated key reads on other operations too, including event resumption.
- The trusted local ingress must authenticate the CLI or MCP session and set the signed Access assertion for the intended origin. Discard client-supplied assertion headers. The test transport simulates this step for its synthetic session.
- Keep the original assertion, policy, selected binding, evidence, session clock and callback identities stable for the entire request, including tool discovery and response delivery. Grant callbacks must reflect live withdrawals. Never cache an initial grant.
- On the project and MCP endpoints the gateway interrupts and joins pending verification and command body reads when the local client disconnects. The session check for other operations covers dispatch after validation. Settings apply on these two endpoints also checks the session immediately before the conditional storage write. This check excludes the browser settings form. It cannot revoke an already dispatched write. The host must also interrupt downstream work and preserve clock continuity from before authentication. An expired session or a withdrawn grant during discovery can withhold the whole tool list. Start a fresh session before retrying. The default Worker has no reader. It refuses project requests carrying the reserved `X-Laranja-Pipeline-CLI` header before authentication.

In this rehearsal, invoke `projectCommand(["pipeline", "get", "--json"], {pipeline: endpoint})` with the local Effect handler in `pipeline-clients.test.ts` or call `get_pipeline` with an empty object through the project MCP endpoint.

- The operator supplies a synchronous identity callback returning the verified origin, assertion and optional cancellation signal, a local post effect and an absolute PipelineDeadline in nanoseconds on the same trusted monotonic clock. Set this at or before the outer cancellation deadline. Retain the same clock through handoff. A local post that interrupts itself can propagate interruption to the caller.
- The CLI builds its own small JSON request in memory and owns it through delivery, including expiry before dispatch. The post function must use that exact request without allocating a second body. Its clone method refuses. A private marker also rejects rewrapping through the fetch adapter before authentication. The marker conveys no authority. The project endpoint requires the local CLI handoff for this read even without a marker. Neither the CLI transport nor the project and MCP ingress may split the stream or retain a branch, even for logging. A retained branch can block cancellation indefinitely. The gateway and CLI wait for unread body cancellation on refusal. Run gatewayHandler once within the same fiber. The handoff checks the original request, URL and signed assertion before dispatch and again before output. Return the original gateway response unchanged.
- Keep the fence through synchronous local CLI output and cancellation cleanup. Require prompt cleanup on cancellation. A stalled request stream or a transport that ignores abort can delay cleanup beyond the deadline. The CLI repeats the signed grant check and checks the monotonic deadline immediately before handing the line to the local sink.

Supply a synchronous local sink with `Effect.provideService(Console.Console, sink)` as in the [client test](pipeline-clients.test.ts). A delayed log transport would need its own permission check before delivery.

The CLI reads no remote configuration or credentials for this operation. The standalone CLI refuses before using a configured gateway. Both local clients return the redacted JSON history, including a failed result when verified. The private adapter rechecks the signed assertion locally. It never requests a caller-supplied URL. The gateway rechecks the signed session and any selected grants after encoding and request cleanup, before handing off a Pipeline reply or MCP tool list. Tool discovery requires general history access and may still lead to refusal for a particular attempt. An unavailable tool returns a protocol denial. After selection both transports return an empty 403 for missing proof, store faults and lost permissions. Verify the selected service, signed session, history grants and journal with the operator before retrying. No client can start a job or infer deployment health from this read.

### Stage the updated coordinator builder

The coordinator profile now needs `import-inspection.ts`, `handover-records.ts`, `import-custody.ts` and
`restore-close.ts` in its fixed source list. A retained builder without those
entries cannot compile this coordinator. Use the retained pilot profile to
build the reviewed successor CLI from the same commit first. Verify that CLI
independently before using it outside the checkout for the coordinator build.
Retain the original CLI and both original archives for their own revision.
Do not swap builders within a build or reuse an earlier coordinator fingerprint.
Stop if either pair cannot be verified. Building the pair does not satisfy the
frozen installation preflight or permit a writer change.
