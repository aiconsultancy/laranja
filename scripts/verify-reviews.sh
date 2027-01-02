#!/usr/bin/env bash
set -euo pipefail

head_sha=${1:?Provide the reviewed commit}
body=${2:?Provide the PR body file}
base=${3:?Provide the trusted base}
candidate=${4:?Provide the candidate}
[[ "$head_sha" =~ ^[0-9a-f]{40}$ && -f "$body" ]] || exit 1

required=(thermo-nuclear-code-quality-review thermo-nuclear-review)
# Decide from the files that changed, not from what the PR says.
changed=$(git diff --name-only --no-renames "$base" "$candidate" -- . ':(exclude,glob)docs/**/*.md' ':(exclude)README.md')
policy=$(git diff --name-only --no-renames "$base" "$candidate" -- docs/quality.md)
if [[ -n "$changed$policy" ]]; then
  required+=(thermo-nuclear-test-review defect-review-1 defect-review-2)
fi

for review in "${required[@]}"; do
  line="- [x] $review $head_sha"
  if ! tr -d '\r' < "$body" | grep -Fx -- "$line" >/dev/null; then
    printf 'Missing current review. After completing it, include this line in the PR body:\n%s\n' "$line" >&2
    exit 1
  fi
done
