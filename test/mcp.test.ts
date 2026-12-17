// Usage: node test/mcp.test.ts
//
// `fml mcp` spoken to the way an agent host does: a real process, JSON-RPC
// lines on stdin/stdout — initialize, tools/list, tools/call.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PASSWORD, TOKEN, startFixture } from "../scripts/testkit/fixtureServer.ts";
import { BASE_ENV, BIN, cleanup, finish, fixtureCopy, ok } from "./kit.ts";

const fx = await startFixture();
const root = fixtureCopy("django", { git: true });
writeFileSync(
  join(root, "fml/flows/login.fml"),
  `@meta\n  base: {apiBase}\n@nodes\n  login = api\n  me = api\n@node login {\n  method: POST\n  path: /login\n  body: {"password":"{password}"}\n  capture.token: $.token\n  expect: 200\n}\n@node me {\n  path: /me\n  auth: bearer {token}\n  expect: 200\n}\n@flow\n  login -200> me\n`,
);

const child = spawn(process.execPath, [BIN, "mcp"], {
  cwd: root,
  env: { ...BASE_ENV, FML_VAR_apiBase: fx.url, FML_SECRET_password: PASSWORD },
  stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
const waiting = new Map<number, (v: Record<string, unknown>) => void>();
const stray: string[] = [];
createInterface({ input: child.stdout }).on("line", (line) => {
  try {
    const msg = JSON.parse(line) as { id?: number };
    if (typeof msg.id === "number" && waiting.has(msg.id)) {
      waiting.get(msg.id)?.(msg as Record<string, unknown>);
      waiting.delete(msg.id);
    } else stray.push(line);
  } catch {
    stray.push(line);
  }
});
let nextId = 1;
function rpc(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = nextId++;
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`no answer to ${method} in 30s; stderr: ${stderr}`)), 30_000);
    waiting.set(id, (v) => {
      clearTimeout(timer);
      done(v);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
  });
}
interface ToolResult {
  content: { type: string; text: string }[];
  isError: boolean;
}
async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<{ data: T; isError: boolean; text: string }> {
  const r = (await rpc("tools/call", { name, arguments: args })).result as ToolResult;
  const text = r.content[0]?.text ?? "";
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { data: data as T, isError: r.isError, text };
}

