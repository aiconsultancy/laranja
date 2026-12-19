# Laranja

An open-source deployment platform for humans and agents, from [AICD](https://aicd.io).

Laranja is in the design phase. There is no installable release yet.

## One release across the stack

Push a branch to preview a website. Add a Worker for edge logic and connect a private API when you need one. The first target is Cloudflare, with a small controller for private Kubernetes backends.

A developer should be able to start a preview in the dashboard, ask an agent to check its logs over MCP and promote the same build from the CLI. All three clients share release IDs, permissions and approval history.

## First milestone

- Build a trusted commit and give it a preview URL without requiring GitHub Actions.
- Show which versions are running in each environment.
- Promote the tested artefacts after the required checks and approvals.
- Verify the live application and support rollback to a retained release.

## Code review

[Cursor’s code review skills](AGENTS.md#cursor-code-reviews) are available for manual review of a branch.

## Licence

[Apache License 2.0](LICENSE)
