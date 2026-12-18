#!/usr/bin/env bash
# Fetch the TESS materials and events feeds, convert them to one Turtle file,
# build a .rete from it and upload the .rete to R2. The upload happens only when
# the feeds have changed since the last upload.
#
# Usage: scripts/update-tess.sh [--force] [--ttl <file>] [--worker NAME | --no-worker]
#   --force           upload even when the feeds have not changed
#   --ttl <file>      also keep the Turtle at <file>
#   --worker NAME     after an upload, deploy the Worker NAME to read the new file
#                     (default tess-sparql); wrangler deploy plus the R2 secrets
#   --no-worker       upload only; do not deploy the Worker
#
# Environment:
#   TESS_BUCKET                              R2 bucket (default tess-rete)
#   TESS_KEY                                 object name (default tess.rete)
#   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   R2 API token for the S3 API
#   CLOUDFLARE_ACCOUNT_ID                    the account that owns the bucket
#   R2_ENDPOINT, TESS_BASE                   overrides, for testing only
#
# The feeds' combined SHA-256 is stored as the object's x-amz-meta-source-sha256.
# Its HEAD is read before each run. Each feed is one JSON array whose items
# repeat "@context": "http://schema.org". They are merged as JSON into one
# document with one inline context: @vocab is schema.org, and the dct, orcid,
# edam, materials and events prefixes are defined. The copies of "@context" are
# removed at every depth, which loses nothing since nested objects inherit the
# top-level context.
#
# The merge happens before riot, not after. Each riot run numbers its blank nodes
# from _:b0, so converting the feeds separately and concatenating the Turtle
# merges unrelated blank nodes. The inline object is needed too: a string
# context is a remote URL that riot downloads, and it fails offline.

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib/r2.sh
source "$root/scripts/lib/r2.sh"
force=0 ttl_out="" worker="tess-sparql"
while [ $# -gt 0 ]; do
  case "$1" in
    --force) force=1; shift ;;
    --ttl) ttl_out="${2:?--ttl needs a file}"; shift 2 ;;
    --worker) worker="${2:?--worker needs a name}"; shift 2 ;;
    --no-worker) worker=""; shift ;;
    -h|--help) sed -n '2,/R2_ENDPOINT, TESS_BASE/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "update-tess: unknown argument: $1" >&2; exit 2 ;;
  esac
done

TESS_BUCKET="${TESS_BUCKET:-tess-rete}"
r2_check_bucket "$TESS_BUCKET"
r2_check_credentials
command -v riot >/dev/null || die "riot (Apache Jena) is needed to convert the feeds"
command -v jq >/dev/null || die "jq is needed to merge the feeds"
key="${TESS_KEY:-tess.rete}"
base="${TESS_BASE:-https://tess.elixir-europe.org}"
endpoint="$(r2_endpoint)"

# Work in a fresh directory: the downloads are untrusted data.
work="$(mktemp -d "${TMPDIR:-/tmp}/update-tess.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# 1. Download both feeds (retried, and failing on an HTTP error).
for feed in materials events; do
  echo "downloading $feed"
  download_retry "$work/$feed.jsonld" "$base/$feed.jsonld" \
    -A 'Jerven Bolleman' -H 'accept:application/json+ld'
done

# 2. Compare with the upload made last time.
# Hash the file digests only: sha256sum's own output includes the temporary path,
# which differs on every run.
digest="$(sha256sum "$work/materials.jsonld" "$work/events.jsonld" | cut -d' ' -f1 | sha256sum | cut -d' ' -f1)"
stored="$(r2_stored_digest "$endpoint" "$TESS_BUCKET/$key")"
if [ "$force" -eq 0 ] && [ -n "$stored" ] && [ "$stored" = "$digest" ]; then
  echo "feeds unchanged since the last upload ($digest); nothing to upload"
  exit 0
fi

# 3. Convert both feeds to one Turtle file.
items() {
  jq -c 'def strip:
      if type == "object" then del(."@context") | map_values(strip)
      elif type == "array" then map(strip)
      else . end;
    if type == "array" then strip
    else error("expected a JSON array of items") end' "$1"
}
ttl="$work/tess.ttl"
echo "converting to Turtle"
riot --syntax jsonld --formatted turtle \
  <(jq -c -s '{"@context": {
        "@vocab": "http://schema.org/",
        "dct": "http://purl.org/dc/terms/",
        "orcid": "https://orcid.org/",
        "edam": "http://edamontology.org/",
        "materials": "https://tess.elixir-europe.org/materials/",
        "events": "https://tess.elixir-europe.org/events/"
      }, "@graph": add}' \
      <(items "$work/materials.jsonld") <(items "$work/events.jsonld")) > "$ttl" 2> "$work/riot.log" \
  || { cat "$work/riot.log" >&2; die "riot could not convert the feeds to Turtle"; }
# Check the Turtle before any build. riot's log goes to its own file, so nothing
# but Turtle reaches the .ttl file.
if ! riot --validate "$ttl" > "$work/validate.log" 2>&1; then
  keep="${TMPDIR:-/tmp}/tess-failed.ttl"
  cp "$ttl" "$keep"
  cat "$work/validate.log" >&2
  die "the Turtle is not valid; it is kept at $keep"
fi
if [ -n "$ttl_out" ]; then
  cp "$ttl" "$ttl_out"
fi

# 4. Build the .rete: the native rete CLI when installed, else the wasm engine.
rete="$work/$key"
rete_bin="$(command -v rete || true)"
if ! build_rete "$ttl" ttl "$rete" "$rete_bin"; then
  keep="${TMPDIR:-/tmp}/update-tess-failed.ttl"
  cp "$ttl" "$keep"
  die "rete build failed; the Turtle is kept at $keep"
fi

# 5. Upload, recording the feeds' digest so the next run can skip an unchanged feed.
echo "uploading $TESS_BUCKET/$key"
r2_put "$endpoint" "$TESS_BUCKET/$key" "$rete" "$digest"
echo "uploaded $TESS_BUCKET/$key (feeds $digest)"


# 6. Deploy the Worker so it reads the new object. Its isolate keeps the graph it
# loaded, so a fresh deploy is also what makes a new upload visible to queries.
if [ -n "$worker" ]; then
  r2_deploy_worker "$worker" "$endpoint/$TESS_BUCKET/$key"
fi
