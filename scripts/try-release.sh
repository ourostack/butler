#!/usr/bin/env bash
# Does what an owner does with the newest release, with the commands the guide gives, and checks that he answers his owner:
#   scripts/try-release.sh install             a first install
#   scripts/try-release.sh update <version>    a home on that release, moved to the newest one
#   scripts/try-release.sh update <version> if-it-installs    the same, but only a warning when that older release can't be installed
# The machine is not Unraid. Telegram, the model and Unraid's API are stand-ins (try-release/stand-ins.mjs), so this can't show that
# real Telegram, a real model or a real Unraid work. His image, installer and root service are the released ones, unchanged.
# It writes to /boot, /etc and /mnt/user and takes over api.telegram.org: run it on a CI machine only, as root.
set -euo pipefail

WAY=${1:?install, or update <version>}
FROM=${2:-}
[[ $WAY = install || ( $WAY = update && -n $FROM ) ]] || { echo "say install, or update <version>" >&2; exit 1; }
test "${GITHUB_ACTIONS:-}" = true || { echo "this changes the machine it runs on; it only runs in GitHub Actions" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")/try-release" && pwd)
SITE=https://ouroboros.bot/butler/install.sh
RELEASES=https://github.com/ourostack/butler/releases
T=/srv/try
OUT=$T/out
OLD_ONE=
fail() {
  test -z "$OLD_ONE" || { echo "::warning::$FROM could not be installed, so no update from it was tried: $*"; exit 0; }
  echo "::error::$*"; exit 1
}
newest() { basename "$(curl -fsSL --retry 5 --retry-all-errors -o /dev/null -w '%{url_effective}' "$RELEASES/latest")" | sed 's/^v//'; }
running() { docker inspect --format '{{.Config.Image}}' ouro-butler | sed 's/.*://'; }

