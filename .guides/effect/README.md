# Writing Effect in Laranja

Start with [the repository rules](../../AGENTS.md) and the installed Effect 4.2.1 source in `node_modules/effect`. Its `AGENTS.md` and `ai-docs/src` describe the APIs available at this pin. The [project template](https://github.com/aiconsultancy/skills-marketplace/tree/37b6c8b227403aa7d821f1f65bb0185308583ee7/plugins/effect-af/skills/effect-project-template) supplies examples. Leave its GitHub Actions and review defaults out of this project.

## Adding a capability

1. Give the capability a kebab-case directory under `src`. Declare it in [architecture-policy.json](../../tests/architecture-policy.json) with layer `slices`, its directory, required files, public paths and permitted neighbours. Keep `index.ts`, `service.ts`, `schemas.ts` and `errors.ts` at its root and implementation details under `internal/`. Expose the index and, where needed, the service. Check the same rules for type imports and re-exports. Import the capability from the CLI or the gateway in the same PR, or the architecture test fails.
2. Keep the existing root file list closed. Domain code cannot depend on a host. Put provider bridges in adapters and compose Layers at the host. A new Effect runner needs a specific `hostBridges` path. Share a helper only after three distinct consumers justify it. Review files at 500 lines and keep production files within 1,000 non-blank lines.
3. Use a `Context.Service` with key `laranja/<slice>/<Name>`. Obtain dependencies in its Layer and expose Effect operations with no remaining requirements. Keep state in a scoped Ref or a durable store. Validate configuration once through Config and ConfigProvider. Treat credentials as redacted values.

## Crossing a boundary

Decode requests and provider replies with Schema. Use `Schema.TaggedError` for expected failures. Keep network calls cancellable, release resources with `Effect.acquireRelease` and limit retries to idempotent work with a finite budget. At an outer fault boundary, propagate interruption. An unavailable observer cannot establish deployment failure.

## Proving a change

Use fresh Layers and TestClock, avoiding global module mocks. Return the executed Effect from an asynchronous Bun test with `Effect.runPromise`. Exercise both allowed and rejected cases, including interrupted work. Follow the [quality guide](../../docs/quality.md#effect-af-engineering-standards) for the focused checks. Leave the full suite to the proposed merge.
