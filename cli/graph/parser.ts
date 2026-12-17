// tree-sitter, loaded once. The grammars are vendored WASM files (grammars/),
// so installing FML never needs a compiler. See grammars/README.md for the
// pinned versions.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node } from "web-tree-sitter";
import type { Lang } from "./types.ts";

export type { Node };

const GRAMMAR_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "grammars");

let ready: Promise<void> | undefined;
const languages = new Map<Lang, Language>();
const parsers = new Map<Lang, Parser>();

export const EXT_LANG: Record<string, Lang> = {
  ".py": "python",
  ".dart": "dart",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".rs": "rust",
};

export function langOf(path: string): Lang | undefined {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return undefined;
  if (path.endsWith(".d.ts")) return undefined;
  return EXT_LANG[path.slice(dot).toLowerCase()];
}

async function parserFor(lang: Lang): Promise<Parser> {
  ready ??= Parser.init();
  await ready;
  let p = parsers.get(lang);
  if (p) return p;
  let language = languages.get(lang);
  if (!language) {
    language = await Language.load(readFileSync(join(GRAMMAR_DIR, `tree-sitter-${lang}.wasm`)));
    languages.set(lang, language);
  }
  p = new Parser();
  p.setLanguage(language);
  parsers.set(lang, p);
  return p;
}

/** Parse `source`, hand the root to `use`, and free the tree afterwards. */
export async function withTree<T>(lang: Lang, source: string, use: (root: Node) => T): Promise<T> {
  const parser = await parserFor(lang);
  const tree = parser.parse(source);
  if (!tree) throw new Error(`tree-sitter returned no tree (${lang})`);
  try {
    return use(tree.rootNode);
  } finally {
    tree.delete();
  }
}
