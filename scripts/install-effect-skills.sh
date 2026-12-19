#!/usr/bin/env bash
# Install the two marketplace skill directories locally at a reviewed revision.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
revision=afb30320aeca6a7c72d8b81a82aaa8edd1148c6e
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
  curl -fsSL "https://raw.githubusercontent.com/aiconsultancy/skills-marketplace/$revision/plugins/effect-af/$file" -o "$stage/$file"
  [[ "$(git hash-object "$stage/$file")" == "$hash" ]] || { echo "Unexpected content in $file" >&2; exit 1; }
done <<'FILES'
6e5563d66c5ebdc504ec45116bc04f81de6fb3af	LICENSE
2cee06a1db2b5ce407d1e7626eb3bda2f6714097	skills/effect-af-code-quality-review/SKILL.md
682f3bc16eb349d21da8e1a187812362834fc68a	skills/effect-af-code-quality-review/agents/openai.yaml
ca161e923675018cae4e54ad1c9987ecdc70f3a9	skills/effect-af-code-quality-review/references/alchemy-toolchain-rules.md
09feb4bf6f1cda59ed6b01c31e6c86125f9e3940	skills/effect-af/SKILL.md
d7c5000b53ac7e3b4b852051360b0c03af26bd02	skills/effect-af/agents/openai.yaml
6640767c22b8aa8f9e26975e2a06671d6efcbb60	skills/effect-af/references/effect-v4-patterns.md
FILES
for name in effect-af effect-af-code-quality-review; do
  cp "$stage/LICENSE" "$stage/skills/$name/"
done
mkdir -p .agents/skills
mv "$stage"/skills/* .agents/skills/
