// URL path normalisation and matching, shared by route extraction, client
// endpoint literals and flow steps.

import type { Confidence } from "./types.ts";

/** Django converters, regex groups, `:id`, `$id`, `*` → `{name}` segments. Always starts with `/`. */
export function normalizeRoute(pattern: string): string {
  let p = pattern.trim();
  p = p.replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/");
  p = p.replace(/\(\?P<([A-Za-z_]\w*)>(?:[^()]|\([^()]*\))*\)/g, "{$1}");
  p = p.replace(/\((?:[^()]|\([^()]*\))*\)\??/g, "{}");
  p = p.replace(/<(?:[A-Za-z_]\w*:)?([A-Za-z_]\w*)>/g, "{$1}");
  p = p.replace(/\/\?$/, "/").replace(/\\\./g, ".").replace(/\\/g, "");
  p = p
    .split("/")
    .map((s) => (/^:[A-Za-z_]\w*\??$/.test(s) ? `{${s.slice(1).replace(/\?$/, "")}}` : s === "*" || s === "**" ? "{}" : /^\$\{?[A-Za-z_][\w.]*\}?$/.test(s) ? "{}" : s))
    .join("/");
  if (!p.startsWith("/")) p = `/${p}`;
  return p.replace(/\/{2,}/g, "/");
}

export function joinRoute(prefix: string, rest: string): string {
  if (!rest) return prefix || "/";
  return `${prefix.replace(/\/$/, "")}/${rest.replace(/^\//, "")}`.replace(/\/{2,}/g, "/");
}

const isParam = (seg: string): boolean => seg.includes("{") || seg.startsWith(":") || seg.startsWith("<");
const segs = (p: string): string[] => {
  const q = p.search(/[?#]/);
  return (q === -1 ? p : p.slice(0, q)).split("/").filter((s) => s.length > 0);
};

export interface PathMatch {
  conf: Confidence;
  /** Higher is a tighter match: literal segments count double. */
  score: number;
}

function alignedScore(want: string[], route: string[]): number {
  let score = 0;
  let literals = 0;
  for (let i = 0; i < want.length; i++) {
    const w = want[i] ?? "";
    const r = route[i] ?? "";
    if (isParam(r)) score += 1;
    else if (isParam(w)) return -1; // a variable where the route has a fixed word: not this route
    else if (w.toLowerCase() === r.toLowerCase()) {
      score += 2;
      literals++;
    } else return -1;
  }
  return literals === 0 && want.length > 0 ? -1 : score;
}

/**
 * Does a path used by a client (a flow step, an HTTP call in code) hit this
 * route? Exact when every segment lines up; likely when one is a tail of the
 * other (the base URL or the mount prefix holds the rest).
 */
export function matchPath(used: string, route: string): PathMatch | undefined {
  const u = segs(used);
  const r = segs(route);
  if (u.length === 0 || r.length === 0) return u.length === r.length ? { conf: "exact", score: 1 } : undefined;
  if (u.length === r.length) {
    const s = alignedScore(u, r);
    return s < 0 ? undefined : { conf: "exact", score: s * 2 };
  }
  if (u.length < r.length) {
    const s = alignedScore(u, r.slice(r.length - u.length));
    return s < 2 ? undefined : { conf: "likely", score: s };
  }
  const s = alignedScore(u.slice(u.length - r.length), r);
  return s < 2 ? undefined : { conf: "likely", score: s };
}
