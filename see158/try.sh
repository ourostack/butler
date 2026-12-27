#!/bin/bash
# try.sh <how> <version> <from, for an update> <seconds he lives>
set -uo pipefail
HOW=$1 V=$2 FROM=$3 LIVE=$4 HERE=$(cd "$(dirname "$0")" && pwd); S=$HERE/../see138
state() { docker inspect ouro-butler --format '{{.Config.Image}} {{.State.Status}}/{{.State.Health.Status}} restarts={{.RestartCount}}' 2>&1; }
kills() { grep -c ended /srv/see/out/killer.txt 2>/dev/null || true; }
said() { grep -aqE "$1" /srv/install.txt && echo yes || echo no; }
mkdir -p /srv/see/out
case $HOW in
  record) CRASH=1 bash "$S/house.sh" "$V" ;;
  killed) setsid nohup bash "$HERE/killer.sh" "$LIVE" "$V" > /srv/see/out/killer.txt 2>&1 < /dev/null & sleep 1; bash "$S/house.sh" "$V" ;;
  plain) bash "$S/house.sh" "$V" && bash "$S/fresh.sh" "$V" plain ;;
  update*) bash "$S/house.sh" "$FROM" || { echo "VERDICT the first install failed, so this says nothing"; exit 1; } ;;
esac
. /srv/see/run.sh
case $HOW in update*)
  if [ "$HOW" = update-killed ]; then setsid nohup bash "$HERE/killer.sh" "$LIVE" "$V" > /srv/see/out/killer.txt 2>&1 < /dev/null & fi
  env "PATH=/srv/shims:/usr/local/bin:$PATH" script -qfec "bash /tmp/ouro-butler-install.sh --update --version 0.2.0-alpha.$V" /dev/null 2>&1 | tee /srv/install.txt ;;
esac
echo "=== what the owner is left with"
RUNNING=$(said 'is running'); BACK=$(said 'STOPPED')
echo "just after: $(state)"; sleep 30; echo "30 s later: $(state)"; date +%T
if [ "$HOW" = killed ] || [ "$HOW" = record ] || [ "$HOW" = update-killed ]; then for i in 1 2 3; do sleep 20; echo "health: $(state)"; done; fi
ANSWERS=no; talk "at the end" && ANSWERS=yes
echo "his Telegram's exits, in his log: $(docker logs ouro-butler 2>&1 | grep -c '"agent":"butler:telegram","code":')"; echo "ended by this test: $(kills)"
echo "=== the reason, in the logs the installer names"
ls -la /var/log/ouro-*.log; REASON=$(grep -ahoiE 'last error:.{0,300}|must be active.{0,120}|exited, code.{0,80}' /var/log/ouro-*.log /srv/install.txt | sort | uniq -c | head -8); echo "$REASON"
grep -aE 'STOPPED|is running|rolled back|rolling back|did not finish' /srv/install.txt | cut -c1-500
echo "VERDICT $HOW alpha.$V live=$LIVE | said running: $RUNNING | said stopped: $BACK | left with: $(state) | answers: $ANSWERS | reason in a log: $([ -n "$REASON" ] && echo yes || echo no) | ended: $(kills)"
