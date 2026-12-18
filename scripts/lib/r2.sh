# Shared helpers for the update scripts (scripts/update-*.sh and
# scripts/publish-url.sh). Source it; do not run it.
#
#   source "$(dirname "$0")/lib/r2.sh"        # from scripts/
#
# Callers set `root` (the repository root) before using the helpers that run
# npx or node. The R2 calls use scripts/r2-s3.py, because curl's --aws-sigv4
# produced signatures R2 rejected.

R2_LIB_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

die() { echo "$(basename "$0"): $*" >&2; exit 1; }

# A bucket name: lowercase letters, digits and hyphens only (no dots).
r2_check_bucket() {
  if ! [[ "$1" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]]; then
    die "'$1' is not a valid R2 bucket name (lowercase letters, digits and hyphens)"
  fi
}

# The S3 credentials and account, checked for shape. R2 access key IDs are 32
# hex characters and secrets 64. A stray space or newline from copy-paste breaks
# the signature with SignatureDoesNotMatch, so the shape is checked here. Only
# lengths are printed, never the values.
r2_check_credentials() {
  : "${R2_ACCESS_KEY_ID:?set R2_ACCESS_KEY_ID}"
  : "${R2_SECRET_ACCESS_KEY:?set R2_SECRET_ACCESS_KEY}"
  : "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
  r2_check_hex R2_ACCESS_KEY_ID "$R2_ACCESS_KEY_ID" 32
  r2_check_hex R2_SECRET_ACCESS_KEY "$R2_SECRET_ACCESS_KEY" 64
}

r2_check_hex() { # name value expected-length
  local name="$1" value="$2" want="$3"
  if ! [[ "$value" =~ ^[0-9a-fA-F]+$ ]] || [ "${#value}" -ne "$want" ]; then
    die "$name must be $want hex characters with no spaces or line breaks (found ${#value} characters)"
  fi
}

# The S3 endpoint: R2_ENDPOINT overrides it, for testing only.
r2_endpoint() {
  echo "${R2_ENDPOINT:-https://${CLOUDFLARE_ACCOUNT_ID:-unset}.r2.cloudflarestorage.com}"
}

# Prints the digest stored with BUCKET/KEY by its last upload, or nothing when
# no object exists yet. A 403 stops the script: the request was refused (bad
# secret, signature or token scope), so the object's state is unknown.
r2_stored_digest() { # endpoint bucket/key
  local out code
  out="$(python3 "$R2_LIB_ROOT/scripts/r2-s3.py" head "$1" "$2")" || true
  code="$(sed -n 1p <<<"$out")"
  case "$code" in
    200) sed -n 2p <<<"$out" ;;
    404) ;;
    403) die "HEAD of $2 was refused (HTTP 403): check R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY" ;;
    *) die "HEAD of $2 returned HTTP $code" ;;
  esac
}

# Uploads FILE to BUCKET/KEY with DIGEST recorded as its x-amz-meta-source-sha256.
r2_put() { # endpoint bucket/key file digest
  if ! python3 "$R2_LIB_ROOT/scripts/r2-s3.py" put "$1" "$2" "$3" "$4"; then
    die "upload to $2 failed (R2's reason is printed above)"
  fi
}

# Deploys the Worker NAME to read DATA_URL, then sets the R2 secrets it needs.
# Runs from the repository root. The deploy flags are the ones the Worker needs
# (see wrangler.jsonc and scripts/deploy.mjs).
r2_deploy_worker() { # name data-url
  local name="$1" data_url="$2"
  echo "deploying Worker $name to read $data_url"
  (cd "$R2_LIB_ROOT" && npx wrangler deploy --name "$name" --var "DATA_URL:$data_url" \
    --compatibility-flags nodejs_compat \
    --compatibility-flags handle_cross_request_promise_resolution)
  printf '%s' "$R2_ACCESS_KEY_ID" | (cd "$R2_LIB_ROOT" && npx wrangler secret put R2_ACCESS_KEY_ID --name "$name")
  printf '%s' "$R2_SECRET_ACCESS_KEY" | (cd "$R2_LIB_ROOT" && npx wrangler secret put R2_SECRET_ACCESS_KEY --name "$name")
  echo "deployed Worker $name"
}

# Downloads URL to DEST, retrying up to 10 times (11 attempts) with 10 seconds
# between them. Each attempt is a new curl run with -C -, so it resumes from the
# bytes already in the file (curl's own --retry fixes the resume offset once).
# -f makes an HTTP error fail, rather than saving the error page. Extra curl
# options follow the defaults and may override them, e.g. -A or -H.
download_retry() { # dest url [curl options...]
  local dest="$1" url="$2" attempt=0 max_retries=10
  shift 2
  until curl -fsSL -A "download-rdf-for-rete-sparql-worker" -C - "$@" -o "$dest" "$url"; do
    attempt=$((attempt + 1))
    if [ "$attempt" -gt "$max_retries" ]; then
      die "download of $url failed after $((max_retries + 1)) attempts"
    fi
    echo "download failed; retrying in 10 seconds (retry $attempt of $max_retries)" >&2
    sleep 10
  done
}

# Builds FILE in FORMAT into OUTPUT. With RETE_BIN set, the native rete CLI
# (it has no wasm memory limit); otherwise the wasm engine, which needs the
# vendored engine (npm run copy-rete).
build_rete() { # input format output [rete-binary]
  local input="$1" format="$2" output="$3" rete_bin="${4:-}"
  if [ -n "$rete_bin" ]; then
    echo "building $(basename "$output") ($format) with the native rete CLI: $rete_bin"
    "$rete_bin" build "$input" --format "$format" -o "$output"
  else
    echo "building $(basename "$output") ($format) with the wasm engine"
    node "$R2_LIB_ROOT/scripts/build-rete.mjs" "$input" "$format" "$output"
  fi
}
