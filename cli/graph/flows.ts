// Flows as the graph sees them: each doc's HTTP steps (method + path) and the
// app routes its pages name. Pure reading — nothing is sent.

import { readFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { mapTypeOf, parse, type FmlDoc } from "../../src/fml/index.ts";
import type { FlowInput } from "./link.ts";

function fill(value: string, vars: Record<string, string>): string {
  return value.replace(/\{([A-Za-z_][\w.]*)\}/g, (m, name: string) => vars[name] ?? m);
}

/** The path part of a step: `path`, or `url`'s pathname, behind the base URL's own path. */
export function stepPath(doc: FmlDoc, data: Record<string, string>): string | undefined {
  const raw = data.path ?? data.url;
  if (raw === undefined) return undefined;
  let p = fill(raw, doc.vars).trim();
  const abs = /^https?:\/\/[^/]+(\/.*)?$/.exec(p);
  if (abs) return abs[1] ?? "/";
  p = p.replace(/^\{[^}]+\}(?=\/)/, "");
  if (!p.startsWith("/")) p = `/${p}`;
  const base = fill(data.base ?? doc.meta.base ?? "", doc.vars).trim();
  const basePath = /^https?:\/\/[^/]+(\/.*)?$/.exec(base)?.[1] ?? "";
  return `${basePath.replace(/\/$/, "")}${p}`;
}

export function readFlow(root: string, file: string): FlowInput[] {
  let source: string;
  try {
    source = readFileSync(join(root, file), "utf8");
  } catch {
    return [];
  }
  if (mapTypeOf(source) === "roadmap") return [];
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
  const out: FlowInput[] = [];
  for (const doc of res.file.docs) {
    if (doc.source !== undefined) continue; // an @fof'd doc is its own file's business
    const flow: FlowInput = { file, doc: doc.name, steps: [], pages: [] };
    if (doc.meta.title) flow.title = doc.meta.title;
    for (const node of doc.nodes) {
      if (node.type === "api") {
        const path = stepPath(doc, node.data);
        if (path !== undefined) flow.steps.push({ id: node.id, method: (node.data.method ?? "GET").toUpperCase(), path });
      } else if (node.type === "page" && node.data.route) flow.pages.push({ id: node.id, route: node.data.route });
    }
    if (flow.steps.length > 0 || flow.pages.length > 0 || doc.nodes.length > 0) out.push(flow);
  }
  return out;
}
