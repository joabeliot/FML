// fml lint · list · new · status · drift · show

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { VERSION, discoverFlows, loadConfig, newFlowDir, nodeScript } from "../config.ts";
import { checkFlow, readRuns, selectFlows } from "../flowfiles.ts";
import { isSourceFile, listRepoFiles } from "../graph/files.ts";
import { flowStatuses } from "../flowstatus.ts";
import { GraphIndex, gaps } from "../graph/query.ts";
import { freshness, loadGraph } from "../graph/store.ts";
import { UsageError, has, type Args } from "../util.ts";

export function lintCommand(a: Args, root: string, cwd: string): number {
  let flows;
  try {
    flows = selectFlows(root, cwd, a.pos);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  if (flows.length === 0) throw new UsageError("no flows to lint — give a file, or put flows in fml/flows/ or lore/fml/");
  const checks = flows.map((f) => checkFlow(f.abs, f.shown));
  const errors = checks.reduce((n, c) => n + c.errors, 0);
  const warnings = checks.reduce((n, c) => n + c.warnings, 0);
  if (has(a, "json")) console.log(JSON.stringify({ ok: errors === 0, errors, warnings, files: checks }, null, 2));
  else {
    for (const c of checks) {
      const shown = c.issues.filter((i) => has(a, "all") || i.severity !== "info");
      console.log(`${c.errors > 0 ? "✖" : c.warnings > 0 ? "!" : "✔"}  ${c.file}${c.type === "roadmap" ? "  (roadmap)" : ""}`);
      for (const i of shown) console.log(`     ${i.severity.padEnd(7)} ${i.where}: ${i.message}`);
    }
    console.log(`\n${checks.length} file(s), ${errors} error(s), ${warnings} warning(s)`);
  }
  return errors === 0 ? 0 : 1;
}

export function listCommand(a: Args, root: string): number {
  const cfg = loadConfig(root);
  const runs = readRuns(root);
  const rows = discoverFlows(root, cfg).map((f) => {
    const c = checkFlow(join(root, f), f);
    return { file: f, type: c.type, docs: c.docs, errors: c.errors, warnings: c.warnings, lastRun: runs[f] ?? null };
  });
  if (has(a, "json")) {
    console.log(JSON.stringify({ root, flowDirs: cfg.flows, flows: rows }, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    console.log(`no flows in ${cfg.flows.join(", ")} — create one with: fml new <name>`);
    return 0;
  }
  for (const r of rows) {
    const steps = r.docs.reduce((n, d) => n + d.apiSteps + d.uiSteps, 0);
    const last = r.lastRun ? (r.lastRun.ok ? `passed ${r.lastRun.passed}/${r.lastRun.total}` : `FAILED at ${r.lastRun.failedAt ?? "?"}`) + ` ${r.lastRun.at.slice(0, 10)}` : r.type === "roadmap" ? "" : "never run";
    console.log(`${r.errors > 0 ? "✖" : "·"}  ${r.file.padEnd(40)} ${r.type === "roadmap" ? "roadmap".padEnd(14) : `${r.docs.length} doc, ${steps} step`.padEnd(14)} ${last}`);
  }
  return 0;
}

const FLOW_TEMPLATE = (name: string): string => `# ${name} — run it with: fml run ${name}
# {apiBase} is a run-time input: --var apiBase=https://…, FML_VAR_apiBase,
# or the project's environment through Keel (fml run ${name} --env staging).
@meta
  title: ${name}
  base: {apiBase}

@nodes
  health = api
  Done   = page

@node health {
  method: GET
  path: /health/
  expect: 200
}

@flow
  health -200> Done
`;

const ROADMAP_TEMPLATE = (name: string): string => `# ${name} — a roadmap: A -> B means B depends on A.
@meta
  type: roadmap
  title: ${name}

@nodes
  start = milestone
`;

export function newCommand(a: Args, root: string): number {
  const name = a.pos[0];
  if (!name) throw new UsageError("usage: fml new <name> [--roadmap]");
  if (!/^[A-Za-z0-9][\w./-]*$/.test(name) || name.includes("..")) throw new UsageError(`"${name}" is not a usable flow name (letters, digits, - _ /)`);
  const cfg = loadConfig(root);
  const dir = newFlowDir(root, cfg);
  const rel = `${dir}/${name.replace(/\.fml$/, "")}.fml`;
  const abs = join(root, rel);
  if (existsSync(abs)) throw new UsageError(`${rel} already exists`);
  mkdirSync(dirname(abs), { recursive: true });
  const base = name.replace(/\.fml$/, "").split("/").pop() ?? name;
  writeFileSync(abs, has(a, "roadmap") ? ROADMAP_TEMPLATE(base) : FLOW_TEMPLATE(base));
  console.log(`created ${rel}`);
  console.log(has(a, "roadmap") ? `open it: fml open` : `edit it, then: fml lint ${rel} && fml run ${rel} --var apiBase=http://localhost:8000`);
  return 0;
}

export interface StatusItem {
  level: "error" | "warn" | "info";
  id: string;
  text: string;
}
export interface Status {
  tool: "fml";
  version: string;
  ok: boolean;
  summary: string;
  items: StatusItem[];
}

/** Link contract §2: the same shape in lore, keel and fml. Never a secret, never a network call. */
export function status(root: string): Status {
  const items: StatusItem[] = [];
  const cfg = loadConfig(root);
  const flows = discoverFlows(root, cfg);
  const runs = readRuns(root);
  const parts: string[] = [];

  if (flows.length === 0) {
    items.push({ level: "info", id: "flows", text: `no flows in ${cfg.flows.join(", ")} (fml new <name>)` });
    parts.push("no flows");
  } else {
    let runnable = 0;
    let lintBad = 0;
    let failed = 0;
    let never = 0;
    let passed = 0;
    for (const f of flows) {
      const c = checkFlow(join(root, f), f);
      if (c.errors > 0) {
        lintBad++;
        const first = c.issues.find((i) => i.severity === "error");
        items.push({ level: "error", id: `lint:${f}`, text: `${f}: ${c.errors} lint error(s) — ${first?.where ?? ""}: ${first?.message ?? ""}`.slice(0, 240) });
      }
      if (c.type === "roadmap") continue;
      runnable++;
      const last = runs[f];
      if (!last) never++;
      else if (last.ok) passed++;
      else {
        failed++;
        items.push({ level: "error", id: `run:${f}`, text: `${f}: last run ${last.failedAt ? `failed at ${last.failedAt}` : "could not start"} (${last.passed}/${last.total} passed, ${last.at.slice(0, 16).replace("T", " ")}${last.env ? `, ${last.env}` : ""})` });
      }
    }
    items.unshift({ level: "info", id: "flows", text: `${flows.length} flow file(s) in ${cfg.flows.filter((d) => flows.some((f) => f.startsWith(`${d}/`))).join(", ")}: ${passed} passed last run, ${failed} failed, ${never} never run` });
    parts.push(`${flows.length} flow(s)`);
    if (lintBad > 0) parts.push(`${lintBad} with lint errors`);
    if (failed > 0) parts.push(`${failed} failing`);
    if (never > 0 && runnable > 0) items.push({ level: "info", id: "never-run", text: `${never} flow(s) have never been run here` });
  }

  const graph = loadGraph(root);
  if (!graph) {
    const hasSource = listRepoFiles(root).some((f) => isSourceFile(f, cfg.graph.exclude));
    if (hasSource) {
      items.push({ level: "warn", id: "graph-missing", text: "no code graph yet — build it with: fml graph build" });
      parts.push("no code graph");
    }
  } else {
    const fr = freshness(root, graph);
    const n = fr.changed.length + fr.added.length + fr.removed.length;
    if (fr.stale) {
      items.push({ level: "warn", id: "graph-stale", text: `code graph is stale: ${n > 0 ? `${n} file(s) changed` : "built by another fml version"} since ${graph.builtAt.slice(0, 16).replace("T", " ")} — fml graph build (queries refresh it themselves)` });
      parts.push("graph stale");
    } else {
      items.push({ level: "info", id: "graph", text: `code graph is fresh: ${graph.nodes.length} nodes, ${graph.edges.length} edges, built ${graph.builtAt.slice(0, 16).replace("T", " ")}` });
      parts.push("graph fresh");
    }
    if (!fr.stale) {
      // per-flow status needs line ranges that match the files, so only from a fresh graph
      const fs = flowStatuses(new GraphIndex(graph), root);
      const touched = fs.flatMap((f) => f.envs.filter((e) => e.state === "changed").map((e) => `${f.flow} (${e.env})`));
      const failing = fs.flatMap((f) => f.envs.filter((e) => e.state === "failing").map((e) => `${f.flow} (${e.env})`));
      const proven = fs.filter((f) => f.envs.some((e) => e.state === "proven")).length;
      const fresh = fs.filter((f) => f.envs.length === 0).length;
      if (fs.length > 0) items.push({ level: "info", id: "flow-status", text: `flow status: ${proven} proven, ${touched.length} changed since proven, ${failing.length} failing, ${fresh} new (fml flow status)` });
      if (touched.length > 0) {
        items.push({ level: "warn", id: "flows-changed", text: `code changed under proven flow(s): ${touched.slice(0, 6).join(", ")}${touched.length > 6 ? ` (+${touched.length - 6} more)` : ""} — run them again (fml flow status)` });
        parts.push(`${touched.length} proven flow(s) changed`);
      }
    }
    const g = gaps(new GraphIndex(graph));
    if (g.routes > 0 && g.untested.length > 0) {
      items.push({ level: "warn", id: "routes-untested", text: `${g.untested.length}/${g.routes} routes have no flow (fml graph gaps)` });
      parts.push(`${g.untested.length}/${g.routes} routes untested`);
    } else if (g.routes > 0) items.push({ level: "info", id: "routes", text: `all ${g.routes} routes have a flow` });
    if (g.unmatchedSteps.length > 0) items.push({ level: "info", id: "steps-unmatched", text: `${g.unmatchedSteps.reduce((x, s) => x + s.steps.length, 0)} flow step(s) match no route in this repo (fml graph gaps)` });
  }
  const ok = !items.some((i) => i.level === "error");
  return { tool: "fml", version: VERSION, ok, summary: parts.join(", ") || "nothing to report", items };
}

export function statusCommand(a: Args, root: string): number {
  const s = status(root);
  if (has(a, "json")) console.log(JSON.stringify(s));
  else {
    console.log(`fml ${s.version} — ${s.ok ? "ok" : "NOT OK"}: ${s.summary}`);
    for (const i of s.items) console.log(`  ${i.level === "error" ? "✖" : i.level === "warn" ? "!" : "·"} ${i.text}`);
  }
  return s.ok ? 0 : 1;
}

/** drift and show hand over to the scripts that already do the work. */
export function passthrough(script: "drift.ts" | "demo.ts", argv: string[], cwd: string): number {
  const r = spawnSync(process.execPath, [...nodeScript("scripts", script), ...argv], { cwd, stdio: "inherit" });
  return r.status ?? 1;
}

export const rel = (root: string, abs: string): string => relative(root, abs).replace(/\\/g, "/");
