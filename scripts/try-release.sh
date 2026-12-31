#!/usr/bin/env bash
# Does what an owner does with the newest release, with the commands the guide gives, and checks that he answers his owner:
#   scripts/try-release.sh install             a first install
#   scripts/try-release.sh update <version>    a home on that release, moved to the newest one
#   scripts/try-release.sh update <version> if-it-installs    the same, but only a warning when that older release can't be installed
#   scripts/try-release.sh auto-update <version>    a home on that release with automatic updates on, moved by cron's own command
#   scripts/try-release.sh auto-update <version> broken    the same, when the newest release doesn't start
# With BUILT=<image> it does this with an image that isn't released: that image is both the older release and the newest one.
# The machine is not Unraid. Telegram, the model and Unraid's API are stand-ins (try-release/stand-ins.mjs), so this can't show that
# real Telegram, a real model or a real Unraid work. His image, installer and root service are the released ones, unchanged.
# It writes to /boot, /etc and /mnt/user and takes over api.telegram.org: run it on a CI machine only, as root.
set -euo pipefail

WAY=${1:?install, update <version>, or auto-update <version>}
FROM=${2:-}
HOW=${3:-}
[[ $WAY = install || ( ( $WAY = update || $WAY = auto-update ) && -n $FROM ) ]] || { echo "say install, update <version>, or auto-update <version>" >&2; exit 1; }
test "${GITHUB_ACTIONS:-}" = true || { echo "this changes the machine it runs on; it only runs in GitHub Actions" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")/try-release" && pwd)
SITE=https://ouroboros.bot/butler/install.sh
RELEASES=https://github.com/ourostack/butler/releases
REPO=ghcr.io/ourostack/butler
BUILT=${BUILT:-}
T=/srv/try
OUT=$T/out
OLD_ONE=
KEPT=/mnt/user/appdata/ouro-butler/trust/sanctuary/auto-update.json
fail() {
  test -z "$OLD_ONE" || { echo "::warning::$FROM could not be installed, so no update from it was tried: $*"; exit 0; }
  echo "::error::$*"; exit 1
}
newest() { test -z "$BUILT" || { echo 0.2.0-alpha.90002; return; }; basename "$(curl -fsSL --retry 5 --retry-all-errors -o /dev/null -w '%{url_effective}' "$RELEASES/latest")" | sed 's/^v//'; }
# download <file> <address>: an installer, which is this checkout's own when an image that isn't released is tried.
download() { if test -n "$BUILT"; then cp "$HERE/../../deploy/unraid/install.sh" "$1"; else curl -fsSL --retry 5 --retry-all-errors -o "$1" "$2"; fi; }
# made_release <image> <version> [broken]: a release that only this machine has. A broken one stops as soon as it starts.
made_release() {
  local entry; entry=$(docker image inspect --format '{{index .Config.Entrypoint 1}}' "$1")
  docker build -q -t "$REPO:$2" -f - "$HERE/.." <<DOCKER
FROM $1
USER root
COPY stamp-version.mjs /tmp/
RUN node /tmp/stamp-version.mjs $2 && rm /tmp/stamp-version.mjs
${3:+RUN echo 'process.exit(1)' > $entry}
USER 10001:10001
DOCKER
  echo "$REPO:$2" >> "$T/made"
}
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
# These two are where cron's command finds them. Nobody can pull a release that only this machine has, so that pull does nothing.
touch "$T/made"
printf '#!/bin/bash\nif [ "$1" = pull ] && grep -qxF -- "${@: -1}" %s; then exit 0; fi\nexec %s "$@"\n' "$T/made" "$(command -v docker)" > "$T/docker"
install -m 0755 "$T/docker" /usr/local/bin/docker
install -m 0755 "$T/bin/unraid-api" /usr/local/bin/unraid-api
hash -r
# The installer always uses Anthropic's own address. This adds the stand-in's to the one command that stores the key.
printf '#!/bin/bash\nfor a in "$@"; do if [ "$a" = --api-key-file ]; then exec %s "$@" --base-url http://127.0.0.1:8787; fi; done\nexec %s "$@"\n' /usr/local/bin/docker /usr/local/bin/docker > "$T/bin/docker"
chmod 0755 "$T/bin"/*
export PATH=$T/bin:/usr/local/bin:$PATH
systemctl stop apache2 nginx 2>/dev/null || true
nohup /usr/local/bin/node "$HERE/stand-ins.mjs" > "$OUT/stand-ins.log" 2>&1 < /dev/null &
curl -fsS --retry 20 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:8788/ || { cat "$OUT/stand-ins.log"; fail "the stand-ins did not start"; }
# An install that gives up deletes his container, so what it said is kept as it goes.
(while sleep 3; do docker logs ouro-butler > "$OUT/butler.new" 2>&1 && mv "$OUT/butler.new" "$OUT/butler.log" || true; done) &
KEEPER=$!
trap 'kill $KEEPER 2>/dev/null || true; cp /var/log/ouro-butler-*.log /mnt/user/appdata/ouro-authority/gateway.log "$KEPT" "$OUT/" 2>/dev/null || true; chmod -R a+rX "$OUT"' EXIT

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

if test -n "$BUILT"; then
  for VERSION in ${FROM:+"$FROM"} "$(newest)"; do made_release "$BUILT" "$VERSION"; done
fi
if test "$WAY" != install; then
  echo "== a home on $FROM"
  # The release before the newest may be a broken one, and that says nothing about the newest.
  test "$HOW" != if-it-installs && test "$WAY" != auto-update || OLD_ONE=yes
  download "$T/old.sh" "$RELEASES/download/v$FROM/install.sh"
  run "$T/old.sh" --version "$FROM"
  test "$(running)" = "$FROM" || fail "he runs $(running), not $FROM"
  answers "on $FROM"
  OLD_ONE=
fi

echo "== the guide's own command"
BEFORE=$(newest)
download /tmp/ouro-butler-install.sh "$SITE"
if test "$WAY" = auto-update; then
  if test ! -f /mnt/user/appdata/ouro-authority/package/deploy/unraid/auto-update.mjs; then
    echo "::warning::$FROM is from before he could update himself, so that was not tried"; exit 0
  fi
  systemctl stop cron 2>/dev/null || true
  run /tmp/ouro-butler-install.sh --auto-update on
  crontab -l | grep -v ouro-butler-auto-update | crontab -
  sh -c "$(grep ouro-butler-auto-update /boot/config/go)"
  LINE=$(crontab -l | grep ouro-butler-auto-update) || fail "after a reboot, cron no longer has the line that updates him"
  # What cron runs, with as little around it as cron has, and no terminal.
  cron_runs() {
    env -i HOME=/root PATH=/usr/bin:/bin OURO_BUTLER_RELEASES=http://127.0.0.1:8788/releases setsid -w /bin/sh -c "${LINE#'*/10 * * * * '}" < /dev/null || fail "cron's command failed: $(said)"
    echo "cron ran, and it says: $(said)"
  }
  said() { node -p 'JSON.parse(fs.readFileSync(process.argv[1])).log.at(-1).said' "$KEPT"; }
  six_hours_later() { node -e 'const [file] = process.argv.slice(1); fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), nextLookAt: null }))' "$KEPT"; }
  NEXT=$BEFORE
  if test "$HOW" = broken; then
    test -n "$BUILT" || docker pull -q "$REPO:$BEFORE"
    NEXT=${BEFORE%.*}.$((${BEFORE##*.} + 1))
    made_release "$REPO:$BEFORE" "$NEXT" broken
  fi
  mkdir -p "$T/releases/latest/download" "$T/releases/download/v$NEXT"
  cp /tmp/ouro-butler-install.sh "$T/releases/download/v$NEXT/install.sh"
  echo "[{\"version\":\"$NEXT\"},{\"version\":\"$FROM\"}]" > "$T/releases/latest/download/releases.json"

  echo "== $NEXT is out, but not marked as tried"
  cron_runs
  [[ $(running) = "$FROM" && $(said) = *"no newer release has both passed its try"* ]] || fail "he did not leave the release alone that has no mark"
  echo "== it is marked, minutes after his owner wrote to him"
  echo "{\"version\":\"$NEXT\"}" > "$T/releases/download/v$NEXT/tried.json"
  six_hours_later
  cron_runs
  [[ $(running) = "$FROM" && $(said) = *"somebody wrote to him"* ]] || fail "he did not wait for a quiet moment"
  for _ in $(seq 20); do sleep 60; cron_runs; [[ $(said) = *"so it waits."* ]] || break; done
  if test "$HOW" = broken; then
    [[ $(running) = "$FROM" && $(said) = *"didn't work"* ]] || fail "$NEXT does not start, and he runs $(running)"
    answers "back on $FROM, after $NEXT did not start"
    SINCE=$(docker inspect --format '{{.State.StartedAt}}' ouro-butler)
    six_hours_later
    cron_runs
    [[ $(docker inspect --format '{{.State.StartedAt}}' ouro-butler) = "$SINCE" && $(said) = *"not failed here"* ]] || fail "$NEXT was tried again"
  else
    test "$(running)" = "$NEXT" || fail "he runs $(running), not $NEXT"
    answers "after he updated himself"
  fi
  NOW=$(running)
else
  OPTIONS=()
  test "$WAY" != update || OPTIONS+=(--update)
  test -z "$BUILT" || OPTIONS+=(--version "$BEFORE")
  run /tmp/ouro-butler-install.sh "${OPTIONS[@]}"
  NOW=$(running)
  # A release can come out while this runs, and then either is the newest.
  test "$NOW" = "$BEFORE" || test "$NOW" = "$(newest)" || fail "he runs $NOW, but the newest release is $(newest)"
  BEFORE=$NOW
  answers "after the $WAY"
fi
PROCESS=$(telegram_process)
sleep 60
test "$(telegram_process)" = "$PROCESS" || fail "his Telegram started again within a minute, so it is crashing"
docker restart -t 20 ouro-butler >/dev/null
answers "after a restart"
# The release this tried. It is marked once every way has passed on the same one.
echo "$BEFORE" > "$OUT/version"
echo "ok: $WAY${FROM:+ from $FROM} to $NOW${HOW:+ ($HOW)}" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
