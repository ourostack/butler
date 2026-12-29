#!/bin/bash
# Each second: which Butler is there, how often Docker restarted him, and his health. A line is written when it changes.
last=""
( while :; do case "$(docker inspect --format "{{.RestartCount}}" ouro-butler 2>/dev/null)" in ""|0) ;; *) docker logs ouro-butler > /srv/see/out/crash.new 2>&1 && test -s /srv/see/out/crash.new && mv /srv/see/out/crash.new /srv/see/out/crash.log;; esac; sleep 0.3; done ) &
while :; do
  now=$(docker inspect --format '{{.Config.Image}} {{.State.Status}} restarts={{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{end}} exit={{.State.ExitCode}}' ouro-butler 2>/dev/null || echo "no Butler container")
  [ "$now" = "$last" ] || echo "$(date -u +%T) ${now#ghcr.io/ourostack/}" >> /srv/see/out/timeline.txt; last=$now; sleep 0.5
done
