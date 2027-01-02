#!/usr/bin/env bash
set -euo pipefail

head_sha=${1:?Provide the reviewed commit}
body=${2:?Provide the PR body file}
[[ "$head_sha" =~ ^[0-9a-f]{40}$ && -f "$body" ]] || exit 1

declared() {
  local line="- [x] $1 $head_sha"
  if ! tr -d '\r' < "$body" | grep -Fx -- "$line" >/dev/null; then
    printf 'Missing current review. After completing it, include this line in the PR body:\n%s\n' "$line" >&2
    exit 1
  fi
}
declared thermo-nuclear-code-quality-review
declared thermo-nuclear-review

# Compare the actual candidate, never a self-selected risk label.
base=${3:?Provide the trusted base}
candidate=${4:?Provide the candidate}
changed=$(git diff --name-only --no-renames "$base" "$candidate" -- . ':(exclude,glob)docs/**/*.md' ':(exclude)README.md')
if [[ -z "$changed" ]]; then
  policy=$(git diff --name-only --no-renames "$base" "$candidate" -- docs/quality.md)
  [[ -n "$policy" ]] || exit 0
fi
declared thermo-nuclear-test-review
required=(claude-opus-5-6 gpt-6.2-sol)
references=" "
for role in "${required[@]}"; do
  pattern=${role//./[.]}
  if ! row=$(tr -d '\r' < "$body" | grep -Ex -- "- \[x\] defect-review $pattern xhigh $head_sha (approved|approved-with-observations) [A-Za-z0-9][A-Za-z0-9._/-]{2,119}"); then
    echo "Missing passing defect review for $role on $head_sha with evidence reference" >&2
    exit 1
  fi
  ref=${row##* }
  if [[ "$row" = *$'\n'* || "$ref" = REF_* || "$references" = *" $ref "* ]]; then
    echo "Provide one distinct evidence ID per role" >&2
    exit 1
  fi
  references+="$ref "
done
