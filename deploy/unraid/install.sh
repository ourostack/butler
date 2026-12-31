#!/bin/bash
# Media Server Butler installer for Unraid 7.2 or newer.
#
# Run it as root in the Unraid web terminal. Download it and read it first if you like:
#   curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
#   bash /tmp/ouro-butler-install.sh
# Later, move an installed Butler to the newest release:
#   bash /tmp/ouro-butler-install.sh --update
# Or let him move to newer releases by himself:
#   bash /tmp/ouro-butler-install.sh --auto-update on
# Connect your media apps, or change how he reaches them:
#   bash /tmp/ouro-butler-install.sh --media
# Or take him off this server:
#   bash /tmp/ouro-butler-install.sh --uninstall
#
# What it does, in order (each step says what it is doing as it goes):
#   1. checks this is Unraid 7.2+, as root, with Docker running and no Butler installed yet
#   2. asks for your name, the Butler's name, your Anthropic API key and your Telegram bot token
#      (secrets are read with the terminal's echo off and never appear in a command line)
#   3. pulls the Butler image and seeds the Butler's files under /mnt/user/appdata/ouro-butler
#   4. starts a small vault for his secrets on this server, which only this server can reach, and stores the key in it
#   5. creates two Unraid API keys for the Butler (read-only, and read plus Docker update) and stores them in the vault
#   6. finds your Telegram user id when you message the bot, then installs the root authority that holds the bot
#      token and starts the Butler
#
# Options:
#   --update                    move the installed Butler to the newest release; he goes back to the old one if it fails
#   --auto-update <on|off>      whether he moves to newer releases by himself; off until you switch it on
#   --media                     connect Sonarr, Radarr, Prowlarr, Jellyseerr, Jellyfin, SABnzbd and Deluge; every one is optional
#   --uninstall                 remove him and everything this installer set up; it asks before deleting his files
#   --version <0.2.0-alpha.N>   use this release instead of the newest one
#   --vault-server <url>        keep his secrets on your own Vaultwarden server instead; it must allow new accounts
#   --help                      print this header
set -euo pipefail
umask 077

IMAGE_REPO=ghcr.io/ourostack/butler
APPDATA=/mnt/user/appdata/ouro-butler
RUNTIME=$APPDATA/runtime/.ouro-cli
BUNDLE=$APPDATA/agent/sanctuary.ouro
STAGE=$APPDATA/installer
AUTHORITY=/mnt/user/appdata/ouro-authority
EVENTS=/boot/config/custom/ouro-events
CONTAINER=ouro-butler
# His vault: Vaultwarden, listening only on this server itself. The digest covers amd64 and arm64.
VAULT_CONTAINER=ouro-butler-vault
VAULT_IMAGE=vaultwarden/server:1.38.0-alpine@sha256:2a74f1a9c84a5c51a516e506628b0ceadc4b86d59612857a724f4a0f91aa9707
VAULT_DATA=$APPDATA/vault
VAULT_PORT=8743
VAULT_URL=http://127.0.0.1:$VAULT_PORT
# The machine id keeps the name sanctuary. The agent name is the one the image runs, read once it is pulled (step 3).
MACHINE_ID=sanctuary
AGENT=
TTY=/dev/tty
VERSION=""
UPDATE=""
UNINSTALL=""
MEDIA=""
AUTO_UPDATE=""
VAULT_SERVER=""

say() { printf '\n== %s\n' "$*"; }
ok() { printf '  ok   %s\n' "$*"; }
die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

ask() { # ask <variable> <prompt> [default]
  local answer
  printf '%s%s: ' "$2" "${3:+ [$3]}" > "$TTY"
  IFS= read -r answer < "$TTY" || die "no answer read from the terminal"
  printf -v "$1" '%s' "${answer:-${3:-}}"
}

ask_secret() { # ask_secret <variable> <prompt>
  local answer saved
  saved=$(stty -g < "$TTY")
  printf '%s (input is hidden): ' "$2" > "$TTY"
  stty -echo < "$TTY"
  IFS= read -r answer < "$TTY" || { stty "$saved" < "$TTY"; die "no answer read from the terminal"; }
  stty "$saved" < "$TTY"
  printf '\n' > "$TTY"
  printf -v "$1" '%s' "$answer"
}

confirm() { local reply; ask reply "$1 (y/n)" n; case "$reply" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac; }

while (($# > 0)); do
  case "$1" in
    --update) UPDATE=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --media) MEDIA=1; shift ;;
    --auto-update)
      AUTO_UPDATE="${2:-}"; [[ $AUTO_UPDATE = on || $AUTO_UPDATE = off ]] || die "say --auto-update on or --auto-update off"
      shift 2 ;;
    --version) VERSION="${2:?--version needs a value, for example 0.2.0-alpha.3}"; shift 2 ;;
    --vault-server) VAULT_SERVER="${2:?--vault-server needs a URL}"; shift 2 ;;
    --help|-h) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
CHOSEN=$UPDATE$MEDIA$UNINSTALL${AUTO_UPDATE:+1}
test "$CHOSEN" = "" || test "$CHOSEN" = 1 || die "choose one of --update, --auto-update, --media and --uninstall"

# The ouro CLI from the Butler image, run against the Butler's own files as the Butler's user.
ouro() {
  docker run --rm --pull=never --network host --user 10001:10001 \
    --mount "type=bind,src=$RUNTIME,dst=/home/ouro/.ouro-cli" \
    --mount "type=bind,src=$BUNDLE,dst=/home/ouro/AgentBundles/$AGENT.ouro" \
    --entrypoint node "$IMAGE" /opt/ouro/dist/heart/daemon/ouro-entry.js "$@"
}
ouro_stdin() {
  docker run --rm -i --pull=never --network host --user 10001:10001 \
    --mount "type=bind,src=$RUNTIME,dst=/home/ouro/.ouro-cli" \
    --mount "type=bind,src=$BUNDLE,dst=/home/ouro/AgentBundles/$AGENT.ouro" \
    --entrypoint node "$IMAGE" /opt/ouro/dist/heart/daemon/ouro-entry.js "$@"
}
ouro_interactive() {
  docker run --rm -it --pull=never --network host --user 10001:10001 \
    --mount "type=bind,src=$RUNTIME,dst=/home/ouro/.ouro-cli" \
    --mount "type=bind,src=$BUNDLE,dst=/home/ouro/AgentBundles/$AGENT.ouro" \
    --entrypoint node "$IMAGE" /opt/ouro/dist/heart/daemon/ouro-entry.js "$@" < "$TTY"
}