echo "== passing for a new Unraid server"
mkdir -p "$OUT" "$T/bin" /mnt/user/appdata /boot/config/plugins/dockerMan
chmod 0700 /boot/config/plugins /boot/config/plugins/dockerMan
cp -a "$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")" "$T/node"
chown -R 0:0 "$T/node"
rm -f /usr/local/bin/node
cc -O2 -static -o /usr/local/bin/node "$HERE/node.c"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=stand-in -addext subjectAltName=DNS:api.telegram.org -keyout "$T/key.pem" -out "$T/cert.pem" 2>/dev/null
echo '127.0.0.1 api.telegram.org' >> /etc/hosts
echo 'version="7.2.3"' > /etc/unraid-version
echo 'PORT="8787"' > /boot/config/ident.cfg
printf '#!/bin/bash\n' > /boot/config/go
printf '#!/bin/bash\necho "{\\"key\\":\\"made-up-unraid-key\\"}"\n' > "$T/bin/unraid-api"
# The installer always uses Anthropic's own address. This adds the stand-in's to the one command that stores the key.
printf '#!/bin/bash\nfor a in "$@"; do if [ "$a" = --api-key-file ]; then exec %s "$@" --base-url http://127.0.0.1:8787; fi; done\nexec %s "$@"\n' "$(command -v docker)" "$(command -v docker)" > "$T/bin/docker"
chmod 0755 "$T/bin"/*
export PATH=$T/bin:/usr/local/bin:$PATH
systemctl stop apache2 nginx 2>/dev/null || true
nohup /usr/local/bin/node "$HERE/stand-ins.mjs" > "$OUT/stand-ins.log" 2>&1 < /dev/null &
curl -fsS --retry 20 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:8788/ || { cat "$OUT/stand-ins.log"; fail "the stand-ins did not start"; }
# An install that gives up deletes his container, so what it said is kept as it goes.
(while sleep 3; do docker logs ouro-butler > "$OUT/butler.new" 2>&1 && mv "$OUT/butler.new" "$OUT/butler.log" || true; done) &
KEEPER=$!
trap 'kill $KEEPER 2>/dev/null || true; cp /var/log/ouro-butler-*.log /mnt/user/appdata/ouro-authority/gateway.log "$OUT/" 2>/dev/null || true; chmod -R a+rX "$OUT"' EXIT

# Runs the installer on a terminal and answers each question once it is asked: installer <file> <options>
installer() {
  local file=$1 log=$OUT/installer.log; shift
  : > "$log"
  set -- "bash $file $*" "Your first name" Robin "call itself" Butler "household or server" "Lantern House" "Anthropic API key (" sk-ant-made-up "Telegram bot token (" 1:not-a-real-token-only-a-stand-in "send it any message" "" "Is that you" y
  local command=$1; shift
  while (($# > 0)); do
    until grep -qF -- "$1" "$log"; do test ! -e "$T/ended" || break 2; sleep 0.5; done
    sleep 0.4
    if test -n "$2"; then printf '%s\n' "$2"; else curl -sS -o /dev/null -d hello http://127.0.0.1:8788/say; fi
    shift 2
  done | { local code=0; script -qfec "$command" /dev/null 2>&1 | tee "$log" || code=$?; touch "$T/ended"; exit "$code"; }
}
run() { rm -f "$T/ended"; installer "$@" || fail "the installer stopped: $(grep -a STOPPED "$OUT/installer.log" | tail -1 | tr -d '\r')"; }

ASKED=0
answers() { # answers <when>: his owner writes, and he has two minutes to answer
  ASKED=$((ASKED + 1))
  curl -fsS -o /dev/null -d "Are you there $ASKED?" http://127.0.0.1:8788/say
  for _ in $(seq 60); do
    [[ $(curl -fsS http://127.0.0.1:8788/) != *"I am here $ASKED."* ]] || { echo "ok: he answers his owner $1"; return 0; }
    sleep 2
  done
  docker inspect --format '{{.State.Status}} {{json .State.Health}}' ouro-butler || true
  fail "he did not answer his owner within two minutes, $1"
}
telegram_process() { docker exec ouro-butler pgrep -f telegram-entry.js | head -1; }

if test "$WAY" = update; then
  echo "== a home on $FROM"
  test "${3:-}" != if-it-installs || OLD_ONE=yes
  curl -fsSL --retry 5 --retry-all-errors -o "$T/old.sh" "$RELEASES/download/v$FROM/install.sh"
  run "$T/old.sh" --version "$FROM"
  test "$(running)" = "$FROM" || fail "he runs $(running), not $FROM"
  answers "on $FROM"
  OLD_ONE=
fi

echo "== the guide's own command"
BEFORE=$(newest)
curl -fsSL --retry 5 --retry-all-errors -o /tmp/ouro-butler-install.sh "$SITE"
if test "$WAY" = update; then run /tmp/ouro-butler-install.sh --update; else run /tmp/ouro-butler-install.sh; fi
NOW=$(running)
# A release can come out while this runs, and then either is the newest.
test "$NOW" = "$BEFORE" || test "$NOW" = "$(newest)" || fail "he runs $NOW, but the newest release is $(newest)"
answers "after the $WAY"

if test -d /srv/patch; then
  docker cp /srv/patch/. ouro-butler:/opt/ouro/dist/
  docker restart -t 20 ouro-butler >/dev/null; answers "with the change"
fi
look() { docker inspect --format '{{.State.StartedAt}} {{.State.Health.Status}} failing {{.State.Health.FailingStreak}} {{range .State.Health.Log}}| {{.ExitCode}} {{.Output}}{{end}}' ouro-butler | tr '\n' ' ' | cut -c1-600; }
until docker inspect --format '{{.State.Health.Status}}' ouro-butler | grep -qx healthy; do sleep 5; done
echo "== the replay"; START=$(docker inspect --format '{{.State.StartedAt}}' ouro-butler)
date -u; look; echo
curl -fsS -o /dev/null -d "Do the long job" http://127.0.0.1:8788/say
for i in $(seq 45); do
  sleep 10; echo "$(date -u +%T) $(look)" | tee -a "$OUT/replay.log"
  if [[ $(curl -fsS http://127.0.0.1:8788/) == *"The long job"* ]]; then break; fi
done
curl -fsS http://127.0.0.1:8788/ | tail -c 400; echo
echo "restarted: $(test "$START" = "$(docker inspect --format '{{.State.StartedAt}}' ouro-butler)" && echo no || echo yes)"
grep -h reconnecting /var/log/ouro-gateway.log || echo "the keeper restarted nothing"
docker logs ouro-butler 2>&1 | grep -i "managedFilesUpdated\|migration_end" | tail -3 | cut -c1-400 || true
echo "== a restart after it"; docker restart -t 20 ouro-butler >/dev/null; answers "after the replay"
curl -fsS -o /dev/null -d "Do the long job again" http://127.0.0.1:8788/say; sleep 45
cp /home/ouro/.ouro-cli/butler-*.json "$OUT/" 2>/dev/null || true; find /mnt/user/appdata/ouro-butler \( -name 'butler-health-failures.json' -o -name 'butler-starts.json' \) -exec cp {} "$OUT/" \; || true
cat "$OUT/results.txt"
