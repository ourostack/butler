#!/bin/bash
# The image the installer would pull is the one built here; everything else goes to the real docker.
if [ "$1" = pull ]; then case "$2" in ghcr.io/ourostack/butler:*) exit 0;; esac; fi
for a in "$@"; do if [ "$a" = --api-key-file ]; then exec /usr/bin/docker "$@" --base-url http://127.0.0.1:8787; fi; done
exec /usr/bin/docker "$@"
