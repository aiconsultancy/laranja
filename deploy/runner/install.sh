#!/bin/bash
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $# == 2 && $1 =~ ^https://[a-z0-9][a-z0-9.-]+[.][a-z]+$ && $EUID == 0 ]] || {
  echo 'Usage as root: bash bootstrap.sh runner https://deploy.example.org /path/to/controller.headers' >&2
  exit 2
}
for command in systemctl systemd-run runuser journalctl curl jq flock sha256sum sync; do command -v "$command" >/dev/null; done
[[ $(systemctl show -p User --value laranja-preview.service) == laranja ]]
[[ $(stat -c %u:%a /opt/laranja /opt/laranja/bin /opt/laranja/bin/laranja) == $'0:755\n0:755\n0:755' ]]
[[ ! -L /opt/laranja/bin/laranja && ! -L /opt/laranja/bin && ! -L /opt/laranja ]]
systemctl is-active --quiet laranja-preview
[[ -f /etc/laranja/publisher.cred ]]
state=/etc/laranja-runner
install -d -m700 "$state"
exec 9>"$state/lock"
flock -n 9
[[ ! -e $state/pending && ! -e $state/offer ]]
install -m600 -- "$2" "$state/headers"
echo "$1" >"$state/origin"
install -m755 "$(dirname "$0")/probe.sh" /usr/local/sbin/laranja-runner-probe
install -m700 "$(dirname "$0")/supervisor.sh" /usr/local/sbin/laranja-runner
cat >/etc/systemd/system/laranja-runner.service <<'UNIT'
[Unit]
Description=Laranja approved runner update
After=network-online.target
[Service]
Type=oneshot
TimeoutStartSec=750
ExecStart=/usr/local/sbin/laranja-runner poll
Restart=no
UMask=0077
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/etc/laranja-runner /opt/laranja/bin
NoNewPrivileges=yes
ProtectHome=true
UNIT
cat >/etc/systemd/system/laranja-runner.timer <<'UNIT'
[Unit]
Description=Poll for Laranja runner requests and recover interrupted updates
[Timer]
OnBootSec=45
OnUnitInactiveSec=30
AccuracySec=1
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
flock -u 9
systemctl enable --now laranja-runner.timer
