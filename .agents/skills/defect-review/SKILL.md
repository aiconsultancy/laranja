---
name: defect-review
description: Independent review of a change for defects, judged against what was asked for. Use for a defect review of a branch or pull request.
disable-model-invocation: true
---

# Defect Review

Find what is wrong with this change before someone has to live with it. You did not write it. Judge the code itself, not what its description or comments say it does.

Read anything that helps, including code the change does not touch. Change nothing.

## Look for

- **The wrong result.** Compare the change with the request: the one in your prompt, or else the issue or pull request behind the change. Say what is missing and what nobody asked for, or that you found no request.
- **Faults.** Follow each changed path from where it is called to where it ends. Try failure part way through, retries, two callers at once, and empty, late or hostile input.
- **Lost or exposed data, and missing permission checks.**
- **Breakage elsewhere.** Check the callers, stored data, setup, documentation and recovery steps that relied on the old behaviour.

## Report

Give each defect a file and line, what triggers it, what then goes wrong and the smallest fix. Confirm it in the code first.

A blocker is a defect that a real user, developer or agent would meet, and that matters when they do. Say who meets it. If nobody would, leave it out. List anything smaller as an observation. Skip style.

Finish with one verdict: **approved**, **approved-with-observations** or **changes-requested**.
