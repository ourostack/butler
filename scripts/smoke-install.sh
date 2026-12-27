#!/usr/bin/env bash
# Runs the real installer against a built image, then the real uninstall: scripts/smoke-install.sh <image>.
# A CI machine is not Unraid, so the Unraid pieces and Telegram's answer are stand-ins. The Anthropic key is made up, so the
# install must stop exactly where the model is first asked, after his vault is made and working.
# It writes to /boot, /etc and /mnt/user: run it on a CI machine only.
set -euo pipefail

IMAGE=$1
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")
test "${GITHUB_ACTIONS:-}" = true || { echo "this changes the machine it runs on; it only runs in GitHub Actions" >&2; exit 1; }
for path in /mnt/user/appdata/ouro-butler /mnt/user/appdata/ouro-authority /boot/config/go /etc/unraid-version; do test ! -e "$path" || { echo "$path exists; not touching this machine" >&2; exit 1; }; done

docker tag "$IMAGE" "ghcr.io/ourostack/butler:$VERSION"
SHIMS=$(mktemp -d)
printf '#!/bin/bash\nif test "$1" = pull && [[ "$2" == ghcr.io/ourostack/butler:* ]]; then exit 0; fi\nexec %s "$@"\n' "$(command -v docker)" > "$SHIMS/docker"
printf '#!/bin/bash\nexit 0\n' > "$SHIMS/unraid-api"
cat > "$SHIMS/telegram.cjs" <<'JS'
const real = globalThis.fetch
globalThis.fetch = (url, ...rest) => String(url).startsWith("https://api.telegram.org/")
  ? Promise.resolve(Response.json({ ok: true, result: { id: 1, username: "smoke_test_bot" } })) : real(url, ...rest)
