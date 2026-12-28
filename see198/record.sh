#!/bin/bash
# Keeps what the Butler's container says, because an install that gives up deletes it. Runs until the machine ends.
O=/srv/see/out; mkdir -p $O
while :; do
  if docker inspect ouro-butler >/dev/null 2>&1; then
    docker logs ouro-butler > $O/butler.log.new 2>&1 && test -s $O/butler.log.new && mv $O/butler.log.new $O/butler.log
    docker inspect ouro-butler --format '{{.State.Status}} {{json .State.Health}}' > $O/health.new 2>/dev/null && mv $O/health.new $O/health.txt
    docker inspect ouro-butler > $O/inspect.new 2>/dev/null && mv $O/inspect.new $O/inspect.json
    # His Telegram exits before its reason is written. Start the same program beside it, and keep what it prints.
    if [ "$(wc -l < $O/telegram-says.txt 2>/dev/null || echo 0)" -lt 200 ] && grep -q '"agent":"butler:telegram","code":1' $O/butler.log 2>/dev/null; then
      { date -u; docker exec ouro-butler ls -lan /run/ouro-authority; timeout 25 docker exec ouro-butler node /opt/ouro/node_modules/@ouro.bot/cli/dist/senses/telegram-entry.js --agent butler; echo "ended $?"; } 2>&1 | cut -c1-900 >> $O/telegram-says.txt
    fi
  fi
  cp /mnt/user/appdata/ouro-authority/gateway.log $O/gateway.log 2>/dev/null
  sleep 3
done
