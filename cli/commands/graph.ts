// fml graph <sub> — build and query the code graph.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { GraphNode } from "../graph/types.ts";
import { GraphIndex, callees, callers, changed, context, flowsFor, gaps, hubs, impact, resolveTargets, routes, search, stats, testsFor, type Dependent, type Neighbour } from "../graph/query.ts";
import { buildGraph, ensureGraph, graphDir } from "../graph/store.ts";
import { provenTouched, touchedLine } from "../flowstatus.ts";
import { UsageError, has, num, str, type Args } from "../util.ts";

export const GRAPH_VALUED = new Set(["out", "base", "depth", "limit", "root"]);

const loc = (n: { file: string; line?: number }): string => (n.file ? `${n.file}${n.line !== undefined ? `:${n.line}` : ""}` : "");
const tags = (n: { tags?: string[] }): string => (n.tags && n.tags.length > 0 ? `  [${n.tags.join(",")}]` : "");

export async function loadIndex(root: string, a: Args): Promise<GraphIndex> {
  const outDir = str(a, "out");
  const { graph, built, refreshed } = await ensureGraph(root, { ...(outDir ? { outDir: resolve(outDir) } : {}), refresh: !has(a, "no-refresh") });
  if (!has(a, "json") && (built || refreshed)) console.error(`fml: code graph ${built ? "built" : "refreshed"} (${graph.nodes.length} nodes, ${graph.buildMs}ms)`);
  return new GraphIndex(graph);
}

export function targetsOf(ix: GraphIndex, specs: string[], root: string, cwd: string): { nodes: GraphNode[]; unresolved: string[] } {
  const nodes: GraphNode[] = [];
  const unresolved: string[] = [];
  for (const s of specs) {
    const hit = resolveTargets(ix, s, root, cwd);
    if (hit.length === 0) unresolved.push(s);
    else nodes.push(...hit);
  }
  return { nodes: [...new Map(nodes.map((n) => [n.id, n])).values()], unresolved };
}

function need(a: Args, what: string, usage: string): string[] {
  if (a.pos.length === 0) throw new UsageError(`usage: fml graph ${usage}   (${what})`);
  return a.pos;
}

function printDeps(title: string, list: Dependent[], limit = 25): void {
  if (list.length === 0) return;
  console.log(`\n${title} (${list.length})`);
  for (const d of list.slice(0, limit)) console.log(`  ${d.score.toFixed(2)}  ${d.conf.padEnd(9)} ${d.name}  ${loc(d)}${tags(d)}   ← ${d.via}`);
  if (list.length > limit) console.log(`  … ${list.length - limit} more (--json for all, --limit N)`);
}

function printNeighbours(title: string, list: Neighbour[]): void {
  console.log(`${title} (${list.length})`);
  for (const n of list) console.log(`  ${n.conf.padEnd(9)} ${n.edge.padEnd(8)} ${n.name}  ${n.file}${n.line !== undefined ? `:${n.line}` : ""}${tags(n)}`);
}

