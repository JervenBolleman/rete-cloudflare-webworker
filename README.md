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

You need a rete checkout of the release you want, for example the `v0.8.1`
tag. Vendor its engine with the path to its `docs/` directory:

```sh
npm run copy-rete -- /path/to/rete/docs
```

The path is required, so the engine is always one you chose. Run the copy again
after a rete upgrade. The vendored files are gitignored.

## Configure

Set `DATA_URL` in `wrangler.jsonc` to where the `.rete` file lives. Two ways:

- **R2, read with the S3 API (no public bucket needed).** Set `DATA_URL` to
  `https://<account>.r2.cloudflarestorage.com/<bucket>/<key>` and set two
  secrets, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, from an R2 API token
  (`wrangler secret put R2_ACCESS_KEY_ID`, and the same for the secret). The
  Worker signs each range read with SigV4. `scripts/publish-url.sh` does this
  for you.
- **A public URL.** The host must answer `Range` requests with
  `206 Partial Content`. GitHub Pages and a public R2 domain do. Leave the
  secrets unset.

A host that ignores ranges returns the whole file on every read, and the
endpoint cannot run a query on it efficiently.

Build the file with the rete CLI (`rete build dump.ttl -o graph.rete`).

## Run

```sh
npm run dev      # http://localhost:8787/sparql/ (the editor), ?query=... for the endpoint
npm test         # runs inside workerd
npm run deploy   # wrangler.jsonc: refuses while its DATA_URL is the placeholder
npm run deploy -- -c workers/tess.jsonc   # the TESS Worker (tess-sparql)
```

