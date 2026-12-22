// Usage: node test/fml-cli.test.ts
//
// The `fml` command as it is typed: real processes, real exit codes, a temp
// copy of the Django fixture as the project, the local fixture API
// (scripts/testkit) as the server, and stand-in `keel` and `lore` binaries on
// PATH to check what FML hands them. No internet.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { PASSWORD, TOKEN, startFixture } from "../scripts/testkit/fixtureServer.ts";
import { startOpenServer, workspaceOf } from "../cli/commands/open.ts";
import { ghLoginFrom } from "../cli/util.ts";
import { REPO, cleanup, finish, fixtureCopy, fml, git, json, ok, tempDir } from "./kit.ts";

const fx = await startFixture();
const root = fixtureCopy("django", { git: true });
const VERSION = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string }).version;

// A flow the fixture API can answer.
const LOGIN = `@meta
  title: Login
  base: {apiBase}

@nodes
  login = api
  me    = api
  Home  = page

@node login {
  method: POST
  path: /login
  body: {"password":"{password}"}
  capture.token: $.token
  expect: 200
}

@node me {
  path: /me
  auth: bearer {token}
  expect: 200
  assert.name: Ada
}

@flow
  login -200> me
  me -200> Home
`;
writeFileSync(join(root, "fml/flows/login.fml"), LOGIN);

// Stand-ins for the sibling tools.
const bin = tempDir("fml-fakebin-");
const keelLog = join(bin, "keel.log");
const loreLog = join(bin, "lore.log");
writeFileSync(join(bin, "keel"), `#!/bin/sh\necho "$@" >> "${keelLog}"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nAPI_BASE="$FAKE_API_BASE" PASSWORD="$FAKE_PASSWORD" exec "$@"\n`);
writeFileSync(join(bin, "lore"), `#!/bin/sh\necho "$@" >> "${loreLog}"\n`);
chmodSync(join(bin, "keel"), 0o755);
chmodSync(join(bin, "lore"), 0o755);
const withTools = { PATH: `${bin}:${process.env.PATH ?? ""}` };
const inputs = { FML_VAR_apiBase: fx.url, FML_SECRET_password: PASSWORD };
const read = (f: string): string => (existsSync(f) ? readFileSync(f, "utf8") : "");

