// Whether a SPARQL query calls another endpoint with SERVICE. Such a query's
// answer depends on data this Worker does not hold, so it must not be cached
// by ETag. The check looks for the keyword in the query's code only: comments,
// string literals and IRIs are blanked first, and a prefixed name (ex:service)
// or a variable (?service) is not the keyword.
export function usesService(query: string): boolean {
  let code = "";
  let i = 0;
  while (i < query.length) {
    const c = query[i];
    if (c === "#") {
      // A comment runs to the end of the line.
      const end = query.indexOf("\n", i);
      i = end === -1 ? query.length : end;
      code += " ";
    } else if (c === '"' || c === "'") {
      i = skipString(query, i);
      code += '""';
    } else if (c === "<") {
      // An IRI has no spaces or angle brackets inside it. A "<" that is a
      // comparison is followed by a space or a variable, so it is kept.
      const iri = /^<[^<>"{}|^`\\\s]*>/.exec(query.slice(i));
      if (iri) {
        i += iri[0].length;
        code += "<>";
      } else {
        code += c;
        i += 1;
      }
    } else {
      code += c;
      i += 1;
    }
  }
  return /(?<![\w:?$.-])SERVICE(?![\w:-])/i.test(code);
}

// The index just past the string literal that starts at `start`. Handles the
// long forms ("""...""" and '''...''') and backslash escapes. An unclosed
// string runs to the end of the query, which leaves it for the engine to reject.
function skipString(query: string, start: number): number {
  const quote = query[start];
  const triple = quote.repeat(3);
  if (query.startsWith(triple, start)) {
    const end = query.indexOf(triple, start + 3);
    return end === -1 ? query.length : end + 3;
  }
  let i = start + 1;
  while (i < query.length) {
    if (query[i] === "\\") {
      i += 2;
    } else if (query[i] === quote) {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return query.length;
}