JS
printf '#!/bin/bash\nexec %s --require %s/telegram.cjs "$@"\n' "$(command -v node)" "$SHIMS" > "$SHIMS/node"
chmod 0755 "$SHIMS" "$SHIMS"/*
echo 'version="7.2.3"' | sudo tee /etc/unraid-version >/dev/null
sudo mkdir -p /mnt/user/appdata /boot/config
printf '#!/bin/bash\necho owner\n' | sudo tee /boot/config/go >/dev/null

# Runs the installer on a terminal and answers each question once it is asked: run <options> <question> <answer> ...
run() {
  local options=$1; shift
  : > "$SHIMS/output"
  while (($# > 0)); do
    for _ in $(seq 600); do ! grep -qF -- "$1" "$SHIMS/output" || break; sleep 0.2; done
    sleep 0.3
    printf '%s\n' "$2"
    shift 2
  done | sudo env "PATH=$SHIMS:$PATH" script -qfec "bash $ROOT/deploy/unraid/install.sh $options" /dev/null 2>&1 | tee "$SHIMS/output" || true
}
install() {
  run "--version $VERSION" "Your first name" Sam "call itself" Butler "household or server" home "Anthropic API key (" sk-ant-not-a-real-key "Telegram bot token (" 1:not-a-real-token
}
wants() { grep -qF -- "$1" "$SHIMS/output" || { echo "::error::expected the output to say: $1" >&2; exit 1; }; }
root() { sudo env "PATH=$SHIMS:$PATH" "$@"; }

echo "== install"
install
wants "ok   vault ready"
wants "STOPPED: Anthropic did not answer with that key"
! grep -qF 'sk-ant-not-a-real-key' "$SHIMS/output" || { echo "::error::the key was printed" >&2; exit 1; }

echo "== his vault answers here and nowhere else, and takes no new accounts"
curl -fsS http://127.0.0.1:8743/alive >/dev/null
ADDRESS=$(hostname -I | awk '{print $1}')
! curl -fsS -m 5 "http://$ADDRESS:8743/alive" >/dev/null 2>&1 || { echo "::error::the vault answers on $ADDRESS" >&2; exit 1; }
SIGNUP=$(curl -sS -X POST http://127.0.0.1:8743/identity/accounts/register/send-verification-email -H 'content-type: application/json' -d '{"email":"other@butler.invalid","name":"other"}')
grep -qi 'not allowed' <<<"$SIGNUP" || { echo "::error::a second account was not refused: $SIGNUP" >&2; exit 1; }

BUNDLE=/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro
RUNTIME=/mnt/user/appdata/ouro-butler/runtime/.ouro-cli
his() { # his <ouro arguments>: his own command, as his container runs it
  docker run --rm -i --network host --user 10001:10001 --mount "type=bind,src=$RUNTIME,dst=/home/ouro/.ouro-cli" \
    --mount "type=bind,src=$BUNDLE,dst=/home/ouro/AgentBundles/butler.ouro" --entrypoint node "$IMAGE" /opt/ouro/dist/heart/daemon/ouro-entry.js "$@"
}
echo "== a secret survives a restart, and a second run of the installer"
printf 'kept' | his vault config set --agent butler --key smoke.test --scope machine --value-file /dev/stdin
docker restart ouro-butler-vault >/dev/null
sleep 3
his vault config status --agent butler --scope machine | tee "$SHIMS/output"
wants smoke.test
install
wants "ok   vault ready"
his vault config status --agent butler --scope machine | tee "$SHIMS/output"
wants smoke.test

echo "== the installer can store the owner's Telegram id, which this install stops short of"
(AGENT=butler OWNER_ID=42; ouro() { his "$@"; }; die() { echo "::error::$*" >&2; exit 1; }
  source <(grep -- '--key telegram.ownerUserId' "$ROOT/deploy/unraid/install.sh"))
his vault config status --agent butler --scope agent | tee "$SHIMS/output"
wants telegram.ownerUserId

echo "== and can write down who his owner is, once however often it runs"
for _ in 1 2; do
  root env AGENT=butler IMAGE="$IMAGE" BUNDLE="$BUNDLE" bash -c "set -euo pipefail; $(sed -n '/^record_owner() {/,/^}/p' "$ROOT/deploy/unraid/install.sh"); record_owner Sam 42 1"
done
sudo sh -c "cat $BUNDLE/friends/*.json" | tee "$SHIMS/output"
test "$(grep -c '"capabilityProfileId": "sanctuary-owner"' "$SHIMS/output")" = 1 || { echo "::error::expected one owner on record" >&2; exit 1; }

echo "== the root service's own way of reading the vault works on it"
root docker run --rm -i --pull=never --network host --user 0:0 --read-only --cap-drop=ALL --cap-add=DAC_OVERRIDE --security-opt=no-new-privileges --entrypoint /bin/sh \
  --mount "type=bind,src=$RUNTIME,dst=/home/ouro/.ouro-cli,readonly" --mount "type=bind,src=$RUNTIME/bitwarden,dst=/home/ouro/.bw-src,readonly" \
  --mount "type=bind,src=$BUNDLE,dst=/home/ouro/AgentBundles/butler.ouro,readonly" \
  --tmpfs /home/ouro/.ouro-cli/bitwarden:rw,nosuid,nodev,noexec,mode=0700 --tmpfs /home/ouro/.config:rw,nosuid,nodev,noexec,mode=0700 --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=0700 \
  "$IMAGE" -c 'cp -r /home/ouro/.bw-src/. /home/ouro/.ouro-cli/bitwarden/ && exec /usr/local/bin/node /opt/ouro/dist/heart/daemon/sanctuary-authority-root-lifecycle.js vault presence' | tee "$SHIMS/output"
wants '"tokenPresent":false'

echo "== uninstall, keeping his files, then deleting them"
run --uninstall "Remove the Butler" y "Delete his files" n
wants "The Butler is off this server."
! docker container inspect ouro-butler-vault >/dev/null 2>&1 || { echo "::error::his vault is still running" >&2; exit 1; }
sudo test -f "$BUNDLE/agent.json"
test "$(sudo cat /boot/config/go)" = "$(printf '#!/bin/bash\necho owner')"

echo "== installing over the kept files finds the same vault"
# The uninstall removed his image, as it should.
docker tag "$IMAGE" "ghcr.io/ourostack/butler:$VERSION"
install
wants "ok   vault ready"
his vault config status --agent butler --scope machine | tee "$SHIMS/output"
wants smoke.test
run --uninstall "Remove the Butler" y "Delete his files" y
sudo test ! -e /mnt/user/appdata/ouro-butler

echo "== started without the installer, he says where to begin"
sudo install -d -m 0700 -o 10001 -g 10001 "$SHIMS/bare"
docker run --rm --user 10001:10001 --mount "type=bind,src=$SHIMS/bare,dst=/home/ouro/AgentBundles/butler.ouro" "$IMAGE" > "$SHIMS/output" 2>&1 && { echo "::error::he started with nothing installed" >&2; exit 1; }
tail -n 1 "$SHIMS/output"
tail -n 1 "$SHIMS/output" | grep -qF 'Butler is not installed on this server yet.' || { echo "::error::the last line does not say what to do" >&2; exit 1; }
echo "ok: $IMAGE installs and uninstalls"
