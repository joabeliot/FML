// Flow files as the CLI handles them: checking one, remembering how its last
// run went.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { lintDoc, mapTypeOf, type FmlDoc } from "../src/fml/index.ts";
import { checkRoadmap, parseMap } from "../src/rml/rml.ts";
import { discoverFlows, loadConfig } from "./config.ts";

export interface FlowIssue {
  severity: "error" | "warning" | "info";
  where: string;
  message: string;
}

export interface FlowCheck {
  /** As given (repo-relative when discovered). */
  file: string;
  type: "flowmap" | "roadmap";
  docs: { name: string; nodes: number; apiSteps: number; uiSteps: number; title?: string }[];
  issues: FlowIssue[];
  errors: number;
  warnings: number;
}

/** Parse and lint one file (absolute path). Never throws: an unreadable file is an error issue. */
export function checkFlow(abs: string, shown: string): FlowCheck {
  const out: FlowCheck = { file: shown, type: "flowmap", docs: [], issues: [], errors: 0, warnings: 0 };
  let source: string;
  try {
    source = readFileSync(abs, "utf8");
  } catch (err) {
    out.issues.push({ severity: "error", where: "file", message: `cannot read: ${err instanceof Error ? err.message : String(err)}` });
    out.errors = 1;
    return out;
  }
  const roadmap = mapTypeOf(source) === "roadmap";
  out.type = roadmap ? "roadmap" : "flowmap";
  const dirOf = new Map<string, string>();
  const start = dirname(abs);
  const res = parseMap(source, {
    resolve: (path, from) => {
      const baseDir = from === undefined ? start : (dirOf.get(from) ?? start);
      const target = resolvePath(baseDir, path.endsWith(".fml") ? path : `${path}.fml`);
      try {
        const content = readFileSync(target, "utf8");
        dirOf.set(path, dirname(target));
        return content;
      } catch {
        return undefined;
      }
    },
  });
  for (const e of res.errors) out.issues.push({ severity: "error", where: `${e.file ? `${e.file} ` : ""}line ${e.line}`, message: e.message });
  for (const w of res.warnings) out.issues.push({ severity: "warning", where: `${w.file ? `${w.file} ` : ""}line ${w.line}`, message: w.message });
  for (const doc of res.file.docs) {
    const d: FlowCheck["docs"][number] = {
      name: doc.name,
      nodes: doc.nodes.length,
      apiSteps: doc.nodes.filter((n) => n.type === "api").length,
      uiSteps: doc.nodes.filter((n) => n.type === "ui").length,
    };
    if (doc.meta.title) d.title = doc.meta.title;
    out.docs.push(d);
    if (doc.source !== undefined) continue;
    if (roadmap) {
      for (const i of checkRoadmap(doc)) out.issues.push({ severity: "warning", where: `${doc.name}/${i.nodeId}`, message: i.message });
    } else {
      for (const i of lintDoc(doc as FmlDoc)) out.issues.push({ severity: i.severity, where: `${doc.name}/${i.nodeId}${i.key ? `.${i.key}` : ""}`, message: i.message });
    }
  }
  out.errors = out.issues.filter((i) => i.severity === "error").length;
  out.warnings = out.issues.filter((i) => i.severity === "warning").length;
  return out;
}

function walkDir(dir: string, out: string[]): void {
  for (const f of discoverFlows(dir, { flows: ["."], graph: { exclude: [] } })) out.push(join(dir, f.replace(/^\.\//, "")));
}

/**
 * The flow files a command should act on: the given files and directories, or —
 * with none given — every flow the project has. Returns absolute paths plus how
 * to show each (repo-relative inside the project).
 */
export function selectFlows(root: string, cwd: string, given: string[]): { abs: string; shown: string }[] {
  const abs: string[] = [];
  if (given.length === 0) for (const f of discoverFlows(root, loadConfig(root))) abs.push(join(root, f));
  for (const g of given) {
    const p = resolvePath(cwd, g);
    if (!existsSync(p)) {
      // a bare name: `fml run checkout` → fml/flows/checkout.fml
      const hit = discoverFlows(root, loadConfig(root)).find((f) => f === g || f.endsWith(`/${g}`) || f.endsWith(`/${g}.fml`));
      if (hit) abs.push(join(root, hit));
      else throw new Error(`no such flow: ${g}`);
      continue;
    }
    if (statSync(p).isDirectory()) walkDir(p, abs);
    else abs.push(p);
  }
  return [...new Set(abs)].map((a) => {
    const rel = relative(root, a).replace(/\\/g, "/");
    return { abs: a, shown: rel.startsWith("..") ? a : rel };
  });
}

// ── last-run memory: fml/.state/runs.json (never committed) ────────────────

export interface LastRun {
  ok: boolean;
  at: string;
  passed: number;
  total: number;
  failedAt?: string;
  actor: string;
  env?: string;
}

const stateFile = (root: string): string => join(root, "fml", ".state", "runs.json");

export function readRuns(root: string): Record<string, LastRun> {
  try {
    return (JSON.parse(readFileSync(stateFile(root), "utf8")) as { flows?: Record<string, LastRun> }).flows ?? {};
  } catch {
    return {};
  }
}

export function recordRuns(root: string, runs: Record<string, LastRun>): void {
  // Only a project that already uses FML gets state written into it.
  if (!existsSync(join(root, "fml"))) return;
  try {
    const dir = dirname(stateFile(root));
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "# local run history — not for git\n*\n");
    writeFileSync(stateFile(root), `${JSON.stringify({ flows: { ...readRuns(root), ...runs } }, null, 2)}\n`);
  } catch {
    /* remembering a run is a convenience, never a failure */
  }
}
