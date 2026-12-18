#!/usr/bin/env bash
# Build the GO-plus .rete, upload it to R2 if the download changed, and deploy
# the go-plus Worker to read it. Extra arguments go to scripts/publish-url.sh
# (e.g. --force, --build-only).
#   scripts/update-go-plus.sh [--force]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
exec "$here/publish-url.sh" https://purl.obolibrary.org/obo/go/extensions/go-plus.owl \
  --format rdfxml --bucket go-plus --key go-plus.rete --worker go-plus "$@"
