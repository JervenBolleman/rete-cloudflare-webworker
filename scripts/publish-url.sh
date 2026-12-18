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
#
# The input may be gzip (.gz), xz (.xz) or zstd (.zst) compressed; it is
# decompressed after the download. The format is read from the name without the
# compression extension, e.g. graph.ttl.gz is Turtle.
#   --force          Build and upload even when the download is unchanged.
#   --build-only     Download and build, then stop (no Cloudflare calls).
#   --engine <e>     auto (default), native or wasm. auto uses the native rete
#                    CLI when one is found (on PATH, or --rete-cli / RETE_CLI),
#                    and the wasm engine otherwise. native fails if none is
#                    found. The native CLI has no memory limit of the wasm engine,
#                    so use it for large files. Install it with:
#                    cargo install rete-cli --version 0.8.1 --locked
#   --rete-cli <path> the rete binary to use for --engine native or auto.
#
# Unless --force is given, the upload is skipped when the download (after
# decompression) matches the digest stored with the object from the last upload.
#
# Needs: the vendored engine (run `npm run copy-rete -- <rete/docs>` first),
# python3, and, unless --build-only is given:
#   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY  R2 API token for the S3 API. The
#                                           Worker gets the same pair as secrets.
#   CLOUDFLARE_ACCOUNT_ID                   the account that owns the bucket
#   wrangler logged in, or CLOUDFLARE_API_TOKEN, for the Worker deploy.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib/r2.sh
source "$root/scripts/lib/r2.sh"

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 2; }

[ $# -ge 1 ] || usage
case "$1" in -h|--help) usage ;; esac
url="$1"; shift
format="" key="" bucket="" worker="" build_only=0 force=0
engine="auto" rete_cli="${RETE_CLI:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --format) format="${2:-}"; shift 2 ;;
    --key) key="${2:-}"; shift 2 ;;
    --bucket) bucket="${2:-}"; shift 2 ;;
    --worker) worker="${2:-}"; shift 2 ;;
    --engine) engine="${2:-}"; shift 2 ;;
    --rete-cli) rete_cli="${2:-}"; shift 2 ;;
    --build-only) build_only=1; shift ;;
    --force) force=1; shift ;;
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

# A compressed file (.gz, .xz, .zst) is decompressed after the download. The
# format and the output name come from the name without that extension.
base="$name"
case "$name" in
  *.gz) need=gzip; base="${name%.gz}" ;;
  *.xz) need=xz; base="${name%.xz}" ;;
  *.zst) need=zstd; base="${name%.zst}" ;;
  *) need="" ;;
esac
if [ -n "$need" ]; then
  command -v "$need" >/dev/null || die "$need is needed to read $name"
fi

if [ -z "$format" ]; then
  case "${base##*.}" in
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
  r2_check_bucket "$bucket"
  r2_check_credentials
fi

[ -f "$root/src/vendor/rete_wasm_async.js" ] || \
  die "the rete engine is not vendored; run: npm run copy-rete -- <rete/docs>"

# Work in a fresh directory: the downloaded file is untrusted data.
work="$(mktemp -d "${TMPDIR:-/tmp}/publish-url.XXXXXX")"
trap 'rm -rf "$work"' EXIT
rdf="$work/input"
rete_name="${key:-${base%.*}.rete}"
rete="$work/$rete_name"

echo "downloading $url"
download_retry "$rdf" "$url"

# Decide from the first bytes, not the name, whether the download is compressed.
magic="$(head -c 4 "$rdf" | od -An -tx1 | tr -d ' \n')"
case "$magic" in
  1f8b*) decompress=gzip ;;
  fd377a58*) decompress=xz ;;
  28b52ffd) decompress=zstd ;;
  *) decompress="" ;;
esac
if [ -n "$decompress" ]; then
  echo "decompressing with $decompress"
  command -v "$decompress" >/dev/null || die "$decompress is needed to read this download"
  "$decompress" -dc "$rdf" > "$work/plain"
  mv "$work/plain" "$rdf"
fi

# The digest identifies the input (and the format) for the change check.
digest="$({ echo "$format"; sha256sum "$rdf" | cut -d' ' -f1; } | sha256sum | cut -d' ' -f1)"
# R2_ENDPOINT overrides the endpoint, for testing only.
endpoint="$(r2_endpoint)"

# Skip the build and the upload when the stored object was built from this input.
if [ "$build_only" -eq 0 ] && [ "$force" -eq 0 ]; then
  stored="$(r2_stored_digest "$endpoint" "$bucket/$rete_name")"
  if [ -n "$stored" ] && [ "$stored" = "$digest" ]; then
    echo "unchanged since the last upload of $bucket/$rete_name ($digest); nothing to do"
    exit 0
  fi
fi

# Pick the builder. The native rete CLI runs outside WebAssembly, so it is not
# limited by the wasm memory that the in-Worker engine uses for large files.
case "$engine" in
  auto|native)
    rete_bin="${rete_cli:-$(command -v rete || true)}"
    if [ -z "$rete_bin" ] && [ "$engine" = native ]; then
      die "no rete CLI found; install it with: cargo install rete-cli --version 0.8.1 --locked (or pass --rete-cli)"
    fi
    ;;
  wasm) rete_bin="" ;;
  *) die "--engine must be auto, native or wasm" ;;
esac

if [ -n "$rete_bin" ]; then
  version="$("$rete_bin" --version 2>/dev/null || true)"
  case "$version" in
    *0.8.1*) ;;
    *) echo "warning: $rete_bin is '$version'; the Worker reads files from rete 0.8.1" >&2 ;;
  esac
fi
build_rete "$rdf" "$format" "$rete" "$rete_bin"

if [ "$build_only" -eq 1 ]; then
  # Keep the built file: the trap would delete the work directory.
  keep="${TMPDIR:-/tmp}/publish-url-$rete_name"
  mv "$rete" "$keep"
  echo "build-only: wrote $keep"
  exit 0
fi

# Upload, recording the input's digest for the next run's check.
echo "uploading to R2 object $bucket/$rete_name"
r2_put "$endpoint" "$bucket/$rete_name" "$rete" "$digest"

# The Worker reads the same object through the S3 endpoint, signing each read
# with the same key pair, which it gets as secrets.
r2_deploy_worker "$worker" "$endpoint/$bucket/$rete_name"
echo "done"
