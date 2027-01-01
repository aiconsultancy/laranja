## Change

Name the issue or outcome, the affected [architecture boundary](../docs/architecture.md) and what changed. Link the decision and removal condition for any exception.

## Verification

Distinguish local evidence, CI and observed deployment results. Record the remaining gap, next acceptance test and any rollout constraint.

## Screenshots

Embed Capn cards and link the fixture captures at full commit SHAs, or write “No UI change”. Follow `docs/evidence.md`. For linked Subspace issues, keep one Evidence entry per PR current with the same cards or checks, URL and head SHA before issue completion.

## Risk and independent reviews

Tier and reason, affected services, risk to data and recovery path:

Target branch and effective policy:

| Base SHA and policy revision | Head SHA | Reviewer alias, role and actual model or person | UTC | Verdict | Evidence reference and disposition |
| --- | --- | --- | --- | --- | --- |

Keep earlier attempts. Record pending requirements, local follow-ups and the covered range. Only Trivial can omit independent reviews. Use safe references and omit private transcripts. For the authorised approver, link the approval made from their own account. A pending required approval blocks merge.

## Required reviews

Confirm coverage of the final commit using both skills and any recorded delta checks. Replace HEAD_SHA with the full output of `git rev-parse HEAD`. Check each line only after completing that review. Update after checking new commits. Keep original reviewer SHAs above.

- [ ] thermo-nuclear-code-quality-review HEAD_SHA
- [ ] thermo-nuclear-review HEAD_SHA

For implementation, replace each reference with a distinct safe evidence ID and check only completed reviews. Use approved-with-observations where applicable. Keep actual reviewer SHAs and any delta checks in the table above. Remove inapplicable rows.

- [ ] defect-review claude-opus-5-6 xhigh HEAD_SHA approved REF_A
- [ ] defect-review gpt-6.2-sol xhigh HEAD_SHA approved REF_B
