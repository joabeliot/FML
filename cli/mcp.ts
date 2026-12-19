// fml mcp — a Model Context Protocol server over stdio (newline-delimited
// JSON-RPC 2.0), written against the protocol directly: no SDK to install.
// Every graph tool refreshes the graph first when source files changed.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { FML_HOME, VERSION, discoverFlows, loadConfig } from "./config.ts";
import { status } from "./commands/basic.ts";
import { flowStatuses, provenTouched, touchedLine } from "./flowstatus.ts";
import { targetsOf } from "./commands/graph.ts";
import { checkFlow, readRuns, selectFlows } from "./flowfiles.ts";
import { GraphIndex, callees, callers, changed, context, flowsFor, gaps, impact, routes, search, stats, testsFor } from "./graph/query.ts";
import { buildGraph, ensureGraph } from "./graph/store.ts";

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, root: string): Promise<unknown>;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []);
const optNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: "object", properties, required, additionalProperties: false });
const TARGETS = { type: "array", items: { type: "string" }, description: "Files (repo-relative), symbols (`Name`, `Class.method`, `path/file.py:Name`) or routes (`/api/users/`)." };

async function index(root: string): Promise<GraphIndex> {
  return new GraphIndex((await ensureGraph(root)).graph);
}

function resolveOrThrow(ix: GraphIndex, specs: string[], root: string): ReturnType<typeof targetsOf> {
  if (specs.length === 0) throw new Error("give at least one target");
  const t = targetsOf(ix, specs, root, root);
  if (t.nodes.length === 0) throw new Error(`nothing in the graph matches ${specs.join(", ")} — use fml_search to find the right name`);
  return t;
}

/** Run the fml CLI itself and capture stdout (flow runs share one code path with the terminal). */
function fml(args: string[], root: string, timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(FML_HOME, "bin", "fml.mjs"), ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, out, err });
    });
  });
}

