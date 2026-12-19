// fml run — the existing runner (scripts/run.ts), wrapped: project discovery,
// many flows at once, --affected, Keel for the environment, lore for the log.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseSecretsFile } from "../../src/fml/secrets.ts";
import type { RunReport } from "../../src/fml/report.ts";
import { mapTypeOf } from "../../src/fml/index.ts";
import { FML_HOME, nodeScript } from "../config.ts";
import { recordRuns, selectFlows, type LastRun } from "../flowfiles.ts";
import { record } from "../flowstatus.ts";
import { GraphIndex, changed } from "../graph/query.ts";
import { ensureGraph } from "../graph/store.ts";
import { UsageError, actor, has, keelService, loreLog, onPath, str, type Args } from "../util.ts";

/** Flags of `fml run` that take a value (the runner's own included). */
export const RUN_VALUED = new Set(["env", "env-file", "report", "base", "doc", "start", "var", "secrets", "artifacts", "root"]);
/** Flags handed straight to the runner. */
const PASS_VALUED = ["doc", "start", "secrets", "artifacts"];
const PASS_BOOL = ["dry", "fail-fast", "headed", "yes"];

export interface FlowOutcome {
  file: string;
  doc?: string;
  ok: boolean;
  passed: number;
  total: number;
  failedAt?: string;
  failure?: string;
  durationMs?: number;
  report?: RunReport;
  /** The runner stopped before running (parse error, missing input). */
  error?: string;
}

function runOne(abs: string, passthrough: string[], env: NodeJS.ProcessEnv, quiet: boolean, reportFile: string): Promise<{ code: number; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [...nodeScript("scripts", "run.ts"), abs, ...passthrough, "--report", reportFile], {
      env,
      stdio: ["inherit", quiet ? "ignore" : "inherit", quiet ? "pipe" : "inherit"],
    });
    let err = "";
    child.stderr?.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("close", (code) => done({ code: code ?? 1, err }));
    child.on("error", (e) => done({ code: 1, err: e.message }));
  });
}

