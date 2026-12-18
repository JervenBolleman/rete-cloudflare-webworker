// Secrets, set with `wrangler secret put` (they are not in wrangler.jsonc).
// Set both to read the .rete from R2's S3 endpoint with signed requests. Leave
// both unset to read DATA_URL as a public URL.
interface Env {
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  // Optional JSON query limits, e.g. {"maxFetchBytes":134217728}. Unset uses
  // DEFAULT_LIMITS in src/store.ts.
  QUERY_LIMITS?: string;
  // Set by the version_metadata binding in wrangler.jsonc: the ID of the
  // uploaded Worker version. It changes with every deploy.
  CF_VERSION_METADATA?: { id: string };
}
