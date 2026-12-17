// MAP.md — the part of the graph worth committing. It is the API surface in
// words, with no timestamps, counts that churn, or hashes: it changes when a
// route, a flow link or a hub changes, and not otherwise.

import { GraphIndex, gaps, hubs, routes } from "./query.ts";
import type { Graph } from "./types.ts";

const cell = (s: string): string => s.replace(/\|/g, "\\|");

export function renderMap(graph: Graph): string {
  const ix = new GraphIndex(graph);
  const rows = routes(ix);
  const g = gaps(ix);
  const lines: string[] = [];
  lines.push("# Code map", "");
  lines.push("Written by `fml graph build`; do not edit by hand. It lists what the code graph knows about this", "repo's surface: routes, the code behind them, and the flows that exercise them. The full graph", "(callers, impact, tests) is rebuilt from source on any machine with `fml graph build`.", "");

  const server = rows.filter((r) => r.side === "server");
  if (server.length > 0) {
    lines.push("## Routes", "", "| Route | Methods | Handler | Flows |", "|---|---|---|---|");
    for (const r of server) lines.push(`| \`${cell(r.route)}\`${r.unmounted ? " (prefix unknown)" : ""} | ${r.methods || "any"} | ${r.handler ? `\`${cell(r.handler)}\`` : "?"} | ${r.flows.length > 0 ? r.flows.map((f) => `\`${f}\``).join(", ") : "—"} |`);
    lines.push("");
    lines.push("## Routes with no flow", "");
    if (g.untested.length === 0) lines.push("None: every route is exercised by at least one flow.");
    else for (const r of g.untested) lines.push(`- \`${r.methods || "ANY"} ${r.route}\` → ${r.handler ? `\`${r.handler}\`` : "?"}`);
    lines.push("");
  }
  const app = rows.filter((r) => r.side === "app");
  if (app.length > 0) {
    lines.push("## Screens", "", "| App route | Screen | Flows |", "|---|---|---|");
    for (const r of app) lines.push(`| \`${cell(r.route)}\` | ${r.handler ? `\`${cell(r.handler)}\`` : "?"} | ${r.flows.length > 0 ? r.flows.map((f) => `\`${f}\``).join(", ") : "—"} |`);
    lines.push("");
  }
  const client = rows.filter((r) => r.side === "client");
  if (client.length > 0) {
    lines.push("## Endpoints this code calls", "", "| Endpoint | Methods | Called from | Flows |", "|---|---|---|---|");
    for (const r of client) {
      const from = [...new Set((ix.in.get(`endpoint:${r.route}`) ?? []).filter((e) => e.kind === "requests").map((e) => ix.node(e.from)?.file ?? ""))].filter(Boolean).sort();
      lines.push(`| \`${cell(r.route)}\` | ${r.methods || "any"} | ${from.slice(0, 3).map((f) => `\`${f}\``).join(", ")}${from.length > 3 ? ` +${from.length - 3}` : ""} | ${r.flows.length > 0 ? r.flows.map((f) => `\`${f}\``).join(", ") : "—"} |`);
    }
    lines.push("");
  }
  const flows = graph.nodes.filter((n) => n.kind === "flow");
  if (flows.length > 0) {
    lines.push("## Flows", "");
    for (const f of flows) {
      const hits = [...new Set((ix.out.get(f.id) ?? []).filter((e) => e.kind === "exercises").map((e) => ix.node(e.to)?.name ?? ""))].filter(Boolean).sort();
      lines.push(`- \`${f.id.replace(/^flow:/, "")}\`: ${hits.length > 0 ? hits.map((h) => `\`${h}\``).join(", ") : "no route in this repo"}`);
    }
    lines.push("");
  }
  const top = hubs(ix, 20).map((h) => h.id).sort();
  if (top.length > 0) {
    lines.push("## Hubs", "", "The most depended-on symbols (alphabetical). A change here travels: run `fml graph impact <name>` first.", "");
    for (const h of top) lines.push(`- \`${h}\``);
    lines.push("");
  }
  if (server.length + app.length + client.length + flows.length + top.length === 0) lines.push("Nothing to map yet: no routes, flows or hubs were found.", "");
  return lines.join("\n");
}