export const TOOLS: Tool[] = [
  {
    name: "fml_impact",
    description:
      "Blast radius of a change. Call this BEFORE editing a file or symbol: it returns what depends on it (transitively, ranked by score, each with a confidence: exact / likely / name-only), the routes it serves, the flows that exercise it and the tests that cover it. Use it instead of grepping for usages.",
    inputSchema: obj({ targets: TARGETS, depth: { type: "number", description: "How many hops to follow (default 4)." }, limit: { type: "number", description: "Max dependents returned (default 30)." } }, ["targets"]),
    run: async (a, root) => {
      const ix = await index(root);
      const t = resolveOrThrow(ix, strings(a.targets), root);
      const depth = optNum(a.depth);
      return impact(ix, t.nodes, { limit: optNum(a.limit) ?? 30, ...(depth !== undefined ? { depth } : {}), unresolved: t.unresolved });
    },
  },
  {
    name: "fml_context",
    description:
      "The minimal reading list for changing some files safely: the files themselves plus the exact line ranges of their callers, callees, base classes and route declarations in other files, with a token estimate against reading whole files. Call this at the start of a task instead of opening files one by one, then read only the ranges it lists.",
    inputSchema: obj({ files: { ...TARGETS, description: "The files (or symbols) you are about to change." }, limit: { type: "number", description: "Max related symbols (default 40)." } }, ["files"]),
    run: async (a, root) => {
      const ix = await index(root);
      const t = resolveOrThrow(ix, strings(a.files), root);
      return context(ix, root, t.nodes, { limit: optNum(a.limit) ?? 40, unresolved: t.unresolved });
    },
  },
  {
    name: "fml_changed",
    description:
      "Review context for the current git diff (working tree against HEAD, or against the merge-base with `base`): the changed symbols, their impact, the tests and flows to run, and review notes such as changed code no test reaches. Call this before committing or when asked to review changes.",
    inputSchema: obj({ base: { type: "string", description: "Branch or commit to compare with, e.g. `main`. Omit for uncommitted changes." } }),
    run: async (a, root) => {
      const ix = await index(root);
      const r = changed(ix, root, typeof a.base === "string" ? a.base : undefined, { limit: 30 });
      if (!r) throw new Error("not a git repository");
      const touched = provenTouched(ix, root, r.affectedFlows);
      const warn = touchedLine(touched);
      if (warn) r.review.unshift(warn);
      return { ...r, provenTouched: touched };
    },
  },
  {
    name: "fml_callers",
    description: "Who calls, uses, subclasses or routes to a symbol (one hop, with confidence). Tests are left out: use fml_tests_for.",
    inputSchema: obj({ symbol: { type: "string", description: "`Name`, `Class.method` or `path/file.py:Name`." } }, ["symbol"]),
    run: async (a, root) => {
      const ix = await index(root);
      const t = resolveOrThrow(ix, strings(a.symbol), root);
      return { targets: t.nodes.map((n) => n.id), callers: callers(ix, t.nodes) };
    },
  },
  {
    name: "fml_callees",
    description: "What a symbol calls or uses (one hop, with confidence): its dependencies inside this repo.",
    inputSchema: obj({ symbol: { type: "string", description: "`Name`, `Class.method` or `path/file.py:Name`." } }, ["symbol"]),
    run: async (a, root) => {
      const ix = await index(root);
      const t = resolveOrThrow(ix, strings(a.symbol), root);
      return { targets: t.nodes.map((n) => n.id), callees: callees(ix, t.nodes) };
    },
  },
  {
    name: "fml_tests_for",
    description: "The tests that cover a file or symbol, directly or through one caller, including Django tests that hit its URL. Run these after changing it.",
    inputSchema: obj({ targets: TARGETS }, ["targets"]),
    run: async (a, root) => {
      const ix = await index(root);
      const t = resolveOrThrow(ix, strings(a.targets), root);
      const tests = testsFor(ix, t.nodes);
      return { targets: t.nodes.map((n) => n.id), files: [...new Set(tests.map((x) => x.file))], tests: tests.slice(0, 40) };
    },
  },
  {
    name: "fml_flows_for",
    description:
      "The FML flows (end-to-end API journeys) that exercise a file, symbol or route: flow step → route → view → the code you named. These are the flows to run after changing it (fml_run_flow).",
    inputSchema: obj({ targets: TARGETS }, ["targets"]),
    run: async (a, root) => {
      const ix = await index(root);
      const t = resolveOrThrow(ix, strings(a.targets), root);
      const flows = flowsFor(ix, t.nodes);
      return { targets: t.nodes.map((n) => n.id), files: [...new Set(flows.map((f) => f.file))], flows };
    },
  },
  {
    name: "fml_gaps",
    description: "Endpoints nothing exercises: server routes with no flow, endpoints this code calls with no flow, and flow steps that match no route. Use it to decide what flow to write next.",
    inputSchema: obj({}),
    run: async (_a, root) => gaps(await index(root)),
  },
  {
    name: "fml_routes",
    description: "Every URL route in the repo with its handler (view/function), HTTP methods, declaring file and the flows that exercise it. For Flutter apps: screens and the endpoints the app calls.",
    inputSchema: obj({ filter: { type: "string", description: "Only routes whose path or handler contains this text." } }),
    run: async (a, root) => {
      const rows = routes(await index(root));
      const f = typeof a.filter === "string" ? a.filter.toLowerCase() : "";
      return { routes: f ? rows.filter((r) => r.route.toLowerCase().includes(f) || r.handler.toLowerCase().includes(f)) : rows };
    },
  },
  {
    name: "fml_search",
    description: "Find symbols, files, routes and flows by name (substring, ranked). Use it to get the exact name or path the other tools want.",
    inputSchema: obj({ query: { type: "string" }, limit: { type: "number", description: "Default 20." } }, ["query"]),
    run: async (a, root) => ({ results: search(await index(root), String(a.query ?? ""), optNum(a.limit) ?? 20) }),
  },
  {
    name: "fml_graph_stats",
    description: "Size and health of the code graph: files per language, nodes and edges by kind, how many edges are exact / likely / name-only. Pass rebuild=true to re-parse everything.",
    inputSchema: obj({ rebuild: { type: "boolean" } }),
    run: async (a, root) => {
      if (a.rebuild === true) await buildGraph({ root, full: true });
      return stats(await index(root));
    },
  },
  {
    name: "fml_list_flows",
    description: "The project's flow files with their docs, step counts, lint state and how the last run went.",
    inputSchema: obj({}),
    run: async (_a, root) => {
      const runs = readRuns(root);
      return {
        flowDirs: loadConfig(root).flows,
        flows: discoverFlows(root).map((f) => {
          const c = checkFlow(join(root, f), f);
          return { file: f, type: c.type, docs: c.docs, errors: c.errors, warnings: c.warnings, lastRun: runs[f] ?? null };
        }),
      };
    },
  },
  {
    name: "fml_lint",
    description: "Parse and lint flow files (all of the project's, or the ones given): typo'd keys, unrunnable paths, malformed expect/assert. Run it after writing or editing a .fml file.",
    inputSchema: obj({ paths: { type: "array", items: { type: "string" } } }),
    run: async (a, root) => {
      const files = selectFlows(root, root, strings(a.paths)).map((f) => checkFlow(f.abs, f.shown));
      return { ok: files.every((f) => f.errors === 0), files: files.map((f) => ({ ...f, issues: f.issues.filter((i) => i.severity !== "info") })) };
    },
  },
  {
    name: "fml_run_flow",
    description:
      "Run flows for real: sends each step's HTTP request, threads captured values, asserts responses. Give `flow` (a file or name), or affected=true to run only the flows touched by the current diff, or neither for all. `env` takes the variables from Keel when the project has .keel.toml; `vars` supplies inputs by name. Returns pass/fail per flow and, for a failure, the step, the reason and the response status. Secrets are redacted.",
    inputSchema: obj({
      flow: { type: "string", description: "A flow file or name, e.g. `checkout` or `fml/flows/checkout.fml`." },
      affected: { type: "boolean", description: "Only the flows affected by the current git diff." },
      base: { type: "string", description: "With affected: compare against this branch/commit." },
      env: { type: "string", description: "Environment name for Keel, e.g. `staging`." },
      env_file: { type: "string", description: "A dotenv file to read variables from." },
      vars: { type: "object", additionalProperties: { type: "string" }, description: "Run-time inputs by name (not for secrets: use env)." },
      dry: { type: "boolean", description: "Print the request plan without sending anything." },
    }),
    run: async (a, root) => {
      const args = ["run"];
      if (typeof a.flow === "string" && a.flow) args.push(a.flow);
      if (a.affected === true) args.push("--affected");
      if (typeof a.base === "string") args.push("--base", a.base);
      if (typeof a.env === "string") args.push("--env", a.env);
      if (typeof a.env_file === "string") args.push("--env-file", a.env_file);
      for (const [k, v] of Object.entries((a.vars as Record<string, unknown> | undefined) ?? {})) if (typeof v === "string") args.push("--var", `${k}=${v}`);
      // No terminal here: pauses are passed, asked values must come in `vars`.
      args.push("--yes", a.dry === true ? "--dry" : "--json");
      const r = await fml(args, root, 10 * 60 * 1000);
      if (a.dry === true) return { plan: r.out.trim(), ...(r.err.trim() ? { stderr: r.err.trim().slice(0, 2000) } : {}) };
      try {
        const parsed = JSON.parse(r.out) as { ok: boolean; summary?: string; note?: string; flows: Array<Record<string, unknown>> };
        return {
          ok: parsed.ok,
          summary: parsed.summary ?? parsed.note ?? "",
          flows: parsed.flows.map((f) => {
            const report = f.report as { failure?: { kind: string; nodeId: string; message: string; request?: { method: string; url: string }; response?: { status: number; body: string } }; steps?: Array<{ nodeId: string; ok: boolean; passthrough: boolean; durationMs?: number; response?: { status: number } }> } | undefined;
            return {
              file: f.file,
              ok: f.ok,
              passed: f.passed,
              total: f.total,
              ...(f.error ? { error: f.error } : {}),
              ...(report?.failure
                ? {
                    failure: {
                      kind: report.failure.kind,
                      step: report.failure.nodeId,
                      message: report.failure.message,
                      ...(report.failure.request ? { request: `${report.failure.request.method} ${report.failure.request.url}` } : {}),
                      ...(report.failure.response ? { status: report.failure.response.status, body: report.failure.response.body.slice(0, 2000) } : {}),
                    },
                  }
                : {}),
              steps: (report?.steps ?? []).filter((s) => !s.passthrough).map((s) => ({ step: s.nodeId, ok: s.ok, ...(s.response ? { status: s.response.status } : {}), ...(s.durationMs !== undefined ? { ms: s.durationMs } : {}) })),
            };
          }),
        };
      } catch {
        throw new Error((r.err.trim() || r.out.trim() || `fml run exited ${r.code}`).slice(0, 2000));
      }
    },
  },
  {
    name: "fml_flow_status",
    description:
      "What each flow has been proven against, per environment: new (never proven), proven (passed and the code under it is unchanged), changed (passed, but the code it reaches is different now: names what differs), failing. Check this before changing code under a flow that works in production, and after a change to see what needs running again.",
    inputSchema: obj({ env: { type: "string", description: "Only this environment, e.g. `production`." } }),
    run: async (a, root) => {
      const list = flowStatuses(await index(root), root);
      const env = typeof a.env === "string" ? a.env : undefined;
      return { flows: env === undefined ? list : list.map((f) => ({ ...f, envs: f.envs.filter((e) => e.env === env) })) };
    },
  },
  {
    name: "fml_status",
    description: "One-screen health of FML in this project: flows found, lint errors, last run per flow, whether the code graph is fresh, routes with no flow.",
    inputSchema: obj({}),
    run: async (_a, root) => status(root),
  },
];

