#!/bin/bash
# The registries sometimes refuse a pull for a moment; ask again.
for i in "$@"; do for t in 1 2 3 4 5 6; do docker pull -q "$i" && break; sleep $((t * 8)); done; done
