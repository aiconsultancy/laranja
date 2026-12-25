# Check the static production site

Open **Production check** in [project settings](project-config.md) to compare the expected generation and artefact with the last external observation. The dashboard shows a snapshot. Refresh before relying on a check. A successful request verifies the files served at the site root. The gateway Worker, the runner and a Change’s intended outcome each need their own evidence.

The site must have a configured project scope. Both preview read and production status permissions are required to read the observation through the project workspace. Only a designated verifier with preview read and production status access may submit a measurement. Production Admin disqualifies a verifier. Grant only the roles needed for the observer.

## Check from outside the gateway

Use the [site connection](team-access.md) for the intended installation. Run the probe as the verifier from a network that can reach the public site.

```sh
laranja observation get --json
laranja observation probe --json
```

The probe checks permission and reads the production target before fetching `/` and `/styles.css` without credentials. It rejects redirects, limits the combined files to 2 MiB and allows ten seconds for both requests. Only the optional stylesheet may return 404. The CLI submits the result once. Check the returned status even if the command succeeded.

| Status | Meaning | Next step |
| --- | --- | --- |
| Healthy | The verifier received exactly the expected HTML and optional CSS. | Check the intended outcome separately. |
| Failed | A request returned HTTP 4xx or 5xx. | Check the route and status code, then probe again. |
| Mismatch | Served files produced a different digest. | Compare both digests and investigate caching or an incorrect route. |
| Unknown | No deployment or fresh trusted report, or the probe was inconclusive. | Check the verifier’s access and connectivity. Run a fresh probe when the site is reachable. |

## Integrate a verifier

MCP exposes `get_observation` and `report_observation`. The latter accepts the same object as `laranja observation report <report.json>`. Use the target, generation and current digest from a fresh read. Set `measuredAt` to Unix milliseconds at the start of the external check. Report exactly one result.

- `{"kind":"served","digest":"…"}` uses the digest of the bytes actually received. Use the [bundle digest algorithm](../src/hosts/import-site.ts) and retain an empty stylesheet as a file.
- `{"kind":"failed","status":503}` reports a specific HTTP error.
- `{"kind":"unreachable"}` reports an inconclusive probe, including redirects, timeouts and interrupted transfers.

The verifier is trusted to make the measurement. The gateway derives its identity and receipt time. Confirm that the returned `origin` is the public site you measured. Read, probe and view the result through the same public HTTPS origin. A hostname alias has its own observation. The target binds the origin used to reach the gateway, Access application, organisation, project, production generation and expected digest. A report expires 60 seconds after probe start, including transfer time. Synchronise clocks. A future timestamp, stale target, older or repeated measurement or conflicting write requires a fresh read and probe. Losing verifier eligibility hides the evidence on subsequent reads. Reinstatement can restore eligibility within the original time limit.

R2 stores the latest report per target under `observations/` using a conditional write. Old generations cannot confirm the current site even when rollback restores the same files. Expire this prefix separately after the diagnostic retention period. Disabling observation leaves release and recovery controls unchanged. Reports never authorise traffic changes or trigger recovery.

## Production release evidence

A [coordinator observer](../engineering/coordinator/README.md#independent-production-observation) uses a separate service identity with no team grants, verifier role or runner role. The gateway returns `X-Laranja-Generation` on production HTML and stylesheet responses, including an absent optional stylesheet. The external probe checks this value on both responses before comparing the bundle digest. This distinguishes a rollback from an older route serving the same content. Preview URLs omit the header. The dashboard’s project check remains separate and cannot settle a release.
