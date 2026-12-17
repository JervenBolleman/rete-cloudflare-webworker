import engine from "./vendor/rete_wasm_async.js";
import type { RemoteGraph } from "./vendor/rete_wasm_async.js";
import wasmModule from "./vendor/rete_wasm_bg.wasm";
import { signRequest, type S3Credentials } from "./s3";

// The rete engine is WebAssembly. Wrangler hands us the compiled module
// directly (as a WebAssembly.Module, via its built-in *.wasm import
// support), so we give it to the glue before anything else runs.
const ready = engine({ module_or_path: wasmModule });

let cached: { url: string; graph: Promise<RemoteGraph> } | undefined;

// Opens the configured .rete file once per Worker isolate, then keeps it
// resident. Only the header is read at open time. Each query then reads just
// the byte ranges its triple patterns touch, and the engine caches those
// ranges, so a later query over the same data costs no new requests.
//
// This is the Asyncify build, which is what makes remote reads possible here:
// the engine suspends while a range is fetched, then resumes. Queries share
// one wasm instance, so the glue runs them one at a time.
function openGraph(url: string): Promise<RemoteGraph> {
  if (cached?.url !== url) {
    const graph = ready
      .then(() => engine.reteOpenRemote(url))
      .catch((error: unknown) => {
        // Don't cache a failed open: a transient fetch error shouldn't
        // permanently break every future request on this isolate.
        if (cached?.graph === graph) {
          cached = undefined;
        }
        throw error;
      });
    cached = { url, graph };
  }
  return cached.graph;
}

// Where the .rete lives. With credentials, the URL is an R2 S3 endpoint
// (https://<account>.r2.cloudflarestorage.com/<bucket>/<key>) and every range
// read is signed with SigV4. Without them, the URL must be public and serve
// Range requests.
export interface Source {
  url: string;
  credentials?: S3Credentials;
}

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

// Runs a SPARQL query and returns the engine's JSON envelope (see
// scripts/rete_wasm_async.d.ts for its shape).
export async function runQuery(source: Source, query: string): Promise<string> {
  await ready;
  engine.setFetch(source.credentials ? signingFetch(source.credentials) : undefined);
  const graph = await openGraph(source.url);
  return engine.reteQueryRemote(graph, query, "json", false, false);
}
