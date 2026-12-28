# Protect persistent previews with Cloudflare Access

Each gateway serves **one site** from its own private bucket. Its preview paths and release API require a signed Access application token and a current team grant. The promoted site remains public. All teams with preview access to the site can see its previews. Use separate gateways, audiences and buckets for separate trust boundaries. This does not isolate teams inside a site.

For a new site, [create the Access application and the preview service identities with Terraform](install-previews.md). The following steps cover manual setup.

## Configure the site

1. Choose a dedicated HTTPS hostname on your Cloudflare zone. Keep its browser origin separate from other applications. Use a single [Access self-hosted application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) with two public hostname entries covering `/p/*` and `/_release` on this host. Leave the live root, `/index.html` and `/styles.css` public. Use an Allow policy for people and Service Auth for individual agent [service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/). Avoid Bypass policies. Disable caching for this host and disable alternate Worker URLs.
2. Copy the application AUD tag and the team issuer. Use the verified [application token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) subject for each person and the Access client ID for each service. Emails, raw identity headers and ticket keys confer no access. Never put service secrets in the policy.
3. Prepare the following JSON outside the checkout. Replace all examples. Set it as a Worker secret named `ACCESS_POLICY` using the gateway's deployment configuration. Only the operator managing the Worker can change membership or grants.

```json
{
  "issuer": "https://example.cloudflareaccess.com",
  "audience": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "verifiers": ["service:checker.access"],
  "members": [
    { "principal": "service:checker.access", "team": "verification" },
    { "principal": "user:reviewer-subject", "team": "design" },
    { "principal": "service:builder.access", "team": "engineering" },
    { "principal": "user:operator-subject", "team": "operations" }
  ],
  "grants": [
    { "team": "verification", "preview": "Viewer", "production": "Viewer" },
    { "team": "design", "preview": "Viewer", "production": null },
    { "team": "engineering", "preview": "Developer", "production": "Viewer" },
    { "team": "operations", "preview": "Viewer", "production": "Admin" }
  ]
}
```

| Operation | Preview grant | Production grant |
| --- | --- | --- |
| Read preview files, dashboard or MCP | Viewer or higher | — |
| Import a site, publish a preview or record a receipt | Developer or Admin | — |
| Register evidence | Viewer or higher and explicitly listed in `verifiers` | No Admin grant on any team |
| Inspect release status | — | Viewer or higher |
| Promote a preview | Viewer or higher | Admin |
| Roll back | — | Admin |

An action must be authorised by one team. Grants from different teams cannot be combined for promotion. Use one grant row per team. A missing grant or `null` denies that environment. Production Developer currently has read access only. Humans and agents follow the same rules. A verifier and promoter must be distinct principals. Only a trusted verifier can attest which Git revision it checked. The gateway checks the receipt and stored bytes itself but has no Git checkout. Anyone controlling verifier credentials can assert a candidate SHA directly, so keep them away from repository code, build jobs and preview runners. Use separate credentials and a trusted CLI on a controlled checkout. Use Viewer for the verifier’s preview grant. Terraform also gives it production Viewer so it can check the current generation. The policy permits a verifier to hold preview publishing grants, so avoid assigning both responsibilities to the same account. This verifies file equivalence only. It does not collect human review or test approvals.

