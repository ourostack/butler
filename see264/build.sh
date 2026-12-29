#!/bin/bash
# build.sh <version> <way>: the released image under its own name, but he fails to start in the way named. Everything else in it is as released.
set -euo pipefail
I=ghcr.io/ourostack/butler:0.2.0-alpha.$1; HERE=$(cd "$(dirname "$0")" && pwd)
"$HERE/pull.sh" "$I"; docker image inspect --format 'released: {{index .RepoDigests 0}} built {{.Created}}' "$I"
docker run --rm --entrypoint node "$I" -p '"version inside: "+require("/opt/ouro/package.json").version'
[ "$2" != good ] || exit 0
D=$(mktemp -d); cp "$HERE/crash.cjs" "$D/"; echo "$2" > "$D/way"
cat > "$D/Dockerfile" <<X
FROM $I
USER 0:0
COPY crash.cjs way /opt/ouro/
RUN chmod 0644 /opt/ouro/crash.cjs /opt/ouro/way && node -e 'const fs=require("fs"),f="/opt/ouro/dist/heart/daemon/daemon-entry.js",s=fs.readFileSync(f,"utf8"),b=s.startsWith("#!")?s.indexOf("\n")+1:0;fs.writeFileSync(f,s.slice(0,b)+"require(\"/opt/ouro/crash.cjs\");\n"+s.slice(b))'
USER 10001:10001
X
docker build -q -t "$I" "$D"
