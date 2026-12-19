#!/usr/bin/env bash
# Install the two original skill directories locally at a reviewed revision.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
revision=59f9936bfa2b2ca863586ec172338d603bbca562
for name in effect-af effect-af-code-quality-review; do
  if [[ -e .agents/skills/$name || -L .agents/skills/$name ]]; then
    echo "$name already exists. No files replaced." >&2
    exit 1
  fi
done
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
while read -r hash file; do
  mkdir -p "$stage/$(dirname "$file")"
  curl -fsSL "https://raw.githubusercontent.com/withakay/agent-skills/$revision/$file" -o "$stage/$file"
  [[ "$(git hash-object "$stage/$file")" == "$hash" ]] || { echo "Unexpected content in $file" >&2; exit 1; }
done <<'FILES'
b7951272e0d5c3e29c2546b7a190d3260c1671fd	skills/effect-af-code-quality-review/SKILL.md
682f3bc16eb349d21da8e1a187812362834fc68a	skills/effect-af-code-quality-review/agents/openai.yaml
afa08f599ad4d8d3b7202ae6a3fceec644842af4	skills/effect-af-code-quality-review/references/alchemy-toolchain-rules.md
09feb4bf6f1cda59ed6b01c31e6c86125f9e3940	skills/effect-af/SKILL.md
d7c5000b53ac7e3b4b852051360b0c03af26bd02	skills/effect-af/agents/openai.yaml
4af23e349de7e50332714da0144ec4a6985af059	skills/effect-af/references/effect-v4-patterns.md
FILES
mkdir -p .agents/skills
mv "$stage"/skills/* .agents/skills/
