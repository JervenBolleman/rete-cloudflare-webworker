// Builds a .rete file from an RDF file, with the same engine the Worker
// vendors (src/vendor, from scripts/copy-rete-wasm.mjs). Run it after the
// copy step, so the vendored engine exists.
//
// Usage: node scripts/build-rete.mjs <input> <format> <output.rete>
//   format: ttl, nt, nq, trig, rdfxml, jsonld or yamlld (text formats only;
//   Jelly is binary and is not supported here)
import { readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const [input, format, output] = process.argv.slice(2);
if (!input || !format || !output) {
  console.error("usage: node scripts/build-rete.mjs <input> <format> <output.rete>");
  process.exit(2);
}

const vendor = new URL("../src/vendor/", import.meta.url);
const { default: engine } = await import(new URL("rete_wasm_async.js", vendor).href);
await engine({ module_or_path: await readFile(new URL("rete_wasm_bg.wasm", vendor)) });

const path = isAbsolute(input) ? input : resolve(input);
const size = (await stat(path)).size;
if (format === "jelly") {
  console.error("jelly is binary and is not supported by this script");
  process.exit(2);
}
const started = Date.now();
// A text build takes the whole file as a JavaScript string, and V8 caps a
// string at about 512 MB (a larger file fails with "Invalid string length").
// Past this size, build_bytes takes the raw bytes instead. It gives a slightly
// different file for the same input (it derives a card), so the text path
// stays for smaller files.
const BYTES_PATH_ABOVE = 256 * 1024 * 1024;
const data = await readFile(path);
const bytes =
  size > BYTES_PATH_ABOVE
    ? engine.build_bytes(data, format, "", "", false)
    : engine.build(data.toString("utf8"), format);
await writeFile(output, bytes);
console.log(
  `built ${output}: ${bytes.length} bytes from ${path} (${size} bytes, ${format}) in ${Date.now() - started} ms`,
);
