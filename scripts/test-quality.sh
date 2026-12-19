#!/usr/bin/env bash
set -euo pipefail

# Exercise the real config in isolation. Keep fixtures out of normal lint discovery.
root=$PWD
sandbox=$(mktemp -d "$root/.quality-test.XXXXXXXX")
trap 'rm -rf -- "$sandbox"' EXIT
cp .oxlintrc.json tsconfig.json "$sandbox/"
cd "$sandbox"
mkdir -p src/hosts src/adapters
cp "$root/tests/fixtures/core.mjs" src/clean.mjs
lint() {
  "$root/node_modules/.bin/effect-tsgo" oxlint --no-ignore --type-aware --deny-warnings --disable-nested-config "$@"
}
reject() {
  local name=$1 rule=$2 file="src/$1.mjs"
  cat > "$file"
  if lint "$file" >result 2>&1 || ! grep -Fq "($rule)" result; then
    cat result >&2
    echo "$name must fail with $rule" >&2
    exit 1
  fi
  rm "$file"
}
lint src/clean.mjs
reject discarded floating-effect <<'JS'
import { Effect } from "effect";
Effect.succeed(1);
JS
reject nested run-effect-inside-effect <<'JS'
import { Effect } from "effect";
export const value = Effect.gen(function* () {
  yield* Effect.succeed(1);
  return Effect.runPromise(Effect.succeed(1));
});
JS
reject caught try-catch-in-effect-gen <<'JS'
import { Effect } from "effect";
export const value = Effect.gen(function* () {
  try { return yield* Effect.fail("oops"); } catch { return 0; }
});
JS
reject ambient global-date-in-effect <<'JS'
import { Effect } from "effect";
export const value = Effect.gen(function* () {
  yield* Effect.succeed(1);
  return Date.now();
});
JS
reject unsafe no-unsafe-assignment <<'JS'
export const unchecked = JSON.parse("{}");
JS
reject storage no-restricted-imports <<'JS'
import { AsyncLocalStorage } from "node:async_hooks";
export const storage = new AsyncLocalStorage();
JS
reject promise no-floating-promises <<'JS'
Promise.resolve(1);
JS
reject raw no-async-await <<'JS'
export const raw = async () => fetch("https://example.invalid");
JS
reject network no-restricted-globals <<'JS'
export const raw = () => fetch("https://example.invalid");
JS
runner='import { Effect } from "effect"; export const run = Effect.runPromise(Effect.succeed(1));'
reject outside no-restricted-properties <<<"$runner"
reject adapters/outside no-restricted-properties <<<"$runner"
reject alias no-restricted-imports <<'JS'
import { runPromise as start } from "effect/Effect";
export const hidden = start;
JS
echo "$runner" > src/hosts/allowed.mjs
echo 'export const read = () => fetch("https://example.invalid");' > src/adapters/allowed.mjs
lint src
"$root/node_modules/.bin/effect-tsgo" tsc --noEmit

# Fail if unchecked array access becomes silently accepted.
echo 'export const value = [1][5].toFixed();' > src/unchecked.mjs
if "$root/node_modules/.bin/effect-tsgo" tsc --noEmit >result 2>&1 || ! grep -Fq 'TS2532' result; then
  cat result >&2
  echo 'Expected a possibly undefined element diagnostic' >&2
  exit 1
fi

sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
verify() { bash "$root/scripts/verify-reviews.sh" "$1" body; }
echo "- [x] thermo-nuclear-code-quality-review $sha" > body
if verify "$sha" 2>/dev/null; then echo 'Missing security review accepted' >&2; exit 1; fi
echo "- [x] thermo-nuclear-review $sha" > body
if verify "$sha" 2>/dev/null; then echo 'Missing quality review accepted' >&2; exit 1; fi
echo "- [x] thermo-nuclear-code-quality-review $sha" >> body
verify "$sha"
if verify bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 2>/dev/null; then echo 'Stale reviews accepted' >&2; exit 1; fi
echo 'Quality fixtures and review declarations passed.'
