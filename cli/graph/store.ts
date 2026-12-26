// Building, saving and loading the graph.
//
// On disk, under <repo>/fml/graph/:
//   MAP.md       committed — the API surface in words: routes → views → flows,
//                untested endpoints, the most depended-on symbols. Small, and it
//                only changes when the surface does.
//   facts.json   ignored — per-file facts keyed by content hash (the parse cache)
//   graph.json   ignored — the linked graph the queries read
//   .gitignore   written by the build, so nothing above needs repo setup
//
// The index is rebuilt from source in seconds, so it is not worth a multi-MB
// diff in every PR; what should survive a dead machine is the source (in git)
// and the readable map.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION, discoverFlows, loadConfig } from "../config.ts";
import { extractDart } from "./extract/dart.ts";
import { extractPython } from "./extract/python.ts";
import { extractRust } from "./extract/rust.ts";
import { extractTs } from "./extract/ts.ts";
import { MAX_FILE_BYTES, hashText, isSourceFile, listRepoFiles, readProjectInfo, readText, statOf } from "./files.ts";
import { readFlow } from "./flows.ts";
import { link, type FlowInput } from "./link.ts";
import { renderMap } from "./map.ts";
import { langOf, withTree } from "./parser.ts";
import { GRAPH_VERSION, type FileEntry, type FileFacts, type Graph, type Lang } from "./types.ts";

/** Bump when an extractor's output changes shape or meaning: cached facts are then re-parsed. */
export const EXTRACTOR_VERSION = 2; // 2: Next App Router routes

interface FactsFile {
  version: number;
  files: Record<string, { hash: string; facts: FileFacts }>;
}

export const graphDir = (root: string, outDir?: string): string => outDir ?? join(root, "fml", "graph");

