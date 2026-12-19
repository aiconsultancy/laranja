#!/usr/bin/env bash
set -euo pipefail

head_sha=${1:?Provide the reviewed commit}
body=${2:?Provide the PR body file}
[[ "$head_sha" =~ ^[0-9a-f]{40}$ && -f "$body" ]] || exit 1

for review in thermo-nuclear-code-quality-review thermo-nuclear-review; do
  line="- [x] $review $head_sha"
  if ! tr -d '\r' < "$body" | grep -Fx -- "$line" >/dev/null; then
    printf 'Missing current review. After completing it, include this line in the PR body:\n%s\n' "$line" >&2
    exit 1
  fi
done
