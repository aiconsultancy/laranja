#!/usr/bin/env bash
set -euo pipefail

body=${1:?Usage: bun run prepr /path/to/pr-body.md}
[[ -z "$(git status --porcelain)" ]] || { echo "Commit the reviewed changes first." >&2; exit 1; }
head_sha=$(git rev-parse HEAD)
bash scripts/verify-reviews.sh "$head_sha" "$body"
bun run check
[[ "$(git rev-parse HEAD)" == "$head_sha" && -z "$(git status --porcelain)" ]] || {
  echo "The reviewed tree changed. Review the final commit again." >&2
  exit 1
}
echo "Quality checks passed. Both review declarations match $head_sha."