# His Telegram opens only for an owner on record in his files, so this makes that record: record_owner <name> <Telegram id> <bot id>.
# One from an earlier install is kept, and a new bot is added to it. He has one owner: it changes nothing, and returns 3, when
# his files name somebody else, or know this person as anything but his owner.
record_owner() {
  docker run --rm --pull=never --network=none --user 10001:10001 --mount "type=bind,src=$BUNDLE,dst=/home/ouro/AgentBundles/$AGENT.ouro" \
    --entrypoint node "$IMAGE" -e '
      process.umask(0o077)
      const { FileFriendStore } = require("@ouro.bot/cli/extension/friends")
      const [folder, name, person, bot] = process.argv.slice(1)
      const isOwner = (f) => f.capabilityProfileId === "sanctuary-owner" && f.trustLevel === "family" && f.admissionState === "active" && f.initiativePolicy === "proactive"
      ;(async () => {
        const store = new FileFriendStore(folder), now = new Date().toISOString(), all = await store.listAll()
        const onTelegram = (f, match) => f.externalIds.filter((e) => e.provider === "telegram-user" && match(e))
        const isHim = (f) => onTelegram(f, (e) => e.externalId === person).length > 0
        const known = all.filter((f) => isHim(f) || f.capabilityProfileId === "sanctuary-owner"), [kept] = known
        const link = { provider: "telegram-user", externalId: person, tenantId: bot, linkedAt: now }
        if (kept) {
          const here = onTelegram(kept, (e) => e.tenantId === bot)
          if (known.length > 1 || !isHim(kept) || !isOwner(kept) || here.length > 1 || here.some((e) => e.externalId !== person)) process.exit(3)
          return here.length ? undefined : store.put(kept.id, { ...kept, externalIds: [...kept.externalIds, link], updatedAt: now })
        }
        const id = require("node:crypto").randomUUID()
        await store.put(id, { id, name, trustLevel: "family", admissionState: "active", initiativePolicy: "proactive", capabilityProfileId: "sanctuary-owner",
          externalIds: [link], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: now, updatedAt: now, schemaVersion: 1 })
      })().catch((e) => { console.error(e.message); process.exit(1) })' "/home/ouro/AgentBundles/$AGENT.ouro/friends" "$@" >/dev/null
}

# His folders are his to change, so root never reads or writes there itself: a link he left could point it anywhere.
as_butler() { setpriv --reuid 10001 --regid 10001 --clear-groups "$@"; }
# Write a private file of his from stdin. Nothing on stdin means what made it failed, so the old file stays.
write_butler_file() {
  as_butler sh -c 'umask 077; rm -f "$1.tmp" && cat > "$1.tmp" && test -s "$1.tmp" && mv -f "$1.tmp" "$1" || { rm -f "$1.tmp"; exit 1; }' sh "$1"
}
# Stops when a file an owner may have edited can't be read, and says where. It never prints what is in it, which may be a key.
check_json() {
  test -e "$1" || return 0
  local where
  where=$(as_butler node -e 'try { JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")) } catch (e) { if (e.code) { console.log(e.code); process.exit(1) }; console.log(/line \d+ column \d+/.exec(e.message)?.[0] ?? (/end of JSON/.test(e.message) ? "its end" : "")); process.exit(1) }' "$1") && return 0
  case $where in
    E*) die "his own user can't read $1 ($where). Give it back to him with: chown 10001:10001 $1; every folder above it has to let others pass through too. Nothing was changed" ;;
    *) die "$1 is not valid JSON${where:+ (look near $where)}. Fix it, then run this again; nothing was changed" ;;
  esac
}

# Waits up to a minute for his vault to answer. A running container is not enough: it may be stuck, or the port someone else's.
vault_answers() {
  local answered state
  for _ in $(seq 60); do
    if node -e 'fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$VAULT_URL/alive"; then answered=1; else answered=""; fi
    sleep 1
    # If something else already has the port, the container has stopped by now.
    state=$(docker inspect --format '{{.State.Running}}' "$VAULT_CONTAINER" 2>/dev/null) || return 1
    test "$state" = true || return 1
    test -z "$answered" || return 0
  done
  return 1
}
# Starts his vault. It takes new accounts only while his is being made: start_vault <true|false>
start_vault() {
  local restart=unless-stopped
  test "$1" = false || restart=no
  docker rm -f "$VAULT_CONTAINER" >/dev/null 2>&1 || true
  install -d -m 0700 -o 10001 -g 10001 "$VAULT_DATA"
  docker run -d --name "$VAULT_CONTAINER" --network host --restart "$restart" --user 10001:10001 \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,src=$VAULT_DATA,dst=/data" \
    -e ROCKET_ADDRESS=127.0.0.1 -e "ROCKET_PORT=$VAULT_PORT" -e "DOMAIN=$VAULT_URL" \
    -e "SIGNUPS_ALLOWED=$1" -e SIGNUPS_VERIFY=false -e INVITATIONS_ALLOWED=false -e SHOW_PASSWORD_HINT=false \
    -e WEB_VAULT_ENABLED=false -e SENDS_ALLOWED=false "$VAULT_IMAGE" >/dev/null || return 1
  if vault_answers && test "$(docker inspect --format '{{.RestartCount}}' "$VAULT_CONTAINER")" = 0; then return 0; fi
  docker logs --tail 20 "$VAULT_CONTAINER" >&2 || true
  return 1
}

# ---------------------------------------------------------------------------------------------------------------
say "1. checking this host"
test "$(id -u)" = 0 || die "run this as root (the Unraid web terminal is root)"
# An update asks nothing, so it needs no terminal: cron runs one too.
test -z "$UPDATE" || { : > "$TTY"; } 2>/dev/null || TTY=/dev/null
test -r "$TTY" || die "this installer needs a terminal for its questions; run it in the Unraid web terminal"
test -r /etc/unraid-version || die "this is not Unraid (no /etc/unraid-version)"
UNRAID_VERSION=$(sed -n 's/^version="\([0-9.]*\).*/\1/p' /etc/unraid-version)
IFS=. read -r UNRAID_MAJOR UNRAID_MINOR _ <<< "$UNRAID_VERSION"
if ((UNRAID_MAJOR < 7 || (UNRAID_MAJOR == 7 && UNRAID_MINOR < 2))); then die "Unraid $UNRAID_VERSION is too old; the Butler needs Unraid 7.2 or newer"; fi
ok "Unraid $UNRAID_VERSION"
command -v node >/dev/null || die "node is missing (Unraid 7.2 ships it at /usr/local/bin/node)"
command -v unraid-api >/dev/null || die "unraid-api is missing (Unraid 7.2 ships it)"
docker info >/dev/null 2>&1 || die "Docker is not running; start it in Settings > Docker"
ok "node, unraid-api and Docker are available"

