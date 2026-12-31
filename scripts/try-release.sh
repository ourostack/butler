#!/usr/bin/env bash
# Does what an owner does with the newest release, with the commands the guide gives, and checks that he answers his owner:
#   scripts/try-release.sh install             a first install
#   scripts/try-release.sh update <version>    a home on that release, moved to the newest one
#   scripts/try-release.sh update <version> if-it-installs    the same, but only a warning when that older release can't be installed
#   scripts/try-release.sh auto-update <version>    a home on that release with automatic updates on, moved by cron's own command
#   scripts/try-release.sh auto-update <version> broken    the same, when the newest release doesn't start
# After an update it also goes back to the older release. With BUILT=<image> it does this with an image that isn't released: that image
# is the newest release, and the older one too when that is named 0.2.0-alpha.9....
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
  echo "::error::$*"
  # What the engine itself says is wrong, for whoever reads this.
  if on_v2; then for asked in "mcp list" doctor; do docker exec ouro-butler ouro-v2 $asked --bundle /home/ouro/AgentBundles/butler.ouro --json > "$OUT/${asked// /-}.log" 2>&1 || true; done; fi
  exit 1
}
# made_here <version>: whether the image given in BUILT plays this release.
made_here() { [[ -n $BUILT && $1 = 0.2.0-alpha.9???? ]]; }
newest() { test -z "$BUILT" || { echo 0.2.0-alpha.90002; return; }; basename "$(curl -fsSL --retry 5 --retry-all-errors -o /dev/null -w '%{url_effective}' "$RELEASES/latest")" | sed 's/^v//'; }
# download <file> <address> <version>: a release's installer, which is this checkout's own when the image given in BUILT plays it.
download() { if made_here "$3"; then cp "$HERE/../../deploy/unraid/install.sh" "$1"; else curl -fsSL --retry 5 --retry-all-errors -o "$1" "$2"; fi; }
# made_release <image> <version> [broken]: a release that only this machine has. A broken one stops as soon as it starts.
made_release() {
  local entry; entry=$(docker image inspect --format '{{json .Config.Entrypoint}}' "$1" | grep -o '/[^"]*\.js')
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
# The installer always uses Anthropic's own address. The one command that stores the key gets the stand-in's, and once the installer
# has seen the key work, he gets the model for the engine he will run on.
cat > "$T/bin/docker" <<SHIM
#!/bin/bash
case " \$* " in
  *" --api-key-file "*) exec /usr/local/bin/docker "\$@" --base-url http://127.0.0.1:8787 ;;
  *" unraidGraphqlUrl "*) for a in "\$@"; do case "\$a" in $REPO:*) "$HERE/model.sh" "\$a" >&2 || exit 1 ;; esac; done ;;
