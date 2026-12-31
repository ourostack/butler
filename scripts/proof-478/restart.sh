echo "== verified published image"
docker image inspect --format '{{json .RepoDigests}}' "ghcr.io/ourostack/butler:$PROOF_VERSION" | tee "$OUT/image-digest.txt"
ACTUAL=$(docker exec ouro-butler node -p 'require("/opt/ouro/package.json").version')
test "$ACTUAL" = "$PROOF_VERSION" || fail "the wrong release is running"
echo "$ACTUAL" | tee "$OUT/version"
for _ in $(seq 36); do
  test "$(docker inspect --format '{{.State.Health.Status}}' ouro-butler)" != healthy || break
  sleep 5
done
test "$(docker inspect --format '{{.State.Health.Status}}' ouro-butler)" = healthy || fail "release never became healthy"
START=$(docker inspect --format '{{.State.StartedAt}}' ouro-butler)
echo "== edit through the released tool, then keep the same turn running for four minutes"
curl -fsS -o /dev/null -d "Do the long job" http://127.0.0.1:8788/say
EDIT_SEEN=no
for _ in $(seq 45); do
  sleep 10
  if docker exec ouro-butler sh -c 'grep -Fq "Disposable release verification edit." /home/ouro/AgentBundles/*.ouro/mcp/media-mcp.mjs'; then EDIT_SEEN=yes; fi
  docker inspect --format '{{.State.StartedAt}} {{json .State.Health}}' ouro-butler >> "$OUT/health-timeline.jsonl"
  REPLIES=$(curl -fsS http://127.0.0.1:8788/)
  if [[ $REPLIES == *"The long job completed"* || $REPLIES == *"The long job restarted"* ]]; then break; fi
  if test "$PROOF_VERSION" = 0.2.0-alpha.268 && test "$START" != "$(docker inspect --format '{{.State.StartedAt}}' ouro-butler)"; then break; fi
done
curl -fsS http://127.0.0.1:8788/ | tee "$OUT/replies.json"
END=$(docker inspect --format '{{.State.StartedAt}}' ouro-butler)
test -s "$OUT/tool-results.txt" || fail "the model never received a tool result"
grep -q 'edit_file' "$OUT/tool-results.txt" || fail "the edit was never attempted"
test "$EDIT_SEEN" = yes || fail "the edited file was never observed in the live bundle"
if test "$PROOF_VERSION" = 0.2.0-alpha.268; then
  test "$START" != "$END" || fail "the old restart fault was not reproduced"
  grep -q 'package-managed Sanctuary bundle is not ready' "$OUT/health-timeline.jsonl" || fail "the old restart had a different cause"
  echo "OLD: edited bundle failed health checks and the keeper restarted the turn" | tee "$OUT/result.txt"
  exit 0
else
  test "$START" = "$END" || fail "the edited current release restarted during the turn"
  grep -q 'The long job completed in one turn' "$OUT/replies.json" || fail "the current turn did not finish"
  echo "NEW: no restart; the four-minute turn finished" | tee "$OUT/result.txt"
fi
echo "== restart restores the shipped file and retains its reason history"
if test "$PROOF_VERSION" != 0.2.0-alpha.268; then
  docker exec --user 0 ouro-butler sh -c 'set -- /home/ouro/AgentBundles/*.ouro/provider-readiness.json; test "$#" = 1; mv "$1" "$1.proofsaved"'
  python3 "$HERE/../health-failure.py" "$OUT"
  docker exec --user 0 ouro-butler sh -c 'set -- /home/ouro/AgentBundles/*.ouro/provider-readiness.json.proofsaved; test "$#" = 1; mv "$1" "${1%.proofsaved}"'
fi
docker restart -t 20 ouro-butler >/dev/null
answers "after the edit replay"
if docker exec ouro-butler sh -c 'grep -Fq "Disposable release verification edit." /home/ouro/AgentBundles/*.ouro/mcp/media-mcp.mjs'; then fail "the release file was not restored"; fi
curl -fsS -o /dev/null -d "Do the long job again" http://127.0.0.1:8788/say
sleep 45
find /mnt/user/appdata/ouro-butler \( -name 'butler-health-failures.json' -o -name 'butler-starts.json' \) -exec cp {} "$OUT/" \;
for file in $(docker exec ouro-butler find /home/ouro -type f \( -name butler-health-failures.json -o -name butler-starts.json \)); do docker cp "ouro-butler:$file" "$OUT/"; done
test "$PROOF_VERSION" = 0.2.0-alpha.268 || grep -q 'media-mcp.mjs' "$OUT/butler-starts.json"
test "$PROOF_VERSION" = 0.2.0-alpha.268 || grep -q 'package-managed' "$OUT/butler-health-failures.json"
echo "Replay finished on $ACTUAL"
