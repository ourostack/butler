#!/usr/bin/env bash
# Checks a built Butler image: scripts/smoke-image.sh <image>. Needs Linux, Docker and sudo, and makes (then removes) the
# host folders his container mounts, so run it on a CI machine, never on a server he lives on.
set -euo pipefail

IMAGE=$1
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")
REFERENCE="ghcr.io/ourostack/butler:$VERSION"
ICON="https://raw.githubusercontent.com/ourostack/butler/main/deploy/unraid/icon.png"
WORK=$(mktemp -d)
MOUNTS=(/mnt/user/appdata/ouro-butler /boot/config/custom/ouro-events/spool /run/ouro-authority)
for folder in "${MOUNTS[@]}"; do test ! -e "$folder" || { echo "$folder exists, so a Butler may live here; not touching this machine" >&2; exit 1; }; done
trap 'docker rm -f ouro-butler >/dev/null 2>&1 || true; sudo rm -rf -- "${MOUNTS[@]}" "$WORK"' EXIT

echo "== his package, the harness and its native parts load, as the user he runs as"
docker run --rm --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m,mode=1777 --entrypoint node "$IMAGE" -e '
  const fs = require("node:fs"), path = require("node:path")
  const assert = require("node:assert")
  assert.equal(process.getuid(), 10001)
  const his = require("/opt/ouro/package.json")
  const harness = "/opt/ouro/node_modules/@ouro.bot/cli"
  assert.equal(his.version, process.argv[1])
  assert.equal(require(`${harness}/package.json`).version, his.dependencies["@ouro.bot/cli"])
  const Database = require(`${harness}/node_modules/better-sqlite3`)
  assert.equal(new Database(":memory:").prepare("SELECT 1 AS ready").get().ready, 1)
  // Every require() in his built files must resolve in the image, the forwards to the harness among them.
  let checked = 0
  for (const entry of fs.readdirSync("/opt/ouro/dist", { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue
    const file = path.join(entry.parentPath, entry.name)
    const load = require("node:module").createRequire(file)
    for (const [, name] of fs.readFileSync(file, "utf8").matchAll(/\brequire\("([^"]+)"\)/gu)) { load.resolve(name); checked += 1 }
  }
  assert.ok(checked > 0)
  assert.equal(fs.existsSync(`${harness}/deploy`) || fs.existsSync(`${harness}/vendor/desk`), false)
  console.log(`ok: Butler ${his.version} on Ouroboros ${his.dependencies["@ouro.bot/cli"]}, ${checked} imports resolve`)
' "$VERSION"

echo "== the v2 engine beside it is the pinned one, runs a turn as him, and isn't his to change"
ENGINE=$(node -p 'require(process.argv[1]).ouroEngine' "$ROOT/package.json")
docker run --rm --entrypoint /bin/sh "$IMAGE" -euc '
  for program in ouro-v2 sense-telegram sense-a2a; do
    file=$(command -v "$program"); test "$file" = "/usr/local/bin/$program"; test "$(stat -c %u:%a "$file")" = 0:755
    case "$("$program" --version)" in "$program $0 "*) ;; *) echo "$program is $("$program" --version), not $0" >&2; exit 1 ;; esac
  done
  mkdir /tmp/smoke.ouro && printf "%s" "{\"name\":\"smoke\",\"version\":2,\"enabled\":true,\"outward\":{\"provider\":\"synthetic\",\"model\":\"synthetic-1\"},\"inner\":{\"provider\":\"synthetic\",\"model\":\"synthetic-1\"}}" > /tmp/smoke.ouro/agent.json
  ouro-v2 run-turn --bundle /tmp/smoke.ouro --synthetic --message hello --json
' "$ENGINE" | tail -c 2000

echo "== the starter files move to the v2 engine and back in it, on two mounts as on a server, the way back with no network"
mkdir -p "$WORK/move/cli"
cp -R "$ROOT/deploy/unraid/sanctuary.ouro" "$WORK/move/bundle"
sudo chown -R 10001:10001 "$WORK/move"
move() { docker run --rm --mount "type=bind,src=$WORK/move/cli,dst=/home/ouro/.ouro-cli" --mount "type=bind,src=$WORK/move/bundle,dst=/home/ouro/AgentBundles/butler.ouro" "${@:2}" --entrypoint node "$IMAGE" /opt/ouro/dist/v2/move-main.js "$1"; }
move to-v2 | grep '"state": "v2"'
sudo test -s "$WORK/move/bundle/state/ouro.db"
move back-to-v1 --network=none | grep '"state": "v1"'
sudo test ! -e "$WORK/move/bundle/state/ouro.db"

echo "== what runs him on that engine loads, and says so when there is nothing to run"
# says <words> <command>...: the command must fail, with these words.
says() {
  local words=$1; shift
  if docker run --rm --entrypoint tini "$IMAGE" -- "$@" --package-managed-agent butler >"$WORK/said" 2>&1; then echo "$* passed with no Butler there" >&2; exit 1; fi
  grep -qF -- "$words" "$WORK/said" || { cat "$WORK/said" >&2; exit 1; }
}
says "Butler is not installed on this server yet." node /opt/ouro/dist/v2/start.js
says "his files aren't there" node /opt/ouro/dist/v2/health-check.js
says "There is no Butler" node /opt/ouro/dist/v2/house-runner.js

echo "== his product loads in the harness, and his healthcheck runs"
docker run --rm --entrypoint node "$IMAGE" -e '
  const { loadProduct } = require("/opt/ouro/node_modules/@ouro.bot/cli/dist/heart/product/active.js")
  loadProduct(require("/opt/ouro/container-runtime.json").product)
'
if docker run --rm --entrypoint node "$IMAGE" /opt/ouro/dist/heart/daemon/container-healthcheck.js --agent butler --package-managed-agent butler >"$WORK/health" 2>&1; then
  echo "the healthcheck passed with no Butler running" >&2; exit 1
fi
if grep -E 'Cannot find module|ERR_|TypeError|ReferenceError|SyntaxError' "$WORK/health"; then exit 1; fi

echo "== a container made from his template passes his container spec"
docker tag "$IMAGE" "$REFERENCE"
sudo mkdir -p /mnt/user/appdata/ouro-butler/{runtime/.ouro-cli,agent/sanctuary.ouro,trust/sanctuary} "${MOUNTS[@]:1}"
docker create --pull=never --name ouro-butler --network host --restart unless-stopped --user 10001:10001 \
  --label net.unraid.docker.managed=dockerman --label "net.unraid.docker.icon=$ICON" \
  --mount type=bind,src=/mnt/user/appdata/ouro-butler/runtime/.ouro-cli,dst=/home/ouro/.ouro-cli \
  --mount type=bind,src=/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro,dst=/home/ouro/AgentBundles/butler.ouro \
  --mount type=bind,src=/boot/config/custom/ouro-events/spool,dst=/run/ouro-events,readonly \
  --mount type=bind,src=/run/ouro-authority,dst=/run/ouro-authority,readonly \
  --mount type=bind,src=/mnt/user/appdata/ouro-butler/trust/sanctuary,dst=/etc/ouro/trust/butler,readonly \
  "$REFERENCE" >/dev/null
ID=$(docker image inspect --format '{{.Id}}' "$REFERENCE")
docker inspect ouro-butler >"$WORK/container.json"
docker image inspect "$ID" >"$WORK/image.json"
cp "$ROOT/deploy/unraid/container-runtime.json" "$ROOT/deploy/unraid/sanctuary.xml" "$WORK/"
sed "s#<Repository>[^<]*#<Repository>$ID#" "$WORK/sanctuary.xml" >"$WORK/exact.xml"
sudo chown -R root:root "$WORK" && sudo chmod -R go= "$WORK"
# Prints the audit's answer and fails when it finds a violation.
audit() {
  sudo docker run --rm --network none --user 0:0 --read-only --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,src=$WORK,dst=/audit,readonly" --entrypoint /opt/ouro/deploy/unraid/audit-container-spec.sh "$IMAGE" "$@" --mount-contract canonical-gateway
}
audit --inspect /audit/container.json --image-inspect /audit/image.json --expected-image "$ID" --expected-image-reference "$REFERENCE" --expected-icon "$ICON"
audit --persistent-template /audit/sanctuary.xml --runtime-policy /audit/container-runtime.json --expected-image-reference "$REFERENCE"
audit --template /audit/exact.xml --runtime-policy /audit/container-runtime.json --expected-image "$ID"
echo "ok: $IMAGE"
