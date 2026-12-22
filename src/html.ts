/**
 * One self-contained HTML page with every workflow's diagram. The browser draws them with
 * Mermaid from a pinned CDN URL, so opening the page needs network access. Workflow names
 * and labels come from source code someone else wrote: everything is escaped, and a
 * Content-Security-Policy allows no script but Mermaid and the page's own.
 */

import { createHash } from "node:crypto";
import { toMermaid } from "./mermaid.js";
import type { MermaidOptions } from "./mermaid.js";
import type { StepsIR } from "./ir.js";

export const MERMAID_URL = "https://cdn.jsdelivr.net/npm/mermaid@12.4.1/dist/mermaid.min.js";
const MERMAID_SRI = "sha384-z0cuOi4jvuyyFKlaE/uufTDT1IuX+FasUgwIYWcQpTQbzihEruzZs4waB7YMxREO";

/** Marks a page this tool wrote. */
export const HTML_GENERATOR = `<meta name="generator" content="workflow-steps">`;

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A file name for a workflow: letters, digits, `_`, `.` and `-`. */
export const fileSafe = (name: string) => name.replace(/[^A-Za-z0-9_.-]+/g, "-");

// Static: nothing from the analysed code is ever placed in here.
const SCRIPT = `(async () => {
  const sections = document.querySelectorAll("section.workflow");
  const say = (box, text) => { box.textContent = text; };
  if (!window.mermaid) {
    for (const s of sections) say(s.querySelector(".diagram"), "Mermaid could not be loaded from cdn.jsdelivr.net. The Mermaid source is below.");
    return;
  }
  // useMaxWidth false: each diagram keeps its natural size, and a wide one scrolls sideways.
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", flowchart: { useMaxWidth: false } });
  let n = 0;
  for (const s of sections) {
    const box = s.querySelector(".diagram");
    try {
      const { svg } = await mermaid.render("diagram-" + ++n, s.querySelector(".source").textContent);
      box.innerHTML = svg;
      s.querySelector("[data-action=svg]").disabled = false;
    } catch (e) {
      say(box, "Mermaid could not draw this diagram: " + (e && e.message ? e.message : e));
    }
  }
})();
document.addEventListener("click", async (ev) => {
  const button = ev.target.closest("button[data-action]");
  if (!button) return;
  const s = button.closest("section.workflow");
  if (button.dataset.action === "copy") {
    try { await navigator.clipboard.writeText(s.querySelector(".source").textContent); button.textContent = "Copied"; }
    catch { s.querySelector("details").open = true; button.textContent = "Select the source below to copy it"; }
    return;
  }
  const svg = s.querySelector(".diagram svg");
  if (!svg) return;
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = s.dataset.file + ".svg";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
`;

const STYLE = `body { font: 15px/1.5 system-ui, sans-serif; margin: 2rem auto; max-width: 70rem; padding: 0 1rem; color: #1f2328; }
h2 { margin-top: 3rem; border-bottom: 1px solid #d0d7de; padding-bottom: .25rem; }
.where { color: #59636e; font-size: 13px; }
.diagram { overflow-x: auto; padding: 1rem; border: 1px solid #d0d7de; border-radius: 6px; }
.diagram svg { display: block; max-width: none; margin: 0 auto; }
pre { background: #f6f8fa; padding: .75rem; overflow-x: auto; font-size: 13px; }
button { font: inherit; margin-right: .5rem; }
`;

export function toHtml(ir: StepsIR, options: Omit<MermaidOptions, "workflow"> = {}): string {
  const scriptHash = createHash("sha256").update(SCRIPT).digest("base64");
  const csp = `default-src 'none'; script-src ${MERMAID_URL} 'sha256-${scriptHash}'; style-src 'unsafe-inline'; img-src data:; font-src data:`;
  const count = ir.workflows.length;
  const sections = ir.workflows.map((wf, i) => `<section class="workflow" id="wf-${i + 1}" data-file="${escapeHtml(fileSafe(wf.name))}">
<h2>${escapeHtml(wf.name)}</h2>
${wf.title ? `<p>${escapeHtml(wf.title)}</p>\n` : ""}<p class="where">${escapeHtml(`${wf.loc.file}:${wf.loc.line}`)}</p>
<div class="diagram">Drawing the diagram.</div>
<p><button type="button" data-action="svg" disabled>Download SVG</button><button type="button" data-action="copy">Copy Mermaid source</button></p>
<details><summary>Mermaid source</summary><pre><code class="source">${escapeHtml(toMermaid(wf, options))}</code></pre></details>
</section>
`).join("");
  const index = count > 1 ? `<ul>\n${ir.workflows.map((wf, i) => `<li><a href="#wf-${i + 1}">${escapeHtml(wf.name)}</a></li>`).join("\n")}\n</ul>\n` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${HTML_GENERATOR}
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Workflow steps</title>
<style>
${STYLE}</style>
</head>
<body>
<h1>Workflow steps</h1>
<p>${count === 0 ? "No workflows were found." : `${count} workflow${count === 1 ? "" : "s"}.`} Generated by workflow-steps from the source code. The diagrams are drawn in the browser by Mermaid, loaded from cdn.jsdelivr.net.</p>
${index}${sections}<script src="${MERMAID_URL}" integrity="${MERMAID_SRI}" crossorigin="anonymous"></script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
