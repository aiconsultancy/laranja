#!/bin/bash
# Fixed paths and service. Only local root can stage executable bytes.
set -Eeuo pipefail
trap 'echo "Runner update stopped at line $LINENO" >&2' ERR
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd /etc/laranja-runner
exec 9>lock
flock -n 9
live=/opt/laranja/bin/laranja
unit=laranja-preview.service

hash() { sha256sum "$1" | cut -d' ' -f1; }
api() {
  curl -q --silent --show-error --fail --max-time 15 --max-filesize 16384 --proto '=https' \
    --header @headers --header 'Content-Type: application/json' --header 'X-Laranja-Command: 1' \
    "$@" "$(<origin)/p/runner"
}
persist() {
  printf '%s\n' "$2" >writing
  sync writing
  mv -f writing "$1"
  sync -f .
}
stage() {
  [[ $# == 4 && $2 =~ ^[a-f0-9]{64}$ && $4 =~ ^[a-f0-9]{64}$ && ! -e pending && ! -e offer ]]
  # Arguments are absolute paths to the promoted plan and receipt, plus independently verified digests.
  [[ $1 == /* && $3 == /* && -f $1 && -f $3 ]]
  head -c 1048577 -- "$1" >plan.snapshot
  head -c 1048577 -- "$3" >receipt.snapshot
  [[ $(stat -c %s plan.snapshot) -le 1048576 && $(stat -c %s receipt.snapshot) -le 1048576 ]]
  jq -se 'length==1' plan.snapshot >/dev/null
  jq -se 'length==1' receipt.snapshot >/dev/null
  [[ $(hash plan.snapshot) == "$2" && $(hash "$live") == "$4" ]]
  jq -e --arg pin "$2" --slurpfile plan plan.snapshot '
    .action=="promoted" and .approval==$pin and .version==$plan[0].next and
    ($plan[0] | .lease.phase=="ready" and .lease.branch=="main" and
      .lease.head==.manifest.head and .lease.digest==.manifest.moduleDigest and
      .lease.fingerprint==.manifest.fingerprint and .manifest.os=="linux")
  ' receipt.snapshot >/dev/null
  case $(uname -m) in aarch64) arch=arm64;; x86_64) arch=x64;; *) exit 1;; esac
  jq -e --arg arch "$arch" '.manifest.arch==$arch' plan.snapshot >/dev/null
  candidate=$(jq -er .manifest.cliDigest plan.snapshot)
  [[ $candidate =~ ^[a-f0-9]{64}$ && $candidate != "$4" ]]
  runuser -u laranja -- head -c 134217729 "/var/lib/laranja/.laranja-self-v1/$candidate.cli" >next.cli
  [[ $(stat -c %s next.cli) -le 134217728 && $(hash next.cli) == "$candidate" ]]
  cp "$live" previous
  [[ $(hash previous) == "$4" ]]
  id=$(tr -d '-' </proc/sys/kernel/random/uuid)
  jq -ce --arg id "$id" --arg old "$4" '
    select(.lease.expires > (now+600)*1000) |
    {action:"stage",id:$id,current:$old,candidate:.manifest.cliDigest,head:.manifest.head,
     expires:([.lease.expires,((now+3600)*1000|floor)]|min)}' plan.snapshot >stage.json
  persist offer "$(<stage.json)"
  echo "Staged $id locally. The timer publishes it on the next poll."
}
probe() {
  systemd-run --quiet --pipe --collect --wait -p User=laranja \
    -p LoadCredentialEncrypted=publisher:/etc/laranja/publisher.cred \
    -p ProtectSystem=strict -p NoNewPrivileges=yes -p RuntimeMaxSec=35 \
    /usr/local/sbin/laranja-runner-probe "$(<origin)" "$head"
}
activate() {
  [[ $(hash "$1") == "$2" ]]
  install -m755 "$1" "$live.next"
  sync "$live.next"
  systemctl stop "$unit"
  mv -f "$live.next" "$live"
  sync -f "$live"
  systemctl start "$unit"
}
running() {
  sleep 2
  pid=$(systemctl show "$unit" -p MainPID --value)
  invocation=$(systemctl show "$unit" -p InvocationID --value)
  [[ $pid =~ ^[1-9][0-9]*$ && $invocation =~ ^[a-f0-9]{32}$ && $(hash "/proc/$pid/exe") == "$1" ]]
  systemctl is-active --quiet "$unit"
  [[ $(systemctl show "$unit" -p MainPID --value) == "$pid" && $(hash "$live") == "$1" ]]
}
healthy() {
  local until_tick
  until_tick=$((SECONDS+95))
  running "$1"
  while ((SECONDS < until_tick)); do
    systemctl is-active --quiet "$unit"
    [[ $(systemctl show "$unit" -p InvocationID --value) == "$invocation" ]]
    journalctl -q --no-pager --since "100 seconds ago" -n512 -o json "_SYSTEMD_INVOCATION_ID=$invocation" "_PID=$pid" >ticks
    if jq -es --arg head "$head" --argjson count "$2" '
      if any(.[]; .MESSAGE|strings|startswith("Preview lifecycle failed")) then error("poll failed")
      else [.[] | select(.MESSAGE|strings|fromjson?|objects| .status=="ready" and .head==$head and (.expires|numbers)>now*1000)
        | .__REALTIME_TIMESTAMP|tonumber] |
        length >= $count and last > (now-45)*1000000 and last-first >= ($count-1)*29000000 end' ticks >/dev/null
    then
      [[ $(systemctl show "$unit" -p MainPID --value) == "$pid" && $(hash "$live") == "$1" ]]
      return
    else
      [[ $? == 1 ]]
    fi
    sleep 2
  done
  return 1
}
finish() {
  persist "$id.result" "$1"
  rm -f pending
  sync -f .
}
poll() {
  [[ -f offer ]] || return 0
  id=$(jq -er .id offer)
  old=$(jq -er .current offer)
  candidate=$(jq -er .candidate offer)
  head=$(jq -er .head offer)
  if [[ -e pending && -e "$id.result" ]]; then rm pending; fi
  if [[ -e pending ]]; then
    # Recovery never depends on the network or on the replacement executable.
    [[ $(hash "$live") == "$candidate" || $(hash "$live") == "$old" ]]
    if [[ $(hash "$live") != "$old" ]] || ! systemctl is-active --quiet "$unit"; then activate previous "$old"; fi
    running "$old"
    finish restored
  fi
  api >remote
  if [[ -e "$id.result" ]]; then
    if jq -e --arg id "$id" '.id==$id and .phase=="requested"' remote >/dev/null; then
      api --data "$(jq -cn --arg id "$id" --arg action "$(<"$id.result")" '{id:$id,action:$action}')" >remote
    fi
    jq -e --arg id "$id" --arg phase "$(<"$id.result")" '.id==$id and .phase==$phase' remote >/dev/null
    persist "$id.report" "$(<remote)"
    mv offer "$id.json"
    sync -f .
    return
  fi
  if jq -e '.expires<=now*1000' offer >/dev/null; then
    if jq -e --arg id "$id" '.id==$id and (.phase=="staged" or .phase=="requested")' remote >/dev/null; then
      api --data "$(jq -cn --arg id "$id" '{id:$id,action:"expire"}')" >remote
      jq -e --arg id "$id" '.id==$id and (.phase=="expired" or .phase=="failed")' remote >/dev/null
    fi
    if jq -e --arg id "$id" '.id==$id and (.phase=="expired" or .phase=="failed")' remote >/dev/null; then
      persist "$id.report" "$(<remote)"
    fi
    mv offer "$id.expired"
    sync -f .
    return
  fi
  if ! jq -e --arg id "$id" '.id==$id' remote >/dev/null; then
    api --data-binary @offer >/dev/null
    return
  fi
  jq -e --slurpfile localOffer offer 'del(.phase,.requestedBy)==($localOffer[0]|del(.action))' remote >/dev/null
  [[ $(jq -er .phase remote) == requested ]] || return 0
  probe
  healthy "$old" 1
  jq -e '.expires>now*1000' offer >/dev/null
  persist pending "$id"
  activate next.cli "$candidate"
  probe
  healthy "$candidate" 2
  finish activated
}
case ${1:-} in
  stage) shift; stage "$@";;
  poll) poll;;
  *) echo 'Usage: laranja-runner stage PLAN_PATH PLAN_SHA RECEIPT_PATH CURRENT_CLI_SHA' >&2; exit 2;;
esac
