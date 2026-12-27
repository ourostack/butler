#!/bin/bash
# Runs the installer's own update command, as the guide says, once for each release given, and messages him after each.
# Usage: update.sh <installer> <newest|N>...   Prints one RESULT line a step. A step that is refused doesn't stop the next.
set -uo pipefail
I=$1; shift
test "${GITHUB_ACTIONS:-}" = true || { echo "only on a GitHub machine" >&2; exit 1; }
echo "the installer used: $(sha256sum "$I")"
echo '[{"when":"are you there","say":"Yes, here I am."}]' > /srv/brain/plan.json
sent() { curl -sS http://127.0.0.1:8788/sent | node -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>console.log(JSON.parse(t).filter(x=>/here I am/.test(x.text)).length))'; }
state() { docker inspect --format '{{.Config.Image}} {{.State.Status}}/{{.State.Health.Status}}' ouro-butler; }
n=0
for to in "$@"; do
  # stop-at-<step>-N: the upgrade tool's own rehearsal, which stops after that step and has to put him back.
  if [[ $to = stop-at-* ]]; then
    n=$((n + 1)); rest=${to#stop-at-}; was=$(state); a=$(sent)
    node /mnt/user/appdata/ouro-butler/installer/sanctuary-butler-upgrade.mjs upgrade "0.2.0-alpha.${rest#*-}" --rehearse "${rest%-*}" > /srv/update-$n.txt 2>&1; code=$?
    tail -n 25 /srv/update-$n.txt | cut -c1-420; sleep 30
    curl -sS -o /dev/null -d '{"text":"are you there?"}' http://127.0.0.1:8788/say
    for _ in $(seq 24); do b=$(sent); [ "$b" = "$a" ] || break; sleep 5; done
    echo "RESULT step $n | rehearse $to | was $was | exit $code | now $(state) | answered: $([ "$b" -gt "$a" ] && echo yes || echo NO) | $(grep -aE 'REHEARSAL done|STOPPED|Cannot find|last root failure' /srv/update-$n.txt | tr '\n' ' ' | cut -c1-420)"
    continue
  fi
  n=$((n + 1)); was=$(state); log=/srv/update-$n.txt
  if [ "$to" = newest ]; then args="--update"; else args="--update --version 0.2.0-alpha.$to"; fi
  echo "######## step $n: $args   (he is $was)"
  t=$(date +%s); env "PATH=/srv/shims:/usr/local/bin:$PATH" script -qfec "bash $I $args" /dev/null > "$log" 2>&1; code=$?; t=$(($(date +%s) - t))
  tail -n 75 "$log" | cut -c1-420
  sleep 20; a=$(sent); curl -sS -o /dev/null -d '{"text":"are you there?"}' http://127.0.0.1:8788/say
  for _ in $(seq 24); do b=$(sent); [ "$b" = "$a" ] || break; sleep 5; done
  echo "RESULT step $n | $args | was $was | exit $code after ${t}s | now $(state) | answered: $([ "$b" -gt "$a" ] && echo yes || echo NO) | $(grep -aE 'STOPPED|last root failure|Cannot find module|^UPGRADE done' "$log" | tr -d '\r' | tr '\n' ' ' | cut -c1-420)"
  sleep 20; echo "   half a minute later: $(state), Telegram pids $(pgrep -f telegram-entry.js | tr '\n' ' ')"
done
node -e 'const fs=require("fs"),r="/mnt/user/appdata/ouro-authority/";for(const f of ["activation.json"])console.log(f,fs.readFileSync(r+f,"utf8"));console.log(fs.readdirSync(r).join(" "))'
docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep butler
