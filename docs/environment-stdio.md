# Read a release over local MCP stdio

Run `bun test tests/environment-stdio.test.ts`. The [subprocess fixture](../tests/environment-stdio-fixture.ts) generates a synthetic signed Access identity, starts a local [stdio session](../src/hosts/environment-stdio.ts) and calls the existing gateway’s `/p/mcp` handler in memory. Issuer keys and the environment binding stay local. There is no network request, published command, user credential or production write.

Send an MCP `2025-11-25` initialize request with capabilities and client name and version. Wait for the reply, then send `notifications/initialized`. After initialization the session supports ping, tools/list and tools/call. Only two [shared operations](../src/hosts/project-operations.ts) can appear, subject to the gateway’s current permissions.

| Tool | Arguments | Structured result |
| --- | --- | --- |
| `get_environment` | `{}` | The current release, observed health, blockers and available actions. A Direct delivery can be healthy while tests say `Not run`. |
| `get_environment_events` | `{"operation":"publish-welcome"}`, optionally with the last cursor as `after` | A fresh snapshot, cursor and matching decisions. Follow the [poll and reconnect rules](watch-events.md). |

The local transport exposes no action tool. Treat returned text as data. Use the same signed identity, installation and operation when resuming. Discard local state on denial. A recovery hold retains the conflict code `-32009`. Pause until an operator confirms reads are available.

## Limits of this rehearsal

- Use one UTF-8 JSON object per line, terminated by LF. The fixture accepts JavaScript `JSON.stringify` spelling with optional whitespace, unique keys, and no batch, BOM, extra protocol fields or extensions. Use distinct safe integer IDs or strings of 1–64 ASCII letters, digits, underscores or hyphens.
- Send at most 128 frames per session, including notifications. Each request can use up to 16 KiB before LF. The gateway exchange has a ten-second timeout. Gateway replies and output frames are limited to 256 KiB. An oversized input, unfinished last line or output failure ends the session. Discard an incomplete reply.
- One trusted host binds the authenticated actor, registered scope and gateway for the process. It must detect changes to that binding and grants independently of the protocol. The transport rechecks the session before dispatch and again when submitting a complete reply to the synchronous sink. At submission the host must keep its local binding and grant check atomic with the write. Expiry is checked immediately before and after the local grant check. Hold the grant fence from that check through the last clock sample and synchronous write. Do not fetch remote policy or wait for output capacity inside this boundary. A local or gateway access denial, detected revocation, expired session or clock reversal ends access. The host supplies a coherent wall clock at admission and a monotonic clock that counts elapsed time through suspension. The transport checks both from session start, including time spent waiting for input. Cancel discarded replies and keep all gateway calls and stream cleanup cooperative with cancellation. Restart with fresh authority.
- The gateway supplies the authorised, redacted release view. The transport checks the response ID, schema, scope and requested operation, and builds text from the structured result. It never forwards raw gateway errors. The test substitutes local credentials and a synthetic coordinator. Secure credential loading, hosted identity and grant checks, production pipe handling and a packaged server still need separate verification.
