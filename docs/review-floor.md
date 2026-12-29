# Plan a review from trusted rules

Run `bun test tests/review-floor.test.ts` with the synthetic Change. The [offline planner](../src/hosts/review-floor.ts) calculates a minimum review tier for one candidate and one complete diff. It has no reviewer, merge or release authority. It does not modify the repository’s [review procedure](quality.md) or invoke an external provider.

An operator supplies the current candidate pin, digest of the complete diff, digest of the trusted policy, contribution trust, minimum tier, model mode and distinct impact categories. Resolve them independently from the base and authoritative source, never from a candidate configuration, PR label or generated result. Include the repository identity, both sides of renames, generated inputs, dependencies and indirect effects on the checks and their evidence producers. A public contribution affecting checks, review policy or an evidence producer is refused. An unclassified public impact is also refused. Escalate those cases to the maintainer outside the contribution.

Rules take the highest applicable tier, subject to the operator minimum. Wording starts at trivial, presentation at low, behaviour at medium and contracts at high. Security, protected checks, evidence production, policy and unknown impact require critical handling. Classify any higher consequence explicitly. A risk tier never removes a separate approval or branch requirement.

- Disabled mode makes no suggestion request.
- Advisory mode records a suggestion without changing the required tier. A failed or invalid reply leaves the recommendation empty.
- Escalation mode can raise the tier. A failed or invalid reply stops planning.

Only impact categories go to the injected adviser. Isolate that adapter, require an authorised destination and bound the request before using a real provider. Return typed failures for unavailable data. The host must pin authority and inputs across the call, including policy and access changes, and provide a fresh snapshot on each read. A changed snapshot invalidates the plan. Recheck all inputs independently before acting. Authenticating review submissions, retaining decisions and checking the integrated revision are separate steps.

On every read the host must verify that the candidate is still available and the caller can still view it. Return a failure immediately on withdrawal or lost access. Keep the impact list in stable order. A refused plan exposes only the verification phase. Investigate it through trusted operator records before another attempt.

## Keep every authenticated attempt

Run `bun test tests/review-submit.test.ts` to rehearse [review submission](../src/hosts/review-submit.ts). This offline journal has no effect on branch protection, review counts or release authorization. A recorded verdict can include objections or be inconclusive. A refusal is retained too.

Provision one private SQLite journal under independent operator custody. Use a dedicated connection with DELETE journal mode, EXTRA synchronous writes and fullfsync. Keep the installation, operator journal, clock, authenticated requests and complete evidence independently pinned. Never recreate the database on a failed open. Stop on any storage failure, including a lost reply. Independently reconcile the original dispatch against the journal and retained request before resuming. Keep the original format readable across upgrades and rollback.

The trusted host authenticates the reviewer and retains the original bytes and findings before calling the adapter. Use a fresh unique dispatch for each attempt. Bind the authority digest to the reviewed scope, grants and time. Bind provenance to the dispatch, authenticated issuer, independent human or actual agent and effort, original bytes and immutable evidence. Resolve one stable identity across providers, aliases, delegated accounts, roles and models. Each principal also has a single identity. Keep a complete canonical set of authors including contributors and delegators. Hold an exclusive operator lock across eligibility, submission and commit. The synchronous host check must independently verify those bindings, freshness, current authority, source and complete subject, including repository, policy, diff, base and head. Return no authority on uncertainty. The local adapter cannot authenticate a caller, establish storage custody or verify external evidence on its own.

Send canonical UTF-8 encoded with the submission schema, at most 65,536 bytes. Bound transport and evidence separately before authentication. The journal stores the exact dispatch, body digest, parsed submission when valid and internal disposition. It retains only a digest of malformed bodies. A previously attempted dispatch cannot be reused. A principal or identity already recorded on this subject cannot fill another slot. A new review after a change must reference the new subject. Recheck all evidence and current eligibility before any later decision. Keep private records out of public evidence.

The v1 journal uses the schema’s exact field order for subject keys. The tests pin this encoding. A change to that format requires an independently checked migration before new writes. Assign the dispatch ID before receiving any bytes and keep it stable even on refusal. Pass the authenticated agent’s actual model and effort, using null when unavailable. Only the two prescribed xhigh models qualify for this rehearsal. Preserve unsupported provider metadata in the private evidence. The host must authenticate a well-formed dispatch separately from the untrusted submission.

Before counting any reviews, examine the whole history, including later refused attempts. A later objection, retraction, conflicting result or lost provenance requires independent reconciliation. Never infer approval from the first recorded verdict alone.

Pass a complete, stable plain dispatch and bounded bytes at handoff. The adapter copies them immediately so a receive buffer can be reused after the call. Run the returned effect once under the same operator fence. The verifier must never use the journal connection or change the transaction.