try {
  console.log("handshake");
  {
    const init = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result as { protocolVersion: string; serverInfo: { name: string; version: string }; capabilities: { tools?: unknown }; instructions: string };
    ok("initialize answers with the asked protocol version and server info", init.protocolVersion === "2025-06-18" && init.serverInfo.name === "fml" && init.serverInfo.version === "0.2.0" && !!init.capabilities.tools);
    ok("…and tells the agent when to use what", init.instructions.includes("fml_context") && init.instructions.includes("name-only"));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const old = (await rpc("initialize", { protocolVersion: "1999-01-01" })).result as { protocolVersion: string };
    ok("an unknown protocol version gets the newest one we speak", old.protocolVersion === "2025-06-18");
    ok("ping", JSON.stringify((await rpc("ping")).result) === "{}");
  }

  console.log("tools/list");
  {
    const tools = ((await rpc("tools/list")).result as { tools: { name: string; description: string; inputSchema: { type: string; properties: Record<string, unknown> } }[] }).tools;
    const names = tools.map((t) => t.name);
    ok("graph and flow tools are listed", ["fml_impact", "fml_context", "fml_changed", "fml_callers", "fml_callees", "fml_tests_for", "fml_flows_for", "fml_gaps", "fml_search", "fml_run_flow", "fml_lint", "fml_list_flows", "fml_status"].every((n) => names.includes(n)), names);
    ok("every tool has a description that says when to use it, and an object schema", tools.every((t) => t.description.length > 60 && t.inputSchema.type === "object"));
    ok("names are unique and prefixed", new Set(names).size === names.length && names.every((n) => n.startsWith("fml_")));
  }

  console.log("tools/call");
  {
    ok("no graph on disk before the first question", !existsSync(join(root, "fml/graph/graph.json")));
    const imp = await call<{ dependents: { id: string; conf: string }[]; flows: { file: string }[]; routes: { id: string }[] }>("fml_impact", { targets: ["shop/pricing.py"] });
    ok("fml_impact builds the graph by itself and answers", !imp.isError && imp.data.dependents.some((d) => d.id === "shop/views.py::OrderViewSet.quote") && imp.data.flows[0]?.file === "fml/flows/checkout.fml", imp.text.slice(0, 300));
    ok("…with a confidence on every dependent", imp.data.dependents.every((d) => ["exact", "likely", "name-only"].includes(d.conf)));
    const ctx = await call<{ read: { file: string }[]; tokens: { context: number; repo: number } }>("fml_context", { files: ["OrderViewSet.quote"] });
    ok("fml_context: a reading list with a token estimate", ctx.data.read[0]?.file === "shop/views.py" && ctx.data.tokens.context < ctx.data.tokens.repo);
    ok("fml_callers", (await call<{ callers: { id: string }[] }>("fml_callers", { symbol: "apply_discount" })).data.callers[0]?.id === "shop/pricing.py::PriceEngine.quote");
    ok("fml_tests_for", (await call<{ files: string[] }>("fml_tests_for", { targets: ["shop/pricing.py"] })).data.files.includes("shop/tests/test_pricing.py"));
    ok("fml_flows_for", (await call<{ files: string[] }>("fml_flows_for", { targets: ["shop/models.py"] })).data.files.includes("fml/flows/checkout.fml"));
    ok("fml_search", (await call<{ results: { id: string }[] }>("fml_search", { query: "PriceEngine" })).data.results[0]?.id === "shop/pricing.py::PriceEngine");
    ok("fml_gaps", (await call<{ routes: number; untested: unknown[] }>("fml_gaps")).data.routes === 8);

    appendFileSync(join(root, "shop/pricing.py"), "\n\ndef surcharge(total):\n    return apply_discount(total, -5)\n");
    const after = await call<{ callers: { id: string }[] }>("fml_callers", { symbol: "apply_discount" });
    ok("an edit is seen by the next call (the graph refreshes itself)", after.data.callers.some((c) => c.id === "shop/pricing.py::surcharge"));
    const ch = await call<{ files: { file: string; symbols: string[] }[]; affectedFlows: string[] }>("fml_changed");
    ok("fml_changed maps the working-tree diff to symbols and flows", ch.data.files.some((f) => f.file === "shop/pricing.py" && f.symbols.includes("surcharge")), ch.text.slice(0, 300));

    const flows = await call<{ flows: { file: string }[] }>("fml_list_flows");
    ok("fml_list_flows", flows.data.flows.some((f) => f.file === "fml/flows/login.fml"));
    ok("fml_lint", (await call<{ ok: boolean }>("fml_lint")).data.ok === true);
    const run = await call<{ ok: boolean; flows: { file: string; passed: number; total: number }[] }>("fml_run_flow", { flow: "login" });
    ok("fml_run_flow runs a flow for real and returns the result", run.data.ok && run.data.flows[0]?.passed === 2 && fx.hits.get("GET /me") === 1, run.text.slice(0, 400));
    ok("…with no secret in what comes back", !run.text.includes(PASSWORD) && !run.text.includes(TOKEN));
    const st = await call<{ tool: string; ok: boolean; items: { id: string }[] }>("fml_status");
    ok("fml_status has the shared status shape", st.data.tool === "fml" && Array.isArray(st.data.items));
  }

  console.log("errors");
  {
    const unknown = await rpc("tools/call", { name: "fml_nope", arguments: {} });
    ok("an unknown tool is a JSON-RPC error", (unknown.error as { code: number } | undefined)?.code === -32602);
    const bad = await call("fml_impact", { targets: ["NoSuchThing"] });
    ok("a target that matches nothing is a tool error with a hint", bad.isError && bad.text.includes("fml_search"));
    ok("an unknown method is method-not-found", ((await rpc("nope/nope")).error as { code: number } | undefined)?.code === -32601);
    child.stdin.write("this is not json\n");
    await rpc("ping");
    ok("a bad line gets a parse error and the server lives on", stray.some((l) => l.includes("-32700")));
    ok("nothing but JSON-RPC on stdout", stray.every((l) => l.includes('"jsonrpc"')), stray);
  }
} finally {
  child.stdin.end();
  await new Promise((r) => child.on("close", r));
  await fx.close();
  cleanup();
}
finish();
