#!/bin/bash
# Keeps every program's own log from a finished or undone install, and shows how his Telegram ended.
O=/srv/see/out/own-logs; mkdir -p $O
find /mnt/user/appdata -type f \( -name '*.ndjson' -o -name '*.log' \) -size -20M 2>/dev/null | while read -r f; do cp "$f" "$O/$(echo "${f#/mnt/user/appdata/}" | tr / _)"; done
ls -la $O
for f in $O/*telegram*; do echo "== $f"; grep -hE '"level":"(error|warn)"' "$f" | tail -n 12 | cut -c1-900; done
echo "== what his Telegram says when started by hand"; tail -n 60 /srv/see/out/telegram-says.txt 2>/dev/null
