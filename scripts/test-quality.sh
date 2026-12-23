#!/usr/bin/env bash
set -euo pipefail

# Exercise the real config in isolation. Keep fixtures out of normal lint discovery.
root=$PWD
sources=(tools tests scripts engineering/coordinator)
if [[ -d src ]]; then sources+=(src); fi
unexpected=$(find "${sources[@]}" -name node_modules -prune -o \
  -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.jsx' \) -print)
if [[ -n "$unexpected" ]]; then
  printf 'Use TypeScript for application and test code. Found:\n%s\n' "$unexpected" >&2
  exit 1
fi
sandbox=$(mktemp -d "$root/.quality-test.XXXXXXXX")
trap 'rm -rf -- "$sandbox"' EXIT
cp tsconfig.json "$sandbox/"
cd "$sandbox"
mkdir -p src
cp "$root/tests/fixtures/core.ts" src/clean.ts
"$root/node_modules/.bin/effect-tsgo" tsrs --noEmit

# Fail if unchecked array access becomes silently accepted.
echo 'export const value = [1][5].toFixed();' > src/unchecked.ts
if "$root/node_modules/.bin/effect-tsgo" tsrs --noEmit >result 2>&1 || ! grep -Fq 'TS2532' result; then
  cat result >&2
  echo 'Expected a possibly undefined element diagnostic' >&2
  exit 1
fi

# Bun's types reject an unevaluated Effect returned directly. Async functions
# can still wrap one in a Promise, which the Effect AF plugin checks separately.
mkdir tests
cp "$root/tests/tsconfig.json" tests/
cat >tests/check.ts <<'TS'
import { expect } from "bun:test";
import { Effect } from "effect";
export const check = Effect.sync(() => expect(1).toBe(2));
TS
cat >tests/bound.test.ts <<'TS'
import { test } from "bun:test";
import { Effect } from "effect";
import { check } from "./check.ts";
const local = check;
test("local", () => local);
test("import", () => check);
test("run", () => Effect.runPromise(check));
TS
rm src/unchecked.ts
if "$root/node_modules/.bin/effect-tsgo" tsrs -p tests --noEmit >result 2>&1 ||
   ! grep -Eq 'bound.test.ts\(5,[0-9]+\): error TS2322:.*Effect<' result ||
   ! grep -Eq 'bound.test.ts\(6,[0-9]+\): error TS2322:.*Effect<' result ||
   [[ $(grep -c 'error TS' result) -ne 2 ]]; then
  cat result >&2
  echo 'Only the two unexecuted Effect callbacks should fail' >&2
  exit 1
fi

bash "$root/scripts/test-reviews.sh"
