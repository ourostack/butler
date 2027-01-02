#!/usr/bin/env bash
# Points him at the stand-in model: model.sh <image he will run>. The v2 engine takes an address other than the provider's own only for
# GitHub Copilot, so on that engine his models are Copilot's, which answer in Anthropic's words; before it they are Anthropic's.
set -euo pipefail
HOME_FOLDER=/mnt/user/appdata/ouro-butler
AGENT_JSON=$HOME_FOLDER/agent/sanctuary.ouro/agent.json
PROVIDER=anthropic
if [[ $(docker image inspect --format '{{json .Config.Entrypoint}}' "$1") == *"/dist/v2/start.js"* ]]; then
  PROVIDER=github-copilot
  docker run --rm --pull=never --network host --user 10001:10001 --mount "type=bind,src=$HOME_FOLDER/runtime/.ouro-cli,dst=/home/ouro/.ouro-cli" \
    --mount "type=bind,src=$HOME_FOLDER/agent/sanctuary.ouro,dst=/home/ouro/AgentBundles/butler.ouro" --entrypoint node "$1" -e '
      require("/opt/ouro/node_modules/@ouro.bot/cli/dist/heart/provider-credentials.js").upsertProviderCredential({
        agentName: "butler", provider: "github-copilot", provenance: { source: "manual" },
        credentials: { githubToken: "made-up-copilot-token" }, config: { baseUrl: "http://127.0.0.1:8787" },
      }).then(() => process.exit(0), (error) => { console.error(error.message); process.exit(1) })' >/dev/null
fi
node -e '
  const fs = require("node:fs"), [file, provider] = process.argv.slice(1), settings = JSON.parse(fs.readFileSync(file, "utf8"))
  for (const lane of ["humanFacing", "agentFacing", "outward", "inner"]) if (settings[lane]) settings[lane].provider = provider
  fs.writeFileSync(file, JSON.stringify(settings, null, 2))' "$AGENT_JSON" "$PROVIDER"
echo "his models are $PROVIDER's now"
