#!/usr/bin/env bash
# Exercise the release boundary offline. Never contact GitHub or Cloudflare.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
cd "$sandbox"
cp "$root/bootstrap.sh" .
mkdir bin
export FIXTURE="$sandbox" PATH="$sandbox/bin:$PATH"
export CLOUDFLARE_API_TOKEN=synthetic-secret
export MODE=new
account=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
args=(--account "$account" --host deploy.example.org --owner owner@example.org)

cat >bin/curl <<'SH'
#!/usr/bin/env bash
set -eu
[[ -z ${CLOUDFLARE_API_TOKEN:-} && -z ${operator_token:-} && $* != *synthetic-secret* ]] || exit 1
[[ $* == *https://github.com/aiconsultancy/laranja/releases/download/v1.2.3/laranja-* ]] || exit 1
echo download >>"$FIXTURE/events"
[[ "$MODE" != offline ]] || exit 1
cat "$FIXTURE/release"
SH
cat >release <<'SH'
#!/usr/bin/env bash
set -eu
[[ $1 == installation && $* != *synthetic-secret* ]] || exit 1
[[ "$CLOUDFLARE_API_TOKEN" == synthetic-secret ]] || exit 1
[[ "$*" == *"--account aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --host deploy.example.org"* ]] || exit 1
echo "$2" >>"$FIXTURE/events"
case "$2" in
  inspect)
    case "$MODE" in
      foreign) echo '{"state":"conflict"}'; exit ;;
      invalid) echo 'not json'; exit ;;
      multiple) echo '{}';;
    esac
    state=new
    user=owner@example.org
    plan=plan_123
    [[ "$MODE" != wrong-owner ]] || user=other@example.org
    [[ "$MODE" != bad-plan ]] || plan=--invalid
    case "$MODE" in
      resume) state=partial ;;
      ready|managed|wrong-version|bad-health) state=installed ;;
    esac
    echo "{\"state\":\"$state\",\"plan\":\"$plan\",\"owner\":\"$user\",\"account\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"host\":\"deploy.example.org\",\"version\":\"v1.2.3\"}"
    ;;
  install)
    [[ "$*" == *"--plan plan_123"* && "$*" == *"--owner owner@example.org"* ]] || exit 1
    [[ "$MODE" != interrupted ]] || { echo synthetic-secret >&2; exit 1; }
    ;;
  verify)
    owner=pending
    version=v1.2.3
    healthy=true
    protected=true
    registered=true
    host=deploy.example.org
    [[ "$MODE" != managed ]] || owner=claimed
    [[ "$MODE" != wrong-version ]] || version=v9.9.9
    [[ "$MODE" != bad-health ]] || healthy=false
    [[ "$MODE" != bypass ]] || protected=false
    [[ "$MODE" != missing-project ]] || registered=false
    [[ "$MODE" != redirect ]] || host=other.example.org
    echo "{\"host\":\"$host\",\"account\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"version\":\"$version\",\"owner\":\"owner@example.org\",\"claim\":\"$owner\",\"healthy\":$healthy,\"protected\":$protected,\"selfManaged\":$registered}"
    ;;
  *) exit 2 ;;
esac
SH
chmod +x bin/curl
if command -v sha256sum >/dev/null; then digest=$(sha256sum release); else digest=$(shasum -a 256 release); fi
digest=${digest%% *}
pin() {
  : >bootstrap.lock
  for platform in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
    echo "v1.2.3 $platform $1" >>bootstrap.lock
  done
}
run() {
  local expected=$1 events=$2 result=fail
  shift 2
  : >events
  "$BASH" ./bootstrap.sh "$@" >out 2>&1 && result=ok
  if [[ "$expected" != "$result" || "$(paste -sd ' ' events)" != "$events" ]] || grep -q synthetic-secret out; then
    echo "Unexpected result for $MODE ($result, expected $expected)" >&2
    cat events >&2
    exit 1
  fi
  if [[ $expected == fail ]] && grep -q 'Sign in' out; then exit 1; fi
}
run ok '' --help
run ok '' plan "${args[@]}"
run fail '' install "${args[@]}"
grep -q 'no pinned release' out
pin "$digest"
run fail '' install "${args[@]}" --host other.example.org
run fail '' install --host 'host.example.org/other' --owner owner@example.org --account "$account"
run fail '' install --host deploy.example.org --owner '*' --account "$account"
run fail '' install --host deploy.example.org --owner owner@example.org --account bogus
run fail '' install "${args[@]}" --extra
cp bootstrap.lock pins
cat pins >>bootstrap.lock
run fail '' install "${args[@]}"
pin "$digest"
CLOUDFLARE_API_TOKEN='' run fail '' install "${args[@]}"
run ok '' plan "${args[@]}"
grep -q v1.2.3 out
pin aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
run fail download install "${args[@]}"
pin "$digest"
MODE=offline run fail download install "${args[@]}"
for MODE in foreign invalid multiple wrong-owner bad-plan; do run fail 'download inspect' install "${args[@]}"; done
MODE=interrupted run fail 'download inspect install' install "${args[@]}"
for MODE in bypass missing-project redirect; do run fail 'download inspect install verify' install "${args[@]}"; done
for MODE in wrong-version bad-health; do run fail 'download inspect verify' install "${args[@]}"; done
for MODE in new resume; do
  run ok 'download inspect install verify' install "${args[@]}"
  grep -q 'Sign in.*https://deploy.example.org' out
done
for MODE in ready managed; do run ok 'download inspect verify' install "${args[@]}"; done
grep -q 'claimed' out
echo 'Bootstrap checks passed (offline synthetic release).'

# Keep regression checks outside the byte-pinned dependency manifest.
(cd "$root" && bash scripts/test-runner.sh)
