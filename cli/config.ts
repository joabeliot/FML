// Where things live in a project that uses FML.
//
//   fml/flows/**/*.fml   the project's flows (the convention; override below)
//   lore/fml/**/*.fml    also always searched (flows kept next to the project's lore)
//   fml/fml.json         optional settings
//   fml/graph/           the code graph (MAP.md is committed, the index is not)
//   fml/.state/          last run results (never committed)
//
// fml/fml.json:
//   { "flows": ["fml/flows", "tests/fml"],
//     "graph": { "exclude": ["legacy/", "*.gen.ts"] } }

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const FML_HOME = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const VERSION: string = (JSON.parse(readFileSync(join(FML_HOME, "package.json"), "utf8")) as { version: string }).version;

export const DEFAULT_FLOW_DIR = "fml/flows";
/** Always searched as well: where the Stablish service repos already keep flows. */
export const LORE_FLOW_DIR = "lore/fml";
const LEGACY_FLOW_DIRS = ["tests/fml"];

export interface FmlConfig {
  flows: string[];
  graph: { exclude: string[] };
}

/** The project root: the nearest ancestor holding `.git`, `fml/` or `.keel.toml`; else `cwd`. */
export function findRoot(cwd: string = process.cwd()): string {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, "fml", "fml.json")) || existsSync(join(dir, DEFAULT_FLOW_DIR)) || existsSync(join(dir, LORE_FLOW_DIR)) || existsSync(join(dir, ".keel.toml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(cwd);
    dir = up;
  }
}

export function loadConfig(root: string): FmlConfig {
  const cfg: FmlConfig = { flows: [], graph: { exclude: [] } };
  const file = join(root, "fml", "fml.json");
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { flows?: unknown; graph?: { exclude?: unknown } };
      if (Array.isArray(raw.flows)) cfg.flows = raw.flows.filter((x): x is string => typeof x === "string");
      if (Array.isArray(raw.graph?.exclude)) cfg.graph.exclude = raw.graph.exclude.filter((x): x is string => typeof x === "string");
    } catch (err) {
      throw new Error(`fml/fml.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (cfg.flows.length === 0) cfg.flows = [DEFAULT_FLOW_DIR, ...LEGACY_FLOW_DIRS.filter((d) => existsSync(join(root, d)))];
  if (!cfg.flows.includes(LORE_FLOW_DIR)) cfg.flows.push(LORE_FLOW_DIR);
  cfg.flows = cfg.flows.map((d) => d.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""));
  return cfg;
}

function walkFml(root: string, dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walkFml(root, rel, out);
    else if (e.isFile() && e.name.endsWith(".fml")) out.push(rel);
  }
}

/** Every `.fml` under the project's flow dirs, repo-relative, sorted. */
export function discoverFlows(root: string, cfg: FmlConfig = loadConfig(root)): string[] {
  const out: string[] = [];
  for (const d of cfg.flows) walkFml(root, d, out);
  return [...new Set(out)].sort();
}

/** Where a new flow goes: the first configured dir that exists, else `fml/flows`. */
export function newFlowDir(root: string, cfg: FmlConfig = loadConfig(root)): string {
  return cfg.flows.find((d) => existsSync(join(root, d))) ?? cfg.flows[0] ?? DEFAULT_FLOW_DIR;
}

/** `node` arguments that run one of FML's own scripts — also when FML is installed under node_modules (bin/strip.mjs). */
export function nodeScript(...relPath: string[]): string[] {
  return ["--import", pathToFileURL(join(FML_HOME, "bin", "strip.mjs")).href, join(FML_HOME, ...relPath)];
}