export async function graphCommand(sub: string | undefined, a: Args, root: string, cwd: string): Promise<number> {
  const json = has(a, "json");
  const out = (value: unknown): void => console.log(JSON.stringify(value, null, 2));
  const outDir = str(a, "out");

  switch (sub) {
    case "build": {
      const r = await buildGraph({ root, full: has(a, "full"), writeMap: !has(a, "no-map"), ...(outDir ? { outDir: resolve(outDir) } : {}) });
      const s = stats(new GraphIndex(r.graph));
      if (json) out({ ok: true, dir: r.dir, ms: r.ms, parsed: r.parsed, reused: r.reused, removed: r.removed, skipped: r.skipped, stats: s });
      else {
        console.log(`code graph: ${r.graph.nodes.length} nodes, ${r.graph.edges.length} edges from ${s.files as number} files in ${r.ms}ms`);
        console.log(`  parsed ${r.parsed}, reused ${r.reused} unchanged, dropped ${r.removed}${r.skipped.length > 0 ? `, skipped ${r.skipped.length} (too large or unreadable)` : ""}`);
        console.log(`  ${r.dir}/  (MAP.md is the part to commit; the index is git-ignored)`);
      }
      return 0;
    }
    case "stats": {
      const s = stats(await loadIndex(root, a));
      if (json) out(s);
      else {
        console.log(`files ${s.files as number}  nodes ${s.nodes as number}  edges ${s.edges as number}  (built ${String(s.builtAt).slice(0, 19)}, ${s.buildMs as number}ms)`);
        console.log(`languages  ${Object.entries(s.languages as Record<string, number>).map(([k, v]) => `${k} ${v}`).join(", ")}`);
        console.log(`nodes      ${Object.entries(s.nodesByKind as Record<string, number>).map(([k, v]) => `${k} ${v}`).join(", ")}`);
        console.log(`edges      ${Object.entries(s.edgesByKind as Record<string, Record<string, number>>).map(([k, v]) => `${k} ${Object.values(v).reduce((x, y) => x + y, 0)}`).join(", ")}`);
        console.log(`confidence ${Object.entries(s.confidence as Record<string, number>).map(([k, v]) => `${k} ${v}`).join(", ")}   (calls + uses)`);
        const t = Object.entries(s.tags as Record<string, number>);
        if (t.length > 0) console.log(`tags       ${t.map(([k, v]) => `${k} ${v}`).join(", ")}`);
        if ((s.filesWithParseErrors as number) > 0) console.log(`parse      ${s.filesWithParseErrors as number} file(s) had syntax tree-sitter recovered from`);
      }
      return 0;
    }
    case "impact": {
      const specs = need(a, "what would changing this break", "impact <file|symbol|route>…");
      const ix = await loadIndex(root, a);
      const t = targetsOf(ix, specs, root, cwd);
      if (t.nodes.length === 0) return notFound(specs, json);
      const depth = num(a, "depth");
      const limit = num(a, "limit");
      const r = impact(ix, t.nodes, { ...(depth !== undefined ? { depth } : {}), ...(limit !== undefined ? { limit } : {}), unresolved: t.unresolved });
      if (json) out(r);
      else {
        console.log(`impact of ${r.targets.map((x) => x.name).slice(0, 6).join(", ")}${r.targets.length > 6 ? ` +${r.targets.length - 6}` : ""}`);
        console.log(r.summary);
        if (r.unresolved.length > 0) console.log(`not found: ${r.unresolved.join(", ")}`);
        printDeps("dependents", r.dependents);
        printDeps("routes", r.routes);
        if (r.flows.length > 0) {
          console.log(`\nflows that exercise this (${r.flows.length})`);
          for (const f of r.flows) console.log(`  ${f.score.toFixed(2)}  ${f.conf.padEnd(9)} ${f.file}  steps: ${f.steps.join(", ") || "?"}`);
        }
        printDeps("tests", r.tests);
      }
      return 0;
    }
    case "callers":
    case "callees": {
      const specs = need(a, sub === "callers" ? "who calls or uses this" : "what this calls or uses", `${sub} <symbol|file>`);
      const ix = await loadIndex(root, a);
      const t = targetsOf(ix, specs, root, cwd);
      if (t.nodes.length === 0) return notFound(specs, json);
      const list = sub === "callers" ? callers(ix, t.nodes) : callees(ix, t.nodes);
      if (json) out({ targets: t.nodes.map((n) => n.id), unresolved: t.unresolved, [sub]: list });
      else printNeighbours(`${sub} of ${t.nodes.map((n) => n.id.split("::")[1] ?? n.name).slice(0, 4).join(", ")}`, list);
      return 0;
    }
    case "tests-for": {
      const specs = need(a, "which tests cover this", "tests-for <file|symbol>…");
      const ix = await loadIndex(root, a);
      const t = targetsOf(ix, specs, root, cwd);
      if (t.nodes.length === 0) return notFound(specs, json);
      const list = testsFor(ix, t.nodes);
      if (json) out({ targets: t.nodes.map((n) => n.id), unresolved: t.unresolved, tests: list, files: [...new Set(list.map((x) => x.file))] });
      else if (list.length === 0) console.log("no test reaches this (as far as the graph can tell)");
      else printDeps("tests", list, 40);
      return 0;
    }
    case "flows-for": {
      const specs = need(a, "which flows exercise this code", "flows-for <file|symbol|route>…");
      const ix = await loadIndex(root, a);
      const t = targetsOf(ix, specs, root, cwd);
      if (t.nodes.length === 0) return notFound(specs, json);
      const list = flowsFor(ix, t.nodes, num(a, "depth") ?? 5);
      if (json) out({ targets: t.nodes.map((n) => n.id), unresolved: t.unresolved, flows: list, files: [...new Set(list.map((f) => f.file))] });
      else if (list.length === 0) console.log("no flow exercises this — see: fml graph gaps");
      else for (const f of list) console.log(`${f.score.toFixed(2)}  ${f.conf.padEnd(9)} ${f.file}#${f.id.split("#").pop()}  steps: ${f.steps.join(", ") || "?"}   ← ${f.via}`);
      return 0;
    }
    case "context": {
      const specs = need(a, "the least to read before changing these files", "context <file>…");
      const ix = await loadIndex(root, a);
      const t = targetsOf(ix, specs, root, cwd);
      if (t.nodes.length === 0) return notFound(specs, json);
      const limit = num(a, "limit");
      const r = context(ix, root, t.nodes, { ...(limit !== undefined ? { limit } : {}), unresolved: t.unresolved, includeNameOnly: has(a, "all") });
      if (json) out(r);
      else {
        console.log(`read these (${r.tokens.context} tokens; ${r.tokens.saved})\n`);
        for (const s of r.read) {
          console.log(`${s.file}  ~${s.tokens} tok  — ${s.why.join("; ")}`);
          for (const x of s.ranges ?? []) console.log(`    ${String(x.start).padStart(5)}-${String(x.end).padEnd(5)} ${x.symbol}  (${x.why})`);
        }
        if (r.tests.length > 0) console.log(`\ntests: ${[...new Set(r.tests.map((x) => x.file))].join(", ")}`);
        if (r.flows.length > 0) console.log(`flows: ${[...new Set(r.flows.map((x) => x.file))].join(", ")}`);
      }
      return 0;
    }
    case "changed": {
      const ix = await loadIndex(root, a);
      const depth = num(a, "depth");
      const limit = num(a, "limit");
      const r = changed(ix, root, str(a, "base"), { ...(depth !== undefined ? { depth } : {}), ...(limit !== undefined ? { limit } : {}) });
      if (!r) throw new UsageError("fml graph changed needs a git repository");
      const touched = provenTouched(ix, root, r.affectedFlows);
      const warn = touchedLine(touched);
      if (warn) r.review.unshift(warn);
      if (json) out({ ...r, provenTouched: touched });
      else {
        console.log(`changed against ${r.base.slice(0, 12)}: ${r.files.length} source file(s)${r.flowsChanged.length > 0 ? `, ${r.flowsChanged.length} flow file(s)` : ""}`);
        for (const f of r.files) console.log(`  ${f.status.padEnd(9)} ${f.file}${f.symbols.length > 0 ? `  (${f.symbols.slice(0, 6).join(", ")}${f.symbols.length > 6 ? "…" : ""})` : ""}`);
        if (r.files.length > 0) {
          console.log(`\n${r.impact.summary}`);
          printDeps("dependents", r.impact.dependents, 15);
          printDeps("routes", r.impact.routes, 15);
          printDeps("tests", r.impact.tests, 15);
        }
        if (r.affectedFlows.length > 0) console.log(`\nflows to run: ${r.affectedFlows.join(", ")}`);
        for (const line of r.review) console.log(`  → ${line}`);
      }
      return 0;
    }
    case "search": {
      const q = need(a, "find a symbol, file or route by name", "search <text>").join(" ");
      const list = search(await loadIndex(root, a), q, num(a, "limit") ?? 30);
      if (json) out({ query: q, results: list });
      else if (list.length === 0) console.log(`nothing matches "${q}"`);
      else for (const n of list) console.log(`${n.kind.padEnd(8)} ${n.name}  ${loc(n)}${tags(n)}`);
      return 0;
    }
    case "gaps": {
      const g = gaps(await loadIndex(root, a));
      if (json) out(g);
      else {
        console.log(g.summary);
        if (g.untested.length > 0) {
          console.log(`\nroutes with no flow (${g.untested.length})`);
          for (const r of g.untested) console.log(`  ${(r.methods || "ANY").padEnd(22)} ${r.route}  → ${r.handler || "?"}${r.tests > 0 ? `  (${r.tests} unit test(s))` : ""}`);
        }
        if (g.outbound.length > 0) {
          console.log(`\nendpoints this code calls with no flow (${g.outbound.length})`);
          for (const r of g.outbound.slice(0, 60)) console.log(`  ${(r.methods || "ANY").padEnd(10)} ${r.route}`);
        }
        if (g.screens.length > 0) console.log(`\nscreens no flow visits: ${g.screens.length}  (fml graph routes --json)`);
        if (g.unmatchedSteps.length > 0) {
          console.log(`\nflow steps that match no route here`);
          for (const s of g.unmatchedSteps) console.log(`  ${s.flow}: ${s.steps.join(", ")}`);
        }
      }
      return 0;
    }
    case "routes": {
      const rows = routes(await loadIndex(root, a));
      if (json) out({ routes: rows });
      else for (const r of rows) console.log(`${r.side.padEnd(7)} ${(r.methods || "ANY").padEnd(22)} ${r.route}  → ${r.handler || "?"}${r.flows.length > 0 ? `   flows: ${r.flows.join(", ")}` : ""}`);
      return 0;
    }
    case "hubs": {
      const list = hubs(await loadIndex(root, a), num(a, "limit") ?? 20);
      if (json) out({ hubs: list });
      else for (const h of list) console.log(`${String(h.dependents).padStart(4)}  ${h.name}  ${loc(h)}${tags(h)}`);
      return 0;
    }
    case "map": {
      const f = join(graphDir(root, outDir ? resolve(outDir) : undefined), "MAP.md");
      if (!existsSync(f)) throw new UsageError("no MAP.md yet — run: fml graph build");
      process.stdout.write(readFileSync(f, "utf8"));
      return 0;
    }
    default:
      throw new UsageError(`usage: fml graph <build|impact|callers|callees|tests-for|flows-for|context|changed|search|gaps|routes|hubs|stats|map> [--json]`);
  }
}

function notFound(specs: string[], json: boolean): number {
  if (json) console.log(JSON.stringify({ error: "not-found", unresolved: specs, hint: "fml graph search <text> finds the right name" }, null, 2));
  else console.error(`nothing in the graph matches: ${specs.join(", ")}\n  try: fml graph search <text>`);
  return 1;
}
