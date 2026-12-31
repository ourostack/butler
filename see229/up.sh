#!/bin/bash
# Starts the throwaway house. Usage: up.sh <butler version> <service>...
set -euo pipefail
V=$1; shift
HERE=$(cd "$(dirname "$0")" && pwd); W=${W:-/srv/see}
sudo install -d -m 0777 -o "$(id -u)" "$W"
mkdir -p "$W"/{tls,files,downloads,out,media/tv,media/movies,cfg/{sonarr,radarr,qbit/qBittorrent,unmanic,jellyfin},cache}
IMG=ghcr.io/ourostack/butler:0.2.0-alpha.$V
pull() { for i in 1 2 3 4 5 6 7 8; do docker pull -q "$1" && return; sleep $((i * 10)); done; return 1; } # registries refuse a busy moment
pull "$IMG"; pull node:22-bookworm-slim
for s in "$@"; do case $s in sonarr|radarr|prowlarr) pull lscr.io/linuxserver/$s:latest ;; qbit) pull lscr.io/linuxserver/qbittorrent:latest ;; qbittorrent) pull lscr.io/linuxserver/$s:latest ;; unmanic) pull josh5/unmanic:0.4.0 ;; jellyfin) pull jellyfin/jellyfin:10.11.11 ;; esac; done
{
  echo "asked for: $IMG"
  docker image inspect --format 'digest: {{index .RepoDigests 0}}  built: {{.Created}}' "$IMG"
  docker run --rm --entrypoint node "$IMG" -p '"package.json in the image: "+require("/opt/ouro/package.json").version+", harness "+require("/opt/ouro/node_modules/@ouro.bot/cli/package.json").version'
  docker run --rm --entrypoint sha256sum "$IMG" /opt/ouro/deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs /opt/ouro/deploy/unraid/sanctuary-replay-gate.mjs
} | tee "$W/out/which-copy.txt"
AGENT=$(docker image inspect --format '{{json .Config.Entrypoint}}' "$IMG" | sed -n 's/.*"--package-managed-agent","\([^"]*\)".*/\1/p')
docker create --name stage "$IMG" >/dev/null
docker cp -q stage:/opt/ouro/deploy/unraid "$W/unraid"
echo "the image as released, nothing replaced" | tee -a "$W/out/which-copy.txt"
cp -r "$W/unraid/sanctuary.ouro" "$W/bundle"
cat > "$W/bundle/mcp/media-credentials.json" <<J
{"sonarr":{"url":"http://sonarr:8989","apiKey":"0123456789abcdef0123456789abcdef"},"radarr":{"url":"http://radarr:7878","apiKey":"0123456789abcdef0123456789abcdef"},"jellyseerr":{"url":"http://meta:5055","apiKey":"x"},"prowlarr":{"url":"http://prowlarr:9696","apiKey":"0123456789abcdef0123456789abcdef"},"unmanic":{"url":"http://unmanic:8888"}}
J
AGENT=$AGENT node -e '
  const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f,"utf8"));c.mcpServers={...c.mcpServers,media:{...c.mcpServers?.media,command:"node",args:[`/home/ouro/AgentBundles/${process.env.AGENT}.ouro/mcp/media-mcp.mjs`]}};fs.writeFileSync(f,JSON.stringify(c,null,2))' "$W/bundle/agent.json"
sudo chown -R 10001:10001 "$W/bundle"; sudo chmod -R a+rX "$W/bundle"
printf 'IMG=%s\nAGENT=%s\nW=%s\n' "$IMG" "$AGENT" "$W" > "$W/env"
docker network create see >/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=stand-in -addext 'subjectAltName=DNS:skyhook.sonarr.tv,DNS:api.radarr.video' -keyout "$W/tls/key.pem" -out "$W/tls/cert.pem" 2>/dev/null
docker run -d --name meta -e LONG="${LONG:-110}" --network see --network-alias skyhook.sonarr.tv --network-alias api.radarr.video -p 5055:5055 -v "$W/tls:/tls:ro" -v "$W/files:/files:ro" -v "$HERE:/see229:ro" node:22-bookworm-slim node /see229/meta.mjs >/dev/null
mkdir -p "$W/cfg/prowlarr"; for app in sonarr radarr prowlarr; do
  cat > "$W/cfg/$app/config.xml" <<X
