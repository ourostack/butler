#!/bin/bash
# Makes this machine pass for a home server and runs the public installer on it, as the guide says. Usage: house.sh <version>
# Stand-ins: Telegram, the model, Unraid's API and its cgroup cleaner. The Butler's image and his root service are the released ones, unchanged.
set -euo pipefail
V=0.2.0-alpha.$1; HERE=$(cd "$(dirname "$0")" && pwd); OUT=/srv/see/out
test "${GITHUB_ACTIONS:-}" = true || { echo "only on a GitHub machine" >&2; exit 1; }
mkdir -p "$OUT" /srv/brain /srv/tls /srv/shims; echo '[]' > /srv/brain/plan.json
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=stand-in -addext subjectAltName=DNS:api.telegram.org -keyout /srv/tls/key.pem -out /srv/tls/cert.pem 2>/dev/null; chmod 755 /srv/tls; chmod 644 /srv/tls/cert.pem
# /usr/local/bin/node, where Unraid keeps it, trusting the stand-in's certificate.
N=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")"); rm -rf /usr/local/lib/see-node; cp -a "$N" /usr/local/lib/see-node; chown -R 0:0 /usr/local/lib/see-node; rm -f /usr/local/bin/node
# A compiled program, not a script: the root service checks that its gateway's command line starts with exactly this path.
cc -O2 -static -o /usr/local/bin/node "$HERE/node.c"; chown 0:0 /usr/local/bin/node; chmod 0755 /usr/local/bin/node; /usr/local/bin/node --version
ss -ltnp 'sport = :443' || true; systemctl stop apache2 nginx 2>/dev/null || true
"$HERE/pull.sh" "ghcr.io/ourostack/butler:$V" >/dev/null
for try in 1 2 3 4 5; do # port 443 is sometimes still taken on these machines
  setsid nohup /usr/local/bin/node "$HERE/telegram.mjs" > /srv/telegram.log 2>&1 < /dev/null & sleep 3
  curl -s -o /dev/null http://127.0.0.1:8788/sent && break; cat /srv/telegram.log; ss -ltnp 'sport = :443' || true; systemctl stop apache2 nginx 2>/dev/null || true; fuser -k 443/tcp || true
