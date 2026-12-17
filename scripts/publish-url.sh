#!/usr/bin/env bash
# Download an RDF file from a URL, build a .rete from it, upload the .rete to
# an R2 bucket and deploy the Worker to read it through R2's S3 API. The Worker
# signs its range reads, so the bucket does not need to be public.
#
# Usage:
#   scripts/publish-url.sh <rdf-url> --bucket <r2-bucket> --worker <name> [options]
#
# Options:
#   --format <fmt>   ttl, nt, nq, trig, rdfxml, jsonld or yamlld. Inferred from
#                    the URL's extension when omitted.
#   --key <name>     R2 object name (default: the input's name with .rete).
#   --build-only     Download and build, then stop (no Cloudflare calls).
#
# Needs: the vendored engine (run `npm run copy-rete -- <rete/docs>` first),
# curl (7.75 or later, for --aws-sigv4), and, unless --build-only is given:
#   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY  R2 API token for the S3 API. The
#                                           Worker gets the same pair as secrets.
#   CLOUDFLARE_ACCOUNT_ID                   the account that owns the bucket
#   wrangler logged in, or CLOUDFLARE_API_TOKEN, for the Worker deploy.
set -euo pipefail

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
die() { echo "publish-url: $*" >&2; exit 1; }

[ $# -ge 1 ] || usage
url="$1"; shift
format="" key="" bucket="" worker="" build_only=0

while [ $# -gt 0 ]; do
  case "$1" in
    --format) format="${2:-}"; shift 2 ;;
    --key) key="${2:-}"; shift 2 ;;
    --bucket) bucket="${2:-}"; shift 2 ;;
    --worker) worker="${2:-}"; shift 2 ;;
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
  [ -n "${R2_ACCESS_KEY_ID:-}" ] || die "R2_ACCESS_KEY_ID is not set"
  [ -n "${R2_SECRET_ACCESS_KEY:-}" ] || die "R2_SECRET_ACCESS_KEY is not set"
  [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || die "CLOUDFLARE_ACCOUNT_ID is not set"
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
# Up to 10 retries (11 attempts), 10 seconds apart, on any failure. Each attempt
# is a new curl run with -C -, so it resumes from the bytes already in the file.
# (curl's own --retry does not: it fixes the resume offset once, at the start.)
# -f fails on an HTTP error instead of saving the error page as the RDF file.
max_retries=10
attempt=0
until curl -fL -A "download-rdf-for-rete-sparql-worker" \
    -C - -o "$rdf" "$url"; do
  attempt=$((attempt + 1))
  if [ "$attempt" -gt "$max_retries" ]; then
    die "download of $url failed after $((max_retries + 1)) attempts"
  fi
  echo "download failed; retrying in 10 seconds (retry $attempt of $max_retries)" >&2
  sleep 10
done

echo "building $rete_name ($format)"
node "$root/scripts/build-rete.mjs" "$rdf" "$format" "$rete"

if [ "$build_only" -eq 1 ]; then
  # Keep the built file: the trap would delete the work directory.
  keep="${TMPDIR:-/tmp}/publish-url-$rete_name"
  mv "$rete" "$keep"
  echo "build-only: wrote $keep"
  exit 0
fi

# Upload through R2's S3-compatible API with a SigV4-signed PUT.
endpoint="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com"
echo "uploading to R2 object $bucket/$rete_name via $endpoint"
curl -fsS \
  --aws-sigv4 "aws:amz:auto:s3" \
  --user "$R2_ACCESS_KEY_ID:$R2_SECRET_ACCESS_KEY" \
  -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
  -T "$rete" \
  "$endpoint/$bucket/$rete_name"

# The Worker reads the same object through the S3 endpoint, signing each read
# with the same key pair, which it gets as secrets.
echo "deploying worker $worker reading $endpoint/$bucket/$rete_name"
(cd "$root" && npx wrangler deploy --name "$worker" --var "DATA_URL:$endpoint/$bucket/$rete_name")
printf '%s' "$R2_ACCESS_KEY_ID" | (cd "$root" && npx wrangler secret put R2_ACCESS_KEY_ID --name "$worker")
printf '%s' "$R2_SECRET_ACCESS_KEY" | (cd "$root" && npx wrangler secret put R2_SECRET_ACCESS_KEY --name "$worker")
echo "done"
