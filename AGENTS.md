# Laranja

Keep this repository suitable for public distribution. Only add reviewed, reusable changes and synthetic examples.

## Quality checks

Follow the [quality guide](docs/quality.md). Use the pinned Bun version, install with `bun install --frozen-lockfile --ignore-scripts` and run focused checks locally. Leave the full suite to merge-candidate CI. Fix failing checks at source. Keep TypeScript implementation on hold until maintainers accept the verified baseline.

## Effect skills

For Effect work, install [effect-af and effect-af-code-quality-review](https://github.com/aiconsultancy/skills-marketplace/tree/afb30320aeca6a7c72d8b81a82aaa8edd1148c6e/plugins/effect-af) locally with `bash scripts/install-effect-skills.sh`. Move existing local copies outside the checkout before upgrading. This verifies the pinned files before installation. Use the first skill for design and implementation and the second for focused review. The repository pins take precedence over tool version examples in the skills.

## Cursor code reviews

Run **both** reviews by name before opening any PR and repeat them after every new commit. Specify the base reference if it differs from `origin/main`.

- [`$thermo-nuclear-code-quality-review`](.agents/skills/thermo-nuclear-code-quality-review/SKILL.md) examines maintainability, unnecessary abstractions, oversized files and complex branching.
- [`$thermo-nuclear-review`](.agents/skills/thermo-nuclear-review/SKILL.md) checks security, correctness, breaking changes and feature isolation.

Review the complete diff against the target branch. Report findings with file locations and evidence. Resolve blocking findings and review the final commit again. Record both declarations in the [PR template](.github/pull_request_template.md) and pass `bun run prepr /path/to/pr-body.md` before opening the PR. A review request alone does not authorise edits.

The skill text comes from [Cursor’s Thermos plugin](https://github.com/cursor/plugins/tree/dc415439eebed0cd8fddb11e896dee43bce9d8b0/thermos). The Codex metadata comes from [AICD’s skills marketplace](https://github.com/aiconsultancy/skills-marketplace/tree/ceb0bd1c22f382d036b6cc5e6d0af2650fd7ad62/plugins/thermo-nuclear-reviews). Each skill directory includes both MIT notices.
