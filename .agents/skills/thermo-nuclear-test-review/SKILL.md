---
name: thermo-nuclear-test-review
description: Strict review of the tests in a change. Finds tests that should be deleted and faults that no test would catch. Use for a thermo-nuclear test review. Not for speeding up a test suite.
disable-model-invocation: true
---

# Thermo-Nuclear Test Review

Judge every test the change adds, edits, removes or makes pointless. Read the code each one runs. A large suite is a cost, and a passing test proves nothing if it could not fail.

For each test, ask which fault in the product would make it fail, and who would meet that fault. Change nothing: propose each deletion, addition and fix.

## Ask for these to be deleted

- Tests of other tests, or of fixtures and helpers that only tests use.
- Tests that check wording in documents, configuration or source code.
- Tests that repeat another test, or that restate the code they run.
- Tests of product code that only tests use. Ask for that code to go too.

Keep a test that is the only one to catch a fault a real user, developer or agent could meet. For a lint rule or a CI gate script, one example that passes and one that fails for each rule is usually enough. A check that is itself a test needs none.

## Ask for these to be added or fixed

- A fault a real user, developer or agent could meet that no test would catch.
- A test that can no longer reach what it was written to check.
- A test that depends on timing, order or shared state.

Name the test, or the fault no test catches, and the simplest remedy. Prefer deleting to rewriting, and one test through a real interface to several of its parts.

A blocker is a test that should go, or a fault that matters and no test would catch. List anything smaller as an observation.

Finish with one verdict: **approved**, **approved-with-observations** or **changes-requested**.
