#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
cd "$sandbox"
git init -q
git config user.name Fixture
git config user.email fixture@example.invalid
touch README.md
git add README.md
git commit -qm base
base=$(git rev-parse HEAD)
sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
verify() { bash "$root/scripts/verify-reviews.sh" "$1" body "$base" HEAD; }
reject() { if verify "$1" 2>/dev/null; then echo 'Incomplete evidence accepted' >&2; exit 1; fi; }
echo "- [x] thermo-nuclear-review $sha" >body
reject "$sha"
echo "- [x] thermo-nuclear-code-quality-review $sha" >>body
echo text >> README.md
git commit -qam docs
verify "$sha"
reject bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
touch example.ts
git add example.ts
git commit -qm implementation
reject "$sha"
echo "- [x] defect-review claude-opus-5-5 xhigh $sha approved ref-a" >>body
reject "$sha"
cp body previous
echo "- [x] defect-review gpt-6.2-sol xhigh $sha approved ref-a" >>body
reject "$sha"
mv previous body
echo "- [x] defect-review gpt-6.2-sol xhigh $sha approved ref-b" >>body
verify "$sha"
cp body valid
sed 's/sol xhigh/sol high/' valid >body
reject "$sha"
mv valid body
mkdir -p .github/workflows
touch .github/workflows/quality.yml
git add .github
git commit -qm critical
verify "$sha"
workflow="$root/.github/workflows/quality.yml"
grep -Fq 'types: [opened, synchronize, reopened, edited]' "$workflow"
grep -Fq "    if: github.event.action != 'edited' || github.event.changes.base != null" "$workflow"
grep -Fq "&& 'Metadata edit' || 'Laranja quality'" "$workflow"
grep -q '^    concurrency:' "$workflow"
echo 'Review declarations and base edit triggers passed.'