if test -n "$AUTO_UPDATE"; then
  # The program that does it came with the release he runs.
  AUTO_UPDATER=$AUTHORITY/package/deploy/unraid/auto-update.mjs
  test -e "$AUTHORITY/active.json" || die "no installed Butler; run this without --auto-update to install one"
  test -f "$AUTO_UPDATER" || die "the release he runs can't update itself; run this with --update first, then again with --auto-update $AUTO_UPDATE"
  say "2. switching automatic updates $AUTO_UPDATE"
  node "$AUTO_UPDATER" "$AUTO_UPDATE" || die "automatic updates were not switched $AUTO_UPDATE (above)"
  exit 0
fi

# An install or update that didn't finish needs attention before any question is asked.
JOURNAL=/boot/config/custom/ouro-butler/docker-man-template-transaction.json
if test -z "$UNINSTALL$MEDIA"; then
  if test -e "$JOURNAL" || test -e "$AUTHORITY/upgrade.json"; then
    ! pgrep -f '[s]anctuary-butler-upgrade.mjs' >/dev/null || die "an install or update is still running; let it finish"
  fi
  # With his container gone too, --update can't start, and uninstalling would delete what puts the old release back.
  if test -e "$AUTHORITY/upgrade.json" && { test -z "$UPDATE" || ! docker container inspect "$CONTAINER" >/dev/null 2>&1; }; then
    die "an update stopped partway. To put the release he had back, run \`node $STAGE/sanctuary-butler-upgrade.mjs recover\`, then run this with --update"
  fi
  test ! -e "$JOURNAL" || die "a template transaction is pending. If a first install failed, run \`bash /tmp/ouro-butler-install.sh --uninstall\`, choose to keep his files, then install again. If this was an update, seek help before changing anything"
fi

