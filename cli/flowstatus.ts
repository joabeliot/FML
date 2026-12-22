// Flow status: what each flow has been proven against, per environment, and
// whether the code under it has changed since.
//
//   evidence   a run (or a person) said "this flow works in <env>", and FML kept
//              a fingerprint of the code the flow reaches at that moment.
//   state      new      nothing has ever proven it in that environment
//              proven   it passed, and the code under it is the same now
//              changed  it passed, and the code under it is different now
//              failing  the last thing recorded for it was a failure
//
// The evidence lives in fml/status.json, which is meant to be committed: it is
// the team's shared memory of what works where. It holds names, hashes and
// dates only, never a value from a run.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashText, readText } from "./graph/files.ts";
import type { GraphIndex } from "./graph/query.ts";
import type { EdgeKind, GraphNode } from "./graph/types.ts";

export interface Evidence {
  ok: boolean;
  /** Hash of the flow file plus every symbol the flow reaches. */
  fingerprint: string;
  /** Hash per reached symbol ("flow" is the flow file itself), to say what changed. */
  parts: Record<string, string>;
  /** When this fingerprint was first recorded with this outcome. */
  at: string;
  by: string;
  source: "run" | "mark";
  commit?: string;
  note?: string;
}

export interface StatusFile {
  version: 1;
  flows: Record<string, { envs: Record<string, Evidence> }>;
}

export type FlowState = "new" | "proven" | "changed" | "failing";

export interface EnvStatus {
  env: string;
  state: FlowState;
  at: string;
  by: string;
  source: "run" | "mark";
  commit?: string;
  note?: string;
  /** For `changed`: the symbols that differ from what was proven. */
  changedParts?: string[];
}

export interface FlowStatus {
  /** `<file>#<doc>` */
  flow: string;
  file: string;
  doc: string;
  title?: string;
  /** How many symbols in how many files the flow reaches. */
  scope: { symbols: number; files: number };
  envs: EnvStatus[];
}

export const statusPath = (root: string): string => join(root, "fml", "status.json");

export function readStatus(root: string): StatusFile {
  try {
    const f = JSON.parse(readFileSync(statusPath(root), "utf8")) as StatusFile;
    if (f && typeof f === "object" && f.flows && typeof f.flows === "object") return { version: 1, flows: f.flows };
  } catch {
    /* no file yet, or unreadable: start empty */
  }
  return { version: 1, flows: {} };
}

function writeStatus(root: string, file: StatusFile): void {
  mkdirSync(join(root, "fml"), { recursive: true });
  const flows: StatusFile["flows"] = {};
  for (const id of Object.keys(file.flows).sort()) {
    const envs: Record<string, Evidence> = {};
    for (const e of Object.keys(file.flows[id]?.envs ?? {}).sort()) {
      const ev = file.flows[id]?.envs[e];
      if (ev) envs[e] = ev;
    }
    if (Object.keys(envs).length > 0) flows[id] = { envs };
  }
  writeFileSync(statusPath(root), `${JSON.stringify({ version: 1, flows }, null, 2)}\n`);
}

// ── what a flow reaches ────────────────────────────────────────────────────

const FOLLOW: ReadonlySet<EdgeKind> = new Set<EdgeKind>(["exercises", "routes", "calls", "uses", "inherits"]);
/** Hops of code below the route's handler that still count as "under the flow". */
export const SCOPE_DEPTH = 3;

export const flowNodeId = (flow: string): string => `flow:${flow}`;

/** The code symbols a flow reaches: step → route → handler → what that calls, name-only guesses left out. */
export function flowScope(ix: GraphIndex, flow: string, depth: number = SCOPE_DEPTH): GraphNode[] {
  return scopeFrom(ix, flowNodeId(flow), depth);
}

