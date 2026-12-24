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