if test -n "$MEDIA"; then
  docker container inspect "$CONTAINER" >/dev/null 2>&1 && test -f "$BUNDLE/agent.json" || die "no installed Butler to connect; run this without --media to install one"
  # The folder he sees his files at, which carries the name his image runs him as.
  HOME_IN_CONTAINER=$(docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' "$CONTAINER" | grep '/AgentBundles/[a-z]*\.ouro$') || die "his container does not mount his files"
  CREDENTIALS=$BUNDLE/mcp/media-credentials.json
  check_json "$BUNDLE/agent.json"
  check_json "$CREDENTIALS"
  # media_app <url|check|save> <app> <default address>: reads the saved address, tries the one given, or saves it. The key is in the environment, never on a command line.
  media_app() {
    FILE=$CREDENTIALS as_butler node -e '
      const fs = require("node:fs"), [action, app, address] = process.argv.slice(1)
      const check = { sonarr: ["/api/v3/system/status", "X-Api-Key"], radarr: ["/api/v3/system/status", "X-Api-Key"], prowlarr: ["/api/v1/system/status", "X-Api-Key"], bookshelf: ["/api/v1/system/status", "X-Api-Key"], jellyseerr: ["/api/v1/settings/main", "X-Api-Key"], jellyfin: ["/System/Info", "X-Emby-Token"], sabnzbd: ["/api?mode=queue&output=json"], deluge: ["/json"] }
      const field = { sonarr: "version", radarr: "version", prowlarr: "version", bookshelf: "version", jellyseerr: "applicationTitle", jellyfin: "Version", sabnzbd: "queue", deluge: "result" }
      const saved = fs.existsSync(process.env.FILE) ? JSON.parse(fs.readFileSync(process.env.FILE, "utf8")) : {}
      const url = (address ?? "").replace(/\/+$/, "")
      // Deluge has a password where the others have a key, and SABnzbd takes its key in the address.
      const secret = app === "deluge" ? "password" : "apiKey"
      const request = () => app === "deluge" ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method: "auth.login", params: [process.env.KEY], id: 1 }) }
        : { headers: { Accept: "application/json", ...(check[app][1] && { [check[app][1]]: process.env.KEY }) } }
      const no = (why) => { console.log(why); process.exit(1) }
      if (action === "url") console.log(saved[app]?.url ?? "")
      else if (action === "save") process.stdout.write(`${JSON.stringify({ ...saved, [app]: { url, [secret]: process.env.KEY } }, null, 2)}\n`)
      else if (!URL.canParse(url)) no("that is not a valid address")
      else if (new URL(url).username || new URL(url).password) no("leave the user name and password out of the address")
      else fetch(url + check[app][0] + (app === "sabnzbd" ? `&apikey=${encodeURIComponent(process.env.KEY)}` : ""), { ...request(), redirect: "manual", signal: AbortSignal.timeout(15000) }).then(async (r) => {
        const text = await r.text()
        let body = null
        try { body = JSON.parse(text) } catch {}
        if (app === "sabnzbd" && r.status === 403 && /hostname/i.test(text)) no("it does not accept that name for the server; use its IP address, or add the name in SABnzbd under Config > Special > host_whitelist")
        if (r.status === 401 || r.status === 403 || (app === "sabnzbd" && /api key/i.test(body?.error))) no("it refused that key")
        if (app === "deluge" && body?.result === false) no("it refused that password")
        if (!r.ok || body === null || typeof body !== "object" || !(field[app] in body) || (app === "deluge" && body.result !== true)) no(`something answered there (HTTP ${r.status}), but not as ${app} does`)
      }).catch((e) => no(e.name === "TimeoutError" ? "nothing answered within 15 seconds" : /CERT|SELF_SIGNED/.test(e.cause?.code) ? "this server does not trust its certificate; use its http:// address" : `nothing answered there (${e.cause?.code ?? e.name})`))
    ' "$@"
  }
  say "2. connecting your media apps"
  printf '\nOnce Sonarr or Radarr is connected, he does three things there without asking you:\n  - he clears stuck downloads and asks for another copy\n  - once a day he looks for films and episodes you monitor but don'\''t have, and downloads them\n  - he deletes a film or episode that is plainly fake: far too short, or a film from before its digital release\n' > "$TTY"
  printf '\nGive the address you open each app at, on this server or another. Press Enter to leave an app as it is.\nEach API key is in that app under Settings > General (in Jellyfin: Dashboard > API Keys; in SABnzbd: Config > General). For Deluge, give the password of its web page.\n' > "$TTY"
  CONNECTED=""
  for LINE in "Sonarr sonarr 8989" "Radarr radarr 7878" "Prowlarr prowlarr 9696" "Jellyseerr jellyseerr 5055" "Jellyfin jellyfin 8096" "SABnzbd sabnzbd 8080" "Deluge deluge 8112" "Bookshelf bookshelf 8787"; do
    read -r NAME APP PORT <<< "$LINE"
    printf '\n' > "$TTY"
    NOW=$(media_app url "$APP")
    SECRET="API key"; test "$APP" != deluge || SECRET=password
    while true; do
      ask URL "$NAME address (${NOW:+now $NOW; }for example http://127.0.0.1:$PORT)" ""
      test -n "$URL" || break
      [[ "$URL" =~ ^https?://[^[:space:]]+$ ]] || { printf '  that address needs to start with http:// or https://\n' > "$TTY"; continue; }
      ask_secret KEY "$NAME $SECRET"
      if ! WHY=$(KEY=$KEY media_app check "$APP" "$URL"); then
        printf '  %s: %s. Try again, or press Enter to skip.\n' "$NAME" "$WHY" > "$TTY"
        continue
      fi
      KEY=$KEY media_app save "$APP" "$URL" | write_butler_file "$CREDENTIALS"
      ok "$NAME is connected"
      CONNECTED=1
      break
    done
  done
  unset KEY
  test -n "$CONNECTED" || { say "done"; printf 'Nothing changed.\n'; exit 0; }
  as_butler node -e '
    const fs = require("node:fs"), config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    config.mcpServers = { ...config.mcpServers, media: { ...config.mcpServers?.media, command: "node", args: [`${process.argv[2]}/mcp/media-mcp.mjs`] } }
    process.stdout.write(`${JSON.stringify(config, null, 2)}\n`)
  ' "$BUNDLE/agent.json" "$HOME_IN_CONTAINER" | write_butler_file "$BUNDLE/agent.json"
  say "3. restarting him so he picks them up"
  docker restart "$CONTAINER" >/dev/null || die "his container did not restart; start it on the Docker tab"
  say "done"
  printf 'Ask him "what is downloading?" in Telegram in a minute or two.\n'
  exit 0
fi

if test -n "$UNINSTALL"; then
  FLASH=/boot/config
  LEFT=""
  left() { LEFT="$LEFT$1"$'\n'; printf '  left %s\n' "$1"; }
  # Unraid's own command deletes a key by name; the names are the ones step 5 of an install makes.
  butler_keys() {
    node -e '
      const fs = require("node:fs"), dir = process.argv[1]
      for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : []) {
        const { name } = JSON.parse(fs.readFileSync(`${dir}/${file}`, "utf8"))
        if (/^Butler R[OW] [0-9]{14}$/.test(name)) console.log(name)
      }' "$FLASH/plugins/dynamix.my.servers/keys"
  }
  ! pgrep -f '[s]anctuary-butler-upgrade.mjs|[a]uto-update.mjs run' >/dev/null || die "an install or update is still running; let it finish, then run this again"
  printf '\nThis stops the Butler and removes his container, his root service, its start-up hooks, and his Unraid API keys.\n' > "$TTY"
  confirm "Remove the Butler from this server" || die "nothing was removed"
  DELETE_FILES=""
  if test -d "$APPDATA"; then
    printf '\nHis files are in %s: what he has learned about your home, and his vault.\nKeep them and a later install picks up where he left off. Deleting them cannot be undone.\n' "$APPDATA" > "$TTY"
    ! confirm "Delete his files too" || DELETE_FILES=1
  fi
  # Where his vault is, when it is an account on a server the owner chose.
  REMOTE_VAULT=$(as_butler node -e 'try { console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).vault.serverUrl) } catch {}' "$BUNDLE/agent.json" | grep -v '^http://127\.0\.0\.1:' || true)

  say "2. stopping him"
  rm -f "$APPDATA/trust/sanctuary/auto-update.json"
  # The flag and the schedule go first: the watchdog would start the service again.
  touch /run/ouro-authority-shutdown
  if CRON=$(crontab -l 2>/dev/null); then
    printf '%s\n' "$CRON" | sed '/gateway-keeper-watchdog/d; /ouro-butler-auto-update/d' | crontab - || left "the gateway-keeper-watchdog and ouro-butler-auto-update lines in root's crontab"
  fi
  pkill -f "^/bin/sh $FLASH/custom/ouro-authority/[g]ateway-supervisor" || true
  pkill -f "$AUTHORITY/[p]ackage/" || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -f "$AUTHORITY/[p]ackage/" >/dev/null || break; sleep 1; done
  pkill -9 -f "$AUTHORITY/[p]ackage/" || true
  for NAME in "$VAULT_CONTAINER" "$CONTAINER" "$CONTAINER-staging" "$CONTAINER-rollback" "$CONTAINER-legacy-evidence" ouro-butler-installer-assets; do
    ! docker container inspect "$NAME" >/dev/null 2>&1 || docker rm -f "$NAME" >/dev/null || left "the container $NAME"
  done
  ok "the Butler and his root service are stopped"

  say "3. removing what the installer set up"
  if test -f "$FLASH/go"; then
    sed -i.butler -e '\#/custom/ouro-authority/#d' -e '\#/custom/ouro-events/bootstrap-spool\.sh#d' -e '/ouro-butler-auto-update/d' "$FLASH/go" && rm -f "$FLASH/go.butler" || left "the ouro lines in $FLASH/go"
  fi
  # Unraid runs this file at shutdown. The owner's own is left alone, or put back if the install moved it aside.
  if grep -q '^# Ouro authority stop hook' "$FLASH/stop" 2>/dev/null; then
    if test -f "$FLASH/stop.before-butler"; then mv -f "$FLASH/stop.before-butler" "$FLASH/stop" || left "your own shutdown script, in $FLASH/stop.before-butler"
    else rm -f "$FLASH/stop"; fi
  elif test -f "$FLASH/stop.before-butler"; then
    left "$FLASH/stop.before-butler, a shutdown script of yours from before he was installed"
  fi
  AUTOSTART=/var/lib/docker/unraid-autostart
  if test -f "$AUTOSTART"; then
    sed -i.butler -E '/^ouro-butler(-rollback|-staging|-legacy-evidence)?([[:space:]]|$)/d' "$AUTOSTART" && rm -f "$AUTOSTART.butler" || left "the ouro-butler line in $AUTOSTART"
  fi
  rm -f "$FLASH/plugins/dockerMan/templates-user/my-ouro-butler.xml" "$FLASH/plugins/dockerMan/templates-user/.my-ouro-butler.xml.ouro-transaction.tmp"
  if mountpoint -q "$EVENTS/spool"; then umount "$EVENTS/spool" || left "the mount $EVENTS/spool"; fi
  rm -f "$EVENTS/bootstrap-spool.sh"
  rmdir "$EVENTS/spool" "$EVENTS" 2>/dev/null || true
  rm -rf "$FLASH/custom/ouro-authority" "$FLASH/custom/ouro-butler" /run/ouro-authority /var/lib/ouro-authority "$AUTHORITY" || left "some of the root service's files (above)"
  # An older service paused Unraid's cgroup cleaner; let it run again.
  REAPER=$(cat /run/cgroup2-unraid.pid 2>/dev/null || true)
  test -z "$REAPER" || kill -CONT "$REAPER" 2>/dev/null || true
  CGROUP=/sys/fs/cgroup/ouro-authority
  test ! -d "$CGROUP" || find "$CGROUP" -depth -type d -exec rmdir {} \; || left "$CGROUP (a restart clears it)"
  rm -f /run/ouro-authority-maintenance /run/ouro-authority-shutdown
  ok "the root service, its start-up hooks and the Docker template are gone"

  KEYS=$(butler_keys) || left "the Butler's Unraid API keys: delete them in Settings > Management Access > API Keys"
  while IFS= read -r NAME; do
    test -n "$NAME" || continue
    if unraid-api apikey --delete --name "$NAME" --json >/dev/null 2>&1 < /dev/null; then ok "deleted the Unraid API key \"$NAME\""
    else left "the Unraid API key \"$NAME\": delete it in Settings > Management Access > API Keys"; fi
  done <<< "$KEYS"
  for REFERENCE in $(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^ghcr\.io/ourostack/(ouroboros-)?butler:' || true); do
    docker rmi "$REFERENCE" >/dev/null 2>&1 || left "the image $REFERENCE (something else uses it)"
  done
  # Fails, rightly, while a vault of the owner's own uses it.
  docker rmi "$VAULT_IMAGE" >/dev/null 2>&1 || true
  if test -n "$DELETE_FILES"; then
    rm -rf "$APPDATA" || left "some of $APPDATA"
    test -e "$APPDATA" || ok "deleted $APPDATA"
  fi

  say "done"
  if test -n "$LEFT"; then printf 'The Butler is stopped, but this is still here:\n%s' "$LEFT"; else printf 'The Butler is off this server.\n'; fi
  test ! -d "$APPDATA" || printf 'His files are still in %s.\n' "$APPDATA"
  printf '\nThese live elsewhere, and only you can close them:\n'
  printf '  - his Telegram bot: send /deletebot to @BotFather\n'
  printf '  - his Anthropic key: delete it at https://console.anthropic.com/settings/keys\n'
  printf '  - the API keys of any media apps you connected, and Deluge'\''s password: make new ones in those apps\n'
  test -z "$REMOTE_VAULT" || printf '  - his vault account: delete it at %s\n' "$REMOTE_VAULT"
  test -z "$LEFT" || exit 1
  exit 0
fi
if test -n "$UPDATE"; then
  docker container inspect "$CONTAINER" >/dev/null 2>&1 && test -e "$AUTHORITY/active.json" || die "no installed Butler to update; run this without --update to install one"
else
  ! docker container inspect "$CONTAINER" >/dev/null 2>&1 || die "an $CONTAINER container already exists; to move it to a newer release, run this with --update. If a first install failed instead, run \`bash /tmp/ouro-butler-install.sh --uninstall\`, choose to keep his files, then install again"
  test ! -e "$AUTHORITY/active.json" || die "a Butler is already installed on this host; to move it to a newer release, run this with --update. If a first install failed instead, run \`bash /tmp/ouro-butler-install.sh --uninstall\`, choose to keep his files, then install again"
  check_json "$BUNDLE/agent.json"
  check_json "$BUNDLE/house/house.json"
  ok "no Butler installed yet"
fi

if test -z "$VERSION"; then
  VERSION=$(node -e 'fetch("https://github.com/ourostack/butler/releases/latest").then(r => { const tag = /\/releases\/tag\/v([^/]+)$/.exec(r.url); if (!tag) throw new Error(r.url); process.stdout.write(tag[1]) }).catch(() => process.exit(1))') \
    || die "could not look up the newest Butler release; pass --version"
fi
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$ ]] || die "version $VERSION does not look like a release version"
IMAGE=$IMAGE_REPO:$VERSION