/** The same walk from any node: a flow, or a route (for a route no flow covers yet). */
export function scopeFrom(ix: GraphIndex, start: string, depth: number = SCOPE_DEPTH): GraphNode[] {
  if (!ix.node(start)) return [];
  const seen = new Set<string>([start]);
  const out: GraphNode[] = [];
  // the flow → route → handler hops are free; `depth` counts from the handler down
  let frontier: { id: string; left: number }[] = [{ id: start, left: depth }];
  while (frontier.length > 0) {
    const next: { id: string; left: number }[] = [];
    for (const { id, left } of frontier) {
      for (const e of ix.out.get(id) ?? []) {
        if (!FOLLOW.has(e.kind) || e.conf === "name-only" || seen.has(e.to)) continue;
        const n = ix.node(e.to);
        if (!n || n.kind === "flow" || ix.isTest(n.id)) continue;
        const free = e.kind === "exercises" || e.kind === "routes";
        if (!free && left <= 0) continue;
        seen.add(n.id);
        if (n.kind !== "route") out.push(n);
        next.push({ id: n.id, left: free ? left : left - 1 });
      }
    }
    frontier = next;
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

export interface Fingerprint {
  fingerprint: string;
  parts: Record<string, string>;
  symbols: number;
  files: number;
}

/** Hash the flow file and the source of every symbol it reaches, as they are on disk now. */
export function fingerprint(ix: GraphIndex, root: string, flow: string): Fingerprint {
  return fingerprintFrom(ix, root, flowNodeId(flow));
}

export function fingerprintFrom(ix: GraphIndex, root: string, start: string): Fingerprint {
  const found = ix.node(start);
  const node = found?.kind === "flow" ? found : undefined;
  const parts: Record<string, string> = {};
  const texts = new Map<string, string[] | undefined>();
  const linesOf = (file: string): string[] | undefined => {
    if (!texts.has(file)) texts.set(file, readText(root, file)?.split("\n"));
    return texts.get(file);
  };
  if (node) parts.flow = hashText(readText(root, node.file) ?? "").slice(0, 12);
  const scope = scopeFrom(ix, start);
  const files = new Set<string>();
  for (const n of scope) {
    const lines = linesOf(n.file);
    if (!lines) {
      parts[n.id] = "missing";
      continue;
    }
    files.add(n.file);
    const body = n.kind === "file" || n.line === undefined ? lines.join("\n") : lines.slice(n.line - 1, n.endLine ?? n.line).join("\n");
    parts[n.id] = hashText(body).slice(0, 12);
  }
  const whole = hashText(Object.keys(parts).sort().map((k) => `${k}=${parts[k] ?? ""}`).join("\n"));
  return { fingerprint: whole, parts, symbols: scope.length, files: files.size };
}

function diffParts(then: Record<string, string>, now: Record<string, string>): string[] {
  const out: string[] = [];
  for (const k of new Set([...Object.keys(then), ...Object.keys(now)])) {
    if (then[k] === now[k]) continue;
    const name = k === "flow" ? "the flow file" : k;
    out.push(then[k] === undefined ? `${name} (new)` : now[k] === undefined ? `${name} (no longer reached)` : name);
  }
  return out.sort();
}

// ── reading the status ─────────────────────────────────────────────────────

/** Every flow the graph knows, with its state in each environment that has evidence. */
export function flowStatuses(ix: GraphIndex, root: string, only?: ReadonlySet<string>): FlowStatus[] {
  const file = readStatus(root);
  const out: FlowStatus[] = [];
  for (const n of ix.graph.nodes) {
    if (n.kind !== "flow") continue;
    const flow = n.id.slice("flow:".length);
    if (only && !only.has(flow)) continue;
    const fp = fingerprint(ix, root, flow);
    const envs: EnvStatus[] = [];
    for (const [env, ev] of Object.entries(file.flows[flow]?.envs ?? {})) {
      const state: FlowState = !ev.ok ? "failing" : ev.fingerprint === fp.fingerprint ? "proven" : "changed";
      const s: EnvStatus = { env, state, at: ev.at, by: ev.by, source: ev.source };
      if (ev.commit) s.commit = ev.commit;
      if (ev.note) s.note = ev.note;
      if (state === "changed") s.changedParts = diffParts(ev.parts ?? {}, fp.parts);
      envs.push(s);
    }
    envs.sort((a, b) => (a.env < b.env ? -1 : 1));
    const doc = n.meta?.doc ?? flow.split("#").pop() ?? "";
    const title = / \(/.test(n.name) ? n.name.replace(/ \([^)]*\)$/, "") : undefined;
    out.push({ flow, file: n.file, doc, ...(title ? { title } : {}), scope: { symbols: fp.symbols, files: fp.files }, envs });
  }
  return out.sort((a, b) => (a.flow < b.flow ? -1 : 1));
}

/** The state of a flow in one environment ("new" when nothing was ever recorded there). */
export const stateIn = (f: FlowStatus, env: string): FlowState => f.envs.find((e) => e.env === env)?.state ?? "new";

export interface Touched {
  flow: string;
  env: string;
  provenAt: string;
  changedParts: string[];
}

/** Of these flow files, the flows that were proven somewhere and whose code is different now. */
export function provenTouched(ix: GraphIndex, root: string, flowFiles: string[]): Touched[] {
  const files = new Set(flowFiles);
  const out: Touched[] = [];
  for (const f of flowStatuses(ix, root)) {
    if (!files.has(f.file)) continue;
    for (const e of f.envs) if (e.state === "changed") out.push({ flow: f.flow, env: e.env, provenAt: e.at, changedParts: e.changedParts ?? [] });
  }
  return out;
}

/** One review line for a diff that touches proven flows; undefined when it touches none. */
export function touchedLine(touched: Touched[]): string | undefined {
  if (touched.length === 0) return undefined;
  const byFlow = new Map<string, string[]>();
  for (const t of touched) byFlow.set(t.flow, [...(byFlow.get(t.flow) ?? []), `${t.env} since ${t.provenAt.slice(0, 10)}`]);
  const list = [...byFlow.entries()].slice(0, 6).map(([flow, envs]) => `${flow} (proven in ${envs.join(", ")})`);
  return `this changes code under ${byFlow.size} proven flow(s): ${list.join("; ")}${byFlow.size > 6 ? ` (+${byFlow.size - 6} more)` : ""} — run them again before it ships (fml flow status)`;
}

// ── writing evidence ───────────────────────────────────────────────────────

function commitOf(root: string): string | undefined {
  try {
    const sha = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).toString("utf8").trim();
    const dirty = execFileSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"], { stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).toString("utf8").trim();
    return sha ? `${sha}${dirty ? "+changes" : ""}` : undefined;
  } catch {
    return undefined;
  }
}

export interface Record_ {
  flow: string;
  env: string;
  ok: boolean;
  by: string;
  source: "run" | "mark";
  note?: string;
}

/**
 * Keep what was just learned. A repeat of the same outcome on the same code
 * changes nothing, so the file only moves when the truth does. Returns the
 * flows whose entry changed. Flows the graph does not know are skipped.
 */
export function record(ix: GraphIndex, root: string, items: Record_[]): string[] {
  if (items.length === 0 || !existsSync(join(root, "fml"))) return [];
  const file = readStatus(root);
  const changedFlows: string[] = [];
  const at = new Date().toISOString();
  const commit = commitOf(root);
  for (const it of items) {
    if (!ix.node(flowNodeId(it.flow))) continue;
    const fp = fingerprint(ix, root, it.flow);
    const prev = file.flows[it.flow]?.envs[it.env];
    if (prev && prev.ok === it.ok && prev.fingerprint === fp.fingerprint && prev.source === it.source && (prev.note ?? "") === (it.note ?? "")) continue;
    const ev: Evidence = { ok: it.ok, fingerprint: fp.fingerprint, parts: fp.parts, at, by: it.by, source: it.source };
    if (commit) ev.commit = commit;
    if (it.note) ev.note = it.note;
    const entry = file.flows[it.flow] ?? { envs: {} };
    entry.envs[it.env] = ev;
    file.flows[it.flow] = entry;
    changedFlows.push(it.flow);
  }
  if (changedFlows.length > 0) writeStatus(root, file);
  return changedFlows;
}

/** Drop the evidence for a flow (in one environment, or all). Returns whether anything was removed. */
export function forget(root: string, flow: string, env?: string): boolean {
  const file = readStatus(root);
  const entry = file.flows[flow];
  if (!entry) return false;
  if (env === undefined) delete file.flows[flow];
  else if (env in entry.envs) delete entry.envs[env];
  else return false;
  writeStatus(root, file);
  return true;
}
