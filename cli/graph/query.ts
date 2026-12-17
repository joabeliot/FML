// Questions the graph answers. Everything here is pure over a loaded graph
// (plus, for `context` and `changed`, reading files and git) and returns plain
// JSON-able objects; the CLI and the MCP server both print them.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { matchPath, normalizeRoute } from "./paths.ts";
import { CONF_WEIGHT, type Confidence, type EdgeKind, type Graph, type GraphEdge, type GraphNode } from "./types.ts";

export class GraphIndex {
  readonly graph: Graph;
  readonly byId = new Map<string, GraphNode>();
  readonly out = new Map<string, GraphEdge[]>();
  readonly in = new Map<string, GraphEdge[]>();
  readonly byFile = new Map<string, GraphNode[]>();

  constructor(graph: Graph) {
    this.graph = graph;
    for (const n of graph.nodes) {
      this.byId.set(n.id, n);
      if (n.kind !== "route" && n.kind !== "flow") {
        const l = this.byFile.get(n.file);
        if (l) l.push(n);
        else this.byFile.set(n.file, [n]);
      }
    }
    for (const e of graph.edges) {
      const o = this.out.get(e.from);
      if (o) o.push(e);
      else this.out.set(e.from, [e]);
      const i = this.in.get(e.to);
      if (i) i.push(e);
      else this.in.set(e.to, [e]);
    }
  }
  node(id: string): GraphNode | undefined {
    return this.byId.get(id);
  }
  isTest(id: string): boolean {
    const n = this.byId.get(id);
    if (!n) return false;
    if (n.tags?.includes("test")) return true;
    if (n.kind === "route" || n.kind === "flow") return false;
    return this.byId.get(n.file)?.tags?.includes("test") ?? false;
  }
}

export interface Ref {
  id: string;
  kind: string;
  name: string;
  file: string;
  line?: number;
  endLine?: number;
  tags?: string[];
}
export const ref = (n: GraphNode): Ref => ({
  id: n.id,
  kind: n.kind,
  name: n.kind === "file" || n.kind === "route" || n.kind === "flow" ? n.name : (n.id.split("::")[1] ?? n.name),
  file: n.file,
  ...(n.line !== undefined ? { line: n.line } : {}),
  ...(n.endLine !== undefined ? { endLine: n.endLine } : {}),
  ...(n.tags && n.tags.length > 0 ? { tags: n.tags } : {}),
});

