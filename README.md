# rete-cloudflare-webworker

A SPARQL endpoint on Cloudflare Workers that answers queries over one
[rete](https://github.com/caviri/rete) `.rete` file, without loading the file.
It is the rete counterpart of
[oxigraph-cloudflare-webworker](../oxigraph-cloudflare-webworker). The Worker
opens the file once per isolate, reads only the byte ranges each query needs,
and keeps what it has read in memory for later queries.

## How it works

The engine is rete's **Asyncify** build. Workers have no synchronous XHR, so
the engine cannot block on a range read. Asyncify lets it suspend while a range
is fetched and resume when the bytes arrive, using the Worker's `fetch()`.

The build is not in npm. `scripts/copy-rete-wasm.mjs` vendors it from the rete
repository's `docs/` directory into `src/vendor/`, with two changes:

- range reads use `cache: 'no-store'` instead of `'default'`, because workerd
  rejects the `default` mode ("Unsupported cache mode"). The script fails if it
  cannot find that expression exactly once, so a changed glue cannot slip past.
- the glue gets an `export default`, so the Worker can import it as a module.

## Setup

```sh
npm install
```

You need a rete checkout. The script defaults to `../rete/docs`, so with
`~/git/rete` present nothing else is needed. Pass another `docs/` directory as
an argument to `scripts/copy-rete-wasm.mjs` to use a different checkout. The
vendored files are gitignored. `dev`, `test` and `deploy` run the copy first.

## Configure

Set `DATA_URL` in `wrangler.jsonc` to the public URL of a `.rete` file. The host
must answer `Range` requests with `206 Partial Content`. S3, Cloudflare R2 and
GitHub Pages do. A host that ignores ranges returns the whole file on every
read, and the endpoint cannot run a query on it efficiently.

Build the file with the rete CLI (`rete build dump.ttl -o graph.rete`).

## Run

```sh
npm run dev      # http://localhost:8787/sparql/ (the editor), ?query=... for the endpoint
npm test         # runs inside workerd
npm run deploy
```

## Endpoint

`/sparql/` follows the SPARQL 1.1 Protocol: `GET ?query=`, `POST` with
`application/sparql-query`, or `POST` form-encoded `query=`. A browser that
asks for HTML with no query gets the SPARQL editor.

| Query form | Response |
|---|---|
| SELECT, ASK | `application/sparql-results+json`. Any other `Accept` gets 406. |
| CONSTRUCT, DESCRIBE | `application/n-triples`. `text/turtle` if that is asked for alone. Any other `Accept` gets 406. |
| Malformed query | 400, with the parser's message |
| Failed range read or engine error | 502 |

`default-graph-uri` and `named-graph-uri` are refused with 400. rete keeps named
graphs inside the file and has no dataset override yet.

## Measured

Against a 678 KB `.rete` built from `rhea-01mb.ttl` (about 19,700 triples),
served by rete's `scripts/range_server.py`, through `wrangler dev`:

| Query | Range requests, cold | Range requests, warm |
|---|---|---|
| `SELECT (COUNT(*) …)` over all triples | 3 | 0 |
| labels, `LIMIT 3` | 0 (already read) | 0 |
| two-pattern join with `FILTER` and `ORDER BY` | 3 | 0 |

The bundle is 2.36 MB gzipped, under the free plan's 3 MB limit with little
room to spare.

## Limits

- **Subrequests.** Each range read is a `fetch()`, and Workers cap subrequests
  per request (50 on the free plan, 10,000 on paid). The queries above used 3.
  A query that scans much of a large file could exceed 50, so a large file on
  the free plan may need the paid plan. Not measured on a large file.
- **Memory.** The engine reserves a 16 MiB Asyncify stack, and a Worker isolate
  has a 128 MB limit. The resident graph's block cache is not capped here.
  Memory under load on a large file is not measured.
- **One query at a time per isolate.** The glue runs queries serially, because
  the Asyncify stack is shared. Concurrent requests to one isolate wait in turn.
- **Result formats.** SPARQL XML, CSV and TSV are not produced. Turtle is only
  sent for CONSTRUCT and DESCRIBE, as N-Triples is a subset of it.
- **Experimental upstream.** rete is pre-1.0 and its file format and APIs may
  change. The vendored glue is a snapshot of the rete repository's `docs/`.
  Re-run the copy script after a rete upgrade, then run the tests.
- **Compatibility flag.** `wrangler.jsonc` sets `nodejs_compat`. It was not
  tested without it.
