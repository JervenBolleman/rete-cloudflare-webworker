import engine from "./vendor/rete_wasm_async.js";
import type { RemoteGraph } from "./vendor/rete_wasm_async.js";
import wasmModule from "./vendor/rete_wasm_bg.wasm";
import { signRequest, type S3Credentials } from "./s3";

// The rete engine is WebAssembly. Wrangler hands us the compiled module
// directly (as a WebAssembly.Module, via its built-in *.wasm import support).
// Initialising synchronously means no promise is made at module load: a
// promise created by the first request would outlive that request, and workerd
// never settles it for the later ones.
engine.initSync({ module: wasmModule });

let cached: { url: string; graph: RemoteGraph } | undefined;

// Opens the configured .rete file and keeps it resident in the isolate. Only
// the header is read at open time. Each query then reads just the byte ranges
// its triple patterns touch, and the engine caches those ranges, so a later
// query over the same data costs no new requests.
//
// Only a resolved graph is cached, never a pending open: a promise left
// pending by one request is dropped by workerd and would block later requests.
// This is the Asyncify build, which is what makes remote reads possible here:
// the engine suspends while a range is fetched, then resumes. Queries share
// one wasm instance, so the glue runs them one at a time.
async function openGraph(url: string): Promise<RemoteGraph> {
  if (cached?.url === url) {
    return cached.graph;
  }
  const graph = await engine.reteOpenRemote(url);
  cached = { url, graph };
  return graph;
}

// Where the .rete lives. With credentials, the URL is an R2 S3 endpoint
// (https://<account>.r2.cloudflarestorage.com/<bucket>/<key>) and every range
// read is signed with SigV4. Without them, the URL must be public and serve
// Range requests.
export interface Source {
  url: string;
  credentials?: S3Credentials;
  // JSON query limits (see DEFAULT_LIMITS). Overrides the defaults.
  limits?: string;
}

// Each query is capped, so an over-large query returns an error instead of
// exhausting the Worker's CPU time or its 128 MB memory. A Worker killed for
// resources takes its request's promises with it, and later requests on that
// isolate then fail with "This promise was created by a request that has since
// ended". The caps: rows held during a query, bytes fetched from the file (the
// engine keeps what it reads in memory), and wall-clock milliseconds.
export const DEFAULT_LIMITS = JSON.stringify({
  maxRowsHeld: 1_000_000,
  maxFetchBytes: 64 * 1024 * 1024,
  timeoutMs: 20_000,
});

// The glue reads ranges through the fetch we give it (see
// scripts/copy-rete-wasm.mjs). Signing happens in that fetch, so the engine
// code is unchanged. Each request is signed fresh, since SigV4 includes the time.
function signingFetch(credentials: S3Credentials) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = await signRequest({
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      credentials,
      region: "auto",
      service: "s3",
    });
    return fetch(url, { ...init, headers });
  };
}

// The file's content hash, which the .rete header stores (blake3-16, hex). It
// changes whenever the file is rebuilt, so it identifies the data a response
// came from. Reading it opens the file (header only), with no query run.
export async function dataVersion(source: Source): Promise<string> {
  engine.setFetch(source.credentials ? signingFetch(source.credentials) : undefined);
  const graph = await openGraph(source.url);
  return graph.content_hash();
}

// Runs a SPARQL query and returns the engine's JSON envelope (see
// scripts/rete_wasm_async.d.ts for its shape).
export async function runQuery(source: Source, query: string): Promise<string> {
  engine.setFetch(source.credentials ? signingFetch(source.credentials) : undefined);
  const graph = await openGraph(source.url);
  return engine.reteQueryRemote(graph, query, "json", false, false, source.limits ?? DEFAULT_LIMITS);
}
