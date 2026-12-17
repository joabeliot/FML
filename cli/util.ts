// Small things every command needs: arguments, the actor, sibling tools.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface Args {
  pos: string[];
  flags: Map<string, string | true>;
  /** Every value given to a repeatable flag, in order. */
  multi: Map<string, string[]>;
}

/** `--name value`, `--name=value`, `--flag`. `valued` lists the flags that take a value. */
export function parseArgs(argv: string[], valued: ReadonlySet<string>): Args {
  const out: Args = { pos: [], flags: new Map(), multi: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--") {
      out.pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      let value: string | true = true;
      if (eq !== -1) value = a.slice(eq + 1);
      else if (valued.has(name) && i + 1 < argv.length) value = argv[++i] ?? "";
      out.flags.set(name, value);
      if (typeof value === "string") out.multi.set(name, [...(out.multi.get(name) ?? []), value]);
    } else if (a === "-C" && i + 1 < argv.length) out.flags.set("root", argv[++i] ?? "");
    else out.pos.push(a);
  }
  return out;
}

export const str = (a: Args, name: string): string | undefined => {
  const v = a.flags.get(name);
  return typeof v === "string" ? v : undefined;
};
export const num = (a: Args, name: string): number | undefined => {
  const v = str(a, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
export const has = (a: Args, name: string): boolean => a.flags.has(name);

export class UsageError extends Error {}

/** Is `bin` on PATH? No shell involved. */
export function onPath(bin: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of process.platform === "win32" ? [".exe", ".cmd", ""] : [""]) {
      const full = join(dir, bin + ext);
      if (existsSync(full)) return full;
    }
  }
  return undefined;
}

const tidy = (v: string | undefined): string => [...(v ?? "")].filter((c) => c >= " " && c !== "\x7f").join("").trim().slice(0, 80);

/** The `user:` line of the `github.com:` block in gh's hosts file. Only that line is used; the tokens beside it go nowhere. */
export function ghLoginFrom(hosts: string): string | undefined {
  let inGithub = false;
  for (const line of hosts.split("\n")) {
    if (!line.startsWith(" ") && !line.startsWith("\t")) inGithub = line.trimEnd() === "github.com:";
    else if (inGithub && line.startsWith("    user:")) {
      const u = tidy(line.slice("    user:".length).trim().replace(/^["']+|["']+$/g, ""));
      return u || undefined;
    }
  }
  return undefined;
}

function ghLogin(): string | undefined {
  const dir = process.env.GH_CONFIG_DIR || (process.env.HOME ? join(process.env.HOME, ".config", "gh") : undefined);
  if (!dir) return undefined;
  try {
    return ghLoginFrom(readFileSync(join(dir, "hosts.yml"), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Who is acting — the same rule in lore, keel and fml (link contract §1):
 * LORE_ACTOR; else the person's git username (LORE_USER, `git config lore.user`,
 * the account gh is signed in with, `git config user.name` — a display name is
 * not a username, so the handle comes first); else $USER.
 */
export function actor(cwd: string = process.cwd()): string {
  const gitConfig = (key: string): string => {
    try {
      return tidy(execFileSync("git", ["-C", cwd, "config", key], { stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString("utf8"));
    } catch {
      return ""; // not a repo, no git, or the key is unset
    }
  };
  return tidy(process.env.LORE_ACTOR) || tidy(process.env.LORE_USER) || gitConfig("lore.user") || ghLogin() || gitConfig("user.name") || tidy(process.env.USER ?? process.env.USERNAME) || "unknown";
}

/** The nearest ancestor of `cwd` that has a `lore/` dir. */
export function loreProject(cwd: string = process.cwd()): string | undefined {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, "lore"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/**
 * One line into the project's lore log (link contract §4). Silent when lore is
 * not installed, the project has no `lore/`, or LORE_LOG=0. Never a secret:
 * callers pass file names, step ids and counts only.
 */
export function loreLog(text: string, cwd: string = process.cwd()): boolean {
  if (process.env.LORE_LOG === "0") return false;
  const project = loreProject(cwd);
  if (!project || !onPath("lore")) return false;
  try {
    const r = spawnSync("lore", ["log", "add", "--kind", "tool", text], { cwd, stdio: "ignore", timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** `service = "api"` from a .keel.toml, without a TOML parser. */
export function keelService(root: string, readFile: (p: string) => string | undefined): string | undefined {
  const text = readFile(join(root, ".keel.toml"));
  if (text === undefined) return undefined;
  return /^\s*service\s*=\s*["']([^"']+)["']/m.exec(text)?.[1];
}
