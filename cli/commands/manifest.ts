// fml manifest — compile the project's flows for a running service, and
// optionally register them with the flow registry.
// fml flow live — what the registry says about those flows on real traffic.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { GraphIndex } from "../graph/query.ts";
import { ensureGraph } from "../graph/store.ts";
import { buildManifest, registryCall, registryTarget, serviceName } from "../manifest.ts";
import { UsageError, has, str, type Args } from "../util.ts";

export const MANIFEST_VALUED = new Set(["out", "service", "registry", "root"]);

export async function manifestCommand(a: Args, root: string, cwd: string): Promise<number> {
  const { graph } = await ensureGraph(root);
  const service = str(a, "service");
  const m = buildManifest(new GraphIndex(graph), root, service ? { service } : {});
  const outGiven = str(a, "out");
  const out = outGiven ? resolve(cwd, outGiven) : join(root, "fml", "manifest.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(m, null, 2)}\n`);
  const authored = m.flows.filter((f) => f.origin === "authored").length;
  let pushed: unknown;
  if (has(a, "push")) {
    const t = registryTarget(str(a, "registry"));
    if (!t) throw new UsageError("fml manifest --push needs a registry: --registry URL or FML_REGISTRY_URL (key in FML_REGISTRY_KEY)");
    pushed = await registryCall(t, "POST", "/manifests", m);
  }
  if (has(a, "json")) console.log(JSON.stringify({ file: out, service: m.service, commit: m.commit, flows: m.flows.length, authored, generated: m.flows.length - authored, ...(pushed !== undefined ? { pushed } : {}) }, null, 2));
  else {
    console.log(`manifest for ${m.service} at ${m.commit}: ${m.flows.length} flow(s) — ${authored} authored, ${m.flows.length - authored} generated from routes no flow covers`);
    console.log(`  ${out}`);
    if (pushed !== undefined) console.log(`  registered with the registry: ${JSON.stringify(pushed)}`);
  }
  return 0;
}

interface LiveStep {
  id: string;
  expected: number;
  allowed: number;
  unexpected: number;
  p95?: number;
}
interface LiveFlow {
  id: string;
  title?: string;
  origin?: string;
  state: string;
  score?: number | null;
  requests?: number;
  unexpected?: number;
  commit?: string;
  note?: string;
  steps?: LiveStep[];
}

const MARK: Record<string, string> = { proven: "✔", degraded: "!", broken: "✖", warming: "…", new: "·", quiet: "z" };

export async function flowLive(a: Args, root: string): Promise<number> {
  const t = registryTarget(str(a, "registry"));
  if (!t) throw new UsageError("fml flow live needs a registry: --registry URL or FML_REGISTRY_URL (key in FML_REGISTRY_KEY)");
  const env = str(a, "env");
  if (!env) throw new UsageError("fml flow live needs --env (staging, production…)");
  const service = serviceName(root, str(a, "service"));
  const res = (await registryCall(t, "GET", `/flows?service=${encodeURIComponent(service)}&env=${encodeURIComponent(env)}`)) as { deployed?: { commit: string; seenAt: string }; flows: LiveFlow[] };
  if (has(a, "json")) {
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }
  console.log(`${service} in ${env}${res.deployed ? ` — running ${res.deployed.commit}, last heard ${res.deployed.seenAt.slice(0, 19).replace("T", " ")}` : " — the service has not reported yet"}`);
  const only = has(a, "all") ? res.flows : res.flows.filter((f) => f.origin !== "generated" || f.state === "degraded" || f.state === "broken");
  for (const f of only) {
    const pct = f.score === null || f.score === undefined ? "  –  " : `${(f.score * 100).toFixed(1)}%`;
    console.log(`  ${MARK[f.state] ?? "?"} ${f.state.padEnd(9)} ${pct.padStart(6)}  ${String(f.requests ?? 0).padStart(5)} req  ${f.title ?? f.id}${f.origin === "generated" ? "  (generated)" : ""}${f.note ? `  — ${f.note}` : ""}`);
    if (f.state === "degraded" || f.state === "broken") for (const s of f.steps ?? []) if (s.unexpected > 0) console.log(`        step ${s.id}: ${s.unexpected} unexpected of ${s.expected + s.allowed + s.unexpected}`);
  }
  const hidden = res.flows.length - only.length;
  if (hidden > 0) console.log(`  (${hidden} healthy or idle generated flow(s) hidden: --all)`);
  return res.flows.some((f) => f.state === "broken") ? 1 : 0;
}