try {
  console.log("basics");
  {
    const v = await fml(["--version"], root);
    ok("--version prints `fml x.y.z`", v.code === 0 && v.out.trim() === `fml ${VERSION}`, v.out);
    ok("the version is 0.2.0", VERSION === "0.2.0");
    const h = await fml(["help"], root);
    ok("help lists the commands", h.code === 0 && h.out.includes("fml graph impact") && h.out.includes("fml mcp"));
    const bad = await fml(["frobnicate"], root);
    ok("an unknown command is a usage error (exit 2)", bad.code === 2 && bad.err.includes("unknown command"));
    ok("no arguments prints help and exits 2", (await fml([], root)).code === 2);
  }

  console.log("list, lint, new");
  {
    const l = json<{ flows: { file: string; type: string; docs: { apiSteps: number }[]; lastRun: unknown }[]; flowDirs: string[] }>(await fml(["list", "--json"], root));
    ok("list discovers fml/flows/*.fml", l.flowDirs[0] === "fml/flows" && l.flows.map((f) => f.file).join() === "fml/flows/checkout.fml,fml/flows/login.fml", l);
    ok("…with step counts and no run yet", l.flows[1]?.docs[0]?.apiSteps === 2 && l.flows[1].lastRun === null);
    ok("it works from a subdirectory", json<{ flows: unknown[] }>(await fml(["list", "--json"], join(root, "shop"))).flows.length === 2);

    const lint = await fml(["lint"], root);
    ok("lint passes clean flows", lint.code === 0 && lint.out.includes("0 error(s)"), lint.out);
    writeFileSync(join(root, "fml/flows/broken.fml"), "@nodes\n  a = api\n@node a {\n  method: GET\n}\n@flow\n  a -200> missing\n");
    const lintBad = await fml(["lint", "--json"], root);
    const lj = json<{ ok: boolean; errors: number; files: { file: string; errors: number }[] }>(lintBad);
    ok("lint fails on an error, and says which file", lintBad.code === 1 && !lj.ok && lj.files.find((f) => f.file === "fml/flows/broken.fml")?.errors !== 0, lj);
    ok("lint takes an explicit path", (await fml(["lint", "fml/flows/login.fml"], root)).code === 0);

    const n = await fml(["new", "smoke"], root);
    ok("new scaffolds fml/flows/<name>.fml", n.code === 0 && existsSync(join(root, "fml/flows/smoke.fml")), n.out + n.err);
    ok("…that lints clean", (await fml(["lint", "fml/flows/smoke.fml"], root)).code === 0);
    ok("new refuses to overwrite", (await fml(["new", "smoke"], root)).code === 2);
    ok("new --roadmap makes a roadmap", (await fml(["new", "plan", "--roadmap"], root)).code === 0 && readFileSync(join(root, "fml/flows/plan.fml"), "utf8").includes("type: roadmap"));
    ok("show reads a flow's structure", (await fml(["show", "fml/flows/login.fml"], root)).out.includes("@doc main"));
    ok("show takes a bare name, like run does", (await fml(["show", "login"], root)).out.includes("@doc main") && (await fml(["show", "login.fml"], join(root, "shop"))).out.includes("@doc main"));
    const noShow = await fml(["show", "nope"], root);
    ok("show of an unknown flow is a usage error, not a stack trace", noShow.code === 2 && noShow.err.includes("no such flow") && !noShow.err.includes("ENOENT"), noShow.err);
  }

  console.log("lore/fml (flows kept next to the project's lore)");
  {
    const svc = fixtureCopy("django", { git: true });
    mkdirSync(join(svc, "lore/fml/billing"), { recursive: true });
    writeFileSync(join(svc, "lore/fml/subscribe.fml"), LOGIN);
    writeFileSync(join(svc, "lore/fml/billing/billingFlow.fml"), "@nodes\n  me = api\n@node me {\n  path: /api/auth/me/\n}\n");
    const l = json<{ flows: { file: string }[] }>(await fml(["list", "--json"], svc));
    ok("list finds fml/flows and lore/fml, recursively, with no config", l.flows.map((f) => f.file).join() === "fml/flows/checkout.fml,lore/fml/billing/billingFlow.fml,lore/fml/subscribe.fml", l.flows);
    ok("run by bare name finds a lore/fml flow", (await fml(["run", "subscribe", "--json"], svc, inputs)).code === 0);
    ok("status counts them", (await fml(["status"], svc)).out.includes("3 flow file(s) in fml/flows, lore/fml"));
    await fml(["graph", "build"], svc);
    ok("the graph links a lore/fml flow to the route it calls", json<{ files: string[] }>(await fml(["graph", "flows-for", "accounts/views.py:me", "--json"], svc)).files.includes("lore/fml/billing/billingFlow.fml"));
    ok("…so that route is no longer a gap", !json<{ untested: { route: string }[] }>(await fml(["graph", "gaps", "--json"], svc)).untested.some((r) => r.route === "/api/auth/me/"));
    const only = fixtureCopy("rust", { git: true });
    mkdirSync(join(only, "lore/fml"), { recursive: true });
    await fml(["new", "smoke"], only);
    ok("new writes to lore/fml when that is where the project keeps flows", existsSync(join(only, "lore/fml/smoke.fml")));
  }

  console.log("status (link contract §2)");
  {
    const s = await fml(["status", "--json"], root);
    const st = json<{ tool: string; version: string; ok: boolean; summary: string; items: { level: string; id: string; text: string }[] }>(s);
    ok("the shared shape: tool, version, ok, summary, items", st.tool === "fml" && st.version === VERSION && typeof st.summary === "string" && Array.isArray(st.items));
    ok("a lint error makes it not ok, exit 1", !st.ok && s.code === 1 && st.items.some((i) => i.level === "error" && i.id === "lint:fml/flows/broken.fml"), st);
    ok("a missing code graph is a warning", st.items.some((i) => i.level === "warn" && i.id === "graph-missing"));
    ok("every item has level, id and one line of text", st.items.every((i) => ["error", "warn", "info"].includes(i.level) && i.id.length > 0 && !i.text.includes("\n")));
    writeFileSync(join(root, "fml/flows/broken.fml"), "@nodes\n  a = page\n");
    const s2 = await fml(["status"], root);
    ok("fixed: ok, exit 0, and readable as text", s2.code === 0 && s2.out.includes("ok:") && s2.out.includes("flow file(s)"), s2.out);
  }

  console.log("run");
  {
    const r = await fml(["run", "login"], root, inputs);
    ok("run by name passes and exits 0", r.code === 0 && r.out.includes("PASS"), r.out + r.err);
    ok("secrets stay out of the log", !r.out.includes(PASSWORD) && !r.out.includes(TOKEN));
    const j = json<{ ok: boolean; actor: string; summary: string; flows: { file: string; ok: boolean; passed: number; total: number; report: { schema: number } }[] }>(await fml(["run", "fml/flows/login.fml", "--json"], root, inputs));
    ok("--json: one result with the flow's report inside", j.ok && j.flows.length === 1 && j.flows[0]?.file === "fml/flows/login.fml" && j.flows[0].passed === 2 && j.flows[0].total === 2 && j.flows[0].report.schema === 1, j);
    ok("the actor is named (git user.name here)", typeof j.actor === "string" && j.actor.length > 0);
    const actorEnv = json<{ actor: string }>(await fml(["run", "login", "--json"], root, { ...inputs, LORE_ACTOR: "joabeliot Claude (Fable)" }));
    ok("LORE_ACTOR wins (link contract §1)", actorEnv.actor === "joabeliot Claude (Fable)");
    const who = async (env: Record<string, string>): Promise<string> => json<{ actor: string }>(await fml(["run", "login", "--json"], root, { ...inputs, ...env })).actor;
    const gh = tempDir("fml-gh-");
    writeFileSync(join(gh, "hosts.yml"), 'gitlab.example:\n    user: wrong\ngithub.com:\n    oauth_token: not-a-real-token\n    users:\n        handle:\n            oauth_token: not-a-real-token\n    user: "handle"\n    git_protocol: https\n');
    git(root, "config", "user.name", "Display Name");
    ok("with nothing else known: git config user.name", (await who({})) === "Display Name");
    ok("the gh login (a handle) comes before the display name", (await who({ GH_CONFIG_DIR: gh })) === "handle");
    git(root, "config", "lore.user", "configured");
    ok("git config lore.user comes before gh", (await who({ GH_CONFIG_DIR: gh })) === "configured");
    ok("LORE_USER comes before that", (await who({ GH_CONFIG_DIR: gh, LORE_USER: "envuser" })) === "envuser");
    ok("gh's hosts file: only the github.com block's user line", ghLoginFrom("github.com:\n    user: a\n") === "a" && ghLoginFrom("other.host:\n    user: a\n") === undefined && ghLoginFrom("github.com:\n    users:\n        nested:\n") === undefined);
    git(root, "config", "--unset", "lore.user");

    const fail = await fml(["run", "login", "--json"], root, { FML_VAR_apiBase: fx.url, FML_SECRET_password: "wrong" });
    const fj = json<{ ok: boolean; flows: { ok: boolean; failedAt?: string }[] }>(fail);
    ok("a failing flow exits 1 and names the step", fail.code === 1 && !fj.ok && fj.flows[0]?.failedAt === "login", fj);
    const missing = await fml(["run", "login", "--json"], root, { FML_VAR_apiBase: fx.url });
    ok("a flow that cannot start is reported, not swallowed", missing.code === 1 && (json<{ flows: { error?: string }[] }>(missing).flows[0]?.error ?? "").includes("password"));
    ok("an unknown flow is a usage error", (await fml(["run", "nope"], root)).code === 2);

    const rep = join(root, "out.json");
    await fml(["run", "login", "--report", rep], root, inputs);
    ok("--report writes the same result to a file, redacted", existsSync(rep) && !read(rep).includes(TOKEN) && !read(rep).includes(PASSWORD) && (JSON.parse(read(rep)) as { ok: boolean }).ok);

    const envFile = join(root, "staging.env");
    writeFileSync(envFile, `API_BASE=${fx.url}\nPASSWORD=${PASSWORD}\n`);
    const ef = await fml(["run", "login", "--env-file", "staging.env"], root);
    ok("--env-file supplies {apiBase} from API_BASE and {password} from PASSWORD", ef.code === 0, ef.out + ef.err);
    ok("…a value from the environment is redacted, a base URL is shown", !ef.out.includes(PASSWORD) && ef.out.includes(`${fx.url}/login`), ef.out);
    ok("without --env/--env-file the plain environment is not read", (await fml(["run", "login"], root, { API_BASE: fx.url, PASSWORD })).code === 1);

    const dry = await fml(["run", "login", "--dry"], root, inputs);
    ok("--dry prints the plan and sends nothing", dry.code === 0 && dry.out.includes("PLAN") && dry.out.includes("POST"));

    await fml(["run", "login"], root, inputs);
    const list = json<{ flows: { file: string; lastRun: { ok: boolean; passed: number } | null }[] }>(await fml(["list", "--json"], root));
    ok("the last run is remembered per flow", list.flows.find((f) => f.file === "fml/flows/login.fml")?.lastRun?.ok === true);
    ok("run state is never committed", read(join(root, "fml/.state/.gitignore")).includes("*") && !git(root, "status", "--porcelain").includes("fml/.state"));
    await fml(["run", "login", "--json"], root, { FML_VAR_apiBase: fx.url, FML_SECRET_password: "wrong" });
    const st = json<{ ok: boolean; items: { id: string; level: string; text: string }[] }>(await fml(["status", "--json"], root));
    ok("status reports a failing last run as an error", !st.ok && st.items.some((i) => i.id === "run:fml/flows/login.fml" && i.level === "error" && i.text.includes("failed at login")), st);
    await fml(["run", "login"], root, inputs);

    const all = await fml(["run", "fml/flows/login.fml", "fml/flows/smoke.fml", "--json"], root, inputs);
    const aj = json<{ ok: boolean; summary: string; flows: { file: string; ok: boolean }[] }>(all);
    ok("several flows: one result, exit 1 when any fails", all.code === 1 && aj.flows.length === 2 && aj.summary === "1/2 flow(s) passed", aj.summary);
    ok("a roadmap is never run", !json<{ flows: { file: string }[] }>(await fml(["run", "--json"], root, inputs)).flows.some((f) => f.file.endsWith("plan.fml")));
  }

  console.log("keel and lore (link contract §4, §5)");
  {
    const noKeel = await fml(["run", "login", "--env", "staging"], root, { ...inputs });
    ok("--env without .keel.toml falls back to the environment, with a note", noKeel.code === 0 && noKeel.err.includes("no .keel.toml"), noKeel.err);
    writeFileSync(join(root, ".keel.toml"), 'service = "api"\nenvs = ["staging", "preprod"]\n');
    const noBin = await fml(["run", "login", "--env", "staging"], root, { ...inputs });
    ok("--env with .keel.toml but no keel binary still runs", noBin.code === 0 && noBin.err.includes("keel is not on PATH"), noBin.err);

    mkdirSync(join(root, "lore"), { recursive: true });
    const k = await fml(["run", "login", "--env", "staging"], root, { ...withTools, FAKE_API_BASE: fx.url, FAKE_PASSWORD: PASSWORD, LORE_LOG: "1" });
    ok("with keel on PATH the run goes through `keel run -e <env> -s <service> --`", k.code === 0 && read(keelLog).includes("run -e staging -s api -- ") && read(keelLog).includes("fml.mjs run login --env staging"), read(keelLog) + k.out + k.err);
    ok("…and the flow's variables came from Keel's environment", k.out.includes("PASS") && !k.out.includes(PASSWORD));
    ok("keel is called once (no loop)", read(keelLog).trim().split("\n").length === 1);
    ok("the run is logged to lore: file, env and counts", read(loreLog).trim() === "log add --kind tool fml run fml/flows/login.fml (staging): 2/2 passed", read(loreLog));
    writeFileSync(loreLog, "");
    await fml(["run", "login"], root, { ...withTools, FML_VAR_apiBase: fx.url, FML_SECRET_password: "wrong", LORE_LOG: "1" });
    ok("a failure is logged with the failing step, never a value", read(loreLog).trim() === "log add --kind tool fml run fml/flows/login.fml: FAILED at login (0/2 passed)" && !read(loreLog).includes("wrong"), read(loreLog));
    writeFileSync(loreLog, "");
    await fml(["run", "login"], root, { ...withTools, ...inputs, LORE_LOG: "0" });
    ok("LORE_LOG=0 turns the logging off", read(loreLog) === "");
    await fml(["run", "login"], tempCopyWithoutLore(), { ...withTools, ...inputs, LORE_LOG: "1" });
    ok("no lore/ dir in the project: nothing is logged", read(loreLog) === "");
  }

  console.log("graph");
  {
    // --full: the runs above already built the graph (a run records what it proved against the code)
    const b = await fml(["graph", "build", "--full", "--json"], root);
    const bj = json<{ ok: boolean; parsed: number; reused: number; stats: { files: number; nodes: number } }>(b);
    ok("graph build parses the repo", b.code === 0 && bj.parsed === 17 && bj.stats.files === 17 && bj.stats.nodes > 40, bj);
    ok("it writes fml/graph/ with a committed map and an ignored index", existsSync(join(root, "fml/graph/MAP.md")) && existsSync(join(root, "fml/graph/graph.json")) && git(root, "status", "--porcelain", "--ignored").includes("!! fml/graph/graph.json"));
    ok("a second build re-parses nothing", json<{ parsed: number; reused: number }>(await fml(["graph", "build", "--json"], root)).parsed === 0);
    const imp = json<{ dependents: { id: string }[]; flows: { file: string }[]; tests: { id: string }[]; routes: unknown[] }>(await fml(["graph", "impact", "shop/pricing.py", "--json"], root));
    ok("impact --json: dependents, routes, flows, tests", imp.dependents.some((d) => d.id === "shop/views.py::OrderViewSet.quote") && imp.flows[0]?.file === "fml/flows/checkout.fml" && imp.tests.length > 0 && imp.routes.length > 0);
    const impText = await fml(["graph", "impact", "apply_discount"], root);
    ok("impact as text", impText.code === 0 && impText.out.includes("flows that exercise this") && impText.out.includes("PriceEngine.quote"));
    ok("impact from a subdirectory with a relative path", json<{ targets: { id: string }[] }>(await fml(["graph", "impact", "pricing.py", "--json"], join(root, "shop"))).targets[0]?.id === "shop/pricing.py");
    ok("an unknown target exits 1 with a hint", (await fml(["graph", "impact", "NoSuchThing"], root)).code === 1);
    ok("callers", json<{ callers: { id: string }[] }>(await fml(["graph", "callers", "apply_discount", "--json"], root)).callers[0]?.id === "shop/pricing.py::PriceEngine.quote");
    ok("callees", json<{ callees: { id: string }[] }>(await fml(["graph", "callees", "PriceEngine.quote", "--json"], root)).callees.some((c) => c.id === "shop/pricing.py::apply_discount"));
    ok("tests-for", json<{ files: string[] }>(await fml(["graph", "tests-for", "shop/pricing.py", "--json"], root)).files.includes("shop/tests/test_pricing.py"));
    ok("flows-for", json<{ files: string[] }>(await fml(["graph", "flows-for", "shop/models.py", "--json"], root)).files.join() === "fml/flows/checkout.fml");
    const ctx = json<{ read: { file: string }[]; tokens: { context: number; repo: number } }>(await fml(["graph", "context", "shop/pricing.py", "--json"], root));
    ok("context: a reading list and a token estimate", ctx.read[0]?.file === "shop/pricing.py" && ctx.tokens.context < ctx.tokens.repo);
    ok("search", json<{ results: { id: string }[] }>(await fml(["graph", "search", "OrderViewSet", "--json"], root)).results[0]?.id === "shop/views.py::OrderViewSet");
    const g = json<{ routes: number; untested: { route: string }[] }>(await fml(["graph", "gaps", "--json"], root));
    ok("gaps: routes with no flow", g.routes === 8 && g.untested.some((r) => r.route === "/api/shop/products/{pk}/") && !g.untested.some((r) => r.route === "/health/"), g.untested);
    ok("routes, stats, hubs, map all answer", (await fml(["graph", "routes"], root)).out.includes("/api/shop/orders/{pk}/quote/") && (await fml(["graph", "stats"], root)).out.includes("confidence") && (await fml(["graph", "hubs"], root)).code === 0 && (await fml(["graph", "map"], root)).out.startsWith("# Code map"));
    ok("graph with no subcommand is a usage error", (await fml(["graph"], root)).code === 2);

    // a query refreshes a stale graph by itself
    writeFileSync(join(root, "shop/pricing.py"), `${readFileSync(join(root, "shop/pricing.py"), "utf8")}\n\ndef surcharge(total):\n    return apply_discount(total, -5)\n`);
    const stale = json<{ items: { id: string }[] }>(await fml(["status", "--json"], root));
    ok("status says the graph is stale after an edit", stale.items.some((i) => i.id === "graph-stale"), stale);
    const fresh = json<{ callers: { id: string }[] }>(await fml(["graph", "callers", "apply_discount", "--json"], root));
    ok("…and the next query sees the new code without a manual build", fresh.callers.some((c) => c.id === "shop/pricing.py::surcharge"));
    const st = json<{ items: { id: string; text: string }[] }>(await fml(["status", "--json"], root));
    ok("status: graph fresh again, and untested routes counted", st.items.some((i) => i.id === "graph") && st.items.some((i) => i.id === "routes-untested" && /^\d\/8 routes/.test(i.text)), st);

    const ch = json<{ files: { file: string; symbols: string[] }[]; affectedFlows: string[] }>(await fml(["graph", "changed", "--json"], root));
    ok("changed: the diff as symbols, and new flow files as flows to run", ch.files.find((f) => f.file === "shop/pricing.py")?.symbols.join() === "surcharge" && ch.affectedFlows.includes("fml/flows/login.fml"), ch);

    const outDir = tempDir("fml-out-");
    const other = fixtureCopy("flutter");
    const ext = await fml(["graph", "build", "-C", other, "--out", outDir, "--json"], root);
    ok("-C <dir> --out <dir> builds another project's graph without writing into it", ext.code === 0 && existsSync(join(outDir, "graph.json")) && !existsSync(join(other, "fml/graph")), ext.out + ext.err);
    ok("…and queries read it back", json<{ results: unknown[] }>(await fml(["graph", "search", "LoginScreen", "-C", other, "--out", outDir, "--json"], root)).results.length > 0);
  }

  console.log("run --affected");
  {
    // working tree: pricing.py edited (above) → only checkout.fml is affected
    git(root, "add", "-A");
    git(root, "-c", "user.name=t", "-c", "user.email=t@e.c", "commit", "-q", "-m", "wip");
    const none = await fml(["run", "--affected", "--json"], root, inputs);
    ok("nothing changed: nothing runs, exit 0", none.code === 0 && json<{ flows: unknown[] }>(none).flows.length === 0, none.out);
    writeFileSync(join(root, "shop/pricing.py"), readFileSync(join(root, "shop/pricing.py"), "utf8").replace("(100 - percent)", "(100.0 - percent)"));
    const aff = await fml(["run", "--affected", "--json"], root, { FML_VAR_apiBase: fx.url, FML_VAR_email: "a@b.c" });
    const afj = json<{ flows: { file: string }[]; affected: string }>(aff);
    ok("an edit to pricing.py runs checkout.fml and only that", afj.flows.length === 1 && afj.flows[0]?.file === "fml/flows/checkout.fml", afj);
    ok("…for real (the fixture API has no such route, so it fails at the first step)", aff.code === 1 && (fx.hits.get("POST /api/auth/login/") ?? 0) === 1);
    const base = await fml(["run", "--affected", "--base", "HEAD~1", "--dry"], root, { ...inputs, FML_VAR_email: "a@b.c" });
    ok("--base widens the diff to a branch point (more flows than the working tree alone)", base.code === 0 && base.out.includes("/api/shop/orders/") && base.out.includes("fml/flows/login.fml"), base.out + base.err);
  }

  console.log("mcp install");
  {
    const a = await fml(["mcp", "install"], root);
    const doc = JSON.parse(read(join(root, ".mcp.json"))) as { mcpServers: Record<string, { command: string; args: string[] }> };
    ok("mcp install writes .mcp.json", a.code === 0 && doc.mcpServers.fml?.command === "fml" && doc.mcpServers.fml.args.join() === "mcp");
    writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" }, ...doc.mcpServers }, extra: 1 }, null, 2));
    const before = read(join(root, ".mcp.json"));
    const b = await fml(["mcp", "install"], root);
    ok("…idempotently, leaving other servers alone", b.out.includes("already") && read(join(root, ".mcp.json")) === before);
    ok("mcp config prints the snippet", (JSON.parse((await fml(["mcp", "config"], root)).out) as typeof doc).mcpServers.fml?.command === "fml");
    writeFileSync(join(root, ".mcp.json"), "{ not json");
    ok("a broken .mcp.json is not overwritten", (await fml(["mcp", "install"], root)).code === 1 && read(join(root, ".mcp.json")) === "{ not json");
  }

  console.log("open (the editor on the project's flows, loopback only)");
  {
    const dist = tempDir("fml-dist-");
    writeFileSync(join(dist, "index.html"), '<!doctype html><html><head><script type="module" src="/assets/app.js"></script></head><body><div id="root"></div></body></html>');
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "assets/app.js"), "console.log(1)");
    const ws = workspaceOf(root);
    ok("the workspace is the project's flows, keyed by name", ws.paths.login === "fml/flows/login.fml" && (ws.files.login ?? "").includes("title: Login"));
    const srv = await startOpenServer(root, { dist });
    try {
      ok("it listens on 127.0.0.1 only", srv.url.startsWith("http://127.0.0.1:"));
      const page = await (await fetch(srv.url)).text();
      ok("the page seeds the editor's workspace before the app loads", page.indexOf("protoarque_fml_ws") !== -1 && page.indexOf("protoarque_fml_ws") < page.indexOf("/assets/app.js") && page.includes("title: Login"));
      ok("static assets are served", (await fetch(`${srv.url}assets/app.js`)).status === 200 && (await fetch(`${srv.url}assets/missing.js`)).status === 404);
      const save = (body: unknown, headers: Record<string, string>) => fetch(`${srv.url}__fml/save`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
      ok("a save without the session token is refused", (await save({ key: "login", text: "x" }, {})).status === 403 && read(join(root, "fml/flows/login.fml")) === LOGIN);
      const okSave = await save({ key: "login", text: `${LOGIN}# edited\n` }, { "X-FML-Token": srv.token });
      ok("a save with the token writes the file back to disk", okSave.status === 200 && read(join(root, "fml/flows/login.fml")).endsWith("# edited\n"));
      ok("a new file lands in fml/flows/", (await save({ key: "fresh", text: "@nodes\n  a = page\n" }, { "X-FML-Token": srv.token })).status === 200 && existsSync(join(root, "fml/flows/fresh.fml")));
      ok("a path-like name is refused", (await save({ key: "../../etc/x", text: "x" }, { "X-FML-Token": srv.token })).status === 400);
      ok("a cross-origin page cannot write", (await save({ key: "login", text: "x" }, { "X-FML-Token": srv.token, Origin: "http://evil.example" })).status === 403);
      const viaName = await new Promise<number>((done) => {
        request({ host: "127.0.0.1", port: srv.port, path: "/", headers: { Host: "evil.example" } }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        }).end();
      });
      ok("a request for any other Host is refused (DNS rebinding)", viaName === 403, viaName);
      const prox = await fetch(`${srv.url}__fml/proxy`, { method: "POST", headers: { "Content-Type": "application/json", "X-FML-Token": srv.token }, body: JSON.stringify({ method: "GET", url: `${fx.url}/items`, headers: {} }) });
      const pj = (await prox.json()) as { ok: boolean; status: number; bodyBase64: string };
      ok("the runner's requests are forwarded (no CORS wall)", pj.ok && pj.status === 200 && Buffer.from(pj.bodyBase64, "base64").toString().includes('"id":1'));
    } finally {
      await srv.close();
    }
  }
} finally {
  await fx.close();
  cleanup();
}
finish();

function tempCopyWithoutLore(): string {
  const dir = fixtureCopy("django", { git: true });
  writeFileSync(join(dir, "fml/flows/login.fml"), LOGIN);
  return dir;
}
