#!/usr/bin/env python3
"""Signed HEAD and PUT for an R2 (S3-compatible) object, for the TESS script.

curl's --aws-sigv4 produced signatures R2 rejects (SignatureDoesNotMatch) in
this environment, while this SigV4 signer is accepted, so the TESS script calls
this helper instead. Credentials come from the environment and are never printed.

  r2-s3.py head BASE BUCKET/KEY
      prints the HTTP status, then the x-amz-meta-source-sha256 value (empty if
      none). Exit 0 for 200 and 404, 1 otherwise.

  r2-s3.py put BASE BUCKET/KEY FILE DIGEST
      uploads FILE with x-amz-meta-source-sha256: DIGEST. Prints the HTTP status
      on stdout. On failure, prints R2's error body to stderr and exits 1.

BASE is the endpoint, for example https://ACCOUNT.r2.cloudflarestorage.com.
"""
import datetime
import hashlib
import hmac
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

PAYLOAD = "UNSIGNED-PAYLOAD"


def hm(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode(), hashlib.sha256).digest()


def sign(method, url, extra, access_key, secret_key):
    """Return the headers to send, including Authorization, for one request."""
    parts = urllib.parse.urlsplit(url)
    amz = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    date = amz[:8]
    headers = {"host": parts.netloc, "x-amz-content-sha256": PAYLOAD, "x-amz-date": amz}
    headers.update({k.lower(): v for k, v in extra.items()})
    signed = ";".join(sorted(headers))
    canonical_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted(headers))
    canonical = f"{method}\n{parts.path}\n\n{canonical_headers}\n{signed}\n{PAYLOAD}"
    scope = f"{date}/auto/s3/aws4_request"
    to_sign = (
        "AWS4-HMAC-SHA256\n"
        f"{amz}\n{scope}\n"
        f"{hashlib.sha256(canonical.encode()).hexdigest()}"
    )
    key = hm(("AWS4" + secret_key).encode(), date)
    for part in ("auto", "s3", "aws4_request"):
        key = hm(key, part)
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    out = {"x-amz-content-sha256": PAYLOAD, "x-amz-date": amz}
    out.update(extra)
    out["Authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
        f"SignedHeaders={signed}, Signature={signature}"
    )
    return out


def error_code(body: bytes) -> str:
    text = body.decode(errors="replace")
    if "<Code>" in text:
        return text.split("<Code>")[1].split("</Code>")[0]
    return "(no error body)"


def send(method, url, headers, data=None):
    req = urllib.request.Request(url, method=method, headers=headers, data=data)
    try:
        with urllib.request.urlopen(req) as resp:
            return resp.status, resp.headers, b""
    except urllib.error.HTTPError as err:
        return err.code, err.headers, err.read()


def main(argv) -> int:
    if len(argv) < 4 or argv[1] not in ("head", "put"):
        print(__doc__, file=sys.stderr)
        return 2
    try:
        access_key = os.environ["R2_ACCESS_KEY_ID"]
        secret_key = os.environ["R2_SECRET_ACCESS_KEY"]
    except KeyError as missing:
        print(f"set {missing.args[0]} first", file=sys.stderr)
        return 2
    base, target = argv[2].rstrip("/"), argv[3].lstrip("/")
    url = f"{base}/{target}"

    if argv[1] == "head":
        headers = sign("HEAD", url, {}, access_key, secret_key)
        status, resp_headers, _ = send("HEAD", url, headers)
        stored = resp_headers.get("x-amz-meta-source-sha256", "") if status == 200 else ""
        print(status)
        print(stored)
        return 0 if status in (200, 404) else 1

    # put
    if len(argv) != 6:
        print("usage: r2-s3.py put BASE BUCKET/KEY FILE DIGEST", file=sys.stderr)
        return 2
    path, digest = argv[4], argv[5]
    size = os.path.getsize(path)
    extra = {"x-amz-meta-source-sha256": digest, "Content-Length": str(size)}
    headers = sign("PUT", url, extra, access_key, secret_key)
    with open(path, "rb") as body:
        status, _, err_body = send("PUT", url, headers, data=body)
    print(status)
    if status != 200:
        print(f"R2 refused the upload: {error_code(err_body)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