/** A path as typed (absolute, cwd-relative, repo-relative) → repo-relative, forward slashes. */
export function repoPath(root: string, cwd: string, spec: string): string {
  const abs = isAbsolute(spec) ? spec : resolve(cwd, spec);
  const rel = relative(root, abs).replace(/\\/g, "/");
  return rel.startsWith("..") ? spec.replace(/\\/g, "/").replace(/^\.\//, "") : rel;
}

/**
 * What a user-typed target means: a file, a `file::symbol` id, a symbol name or
 * `Class.method`, `path:Symbol`, or a route path (`/api/users/`).
 */
export function resolveTargets(ix: GraphIndex, spec: string, root = "", cwd = ""): GraphNode[] {
  const direct = ix.byId.get(spec);
  if (direct) return [direct];
  const asPath = root ? repoPath(root, cwd || root, spec) : spec.replace(/^\.\//, "");
  const file = ix.byId.get(asPath) ?? ix.byId.get(spec.replace(/^\.\//, ""));
  if (file) return [file];
  if (spec.startsWith("/") || /^(route|screen|endpoint):/.test(spec)) {
    const want = spec.replace(/^(route|screen|endpoint):/, "");
    const routes = ix.graph.nodes.filter((n) => n.kind === "route");
    const exact = routes.filter((n) => n.name.replace(/\/$/, "") === want.replace(/\/$/, ""));
    if (exact.length > 0) return exact;
    const loose = routes.filter((n) => matchPath(normalizeRoute(want), n.name));
    if (loose.length > 0) return loose;
  }
  // path:Symbol
  const colon = spec.lastIndexOf(":");
  if (colon > 0 && !spec.includes("::")) {
    const f = resolveTargets(ix, spec.slice(0, colon), root, cwd).find((n) => n.kind === "file");
    if (f) {
      const sym = spec.slice(colon + 1);
      const hits = (ix.byFile.get(f.id) ?? []).filter((n) => n.id === `${f.id}::${sym}` || n.name === sym);
      if (hits.length > 0) return hits;
    }
  }
  const symbols = ix.graph.nodes.filter((n) => n.kind !== "file" && n.kind !== "route" && n.kind !== "flow");
  const q = symbols.filter((n) => n.id.endsWith(`::${spec}`));
  if (q.length > 0) return q;
  const named = symbols.filter((n) => n.name === spec);
  if (named.length > 0) return named;
  // a unique file suffix: `views.py`, `auth/views.py`
  const suffix = ix.graph.nodes.filter((n) => n.kind === "file" && (n.id.endsWith(`/${asPath}`) || n.id.endsWith(`/${spec}`)));
  if (suffix.length > 0 && suffix.length <= 5) return suffix;
  const flows = ix.graph.nodes.filter((n) => n.kind === "flow" && (n.file === asPath || n.id === `flow:${spec}`));
  return flows;
}

/** A target and everything inside it (a file's symbols, a class's methods). */
function withContents(ix: GraphIndex, nodes: GraphNode[]): Set<string> {
  const out = new Set<string>();
  const add = (id: string): void => {
    if (out.has(id)) return;
    out.add(id);
    for (const e of ix.out.get(id) ?? []) if (e.kind === "contains") add(e.to);
  };
  for (const n of nodes) add(n.id);
  return out;
}

const DEPENDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>(["calls", "uses", "inherits", "routes", "requests", "exercises", "imports"]);
const DECAY = 0.75;

export interface Dependent extends Ref {
  depth: number;
  score: number;
  conf: Confidence;
  /** How it depends: the edge kinds on the best path, nearest first. */
  via: string;
}

export interface ImpactResult {
  targets: Ref[];
  unresolved: string[];
  dependents: Dependent[];
  files: { file: string; score: number; symbols: number }[];
  routes: (Dependent & { methods?: string })[];
  flows: (Dependent & { steps: string[] })[];
  tests: Dependent[];
  summary: string;
  truncated?: number;
}

const weakest = (a: Confidence, b: Confidence): Confidence => (CONF_WEIGHT[a] <= CONF_WEIGHT[b] ? a : b);

interface Reach {
  depth: number;
  score: number;
  conf: Confidence;
  via: string;
  hops: string[];
}

function reverseReach(ix: GraphIndex, start: Set<string>, maxDepth: number): Map<string, Reach> {
  const best = new Map<string, Reach>();
  let frontier: [string, Reach][] = [...start].map((id) => [id, { depth: 0, score: 1, conf: "exact" as Confidence, via: "", hops: [] }]);
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next = new Map<string, Reach>();
    for (const [id, r] of frontier) {
      for (const e of ix.in.get(id) ?? []) {
        if (!DEPENDS.has(e.kind) || start.has(e.from)) continue;
        // a file-level import says little; only count it one hop from a file target
        if (e.kind === "imports" && depth > 1) continue;
        const w = e.kind === "imports" ? 0.3 : CONF_WEIGHT[e.conf];
        const cand: Reach = { depth, score: r.score * w * (depth === 1 ? 1 : DECAY), conf: weakest(r.conf, e.conf), via: r.via ? `${e.kind} › ${r.via}` : e.kind, hops: [...r.hops, id] };
        const prev = best.get(e.from);
        if (prev && prev.score >= cand.score) continue;
        const queued = next.get(e.from);
        if (queued && queued.score >= cand.score) continue;
        next.set(e.from, cand);
      }
    }
    for (const [id, r] of next) best.set(id, r);
    frontier = [...next.entries()];
  }
  return best;
}

function testsReaching(ix: GraphIndex, ids: Map<string, number>): Dependent[] {
  const best = new Map<string, Dependent>();
  for (const [id, base] of ids) {
    for (const e of ix.in.get(id) ?? []) {
      if (e.kind !== "tests") continue;
      const n = ix.node(e.from);
      if (!n) continue;
      const score = base * CONF_WEIGHT[e.conf];
      const prev = best.get(n.id);
      if (!prev || prev.score < score) best.set(n.id, { ...ref(n), depth: 1, score: round(score), conf: e.conf, via: `tests ${ix.node(id)?.name ?? id}` });
    }
  }
  return [...best.values()].sort(byScore);
}

const round = (x: number): number => Math.round(x * 1000) / 1000;
const byScore = (a: { score: number; id: string }, b: { score: number; id: string }): number => b.score - a.score || (a.id < b.id ? -1 : 1);

export function impact(ix: GraphIndex, targets: GraphNode[], opts: { depth?: number; limit?: number; unresolved?: string[] } = {}): ImpactResult {
  const depth = opts.depth ?? 4;
  const limit = opts.limit ?? 60;
  const start = withContents(ix, targets);
  const reach = reverseReach(ix, start, depth);
  const dependents: Dependent[] = [];
  const routes: ImpactResult["routes"] = [];
  const flows: ImpactResult["flows"] = [];
  // a target that is itself a route or flow counts
  for (const id of start) {
    const n = ix.node(id);
    if (n?.kind === "route") routes.push({ ...ref(n), depth: 0, score: 1, conf: "exact", via: "target", ...(n.meta?.methods ? { methods: n.meta.methods } : {}) });
  }
  for (const [id, r] of reach) {
    const n = ix.node(id);
    if (!n) continue;
    const d: Dependent = { ...ref(n), depth: r.depth, score: round(r.score), conf: r.conf, via: r.via };
    if (n.kind === "route") routes.push({ ...d, ...(n.meta?.methods ? { methods: n.meta.methods } : {}) });
    else if (n.kind === "flow") {
      const steps = (ix.out.get(id) ?? []).filter((e) => e.kind === "exercises" && (reach.has(e.to) || start.has(e.to))).map((e) => e.via ?? "");
      flows.push({ ...d, steps: [...new Set(steps)].filter(Boolean) });
    } else if (!ix.isTest(id)) dependents.push(d);
  }
  dependents.sort(byScore);
  routes.sort(byScore);
  flows.sort(byScore);

  const scored = new Map<string, number>();
  for (const id of start) scored.set(id, 1);
  for (const d of dependents) if (d.depth <= 2) scored.set(d.id, d.score);
  for (const r of routes) scored.set(r.id, r.score);
  const tests = testsReaching(ix, scored);

  const fileScore = new Map<string, { score: number; symbols: number }>();
  const targetFiles = new Set(targets.map((t) => t.file));
  for (const d of dependents) {
    if (!d.file || targetFiles.has(d.file)) continue;
    const f = fileScore.get(d.file) ?? { score: 0, symbols: 0 };
    f.score = Math.max(f.score, d.score);
    f.symbols++;
    fileScore.set(d.file, f);
  }
  const files = [...fileScore.entries()].map(([file, v]) => ({ file, ...v })).sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : 1));

  const truncated = Math.max(0, dependents.length - limit);
  const sure = dependents.filter((d) => d.conf !== "name-only").length;
  const summary = `${dependents.length} dependent symbol(s) in ${files.length} other file(s) (${sure} exact/likely, ${dependents.length - sure} name-only); ${routes.length} route(s); ${flows.length} flow(s); ${tests.length} test(s)`;
  return {
    targets: targets.map(ref),
    unresolved: opts.unresolved ?? [],
    dependents: dependents.slice(0, limit),
    files: files.slice(0, limit),
    routes,
    flows,
    tests: tests.slice(0, limit),
    summary,
    ...(truncated > 0 ? { truncated } : {}),
  };
}

export interface Neighbour extends Ref {
  edge: EdgeKind;
  conf: Confidence;
  line?: number;
}

function neighbours(ix: GraphIndex, targets: GraphNode[], dir: "in" | "out", kinds: ReadonlySet<EdgeKind>): Neighbour[] {
  const start = withContents(ix, targets);
  const best = new Map<string, Neighbour>();
  for (const id of start) {
    for (const e of (dir === "in" ? ix.in : ix.out).get(id) ?? []) {
      if (!kinds.has(e.kind)) continue;
      const otherId = dir === "in" ? e.from : e.to;
      if (start.has(otherId)) continue;
      const n = ix.node(otherId);
      if (!n) continue;
      const prev = best.get(`${n.id}|${e.kind}`);
      if (prev && CONF_WEIGHT[prev.conf] >= CONF_WEIGHT[e.conf]) continue;
      best.set(`${n.id}|${e.kind}`, { ...ref(n), edge: e.kind, conf: e.conf, ...(e.line !== undefined ? { line: e.line } : {}) });
    }
  }
  return [...best.values()].sort((a, b) => CONF_WEIGHT[b.conf] - CONF_WEIGHT[a.conf] || (a.id < b.id ? -1 : 1));
}

const CALLISH: ReadonlySet<EdgeKind> = new Set<EdgeKind>(["calls", "uses", "inherits", "routes", "requests"]);
export const callers = (ix: GraphIndex, targets: GraphNode[]): Neighbour[] => neighbours(ix, targets, "in", CALLISH).filter((n) => !ix.isTest(n.id));
export const callees = (ix: GraphIndex, targets: GraphNode[]): Neighbour[] => neighbours(ix, targets, "out", CALLISH);

export function testsFor(ix: GraphIndex, targets: GraphNode[]): Dependent[] {
  const start = withContents(ix, targets);
  const scored = new Map<string, number>();
  for (const id of start) scored.set(id, 1);
  // a test of something that calls the target covers it too, less surely
  for (const [id, r] of reverseReach(ix, start, 2)) if (!ix.isTest(id) && r.conf !== "name-only") scored.set(id, r.score * 0.6);
  return testsReaching(ix, scored);
}

export function flowsFor(ix: GraphIndex, targets: GraphNode[], depth = 5): ImpactResult["flows"] {
  const direct = targets.filter((t) => t.kind === "flow").map((t) => ({ ...ref(t), depth: 0, score: 1, conf: "exact" as Confidence, via: "target", steps: [] }));
  return [...direct, ...impact(ix, targets, { depth, limit: 1 }).flows];
}

// ── context: the least an agent should read to change these files safely ──

export interface ContextSlice {
  file: string;
  /** Why this file is in the set, strongest reason first. */
  why: string[];
  /** Line ranges worth reading; absent means the whole file. */
  ranges?: { start: number; end: number; symbol: string; why: string }[];
  tokens: number;
}

export interface ContextResult {
  targets: string[];
  unresolved: string[];
  read: ContextSlice[];
  tests: Ref[];
  flows: { id: string; file: string; name: string }[];
  tokens: { context: number; wholeFiles: number; repo: number; saved: string };
  note: string;
}

const TOKENS_PER_BYTE = 0.25;

export function context(ix: GraphIndex, root: string, targets: GraphNode[], opts: { limit?: number; unresolved?: string[]; includeNameOnly?: boolean } = {}): ContextResult {
  const limit = opts.limit ?? 40;
  const files = [...new Set(targets.map((t) => t.file).filter(Boolean))];
  const start = withContents(ix, targets);
  interface Want {
    node: GraphNode;
    why: string;
    score: number;
  }
  const wants = new Map<string, Want>();
  const want = (n: GraphNode | undefined, why: string, score: number): void => {
    if (!n || start.has(n.id) || files.includes(n.file) || n.kind === "route" || n.kind === "flow") return;
    const prev = wants.get(n.id);
    if (!prev || prev.score < score) wants.set(n.id, { node: n, why, score });
  };
  for (const id of start) {
    const self = ix.node(id);
    if (!self || self.kind === "route" || self.kind === "flow") continue;
    for (const e of ix.in.get(id) ?? []) {
      if (!CALLISH.has(e.kind) || (e.conf === "name-only" && !opts.includeNameOnly)) continue;
      const n = ix.node(e.from);
      if (n?.kind === "route") {
        // the route's declaration (urls.py line) is context too
        const decl = n.file ? ix.node(n.file) : undefined;
        if (decl && n.line !== undefined) want({ ...decl, id: `${decl.id}#route:${n.name}`, kind: "const", name: `route ${n.name}`, line: n.line, endLine: n.line }, `routes ${n.name} to ${self.name}`, 0.9);
        continue;
      }
      if (n && ix.isTest(n.id)) continue;
      const why = `${e.kind === "calls" ? "calls" : e.kind === "inherits" ? "extends" : e.kind} ${self.name}`;
      // module-level code (a urls.py, a registry): the line that mentions it, not the whole file
      if (n?.kind === "file" && e.line !== undefined) want({ ...n, id: `${n.id}#L${e.line}`, kind: "const", name: `line ${e.line}`, line: e.line, endLine: e.line }, why, CONF_WEIGHT[e.conf] * 0.9);
      else want(n, why, CONF_WEIGHT[e.conf]);
    }
    for (const e of ix.out.get(id) ?? []) {
      if ((e.kind !== "calls" && e.kind !== "uses" && e.kind !== "inherits") || (e.conf === "name-only" && !opts.includeNameOnly)) continue;
      want(ix.node(e.to), `${e.kind === "inherits" ? "base of" : "used by"} ${self.name}`, CONF_WEIGHT[e.conf] * 0.8);
    }
  }
  const picked = [...wants.values()].sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : 1)).slice(0, limit);

  const sizeOf = (file: string): number => ix.graph.files[file]?.size ?? 0;
  const lineCache = new Map<string, string[]>();
  const linesOf = (file: string): string[] => {
    let l = lineCache.get(file);
    if (!l) {
      try {
        l = readFileSync(join(root, file), "utf8").split("\n");
      } catch {
        l = [];
      }
      lineCache.set(file, l);
    }
    return l;
  };

  const read: ContextSlice[] = files.map((file) => ({ file, why: ["the file being changed"], tokens: Math.ceil(sizeOf(file) * TOKENS_PER_BYTE) }));
  const slices = new Map<string, ContextSlice>();
  for (const w of picked) {
    const n = w.node;
    let s = slices.get(n.file);
    if (!s) slices.set(n.file, (s = { file: n.file, why: [], ranges: [], tokens: 0 }));
    if (!s.why.includes(w.why) && s.why.length < 4) s.why.push(w.why);
    if (n.kind === "file" || n.line === undefined) {
      delete s.ranges;
      continue;
    }
    s.ranges?.push({ start: n.line, end: n.endLine ?? n.line, symbol: n.id.includes("::") ? (n.id.split("::")[1] ?? n.name) : n.name, why: w.why });
  }
  for (const s of slices.values()) {
    if (!s.ranges) s.tokens = Math.ceil(sizeOf(s.file) * TOKENS_PER_BYTE);
    else {
      s.ranges.sort((a, b) => a.start - b.start);
      const lines = linesOf(s.file);
      const seen = new Set<number>();
      let bytes = 0;
      for (const r of s.ranges) for (let i = r.start; i <= r.end; i++) if (!seen.has(i)) (seen.add(i), (bytes += (lines[i - 1]?.length ?? 40) + 1));
      s.tokens = Math.ceil(bytes * TOKENS_PER_BYTE);
    }
    read.push(s);
  }

  const tests = testsFor(ix, targets).slice(0, 12).map((t) => ({ id: t.id, kind: t.kind, name: t.name, file: t.file, ...(t.line !== undefined ? { line: t.line } : {}) }));
  const flows = flowsFor(ix, targets).map((f) => ({ id: f.id, file: f.file, name: f.name }));
  const ctxTokens = read.reduce((a, s) => a + s.tokens, 0);
  const whole = [...new Set(read.map((s) => s.file))].reduce((a, f) => a + Math.ceil(sizeOf(f) * TOKENS_PER_BYTE), 0);
  let repo = 0;
  for (const [f, e] of Object.entries(ix.graph.files)) if (!f.endsWith(".fml")) repo += Math.ceil(e.size * TOKENS_PER_BYTE);
  const pct = repo > 0 ? Math.round((1 - ctxTokens / repo) * 1000) / 10 : 0;
  return {
    targets: files,
    unresolved: opts.unresolved ?? [],
    read,
    tests,
    flows,
    tokens: { context: ctxTokens, wholeFiles: whole, repo, saved: `${pct}% less than reading the repo (${ctxTokens} vs ${repo} tokens, estimated at 4 bytes per token)` },
    note: "Ranges are the symbols directly tied to the targets (callers, callees, bases, route declarations). Name-only matches are left out; run impact for the wider radius.",
  };
}

