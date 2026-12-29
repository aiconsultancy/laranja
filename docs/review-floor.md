# Plan a review from trusted rules

Run `bun test tests/review-floor.test.ts` with the synthetic Change. The [offline planner](../src/hosts/review-floor.ts) calculates a minimum review tier for one candidate and one complete diff. It has no reviewer, merge or release authority. It does not modify the repository’s [review procedure](quality.md) or invoke an external provider.

An operator supplies the current candidate pin, digest of the complete diff, digest of the trusted policy, contribution trust, minimum tier, model mode and distinct impact categories. Resolve them independently from the base and authoritative source, never from a candidate configuration, PR label or generated result. Include the repository identity, both sides of renames, generated inputs, dependencies and indirect effects on the checks and their evidence producers. A public contribution affecting checks, review policy or an evidence producer is refused. An unclassified public impact is also refused. Escalate those cases to the maintainer outside the contribution.

Rules take the highest applicable tier, subject to the operator minimum. Wording starts at trivial, presentation at low, behaviour at medium and contracts at high. Security, protected checks, evidence production, policy and unknown impact require critical handling. Classify any higher consequence explicitly. A risk tier never removes a separate approval or branch requirement.

- Disabled mode makes no suggestion request.
- Advisory mode records a suggestion without changing the required tier. A failed or invalid reply leaves the recommendation empty.
- Escalation mode can raise the tier. A failed or invalid reply stops planning.

Only impact categories go to the injected adviser. Isolate that adapter, require an authorised destination and bound the request before using a real provider. Return typed failures for unavailable data. The host must pin authority and inputs across the call, including policy and access changes, and provide a fresh snapshot on each read. A changed snapshot invalidates the plan. Recheck all inputs independently before acting. Authenticating review submissions, retaining decisions and checking the integrated revision are separate steps.

On every read the host must verify that the candidate is still available and the caller can still view it. Return a failure immediately on withdrawal or lost access. Keep the impact list in stable order. A refused plan exposes only the verification phase. Investigate it through trusted operator records before another attempt.
