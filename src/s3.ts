// AWS Signature Version 4 for R2's S3-compatible API. The Worker signs each
// range read itself, so the .rete file never needs a public URL. Uses only
// Web Crypto, which workerd provides.

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface SignInput {
  method: string;
  url: URL;
  headers: Headers;
  credentials: S3Credentials;
  region: string;
  service: string;
  // Defaults to the current time; tests pass a fixed one.
  date?: Date;
  // Defaults to UNSIGNED-PAYLOAD, which R2 accepts for reads with no body.
  payloadHash?: string;
}

const encoder = new TextEncoder();

// RFC 3986 encoding, as SigV4 requires for each path segment: unlike
// encodeURIComponent, it also encodes !'()*.
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function canonicalPath(url: URL): string {
  return url.pathname
    .split("/")
    .map((segment) => encodeSegment(decodeURIComponent(segment)))
    .join("/");
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return hex(new Uint8Array(digest));
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data)));
}

function amzDate(date: Date): { full: string; day: string } {
  const full = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { full, day: full.slice(0, 8) };
}

// Returns a copy of `headers` with the x-amz-date, x-amz-content-sha256 and
// Authorization headers added. The Host header is signed from the URL but not
// set, since fetch sets it.
export async function signRequest(input: SignInput): Promise<Headers> {
  const { full, day } = amzDate(input.date ?? new Date());
  const payloadHash = input.payloadHash ?? "UNSIGNED-PAYLOAD";

  const signed = new Headers(input.headers);
  signed.set("x-amz-date", full);
  signed.set("x-amz-content-sha256", payloadHash);

  // Every header we sign, lowercase and sorted, with host from the URL.
  const toSign = new Map<string, string>([["host", input.url.host]]);
  signed.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === "authorization") return;
    toSign.set(lower, value.trim().replace(/\s+/g, " "));
  });
  const names = [...toSign.keys()].sort();
  const canonicalHeaders = names.map((n) => `${n}:${toSign.get(n)}\n`).join("");
  const signedHeaders = names.join(";");

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath(input.url),
    "", // no query string is signed; the Worker's reads never use one
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    full,
    scope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  let key: Uint8Array = encoder.encode(`AWS4${input.credentials.secretAccessKey}`);
  for (const part of [day, input.region, input.service, "aws4_request"]) {
    key = await hmac(key, part);
  }
  const signature = hex(await hmac(key, stringToSign));

  signed.set(
    "Authorization",
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
  return signed;
}