# The image carries its own setup programs, so each release is installed by the code it was tested with.
stage_from_image() {
  local assets=ouro-butler-installer-assets file
  docker rm -f "$assets" >/dev/null 2>&1 || true
  docker create --name "$assets" "$IMAGE" >/dev/null
  for file in "$@"; do docker cp "$assets:/opt/ouro/deploy/unraid/$file" "$STAGE/${file##*/}" >/dev/null; done
  docker rm -f "$assets" >/dev/null
  chown 0:0 "$STAGE"/*; chmod 0700 "$STAGE"/*
}
# Runs a phase that outlives this terminal, and follows its log.
run_detached() { # run_detached <log> <phase> [arguments]
  local log=$1 pid; shift
  printf 'This runs on even if this terminal closes; its log is %s.\n' "$log" > "$TTY"
  setsid nohup "${UPGRADE[@]}" "$@" > "$log" 2>&1 < /dev/null &
  pid=$!
  tail -n +1 --pid="$pid" -f "$log"
  wait "$pid"
}
# The upgrade tool looks in the replay gate for other work under way, so it can't run without that file beside it.
UPGRADE_FILES=(sanctuary-butler-upgrade.mjs sanctuary-replay-gate.mjs docker-man-template-xml.cjs)
UPGRADE=(node "$STAGE/sanctuary-butler-upgrade.mjs")

if test -n "$UPDATE"; then
  say "2. updating to Butler $VERSION"
  docker pull "$IMAGE" >/dev/null || die "could not pull $IMAGE"
  # A newer installer may bring a newer vault. $VAULT_DATA.updating is a full copy from before, kept until the new one works;
  # then it becomes $VAULT_DATA.before-update. Going back only renames folders, so a full disk can't stop it.
  put_vault_back() {
    docker rm -f "$VAULT_CONTAINER" >/dev/null 2>&1 || true
    local failed; failed=$VAULT_DATA.failed-$(date +%Y%m%d%H%M%S)
    test ! -e "$VAULT_DATA" || mv "$VAULT_DATA" "$failed" || return 1
    mv "$VAULT_DATA.updating" "$VAULT_DATA" || return 1
    ok "an update of his vault didn't work, so his vault is as it was before it"
    test ! -e "$failed" || ok "what that update left is in $failed; it may hold keys saved since, so keep it until he is well"
  }
  keep_vault_copy() { rm -rf "$VAULT_DATA.before-update" && mv "$VAULT_DATA.updating" "$VAULT_DATA.before-update"; }
  RUNNING_VAULT=$(docker inspect --format '{{.Config.Image}} {{.State.Running}}' "$VAULT_CONTAINER" 2>/dev/null) || RUNNING_VAULT=""
  if test -d "$VAULT_DATA.updating"; then
    # An earlier update stopped partway. If his vault answers, it had worked, and he may have used it since: keep that one.
    if vault_answers; then keep_vault_copy
    else
      put_vault_back || die "his vault could not be put back (above); the copy from before is in $VAULT_DATA.updating"
      RUNNING_VAULT="${RUNNING_VAULT% *} false"
    fi
  fi
  if test -d "$VAULT_DATA" && { test "$RUNNING_VAULT" != "$VAULT_IMAGE true" || ! vault_answers; }; then
    docker pull "$VAULT_IMAGE" >/dev/null || die "could not pull $VAULT_IMAGE"
    OLD_VAULT_IMAGE=${RUNNING_VAULT% *}
    docker stop "$VAULT_CONTAINER" >/dev/null 2>&1 || true
    rm -rf "$VAULT_DATA.copying"
    if ! cp -a "$VAULT_DATA" "$VAULT_DATA.copying"; then
      rm -rf "$VAULT_DATA.copying"
      docker start "$VAULT_CONTAINER" >/dev/null 2>&1 || true
      die "could not copy his vault before updating it (above); it was left as it is"
    fi
    mv "$VAULT_DATA.copying" "$VAULT_DATA.updating"
    if ! start_vault false; then
      put_vault_back || die "his vault did not start; its data is in $VAULT_DATA.updating, and running this again puts it back"
      VAULT_IMAGE=${OLD_VAULT_IMAGE:-$VAULT_IMAGE}
      start_vault false || die "his vault did not start, on the new version or the old one (above). Its data is safe in $VAULT_DATA"
      die "the new vault did not start (above), so the one from before is running again; he was not updated"
    fi
    keep_vault_copy
    test "${OLD_VAULT_IMAGE:-$VAULT_IMAGE}" = "$VAULT_IMAGE" || docker rmi "$OLD_VAULT_IMAGE" >/dev/null 2>&1 || true
    ok "his vault is up to date"
  fi
  install -d -m 0700 -o 0 -g 0 "$STAGE"
  stage_from_image "${UPGRADE_FILES[@]}"
  # A release made before #165 was fixed can't take him back to itself with its own tool. The running release's can, if it was made since.
  # Nor can one from before the v2 engine put his files back when he runs on that engine now.
  on_v2() { docker inspect --format '{{json .Config.Entrypoint}}' "$CONTAINER" | grep -q '/dist/v2/'; }
  can_go_back() { grep -q beginningLifecycle "$STAGE/sanctuary-butler-upgrade.mjs" && { grep -q putBundleBackOnV1 "$STAGE/sanctuary-butler-upgrade.mjs" || ! on_v2; }; }
  if ! can_go_back; then
    # After an update that was cut off, his container may already name the release he was going to; the update's record names the one he left.
    LEFT=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).from.imageReference' "$AUTHORITY/upgrade.json" 2>/dev/null) \
      || LEFT=$(docker inspect --format '{{.Config.Image}}' "$CONTAINER")
    IMAGE=$LEFT stage_from_image "${UPGRADE_FILES[@]}"
    can_go_back || stage_from_image "${UPGRADE_FILES[@]}"
  fi
  # The live checks need test accounts and model calls that only the maintainers' server has.
  LOG=/var/log/ouro-butler-update.log
  run_detached "$LOG" upgrade "$VERSION" --no-gate || die "the update did not finish; what happened is above and in $LOG"
  "${UPGRADE[@]}" verify || die "Butler $VERSION is running, but verify found a problem (above)"
  say "done"
  printf 'Butler %s is running.\n' "$VERSION"
  exit 0
fi
ok "installing Butler $VERSION"

# ---------------------------------------------------------------------------------------------------------------
say "2. a few questions"
printf 'The Butler lives on this server and talks to you on Telegram. You can change any name later in\n%s/house/house.json.\n\n' "$BUNDLE" > "$TTY"
ask OWNER_NAME "Your first name" ""
test -n "$OWNER_NAME" || die "a name is needed so the Butler knows who it works for"
ask BUTLER_NAME "What should the Butler call itself" "Butler"
ask HOUSEHOLD_NAME "A name for this household or server" "$(hostname)"
if test -n "$VAULT_SERVER"; then
  printf '\nThe Butler gets his own account on %s, so use an email address no other account there uses.\n' "$VAULT_SERVER" > "$TTY"
  ask VAULT_EMAIL "Vault account email" ""
  [[ "$VAULT_EMAIL" == *@*.* ]] || die "that does not look like an email address"
fi
printf '\nThe Butler thinks with Anthropic models. Create an API key at https://console.anthropic.com/settings/keys\n' > "$TTY"
ask_secret ANTHROPIC_KEY "Anthropic API key"
[[ "$ANTHROPIC_KEY" == sk-ant-* ]] || die "Anthropic API keys start with sk-ant-"
printf '\nCreate a Telegram bot for the Butler: message @BotFather, send /newbot, and copy the token it gives you.\n' > "$TTY"
ask_secret BOT_TOKEN "Telegram bot token"
[[ "$BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || die "that does not look like a Telegram bot token (digits, a colon, then letters)"
BOT_INFO=$(TOKEN="$BOT_TOKEN" node -e '
  fetch(`https://api.telegram.org/bot${process.env.TOKEN}/getMe`).then(r => r.json()).then(b => {
    if (!b.ok) process.exit(2)
    process.stdout.write(`${b.result.id}\t${b.result.username}`)
  }).catch(() => process.exit(1))') || die "Telegram did not accept that bot token"
BOT_USERNAME=${BOT_INFO#*$'\t'}
ok "Telegram knows the bot @$BOT_USERNAME"

# ---------------------------------------------------------------------------------------------------------------
say "3. Butler image and files"
docker pull "$IMAGE" >/dev/null || die "could not pull $IMAGE"
ok "pulled $IMAGE"
# The Butler name the image runs: its ENTRYPOINT's --package-managed-agent (butler from M2 on, sanctuary before it), as
# src/heart/butler-agent.ts butlerNameFromEntrypoint reads it. The host folder keeps its name; only the mount target follows.
AGENT=$(docker image inspect --format '{{json .Config.Entrypoint}}' "$IMAGE" | sed -n 's/.*"--package-managed-agent","\([^"]*\)".*/\1/p') \
  || die "could not read the Butler's name from $IMAGE"
case "$AGENT" in butler | sanctuary) ;; *) AGENT=sanctuary ;; esac
# The root service mounts $RUNTIME/bitwarden to change his vault, and a mount of a missing folder fails.
install -d -m 0700 -o 10001 -g 10001 "$APPDATA" "$APPDATA/runtime" "$APPDATA/agent" "$RUNTIME" "$BUNDLE"
as_butler test -w "$BUNDLE" || die "his own user can't reach $BUNDLE; every folder above it has to let others pass through (chmod o+x)"
as_butler mkdir -p -m 0700 "$RUNTIME/bitwarden"
install -d -m 0700 -o 0 -g 0 "$AUTHORITY" "$STAGE"
if test ! -f "$RUNTIME/machine.json"; then
  NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  printf '{\n  "schemaVersion": 1,\n  "machineId": "%s",\n  "createdAt": "%s",\n  "updatedAt": "%s",\n  "hostnameAliases": []\n}\n' "$MACHINE_ID" "$NOW" "$NOW" | write_butler_file "$RUNTIME/machine.json"
