#!/usr/bin/env bash
# Does what an owner does with the newest release, with the commands the guide gives, and checks that he answers his owner:
#   scripts/try-release.sh install             a first install
#   scripts/try-release.sh update <version>    a home on that release, moved to the newest one
#   scripts/try-release.sh update <version> if-it-installs    the same, but only a warning when that older release can't be installed
#   scripts/try-release.sh auto-update <version>    a home on that release with automatic updates on, moved by cron's own command
#   scripts/try-release.sh auto-update <version> broken    the same, when the newest release doesn't start
# After an update it also goes back to the older release, and to the newest one again. With BUILT=<image> it does this with an image that
# isn't released: that image is the newest release, and the older one too when that is named 0.2.0-alpha.9....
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

# Runs the installer on a terminal and answers each question of ANSWERS once it is asked: installer <file> <options>. @hello is a message to his bot.
INSTALL=("Your first name" Robin "call itself" Butler "household or server" "Lantern House" "Anthropic API key (" sk-ant-made-up "Telegram bot token (" 1:not-a-real-token-only-a-stand-in "send it any message" @hello "Is that you" y)
MEDIA=("Sonarr address" http://127.0.0.1:8787/sonarr "Sonarr API key (" made-up-sonarr-key "Radarr address" "" "Prowlarr address" "" "Jellyseerr address" "" "Jellyfin address" "" "SABnzbd address" "" "Deluge address" "" "Bookshelf address" "")
ANSWERS=("${INSTALL[@]}")
installer() {
  local command="bash $*" log=$OUT/installer.log
  : > "$log"
  set -- "${ANSWERS[@]}"
  while (($# > 0)); do
    until grep -qF -- "$1" "$log"; do test ! -e "$T/ended" || break 2; sleep 0.5; done
    sleep 0.4
    if test "$2" = @hello; then curl -sS -o /dev/null -d hello http://127.0.0.1:8788/say; else printf '%s\n' "$2"; fi
    shift 2
  done | { local code=0; script -qfec "$command" /dev/null 2>&1 | tee "$log" || code=$?; touch "$T/ended"; exit "$code"; }
}
run() { rm -f "$T/ended"; installer "$@" || fail "the installer stopped: $(grep -a STOPPED "$OUT/installer.log" | tail -1 | tr -d '\r')"; }

ASKED=0
answers() { # answers <when>: his owner writes, and he has two minutes to answer
  ASKED=$((ASKED + 1))
  curl -fsS -o /dev/null -d "Are you there $ASKED?" http://127.0.0.1:8788/say
  for _ in $(seq 60); do
    [[ $(curl -fsS http://127.0.0.1:8788/) != *"I am here $ASKED."* ]] || { echo "ok: he answers his owner $1" | tee -a "$OUT/shown.txt"; return 0; }
    sleep 2
  done
  docker inspect --format '{{.State.Status}} {{json .State.Health}}' ouro-butler || true
  fail "he did not answer his owner within two minutes, $1"
}
telegram_process() { docker exec ouro-butler pgrep -f 'telegram-entry.js|^sense-telegram' | head -1; }
on_v2() { [[ $(docker inspect --format '{{json .Config.Entrypoint}}' ouro-butler 2>/dev/null) == *"/dist/v2/start.js"* ]]; }
owner() { curl -fsS -o /dev/null --data-binary "$2" "http://127.0.0.1:8788/$1"; }
replies() { curl -fsS "http://127.0.0.1:8788/${1:-}"; }
# hears <what> <words> [minutes]: he says these words, a pattern, within three minutes
hears() {
  for _ in $(seq $((${3:-3} * 30))); do
    ! grep -qiE -- "$2" <<< "$(replies)" || { echo "ok: $1" | tee -a "$OUT/shown.txt"; return 0; }
    sleep 2
  done
  replies | tail -c 3000
  fail "$1: he didn't say \"$2\" within ${3:-3} minutes"
}
cards() { replies cards | node -p 'JSON.parse(fs.readFileSync(0, "utf8")).length'; }
# taps <words> <count>: the root service's own card with these words comes after the first <count>; the owner says yes on it
taps() {
  for _ in $(seq 90); do
    if replies cards | node -e 'const cards = JSON.parse(fs.readFileSync(0, "utf8")); process.exit(cards.length > Number(process.argv[2]) && cards.at(-1).text.includes(process.argv[1]) ? 0 : 1)' "$1" "$2"; then owner tap ""; return 0; fi
    sleep 2
  done
  replies cards | tail -c 3000
  fail "no card with \"$1\" came within three minutes"
}
# decides <approve|deny>: a job's question comes into the chat as text, nothing has happened yet, and the owner answers in the words it asks for
decides() {
  local question restarts
  restarts=$(replies restarts)
  for _ in $(seq 90); do
    question=$(replies | grep -oE 'approve [0-9]+' | tail -1 || true)
    if test -n "$question" && test "$question" != "${ANSWERED:-}"; then 
      ANSWERED=$question; sleep 5
      test "$(replies restarts)" = "$restarts" || fail "he restarted an app before his owner had answered"
      owner say "$1 ${question#approve }"; return 0
    fi
    sleep 2
  done
  replies | tail -c 3000
  fail "no question for the owner came into the chat within three minutes"
}
# inside <program>: runs it in his container, as him and with his keys
inside() { docker exec -e OURO_VAULT_UNLOCK_STORE=plaintext-file ouro-butler node -e "
  require('@ouro.bot/cli/heart/product/active').loadProduct('butler', () => ({ product: require('/opt/ouro/dist/products/butler.js').product }))
  ;(async () => { $1 })().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })"; }
# The look at the house that he makes every 15 minutes, now.
house_check() { inside "
  const { houseRunnerDeps, recordFinding } = require('/opt/ouro/dist/v2/house-runner.js'), deps = houseRunnerDeps('butler', '/home/ouro/AgentBundles/butler.ouro')
  console.log(JSON.stringify(await deps.check(deps.agent, (input) => recordFinding(input, deps.eventRoot))))" || fail "the check of the house didn't run"; }
# The owner's standing permission to start the lamp again. This engine doesn't say yet that the owner is asking, which giving one needs
# (ourostack/ouroboros#6014), so this says it, as if he had it from before.
standing_permission() { inside "
  const { createHouse } = require('/opt/ouro/dist/v2/house.js'), { createHouseTools } = require('/opt/ouro/dist/v2/tools-server.js'), tools = createHouseTools(createHouse('butler'))
  const manage = async (args) => { const { text, isError } = await tools.call({ name: 'steward_policy_manage', args: { provenance: 'stated', ...args }, key: null, turn: { session: 'telegram:4242', owner: true, ownersWork: true }, signal: new AbortController().signal, progress: () => {} }); if (isError) throw new Error(text) }
  await manage({ action: 'set_desired_state', key: 'container:lamp', value: 'on', source: 'the owner' })
  await manage({ action: 'grant_routine_action', key: 'unraid.restart:lamp', routineAction: 'unraid.container.restart', targetsJson: '[\"lamp\"]', exclusionsJson: '[]', maxCount: 5, windowMs: 3600000, verificationRequired: true })" || fail "the standing permission wasn't taken"; }
# Everything the engine says is wrong with him, except what a home that is made up, and on one machine, can't have.
doctor_is_green() {
  docker exec ouro-butler ouro-v2 doctor --bundle /home/ouro/AgentBundles/butler.ouro --json > "$OUT/doctor.json" || true
  node -e '
    const { lines } = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).data, red = lines.filter(({ ok }) => !ok)
    const known = {
      copies_too_few: "he lives on one server, and the engine wants every agent on two",
    }
    for (const { problem, area, says, fix } of red) console.log(`${known[problem] ? "expected" : "NOT EXPECTED"} red: ${area}: ${says}${known[problem] ? ` (${known[problem]})` : ` FIX: ${fix}`}`)
    process.exit(lines.length === 0 || red.some(({ problem }) => !known[problem]) ? 1 : 0)' "$OUT/doctor.json" | tee -a "$OUT/shown.txt" || fail "the engine says something is wrong with him"
}
# The installer sets him up with Anthropic, which the engine reaches only at its own address. Anthropic knows a made-up key and says so, which
# takes the engine having read the key where the installer keeps it, and having asked there.
anthropic_gets_the_key() {
  local home=/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro
  printf sk-ant-made-up | /usr/local/bin/docker exec -i -e OURO_VAULT_UNLOCK_STORE=plaintext-file ouro-butler node /opt/ouro/dist/heart/daemon/ouro-entry.js auth --agent butler --provider anthropic --api-key-file /dev/stdin > /dev/null || fail "his Anthropic key could not be stored"
  cp -p "$home/agent.json" "$T/agent.json"
  sed -i 's/"provider": "github-copilot"/"provider": "anthropic"/' "$home/agent.json"
  docker exec ouro-butler ouro-v2 doctor --probe --json --bundle /home/ouro/AgentBundles/butler.ouro > "$OUT/anthropic.json" || true
  cat "$T/agent.json" > "$home/agent.json"
  node -e '
    const { lines } = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).data, refused = lines.find(({ ok, says }) => !ok && /anthropic\/.*invalid x-api-key/iu.test(says))
    console.log(refused?.says ?? lines.filter(({ ok }) => !ok).map(({ says }) => says).join("\n"))
    process.exit(refused ? 0 : 1)' "$OUT/anthropic.json" || fail "Anthropic was not asked with the key the installer stored"
  echo "ok: Anthropic is asked with the key the installer stores, and says that it is made up" | tee -a "$OUT/shown.txt"
}
# What the owner does with him besides writing. Only the v2 engine's own tools are tried; the releases before it have their own checks.
everything_else() {
  local home=/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro models="state/tools/whisper-cpp/models" n
  command -v espeak-ng >/dev/null && command -v ffmpeg >/dev/null || { apt-get update -q && apt-get install -y -q ffmpeg espeak-ng; } > "$OUT/apt.log" 2>&1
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

  owner say "Restart the lamp 1"
  decides approve
  hears "he restarts an app from a job, once his owner says yes in the chat" 'Restart 1: .*observedRestart[^a-z]*true'
  n=$(replies restarts)
  owner say "Restart the lamp 2"
  decides deny
  hears "he tells how it ended when his owner says no" "Restart 2: "
  test "$(replies restarts)" = "$n" || fail "he restarted an app although his owner said no"
  echo "ok: and nothing was restarted" | tee -a "$OUT/shown.txt"
  n=$(cards)
  owner say "Run uptime 1"
  taps uptime "$n"
  hears "he runs a command on the server from a job, once his owner taps yes on the root service's card" "Uptime 1: .*up [0-9]+ (minute|hour)"
  owner say "Write down 1"
  hears "he writes a note in his files, from a job" "Written down 1"
  grep -q "blue pot" "$home/desk/_record/notes/blue-pot.md" || fail "his note isn't in his files"
  docker exec ouro-butler cmp /opt/ouro/deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs /home/ouro/AgentBundles/butler.ouro/mcp/media-mcp.mjs || fail "his media tools aren't the ones of this release"
  owner say "Unwatch the episode 1"
  hears "he changes what Sonarr watches, in the chat" "Unwatch 1: .*monitoring_changed"
  grep -q 'PUT /sonarr/api/v3/episode/monitor' <<< "$(replies sonarr)" || fail "Sonarr was told nothing"

  # With nothing new his model isn't asked. What the house runner has to tell him, it tells him within seconds.
  for _ in $(seq 20); do n=$(replies turns); sleep 15; test "$(replies turns)" != "$n" || break; done
  test "$(replies turns)" = "$n" || fail "his model is asked something every few seconds, with nobody writing to him"
  house_check; sleep 20; house_check; sleep 20
  test "$(replies turns)" = "$n" || fail "his model was asked something while nothing changed in the house"
  echo "ok: the check of the house asks no model when nothing changed" | tee -a "$OUT/shown.txt"
  owner stop ""
  # A first install also waits for the quarter hour at which he looks by himself.
  if test "$WAY" = install; then hears "he looks at the house by himself every 15 minutes, and tells of an app that stopped" "The house: .*lamp is exited" 17
  else house_check; hears "he tells of an app that stopped" "The house: .*lamp is exited"; fi
  standing_permission
  owner say "Start the lamp 1"
  hears "he starts a stopped app in the chat, with no question, under a standing permission" '(^|[^a-z])Start 1: .*observedRestart[^a-z]*true'
  doctor_is_green
}
# He comes to know another agent, as an owner with an agent of his own has it. It asked him to watch for one thing, and he watches for
# another by himself; what nobody asked for goes to that agent too. The move makes a habit of each.
knows_an_agent() {
  replies agent | docker exec -i ouro-butler node -e '
    process.umask(0o077)
    const fs = require("node:fs"), id = require("node:crypto").randomUUID(), now = new Date().toISOString(), home = "/home/ouro/AgentBundles/butler.ouro"
    const { did } = JSON.parse(fs.readFileSync(0, "utf8")), at = "http://127.0.0.1:8788", cardUrl = `${at}/.well-known/agent-card.json`
    const write = (file, text) => fs.writeFileSync(`${home}/${file}`, text), settings = JSON.parse(fs.readFileSync(`${home}/agent.json`, "utf8"))
    write(`friends/${id}.json`, JSON.stringify({ id, name: "Helper", role: "family", trustLevel: "family", admissionState: "active", initiativePolicy: "proactive", capabilityProfileId: "sanctuary-agent-peer",
      connections: [], externalIds: [{ provider: "a2a-agent", externalId: did, linkedAt: now }], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: now, updatedAt: now, schemaVersion: 1,
      kind: "agent", agentMeta: { bundleName: "helper", familiarity: 0, sharedMissions: [], outcomes: [], a2a: { agentId: did, did, endpointUrl: `${at}/a2a`, cardUrl } } }))
    settings.senses = { ...settings.senses, a2a: { enabled: true }, telegram: { ...settings.senses.telegram, ownerNoticesTo: { did, cardUrl, name: "Helper" } } }
    write("agent.json", JSON.stringify(settings, null, 2))
    fs.mkdirSync(`${home}/awaiting`, { recursive: true })
    const wait = (name, condition, more) => write(`awaiting/${name}.md`, ["---", `condition: ${condition}`, "cadence: 5m", "mode: full", "max_age: 30d", "status: pending", `created_at: ${now}`, ...more, "---", "", "Look at it, and nothing else.", ""].join("\n"))
    wait("garden-gate", "the garden gate is shut", [])
    wait("bins-out", "the bins are out", ["alert: a2a", `filed_from: ${id}/a2a/helper`, `filed_for_friend_id: ${id}`])' || fail "he could not be given another agent to know"
  docker restart -t 20 ouro-butler > /dev/null
  for _ in $(seq 90); do ! docker exec ouro-butler test -s /home/ouro/AgentBundles/butler.ouro/a2a/public-identity.json 2>/dev/null || return 0; sleep 2; done
  fail "he has no key to write to other agents with"
}
# What he wrote to that agent, each message once, signed with the key other agents know him by.
tells_the_agent() {
  local heard
  heard() { replies agent | docker exec -i ouro-butler node -e "$(cat "$HERE/heard.cjs")"; }
  count() { node -p 'JSON.parse(process.argv[1]).filter(({ text }) => text?.includes(process.argv[2])).length' "$heard" "$1"; }
  for _ in $(seq 60); do heard=$(heard); test "$(count "the garden gate is shut")" = 0 || test "$(count "the bins are out")" = 0 || break; sleep 10; done
  sleep 45
  heard=$(heard)
  test "$(count "the garden gate is shut")" = 1 && test "$(count "the bins are out")" = 1 || fail "the other agent didn't hear once of each thing he waited for: $heard"
  docker exec ouro-butler cat /home/ouro/AgentBundles/butler.ouro/a2a/public-identity.json | node -e '
    const { did } = JSON.parse(fs.readFileSync(0, "utf8")), heard = JSON.parse(process.argv[1]); process.exit(did && heard.every(({ from }) => from === did) ? 0 : 1)' "$heard" || fail "he wrote to the other agent as somebody else: $heard"
  echo "ok: in turns of his own, he tells another agent of what it asked him to watch and of what he watched by himself, once each" | tee -a "$OUT/shown.txt"
}
# have_release <version>: its image is on this machine. An update deletes the releases before the last one, the made ones too.
have_release() {
  if ! made_here "$1"; then docker pull -q "$REPO:$1"; elif ! docker image inspect "$REPO:$1" >/dev/null 2>&1; then made_release "$BUILT" "$1"; fi
}
# to_release <version>: moves him with the installer, once he has a model that answers on that release.
to_release() {
  have_release "$1"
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
  # A release from before 0.2.0-alpha.114 can't be installed on a new server. One that runs it got there by an update, so he does too.
  FIRST=$FROM
  test "${FROM##*.}" -ge 114 || FIRST=0.2.0-alpha.114
  download "$T/old.sh" "$RELEASES/download/v$FIRST/install.sh" "$FIRST"
  run "$T/old.sh" --version "$FIRST"
  if test "$FIRST" != "$FROM"; then
    echo "== from $FIRST to $FROM, with the server's own upgrade script"
    docker pull -q "$REPO:$FROM"
    "$HERE/model.sh" "$REPO:$FROM"
    mkdir -p "$T/upgrade" && cp /mnt/user/appdata/ouro-authority/package/deploy/unraid/*.{mjs,cjs} "$T/upgrade/"
    /usr/local/bin/node "$T/upgrade/sanctuary-butler-upgrade.mjs" upgrade "$FROM" --no-gate || fail "he could not be moved from $FIRST to $FROM"
  fi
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
    have_release "$BEFORE"
    "$HERE/model.sh" "$REPO:$BEFORE"
  fi
  run /tmp/ouro-butler-install.sh "${OPTIONS[@]}"
  NOW=$(running)
  # A release can come out while this runs, and then either is the newest.
  test "$NOW" = "$BEFORE" || test "$NOW" = "$(newest)" || fail "he runs $NOW, but the newest release is $(newest)"
  BEFORE=$NOW
  answers "after the $WAY"
fi
steady() {
  local began process
  began=$(docker inspect --format '{{.State.StartedAt}} {{.RestartCount}}' ouro-butler) && process=$(telegram_process) && test -n "$process" || fail "he or his Telegram isn't running" >&2
  echo "$began $process"
}
STEADY=$(steady)
sleep 60
test "$(steady)" = "$STEADY" || fail "he or his Telegram started again within a minute, so it is crashing"
if on_v2; then
  echo "== connecting Sonarr, which restarts him"
  ANSWERS=("${MEDIA[@]}"); run /tmp/ouro-butler-install.sh --media; ANSWERS=("${INSTALL[@]}")
else docker restart -t 20 ouro-butler >/dev/null; fi
answers "after a restart"
if on_v2; then everything_else; fi
if on_v2 && test "$WAY" = install; then anthropic_gets_the_key; answers "after that"; fi
if test "$WAY" = update; then
  echo "== and back to $FROM"
  WROTE=; ! on_v2 || WROTE=yes
  to_release "$FROM"
  test "$(running)" = "$FROM" || fail "he runs $(running), not $FROM"
  answers "back on $FROM"
  if test -n "$WROTE"; then
    HOME_FOLDER=/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro
    # kept <when> <file> <words>...: he still has each of these
    kept() { local when=$1 file=$2 words; shift 2; for words in "$@"; do grep -qF -- "$words" "$file" || fail "$when, \"$words\" is gone from $file"; done; echo "ok: $when, he has kept: $*" | tee -a "$OUT/shown.txt"; }
    kept "back on $FROM" "$HOME_FOLDER/desk/_record/notes/blue-pot.md" "blue pot"
    KNOWS=
    if ! on_v2; then knows_an_agent; KNOWS=yes; answers "on $FROM, with another agent he knows"; fi
    echo "== and forward to $BEFORE again"
    BACK=$ASKED
    to_release "$BEFORE"
    test "$(running)" = "$BEFORE" || fail "he runs $(running), not $BEFORE"
    answers "on $BEFORE again"
    kept "on $BEFORE again" "$HOME_FOLDER/desk/_record/notes/blue-pot.md" "blue pot"
    # What was said before he first moved, on the new engine, and while he was back, all in the one chat he goes on in.
    kept "in the chat on $BEFORE again" "$(ls "$HOME_FOLDER"/state/sessions/telegram_4242*.history.json)" "I am here 1." "I see photo number 1" "I am here $BACK."
    test -z "$KNOWS" || tells_the_agent
  fi
fi
# The release this tried. It is marked once every way has passed on the same one.
echo "$BEFORE" > "$OUT/version"
{ echo "ok: $WAY${FROM:+ from $FROM} to $NOW${HOW:+ ($HOW)}"; if test -f "$OUT/shown.txt"; then sed 's/^/- /' "$OUT/shown.txt"; fi; } | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
