# Speech-to-text for voice notes from every sense: whisper.cpp built for any x86-64/arm64 CPU, at a pinned, verified commit.
FROM node:22-trixie-slim AS whisper
ARG WHISPER_CPP_VERSION=v1.8.7
ARG WHISPER_CPP_COMMIT=48f628a84833905ee4a0658ee6d4a5c915ce1997
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git cmake make g++ \
  && git clone --depth 1 --branch "$WHISPER_CPP_VERSION" https://github.com/ggml-org/whisper.cpp /src/whisper.cpp \
  && test "$(git -C /src/whisper.cpp rev-parse HEAD)" = "$WHISPER_CPP_COMMIT" \
  && cmake -S /src/whisper.cpp -B /src/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF \
  && cmake --build /src/build --target whisper-cli -j"$(nproc)" \
  && install -m 0755 /src/build/bin/whisper-cli /usr/local/bin/whisper-cli

# His packages, installed here so the compiler and what is deleted below never reach the image.
FROM node:22-trixie-slim AS packages
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 make g++
WORKDIR /opt/ouro
# His package is the root one and the harness is its dependency. npm nests the harness's own dependencies under it, because
# the harness publishes a shrinkwrap, so they are built and trimmed there.
ARG HARNESS=/opt/ouro/node_modules/@ouro.bot/cli
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund \
  && cd "$HARNESS" \
  && npm run build-release --prefix node_modules/better-sqlite3 \
  && cp node_modules/better-sqlite3/build/Release/better_sqlite3.node "node_modules/better-sqlite3/prebuilds/linux-$(node -p process.arch).node" \
  && node -e 'const Database = require("better-sqlite3"); const db = new Database(":memory:"); if (db.prepare("SELECT 1 AS ready").get().ready !== 1) process.exit(1); db.close()' \
  && rm -rf node_modules/better-sqlite3/build \
  && test -x "$HARNESS/node_modules/.bin/bw"
# The runtime never reads source maps, type declarations or a dependency's Markdown, and the root authority pins and hashes
# every package file each time the gateway starts, which took minutes on Unraid's array (D-036). The harness's own Markdown
# stays: its skills are Markdown. Desk's files (vendor/desk) and the harness's copy of his old deploy files go too: he uses neither.
RUN find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
  && find "$HARNESS/node_modules" -type f \( -name '*.md' -o -name '*.markdown' \) -delete \
  && rm -rf "$HARNESS/vendor/desk" "$HARNESS/deploy"

# The Ouroboros v2 engine and the two senses he uses, from the release package.json names, checked against its published checksums.
FROM node:22-trixie-slim AS engine
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
WORKDIR /engine
COPY package.json ./
RUN tag="$(node -p 'require("./package.json").ouroEngine')" \
  && case "$TARGETARCH" in amd64) cpu=x86_64 ;; arm64) cpu=aarch64 ;; *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; esac \
  && archive="ouro-v2-$tag-$cpu-unknown-linux-gnu.tar.gz" \
  && curl -fsSL --retry 5 --remote-name-all "https://github.com/ourostack/ouroboros/releases/download/$tag/$archive" "https://github.com/ourostack/ouroboros/releases/download/$tag/SHA256SUMS.txt" \
  && grep -F "  $archive" SHA256SUMS.txt | sha256sum -c - \
  && tar -xzf "$archive" --strip-components=1 \
  && install -D -m 0755 -t /engine/bin ouro-v2 sense-telegram sense-a2a

# Until #6012 (ourostack/ouroboros) is in a release: the photos, files and voice notes his owner sends him. Without it he hears only
# words. The two parts between these marks take that pull request's own commit in place of the release's program, under the release's
# version. harness.yml deletes both parts in the pull request that moves ouroEngine to a release that has it.
FROM rust:1.100.1-slim-trixie AS telegram
# TRIAL ONLY, never merged: main with #6012, #6014, #6064 and #6084 together, for the engine and both senses.
ARG COMMIT=c343ee8f3782d2da9694c14f057e01b92b66c057
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git
RUN git init -q /src && cd /src \
  && git fetch -q --depth 1 https://github.com/ourostack/ouroboros "$COMMIT" \
  && git checkout -q FETCH_HEAD \
  && test "$(git rev-parse HEAD)" = "$COMMIT"
COPY package.json /
RUN cd /src/engine \
  && OURO_V2_VERSION="$(sed -n 's/^ *"ouroEngine": "\(.*\)",$/\1/p' /package.json)" cargo build --release --locked --bin ouro-v2 --bin sense-telegram --bin sense-a2a \
  && install -m 0755 -t /usr/local/bin target/release/ouro-v2 target/release/sense-telegram target/release/sense-a2a \
  && ouro-v2 --version \
  && sense-telegram --version
# End of #6012

FROM node:22-trixie-slim

LABEL org.opencontainers.image.source="https://github.com/ourostack/butler"
LABEL bot.ouro.sanctuary.mount-contract="canonical-gateway"
# The icon Unraid shows for his container. A container is made with its own image's icon; an image without this label takes
# the one every release before it used, so a rollback passes that release's own checks.
LABEL net.unraid.docker.icon="https://raw.githubusercontent.com/ourostack/butler/main/deploy/unraid/icon.png"

