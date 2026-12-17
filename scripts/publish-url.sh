#!/usr/bin/env bash
# Download an RDF file from a URL, build a .rete from it, upload the .rete to
# R2 and deploy the Worker to read it. The same steps as the publish workflow,
# for one run from a shell.
#
# Usage:
#   scripts/publish-url.sh <rdf-url> --bucket <r2-bucket> --worker <name> \
#     --public-url <url-where-the-rete-is-served> [options]
#
# Options:
#   --format <fmt>   ttl, nt, nq, trig, rdfxml, jsonld or yamlld. Inferred from
#                    the URL's extension when omitted.
#   --key <name>     R2 object name (default: the input's name with .rete).
#   --build-only     Download and build, then stop (no Cloudflare calls).
#
# Needs: the vendored engine (run `npm run copy-rete -- <rete/docs>` first),
# curl, and wrangler logged in (or CLOUDFLARE_API_TOKEN and
# CLOUDFLARE_ACCOUNT_ID set) unless --build-only is given.
set -euo pipefail

usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
die() { echo "publish-url: $*" >&2; exit 1; }

[ $# -ge 1 ] || usage
url="$1"; shift
format="" key="" bucket="" worker="" public_url="" build_only=0

while [ $# -gt 0 ]; do
  case "$1" in
    --format) format="${2:-}"; shift 2 ;;
    --key) key="${2:-}"; shift 2 ;;
    --bucket) bucket="${2:-}"; shift 2 ;;
    --worker) worker="${2:-}"; shift 2 ;;
    --public-url) public_url="${2:-}"; shift 2 ;;
    --build-only) build_only=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown argument: $1" ;;
  esac
done

case "$url" in
  http://*|https://*) ;;
  *) die "the input must be an http(s) URL: $url" ;;
esac
# The URL path without its query string or fragment, for the name and format.
path="${url%%[?#]*}"
name="${path##*/}"
[ -n "$name" ] || die "the URL has no file name to take the format from"

if [ -z "$format" ]; then
  case "${name##*.}" in
    ttl|turtle) format=ttl ;;
    nt) format=nt ;;
    nq) format=nq ;;
    trig) format=trig ;;
    rdf|owl|xml) format=rdfxml ;;
    jsonld|json) format=jsonld ;;
    yaml|yamlld|yml) format=yamlld ;;
    *) die "cannot infer the RDF format from '$name'; pass --format" ;;
  esac
fi
case "$format" in
  ttl|nt|nq|trig|rdfxml|jsonld|yamlld) ;;
  *) die "unsupported format '$format' (jelly is binary and not supported)" ;;
esac

if [ "$build_only" -eq 0 ]; then
  [ -n "$bucket" ] || die "--bucket is required"
  [ -n "$worker" ] || die "--worker is required"
  [ -n "$public_url" ] || die "--public-url is required"
  host="$(python3 -c 'import sys,urllib.parse; print(urllib.parse.urlsplit(sys.argv[1]).hostname or "")' "$public_url")"
  if [ -z "$host" ] || [ "$host" = "example.com" ] || [ "$host" = "www.example.com" ]; then
    die "--public-url must be where the .rete is served, not '$public_url'"
  fi
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$root/src/vendor/rete_wasm_async.js" ] || \
  die "the rete engine is not vendored; run: npm run copy-rete -- <rete/docs>"

# Work in a fresh directory: the downloaded file is untrusted data.
work="$(mktemp -d "${TMPDIR:-/tmp}/publish-url.XXXXXX")"
trap 'rm -rf "$work"' EXIT
rdf="$work/input"
rete_name="${key:-${name%.*}.rete}"
rete="$work/$rete_name"

echo "downloading $url"
curl -fsSL --max-time 3600 -A "download-rdf-for-rete-sparql-worker" -o "$rdf" "$url"

echo "building $rete_name ($format)"
node "$root/scripts/build-rete.mjs" "$rdf" "$format" "$rete"

if [ "$build_only" -eq 1 ]; then
  # Keep the built file: the trap would delete the work directory.
  keep="${TMPDIR:-/tmp}/publish-url-$rete_name"
  mv "$rete" "$keep"
  echo "build-only: wrote $keep"
  exit 0
fi

echo "uploading to R2 object $bucket/$rete_name"
(cd "$root" && npx wrangler r2 object put "$bucket/$rete_name" --file "$rete" --remote)

echo "deploying worker $worker reading $public_url"
(cd "$root" && npx wrangler deploy --name "$worker" --var "DATA_URL:$public_url")
echo "done"