interface Rpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export async function handle(msg: Rpc, root: string): Promise<Record<string, unknown> | undefined> {
  const reply = (result: unknown): Record<string, unknown> => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string): Record<string, unknown> => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  const isNotification = msg.id === undefined || msg.id === null;
  switch (msg.method) {
    case "initialize": {
      const asked = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "fml", version: VERSION },
        instructions:
          "FML knows this repo's code graph and its executable flows. Before changing code: fml_context (what to read) and fml_impact (what it breaks). Before committing: fml_changed, then fml_run_flow with affected=true. To find a name: fml_search. Edges carry a confidence (exact / likely / name-only): treat name-only as a lead, not a fact.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    case "tools/call": {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return fail(-32602, `unknown tool: ${name}`);
      try {
        const result = await tool.run((msg.params?.arguments as Record<string, unknown> | undefined) ?? {}, root);
        return reply({ content: [{ type: "text", text: JSON.stringify(result) }], isError: false });
      } catch (err) {
        return reply({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
      }
    }
    case "resources/list":
      return reply({ resources: [] });
    case "prompts/list":
      return reply({ prompts: [] });
    default:
      if (isNotification) return undefined; // notifications/initialized, cancelled, …
      return fail(-32601, `method not found: ${msg.method ?? ""}`);
  }
}

export async function serve(root: string): Promise<number> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (o: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(o)}\n`);
  // One request at a time: tool calls share the graph files on disk.
  let chain: Promise<void> = Promise.resolve();
  for await (const lineText of rl) {
    const text = lineText.trim();
    if (!text) continue;
    let msg: Rpc;
    try {
      msg = JSON.parse(text) as Rpc;
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    chain = chain.then(async () => {
      const out = await handle(msg, root).catch((err: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }));
      if (out && msg.id !== undefined && msg.id !== null) write(out);
    });
  }
  await chain;
  return 0;
}

export const MCP_ENTRY = { command: "fml", args: ["mcp"] };

/** Add FML to a project's .mcp.json. Idempotent; other servers are left alone. */
export function installMcp(root: string): { file: string; changed: boolean } {
  const file = join(root, ".mcp.json");
  let doc: { mcpServers?: Record<string, unknown> } & Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, "utf8")) as typeof doc;
    } catch (err) {
      throw new Error(`${file} is not valid JSON — fix it by hand first (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  const servers = (doc.mcpServers ??= {});
  if (JSON.stringify(servers.fml) === JSON.stringify(MCP_ENTRY)) return { file, changed: false };
  servers.fml = MCP_ENTRY;
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return { file, changed: true };
}
