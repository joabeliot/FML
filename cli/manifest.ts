// The manifest: every flow of a project, compiled to the little a running
// service needs to recognise its own traffic — flow id, code fingerprint, and
// per step the method, the route pattern and which statuses are fine.
//
// A service does not parse `.fml`; it loads this JSON. Routes no flow covers
// get a one-step "generated" flow, so every endpoint is watched from day one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { mapTypeOf, parse } from "../src/fml/index.ts";
import { fingerprint, fingerprintFrom } from "./flowstatus.ts";
import { stepPath } from "./graph/flows.ts";
import { normalizeRoute } from "./graph/paths.ts";
import type { GraphIndex } from "./graph/query.ts";
import { CONF_WEIGHT } from "./graph/types.ts";
import { keelService } from "./util.ts";

export interface ManifestStep {
  id: string;
  /** `GET`, `POST`…, or `*` for any. */
  method: string;
  /** Normalised route pattern: `/api/orders/{id}/quote/`. */
  route: string;
  /** Statuses that mean the step worked (`200`, `2xx`, `200,201`). */
  expect: string;
  /** Statuses the flow declares as another legitimate path (a wrong code → 400). */
  allowed: string[];
  /** False when no route in this repo matches the step (it calls another service). */
  matched: boolean;
}

export interface ManifestFlow {
  id: string;
  title: string;
  origin: "authored" | "generated";
  fingerprint: string;
  steps: ManifestStep[];
}

export interface Manifest {
  version: 1;
  service: string;
  commit: string;
  builtAt: string;
  flows: ManifestFlow[];
}

const STATUS_LABEL = /^\s*\d(?:\d\d|xx)(?:\s*-\s*\d\d\d)?(?:\s*,\s*\d(?:\d\d|xx)(?:\s*-\s*\d\d\d)?)*\s*$/i;

function commitOf(root: string): string {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).toString("utf8").trim() || "unknown";
  } catch {
    return "unknown";
  }
}

export function serviceName(root: string, given?: string): string {
  if (given) return given;
  const fromKeel = keelService(root, (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  });
  return fromKeel ?? basename(root);
}

