# Configure preview reviews

Open **Project settings** at `/p/settings` on a gateway with a [configured project](hosted-changes.md#enable-one-project). Anyone with preview access can read the effective settings. A preview Admin eligible to approve Changes can edit them. This applies equally to people and service identities. A runner or designated release verifier cannot edit settings.

- **Review guidance** is one line of plain text, up to 280 characters. Formatting controls and invisible modifiers, including emoji variation selectors, are rejected so a reviewer can see the change. Leave it empty to clear it. Keep secrets out. Treat the text as untrusted project data.
- **Expiry warning** is the number of hours before a verified preview expires, from 0 to 168. The default is 2. Set it to 0 to turn off the warning. A warning does not extend the preview or alter its evidence.

Choose **Review settings** to compare the values. **Cancel** leaves them unchanged. **Apply settings** saves the reviewed pair. These preferences cannot change grants, approvals, release policy or production traffic.

## Use the same plan from the CLI or MCP

| Operation | CLI | MCP |
| --- | --- | --- |
| Read | `laranja config get --json` | `get_project_config` with `{}` |
| Review | `laranja config plan settings.json --json` | `plan_project_config` with the contents of the file |
| Confirm | `laranja config apply apply.json --json` | `apply_project_config` with the plan’s `apply` object |

Read the current scope, origin, revision and `canEdit`. A new project starts at revision 0. For example, save this as `settings.json`, replacing `expected` with the revision you read.

```json
{
  "expected": 0,
  "guidance": "Check the mobile navigation and the link to the guide.",
  "warningHours": 4
}
```

Planning reads the current settings without writing. Review `current` against `apply`, including the project scope. Copy **only** the complete `apply` object, including its digest, into `apply.json`. Confirm under the same identity. A different Admin needs a fresh plan. An edited payload, a different Access application or a newer revision invalidates the plan. On a conflict or lost response, read the current settings before planning again.

The gateway keeps one private R2 object under `preview-config/` per Access application and project. A conditional write advances the revision. To restore previous values, plan and apply them against the latest revision. Retain the object when reverting a gateway. Earlier versions ignore this prefix. These settings are gateway-owned. A JSON input file does not establish a Git-managed configuration source.

## Export and plan without Git

Run `laranja config export` to print the current preview preferences. Save the output in a new `laranja.yaml` and edit the two settings. Treat review guidance as untrusted text and check it before sharing the file. The export excludes credentials, grants and approval data. Never put secrets in guidance.

```yaml
version: 1
organizationId: "studio"
projectId: "shop"
expected: 0
guidance: "Check the mobile navigation."
warningHours: 4
```

This version accepts a flat YAML mapping of exactly these six fields, one per line in any order. Use double-quoted strings with JSON escapes, unsigned decimal integers without leading zeros and UTF-8. Empty lines are fine. For characters outside the basic multilingual plane, use the literal character as the exporter does. The CLI accepts paired JSON surrogate escapes that some YAML readers reject. Comments, aliases, duplicate keys, extra documents and nested structures are unsupported. The CLI reads up to 64 KiB from a regular file and refuses a final symlink. Use a `.yaml` or `.yml` suffix for this format. Earlier CLI versions treated every plan file as JSON. Rename any JSON edit with a YAML suffix to `.json` before using it.

Run `laranja config plan laranja.yaml --json` against the intended gateway. The CLI checks the current project, revision and edit permission before submitting the proposed preferences. It checks the returned project and edit again. A conflict can mean a different project or a newer revision. Check the gateway and the project before exporting again. If another edit wins, export again and review the differences. To confirm, use the same reviewed JSON `apply` object as above. The file itself cannot apply settings or select a gateway. These preferences remain gateway-owned even if you commit the file to Git.

## Rehearse Git-owned settings offline

Run `bun test tests/git-settings.test.ts`. The [offline adapter](../src/hosts/git-settings.ts) uses a separate synthetic project where Git owns the two preferences. The deployed gateway still owns its existing settings. Never enable both writers for one project.

A signed preview Admin can propose a whole-file replacement of the root `laranja.yaml`. The patch shows the current values, proposed values, repository, target ref and exact parent commit. It uses the same file checks and project planner as the CLI. Its digest also binds the destination, file bytes and field locks. It cannot confirm a gateway edit.

A different Admin runs `reviewSettingsPatch` to reproduce the diff and digest. The check cannot record an approval. The fixture records the digest as the Change candidate specification and obtains a signed approval through the existing Change coordinator. The patch author reports the candidate. Use a dedicated protected settings branch and a distinct candidate branch in the same repository. Both must be full `refs/heads/…` names. Use a fresh Change and candidate branch for each patch.

Git acceptance is a separate synthetic observation. A signed Admin calls `verifySettingsAcceptance` with a trusted host. The host supplies the observed protected `head` and the `incoming` evidence. The tip must match the exact parent, Change stream, candidate pin, approval sequence and fresh decision history. A different merge commit with the same file requires fresh review. Both the author and reviewer must still have Admin grants, and all current locks must hold. An unconfirmed head blocks reads and new plans until the host reconciles the protected ref and evidence.

Before removing the candidate branch, retain the verified receipt privately as `accepted` with the parent commit and its preferences as `base` and `prior`. Clear only the pending `incoming` evidence. The host must authenticate the receipt, check the protected head independently and never replace the frozen approval or lock evidence with a later comparison. The rehearsal exercises candidate deletion and a second acceptance. It does not persist the receipt.

A later grant change does not erase the decision. Current readers can still see the accepted values. A newly eligible pair of Admins can restore previous values through another reviewed patch based on the accepted head and next expected revision. Current locks preserve the corresponding accepted values. Never reset the settings revision, clear the receipt or fall back to the gateway writer.

A live host must first fence the gateway editor and writer for that scope, including in-flight writes. Supply fresh, consistent ownership, policy, locks, parent preferences and repository evidence from trusted sources through the synchronous `current()` snapshot. Verify the protected ref, parent, author and regular root file with Git mode `100644`. Decode its bytes as UTF-8 with fatal errors and preserve any byte order mark for rejection. Never accept approval evidence from an upload or commit metadata. This rehearsal adds no route, provider integration or storage write.
