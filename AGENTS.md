# Laranja

Keep TypeScript implementation on hold until maintainers agree and verify the compiler, linting, formatting and test checks.

## Cursor code reviews

Run these reviews by name on a feature branch. Specify the base reference if it differs from `origin/main`.

- [`$thermo-nuclear-code-quality-review`](.agents/skills/thermo-nuclear-code-quality-review/SKILL.md) examines maintainability, unnecessary abstractions, oversized files and complex branching.
- [`$thermo-nuclear-review`](.agents/skills/thermo-nuclear-review/SKILL.md) checks security, correctness, breaking changes and feature isolation.

Both reviews are opt-in. Report findings with file locations and evidence. A review request alone does not authorise edits.

The skill text comes from [Cursor’s Thermos plugin](https://github.com/cursor/plugins/tree/dc415439eebed0cd8fddb11e896dee43bce9d8b0/thermos). The Codex metadata comes from [AICD’s skills marketplace](https://github.com/aiconsultancy/skills-marketplace/tree/ceb0bd1c22f382d036b6cc5e6d0af2650fd7ad62/plugins/thermo-nuclear-reviews). Each skill directory includes both MIT notices.