Omitting `verifiers` disables registration and promotion. The default Terraform preview install intentionally grants neither. Use [the optional Terraform release identities](install-previews.md#enable-verified-promotion) or manage the verifier and administrator in the Access application and your protected Worker policy yourself. Removing a verifier from `verifiers` blocks new promotions using that identity’s evidence while the grant is absent. Restoring it can reactivate unexpired evidence at the same generation. After compromise, revoke the credential and grant, then provision a different principal. Revoking a login alone does not remove a policy grant.

For [hosted Changes](hosted-changes.md), explicitly bind one project with `changeScope`. All preview readers can compare. Preview Admin can report and approve. A different preview Developer or Admin can select. Keep source authority away from build jobs. This setting also requires a [verified selection for production promotion](hosted-changes.md#promote-the-selected-site). Plan the upgrade first.

## Rehearse a team directory offline

Run `bun test tests/project-directory.test.ts` to exercise the [directory projection](../src/hosts/project-directory.ts) with signed synthetic people and agents. A first import can suggest the team `default`. The suggestion grants no membership. Each registered project belongs to one team. Its services can use several repositories. Several services of one project may share a root. Projects sharing a repository must use disjoint folders across all connections. Resolve aliases to a stable, provider-wide repository ID before registration. Treat that resolved ID as opaque and case-sensitive. A connection or display name cannot establish repository identity.

The host supplies a verified Access identity, a trusted organisation registry and current project policies for that application. Refresh them for each read and expire the snapshot at the earliest session or grant expiry. The directory also checks the signed session lifetime independently. The trusted registry must bind each incident and operation to the correct organisation, project, service and environment before projection. Supply only references visible to this caller under current policy. For production incidents derive IDs from a fresh observation view for that service, including its verifier and participant checks. Never copy raw journal IDs or reuse an earlier view after a grant change. Filter activity at its source too. For All teams use an organisation session for the listing. Verify that same caller under each captured project policy at each trusted service origin before reading observation or activity. Never use a previous actor or substitute the directory origin. Capture the caller and full access snapshot in `preparedFor` before collecting references. Use a new organisation-wide revision for every visibility or binding change, even if an earlier policy returns. Recheck the revision and policies after collection while retaining the original expiry. Discard and rebuild the projection on any mismatch. An invalid or expired snapshot returns an empty view. Diagnose it privately at the host. Only the team filter and search text come from the client. Omitting the filter shows all accessible teams. The view keeps grants separate by team and environment and searches only visible rows. Counts cover matching owners, projects, services, deployed environments, incident references and operation references. This offline contract adds no gateway route or release permissions.

## Use it

Open a preview link in the browser and sign in through Access. For the compiled CLI set `LARANJA_ORIGIN` to the exact trusted HTTPS origin without a path or trailing slash. Check it before supplying credentials. Never source the origin or secrets from candidate code.

- People can set `LARANJA_ACCESS_JWT` to a short-lived application token obtained with `cloudflared access token --app=https://site.example.org/_release` after signing in. The CLI sends it as the Access application cookie.
- Agents use `LARANJA_CLIENT_ID` and `LARANJA_CLIENT_SECRET` from their secret store. Use one service token per agent. Do not mix the two credential methods.

Follow [the CLI example](cloud-preview.md#ship-a-change). The CLI authenticates the command and preview checks. Live content checks use anonymous requests. Redirects fail closed. For other clients, send the same credentials plus `X-Laranja-Command: 1` on JSON POSTs to `/_release` with a known content length. Never enable cross-origin writes. The Worker [verifies Access signatures](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) against the configured issuer's rotating keys and checks audience, application type and token times before consulting membership.

## Upgrade and recover

Existing shared-token deployments need a coordinated upgrade. Freeze writes, configure Access first, disable alternate routes and remove any old Worker versions serving traffic. Deploy the new gateway and policy, retire the old TOKEN secret and unset LARANJA_TOKEN. Keep the existing bucket and release pointer. Previously published previews may have been copied while public. Expire or remove their tickets before relying on confidentiality. The separate temporary --cloudflare command still creates a public Worker.

Verify that a fresh browser session must sign in, outsiders cannot load either file, a viewer cannot publish and a developer cannot promote. Check status and the live site. Remove a member by replacing the policy and revoking their Access sessions or service credentials. Verify denial after deployment propagates. A request already authorised can finish. Missing or invalid policy blocks private routes. Restore a known-good restricted policy via the Worker console if locked out. Do not roll back to the public-preview gateway.
