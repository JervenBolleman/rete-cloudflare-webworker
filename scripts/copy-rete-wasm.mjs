// Vendors the Asyncify build of the rete engine into src/vendor/.
//
// The npm package rete-graph ships only the synchronous build, which needs
// synchronous XHR for remote files. Workers have none, so this Worker uses
// the Asyncify build: every remote range read suspends the wasm and resumes
// on an async fetch(). That build is the prebuilt one in the rete repository's
// docs/ directory, produced by scripts/build_playground.py there.
//
// Usage: node scripts/copy-rete-wasm.mjs <path/to/rete/docs>
// Give the path explicitly, and check out the rete release you mean (for
// example the v0.8.1 tag), since the engine is what the Worker runs. Run it
// before dev, test and deploy.
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const argument = process.argv[2];
if (!argument) {
  console.error("usage: node scripts/copy-rete-wasm.mjs <path/to/rete/docs>");
  process.exit(2);
}
const docs = new URL(`${argument.replace(/\/$/, "")}/`, `file://${process.cwd()}/`);
const glue = new URL("rete_wasm_async.js", docs);
const wasm = new URL("rete_wasm_async.wasm", docs);
if (!existsSync(glue) || !existsSync(wasm)) {
  console.error(`No rete_wasm_async.{js,wasm} in ${docs.pathname}; pass the rete docs/ directory.`);
  process.exit(1);
}

const vendor = new URL("../src/vendor/", import.meta.url);
await mkdir(vendor, { recursive: true });

// Changes to the glue, all needed in a Worker:
//
// 1. Range reads ask for cache: 'default' outside WebKit. workerd rejects that
//    mode ("Unsupported cache mode: default"). The Worker has no browser HTTP
//    cache to respect, so 'no-store' is the right mode here.
// 2. The glue is a classic script that assigns `let wasm_bindgen`. Export it so
//    a module can import it.
// 3. Range reads go through a replaceable fetch (setFetch), see below.
const CACHE_MODE = "cache: __reteNoStore ? 'no-store' : 'default'";
let source = await readFile(glue, "utf8");
const occurrences = source.split(CACHE_MODE).length - 1;
if (occurrences !== 1) {
  console.error(`Expected one range-read cache mode in the glue, found ${occurrences}. Update this script.`);
  process.exit(1);
}
source = source.replace(CACHE_MODE, "cache: 'no-store'");

// 3. Range reads go through a replaceable fetch, so the Worker can sign its
//    requests for R2's S3 API (see src/store.ts). The glue calls fetch(url, ...)
//    at four sites: range reads, the header read, and HEAD. Each goes through
//    __reteFetch, which defaults to the global fetch.
const FETCH_SITE = /([ (])fetch\(url,/g;
const OPENER = "let wasm_bindgen = (function(exports) {";
const sites = source.match(FETCH_SITE)?.length ?? 0;
if (sites !== 4 || source.split(OPENER).length - 1 !== 1) {
  console.error(`Expected four fetch(url, ...) sites and one module opener, found ${sites}. Update this script.`);
  process.exit(1);
}
source = source.replace(FETCH_SITE, "$1__reteFetch(url,");
source = source.replace(
  OPENER,
  `${OPENER}
    let __reteFetch = (input, init) => fetch(input, init);
    exports.setFetch = function (f) {
        __reteFetch = f || ((input, init) => fetch(input, init));
    };`,
);

// 4. The import object lists "env" three times (import1, import2 and import3,
//    where import2 and import3 are aliases of import1). In an object literal the
//    last key wins, so the result is the same, but esbuild warns on each
//    duplicate. Keep one.
const DUP_ENV = /"env": import1,\s*"env": import2,\s*"env": import3,/;
if (source.match(DUP_ENV)?.length !== 1 || !source.includes("const import2 = import1;")) {
  console.error('Expected the duplicate "env" import keys and their aliases. Update this script.');
  process.exit(1);
}
source = source.replace(DUP_ENV, '"env": import1,');

await writeFile(new URL("rete_wasm_async.js", vendor), `${source}\nexport default wasm_bindgen;\n`);
await copyFile(wasm, new URL("rete_wasm_bg.wasm", vendor));
await copyFile(
  new URL("rete_wasm_async.d.ts", new URL("../scripts/", import.meta.url)),
  new URL("rete_wasm_async.d.ts", vendor),
);
console.log(`vendored the Asyncify rete engine from ${docs.pathname} into src/vendor/`);
