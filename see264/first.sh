#!/bin/bash
# first.sh <way>, as root: a first install of the image built here, with a Butler who fails in the way named; then what is left; then a healthy install on the same machine.
set -uo pipefail
WAY=$1 HERE=$(cd "$(dirname "$0")" && pwd) O=/srv/see/out N=900; I=ghcr.io/ourostack/butler:0.2.0-alpha.$N
say() { echo; echo "######## $*"; }
export INSTALLER=$HERE/../deploy/unraid/install.sh
sed -i 's#^chmod 0755 /srv/shims .*#cp "$HERE/docker-158.sh" /srv/shims/docker; &#; s#^"$HERE/pull.sh".*#:#' "$HERE/house.sh"
docker tag butler:test "$I"; docker tag butler:test butler:good
if [ "$WAY" != good ]; then
  D=$(mktemp -d); cp "$HERE/crash.cjs" "$D/"; echo "$WAY" > "$D/way"
  printf 'FROM butler:good\nUSER 0:0\nCOPY crash.cjs way /opt/ouro/\nRUN chmod 0644 /opt/ouro/crash.cjs /opt/ouro/way && node -e '"'"'const fs=require("fs"),f="/opt/ouro/dist/heart/daemon/daemon-entry.js",s=fs.readFileSync(f,"utf8"),b=s.startsWith("#!")?s.indexOf("\\n")+1:0;fs.writeFileSync(f,s.slice(0,b)+"require(\\"/opt/ouro/crash.cjs\\");\\n"+s.slice(b))'"'"'\nUSER 10001:10001\n' > "$D/Dockerfile"
  docker build -q -t "$I" "$D" || exit 1
fi
nohup bash "$HERE/watch.sh" >/dev/null 2>&1 &
say "first install, way=$WAY"; s=$(date +%s); timeout 1500 bash "$HERE/house.sh" $N > $O/house.txt 2>&1; echo "exit $?, $(( $(date +%s) - s )) s"
tail -30 /srv/install.txt | cut -c1-700; say "timeline"; cat $O/timeline.txt
say "made-up secrets said or logged (should be 0)"; cat /srv/install.txt /var/log/ouro-butler-install.log | grep -c 'madeUpNot'
say "left behind"; docker ps -a --format '{{.Names}} {{.Image}} {{.Status}}'; echo "gateway processes: $(pgrep -fc '[s]anctuary-telegram-authority-entry')"; ls -la /mnt/user/appdata /mnt/user/appdata/ouro-authority 2>&1 | head -30; cat /boot/config/go; cat /var/lib/docker/unraid-autostart 2>&1
[ "$WAY" != good ] || { docker inspect --format '{{.State.Status}} {{.State.Health.Status}} restarts={{.RestartCount}}' ouro-butler; exit 0; }
say "the same machine, a healthy Butler"; docker tag butler:good "$I"
{ echo 'set -euo pipefail'; echo "V=0.2.0-alpha.$N; HERE=$HERE"; sed -n '/^LOG=/,$p' "$HERE/house.sh"; } > /tmp/again.sh
s=$(date +%s); timeout 900 bash /tmp/again.sh > $O/again.txt 2>&1; echo "exit $?, $(( $(date +%s) - s )) s"; tail -8 $O/again.txt | cut -c1-500
docker inspect --format '{{.State.Status}} {{.State.Health.Status}} restarts={{.RestartCount}}' ouro-butler
say "boot script"; cat /boot/config/go
say "the installer once more"
if docker container inspect ouro-butler >/dev/null 2>&1; then
  printf '' | env "PATH=/srv/shims:/usr/local/bin:$PATH" timeout 120 script -qfec "bash /tmp/ouro-butler-install.sh --version 0.2.0-alpha.$N" /dev/null 2>&1 | tail -4
  docker inspect --format '{{.State.Status}} {{.State.Health.Status}} restarts={{.RestartCount}}' ouro-butler
else
  say "refused: the guide's way out, --uninstall and keep his files"
  { echo 'set -uo pipefail'; sed -n '/^LOG=/,/^answer()/p' "$HERE/house.sh"; echo 'answer "Remove the Butler from this server" y "Delete his files too" n | env "PATH=/srv/shims:/usr/local/bin:$PATH" script -qfec "bash /tmp/ouro-butler-install.sh --uninstall" /dev/null 2>&1 | tee $LOG'; } > /tmp/un.sh
  timeout 300 bash /tmp/un.sh | tail -25; cat /boot/config/go; ls -la /mnt/user/appdata
  say "then install again"; docker tag butler:good "$I"; timeout 900 bash /tmp/again.sh > $O/after-uninstall.txt 2>&1; echo "exit $?"; tail -8 $O/after-uninstall.txt | cut -c1-500
  docker inspect --format '{{.State.Status}} {{.State.Health.Status}} restarts={{.RestartCount}}' ouro-butler
fi
