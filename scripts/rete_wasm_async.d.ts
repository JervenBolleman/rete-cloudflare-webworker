// Types for the vendored Asyncify glue (src/vendor/rete_wasm_async.js). Only
// the parts the Worker uses are declared. The glue exports a lot more.

export interface RemoteGraph {
  /** JSON: { quads, ... } from the header and the reads so far. */
  stats(): string;
  /** The file's content hash (blake3-16, hex): header bytes 8..24. */
  content_hash(): string;
  free(): void;
}

export interface ReteEngine {
  /** Initialize the wasm module. Pass the compiled WebAssembly.Module. */
  (init: { module_or_path: WebAssembly.Module }): Promise<unknown>;
  /** Synchronous init from a compiled module: no promise is made. */
  initSync(init: { module: WebAssembly.Module }): unknown;
  /** Open a remote .rete by URL. Only the header is read here. */
  reteOpenRemote(url: string): Promise<RemoteGraph>;
  /**
   * Run a query against an open graph. Resolves to the engine's JSON
   * envelope, for format "json": { kind, vars, rows } for SELECT,
   * { kind: "ask", boolean } for ASK, { kind: "construct", triples } for
   * CONSTRUCT and DESCRIBE, where each triple is three N-Triples tokens.
   */
  reteQueryRemote(
    graph: RemoteGraph,
    query: string,
    format: string,
    reasoned: boolean,
    unionDefault: boolean,
    /** Optional JSON of query limits (maxRowsHeld, maxFetchBytes, timeoutMs). */
    limits?: string,
  ): Promise<string>;
  /** Build a .rete image from RDF text, in memory. No network. */
  build(text: string, format: string): Uint8Array;
  /**
   * Replace the fetch used for range reads (for signing requests). Pass
   * undefined to go back to the global fetch.
   */
  setFetch(fetch?: (input: string, init?: RequestInit) => Promise<Response>): void;
}

declare const wasm_bindgen: ReteEngine;
export default wasm_bindgen;