fi
if test ! -f "$BUNDLE/agent.json"; then
  test -z "$(find "$BUNDLE" -mindepth 1 -print -quit)" || die "$BUNDLE has files but no agent.json; move it aside and run the installer again"
  docker run --rm --pull=never --network=none --user 10001:10001 \
    --mount "type=bind,src=$BUNDLE,dst=/home/ouro/AgentBundles/$AGENT.ouro" \
    --entrypoint /bin/sh "$IMAGE" -ceu '
      cp -R /opt/ouro/deploy/unraid/sanctuary.ouro/. "$1/"
      find "$1" -type d -exec chmod 0700 {} +
      find "$1" -type f -exec chmod 0600 {} +' seed "/home/ouro/AgentBundles/$AGENT.ouro"
fi
ok "Butler files seeded in $BUNDLE"
as_butler mkdir -p -m 0700 "$BUNDLE/house"
OWNER_NAME=$OWNER_NAME BUTLER_NAME=$BUTLER_NAME HOUSEHOLD_NAME=$HOUSEHOLD_NAME as_butler node -e '
  const fs = require("node:fs"), file = process.argv[1]
  const kept = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { publicEndpoints: [], requiredContainers: [] }
  const house = { ...kept, ownerName: process.env.OWNER_NAME, butlerName: process.env.BUTLER_NAME, householdName: process.env.HOUSEHOLD_NAME }
  process.stdout.write(`${JSON.stringify(house, null, 2)}\n`)' "$BUNDLE/house/house.json" | write_butler_file "$BUNDLE/house/house.json"
