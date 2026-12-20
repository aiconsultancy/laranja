#!/usr/bin/env bash
set -euo pipefail

# Exercise the real config in isolation. Keep fixtures out of normal lint discovery.
root=$PWD
unexpected=$(find tools tests scripts -name node_modules -prune -o \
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

bash "$root/scripts/test-reviews.sh"
