// Shared by the suites under test/: assertions, fixture copies, running the real `fml`.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BIN = join(REPO, "bin", "fml.mjs");
export const FIXTURES = join(REPO, "test", "fixtures");

/** What every spawned `fml` gets: no lore logging, and never this machine's real gh login as the actor. */
export const BASE_ENV: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LORE_LOG: "0", GH_CONFIG_DIR: "/nonexistent/fml-test-gh" };

let passed = 0;
let failed = 0;
export function ok(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    const d = detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`.slice(0, 1500);
    console.log(`  FAIL ${name}${d}`);
  }
}
export function finish(): never {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

const temps: string[] = [];
/** A throwaway copy of a fixture project, so nothing is ever written under test/fixtures. */
export function fixtureCopy(name: string, opts: { git?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), `fml-${name}-`));
  temps.push(dir);
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  if (opts.git) {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=tester", "-c", "user.email=t@example.com", "commit", "-q", "-m", "fixture");
  }
  return dir;
}
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
export function cleanup(): void {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
}
export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

export interface Ran {
  code: number;
  out: string;
  err: string;
}
/** Run the real CLI as a separate process. */
export function fml(args: string[], cwd: string, env: Record<string, string> = {}, input?: string): Promise<Ran> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...BASE_ENV, ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => done({ code: code ?? -1, out, err }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function json<T = Record<string, unknown>>(r: Ran): T {
  try {
    return JSON.parse(r.out) as T;
  } catch {
    throw new Error(`not JSON (exit ${r.code}): ${r.out.slice(0, 400)} ${r.err.slice(0, 400)}`);
  }
}