<Config><ApiKey>0123456789abcdef0123456789abcdef</ApiKey><AuthenticationMethod>External</AuthenticationMethod><AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired><AnalyticsEnabled>False</AnalyticsEnabled><LogLevel>debug</LogLevel><UpdateMechanism>Docker</UpdateMechanism></Config>
X
done
cat > "$W/cfg/qbit/qBittorrent/qBittorrent.conf" <<'Q'
[BitTorrent]
Session\DefaultSavePath=/downloads/
Session\DHTEnabled=false
Session\LSDEnabled=false
Session\PeXEnabled=false
Session\QueueingSystemEnabled=false
Session\GlobalDLSpeedLimit=20000
Session\SSRFMitigation=false
[LegalNotice]
Accepted=true
[Preferences]
WebUI\AuthSubnetWhitelist=0.0.0.0/0
WebUI\AuthSubnetWhitelistEnabled=true
WebUI\CSRFProtection=false
WebUI\HostHeaderValidation=false
WebUI\Port=8080
Q
chmod -R 777 "$W"/{cfg,downloads,media,cache}
E="-e PUID=$(id -u) -e PGID=$(id -g) -e TZ=Etc/UTC"
for s in "$@"; do case $s in
  sonarr) docker run -d --name sonarr --network see -p 8989:8989 $E -v "$W/cfg/sonarr:/config" -v "$W/media/tv:/tv" -v "$W/downloads:/downloads" lscr.io/linuxserver/sonarr:latest ;;
  radarr) docker run -d --name radarr --network see -p 7878:7878 $E -v "$W/cfg/radarr:/config" -v "$W/media/movies:/movies" -v "$W/downloads:/downloads" lscr.io/linuxserver/radarr:latest ;;
  prowlarr) docker run -d --name prowlarr --network see -p 9696:9696 $E -v "$W/cfg/prowlarr:/config" lscr.io/linuxserver/prowlarr:latest ;;
  qbit) docker run -d --name qbit --network see -p 8080:8080 $E -e WEBUI_PORT=8080 -v "$W/cfg/qbit:/config" -v "$W/downloads:/downloads" lscr.io/linuxserver/qbittorrent:latest ;;
  unmanic) docker run -d --name unmanic --network see -p 8888:8888 $E -v "$W/cfg/unmanic:/config" -v "$W/media/tv:/library/tv" -v "$W/media/movies:/library/movies" -v "$W/cache:/tmp/unmanic" josh5/unmanic:0.4.0 ;;
  jellyfin) docker run -d --name jellyfin --network see -p 8096:8096 -v "$W/cfg/jellyfin:/config" -v "$W/media:/media:ro" jellyfin/jellyfin:10.11.11 ;;
esac; done >/dev/null
echo '127.0.0.1 sonarr radarr prowlarr qbit unmanic jellyfin meta' | sudo tee -a /etc/hosts >/dev/null
command -v ffmpeg >/dev/null && command -v sqlite3 >/dev/null || { sudo apt-get update -qq; sudo apt-get install -y -qq ffmpeg sqlite3 >/dev/null; }

if [ -n "${NEXT:-}" ]; then # the release this household upgrades to: its image, and the Butler's folder with that release's own files
  N=ghcr.io/ourostack/butler:0.2.0-alpha.$NEXT; pull "$N"
  docker create --name stage2 "$N" >/dev/null; docker cp -q stage2:/opt/ouro/deploy/unraid "$W/unraid-next"
  sudo cp -a "$W/bundle" "$W/bundle-next"; sudo cp "$W/unraid-next/sanctuary.ouro/mcp/media-mcp.mjs" "$W/bundle-next/mcp/media-mcp.mjs"
  docker run --rm --entrypoint node "$N" -p '"upgrades to: "+require("/opt/ouro/package.json").version' | tee -a "$W/out/which-copy.txt"
  sudo sha256sum "$W/bundle/mcp/media-mcp.mjs" "$W/bundle-next/mcp/media-mcp.mjs" | tee -a "$W/out/which-copy.txt"
  echo "NEXT=$N" >> "$W/env"
fi
