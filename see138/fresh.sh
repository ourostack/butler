#!/bin/bash
# Issue 155: the rest of an owner's first day, after house.sh. Usage: fresh.sh <version> <plain|again>
set -uo pipefail
. /srv/see/run.sh; V=0.2.0-alpha.$1; N=10; bad=0
P=$(docker exec ouro-butler sh -c 'pgrep -f telegram-entry.js | head -1'); sleep 150; Q=$(docker exec ouro-butler sh -c 'pgrep -f telegram-entry.js | head -1'); echo "his Telegram's process: $P, and 2.5 minutes later: $Q"; tg
talk "2.5 minutes on" || bad=1
docker restart -t 20 ouro-butler >/dev/null; sleep 45; tg; talk "after a restart" || bad=1
if [ "$2" = again ]; then
  echo "### uninstall, keeping his files"; : > $LOG
  answer "Remove the Butler" y "Delete his files" n | env "PATH=/srv/shims:/usr/local/bin:$PATH" script -qfec "bash /tmp/ouro-butler-install.sh --uninstall" /dev/null 2>&1 | tee $LOG
  docker ps -a --format '{{.Names}}'
  echo "### install again over his kept files"; run y --version $V
  grep -qa 'is running. Say hello' $LOG && echo "THE INSTALLER SAYS HE IS RUNNING (again)" || { echo "THE INSTALLER DID NOT FINISH (again): $(grep -a STOPPED $LOG | tail -1)"; bad=1; }
  sleep 20; tg; talk "installed again" || bad=1; ls /mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/friends | grep -c json
fi
exit $bad
