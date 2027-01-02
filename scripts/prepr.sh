#!/usr/bin/env bash
set -euo pipefail

body=${1:?Usage: bun run prepr /path/to/pr-body.md}
[[ -z "$(git status --porcelain)" ]] || { echo "Commit the reviewed changes first." >&2; exit 1; }
head_sha=$(git rev-parse HEAD)
base=$(git merge-base "${BASE_REF:-origin/main}" HEAD)
# Apply the target branch's rules, as GitHub does.
git show "${BASE_REF:-origin/main}:scripts/verify-reviews.sh" | bash -s -- "$head_sha" "$body" "$base" HEAD
git diff --check "${BASE_REF:-origin/main}...HEAD"
[[ "$(git rev-parse HEAD)" == "$head_sha" && -z "$(git status --porcelain)" ]] || {
  echo "The reviewed tree changed. Review the final commit again." >&2
  exit 1
}
echo "Preflight passed. The review declarations match $head_sha."
