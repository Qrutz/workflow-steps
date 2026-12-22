// A tiny assertion harness. The last line printed is the verdict, which is what a
// runner scraping stdout shows beside a failed check.

let failures = 0;
let passes = 0;

export function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) { passes++; console.log(`  ok    ${label}`); return; }
  failures++;
  console.log(`  FAIL  ${label}`);
  if (detail !== undefined && detail !== "") {
    const shown = typeof detail === "string" ? detail : JSON.stringify(detail, null, 2);
    console.log(shown.split("\n").map((l) => `        ${l}`).join("\n"));
  }
}

export function section(title: string): void {
  console.log(`\n${title}\n`);
}

export function note(text: string): void {
  console.log(`  note  ${text}`);
}

export function done(): never {
  console.log(failures === 0 ? `\n${passes} checks passed` : `\n${failures} of ${passes + failures} checks FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

/** The subset of JSON Schema draft-07 that schema/ir.schema.json uses. Returns the first problems found. */
export function validate(schema: any, value: unknown, root: any = schema, path = "$"): string[] {
  if (schema.$ref) {
    const target = String(schema.$ref).replace(/^#\//, "").split("/").reduce((o: any, k: string) => o?.[k], root);
    if (!target) return [`${path}: unresolved $ref ${schema.$ref}`];
    return validate(target, value, root, path);
  }
  const errors: string[] = [];
  if ("const" in schema && value !== schema.const) errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(", ")}`);
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value;
  if (schema.type && !(schema.type === type || (schema.type === "number" && type === "integer"))) { errors.push(`${path}: expected ${schema.type}, got ${type}`); return errors; }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match ${schema.pattern}`);
  }
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below ${schema.minimum}`);
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...validate(schema.items, v, root, `${path}[${i}]`)));
  if (type === "object") {
    const o = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!(k in o)) errors.push(`${path}: missing ${k}`);
    for (const [k, v] of Object.entries(o)) {
      const sub = schema.properties?.[k];
      if (sub) errors.push(...validate(sub, v, root, `${path}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${path}: unexpected property ${k}`);
    }
  }
  return errors.slice(0, 20);
}

/** Structural lint for a Mermaid flowchart: what a parser would refuse, checked by construction. */
export function lintMermaid(text: string): string[] {
  const errors: string[] = [];
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (!/^flowchart (TD|LR)$/.test(lines[0] ?? "")) errors.push(`first line is not a flowchart header: ${lines[0]}`);
  const declared = new Set<string>();
  const edges: Array<[string, string, string]> = [];
  let depth = 0;
  const ID = "[A-Za-z][A-Za-z0-9_]*";
  for (const raw of lines.slice(1)) {
    const l = raw.trim();
    // Every label is one double-quoted string with no raw quote, bracket-breaking or HTML character inside.
    const quoted = l.match(/"[^"]*"/g) ?? [];
    if ((l.match(/"/g) ?? []).length % 2 !== 0) errors.push(`unbalanced quotes: ${l}`);
    for (const q of quoted) if (/[<>`]/.test(q.replace(/<br\/>/g, ""))) errors.push(`raw markup inside a label: ${q}`);
    let m: RegExpExecArray | null;
    if ((m = new RegExp(`^subgraph (${ID})\\["[^"]*"\\]$`).exec(l))) { declared.add(m[1]!); depth++; continue; }
    if (l === "end") { depth--; if (depth < 0) errors.push("an end without a subgraph"); continue; }
    if (/^classDef \w+ [\w\-: ,#.]+$/.test(l)) continue;
    if ((m = new RegExp(`^(${ID}) (-->|-\\.->)(\\|"[^"]*"\\|)? (${ID})$`).exec(l))) { edges.push([m[1]!, m[4]!, l]); continue; }
    if ((m = new RegExp(`^(${ID})(\\(\\["[^"]*"\\]\\)|\\["[^"]*"\\]|\\[\\["[^"]*"\\]\\]|\\{"[^"]*"\\}|\\{\\{"[^"]*"\\}\\}|>"[^"]*"\\]|\\[/"[^"]*"/\\])(:::\\w+)?$`).exec(l))) {
      if (declared.has(m[1]!)) errors.push(`declared twice: ${m[1]}`);
      declared.add(m[1]!);
      continue;
    }
    errors.push(`not a node, an edge, a subgraph or a classDef: ${l}`);
  }
  if (depth !== 0) errors.push(`${depth} subgraph(s) not closed`);
  for (const [a, b, l] of edges) { if (!declared.has(a) || !declared.has(b)) errors.push(`edge to an undeclared id: ${l}`); }
  for (const id of declared) if (/^(end|subgraph|graph|flowchart|class|click|style|default)$/i.test(id)) errors.push(`reserved word as id: ${id}`);
  return errors;
}
