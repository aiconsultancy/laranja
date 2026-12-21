#!/usr/bin/env bash
# Run upstream Subspace Capn without adding Python to Laranja's build.
set -euo pipefail
revision=0033352f46229f5a6ea7c49d8b0b4b053df52e64
base="https://raw.githubusercontent.com/aiconsultancy/subspace/$revision"
for tool in uv curl; do
  command -v "$tool" >/dev/null || { echo "Install $tool to render Capn cards." >&2; exit 1; }
done
if command -v sha256sum >/dev/null; then
  checksum=(sha256sum)
else
  checksum=(shasum -a 256)
fi
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
fetch_verified() {
  local file="$work/$1"
  mkdir -p "$(dirname "$file")"
  curl --proto '=https' --fail --silent --show-error --max-time 60 "$base/$1" -o "$file"
  [[ "$("${checksum[@]}" <"$file" | cut -d ' ' -f1)" == "$2" ]] || { echo "Digest mismatch for $1" >&2; exit 1; }
}
fonts=subspace-desktop/products/subspace/assets/fonts
fetch_verified tools/capn/capn.py a4b9bd468270df47e40609a00af0aee2c65c137c21b0281e08d1c6f500bee0fd
fetch_verified "$fonts/Inter-Regular.ttf" 40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82
fetch_verified "$fonts/Inter-SemiBold.ttf" 78a843fade9d4612a5567302fb595b56976eb5fcebf4fea5a5912d638bafcde3
uv run --no-project "$work/tools/capn/capn.py" "$@"
