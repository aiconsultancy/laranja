#!/usr/bin/env bash
# Run from a reviewed Laranja release checkout. Compatible with macOS Bash 3.2.
set -euo pipefail
set +ax
umask 077
export LC_ALL=C
# Keep the provisioning credential out of child processes until verification.
unset operator_token
operator_token=${CLOUDFLARE_API_TOKEN:-}
unset CLOUDFLARE_API_TOKEN

if [[ ${1:-} == runner ]]; then
  shift
  exec /bin/bash "$(dirname "$0")/deploy/runner/install.sh" "$@"
fi

usage() {
  cat <<'HELP'
Usage: bash bootstrap.sh plan|install --account ID --host HOST --owner EMAIL
       bash bootstrap.sh runner ORIGIN CONTROLLER_HEADERS  (Linux systemd)

  plan     Check the inputs and release pin locally. No network or credentials.
  install  Verify the pinned CLI, inspect the target, install or resume, then
           verify the protected instance. Requires CLOUDFLARE_API_TOKEN.

Use the same checkout and inputs to retry. Existing installations are never
upgraded or reassigned by this command. See docs/bootstrap.md.
HELP
}
fail() { printf 'Laranja: %s\n' "$*" >&2; exit 1; }

action=${1:-}
case "$action" in
  -h|--help) usage; exit 0 ;;
  plan|install) shift ;;
  *) usage >&2; exit 2 ;;
esac
account='' host='' owner=''
while (( $# )); do
  [[ $# -ge 2 && -n ${2:-} ]] || fail 'missing option value'
  case "$1" in
    --account) [[ -z $account ]] || fail 'duplicate account'; account=$2 ;;
    --host) [[ -z $host ]] || fail 'duplicate host'; host=$2 ;;
    --owner) [[ -z $owner ]] || fail 'duplicate owner'; owner=$2 ;;
    *) fail 'unknown option' ;;
  esac
  shift 2
done
valid_domain() {
  local label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
  local domain="^$label(\\.$label)*\\.[a-z]{2,63}$"
  [[ ${#1} -le 253 && $1 =~ $domain ]]
}
[[ $account =~ ^[0-9a-f]{32}$ ]] || fail 'expected a 32-character Cloudflare account ID'
valid_domain "$host" || fail 'expected a lowercase DNS hostname without a scheme, port or path'
local_part=${owner%%@*}
[[ ${#owner} -le 254 && ${#local_part} -le 64 && $local_part =~ ^[a-z0-9][a-z0-9_+-]*([.][a-z0-9_+-]+)*$ &&
   $owner == *@* ]] || fail 'expected a single lowercase owner email address'
valid_domain "${owner#*@}" || fail 'expected a single lowercase owner email address'

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail 'use Linux, macOS or WSL' ;;
esac
case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) fail 'unsupported CPU architecture' ;;
esac
platform=$os-$arch
root=$(cd "$(dirname "$0")" && pwd)
version='' checksum=''
if [[ -f $root/bootstrap.lock ]]; then
  while read -r tag target digest extra || [[ -n $tag ]]; do
    case "$tag" in ''|'#'*) continue ;; esac
    [[ "$target" == "$platform" ]] || continue
    [[ -z "$version" && -z "$extra" && $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $digest =~ ^[0-9a-f]{64}$ ]] ||
      fail 'invalid or duplicate release pin'
    version=$tag
    checksum=$digest
  done <"$root/bootstrap.lock"
fi

if [[ $action == plan ]]; then
  printf 'Local plan only\nCloudflare account: %s\nHost: %s\nFirst owner: %s\n' "$account" "$host" "$owner"
  printf 'Release (%s): %s\n' "$platform" "${version:-unavailable (no pinned release)}"
  exit 0
fi
[[ -n $version ]] || fail "no pinned release for $platform in this checkout. Nothing was deployed."
[[ -n $operator_token ]] || fail 'set CLOUDFLARE_API_TOKEN in the operator environment'
for tool in curl jq; do command -v "$tool" >/dev/null || fail "missing dependency: $tool"; done
if command -v sha256sum >/dev/null; then hash=(sha256sum); else hash=(shasum -a 256); fi
command -v "${hash[0]}" >/dev/null || fail 'install sha256sum or shasum'

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' INT TERM HUP
cli=$stage/laranja
url=https://github.com/aiconsultancy/laranja/releases/download/$version/laranja-$platform
curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --max-time 300 "$url" >"$cli" || fail 'release download failed'
actual=$("${hash[@]}" "$cli")
[[ "${actual%% *}" == "$checksum" ]] || fail 'release checksum mismatch'
chmod 700 "$cli"

# The trusted release CLI embeds the control plane. Its inspect result binds
# install to the exact target and plan. Never pass the operator token as a flag.
target_args=(--account "$account" --host "$host" --owner "$owner" --version "$version" --json)
invoke() {
  local operation=$1
  shift
  CLOUDFLARE_API_TOKEN="$operator_token" "$cli" installation "$operation" "${target_args[@]}" "$@" >"$stage/$operation" 2>/dev/null ||
    fail "$operation failed. Check the target in Cloudflare before retrying with the same inputs."
}
read_result() {
  jq -ers --arg account "$account" --arg host "$host" --arg owner "$owner" --arg version "$version" \
    'select(length == 1) | .[0] |
     select(.account == $account and .host == $host and .owner == $owner and .version == $version) |
     '"$2" "$stage/$1" 2>/dev/null || fail "unexpected $1 result. Check the account, hostname, owner and version."
}

invoke inspect
state=$(read_result inspect '.state | select(. == "new" or . == "partial" or . == "installed")')
case "$state" in
  new|partial)
    plan=$(read_result inspect '.plan | select(type == "string" and test("\\A[A-Za-z0-9_]{1,128}\\z"))')
    invoke install --plan "$plan"
    ;;
  installed) printf 'Existing installation found. Verifying without changes.\n' ;;
esac

invoke verify
claim=$(read_result verify 'select(.healthy == true and .protected == true and .selfManaged == true) |
  .claim | select(. == "pending" or . == "claimed")')
printf 'Verified Laranja %s. Owner status: %s.\nSign in at https://%s/\n' "$version" "$claim" "$host"
