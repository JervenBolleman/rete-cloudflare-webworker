import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import engine from "../src/vendor/rete_wasm_async.js";
import wasmModule from "../src/vendor/rete_wasm_bg.wasm";
import worker from "../src/index";
import { usesService } from "../src/sparql-scan";

const NTRIPLES = `<https://example.org/alice> <https://schema.org/name> "Alice" .
<https://example.org/alice> <https://schema.org/knows> <https://example.org/bob> .
<https://example.org/bob> <https://schema.org/name> "Bob"@en .
`;

const ORIGIN = "https://data.example";
const PATH = "/graph.rete";
const DATA_URL = `${ORIGIN}${PATH}`;
// The same file behind R2's S3 endpoint, read with signed requests.
const S3_URL = "https://acct.r2.cloudflarestorage.com/bucket/graph.rete";
const R2_KEY_ID = "TESTKEYID";

// Range requests the fixture has answered, so a test can tell whether a query
// read the file or was served from the resident graph.
let rangeRequests = 0;
// The Authorization header of the last request for the S3 URL.
let lastS3Authorization: string | null = null;

beforeAll(async () => {
  // A real .rete image, built by the rete engine itself.
  await engine({ module_or_path: wasmModule });
  const bytes = engine.build(NTRIPLES, "nt");

  // Serve it the way a static host does: 206 Partial Content for Range
  // requests, and the whole file otherwise. The engine reads through the
  // global fetch(), so stubbing it covers every range read the query makes.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(DATA_URL) && !url.startsWith(S3_URL)) {
      return realFetch(input, init);
    }
    const headers = new Headers(init?.headers);
    if (url.startsWith(S3_URL)) {
      lastS3Authorization = headers.get("authorization");
    }
    const range = headers.get("range");
    if (range === null) {
      return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
    }
    rangeRequests += 1;
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = Number(match![1]);
    const end = Math.min(match![2] ? Number(match![2]) : bytes.length - 1, bytes.length - 1);
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
        "content-length": String(end - start + 1),
        "accept-ranges": "bytes",
      },
    });
  }) as typeof fetch;
});

// Reads a body as UTF-8 bytes. Response.text() warns on non-text media types.
async function text(response: Response): Promise<string> {
  return new TextDecoder().decode(await response.arrayBuffer());
}

