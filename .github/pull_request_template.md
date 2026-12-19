## Change

Describe what changed and why.

## Verification

Record the checks you ran, findings you fixed and any remaining risks.

## Risk and independent reviews

Tier and reason, affected services, risk to data and recovery path:

Target branch and effective policy:

| Base SHA and policy revision | Head SHA | Reviewer alias, role and actual model or human | UTC | Verdict | Evidence reference and disposition |
| --- | --- | --- | --- | --- | --- |

Keep earlier attempts. Record pending requirements, local follow-ups and the covered range. Only Trivial can omit independent reviews. Use safe references and omit private transcripts. A pending human approval blocks merge.

## Required reviews

Confirm coverage of the final commit using both skills and any recorded delta checks. Replace HEAD_SHA with the full output of `git rev-parse HEAD`. Check each line only after completing that review. Update after checking new commits. Keep original reviewer SHAs above.

- [ ] thermo-nuclear-code-quality-review HEAD_SHA
- [ ] thermo-nuclear-review HEAD_SHA