`npm run deploy` adds the compatibility flags the Worker needs. A `DATA_URL`
that contains `ACCOUNT_ID` takes the account from `CLOUDFLARE_ACCOUNT_ID`.
The R2 secrets (`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) are set separately
with `wrangler secret put`, once per Worker.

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

## Publish from GitHub Actions

`.github/workflows/publish.yml` is a reusable workflow that does the whole
pipeline in one job: it checks out the calling repository's RDF file, runs the
Worker's tests, builds a `.rete` file with the pinned rete release, uploads it
to an R2 bucket, and deploys the Worker to read it through R2's S3 API. The
bucket does not need to be public: the Worker signs its reads.

Call it from another repository:

```yaml
jobs:
  publish:
    uses: OWNER/rete-cloudflare-webworker/.github/workflows/publish.yml@v1
    with:
      worker-repository: OWNER/rete-cloudflare-webworker
      rdf-file: data/graph.ttl
      rdf-format: ttl
      r2-bucket: my-rete-data
      worker-name: my-sparql-endpoint
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
      R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
```

Inputs:

| Input | Required | Default | Meaning |
|---|---|---|---|
| `worker-repository` | yes | | `owner/name` of this repository, to check out the Worker |
| `worker-ref` | no | `main` | branch, tag or commit of the Worker to deploy |
| `rete-ref` | no | `v0.8.1` | rete release tag; the engine is vendored from its `docs/` |
| `rdf-file` | yes | | RDF file in the calling repository |
| `rdf-format` | yes | | `ttl`, `nt`, `nq`, `trig`, `rdfxml`, `jsonld` or `yamlld` |
| `r2-bucket` | yes | | R2 bucket for the `.rete` file |
| `r2-key` | no | file name with `.rete` | object name in the bucket |
| `worker-name` | yes | | name of the Worker to deploy |
| `deploy` | no | `true` | set `false` to build and upload only |

Secrets:

- `CLOUDFLARE_API_TOKEN`: Workers script edit and R2 object read on the account,
  for the deploy and its secrets.
- `CLOUDFLARE_ACCOUNT_ID`: the account. It forms the R2 S3 endpoint.
- `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`: an R2 API token with object read
  and write on the bucket. The upload uses it, and the Worker is given the same
  pair as secrets to sign its reads.

The job timeout is 360 minutes, the maximum for a GitHub-hosted runner.

Limits of the workflow:

- It builds a single RDF file. Jelly is not supported.
- The job runs on a GitHub-hosted runner with the default memory. The build of
  the 358 MB ChEBI file was measured on a local machine, not on a runner.
- A private `worker-repository` needs a token with read access; the workflow
  only passes the default `GITHUB_TOKEN`, so make the repository public or add
  a token input before using it that way.

## Measured

All runs use rete's `scripts/range_server.py` serving the `.rete` file, with the
Worker running under `wrangler dev`. `wrangler dev` runs locally and does not
enforce the production subrequest or memory limits, so these numbers show what
a query costs, not whether production accepts it.

Range requests are counted at the range server, one per `206` response.
"Warm" is the same query repeated on the resident graph.

### Rhea, 678 KB (`rhea-01mb.ttl`, about 19,700 triples)

| Query | Range requests, cold | Range requests, warm |
|---|---|---|
| `SELECT (COUNT(*) …)` over all triples | 3 | 0 |
| labels, `LIMIT 3` | 0 (already read) | 0 |
| two-pattern join with `FILTER` and `ORDER BY` | 3 | 0 |

### Rhea, 15 MB (`rhea-20mb.ttl`, 380,316 triples, a 15.2 MB `.rete`)

| Query | Time | Range requests, cold | Range requests, warm |
|---|---|---|---|
| `SELECT (COUNT(*) …)` over all triples | 0.26 s | 6 | 0 (0.14 s) |
| labels containing "ethyl", `ORDER BY`, `LIMIT 5` | 0.15 s | 11 | — |
| `GROUP BY` class, top 5 | 0.03 s | 0 | — |
| `CONSTRUCT` 100 triples | 0.02 s | 1 | — |

### ChEBI, 358 MB RDF/XML (`chebi.owl`, about 3.7 M triples, a 208 MB `.rete`)

| Query | Time | Range requests, cold | Range requests, warm |
|---|---|---|---|
| `SELECT (COUNT(*) …)` over all triples | 2.8 s | 12 | 0 (2.5 s) |
| labels containing "caffeine", `LIMIT 5` | 1.7 s | **52** | — |
| `rdfs:subClassOf` count | 0.23 s | 2 | — |
| `GROUP BY` type, top 5 | 0.23 s | 1 | — |
| `CONSTRUCT` 100 triples | 0.03 s | 0 | — |

Upgraded to rete 0.8.1, the ChEBI file was rebuilt (210.8 MB `.rete`, up from
208.2 MB with 0.7.8). The range-request counts are unchanged: COUNT 12 cold and
0 warm, label search 52 cold, subClassOf 2. The tables above were measured on
0.7.8. The six concurrent queries on the 0.8.1 build returned valid JSON with
the expected row counts; their total time was not recorded.

Six concurrent label queries on each large file returned valid JSON with the
expected row counts. Their timing was not recorded, because the run stopped
before its summary line.

Workerd resident memory for the whole `wrangler dev` process tree was 279 to
315 MB on the 15 MB file and 334 to 443 MB on ChEBI. That is not a per-isolate
figure, so it does not measure the 128 MB isolate limit.

The bundle is 2.36 MB gzipped, under the free plan's 3 MB limit with little
room to spare.

## Limits

- **Subrequests.** Each range read is a `fetch()`, and Workers cap subrequests
  per request: 50 on the free plan, 10,000 on paid. The label search on ChEBI
  used 52 range reads cold, which is over the free-plan limit. On the free plan
  that query would fail on a cold resident graph. The other queries measured
  used at most 12 range reads. A query over a large file can therefore need the
  paid plan. The production limits were not tested, only the request counts.
- **Memory.** The engine reserves a 16 MiB Asyncify stack, and a Worker isolate
  has a 128 MB limit. The resident graph's block cache is not capped here. The
  per-isolate memory on the large files was not measured.
- **One query at a time per isolate.** The glue runs queries serially, because
  the Asyncify stack is shared. Concurrent requests to one isolate wait in turn.
- **Result formats.** SPARQL XML, CSV and TSV are not produced. Turtle is only
  sent for CONSTRUCT and DESCRIBE, as N-Triples is a subset of it.
- **Experimental upstream.** rete is pre-1.0 and its file format and APIs may
  change. The vendored glue is a snapshot of the rete repository's `docs/`.
  Re-run the copy script after a rete upgrade, then run the tests.
- **Compatibility flag.** `wrangler.jsonc` sets `nodejs_compat`. It was not
  tested without it.