if test ! -f "$BUNDLE/house/HOUSE.md"; then
  printf '# %s\n\n%s owns this Unraid server and is the person %s works for.\n\nAdd anything the Butler should know about this household here: who lives here, what each container is for, what matters most. The Butler reads this file at the start of every conversation.\n' \
    "$HOUSEHOLD_NAME" "$OWNER_NAME" "$BUTLER_NAME" | write_butler_file "$BUNDLE/house/HOUSE.md"
fi
ok "house description written to $BUNDLE/house"

stage_from_image "${UPGRADE_FILES[@]}" ouro-events/bootstrap-spool.sh
bash "$STAGE/bootstrap-spool.sh" --install-only
bash "$EVENTS/bootstrap-spool.sh" --mount
ok "event spool mounted and registered to mount at boot"

# ---------------------------------------------------------------------------------------------------------------
say "4. vault and model provider"
# Whether his unlock phrase is on this server. Anything but a clear answer stops here: a vault is never replaced on a guess.
has_phrase() {
  local status
  status=$(ouro vault status --agent "$AGENT" --store plaintext-file 2>&1) || true
  case "$status" in
    *"local unlock: available"*) return 0 ;;
    *"local unlock: missing"* | *"local unlock: not checked"*) return 1 ;;
    *) printf '%s\n' "$status" >&2; die "could not tell whether he already has a vault (above). It was left as it is; run the installer again to retry" ;;
  esac
}
if has_phrase; then
  HAS_VAULT=1
  AT=$(as_butler node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).vault.serverUrl.replace(/\/+$/, ""))' "$BUNDLE/agent.json") || die "could not read where his vault is from $BUNDLE/agent.json"
  WANTED=${VAULT_SERVER:-$VAULT_URL}
  if test "$AT" != "${WANTED%/}"; then
    if test "$AT" = "$VAULT_URL"; then die "his vault is already on this server; run this again without --vault-server"; fi
    die "his vault is already at $AT; run this again with --vault-server $AT"
  fi
else
  HAS_VAULT=""
fi
if test -n "$VAULT_SERVER"; then
  if test -z "$HAS_VAULT"; then
    printf 'Creating his account. Choose an unlock phrase and keep it somewhere safe: it opens the vault if this server is lost.\n' > "$TTY"
    ouro_interactive vault create --agent "$AGENT" --email "$VAULT_EMAIL" --server "$VAULT_SERVER" --store plaintext-file || true
  fi
else
  docker pull "$VAULT_IMAGE" >/dev/null || die "could not pull $VAULT_IMAGE"
  if test -z "$HAS_VAULT"; then
    docker rm -f "$VAULT_CONTAINER" >/dev/null 2>&1 || true
    # Left by a run that stopped before his phrase was saved. It can't be opened, and it is still not ours to delete.
    if test -e "$VAULT_DATA"; then
      ASIDE=$VAULT_DATA.unopened-$(date +%Y%m%d%H%M%S)
      mv "$VAULT_DATA" "$ASIDE"
      ok "a vault with no saved phrase was here; it is now $ASIDE"
    fi
    start_vault true || die "his vault did not start (above); it needs port $VAULT_PORT on this server"
    # Nobody has to remember this phrase: it is kept beside the vault it opens, where the Butler and root can read it.
    MADE=$(node -e 'process.stdout.write(`Aa1!${require("node:crypto").randomBytes(32).toString("base64url")}`)' \
      | ouro_stdin vault create --agent "$AGENT" --email butler@butler.invalid --server "$VAULT_URL" --store plaintext-file --secret-file /dev/stdin 2>&1) || true
    has_phrase || printf '%s\n' "$MADE" >&2
  else
    test -s "$VAULT_DATA/db.sqlite3" || die "his unlock phrase is here, but his vault is not. Put $VAULT_DATA back from your backup (or from $VAULT_DATA.updating, if that is there), or run this with --uninstall and delete his files to start over"
  fi
  start_vault false || die "his vault did not start (above); it needs port $VAULT_PORT on this server"
fi
has_phrase || die "creating the vault did not finish (above); run the installer again to retry"
ok "vault ready"
printf '%s' "$ANTHROPIC_KEY" | ouro_stdin auth --agent "$AGENT" --provider anthropic --api-key-file /dev/stdin >/dev/null \
  || die "storing the Anthropic key failed"
