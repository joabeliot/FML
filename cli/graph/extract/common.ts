// Helpers shared by the per-language extractors.

import type { Node } from "../parser.ts";
import type { FileFacts, HttpFact, Lang, RefFact } from "../types.ts";

export const line = (n: Node): number => n.startPosition.row + 1;
export const endLine = (n: Node): number => n.endPosition.row + 1;

export function emptyFacts(lang: Lang, isTest: boolean): FileFacts {
  return { lang, symbols: [], imports: [], refs: [], routes: [], http: [], isTest };
}

/** Collects references, dropping repeats of the same (from, chain, call). */
export class RefSink {
  private seen = new Set<string>();
  readonly refs: RefFact[] = [];
  add(from: string, chain: string, call: boolean, ln: number): void {
    if (!chain || chain.length > 160) return;
    const key = `${from}\u0000${chain}\u0000${call ? 1 : 0}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.refs.push({ from, chain, call, line: ln });
  }
}

export const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
/** Callee names that take a URL first but are not verbs themselves. */
export const HTTP_GENERIC = new Set(["request", "fetch", "geturi", "posturi", "$fetch", "ajax"]);

/**
 * A string literal that reads as a URL path: `/api/users/`, `https://h/x/y`.
 * Returns the path part (query dropped), or undefined.
 */
export function urlPathOf(raw: string): string | undefined {
  let s = raw.trim();
  if (s.length < 2 || s.length > 300 || /\s/.test(s)) return undefined;
  const m = /^https?:\/\/[^/]+(\/.*)?$/.exec(s);
  if (m) s = m[1] ?? "/";
  // A leading interpolation is usually the base URL: `${base}/users`, `$baseUrl/users`.
  s = s.replace(/^(\$\{[^}]*\}|\$[A-Za-z_][\w.]*|\{[^}]*\})(?=\/)/, "");
  if (!s.startsWith("/")) return undefined;
  if (s.startsWith("//")) return undefined;
  const q = s.search(/[?#]/);
  if (q !== -1) s = s.slice(0, q);
  if (s.length < 2) return undefined;
  if (!/^[A-Za-z0-9_\-.~/{}$:<>()%@+*\[\]]+$/.test(s)) return undefined;
  if (!/[A-Za-z]/.test(s)) return undefined;
  return s;
}

export function addHttp(out: HttpFact[], from: string, callee: string, literal: string, ln: number): boolean {
  const name = callee.toLowerCase();
  const verb = HTTP_VERBS.has(name);
  if (!verb && !HTTP_GENERIC.has(name)) return false;
  const path = urlPathOf(literal);
  if (path === undefined) return false;
  out.push({ from, ...(verb ? { method: name.toUpperCase() } : {}), path, line: ln });
  return true;
}

const TEST_DIR = /(^|\/)(tests?|__tests__|spec|specs|integration_test|test_driver|e2e)\//;

export function isTestPath(path: string, lang: Lang): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (lang === "python") return /^test_.*\.py$|_tests?\.py$|^tests\.py$|^conftest\.py$/.test(base) || TEST_DIR.test(path);
  if (lang === "dart") return /_test\.dart$/.test(base) || /(^|\/)(test|integration_test)\//.test(path);
  if (lang === "rust") return /(^|\/)tests\//.test(path) || /_test\.rs$/.test(base);
  return /\.(test|spec|e2e)\.[cm]?[jt]sx?$/.test(base) || /(^|\/)(__tests__|e2e)\//.test(path);
}

/** Strip quotes (and Python/Rust prefixes) from a simple string literal's text. */
export function unquote(text: string): string {
  const m = /^[A-Za-z]{0,3}("""|'''|"|'|`)([\s\S]*)\1$/.exec(text);
  return m ? (m[2] ?? "") : text;
}
