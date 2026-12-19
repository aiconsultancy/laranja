## Change

Describe what changed and why.

## Verification

Record the checks you ran, findings you fixed and any remaining risks.

## Risk and independent reviews

Tier and reason, affected services, risk to data and recovery path:

Target branch and effective policy:

| Base SHA and policy revision | Head SHA | Reviewer role and actual model or human | UTC | Verdict | Evidence reference and disposition |
| --- | --- | --- | --- | --- | --- |

Keep earlier attempts. Explain any pending requirement or why independent review is unnecessary. Use safe references and omit private transcripts. A pending human approval blocks merge.

## Required reviews

Run both skills against the final commit before opening this PR. Replace HEAD_SHA with the full output of `git rev-parse HEAD`. Check each line only after completing that review. Repeat after any new commit.

- [ ] thermo-nuclear-code-quality-review HEAD_SHA
- [ ] thermo-nuclear-review HEAD_SHA