esac
exec /usr/local/bin/docker "\$@"
SHIM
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
telegram_process() { docker exec ouro-butler pgrep -f 'telegram-entry.js|^sense-telegram' | head -1; }
on_v2() { [[ $(docker inspect --format '{{json .Config.Entrypoint}}' ouro-butler 2>/dev/null) == *"/dist/v2/start.js"* ]]; }
owner() { curl -fsS -o /dev/null --data-binary "$2" "http://127.0.0.1:8788/$1"; }
# hears <what> <words>: he says these words, a pattern, within three minutes
hears() {
  for _ in $(seq 90); do
    ! curl -fsS http://127.0.0.1:8788/ | grep -qiE -- "$2" || { echo "ok: $1"; return 0; }
    sleep 2
  done
  curl -fsS http://127.0.0.1:8788/ | tail -c 3000
  fail "$1: he didn't say \"$2\" within three minutes"
}
# asked <words>: a card with buttons and these words has come; the owner says yes on it
asked() {
  local before=$2
  for _ in $(seq 90); do
    if curl -fsS http://127.0.0.1:8788/cards | node -e 'const cards = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.exit(cards.length > Number(process.argv[2]) && cards.at(-1).text.includes(process.argv[1]) ? 0 : 1)' "$1" "$before"; then owner tap ""; return 0; fi
    sleep 2
  done
  curl -fsS http://127.0.0.1:8788/cards | tail -c 3000
  fail "no card with \"$1\" came within three minutes"
}
cards() { curl -fsS http://127.0.0.1:8788/cards | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).length'; }
# What the owner does with him besides writing. Only the v2 engine's own tools are tried; the releases before it have their own checks.
everything_else() {
  local home=/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro models="state/tools/whisper-cpp/models" n
  ffmpeg -loglevel error -y -f lavfi -i color=c=orange:s=64x64 -frames:v 1 "$T/photo.jpg"
  owner photo "$T/photo.jpg"$'\n'"This is photo number 1"
  hears "he sees a photo" "I see photo number 1"
  # The small model, so that this machine hears him in seconds; without one he downloads the large one himself.
  install -d -o 10001 -g 10001 "$home/state/tools" "$home/state/tools/whisper-cpp" "$home/$models"
  test -f "$home/$models/ggml-base.en.bin" || curl -fsSL --retry 5 -o "$home/$models/ggml-base.en.bin" https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en.bin
  espeak-ng -s 130 -w "$T/voice.wav" "Good morning. Is the garden lantern on?"
  ffmpeg -loglevel error -y -i "$T/voice.wav" -c:a libopus "$T/voice.ogg"
  owner voice "$T/voice.ogg"
  hears "he hears a voice note" "I heard: .*(garden|lantern)"
  n=$(cards)
  owner say "Restart the lamp 1"
  asked lamp "$n"
  hears "he restarts an app once his owner says yes" 'Restart 1: .*observedRestart.*true'
  n=$(cards)
  owner say "Run uptime 1"
  asked uptime "$n"
  hears "he runs a command on the server once his owner says yes" "Uptime 1: .*up [0-9]+ (minute|hour)"
  owner say "Write down 1"
  hears "he writes a note" "Written down 1"
  grep -q "blue pot" "$home/desk/_record/notes/blue-pot.md" || fail "his note isn't in his files"
}
# to_release <version> <options>: moves him with the installer, once he has a model that answers on that release.
to_release() {
  made_here "$1" || docker pull -q "$REPO:$1"
  "$HERE/model.sh" "$REPO:$1"
  run /tmp/ouro-butler-install.sh --update --version "$1"
}

if test -n "$BUILT"; then
  for VERSION in $FROM "$(newest)"; do ! made_here "$VERSION" || made_release "$BUILT" "$VERSION"; done
fi
if test "$WAY" != install; then
  echo "== a home on $FROM"
  # The release before the newest may be a broken one, and that says nothing about the newest.
  test "$HOW" != if-it-installs && test "$WAY" != auto-update || OLD_ONE=yes
  download "$T/old.sh" "$RELEASES/download/v$FROM/install.sh" "$FROM"
  run "$T/old.sh" --version "$FROM"
  test "$(running)" = "$FROM" || fail "he runs $(running), not $FROM"
  answers "on $FROM"
  OLD_ONE=
fi

echo "== the guide's own command"
BEFORE=$(newest)
download /tmp/ouro-butler-install.sh "$SITE" "$BEFORE"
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
  # One that doesn't start asks no model, and he goes back to the release he has a model for.
  if test "$HOW" != broken; then
    test -n "$BUILT" || docker pull -q "$REPO:$NEXT"
    "$HERE/model.sh" "$REPO:$NEXT"
  fi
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
  if test "$WAY" = update; then
    test -n "$BUILT" || docker pull -q "$REPO:$BEFORE"
    "$HERE/model.sh" "$REPO:$BEFORE"
  fi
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
if on_v2; then everything_else; fi
if test "$WAY" = update; then
  echo "== and back to $FROM"
  WROTE=; ! on_v2 || WROTE=yes
  to_release "$FROM"
  test "$(running)" = "$FROM" || fail "he runs $(running), not $FROM"
  answers "back on $FROM"
  test -z "$WROTE" || grep -q "blue pot" /mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/desk/_record/notes/blue-pot.md || fail "going back lost a note he wrote"
fi
# The release this tried. It is marked once every way has passed on the same one.
echo "$BEFORE" > "$OUT/version"
echo "ok: $WAY${FROM:+ from $FROM} to $NOW${HOW:+ ($HOW)}" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
