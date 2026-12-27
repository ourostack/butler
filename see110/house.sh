#!/bin/bash
# A whole throwaway Butler on this machine: his vault, his own running program and his door for other agents, set up with the
# same commands as deploy/unraid/install.sh. No Telegram, no Unraid, and a stand-in where the model goes. Usage: house.sh <version>
set -euo pipefail
V=$1; HERE=$(cd "$(dirname "$0")" && pwd)
export IMAGE=ghcr.io/ourostack/butler:0.2.0-alpha.$V A=/mnt/user/appdata/ouro-butler
RT=$A/runtime/.ouro-cli; B=$A/agent/sanctuary.ouro
bash "$HERE/pull.sh" "$IMAGE" >/dev/null
mkdir -p /srv/see/out /srv/brain; echo '[]' > /srv/brain/plan.json
{ echo "asked for: $IMAGE"; docker image inspect --format 'digest: {{index .RepoDigests 0}}  built: {{.Created}}' "$IMAGE"
  docker run --rm --entrypoint node "$IMAGE" -p '"package.json in the image: "+require("/opt/ouro/package.json").version+", harness "+require("/opt/ouro/node_modules/@ouro.bot/cli/package.json").version'; } | tee /srv/see/out/which-copy.txt
AGENT=$(docker image inspect --format '{{json .Config.Entrypoint}}' "$IMAGE" | sed -n 's/.*"--package-managed-agent","\([^"]*\)".*/\1/p')
docker run -d --name brain --network host -v "$HERE:/see110:ro" -v /srv/brain:/brain --entrypoint node --user 0:0 "$IMAGE" "/see110/${BRAIN:-brain.mjs}" >/dev/null
[ "${BRAIN:-}" != bridge.mjs ] || docker run -d --name chores --network host -e PORT=8788 -e LOG=chores -v "$HERE:/see110:ro" -v /srv/brain:/brain --entrypoint node --user 0:0 "$IMAGE" /see110/brain.mjs >/dev/null
install -d -m 0711 /mnt/user /mnt/user/appdata; install -d -m 0755 "$A"; install -d -m 0700 -o 10001 -g 10001 "$A/runtime" "$A/agent" "$RT" "$B" "$RT/bitwarden" "$A/vault"
install -d -m 0755 "$A/trust" "$A/trust/sanctuary" /run/ouro-events /run/ouro-authority "$A/sync" "$A/bundle-backup"
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
printf '{"schemaVersion":1,"machineId":"sanctuary","createdAt":"%s","updatedAt":"%s","hostnameAliases":[]}\n' "$NOW" "$NOW" > "$RT/machine.json"
[ -d /srv/see/unraid ] || { docker create --name stage "$IMAGE" >/dev/null; docker cp -q stage:/opt/ouro/deploy/unraid /srv/see/unraid; }; cp -R /srv/see/unraid/sanctuary.ouro/. "$B/"
mkdir -p "$B/house"; echo '{"publicEndpoints":[],"requiredContainers":[],"ownerName":"Robin","butlerName":"Butler","householdName":"Lantern House"}' > "$B/house/house.json"; echo '# Lantern House' > "$B/house/HOUSE.md"
echo "${CREDS:-{\}}" > "$B/mcp/media-credentials.json"
find "$B" -type d -exec chmod 0700 {} +; find "$B" -type f -exec chmod 0600 {} +; chown -R 10001:10001 "$B" "$RT"
ouro() { docker run --rm -i --network host --user 10001:10001 --mount "type=bind,src=$RT,dst=/home/ouro/.ouro-cli" --mount "type=bind,src=$B,dst=/home/ouro/AgentBundles/$AGENT.ouro" --entrypoint node "$IMAGE" /opt/ouro/dist/heart/daemon/ouro-entry.js "$@"; }
docker run -d --name ouro-butler-vault --network host --user 10001:10001 --mount "type=bind,src=$A/vault,dst=/data" -e ROCKET_ADDRESS=127.0.0.1 -e ROCKET_PORT=8743 -e DOMAIN=http://127.0.0.1:8743 -e SIGNUPS_ALLOWED=true -e SIGNUPS_VERIFY=false -e WEB_VAULT_ENABLED=false vaultwarden/server:1.38.0-alpine >/dev/null
curl -sS --retry 30 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:8743/alive; curl -sS --retry 10 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:8787/health
node -e 'process.stdout.write(`Aa1!${require("node:crypto").randomBytes(32).toString("base64url")}`)' | ouro vault create --agent "$AGENT" --email butler@butler.invalid --server http://127.0.0.1:8743 --store plaintext-file --secret-file /dev/stdin | tail -5
printf 'stand-in-key-not-real' | ouro auth --agent "$AGENT" --provider anthropic --api-key-file /dev/stdin --base-url http://127.0.0.1:8787 </dev/stdin | tail -3
for l in outward inner; do ouro check --agent "$AGENT" --lane $l </dev/null | tail -1; done
for kv in unraidGraphqlUrl=http://127.0.0.1:8787/graphql unraidReadApiKey=stand-in-read unraidWriteApiKey=stand-in-write; do ouro vault config set --agent "$AGENT" --key "${kv%%=*}" --scope machine --value "${kv#*=}" </dev/null | tail -1; done
ouro connect a2a --agent "$AGENT" </dev/null | head -4 || true
node -e 'const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f));c.senses.telegram.enabled=false;if(process.env.CREDS)c.mcpServers={...c.mcpServers,media:{...c.mcpServers?.media,command:"node",args:[`/home/ouro/AgentBundles/${process.argv[2]}.ouro/mcp/media-mcp.mjs`]}};fs.writeFileSync(f,JSON.stringify(c,null,2))' "$B/agent.json" "$AGENT"
chown 10001:10001 "$B/agent.json"
docker run -d --name ouro-butler --network host --user 10001:10001 --mount "type=bind,src=$RT,dst=/home/ouro/.ouro-cli" --mount "type=bind,src=$B,dst=/home/ouro/AgentBundles/$AGENT.ouro" --mount type=bind,src=/run/ouro-events,dst=/run/ouro-events,ro --mount type=bind,src=/run/ouro-authority,dst=/run/ouro-authority,ro --mount "type=bind,src=$A/trust/sanctuary,dst=/etc/ouro/trust/$AGENT,ro" --mount "type=bind,src=$A/sync,dst=/run/ouro-sync,ro" "$IMAGE" >/dev/null
for i in $(seq 60); do CARD=$(docker exec ouro-butler sh -c "ps -eo args | grep 'senses/a2a-entry' | grep -v grep" 2>/dev/null | sed -n 's/.*--base-url \([^ ]*\).*/\1/p; s/.*--port \([0-9]*\).*/http:\/\/127.0.0.1:\1/p' | head -1 || true); [ -n "$CARD" ] && curl -fsS -o /dev/null "$CARD/.well-known/agent-card.json" 2>/dev/null && break; sleep 3; done
echo "card: ${CARD:-none}"; docker ps -a --format '{{.Names}} {{.Status}}'
printf 'AGENT=%s\nCARD=%s\nB=%s\nIMAGE=%s\n' "$AGENT" "${CARD:-}" "$B" "$IMAGE" > /srv/see/house.env
[ -n "$CARD" ] || { docker logs --tail 60 ouro-butler; exit 1; }
