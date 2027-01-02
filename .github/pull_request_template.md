## Change

Name the issue or outcome, the affected [architecture boundary](../docs/architecture.md) and what changed. Say what a user or agent would lose if this were reverted. Link the decision and removal condition for any exception.

## Verification

Distinguish local evidence, CI and observed deployment results. Record the remaining gap, next acceptance test and any rollout constraint.

## Screenshots

Embed Capn cards and link the fixture captures at full commit SHAs, or write “No UI change”. Follow `docs/evidence.md`. For linked Subspace issues, keep one Evidence entry per PR current with the same cards or checks, URL and head SHA before issue completion.

## Risk and independent reviews

Affected services, risk to data and recovery path. If it needs [an approver](../AGENTS.md#changes-that-also-need-an-approver), say why:

| Base SHA | Head SHA | Review and actual model or person | UTC | Verdict | Evidence reference and disposition |
| --- | --- | --- | --- | --- | --- |

Keep earlier attempts and add a row for each follow-up. Use safe references and omit private transcripts. For an approver, link the approval made from their own account. A pending required approval blocks merge.

## Required reviews

Replace HEAD_SHA with the full output of `git rev-parse HEAD`. Check a line only once that review and any [follow-up](../docs/quality.md#when-to-repeat-a-review) cover this commit. Remove the lines for [reviews this PR does not need](../AGENTS.md#reviews).

- [ ] thermo-nuclear-code-quality-review HEAD_SHA
- [ ] thermo-nuclear-review HEAD_SHA
- [ ] thermo-nuclear-test-review HEAD_SHA

Replace each reference with its own evidence ID. Use approved-with-observations where it applies.

- [ ] defect-review claude-opus-5-6 xhigh HEAD_SHA approved REF_A
- [ ] defect-review gpt-6.2-sol xhigh HEAD_SHA approved REF_B
