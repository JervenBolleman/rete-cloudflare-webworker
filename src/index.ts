import { dataVersion, runQuery, type Source } from "./store";
import { answer } from "./results";
import { acceptsHtml, editorPage } from "./editor-page";
import { usesService } from "./sparql-scan";

// With R2 credentials set, the .rete is read from R2's S3 endpoint with signed
// requests, so it needs no public URL. Without them, DATA_URL must be public.
function sourceFrom(env: Env): Source {
  const { R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  const limits = env.QUERY_LIMITS || undefined;
  if (accessKeyId && secretAccessKey) {
    return { url: env.DATA_URL, credentials: { accessKeyId, secretAccessKey }, limits };
  }
  return { url: env.DATA_URL, limits };
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
};

// The endpoint's one canonical path. Its slashless form redirects here.
const ENDPOINT_PATH = "/sparql/";

// Disallow is a prefix match, so this covers /sparql/ too.
const ROBOTS_TXT = "User-agent: *\nDisallow: /sparql\n";

const handler: ExportedHandler<Env> = {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const endpointUrl = env.PUBLIC_ENDPOINT_URL || `${url.origin}${ENDPOINT_PATH}`;
    if (url.pathname === "/robots.txt") {
      // Every query is answered from scratch, so a crawler following
      // links into /sparql would only burn subrequests on the endpoint.
      return new Response(ROBOTS_TXT, {
        headers: { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    if (url.pathname === "/") {
      // The home page is always the editor, whatever the Accept header.
      return editorResponse(endpointUrl, env);
    }
    if (url.pathname === "/sparql") {
      // 308, not 301: a client that follows it repeats a POST with its
      // body, rather than turning it into a GET without one.
      return new Response(null, {
        status: 308,
        headers: { ...CORS_HEADERS, Location: `${ENDPOINT_PATH}${url.search}` },
      });
    }
    if (url.pathname !== ENDPOINT_PATH) {
      return new Response(`Not found. Try ${ENDPOINT_PATH}?query=...\n`, {
        status: 404,
        headers: CORS_HEADERS,
      });
    }

    const { query, params } = await extractQuery(request, url);
    if (query === undefined && acceptsHtml(request.headers.get("Accept"))) {
      // A browser visiting the endpoint: give it an editor for this
      // endpoint instead of an error.
      const response = editorResponse(endpointUrl, env);
      response.headers.set("Vary", "Accept");
      return response;
    }
    if (query === undefined) {
      return new Response(
        "Missing SPARQL query. Pass ?query=... or POST a SPARQL query body.\n",
        { status: 400, headers: CORS_HEADERS },
      );
    }
    if (params.has("default-graph-uri") || params.has("named-graph-uri")) {
      // rete keeps named graphs inside the file and has no dataset
      // override yet, so refuse rather than answer over the wrong graphs.
      return new Response(
        "default-graph-uri and named-graph-uri are not supported by this endpoint yet.\n",
        { status: 400, headers: CORS_HEADERS },
      );
    }
    if (!env.DATA_URL) {
      return new Response("DATA_URL is not set.\n", { status: 500, headers: CORS_HEADERS });
    }
    const source = sourceFrom(env);

    // The ETag names the uploaded code, the data (the .rete's content hash) and
    // the query, so a client's cached copy is reused only while all three match.
    // It is computed before the query runs, so a 304 costs no query. A query
    // that calls SERVICE depends on other endpoints too, so it gets no ETag.
    let etag: string | undefined;
    if (!usesService(query)) {
      try {
        etag = await responseEtag(env, source, query, request.headers.get("Accept"));
      } catch (error) {
        return new Response(`Query failed: ${message(error)}\n`, {
          status: 502,
          headers: CORS_HEADERS,
        });
      }
      if (matchesEtag(request.headers.get("If-None-Match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: { ...CORS_HEADERS, ...cacheHeaders(etag) },
        });
      }
    }

    let result;
    try {
      result = await answer(
        (sparql) => runQuery(source, sparql),
        query,
        request.headers.get("Accept"),
      );
    } catch (error) {
      return new Response(`Query failed: ${message(error)}\n`, {
        status: isQueryError(error) ? 400 : 502,
        headers: CORS_HEADERS,
      });
    }

    return new Response(result.body, {
      status: result.status,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": result.contentType,
        ...cacheHeaders(etag),
      },
    });
  },
};

export default handler;

// The query, and the protocol parameters that go with it, from wherever the
// SPARQL 1.1 Protocol puts them:
// - GET: both in the URL.
// - POST application/sparql-query: the query is the body, the parameters
//   are in the URL.
// - POST application/x-www-form-urlencoded: both in the body.
async function extractQuery(
  request: Request,
  url: URL,
): Promise<{ query?: string; params: URLSearchParams }> {
  if (request.method === "POST") {
    const contentType = request.headers.get("Content-Type") ?? "";
    if (contentType.includes("application/sparql-query")) {
      const query = new TextDecoder().decode(await request.arrayBuffer());
      return { query, params: url.searchParams };
    }
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(await request.text());
      const query = form.get("query");
      if (query !== null) {
        return { query, params: form };
      }
    }
  }
  return { query: url.searchParams.get("query") ?? undefined, params: url.searchParams };
}

// The engine reports a malformed query as an error string. Anything else
// (a failed range read, an engine panic) is the server's problem, so it is
// a 502 rather than a 400.
function isQueryError(error: unknown): boolean {
  return /parse|syntax|unexpected|expected/i.test(message(error));
}

// The caching headers for a response. None when there is no ETag (a SERVICE
// query), so such a response is never cached by validator.
function cacheHeaders(etag: string | undefined): Record<string, string> {
  return etag === undefined ? {} : { ETag: etag, "Cache-Control": "no-cache", Vary: "Accept" };
}

// A strong ETag: the uploaded Worker version, the data's content hash, and a
// digest of the query and the Accept header that picks the representation.
async function responseEtag(
  env: Env,
  source: Source,
  query: string,
  accept: string | null,
): Promise<string> {
  const data = await dataVersion(source);
  const version = env.CF_VERSION_METADATA?.id ?? "dev";
  const bytes = new TextEncoder().encode(JSON.stringify([query, accept ?? ""]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `"${version}-${data}-${hex.slice(0, 32)}"`;
}

// If-None-Match may list several tags, or be "*". A weak tag matches too,
// since this comparison is for cache reuse.
function matchesEtag(header: string | null, etag: string): boolean {
  if (header === null) {
    return false;
  }
  return header.split(",").some((candidate) => {
    const tag = candidate.trim().replace(/^W\//, "");
    return tag === "*" || tag === etag;
  });
}

function editorResponse(endpointUrl: string, env: Env): Response {
  return new Response(editorPage(endpointUrl, env.DATA_URL, env.EDITOR_CSS_URL || undefined), {
    headers: { ...CORS_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
