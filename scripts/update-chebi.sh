#!/usr/bin/env bash
# Build the ChEBI .rete from the nightly release, upload it to R2 if the
# download changed, and deploy the chebi-ftp Worker to read it. Extra arguments
# go to scripts/publish-url.sh (e.g. --force, --build-only).
#   scripts/update-chebi.sh [--force]
# The native rete CLI is preferred for ChEBI (see --engine in publish-url.sh).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
exec "$here/publish-url.sh" https://ftp.ebi.ac.uk/pub/databases/chebi/ontology/nightly/chebi.owl.gz \
  --format rdfxml --bucket chebi --key chebi.rete --worker chebi-ftp "$@"