export async function extractFile(path: string, lang: Lang, source: string): Promise<FileFacts> {
  return withTree(lang, source, (rootNode) => {
    if (lang === "python") return extractPython(rootNode, path);
    if (lang === "dart") return extractDart(rootNode, path);
    if (lang === "rust") return extractRust(rootNode, path);
    return extractTs(rootNode, path, lang);
  });
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function loadGraph(root: string, outDir?: string): Graph | undefined {
  const g = readJson<Graph>(join(graphDir(root, outDir), "graph.json"));
  return g && g.version === GRAPH_VERSION ? g : undefined;
}

export interface Freshness {
  stale: boolean;
  changed: string[];
  added: string[];
  removed: string[];
}

function currentFiles(root: string): { sources: string[]; flows: string[]; all: string[] } {
  const cfg = loadConfig(root);
  const all = listRepoFiles(root);
  return { sources: all.filter((f) => isSourceFile(f, cfg.graph.exclude)), flows: discoverFlows(root, cfg), all };
}

/** Has anything the graph was built from changed since? Stats first, hashes only on a mismatch. */
export function freshness(root: string, graph: Graph): Freshness {
  const { sources, flows } = currentFiles(root);
  const now = new Set([...sources, ...flows]);
  const out: Freshness = { stale: false, changed: [], added: [], removed: [] };
  for (const f of now) {
    const prev = graph.files[f];
    if (!prev) {
      out.added.push(f);
      continue;
    }
    const st = statOf(root, f);
    if (!st) continue;
    if (st.size === prev.size && st.mtimeMs === prev.mtimeMs) continue;
    const text = readText(root, f);
    if (text === undefined || hashText(text) !== prev.hash) out.changed.push(f);
  }
  for (const f of Object.keys(graph.files)) if (!now.has(f)) out.removed.push(f);
  out.stale = out.changed.length + out.added.length + out.removed.length > 0 || graph.fmlVersion !== VERSION;
  return out;
}

export interface BuildOptions {
  root: string;
  /** Re-parse everything, ignoring the cache. */
  full?: boolean;
  /** Where the index goes; default `<root>/fml/graph`. */
  outDir?: string;
  /** Also (re)write MAP.md — `fml graph build` does, silent refreshes don't. */
  writeMap?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface BuildResult {
  graph: Graph;
  parsed: number;
  reused: number;
  removed: number;
  skipped: string[];
  ms: number;
  dir: string;
}

export async function buildGraph(opts: BuildOptions): Promise<BuildResult> {
  const t0 = Date.now();
  const { root } = opts;
  const dir = graphDir(root, opts.outDir);
  const { sources, flows, all } = currentFiles(root);
  const cache = opts.full ? undefined : readJson<FactsFile>(join(dir, "facts.json"));
  const prevGraph = opts.full ? undefined : loadGraph(root, opts.outDir);
  const cached = cache && cache.version === EXTRACTOR_VERSION ? cache.files : {};

  const facts = new Map<string, FileFacts>();
  const entries: Record<string, FileEntry> = {};
  const nextCache: FactsFile = { version: EXTRACTOR_VERSION, files: {} };
  const skipped: string[] = [];
  let parsed = 0;
  let reused = 0;

  for (let i = 0; i < sources.length; i++) {
    const path = sources[i] ?? "";
    const lang = langOf(path);
    const st = statOf(root, path);
    if (!lang || !st) continue;
    if (st.size > MAX_FILE_BYTES) {
      skipped.push(path);
      continue;
    }
    const hit = cached[path];
    const before = prevGraph?.files[path];
    if (hit && before && before.size === st.size && before.mtimeMs === st.mtimeMs && before.hash === hit.hash) {
      facts.set(path, hit.facts);
      entries[path] = before;
      nextCache.files[path] = hit;
      reused++;
      continue;
    }
    const text = readText(root, path);
    if (text === undefined) continue;
    const hash = hashText(text);
    entries[path] = { hash, size: st.size, mtimeMs: st.mtimeMs };
    if (hit && hit.hash === hash) {
      facts.set(path, hit.facts);
      nextCache.files[path] = hit;
      reused++;
      continue;
    }
    try {
      const f = await extractFile(path, lang, text);
      facts.set(path, f);
      nextCache.files[path] = { hash, facts: f };
      parsed++;
    } catch {
      skipped.push(path);
      delete entries[path];
    }
    if (opts.onProgress && (i % 50 === 0 || i === sources.length - 1)) opts.onProgress(i + 1, sources.length);
  }

  const flowInputs: FlowInput[] = [];
  for (const f of flows) {
    const text = readText(root, f);
    const st = statOf(root, f);
    if (text === undefined || !st) continue;
    entries[f] = { hash: hashText(text), size: st.size, mtimeMs: st.mtimeMs };
    flowInputs.push(...readFlow(root, f));
  }

  const linked = link({ files: facts, flows: flowInputs, project: readProjectInfo(root, all) });
  const removed = prevGraph ? Object.keys(prevGraph.files).filter((f) => !(f in entries)).length : 0;
  const graph: Graph = {
    version: GRAPH_VERSION,
    fmlVersion: VERSION,
    builtAt: new Date().toISOString(),
    buildMs: Date.now() - t0,
    files: entries,
    nodes: linked.nodes,
    edges: linked.edges,
  };

  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, "facts.json"), JSON.stringify(nextCache));
  writeAtomic(join(dir, "graph.json"), JSON.stringify(graph));
  if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "# The index is rebuilt from source: fml graph build. MAP.md is the part to commit.\nfacts.json\ngraph.json\n*.tmp-*\n");
  if (opts.writeMap) {
    const next = renderMap(graph);
    const mapFile = join(dir, "MAP.md");
    if (!existsSync(mapFile) || readFileSync(mapFile, "utf8") !== next) writeFileSync(mapFile, next);
  }
  return { graph, parsed, reused, removed, skipped, ms: Date.now() - t0, dir };
}

/** The graph, built if missing and refreshed if the source moved on. */
export async function ensureGraph(root: string, opts: { outDir?: string; refresh?: boolean } = {}): Promise<{ graph: Graph; refreshed: boolean; built: boolean }> {
  const existing = loadGraph(root, opts.outDir);
  if (!existing) return { graph: (await buildGraph({ root, ...(opts.outDir ? { outDir: opts.outDir } : {}) })).graph, refreshed: false, built: true };
  if (opts.refresh === false) return { graph: existing, refreshed: false, built: false };
  if (!freshness(root, existing).stale) return { graph: existing, refreshed: false, built: false };
  return { graph: (await buildGraph({ root, ...(opts.outDir ? { outDir: opts.outDir } : {}) })).graph, refreshed: true, built: false };
}