async function callWorker(request: Request, extra: Partial<Env> = {}): Promise<Response> {
  const env = {
    DATA_URL,
    PUBLIC_ENDPOINT_URL: "",
    EDITOR_CSS_URL: "",
    ...extra,
  } as unknown as Env;
  const incoming = new Request<unknown, IncomingRequestCfProperties>(request);
  const ctx = createExecutionContext();
  const response = await worker.fetch!(incoming, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function sparqlGet(query: string, accept?: string): Request {
  return new Request(`https://example.com/sparql/?query=${encodeURIComponent(query)}`, {
    headers: accept ? { Accept: accept } : {},
  });
}

describe("rete SPARQL worker", () => {
  it("answers a SELECT query as SPARQL JSON", async () => {
    const response = await callWorker(
      sparqlGet("SELECT ?name WHERE { ?s <https://schema.org/name> ?name } ORDER BY ?name"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/sparql-results+json");
    const body = await response.json<{
      head: { vars: string[] };
      results: { bindings: { name: { type: string; value: string } }[] };
    }>();
    expect(body.head.vars).toEqual(["name"]);
    expect(body.results.bindings.map((b) => b.name.value)).toEqual(["Alice", "Bob"]);
    expect(body.results.bindings[0].name).toEqual({ type: "literal", value: "Alice" });
    // The query read the file through range requests, not a whole-file download.
    expect(rangeRequests).toBeGreaterThan(0);
  });

  it("returns IRIs as uri terms and language tags as xml:lang", async () => {
    const response = await callWorker(
      sparqlGet("SELECT ?o WHERE { <https://example.org/alice> <https://schema.org/knows> ?o }"),
    );
    const body = await response.json<{ results: { bindings: { o: object }[] } }>();
    expect(body.results.bindings[0].o).toEqual({ type: "uri", value: "https://example.org/bob" });

    const tagged = await callWorker(
      sparqlGet('SELECT ?n WHERE { <https://example.org/bob> <https://schema.org/name> ?n }'),
    );
    const taggedBody = await tagged.json<{ results: { bindings: { n: object }[] } }>();
    expect(taggedBody.results.bindings[0].n).toEqual({ type: "literal", value: "Bob", "xml:lang": "en" });
  });

  it("answers an ASK query as SPARQL JSON", async () => {
    const response = await callWorker(sparqlGet("ASK { ?s ?p ?o }"));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/sparql-results+json");
    expect(await response.json()).toEqual({ head: {}, boolean: true });
  });

  it("answers a CONSTRUCT query as N-Triples", async () => {
    const response = await callWorker(
      sparqlGet(
        "CONSTRUCT { ?s <https://schema.org/name> ?n } WHERE { ?s <https://schema.org/name> ?n }",
        "application/n-triples",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/n-triples");
    const lines = (await text(response)).trim().split("\n").sort();
    expect(lines).toEqual([
      '<https://example.org/alice> <https://schema.org/name> "Alice" .',
      '<https://example.org/bob> <https://schema.org/name> "Bob"@en .',
    ]);
  });

  it("answers a DESCRIBE query as N-Triples by default", async () => {
    const response = await callWorker(sparqlGet("DESCRIBE <https://example.org/bob>"));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/n-triples");
    expect(await text(response)).toContain('<https://example.org/bob> <https://schema.org/name> "Bob"@en .');
  });

  it("answers CONSTRUCT as Turtle when Turtle is asked for alone", async () => {
    const response = await callWorker(
      sparqlGet("CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }", "text/turtle"),
    );

    expect(response.headers.get("Content-Type")).toBe("text/turtle");
  });

  it("returns 406 when SELECT is asked for in a format it cannot send", async () => {
    const response = await callWorker(sparqlGet("SELECT * WHERE { ?s ?p ?o }", "text/csv"));

    expect(response.status).toBe(406);
  });

  it("returns 406 when CONSTRUCT is asked for in a format it cannot send", async () => {
    const response = await callWorker(
      sparqlGet("CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }", "application/rdf+xml"),
    );

    expect(response.status).toBe(406);
  });

  it("answers a POST with an application/sparql-query body", async () => {
    const response = await callWorker(
      new Request("https://example.com/sparql/", {
        method: "POST",
        headers: { "Content-Type": "application/sparql-query" },
        body: "ASK { ?s ?p ?o }",
      }),
    );

    expect(await response.json()).toEqual({ head: {}, boolean: true });
  });

  it("returns 400 for a query the engine rejects", async () => {
    const response = await callWorker(sparqlGet("SELECT WHERE {"));

    expect(response.status).toBe(400);
  });

  it("returns 400 for a missing query", async () => {
    const response = await callWorker(new Request("https://example.com/sparql/"));

    expect(response.status).toBe(400);
  });

  it("refuses dataset parameters it cannot honour", async () => {
    const response = await callWorker(
      new Request(
        "https://example.com/sparql/?query=ASK%20%7B%7D&default-graph-uri=https%3A%2F%2Fexample.org%2Fg",
      ),
    );

    expect(response.status).toBe(400);
  });

  it("serves the editor page to a browser", async () => {
    const response = await callWorker(
      new Request("https://example.com/sparql/", { headers: { Accept: "text/html" } }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await response.text()).toContain("<sparql-editor");
  });

  it("serves the editor page at the root", async () => {
    const response = await callWorker(new Request("https://example.com/"));

    expect(await response.text()).toContain("<sparql-editor");
  });

  it("redirects /sparql to /sparql/", async () => {
    const response = await callWorker(new Request("https://example.com/sparql?query=x"));

    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("/sparql/?query=x");
  });

  it("answers a repeat query from the resident graph with no new range requests", async () => {
    const query = "SELECT ?name WHERE { ?s <https://schema.org/name> ?name }";
    await text(await callWorker(sparqlGet(query)));
    const before = rangeRequests;

    const response = await callWorker(sparqlGet(query));

    expect(response.status).toBe(200);
    expect(rangeRequests).toBe(before);
  });

  it("sends an ETag and answers a matching If-None-Match with 304", async () => {
    const query = "SELECT ?name WHERE { ?s <https://schema.org/name> ?name }";
    const first = await callWorker(sparqlGet(query));
    const etag = first.headers.get("etag");
    expect(first.status).toBe(200);
    expect(etag).toMatch(/^"[^"]+-[0-9a-f]{32}-[0-9a-f]{32}"$/);
    expect(first.headers.get("cache-control")).toBe("no-cache");
    await text(first);

    const request = sparqlGet(query);
    request.headers.set("If-None-Match", etag!);
    const second = await callWorker(request);

    expect(second.status).toBe(304);
    expect(second.headers.get("etag")).toBe(etag);
    expect(await text(second)).toBe("");
  });

  it("gives a different ETag for a different query and ignores a stale tag", async () => {
    const names = "SELECT ?name WHERE { ?s <https://schema.org/name> ?name }";
    const knows = "SELECT ?o WHERE { ?s <https://schema.org/knows> ?o }";
    const a = await callWorker(sparqlGet(names));
    const b = await callWorker(sparqlGet(knows));
    expect(a.headers.get("etag")).not.toBe(b.headers.get("etag"));
    await text(a);
    await text(b);

    const request = sparqlGet(knows);
    request.headers.set("If-None-Match", a.headers.get("etag")!);
    const response = await callWorker(request);

    expect(response.status).toBe(200);
  });
});

describe("signed reads from R2", () => {
  it("signs every range read with the R2 credentials", async () => {
    const before = rangeRequests;
    const response = await callWorker(
      sparqlGet("SELECT ?name WHERE { ?s <https://schema.org/name> ?name } ORDER BY ?name"),
      { DATA_URL: S3_URL, R2_ACCESS_KEY_ID: R2_KEY_ID, R2_SECRET_ACCESS_KEY: "TESTSECRET" },
    );

    expect(response.status).toBe(200);
    const body = await response.json<{
      results: { bindings: { name: { value: string } }[] };
    }>();
    expect(body.results.bindings.map((b) => b.name.value)).toEqual(["Alice", "Bob"]);
    expect(rangeRequests).toBeGreaterThan(before);
    expect(lastS3Authorization).toMatch(
      new RegExp(
        `^AWS4-HMAC-SHA256 Credential=${R2_KEY_ID}/\\d{8}/auto/s3/aws4_request, ` +
          `SignedHeaders=[^,]*range[^,]*, Signature=[0-9a-f]{64}$`,
      ),
    );
  });
});

describe("query limits", () => {
  it("refuses a query that exceeds the rows-held limit, and the next query still works", async () => {
    const over = await callWorker(
      sparqlGet("SELECT ?name WHERE { ?s <https://schema.org/name> ?name }"),
      { QUERY_LIMITS: '{"maxRowsHeld":1}' },
    );
    expect(over.status).toBe(502);
    expect(await text(over)).toMatch(/^Query failed: /);

    const after = await callWorker(
      sparqlGet("SELECT ?name WHERE { ?s <https://schema.org/name> ?name } ORDER BY ?name"),
    );
    expect(after.status).toBe(200);
    const body = await after.json<{ results: { bindings: { name: { value: string } }[] } }>();
    expect(body.results.bindings.map((b) => b.name.value)).toEqual(["Alice", "Bob"]);
  });
});

describe("SERVICE detection", () => {
  it.each([
    "SELECT * WHERE { SERVICE <https://x.example/sparql> { ?s ?p ?o } }",
    "select * where { service silent <https://x.example/> { ?s ?p ?o } }",
    "SELECT * { ?s ?p ?o . FILTER(?o < 3) SERVICE <https://x.example/> { ?a ?b ?c } }",
    "SELECT * { SERVICE ?endpoint { ?s ?p ?o } }",
  ])("finds SERVICE in %s", (query) => {
    expect(usesService(query)).toBe(true);
  });

  it.each([
    "SELECT ?service WHERE { ?s ?p ?service }",
    "PREFIX service: <http://x.example/> SELECT * { ?s service:p ?o }",
    "SELECT * { ?s ex:service ?o }",
    "SELECT * { ?s <http://x.example/service> ?o }",
    "SELECT * { <http://x.example/#service> ?p ?o }",
    'SELECT * { ?s ?p "SERVICE" }',
    "SELECT * { ?s ?p ?o } # SERVICE in a comment",
    "SELECT * { ?s ?p ?o . FILTER(?o < 3) }",
  ])("does not treat %s as a SERVICE call", (query) => {
    expect(usesService(query)).toBe(false);
  });

  it("still sends an ETag when SERVICE appears only in a comment", async () => {
    const query = "SELECT ?name WHERE { ?s <https://schema.org/name> ?name } # SERVICE";
    const response = await callWorker(sparqlGet(query));
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toMatch(/^"/);
    await text(response);
  });
});

