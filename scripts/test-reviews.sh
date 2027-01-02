#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
cd "$sandbox"
git init -q
git config user.name Fixture
git config user.email fixture@example.invalid

sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
cat >valid <<BODY
- [x] thermo-nuclear-code-quality-review $sha
- [x] thermo-nuclear-review $sha
- [x] thermo-nuclear-test-review $sha
- [x] defect-review claude-opus-5-6 xhigh $sha approved ref-a
- [x] defect-review gpt-6.2-sol xhigh $sha approved-with-observations ref-b
BODY
head -2 valid >two
commit() { mkdir -p "$(dirname "$1")"; echo text >>"$1"; git add "$1"; git commit -qm "$1"; }
accept() { bash "$root/scripts/verify-reviews.sh" "${2:-$sha}" "$1" "${3:-$base}" HEAD; }
reject() { if accept "$@" 2>/dev/null; then echo "Accepted: $*" >&2; cat "$1" >&2; exit 1; fi; }

commit README.md
base=$(git rev-parse HEAD)
commit README.md
commit docs/guide.md
accept two
reject two bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
commit docs/quality.md
reject two
git reset -q --hard "$base"
commit AGENTS.md
accept valid
sed $'s/$/\r/' valid >body
accept body
reject valid "$sha" unknown-base
for line in 1 2 3 4 5; do sed "${line}d" valid >body; reject body; done
for edit in 1s/x]/_]/ 4s/x]/_]/ 4s/approved/blocked/ s/opus-5-6/opus-5-5/ s/xhigh/high/ s/ref-b/ref-a/ s/ref-b/REF_B/ /defect/s/aaa/bbb/; do
  sed "$edit" valid >body
  reject body
done
sed '4{p;s/ref-a/ref-c/;}' valid >body
reject body
echo 'Review declarations passed.'