// ── changed: the current diff as review context ───────────────────────────

export interface ChangedFile {
  file: string;
  status: string;
  /** Symbols whose lines the diff touches (empty: new file, or not in the graph). */
  symbols: string[];
}

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", root, ...args], { maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8");
  } catch {
    return undefined;
  }
}

export function diffAgainst(root: string, base?: string): { base: string; files: { file: string; status: string; ranges: [number, number][] }[] } | undefined {
  let from = "HEAD";
  if (base) {
    const mb = git(root, ["merge-base", base, "HEAD"])?.trim();
    from = mb || base;
  }
  const status = git(root, ["diff", "--name-status", "--no-renames", from]);
  if (status === undefined) return undefined;
  const files = new Map<string, { file: string; status: string; ranges: [number, number][] }>();
  for (const l of status.split("\n")) {
    const [st, file] = l.split("\t");
    if (st && file) files.set(file, { file, status: st[0] === "A" ? "added" : st[0] === "D" ? "deleted" : "modified", ranges: [] });
  }
  for (const f of (git(root, ["ls-files", "-o", "--exclude-standard"]) ?? "").split("\n")) if (f && !files.has(f)) files.set(f, { file: f, status: "untracked", ranges: [] });
  const patch = git(root, ["diff", "-U0", "--no-renames", from]) ?? "";
  let cur: { ranges: [number, number][] } | undefined;
  for (const l of patch.split("\n")) {
    if (l.startsWith("+++ ")) cur = files.get(l.slice(4).replace(/^b\//, ""));
    else if (l.startsWith("@@") && cur) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(l);
      if (!m) continue;
      const startLine = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      cur.ranges.push([startLine, startLine + Math.max(count, 1) - 1]);
    }
  }
  return { base: from, files: [...files.values()].sort((a, b) => (a.file < b.file ? -1 : 1)) };
}

export interface ChangedResult {
  base: string;
  files: ChangedFile[];
  flowsChanged: string[];
  impact: ImpactResult;
  /** Flow files to run for this diff: the changed ones plus the ones exercising changed code. */
  affectedFlows: string[];
  review: string[];
}

export function changed(ix: GraphIndex, root: string, base?: string, opts: { depth?: number; limit?: number } = {}): ChangedResult | undefined {
  const diff = diffAgainst(root, base);
  if (!diff) return undefined;
  const targets: GraphNode[] = [];
  const out: ChangedFile[] = [];
  const flowsChanged: string[] = [];
  for (const f of diff.files) {
    if (f.file.endsWith(".fml")) {
      if (f.status !== "deleted") flowsChanged.push(f.file);
      continue;
    }
    const fileNode = ix.node(f.file);
    if (!fileNode) {
      if (f.file in ix.graph.files || f.status === "deleted") out.push({ file: f.file, status: f.status, symbols: [] });
      continue;
    }
    const syms = (ix.byFile.get(f.file) ?? []).filter((n) => n.kind !== "file" && n.line !== undefined);
    let touched = f.ranges.length === 0 ? [] : syms.filter((n) => f.ranges.some(([a, b]) => (n.line ?? 0) <= b && (n.endLine ?? n.line ?? 0) >= a));
    // a class is "touched" by every edit to one of its methods: keep the innermost
    touched = touched.filter((n) => !touched.some((m) => m.id !== n.id && m.id.startsWith(`${n.id}.`)));
    if (touched.length === 0 || f.status === "added" || f.status === "untracked") targets.push(fileNode);
    else targets.push(...touched);
    out.push({ file: f.file, status: f.status, symbols: touched.map((n) => n.id.split("::")[1] ?? n.name) });
  }
  const imp = impact(ix, targets, opts);
  const affected = [...new Set([...flowsChanged, ...imp.flows.map((f) => f.file)])].sort();
  const review: string[] = [];
  const changedSymbols = targets.flatMap((t) => (t.kind === "file" ? (ix.byFile.get(t.id) ?? []).filter((n) => n.kind === "function" || n.kind === "class") : [t]));
  const untested = changedSymbols.filter((t) => !ix.isTest(t.id) && testsFor(ix, [t]).length === 0);
  if (untested.length > 0) review.push(`no test reaches: ${untested.slice(0, 8).map((t) => t.id.split("::")[1] ?? t.name).join(", ")}${untested.length > 8 ? ` (+${untested.length - 8} more)` : ""}`);
  if (imp.routes.length > 0 && imp.flows.length === 0) review.push(`${imp.routes.length} route(s) are affected and no flow exercises them`);
  if (affected.length > 0) review.push(`run: fml run --affected${base ? ` --base ${base}` : ""}  (${affected.length} flow file(s))`);
  return { base: diff.base, files: out, flowsChanged, impact: imp, affectedFlows: affected, review };
}

// ── search, stats, routes, gaps ────────────────────────────────────────────

export function search(ix: GraphIndex, text: string, limit = 30): (Ref & { score: number })[] {
  const q = text.toLowerCase();
  const words = q.split(/[\s./:_-]+/).filter(Boolean);
  const hits: (Ref & { score: number })[] = [];
  for (const n of ix.graph.nodes) {
    const name = n.name.toLowerCase();
    const id = n.id.toLowerCase();
    let score = 0;
    if (name === q) score = 100;
    else if (id.endsWith(`::${q}`)) score = 95;
    else if (name.startsWith(q)) score = 70;
    else if (name.includes(q)) score = 50;
    else if (id.includes(q)) score = 30;
    else if (words.length > 1 && words.every((w) => id.includes(w))) score = 20;
    else if (n.tags?.some((t) => t === q)) score = 10;
    if (score === 0) continue;
    if (n.kind === "file") score -= 5;
    if (ix.isTest(n.id)) score -= 8;
    score += Math.min(10, (ix.in.get(n.id)?.length ?? 0) / 2);
    hits.push({ ...ref(n), score: round(score) });
  }
  return hits.sort(byScore).slice(0, limit);
}

export function stats(ix: GraphIndex): Record<string, unknown> {
  const count = <T>(items: T[], key: (t: T) => string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const i of items) out[key(i)] = (out[key(i)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
  };
  const g = ix.graph;
  const files = g.nodes.filter((n) => n.kind === "file");
  const edgesByKind: Record<string, Record<string, number>> = {};
  for (const e of g.edges) {
    const k = (edgesByKind[e.kind] ??= {});
    k[e.conf] = (k[e.conf] ?? 0) + 1;
  }
  const resolved = g.edges.filter((e) => e.kind === "calls" || e.kind === "uses");
  const tags: Record<string, number> = {};
  for (const n of g.nodes) for (const t of n.tags ?? []) tags[t] = (tags[t] ?? 0) + 1;
  return {
    builtAt: g.builtAt,
    buildMs: g.buildMs,
    fml: g.fmlVersion,
    files: files.length,
    languages: count(files, (n) => n.lang ?? "?"),
    nodes: g.nodes.length,
    nodesByKind: count(g.nodes, (n) => n.kind),
    edges: g.edges.length,
    edgesByKind,
    confidence: count(resolved, (e) => e.conf),
    tags: Object.fromEntries(Object.entries(tags).sort((a, b) => b[1] - a[1])),
    filesWithParseErrors: files.filter((n) => n.tags?.includes("parse-errors")).length,
    note: "confidence counts calls+uses edges: exact = an import or self/this path, likely = a typed receiver or inherited method, name-only = only the method name matched.",
  };
}

export interface RouteRow {
  route: string;
  side: string;
  methods: string;
  handler: string;
  declared: string;
  flows: string[];
  tests: number;
  unmounted?: boolean;
}

export function routes(ix: GraphIndex): RouteRow[] {
  const rows: RouteRow[] = [];
  for (const n of ix.graph.nodes) {
    if (n.kind !== "route") continue;
    const target = n.meta?.target ? ix.node(n.meta.target) : undefined;
    const flows = [...new Set((ix.in.get(n.id) ?? []).filter((e) => e.kind === "exercises").map((e) => e.from.replace(/^flow:/, "")))].sort();
    const testers = new Set<string>();
    for (const e of ix.in.get(n.id) ?? []) if (e.kind === "tests" || (e.kind === "requests" && ix.isTest(e.from))) testers.add(e.from);
    if (target) for (const e of ix.in.get(target.id) ?? []) if (e.kind === "tests") testers.add(e.from);
    rows.push({
      route: n.name,
      side: n.tags?.[0] ?? "server",
      methods: n.meta?.methods ?? "",
      handler: target ? target.id : (n.meta?.targetText ?? ""),
      declared: n.file ? `${n.file}${n.line !== undefined ? `:${n.line}` : ""}` : "",
      flows,
      tests: testers.size,
      ...(n.meta?.unmounted ? { unmounted: true } : {}),
    });
  }
  return rows.sort((a, b) => (a.side < b.side ? 1 : a.side > b.side ? -1 : a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
}

export interface GapsResult {
  routes: number;
  covered: number;
  /** Server routes no flow exercises. */
  untested: RouteRow[];
  /** Screens (app routes) no flow visits. */
  screens: RouteRow[];
  /** Endpoints this code calls that no flow exercises. */
  outbound: RouteRow[];
  /** Flow steps that match no route in this repo. */
  unmatchedSteps: { flow: string; steps: string[] }[];
  summary: string;
}

export function gaps(ix: GraphIndex): GapsResult {
  const all = routes(ix);
  const server = all.filter((r) => r.side === "server");
  const untested = server.filter((r) => r.flows.length === 0);
  const screens = all.filter((r) => r.side === "app" && r.flows.length === 0);
  const outbound = all.filter((r) => r.side === "client" && r.flows.length === 0);
  const unmatchedSteps: GapsResult["unmatchedSteps"] = [];
  const hasRoutes = server.length > 0 || all.some((r) => r.side === "client");
  for (const n of ix.graph.nodes) {
    if (n.kind === "flow" && n.meta?.unmatched && hasRoutes) unmatchedSteps.push({ flow: n.id.replace(/^flow:/, ""), steps: n.meta.unmatched.split("; ") });
  }
  const covered = server.length - untested.length;
  const summary = server.length === 0 ? (all.length === 0 ? "no routes found in this repo" : `${outbound.length} outbound endpoint(s) and ${screens.length} screen(s) with no flow`) : `${covered}/${server.length} routes have a flow; ${untested.length} do not`;
  return { routes: server.length, covered, untested, screens, outbound, unmatchedSteps, summary };
}

/** The most depended-on symbols: where a change travels furthest. */
export function hubs(ix: GraphIndex, limit = 20): (Ref & { dependents: number })[] {
  const out: (Ref & { dependents: number })[] = [];
  for (const n of ix.graph.nodes) {
    if (n.kind === "file" || n.kind === "route" || n.kind === "flow" || ix.isTest(n.id)) continue;
    const deps = new Set((ix.in.get(n.id) ?? []).filter((e) => (e.kind === "calls" || e.kind === "uses" || e.kind === "inherits") && e.conf !== "name-only" && !ix.isTest(e.from)).map((e) => e.from));
    if (deps.size >= 3) out.push({ ...ref(n), dependents: deps.size });
  }
  return out.sort((a, b) => b.dependents - a.dependents || (a.id < b.id ? -1 : 1)).slice(0, limit);
}
