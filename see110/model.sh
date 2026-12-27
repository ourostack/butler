#!/bin/bash
# Starts an open model on this machine: llama.cpp's server, pinned, and a model file checked against its hash. Usage: model.sh <repo> <revision> <file> <sha256> [server options]
set -euo pipefail
REPO=$1 REV=$2 FILE=$3 SHA=$4; shift 4
S=ghcr.io/ggml-org/llama.cpp@sha256:997afcc08f53e946733e60c3677171103c47cd0d588b68375f30eca3978a5647
sudo install -d -m 0777 /srv/model /srv/see /srv/see/out; free -m; df -h /srv | tail -1; nproc; lscpu | grep -E 'Model name|Flags' | cut -c1-600
for t in 1 2 3 4; do curl -fsSL -C - -o /srv/model/m.gguf "https://huggingface.co/$REPO/resolve/$REV/$FILE" && break; sleep 10; done
echo "$SHA  /srv/model/m.gguf" | sha256sum -c
docker pull -q "$S"
start() { docker rm -f model >/dev/null 2>&1 || true; docker run -d --name model --network host -v /srv/model:/m:ro "$S" -m /m/m.gguf --host 127.0.0.1 --port 8090 --jinja -np 1 -t "$(nproc)" -c 65536 --seed -1 "$@" >/dev/null
  for i in $(seq 200); do curl -fsS -o /dev/null http://127.0.0.1:8090/health 2>/dev/null && return; sleep 3; done; docker logs model | tail -30; return 1; }
start "$@"; curl -fsS http://127.0.0.1:8090/props > /srv/model/props.json
"$(dirname "$0")/template.sh" /srv/model/props.json /srv/model/t.jinja; start --chat-template-file /m/t.jinja "$@"
{ echo "model: $REPO $FILE revision $REV sha256 $SHA"; echo "server: $S, options: $*"; curl -fsS http://127.0.0.1:8090/props | jq -r '"build \(.build_info), context \(.default_generation_settings.n_ctx) tokens"'; } | tee /srv/see/out/which-model.txt
curl -fsS http://127.0.0.1:8090/props > /srv/see/out/props.json
docker logs model 2>&1 | grep -iE 'n_ctx|buffer size|template|repack' | tail -20; free -m
