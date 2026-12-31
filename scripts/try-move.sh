#!/usr/bin/env bash
# Moves a made-up home to a released v2 engine and back, on Linux: scripts/try-move.sh [release]
# Needs the harness's source in .harness, as his tests do, and `gh` signed in. It touches nothing outside its own temporary folder.
set -euo pipefail
cd "$(dirname "$0")/.."

# The release his image carries, once it carries one.
RELEASE=${1:-$(node -p 'require("./package.json").ouroEngine ?? "v2-2.0.329"')}
WORK=$(mktemp -d)
trap 'rm -rf -- "$WORK"' EXIT
gh release download "$RELEASE" --repo ourostack/ouroboros --pattern "ouro-v2-$RELEASE-x86_64-unknown-linux-gnu.tar.gz" --dir "$WORK"
tar -xzf "$WORK"/*.tar.gz -C "$WORK"
OURO_V2=$(find "$WORK" -type f -name ouro-v2 | head -1)
"$OURO_V2" --version
OURO_V2_BIN=$(dirname "$OURO_V2") npx vitest run src/__tests__/v2/move-released.test.ts
