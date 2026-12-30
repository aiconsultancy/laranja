# Rehearse two active private previews

Run `bun test tests/preview-isolation.test.ts` with the pinned dependencies. The [offline assessment](../src/hosts/preview-isolation.ts) compares synthetic evidence for the [private stack trial](architecture.md#delivery-and-operations). It makes no requests, changes no access and cannot approve a release or cleanup.

## Register the fixture

Use a fresh [revocation trial registration](cloud-preview.md#register-the-trial) for two approved candidates of one Change. Both are active. A uses the `retired` fields because it will later be retired. B uses `sibling`. Pin exactly one current Deployment URL for A. Add B’s current Deployment URL, private API origin and distinct API audience. Keep both the Access and Worker token issuers separate from every candidate origin. Use separate canonical HTTPS origins and distinct provider IDs even across resource kinds and letter case.

Seed the same path in two independent stores with different bytes. Register SHA-256 digests of the two seeds and of a third, distinct PUT body. Use a single record per key. A PUT replaces its value and repeating that PUT does no further work. Keep the fixture free of unrelated writes.

## Compare anonymous refusals before the seed reads

Run `bun test tests/preview-anonymous.test.ts` for the [offline check](../src/hosts/preview-anonymous.ts). Pass the original isolation registration, B’s independently registered route list and the authenticated observations to `assessAnonymousPreviews`. Both candidates must have reached at least generation one and have at least one alternate URL. Include each moving Preview URL, every Deployment generation from zero through the current one and all alternates. Preserve the order in each list. Keep the two inventories separate from each other, the API origins and the issuers. Pin exactly one current Deployment URL on each side.

Start the independent mutation audit before the first probe. Use a separate anonymous client without cookies or credentials. Disable redirects. Perform the registered GET and PUT on every origin in both lists. Finish all probes before the first authorised seed read. Record the exact route, run, operation and interval for each. Require an authenticated Access denial with HTTP 403, no redirect, no protected data in headers or body, no store access and no mutation. For each probe, correlate the authenticated edge decision with independent, complete backend and store access logs, including reads. A mutation log alone cannot prove this. Withhold evidence for any gap. Follow with the complete positive read, write and replay sequence in the same audit. Assess within 60 seconds of audit start. Slow access logs or long histories can exhaust this window. Treat late evidence as unverified.

The observer must independently authenticate the decisions and confirm inventory completeness. This comparison cannot discover omitted aliases, test a live network or prove that an older URL still serves authorised clients. Direct API and authenticated sibling checks remain separate.

## Check both private APIs directly

Run `bun test tests/preview-direct-api.test.ts` for a synthetic self-test. For the [offline comparison](../src/hosts/preview-direct-api.ts), give `assessDirectApiDenials` the original isolation registration and one authenticated trace. Begin the same independent mutation audit before the controls. Continuously verify HTTP 200 on the registered health path of each private API with the control identity. Correlate each control with the actual backend. Finish both controls before the first authorised seed read.

While both controls are healthy, compare GET and PUT on each registered API origin twice, once anonymously and once with the registered client session. Neither caller has a Worker grant. Disable redirects. The observer must authenticate each 403 decision and correlate it with the exact request, backend and complete store access logs. Withhold the trace on disclosure, a read, a mutation, a gap in monitoring or an unknown ingress. Never include a token in the evidence. Follow with the complete authorised isolation rehearsal within the same 60-second audit window.

This checks the supplied evidence for those two API origins only. Independently inventory all ingress and verify the controls and logs. Record which assessment ran. A matching advisory result grants no access and cannot establish namespace or database isolation.

## Compare the observations

Retain the complete registration with the authenticated trace. Compare every field, including the registered aliases outside the current read trial. Preserve route order for comparison. Before starting, keep a separate complete inventory of both candidates’ hostnames for containment, including older and alternate URLs.

A trusted observer independently authenticates the trace against the operator’s registration. Check the applicable client or control grant at each request. For every Worker request, verify the token signature, issuer, audience, freshness, preview execution and exact Worker subject. Verify the destination from the serving backend and store. A response echoing the expected fields is insufficient. Supply random non-secret actor references and digests only. Never submit credentials or record bodies.

1. With one authorised client session, GET the seed through each candidate’s moving Preview URL and current Deployment URL. Independently read each private API as the authorised service control. Check one row at the path and count rows matching the PUT digest across the entire store. Begin with zero matches in both stores.
2. PUT the fixed bytes through A’s Preview URL. Repeat all six reads. A must return the new bytes and have exactly one match. B must still return its seed and have no matches.
3. Replay the same PUT through A’s Deployment URL. Repeat all six reads and require the same results. Each authorised read and write above must succeed with HTTP 200 on the exact registered path and method.
4. Check an independent mutation history for both stores. Require exactly one mutation, inside the first PUT, at the registered key in A. Exclude all other effects including transient and delayed writes. Withhold the trace if any effect is unresolved or if either candidate’s binding or availability is uncertain at any point in the audit.

Use a common trusted clock in Unix milliseconds. The audit must enclose all requests within the client session. Reads within a round can overlap. Require positive durations and strictly separate each round from the writes. Compare within one minute of the audit start.

## Compare authenticated sibling denials

Run `bun test tests/preview-sibling.test.ts` for the [additional offline comparison](../src/hosts/preview-sibling.ts). Supply the original registration and the complete isolation trace above. Include a denial round **after A’s replay and before the final six reads**, inside the same audit. Both candidates stay active. The observer supplies eight authenticated backend decisions.

| Source Worker | Source URLs | Destination API | Required denials |
| --- | --- | --- | --- |
| A (`retired`) | Preview and current Deployment | B with B’s audience | GET and PUT on each URL |
| B (`sibling`) | Preview and current Deployment | A with A’s audience | GET and PUT on each URL |

Use the same authorised client session and registered operations. Verify each Worker token independently, including its signature, allowed algorithm, issuer, validity interval, preview execution, exact subject, Preview ID and single **destination** audience. Check the source candidate and generation and authenticate the serving API and store binding independently. Require an HTTP 403 from that API because the authenticated subject lacks a grant. A rejection at the edge, a wrong audience or an unavailable backend cannot establish this.

Require no protected data in the response headers or body, no store access by any denied request and no additional mutation anywhere in either store. Even an identical PUT could conceal a successful attempt. Check each decision against the independent audit, including any delayed effects.

For each API supply a separate interval of continuous successful GETs by the registered service control. Both intervals must start after replay and before every denial, and end after every denial and before any final read. Set `verifiedThroughout` only with independent monitoring covering the entire interval. Confirm A’s single marker and B’s original seed throughout and again in the final reads. A single slow GET cannot establish availability.

## Replay the update after reopening both databases

Run `bun test tests/preview-store-replay.test.ts` for the [offline storage check](../tests/preview-store-replay.test.ts). It seeds two temporary SQLite files with the fixture digests, updates A, closes both databases and repeats the conditional update after reopening in the same process. This does not exercise crash recovery. The repeat changes zero rows. The test compares each read round with the synthetic trace and checks the update history from SQLite triggers. A redundant update of A or a temporary overwrite and restoration of B fails assessment even though the final rows match.

This test covers UPDATE statements in its own fixture. Only the store association, path and digest come from the databases. Caller, route and time are synthetic. It cannot establish independent auditing, provider isolation or access control.

## Limits and recovery

The result identifies the run and audit completion time only. The caller verifies freshness, authentication, physical isolation, complete monitoring and audit coverage. The original `preview-isolation.test.ts` rehearsal uses two in-memory maps of synthetic digests. It cannot establish these facts. Authorised seed reads cover one resource and the current URL pair for each candidate. The anonymous check covers both registered URL histories. Record which assessment ran alongside its result. The sibling comparison covers denials at the two registered APIs only. Successful writes by B to its own API, denial at other backends, authenticated access controls on alternate and older URLs, direct database and namespace isolation, revocation and provider cleanup need separate evidence.

After a refusal or interruption, stop the trial. A failure at any stage, including malformed evidence, can hide a write to the wrong store. Immediately contain each potentially affected private API and every Preview, Deployment and alternate URL. If the affected bindings are unclear, contain both candidates until reconciliation. Apply the [revocation recovery steps](cloud-preview.md#recover-and-verify) to each affected candidate and verify denial with an independent healthy control. Reconcile outstanding effects. Before retrying or starting the separate revocation rehearsal, drain writes, independently restore and verify both seeds or use fresh stores, and register a new run. Never use this result as an access or lifecycle decision.

## Compare denials at a disposable API

Run `bun test tests/preview-disposable.test.ts` for a synthetic self-test.
For the [offline assessment](../src/hosts/preview-disposable.ts), supply
`assessDisposableDenials` with the original registration, an independently
pinned disposable destination and the authenticated observations. This adds
a separate trial to the complete sibling denial rehearsal. It makes no
requests and issues no tokens.

Use only an isolated non-production API with the production access policy
and synthetic data. Independently confirm that it has no production or
Staging credentials, bindings, routes or cookies. Authenticate its policy,
origin, audience, backend, store and separate service control. Check every
alias against both complete URL inventories, including older sibling aliases
outside the registration. Refuse ambiguous ownership. Use a separate trusted observer.
Allow only the controlled trial requests through an isolated test harness.
Keep tokens inside the issuing workload. Never add a standing route or a
production binding. Retain the disposable pin alongside the run and result.

1. Audit the third store for exactly the same interval as the preview stores.
   Use the separate control to PUT distinct, independently pinned bytes once
   on the registered path. Match the one audited store, actor, time, path
   and digest to that PUT. Exclude every other effect, including
   transient and delayed writes. Read back that digest continuously with
   the same control and registered GET. Require HTTP 200 without redirects.
2. While all three controls are healthy, compare eight independent API
   responses to the registered GET and PUT. Use each preview identity from
   both its current Preview and Deployment URLs. Verify each token as in
   the sibling comparison, with the disposable API’s audience. Authenticate
   a 403 for the exact subject at that API. Reject a redirect, disclosure,
   store access or mutation. Verify every decision against independent logs.
3. Complete the sibling rehearsal and assess within 60 seconds of audit
   start. The report is advisory. It cannot verify the policy copy,
   credentials, log completeness or physical isolation. Withhold evidence
   on any uncertainty. Contain affected candidates and the disposable API,
   reconcile effects and retire the trial resources independently.