ARG TARGETARCH
ARG SUPERCRONIC_AMD64_SHA256=5adff01c5a797663948e656d2b61d10932369ee437eb5cb54fa872b2960f222b
ARG SUPERCRONIC_ARM64_SHA256=c0576a8eb092e3f79108ed0a2155a25c7766af78456e5a6070e54757ef513bfe
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg procps python3 git openssh-client sudo tini \
  && rm -rf /var/lib/apt/lists/* \
  && case "$TARGETARCH" in amd64) SUPERCRONIC_SHA256="$SUPERCRONIC_AMD64_SHA256" ;; arm64) SUPERCRONIC_SHA256="$SUPERCRONIC_ARM64_SHA256" ;; *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; esac \
  && curl -fsSL --retry 5 -o /usr/local/bin/supercronic "https://github.com/aptible/supercronic/releases/download/v0.2.46/supercronic-linux-${TARGETARCH}" \
  && echo "${SUPERCRONIC_SHA256}  /usr/local/bin/supercronic" | sha256sum -c - \
  && chmod 0755 /usr/local/bin/supercronic \
  && groupadd --gid 10001 ouro \
  && useradd --uid 10001 --gid 10001 --home-dir /home/ouro --create-home --shell /usr/sbin/nologin ouro \
  && groupadd --system --gid 10002 ouro-sync \
  && useradd --system --uid 10002 --gid 10002 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ouro-sync

COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-cli
RUN whisper-cli --help >/dev/null 2>&1 && ffmpeg -version >/dev/null
# v2 needs an id for the machine, and dist/v2/start.js keeps one in his own folder, where an update keeps it.
RUN ln -sf /home/ouro/.ouro-cli/v2/machine-id /etc/machine-id
COPY --from=engine /engine/bin/ /usr/local/bin/
# Until #6012 is in a release
COPY --from=telegram /usr/local/bin/ouro-v2 /usr/local/bin/sense-telegram /usr/local/bin/sense-a2a /usr/local/bin/
# End of #6012
WORKDIR /opt/ouro
COPY --from=packages /opt/ouro ./
RUN ln -s /opt/ouro/node_modules/@ouro.bot/cli/node_modules/.bin/bw /usr/local/bin/bw
COPY dist ./dist
COPY assets ./assets
COPY deploy/unraid/container-runtime.json ./container-runtime.json
COPY deploy/unraid /opt/ouro/deploy/unraid
# Bundle sync pushes over ssh with the deploy key mounted at /run/ouro-sync. The key is 10002:10002 mode 0400, so
# only ouro-sync can read it; the agent (ouro, 10001) reaches it only through sudo and the root-owned wrapper, which
# accepts nothing but git's ssh call for one GitHub repository and trusts only GitHub's published host keys.
COPY deploy/unraid/github_known_hosts /etc/ouro/github_known_hosts
COPY deploy/unraid/ouro-sync-ssh /usr/local/libexec/ouro-sync-ssh
COPY deploy/unraid/ouro-sync.sudoers /etc/sudoers.d/ouro-sync
RUN chown root:root /etc/ouro /etc/ouro/github_known_hosts /usr/local/libexec/ouro-sync-ssh /etc/sudoers.d/ouro-sync \
  && chmod 0755 /etc/ouro /usr/local/libexec/ouro-sync-ssh \
  && chmod 0644 /etc/ouro/github_known_hosts \
  && chmod 0440 /etc/sudoers.d/ouro-sync \
  && visudo -cf /etc/sudoers.d/ouro-sync
COPY assets/sanctuary-host-launcher.sh /opt/ouro/deploy/unraid/sanctuary-host-launcher.sh
RUN chown -R 10001:10001 /home/ouro
# /opt/ouro stays root's: the agent (10001) runs its own program and dependencies but can't change them, nor the runtime
# policy that names the product module to load. Its data is in /home/ouro.
RUN chmod 0444 /opt/ouro/container-runtime.json

USER 10001:10001
ENV HOME=/home/ouro
# As the agent: every program file must be readable, and none writable.
RUN test -z "$(find /opt/ouro ! -type l \( -writable -o ! -readable \) -print -quit)"
RUN BW_VERIFY_ROOT="$(mktemp -d)" \
  && trap 'rm -rf -- "$BW_VERIFY_ROOT"' 0 \
  && mkdir "$BW_VERIFY_ROOT/appdata" \
  && printf '%s' '{}' >"$BW_VERIFY_ROOT/appdata/data.json" \
  && test ! -e "/home/ouro/.config/Bitwarden CLI" \
  && test "$(id -u)" = "10001" \
  && test "$(id -g)" = "10001" \
  && command -v bw >/dev/null \
  && BW_VERSION="$(BITWARDENCLI_APPDATA_DIR="$BW_VERIFY_ROOT/appdata" bw --version 2>"$BW_VERIFY_ROOT/stderr")" \
  && test ! -s "$BW_VERIFY_ROOT/stderr" \
  && test "$BW_VERSION" = "2026.9.1" \
  && rm -rf -- "$BW_VERIFY_ROOT" \
  && trap - 0 \
  && test ! -e "/home/ouro/.config/Bitwarden CLI"
# The first start on a home from v1 moves his files, and every start opens his vault and asks his model one line.
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=3 CMD ["node","/opt/ouro/dist/v2/health-check.js"]
# tini is the first process, so what orphans leave is cleared away. The upgrade script reads his name after --package-managed-agent.
ENTRYPOINT ["tini","--","node","/opt/ouro/dist/v2/start.js","--package-managed-agent","butler"]