export async function runCommand(a: Args, root: string, cwd: string, argv: string[]): Promise<number> {
  const envName = str(a, "env");
  const envFile = str(a, "env-file");
  const asJson = has(a, "json");
  const reportOut = str(a, "report");
  const dry = has(a, "dry");

  // Link contract §5: with Keel configured, the flow's variables come from Keel.
  if (envName && process.env.FML_KEEL !== "1") {
    const keelToml = existsSync(join(root, ".keel.toml"));
    if (keelToml && onPath("keel")) {
      const service = keelService(root, (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined));
      const keelArgs = ["run", "-e", envName, ...(service ? ["-s", service] : []), "--", process.execPath, join(FML_HOME, "bin", "fml.mjs"), "run", ...argv];
      const r = spawnSync("keel", keelArgs, { cwd, stdio: "inherit", env: { ...process.env, FML_KEEL: "1" } });
      if (r.error) {
        console.error(`fml: could not start keel: ${r.error.message}`);
        return 1;
      }
      return r.status ?? 1;
    }
    if (!asJson) console.error(`fml: --env ${envName}: ${keelToml ? "keel is not on PATH" : "no .keel.toml in this project"} — using ${envFile ? envFile : "the process environment"}`);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (envFile) {
    const p = resolve(cwd, envFile);
    if (!existsSync(p)) throw new UsageError(`no env file at ${envFile}`);
    const parsed = parseSecretsFile(readFileSync(p, "utf8"));
    if (parsed.issues.length > 0) throw new UsageError(`${envFile}: line ${parsed.issues[0]?.line}: ${parsed.issues[0]?.message}`);
    Object.assign(env, parsed.values);
  }
  if (envName || envFile) env.FML_ENV_INPUTS = "1";

  // Which flows
  let flows: { abs: string; shown: string }[];
  let affectedNote = "";
  if (has(a, "affected")) {
    const { graph } = await ensureGraph(root);
    const res = changed(new GraphIndex(graph), root, str(a, "base"));
    if (!res) throw new UsageError("--affected needs a git repository");
    flows = res.affectedFlows.map((f) => ({ abs: join(root, f), shown: f })).filter((f) => existsSync(f.abs));
    affectedNote = `${res.files.length} changed file(s) against ${res.base.slice(0, 12)}`;
    if (flows.length === 0) {
      if (asJson) console.log(JSON.stringify({ ok: true, affected: true, note: `no flow is affected by ${affectedNote}`, flows: [] }, null, 2));
      else console.log(`no flow is affected by ${affectedNote} — nothing to run`);
      return 0;
    }
  } else {
    try {
      flows = selectFlows(root, cwd, a.pos);
    } catch (err) {
      throw new UsageError(err instanceof Error ? err.message : String(err));
    }
  }
  flows = flows.filter((f) => {
    try {
      return mapTypeOf(readFileSync(f.abs, "utf8")) !== "roadmap";
    } catch {
      return true;
    }
  });
  if (flows.length === 0) throw new UsageError("no flows to run — give a file, or put flows in fml/flows/ or lore/fml/ (fml new <name>)");

  const passthrough: string[] = [];
  for (const f of PASS_VALUED) {
    const v = str(a, f);
    if (v !== undefined) passthrough.push(`--${f}`, v);
  }
  for (const v of a.multi.get("var") ?? []) passthrough.push("--var", v);
  for (const f of PASS_BOOL) if (has(a, f)) passthrough.push(`--${f}`);

  if (dry) {
    let code = 0;
    for (const f of flows) {
      if (flows.length > 1) console.log(`\n── ${f.shown}`);
      const r = spawnSync(process.execPath, [...nodeScript("scripts", "run.ts"), f.abs, ...passthrough], { stdio: "inherit", env });
      if ((r.status ?? 1) !== 0) code = 1;
    }
    return code;
  }

  const tmp = mkdtempSync(join(tmpdir(), "fml-run-"));
  const outcomes: FlowOutcome[] = [];
  const who = actor(cwd);
  try {
    for (let i = 0; i < flows.length; i++) {
      const f = flows[i];
      if (!f) continue;
      if (!asJson && flows.length > 1) console.log(`\n── ${f.shown}`);
      const reportFile = join(tmp, `r${i}.json`);
      const { code, err } = await runOne(f.abs, passthrough, env, asJson, reportFile);
      let report: RunReport | undefined;
      try {
        report = JSON.parse(readFileSync(reportFile, "utf8")) as RunReport;
      } catch {
        report = undefined;
      }
      if (report) {
        report.file = f.shown;
        const o: FlowOutcome = { file: f.shown, doc: report.doc, ok: report.ok, passed: report.summary.passed, total: report.summary.requests, report };
        if (report.durationMs !== undefined) o.durationMs = report.durationMs;
        if (report.failure) {
          o.failedAt = report.failure.nodeId;
          o.failure = `${report.failure.kind}: ${report.failure.message}`;
        }
        outcomes.push(o);
      } else {
        const msg = err.trim().split("\n").slice(0, 4).join(" · ") || `the runner exited ${code} before running`;
        outcomes.push({ file: f.shown, ok: false, passed: 0, total: 0, error: msg });
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const ok = outcomes.every((o) => o.ok);
  const failed = outcomes.filter((o) => !o.ok);
  const result = {
    tool: "fml",
    ok,
    actor: who,
    ...(envName ? { env: envName } : {}),
    ...(affectedNote ? { affected: affectedNote } : {}),
    summary: `${outcomes.length - failed.length}/${outcomes.length} flow(s) passed`,
    flows: outcomes,
  };
  if (reportOut) writeFileSync(resolve(cwd, reportOut), `${JSON.stringify(result, null, 2)}\n`);
  if (asJson) console.log(JSON.stringify(result, null, 2));
  else if (outcomes.length > 1) {
    console.log(`\n${ok ? "PASS" : "FAIL"}  ${result.summary}`);
    for (const o of failed) console.log(`  ✖  ${o.file}${o.failedAt ? ` at ${o.failedAt}` : ""}${o.error ? ` — ${o.error}` : ""}`);
  }

  // remember, and tell lore (names, step ids and counts only — never a value)
  const at = new Date().toISOString();
  const runs: Record<string, LastRun> = {};
  for (const o of outcomes) {
    if (o.file.startsWith("/") || o.file.startsWith("..")) continue;
    runs[o.file] = { ok: o.ok, at, passed: o.passed, total: o.total, actor: who, ...(o.failedAt ? { failedAt: o.failedAt } : {}), ...(envName ? { env: envName } : {}) };
  }
  recordRuns(root, runs);
  // what this proves about each flow, against the code as it is now (fml/status.json)
  if (existsSync(join(root, "fml")) && process.env.FML_NO_STATUS !== "1") {
    try {
      const { graph } = await ensureGraph(root);
      const items = outcomes
        .filter((o) => o.doc !== undefined && !o.error && !o.file.startsWith("/") && !o.file.startsWith(".."))
        .map((o) => ({ flow: `${o.file}#${o.doc ?? ""}`, env: envName ?? "local", ok: o.ok, by: who, source: "run" as const }));
      record(new GraphIndex(graph), root, items);
    } catch {
      /* the status is a memory aid: never fail a run over it */
    }
  }
  const where = envName ? ` (${envName})` : "";
  const line = (o: FlowOutcome): string => `fml run ${o.file}${where}: ${o.ok ? `${o.passed}/${o.total} passed` : o.error ? "did not run" : `FAILED at ${o.failedAt ?? "?"} (${o.passed}/${o.total} passed)`}`;
  if (outcomes.length <= 3) for (const o of outcomes) loreLog(line(o), cwd);
  else loreLog(`fml run${where}: ${outcomes.length - failed.length}/${outcomes.length} flows passed${failed.length > 0 ? `; failed: ${failed.slice(0, 5).map((o) => `${o.file}${o.failedAt ? ` at ${o.failedAt}` : ""}`).join(", ")}` : ""}`, cwd);

  return ok ? 0 : 1;
}