/** Steps of every doc in one flow file, with the statuses its arrows declare. */
function authoredSteps(root: string, file: string): Map<string, { id: string; method: string; path: string; expect: string; allowed: string[] }[]> {
  const out = new Map<string, { id: string; method: string; path: string; expect: string; allowed: string[] }[]>();
  let source: string;
  try {
    source = readFileSync(join(root, file), "utf8");
  } catch {
    return out;
  }
  if (mapTypeOf(source) === "roadmap") return out;
  const dirOf = new Map<string, string>();
  const start = dirname(resolvePath(root, file));
  const res = parse(source, {
    strict: false,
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
  for (const doc of res.file.docs) {
    if (doc.source !== undefined) continue;
    const steps: { id: string; method: string; path: string; expect: string; allowed: string[] }[] = [];
    for (const node of doc.nodes) {
      if (node.type !== "api") continue;
      const path = stepPath(doc, node.data);
      if (path === undefined) continue;
      const expect = (node.data.expect ?? "2xx").trim();
      const labels = doc.edges.filter((e) => e.source === node.id && STATUS_LABEL.test(e.label)).flatMap((e) => e.label.split(",").map((s) => s.trim().toLowerCase()));
      const expected = new Set(expect.split(",").map((s) => s.trim().toLowerCase()));
      steps.push({ id: node.id, method: (node.data.method ?? "GET").toUpperCase(), path: normalizeRoute(path), expect, allowed: [...new Set(labels)].filter((l) => !expected.has(l)).sort() });
    }
    out.set(doc.name, steps);
  }
  return out;
}

export function buildManifest(ix: GraphIndex, root: string, opts: { service?: string } = {}): Manifest {
  const flows: ManifestFlow[] = [];
  const byFile = new Map<string, ReturnType<typeof authoredSteps>>();
  const covered = new Set<string>();

  for (const n of ix.graph.nodes) {
    if (n.kind !== "flow") continue;
    const id = n.id.slice("flow:".length);
    const doc = n.meta?.doc ?? id.split("#").pop() ?? "";
    if (!byFile.has(n.file)) byFile.set(n.file, authoredSteps(root, n.file));
    const steps: ManifestStep[] = [];
    for (const s of byFile.get(n.file)?.get(doc) ?? []) {
      // the route this step exercises, best match first
      const edges = (ix.out.get(n.id) ?? []).filter((e) => e.kind === "exercises" && (e.via ?? "").split(" ")[0] === s.id).sort((a, b) => CONF_WEIGHT[b.conf] - CONF_WEIGHT[a.conf]);
      const route = edges.map((e) => ix.node(e.to)).find((r) => r !== undefined && r.tags?.includes("server"));
      if (route) covered.add(route.id);
      steps.push({ id: s.id, method: s.method, route: route ? route.name : s.path, expect: s.expect, allowed: s.allowed, matched: route !== undefined });
    }
    if (steps.length === 0) continue;
    const title = / \(/.test(n.name) ? n.name.replace(/ \([^)]*\)$/, "") : id;
    flows.push({ id, title, origin: "authored", fingerprint: fingerprint(ix, root, id).fingerprint, steps });
  }

  // What is a legitimate answer is a fact about the endpoint, not about one flow:
  // a status any flow declares for a method + route is allowed in every flow that
  // uses it. Otherwise a wrong login code would count against every flow that
  // merely signs in on its way somewhere else.
  const declared = new Map<string, Set<string>>();
  const key = (s: ManifestStep): string => `${s.method} ${s.route}`;
  const parts = (pattern: string): string[] => pattern.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (const f of flows) {
    for (const s of f.steps) {
      const set = declared.get(key(s)) ?? new Set<string>();
      for (const x of [...parts(s.expect), ...s.allowed]) set.add(x);
      declared.set(key(s), set);
    }
  }
  for (const f of flows) {
    for (const s of f.steps) {
      const own = new Set(parts(s.expect));
      s.allowed = [...(declared.get(key(s)) ?? [])].filter((x) => !own.has(x)).sort();
    }
  }

  for (const n of ix.graph.nodes) {
    if (n.kind !== "route" || !n.tags?.includes("server") || covered.has(n.id) || n.meta?.unmounted) continue;
    const methods = (n.meta?.methods ?? "").split(/[,\s]+/).filter(Boolean);
    const method = methods.length === 1 ? (methods[0] ?? "*").toUpperCase() : "*";
    flows.push({
      id: `generated:${n.name}`,
      title: `${method === "*" ? "ANY" : method} ${n.name}`,
      origin: "generated",
      fingerprint: fingerprintFrom(ix, root, n.id).fingerprint,
      // nothing declares what is legitimate here: success is fine, a client error is neutral, a 5xx is not
      steps: [{ id: "call", method, route: n.name, expect: "2xx,3xx", allowed: ["4xx"], matched: true }],
    });
  }

  flows.sort((a, b) => (a.origin === b.origin ? (a.id < b.id ? -1 : 1) : a.origin === "authored" ? -1 : 1));
  return { version: 1, service: serviceName(root, opts.service), commit: commitOf(root), builtAt: new Date().toISOString(), flows };
}

// ── the registry, as FML talks to it ───────────────────────────────────────

export interface RegistryTarget {
  url: string;
  key?: string;
}

export function registryTarget(given?: string): RegistryTarget | undefined {
  const url = (given ?? process.env.FML_REGISTRY_URL ?? "").trim().replace(/\/$/, "");
  if (!url) return undefined;
  const key = process.env.FML_REGISTRY_KEY?.trim();
  return key ? { url, key } : { url };
}

export async function registryCall(t: RegistryTarget, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${t.url}${path}`, {
    method,
    headers: { ...(t.key ? { authorization: `Bearer ${t.key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`registry ${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return text ? (JSON.parse(text) as unknown) : {};
}
