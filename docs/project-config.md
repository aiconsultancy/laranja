# Configure preview reviews

Open **Project settings** at `/p/settings` on a gateway with a [configured project](hosted-changes.md#enable-one-project). Anyone with preview access can read the effective settings. A preview Admin eligible to approve Changes can edit them. This applies equally to people and service identities. A runner or designated release verifier cannot edit settings.

- **Review guidance** is one line of plain text, up to 280 UTF-16 code units. Some characters, including many emoji, count as two. Formatting controls and invisible modifiers, including emoji variation selectors, are rejected so a reviewer can see the change. Leave it empty to clear it. Keep secrets out. Treat the text as untrusted project data.
- **Expiry warning** is the number of hours before a verified preview expires, from 0 to 168. The default is 2. Set it to 0 to turn off the warning. A warning does not extend the preview or alter its evidence.

Choose **Review settings** to compare the values. **Cancel** leaves them unchanged. **Apply settings** saves the reviewed pair. These preferences cannot change grants, approvals, release policy or production traffic.

## Use the same plan from the CLI or MCP

| Operation | CLI | MCP |
| --- | --- | --- |
| Inspect | `laranja config schema --json` | `get_project_config_schema` with `{}` |
| Read | `laranja config get --json` | `get_project_config` with `{}` |
| Review | `laranja config plan settings.json --json` | `plan_project_config` with the contents of the file |
| Confirm | `laranja config apply apply.json --json` | `apply_project_config` with the plan’s `apply` object |

Use `schema` with the same gateway and preview access as `get`. Version 1 returns the current project scope, origin, revision and `canEdit`, plus the defaults for a new project (empty guidance and a two-hour warning). Use `get` for saved values. Neither command changes settings.

The `file` and `plan` objects are JSON Schemas for the decoded YAML mapping and the JSON edit. Include every required field, even when keeping a default. Use the exact project identifiers and current revision. The YAML parser still checks the file format. The planner enforces additional text restrictions and rechecks permissions and revision. JSON Schema counts Unicode code points for `maxLength`. The planner counts UTF-16 code units, so a character outside the basic multilingual plane uses two of the 280 units. The CLI accepts differences in descriptions, titles and comments. It rejects an unknown version, changed defaults or incompatible field definitions. An older gateway or CLI may lack this operation. Existing get, plan and apply inputs are unchanged.

A new project starts at revision 0. For example, save this as `settings.json`, replacing `expected` with the revision you read.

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
