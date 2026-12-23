#!/bin/bash
# Linux, synthetic host only. No privileges, network, real systemd or credentials.
set -euo pipefail
[[ $(uname -s) == Linux ]] || { echo "Runner fixture runs on Linux CI"; exit 0; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export FIXTURE=$tmp
# Expand the fixture variables only inside the generated copy.
# shellcheck disable=SC2016
sed -e 's|^cd /etc/laranja-runner|cd "$FIXTURE"|' \
    -e 's|^live=.*|live="$FIXTURE/live"|' \
    -e 's|^export PATH=.*|export PATH="$FIXTURE/bin:$PATH"|' \
    -e 's|"/proc/$pid/exe"|"$live"|' \
    -e 's|/var/lib/laranja/.laranja-self-v1/|$FIXTURE/|' \
    deploy/runner/supervisor.sh >"$tmp/update"
cd "$tmp"
mkdir bin
cat >bin/curl <<'SH'
#!/bin/bash
set -eu
[[ ! -e offline ]] || exit 1
case "$*" in
 *--data-binary*) jq 'del(.action)+{phase:"staged"}' offer >server;;
 *--data*expire*) jq ' .phase="failed"' server >reply; mv reply server;;
 *--data*) jq --arg phase "$(cat "$(jq -r .id offer).result")" '.phase=$phase' server >reply; mv reply server;;
esac
cat server
SH
cat >bin/journalctl <<'SH'
#!/bin/bash
printf '%s\n' '{"MESSAGE":null}' '{"MESSAGE":[1,2]}' '{"MESSAGE":"42"}' '{"MESSAGE":"other"}'
if [[ -f offline ]]; then exit 1;fi
if [[ -f unhealthy ]] && cmp -s live next.cli; then
 echo '{"MESSAGE":"Preview lifecycle failed (remote)"}'
else
 jq -cn --arg head "$(jq -r .head offer)" 'now as $t|[31,0][]|{MESSAGE:({status:"ready",head:$head,expires:(($t+1000)*1000)}|tojson),__REALTIME_TIMESTAMP:(($t-.)*1000000)}'
fi
SH
cat >bin/systemctl <<'SH'
#!/bin/bash
case "$*" in
 *MainPID*) echo 42;;
 *InvocationID*) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;;
 start*) echo start >>starts;;
esac
SH
printf '#!/bin/bash\nshift 3; exec "$@"\n' >bin/runuser
printf '#!/bin/bash\nexit 0\n' >bin/sleep
cp bin/sleep bin/systemd-run
chmod +x bin/*
echo https://test.example.org >origin
echo null >server
echo old >live
echo new >new
sha(){ sha256sum "$1"|cut -d' ' -f1; }
old=$(sha live)
new=$(sha new)
cp new "$new.cli"
case $(uname -m) in aarch64) arch=arm64;; *) arch=x64;; esac
jq -cn --arg cli "$new" --arg arch "$arch" '("a"*40) as $head|{next:"v",manifest:{head:$head,cliDigest:$cli,arch:$arch,os:"linux",fingerprint:"f",moduleDigest:"m"},lease:{digest:"m",fingerprint:"f",head:$head,phase:"ready",branch:"main",expires:((now+3600)*1000|floor)}}' >plan
jq -cn --arg pin "$(sha plan)" '{action:"promoted",approval:$pin,version:"v"}' >receipt
stage(){ bash update stage "$PWD/plan" "$(sha plan)" "$PWD/receipt" "$old"; }
request(){
 stage
 bash update poll
 jq '.phase="requested" | .requestedBy="user:example"' server >request
 mv request server
}
cp plan unapproved
echo " " >>unapproved
if bash update stage "$PWD/unapproved" "$(sha plan)" "$PWD/receipt" "$old"; then exit 1;fi
echo bad >"$new.cli"
if stage;then exit 1;fi
cp new "$new.cli"
request
jq '.expires=1' offer >past
mv past offer
bash update poll
bash update poll
[[ $(jq -r .phase server) == failed && ! -f starts ]]
jq -e '.phase=="failed" and .requestedBy=="user:example"' "$(jq -r .id server).report" >/dev/null
request
touch unhealthy
if bash update poll; then exit 1;fi
[[ -e pending ]]
touch offline
if bash update poll; then exit 1;fi
[[ $(sha live) == "$old" && $(cat "$(jq -r .id offer).result") == restored ]]
rm offline unhealthy
cp offer saved
bash update poll
[[ $(jq -r .phase server) == restored ]]
# Replaying interrupted archival cannot restart the runner.
cp saved offer
bash update poll
[[ ! -e offer ]]
request
bash update poll
bash update poll
bash update poll
[[ $(sha live) == "$new" && $(jq -r .phase server) == activated && $(wc -l <starts) == 3 ]]
jq -e '.phase=="activated" and .requestedBy=="user:example"' "$(jq -r .id server).report" >/dev/null
echo 'Runner update and offline recovery passed'
