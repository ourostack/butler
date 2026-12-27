#!/bin/bash
# Makes his Telegram "keep crashing": ends it each time it has lived this many seconds. Usage: killer.sh <seconds> <only on this alpha number>
# The Butler, his health check and the installer are the released ones; only this one process is ended, from outside.
N=0
while true; do
  case "$(docker inspect ouro-butler --format '{{.Config.Image}}' 2>/dev/null)" in *alpha.$2)
    for p in $(pgrep -f telegram-entry.js); do
      age=$(ps -o etimes= -p "$p" | tr -d ' ')
      if [ -n "$age" ] && [ "$age" -ge "$1" ]; then kill -9 "$p" 2>/dev/null && N=$((N + 1)) && echo "$(date +%T) ended his Telegram ($p) after $age s, time $N"; fi
    done ;;
  esac
  sleep 0.3
done
