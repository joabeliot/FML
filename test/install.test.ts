// Usage: node test/install.test.ts
//
// FML as a package: exactly the files package.json's "files" ships, placed
// under a node_modules/ directory the way `npm install -g github:…` lays them
// out. Node refuses to strip types there; bin/strip.mjs is what makes it run.
// Also guards the list itself: a file the CLI needs but "files" forgot fails here.

import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { PASSWORD, startFixture } from "../scripts/testkit/fixtureServer.ts";
import { BASE_ENV, REPO, cleanup, finish, fixtureCopy, ok, tempDir } from "./kit.ts";

const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { files: string[]; bin: Record<string, string>; dependencies: Record<string, string>; scripts: Record<string, string> };
const prefix = tempDir("fml-prefix-");
const home = join(prefix, "lib", "node_modules", "fml");
mkdirSync(home, { recursive: true });
for (const f of ["package.json", ...pkg.files]) {
  if (!existsSync(join(REPO, f))) continue;
  mkdirSync(dirname(join(home, f)), { recursive: true });
  cpSync(join(REPO, f), join(home, f), { recursive: true });
}
for (const dep of Object.keys(pkg.dependencies)) symlinkSync(join(REPO, "node_modules", dep), join(prefix, "lib", "node_modules", dep));
const bin = join(home, pkg.bin.fml ?? "");

const fx = await startFixture();
const root = fixtureCopy("django", { git: true });
// async: the fixture API lives in this process, so a blocking spawn would starve it
const run = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> =>
  new Promise((done) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd: root, env: { ...BASE_ENV, ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("close", (code) => done({ code: code ?? -1, out, err }));
    child.stdin.end();
  });

try {
  // npm (pacote) treats a git package with any of these scripts as needing a build: it then runs
  // `npm install` in a temp clone and a global install ends up a symlink to that deleted clone.
  ok("no build step: no script npm would run for a git install — that includes one named `build`", !["preinstall", "install", "postinstall", "prepare", "prepack", "build"].some((s) => s in pkg.scripts));
  ok("runtime dependencies are only the parser runtime and yaml", Object.keys(pkg.dependencies).sort().join() === "web-tree-sitter,yaml");
  ok("the tree-sitter runtime is pinned exactly (grammars only load on 0.25.x)", pkg.dependencies["web-tree-sitter"] === "0.25.10");
  const v = await run(["--version"]);
  ok("fml --version runs from under node_modules", v.code === 0 && v.out.trim() === "fml 0.2.0", v.out + v.err);
  ok("…quietly", v.err === "", v.err);
  const st = await run(["status", "--json"]);
  ok("status", st.code === 0 && (JSON.parse(st.out) as { tool: string }).tool === "fml", st.out + st.err);
  const b = await run(["graph", "build", "--json"]);
  ok("graph build (the grammars ship in the package)", b.code === 0 && (JSON.parse(b.out) as { parsed: number }).parsed === 17, b.out + b.err);
  ok("a graph query", (await run(["graph", "impact", "shop/pricing.py"])).out.includes("OrderViewSet.quote"));
  const r = await run(["run", "checkout", "--json"], { FML_VAR_apiBase: fx.url, FML_VAR_email: "a@b.c", FML_SECRET_password: PASSWORD });
  ok("fml run reaches the runner (a child process) and sends requests", (fx.hits.get("POST /api/auth/login/") ?? 0) === 1 && r.code === 1, r.out.slice(0, 300) + r.err);
  const drift = await run(["drift"]);
  ok("lint, and drift's usage (yaml is a runtime dependency)", (await run(["lint"])).code === 0 && !drift.err.includes("ERR_"), drift.err);
  ok("the editor ships built, so `fml open` needs no build", existsSync(join(home, "editor", "index.html")));
  const html = existsSync(join(home, "editor", "index.html")) ? readFileSync(join(home, "editor", "index.html"), "utf8") : "";
  ok("…and its page references assets that are there", [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].every((m) => existsSync(join(home, "editor", m[1] ?? ""))) && html.includes("assets/"));
} finally {
  await fx.close();
  cleanup();
}
finish();