done
docker run -d --name brain --network host -v "$HERE:/see138:ro" -v /srv/brain:/brain --entrypoint node --user 0:0 "ghcr.io/ourostack/butler:$V" /see138/brain.mjs >/dev/null
echo '127.0.0.1 api.telegram.org' >> /etc/hosts
echo 'version="7.2.3"' > /etc/unraid-version; mkdir -p /mnt/user/appdata /boot/config; install -d -m 0700 /boot/config/plugins /boot/config/plugins/dockerMan; printf '#!/bin/bash\n' > /boot/config/go; echo 'PORT="8787"' > /boot/config/ident.cfg
# Issue 144: Unraid makes these two later. NOFILES=1 leaves them out, as on a new server.
[ "${NOFILES:-}" = 1 ] || { install -d -m 0700 /boot/config/plugins/dockerMan/templates-user; touch /var/lib/docker/unraid-autostart; chown 0:0 /var/lib/docker/unraid-autostart; chmod 0644 /var/lib/docker/unraid-autostart; }
ls -la /boot/config/plugins/dockerMan /var/lib/docker/unraid-autostart || true
printf '#!/bin/bash\necho "{\\"key\\":\\"stand-in-unraid-key\\"}"\n' > /srv/shims/unraid-api
# The installer always uses Anthropic's own address. This adds the stand-in's to that one command, and changes nothing else.
printf '#!/bin/bash\nfor a in "$@"; do if [ "$a" = --api-key-file ]; then exec /usr/bin/docker "$@" --base-url http://127.0.0.1:8787; fi; done\nexec /usr/bin/docker "$@"\n' > /srv/shims/docker
chmod 0755 /srv/shims /srv/shims/*
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh; sha256sum /tmp/ouro-butler-install.sh
if [ "${STAGE2:-}" = 1 ]; then # The released installer's update leaves this file out, so every update stops. This adds it.
  sed -i 's/^  stage_from_image sanctuary-butler-upgrade.mjs$/  stage_from_image sanctuary-butler-upgrade.mjs sanctuary-replay-gate.mjs/' /tmp/ouro-butler-install.sh
  echo "ADDED TO THE UPDATE:"; grep -n 'upgrade.mjs sanctuary-replay-gate.mjs' /tmp/ouro-butler-install.sh
fi
if [ "${SEED:-}" = 1 ]; then # The released installer never makes the vault item runtime/config, and then no new install can finish. This one line makes it.
  sed -i '/--key unraidGraphqlUrl --scope machine/a ouro vault config set --agent "$AGENT" --key unraidGraphqlUrl --scope agent --value "$GRAPHQL_URL" >/dev/null' /tmp/ouro-butler-install.sh
  # Nor does it write down who his owner is, and his Telegram exits without that. This adds the record.
  sed -i '/^ok "owner Telegram id found"/a . /srv/see/owner.sh' /tmp/ouro-butler-install.sh
  cat > /srv/see/owner.sh <<'O'
as_butler mkdir -p -m 0700 "$BUNDLE/friends"
printf '{"id":"11111111-1111-4111-8111-111111111111","name":"Robin","trustLevel":"family","admissionState":"active","initiativePolicy":"proactive","capabilityProfileId":"sanctuary-owner","externalIds":[{"provider":"telegram-user","externalId":"%s","tenantId":"1","linkedAt":"2026-12-27T00:00:00.000Z"}],"tenantMemberships":[],"toolPreferences":{},"notes":{},"totalTokens":0,"createdAt":"2026-12-27T00:00:00.000Z","updatedAt":"2026-12-27T00:00:00.000Z","schemaVersion":1}\n' "$OWNER_ID" | write_butler_file "$BUNDLE/friends/11111111-1111-4111-8111-111111111111.json"
O
  echo "ADDED TO THE INSTALLER:"; grep -n 'owner.sh' /tmp/ouro-butler-install.sh; grep -n -- '--scope agent --value "$GRAPHQL_URL"' /tmp/ouro-butler-install.sh
fi
curl -sS --retry 20 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:8788/sent
setsid nohup "$HERE/record.sh" >/dev/null 2>&1 < /dev/null &
LOG=/srv/install.txt; : > $LOG
answer() { while (($# > 0)); do for _ in $(seq 900); do ! grep -qF -- "$1" $LOG || break; sleep 0.5; done; sleep 0.4; [ "$1" != "send it any message" ] || { curl -sS -o /dev/null -d '{"text":"hello"}' http://127.0.0.1:8788/say; shift 2; continue; }; printf '%s\n' "$2"; shift 2; done; }
answer "Your first name" Robin "call itself" Butler "household or server" "Lantern House" "Anthropic API key (" sk-ant-not-a-real-key "Telegram bot token (" 1:not-a-real-token-only-a-stand-in "send it any message" - "Is that you" y \
  | env "PATH=/srv/shims:/usr/local/bin:$PATH" script -qfec "bash /tmp/ouro-butler-install.sh --version $V" /dev/null 2>&1 | tee $LOG
grep -q 'is running. Say hello' $LOG
# "Running" isn't proof: he has to answer.
sleep 20; echo '[{"when":"Are you there","steps":[],"say":"Yes, I am here."}]' > /srv/brain/plan.json; curl -sS -o /dev/null -d '{"text":"Are you there?"}' http://127.0.0.1:8788/say
for _ in $(seq 60); do curl -s http://127.0.0.1:8788/sent | grep -q 'I am here' && { echo "HE ANSWERS"; exit 0; }; sleep 2; done
echo "HE DOES NOT ANSWER"; curl -s http://127.0.0.1:8788/sent | cut -c1-600; exit 1
