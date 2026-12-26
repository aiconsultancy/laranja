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
mkdir -p docs
touch docs/quality.md
git add docs/quality.md
git commit -qm policy
reject "$sha"
git rm -q docs/quality.md
touch example.ts
git add example.ts
git commit -qm implementation
reject "$sha"
echo "- [x] defect-review claude-opus-5-6 xhigh $sha approved ref-a" >>body
reject "$sha"
cp body previous
echo "- [x] defect-review gpt-6.2-sol xhigh $sha approved ref-a" >>body
reject "$sha"
mv previous body
echo "- [x] defect-review gpt-6.2-sol xhigh $sha approved ref-b" >>body
verify "$sha"
cp body valid
sed 's/claude-opus-5-6/claude-opus-5-5/' valid >body
reject "$sha"
sed 's/claude-opus-5-6 xhigh/claude-opus-5-6 high/' valid >body
reject "$sha"
sed 's/6[.]2/6X2/' valid >body
reject "$sha"
cat valid valid >body
reject "$sha"
sed 's/ approved / approved-with-observations /' valid >body
verify "$sha"
if bash "$root/scripts/verify-reviews.sh" "$sha" body unknown-base HEAD 2>/dev/null; then exit 1;fi
sed 's/sol xhigh/sol high/' valid >body
reject "$sha"
mv valid body
mkdir -p .github/workflows
touch .github/workflows/quality.yml
git add .github
git commit -qm critical
verify "$sha"
workflow="$root/.github/workflows/quality.yml"
grep -Fxq '    branches: [main]' "$workflow"
grep -Fxq '    types: [opened, synchronize, reopened]' "$workflow"
grep -Fxq '    name: Laranja quality' "$workflow"
if grep -qw edited "$workflow"; then exit 1; fi
grep -q '^    concurrency:' "$workflow"
grep -q '^    types: .*edited' "$root/.github/workflows/reviews.yml"
echo 'Review declarations and isolated quality triggers passed.'
