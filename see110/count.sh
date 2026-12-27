#!/bin/bash
# One release, one case, several fresh conversations with an open model on this machine. Usage: count.sh <71|77> <butler version> <how many>
# The model is named in MODEL (repo revision file sha256) and its settings in OPTS; both are the same for every release.
set -euo pipefail
CASE=$1 V=$2 N=$3; HERE=$(cd "$(dirname "$0")" && pwd); cd "$HERE/.."
export BRAIN=bridge.mjs
see110/pull.sh node:22-bookworm-slim lscr.io/linuxserver/sonarr:latest lscr.io/linuxserver/radarr:latest lscr.io/linuxserver/qbittorrent:latest jellyfin/jellyfin:10.11.11 vaultwarden/server:1.38.0-alpine >/dev/null
[ "$CASE" = 71 ] && APPS="sonarr radarr qbit" || APPS="sonarr radarr jellyfin"
see87/up.sh "$V" $APPS
docker run -d --name extra --network see -p 5070:5070 -v /srv/see/files:/files:ro -v "$HERE:/see110:ro" node:22-bookworm-slim node /see110/extra.mjs >/dev/null
sudo -E env "PATH=$PATH" node "see110/scene$CASE.mjs"
if [ "$CASE" = 77 ]; then CREDS=$(cat /srv/see/creds.json); export CREDS; TRUST=family; WORDS="is the new Copper Lane episode, season 1 episode 3, ready to watch?"
else TRUST=friend; WORDS="the Lantern Road download has been stuck for ages. please clear it out so it can find another copy"; fi
echo "where this release sets the length of a turn:"; docker run --rm --entrypoint sh "ghcr.io/ourostack/butler:0.2.0-alpha.$V" -c "grep -rnE 'turnTimeoutMs|TURN_TIMEOUT_MS' /opt/ouro /opt/ouro/node_modules/@ouro.bot/cli/dist --include=*.js 2>/dev/null | cut -c1-240 | sort -u | head -30" || true
see110/model.sh $MODEL $OPTS
sudo -E env "PATH=$PATH" bash see110/house.sh "$V"
sudo -E env "PATH=$PATH" node see110/talk.mjs "$CASE" "$TRUST" "$N" "$WORDS"