unset ANTHROPIC_KEY
for LANE in outward inner; do
  # The answer is in what it prints: up to harness 0.1.0-alpha.2699 it exits 0 even when the provider refuses the key.
  ANSWER=$(ouro check --agent "$AGENT" --lane "$LANE" 2>&1) || true
  case "$(tail -n 1 <<< "$ANSWER")" in
    *": ready") ;;
    *) tail -n 1 <<< "$ANSWER" >&2; die "Anthropic did not answer with that key. Check the key and your account's credit, then run the installer again" ;;
  esac
done
ok "Anthropic key stored in the vault, and Anthropic answers"

# ---------------------------------------------------------------------------------------------------------------
say "5. Unraid API access"
PORT=$(sed -n 's/^PORT="\{0,1\}\([0-9]*\)"\{0,1\}$/\1/p' /boot/config/ident.cfg 2>/dev/null | head -1)
GRAPHQL_URL="http://127.0.0.1${PORT:+$( [ "$PORT" = 80 ] || printf ':%s' "$PORT")}/graphql"
READ_PERMISSIONS="ARRAY:READ_ANY,DASHBOARD:READ_ANY,DISK:READ_ANY,DOCKER:READ_ANY,INFO:READ_ANY,LOGS:READ_ANY,NOTIFICATIONS:READ_ANY,SHARE:READ_ANY,VARS:READ_ANY"
STAMP=$(date +%Y%m%d%H%M%S)
create_unraid_key() { # create_unraid_key <name> <permissions> <vault field>
  # Unraid 7.2's CLI refuses --permissions without a role ("Invalid data structure"); GUEST adds only own-profile access.
  unraid-api apikey --create --name "$1" --roles GUEST --permissions "$2" --description "Butler $3" --json 2>/dev/null \
    | node -e '
        let text = ""; process.stdin.on("data", (c) => text += c).on("end", () => {
          const start = text.indexOf("{"); if (start < 0) process.exit(1)
          const key = JSON.parse(text.slice(start)).key; if (typeof key !== "string" || !key) process.exit(1)
          process.stdout.write(key) })' \
    | ouro_stdin vault config set --agent "$AGENT" --key "$3" --scope machine --value-file /dev/stdin >/dev/null \
    || die "creating the Unraid API key $1 failed"
}
create_unraid_key "Butler RO $STAMP" "$READ_PERMISSIONS" unraidReadApiKey
create_unraid_key "Butler RW $STAMP" "$READ_PERMISSIONS,DOCKER:UPDATE_ANY" unraidWriteApiKey
ouro vault config set --agent "$AGENT" --key unraidGraphqlUrl --scope machine --value "$GRAPHQL_URL" >/dev/null
ok "API keys \"Butler RO $STAMP\" and \"Butler RW $STAMP\" created (see Settings > Management Access > API Keys)"

# ---------------------------------------------------------------------------------------------------------------
say "6. Telegram and the root authority"
test ! -L "$AUTHORITY/incoming-token" || die "$AUTHORITY/incoming-token is a link; remove it and run again"
printf '%s' "$BOT_TOKEN" > "$AUTHORITY/incoming-token.tmp.$$"
chmod 0600 "$AUTHORITY/incoming-token.tmp.$$"
mv -f "$AUTHORITY/incoming-token.tmp.$$" "$AUTHORITY/incoming-token"
unset BOT_TOKEN
printf '\nOpen Telegram, find @%s and send it any message (for example "hello"). Waiting up to 3 minutes...\n' "$BOT_USERNAME" > "$TTY"
OWNER_INFO=$(node -e '
  const token = require("node:fs").readFileSync(process.argv[1], "utf8").trim()
  const api = (method, query) => fetch(`https://api.telegram.org/bot${token}/${method}?${query}`).then((r) => r.json())
  const deadline = Date.now() + 180000
  ;(async () => {
    while (Date.now() < deadline) {
      const body = await api("getUpdates", "timeout=20&allowed_updates=%5B%22message%22%5D").catch(() => null)
      const updates = body && body.ok ? body.result : []
      const latest = updates.filter((u) => u.message && u.message.chat && u.message.chat.type === "private" && u.message.from).pop()
      if (latest) {
        await api("getUpdates", `offset=${latest.update_id + 1}&timeout=0`).catch(() => null)
        const from = latest.message.from
        process.stdout.write(`${from.id}\t${from.first_name || ""}${from.username ? ` (@${from.username})` : ""}`)
        return
      }
      if (body && body.ok === false) { process.stderr.write(`Telegram: ${body.description}\n`); process.exit(2) }
    }
    process.exit(1)
  })()' "$AUTHORITY/incoming-token") || die "no message reached the bot; run the installer again and message the bot when asked"
OWNER_ID=${OWNER_INFO%%$'\t'*}
confirm "The message came from ${OWNER_INFO#*$'\t'}. Is that you" || die "only the owner should message the bot during install; run the installer again"
# His Telegram starts only once his vault has settings of this scope, and nothing else here makes any.
ouro vault config set --agent "$AGENT" --key telegram.ownerUserId --scope agent --value "$OWNER_ID" >/dev/null || die "storing your Telegram id in his vault failed"
STATUS=0; record_owner "$OWNER_NAME" "$OWNER_ID" "${BOT_INFO%%$'\t'*}" || STATUS=$?
test "$STATUS" != 3 || die "his files in $BUNDLE/friends name somebody else as his owner, or say that Telegram account is not. If you are his owner now, move that folder aside and run the installer again; he then starts without what he knows about people"
test "$STATUS" = 0 || die "writing down that you are his owner failed (above)"
ok "owner Telegram id found, and he knows you as his owner"

"${UPGRADE[@]}" preflight "$VERSION" --fresh || die "preflight found a problem (above); nothing has been installed yet"
"${UPGRADE[@]}" prepare "$VERSION" --fresh --owner-id "$OWNER_ID" || die "prepare found a problem (above)"
LOG=/var/log/ouro-butler-install.log
printf 'Installing the authority and starting the Butler.\n' > "$TTY"
run_detached "$LOG" install "$VERSION" || die "the install stopped with a problem; the output above, also in $LOG, says whether he is installed and what to do next. If it doesn't, run \`bash /tmp/ouro-butler-install.sh\` again and it will say"
"${UPGRADE[@]}" verify || die "the Butler is installed but verify found a problem (above)"

say "done"
printf 'Butler %s is running. Say hello to @%s on Telegram.\n' "$VERSION" "$BOT_USERNAME"
printf 'Tell it about your household in %s/house/HOUSE.md.\n' "$BUNDLE"
printf 'His secrets and memory are in %s; include it in your backups.\n' "$APPDATA"
