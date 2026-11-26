export const SPARQL_JSON = "application/sparql-results+json";
export const N_TRIPLES = "application/n-triples";
export const TURTLE = "text/turtle";

export interface QueryAnswer {
  status: number;
  contentType: string;
  body: string;
}

// Runs the query through `run` (which returns the engine's JSON envelope)
// and serializes the answer for the client's Accept header:
// - SELECT and ASK: SPARQL 1.1 JSON results, or 406 if Accept rules that out.
// - CONSTRUCT and DESCRIBE: N-Triples, or Turtle if asked for it (N-Triples
//   is a subset of Turtle, so the same bytes serve both).
// Throws on a query the engine rejects, so the caller can turn that into a 400.
export async function answer(
  run: (query: string) => Promise<string>,
  query: string,
  accept: string | null,
): Promise<QueryAnswer> {
  const envelope = JSON.parse(await run(query)) as RawEnvelope;
  switch (envelope.kind) {
    case "select":
    case "ask": {
      if (!accepts(accept, [SPARQL_JSON])) {
        return notAcceptable(`SELECT and ASK answer only as ${SPARQL_JSON}`);
      }
      const body = envelope.kind === "ask"
        ? { head: {}, boolean: envelope.boolean }
        : selectJson(envelope);
      return { status: 200, contentType: SPARQL_JSON, body: JSON.stringify(body) };
    }
    case "construct": {
      const preferred = preferredGraphFormat(accept);
      if (preferred === undefined) {
        return notAcceptable(`CONSTRUCT and DESCRIBE answer only as ${N_TRIPLES} or ${TURTLE}`);
      }
      // The engine already writes each term in N-Triples form.
      const lines = (envelope.triples ?? [])
        .map((triple) => `${triple.join(" ")} .\n`)
        .join("");
      return { status: 200, contentType: preferred, body: lines };
    }
    default:
      throw new Error(`unexpected result kind: ${envelope.kind}`);
  }
}

// The shape of the JSON envelope the engine returns for format "json"
// (crates/rete-core/src/results.rs, results_envelope_json).
interface RawEnvelope {
  kind: "select" | "ask" | "construct";
  vars?: string[];
  rows?: Record<string, string | null | undefined>[];
  boolean?: boolean;
  triples?: string[][];
}

function selectJson(envelope: RawEnvelope) {
  const vars = envelope.vars ?? [];
  const bindings = (envelope.rows ?? []).map((row) => {
    const binding: Record<string, object> = {};
    for (const variable of vars) {
      const token = row[variable];
      if (token !== undefined && token !== null) {
        binding[variable] = sparqlJsonTerm(parseToken(token));
      }
    }
    return binding;
  });
  return { head: { vars }, results: { bindings } };
}

interface ParsedTerm {
  kind: "iri" | "bnode" | "literal" | "triple";
  value: string;
  datatype?: string;
  lang?: string;
}

// Reads one term in N-Triples surface form, as the engine writes it: "<iri>",
// "_:b", "\"lit\"@en", "\"1\"^^<xsd:integer>", or a quoted triple "<<...>>".
export function parseToken(token: string): ParsedTerm {
  if (token.startsWith("<<")) return { kind: "triple", value: token };
  if (token.startsWith("<") && token.endsWith(">")) return { kind: "iri", value: token.slice(1, -1) };
  if (token.startsWith("_:")) return { kind: "bnode", value: token };
  if (!token.startsWith('"')) return { kind: "literal", value: token };
  let end = 1;
  while (end < token.length && token[end] !== '"') {
    end += token[end] === "\\" ? 2 : 1;
  }
  const value = unescapeLiteral(token.slice(1, end));
  const rest = token.slice(end + 1);
  if (rest.startsWith("@")) return { kind: "literal", value, lang: rest.slice(1) };
  if (rest.startsWith("^^<") && rest.endsWith(">")) {
    return { kind: "literal", value, datatype: rest.slice(3, -1) };
  }
  return { kind: "literal", value };
}

const ESCAPES: Record<string, string> = { t: "\t", b: "\b", n: "\n", r: "\r", f: "\f", '"': '"', "'": "'", "\\": "\\" };

function unescapeLiteral(text: string): string {
  return text.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (_, code: string) => {
    if (code.startsWith("u") || code.startsWith("U")) {
      return String.fromCodePoint(parseInt(code.slice(1), 16));
    }
    return ESCAPES[code] ?? code;
  });
}

function sparqlJsonTerm(term: ParsedTerm): Record<string, string> {
  switch (term.kind) {
    case "iri":
      return { type: "uri", value: term.value };
    case "bnode":
      return { type: "bnode", value: term.value.replace(/^_:/, "") };
    case "literal": {
      const out: Record<string, string> = { type: "literal", value: term.value };
      if (term.lang) {
        out["xml:lang"] = term.lang;
      } else if (term.datatype) {
        out.datatype = term.datatype;
      }
      return out;
    }
    default:
      // RDF-star quoted triples have no SPARQL 1.1 JSON form; send the
      // N-Triples surface text as a plain literal rather than dropping it.
      return { type: "literal", value: term.value };
  }
}

function notAcceptable(message: string): QueryAnswer {
  return { status: 406, contentType: "text/plain; charset=utf-8", body: `${message}\n` };
}

// The media ranges in an Accept header that the client will take (q > 0),
// lowercased, with parameters dropped.
function acceptedTypes(accept: string | null): string[] {
  if (accept === null || accept.trim() === "") {
    return ["*/*"];
  }
  return accept
    .split(",")
    .map((range) => {
      const [type, ...params] = range.split(";").map((part) => part.trim().toLowerCase());
      const q = params.find((param) => param.startsWith("q="));
      return { type, q: q === undefined ? 1 : Number(q.slice(2)) };
    })
    .filter(({ type, q }) => type !== "" && q > 0)
    .map(({ type }) => type);
}

// True when the client takes any of `offered` (or a wildcard that covers it).
function accepts(accept: string | null, offered: string[]): boolean {
  const taken = acceptedTypes(accept);
  return taken.some((type) => type === "*/*" || type === "application/*" || offered.includes(type));
}

// The graph format to answer a CONSTRUCT or DESCRIBE in, or undefined if the
// client takes neither N-Triples nor Turtle. Turtle wins only when it is
// asked for and N-Triples is not.
function preferredGraphFormat(accept: string | null): string | undefined {
  const taken = acceptedTypes(accept);
  const wildcard = taken.some((type) => type === "*/*" || type === "text/*" || type === "application/*");
  const wantsNTriples = wildcard || taken.includes(N_TRIPLES);
  const wantsTurtle = taken.includes(TURTLE);
  if (wantsNTriples) {
    return taken.includes(TURTLE) && !taken.includes(N_TRIPLES) && !wildcard ? TURTLE : N_TRIPLES;
  }
  return wantsTurtle ? TURTLE : undefined;
}
