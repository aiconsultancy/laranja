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
cat >five <<BODY
- [x] thermo-nuclear-code-quality-review $sha
- [x] thermo-nuclear-review $sha
- [x] thermo-nuclear-test-review $sha
- [x] defect-review-1 $sha
- [x] defect-review-2 $sha
BODY
head -2 five >two
commit() { mkdir -p "$(dirname "$1")"; echo text >>"$1"; git add "$1"; git commit -qm "$1"; }
accept() { bash "$root/scripts/verify-reviews.sh" "$sha" "$1" "$base" HEAD; }
reject() { if accept "$1" 2>/dev/null; then echo "Accepted:" >&2; cat "$1" >&2; exit 1; fi; }

commit README.md
base=$(git rev-parse HEAD)
commit README.md
commit docs/guide.md
accept two
for line in 1 2; do sed "${line}d" two >body; reject body; done
commit docs/quality.md
reject two
git reset -q --hard "$base"
commit AGENTS.md
accept five
sed $'s/$/\r/' five >body
accept body
# Each line missing, unticked, for another commit, then with a verdict added.
for line in 1 2 3 4 5; do
  for edit in d 's/x]/_]/' s/aaa/bbb/ 's/$/ blocked/'; do
    sed "$line$edit" five >body
    reject body
  done
done
echo 'Review declarations passed.'
