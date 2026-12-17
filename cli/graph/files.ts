// Which files the graph is built from: git's view of the repo (tracked plus
// untracked-but-not-ignored), minus vendored and generated code.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { langOf } from "./parser.ts";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "vendor", "venv", ".venv", "env", "site-packages", "dist", "build", ".dart_tool", "target",
  "__pycache__", "Pods", "coverage", ".next", ".nuxt", ".tox", ".mypy_cache", ".pytest_cache", "staticfiles", ".gstack",
  "bower_components", ".gradle", ".idea", ".vscode", "DerivedData", ".wrangler", ".turbo", "htmlcov",
]);
const GENERATED = /(\.g\.dart|\.freezed\.dart|\.gr\.dart|\.mocks\.dart|\.pb\.dart|\.pbenum\.dart|\.pbjson\.dart|\.config\.dart|_pb2\.py|_pb2_grpc\.py|\.min\.js|\.bundle\.js|\.d\.ts|\.generated\.[jt]sx?)$/;
/** Django migrations are generated history: thousands of lines no one calls. */
const MIGRATION = /(^|\/)migrations\/(?!__init__\.py$)[^/]+\.py$/;
export const MAX_FILE_BYTES = 1_000_000;

export function isGit(root: string): boolean {
  try {
    execFileSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

function walk(root: string, dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".") {
      if (e.isDirectory()) continue;
    }
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, rel, out);
    } else if (e.isFile()) out.push(rel);
  }
}

/** Every file git would show (or a plain walk outside git), repo-relative, sorted. */
export function listRepoFiles(root: string): string[] {
  let files: string[] = [];
  if (isGit(root)) {
    try {
      const out = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], { maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
      files = out.toString("utf8").split("\0").filter(Boolean);
      // tracked but deleted in the working tree: git still lists it, the disk doesn't have it
      const gone = execFileSync("git", ["-C", root, "ls-files", "-d", "-z"], { maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8").split("\0").filter(Boolean);
      if (gone.length > 0) {
        const dead = new Set(gone);
        files = files.filter((f) => !dead.has(f));
      }
    } catch {
      files = [];
    }
  }
  if (files.length === 0) walk(root, "", files);
  return files.sort();
}

function excluded(path: string, exclude: string[]): boolean {
  for (const seg of path.split("/").slice(0, -1)) if (SKIP_DIRS.has(seg)) return true;
  if (path.startsWith("fml/graph/")) return true;
  for (const pat of exclude) {
    const p = pat.replace(/\/+$/, "");
    if (path === p || path.startsWith(`${p}/`)) return true;
    if (p.startsWith("*") && path.endsWith(p.slice(1))) return true;
  }
  return false;
}

export function isSourceFile(path: string, exclude: string[] = []): boolean {
  if (langOf(path) === undefined) return false;
  if (GENERATED.test(path) || MIGRATION.test(path)) return false;
  return !excluded(path, exclude);
}

export function hashText(text: string | Buffer): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 20);
}

export interface Stat {
  size: number;
  mtimeMs: number;
}

export function statOf(root: string, path: string): Stat | undefined {
  try {
    const s = statSync(join(root, path));
    return s.isFile() ? { size: s.size, mtimeMs: Math.floor(s.mtimeMs) } : undefined;
  } catch {
    return undefined;
  }
}

export function readText(root: string, path: string): string | undefined {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return undefined;
  }
}

// ── project manifests the linker needs to resolve imports

export interface ProjectInfo {
  /** Dart package name → its `lib` dir (repo-relative, no trailing slash). */
  dartPackages: Record<string, string>;
  /** Rust crate name (underscored) → its `src` dir. */
  rustCrates: Record<string, string>;
  /** tsconfig `paths` flattened: import prefix → repo-relative target prefixes. */
  tsPaths: { prefix: string; targets: string[] }[];
}

function stripJsonComments(text: string): string {
  return text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str: string | undefined) => str ?? "").replace(/,(\s*[}\]])/g, "$1");
}

export function readProjectInfo(root: string, all: string[]): ProjectInfo {
  const info: ProjectInfo = { dartPackages: {}, rustCrates: {}, tsPaths: [] };
  for (const f of all) {
    const base = f.slice(f.lastIndexOf("/") + 1);
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    if (excluded(f, [])) continue;
    if (base === "pubspec.yaml") {
      const m = /^name:\s*["']?([A-Za-z0-9_]+)/m.exec(readText(root, f) ?? "");
      if (m?.[1]) info.dartPackages[m[1]] = dir ? `${dir}/lib` : "lib";
    } else if (base === "Cargo.toml") {
      const text = readText(root, f) ?? "";
      const pkg = /\[package\][^[]*?\bname\s*=\s*"([^"]+)"/.exec(text);
      if (pkg?.[1] && existsSync(join(root, dir, "src"))) info.rustCrates[pkg[1].replace(/-/g, "_")] = dir ? `${dir}/src` : "src";
    } else if (/^[tj]sconfig(\.[\w-]+)?\.json$/.test(base)) {
      try {
        const cfg = JSON.parse(stripJsonComments(readText(root, f) ?? "{}")) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
        const baseUrl = cfg.compilerOptions?.baseUrl ?? ".";
        const at = (p: string): string => join(dir, baseUrl, p).replace(/\\/g, "/").replace(/^\.\//, "");
        for (const [k, v] of Object.entries(cfg.compilerOptions?.paths ?? {})) {
          info.tsPaths.push({ prefix: k.replace(/\*$/, ""), targets: v.map((t) => at(t.replace(/\*$/, ""))) });
        }
      } catch {
        /* a tsconfig we can't read changes nothing */
      }
    }
  }
  info.tsPaths.sort((a, b) => b.prefix.length - a.prefix.length);
  return info;
}
