// Usage: node test/graph-query.test.ts
//
// The questions the graph answers, asked of the Django fixture: impact (blast
// radius), callers/callees, tests-for, flows-for, context, changed (against a
// real git diff), search, gaps, stats — and the incremental build underneath.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GraphIndex, callees, callers, changed, context, flowsFor, gaps, hubs, impact, resolveTargets, routes, search, stats, testsFor } from "../cli/graph/query.ts";
import { buildGraph, ensureGraph, freshness, loadGraph } from "../cli/graph/store.ts";
import { cleanup, finish, fixtureCopy, git, ok } from "./kit.ts";

try {
  const root = fixtureCopy("django", { git: true });
  const first = await buildGraph({ root, writeMap: true });
  let ix = new GraphIndex(first.graph);
  const one = (spec: string) => resolveTargets(ix, spec, root, root);

  console.log("targets");
  {
    ok("a file path", one("shop/models.py")[0]?.kind === "file");
    ok("a unique file suffix", one("pricing.py")[0]?.id === "shop/pricing.py");
    ok("Class.method", one("OrderViewSet.quote")[0]?.id === "shop/views.py::OrderViewSet.quote");
    ok("a bare name", one("apply_discount")[0]?.id === "shop/pricing.py::apply_discount");
    ok("path:Symbol", one("shop/models.py:Order")[0]?.id === "shop/models.py::Order");
    ok("a route path, with a concrete id", one("/api/shop/orders/42/")[0]?.id === "route:/api/shop/orders/{pk}/");
    ok("nothing for a name that isn't there", one("NoSuchThing").length === 0);
  }

  console.log("impact");
  {
    const r = impact(ix, one("shop/models.py:Product"));
    const ids = r.dependents.map((d) => d.id);
    ok("direct users first, at full score", r.dependents[0]?.score === 1 && ids.includes("shop/serializers.py::ProductSerializer") && ids.includes("shop/views.py::ProductViewSet"));
    ok("the routes its views serve are in the radius", r.routes.some((x) => x.id === "route:/api/shop/products/") && r.routes.some((x) => x.id === "route:/api/shop/products/{pk}/"));
    ok("…and the flow that exercises them, with the step", r.flows[0]?.file === "fml/flows/checkout.fml" && r.flows[0].steps.includes("products GET"), r.flows);
    ok("a route test counts as a test of the model behind it", r.tests.some((t) => t.id.endsWith("ApiTests.test_products_list")));
    ok("the path is explained", r.routes.find((x) => x.id === "route:/api/shop/products/")?.via.startsWith("routes › uses") === true, r.routes.map((x) => x.via));
    ok("the summary counts by confidence", /dependent symbol\(s\).*route\(s\).*flow\(s\).*test\(s\)/.test(r.summary));

    const fn = impact(ix, one("apply_discount"));
    ok("a function's caller, then the caller's caller, with falling score", fn.dependents[0]?.id === "shop/pricing.py::PriceEngine.quote" && (fn.dependents.find((d) => d.id.endsWith("OrderViewSet.quote"))?.score ?? 1) < 1);
    ok("confidence is the weakest link on the path", fn.dependents.find((d) => d.id.endsWith("OrderViewSet.quote"))?.conf === "likely");
    ok("…down to the route and the flow step that reaches it", fn.routes.some((x) => x.id === "route:/api/shop/orders/{pk}/quote/") && fn.flows[0]?.steps.includes("quote POST") === true);
    ok("tests are listed apart from dependents", fn.tests.some((t) => t.id.endsWith("test_discount")) && !fn.dependents.some((d) => d.file.includes("/tests/")));

    const file = impact(ix, one("accounts/models.py"));
    ok("a file's impact covers every symbol in it", file.dependents.some((d) => d.id === "accounts/services.py::find_user") && file.dependents.some((d) => d.id === "shop/models.py::Order"));
    ok("depth limits the walk", impact(ix, one("apply_discount"), { depth: 1 }).dependents.length === 1);
    ok("limit truncates and says so", impact(ix, one("accounts/models.py"), { limit: 2 }).dependents.length === 2 && (impact(ix, one("accounts/models.py"), { limit: 2 }).truncated ?? 0) > 0);
  }

  console.log("callers, callees, tests-for, flows-for");
  {
    const c = callers(ix, one("PriceEngine.quote"));
    ok("callers, with confidence", c.length === 1 && c[0]?.id === "shop/views.py::OrderViewSet.quote" && c[0].conf === "likely");
    ok("a view's callers include its route", callers(ix, one("LoginView")).some((x) => x.kind === "route" && x.edge === "routes"));
    const out = callees(ix, one("OrderViewSet.quote")).map((x) => x.id);
    ok("callees", out.includes("shop/pricing.py::PriceEngine") && out.includes("shop/pricing.py::PriceEngine.quote") && out.includes("shop/views.py::OrderViewSet.label"));
    ok("tests-for a function", testsFor(ix, one("apply_discount"))[0]?.id.endsWith("PricingTests.test_discount") === true);
    ok("tests-for a view reached only through its URL", testsFor(ix, one("ProductViewSet")).some((t) => t.id.endsWith("test_products_list")));
    ok("tests-for a file", testsFor(ix, one("shop/pricing.py")).some((t) => t.file === "shop/tests/test_pricing.py"));
    ok("flows-for a model", flowsFor(ix, one("shop/models.py:Order"))[0]?.file === "fml/flows/checkout.fml");
    ok("flows-for a helper three calls from the route", flowsFor(ix, one("apply_discount"))[0]?.file === "fml/flows/checkout.fml");
    ok("flows-for code no flow reaches is empty", flowsFor(ix, one("accounts/views.py:me")).length === 0);
    ok("flows-for a route", flowsFor(ix, one("/api/auth/login/"))[0]?.file === "fml/flows/checkout.fml");
  }

  console.log("context");
  {
    const r = context(ix, root, one("shop/pricing.py"));
    ok("the file itself, whole", r.read[0]?.file === "shop/pricing.py" && r.read[0].ranges === undefined);
    const views = r.read.find((s) => s.file === "shop/views.py");
    ok("only the caller's lines from another file", views?.ranges?.length === 1 && views.ranges[0]?.symbol === "OrderViewSet.quote" && views.ranges[0].start < views.ranges[0].end, views);
    ok("tests and flows to run are listed", r.tests.some((t) => t.file === "shop/tests/test_pricing.py") && r.flows[0]?.file === "fml/flows/checkout.fml");
    ok("the token estimate is smaller than whole files and than the repo", r.tokens.context < r.tokens.wholeFiles && r.tokens.wholeFiles < r.tokens.repo && r.tokens.context > 0, r.tokens);
    const v = context(ix, root, one("accounts/views.py"));
    ok("a view's context includes the urls.py line that routes to it", v.read.some((s) => s.file === "config/urls.py" && s.ranges?.some((x) => x.symbol.startsWith("route /api/auth/"))), v.read);
    ok("…and what it calls", v.read.some((s) => s.file === "accounts/services.py" && s.ranges?.some((x) => x.symbol === "find_user")));
    ok("name-only links are left out unless asked for", !context(ix, root, one("shop/models.py")).read.some((s) => s.file === "shop/pricing.py") && context(ix, root, one("shop/models.py"), { includeNameOnly: true }).read.some((s) => s.file === "shop/pricing.py"));
  }

  console.log("search, gaps, routes, stats, map");
  {
    ok("search by name, exact match first", search(ix, "Order")[0]?.id === "shop/models.py::Order", search(ix, "Order").slice(0, 3));
    ok("search finds routes and files", search(ix, "quote").some((x) => x.kind === "route") && search(ix, "serializers").some((x) => x.kind === "file"));
    const g = gaps(ix);
    ok("gaps counts routes with and without a flow", g.routes === 8 && g.covered === 4 && g.untested.length === 4, g.summary);
    ok("an untested route names its handler and whether unit tests reach it", g.untested.some((x) => x.route === "/api/auth/me/" && x.handler === "accounts/views.py::me") && g.untested.find((x) => x.route === "/api/shop/products/{pk}/")?.tests === 1);
    ok("routes lists the flows per route", routes(ix).find((x) => x.route === "/api/shop/orders/")?.flows[0] === "fml/flows/checkout.fml#main");
    const s = stats(ix) as { files: number; confidence: Record<string, number>; nodesByKind: Record<string, number>; tags: Record<string, number> };
    ok("stats: files, kinds, confidence breakdown, tags", s.files === 17 && (s.confidence.exact ?? 0) > 0 && (s.confidence["name-only"] ?? 0) > 0 && s.nodesByKind.route === 8 && s.tags.model === 4, s);
    ok("hubs: the most depended-on symbols", hubs(ix)[0]?.id === "shop/models.py::Product" || hubs(ix)[0]?.id === "accounts/models.py::User", hubs(ix));
    const map = readFileSync(join(root, "fml/graph/MAP.md"), "utf8");
    ok("MAP.md lists routes, gaps, flows and hubs", map.includes("| `/api/auth/login/` | POST | `accounts/views.py::LoginView` | `fml/flows/checkout.fml#main` |") && map.includes("## Routes with no flow") && map.includes("## Hubs"));
    ok("MAP.md has no timestamps or versions (it only changes when the surface does)", !/\d{4}-\d{2}-\d{2}|\d+ms|fml \d/.test(map));
    ok("the index is git-ignored, MAP.md is not", readFileSync(join(root, "fml/graph/.gitignore"), "utf8").includes("graph.json") && git(root, "status", "--porcelain").includes("fml/graph/") && !git(root, "status", "--porcelain", "--ignored").includes("!! fml/graph/MAP.md"));
  }

  console.log("incremental build and freshness");
  {
    ok("a first build parses every file", first.parsed === 17 && first.reused === 0, first);
    const again = await buildGraph({ root });
    ok("a second build parses none", again.parsed === 0 && again.reused === 17);
    ok("a fresh graph is not stale", !freshness(root, again.graph).stale);
    appendFileSync(join(root, "shop/pricing.py"), "\n\ndef round_up(total):\n    return apply_discount(total, 0)\n");
    const fr = freshness(root, again.graph);
    ok("an edited file makes it stale", fr.stale && fr.changed.length === 1 && fr.changed[0] === "shop/pricing.py", fr);
    const third = await buildGraph({ root });
    ok("only the edited file is parsed again", third.parsed === 1 && third.reused === 16, third);
    ix = new GraphIndex(third.graph);
    ok("…and the new symbol and its edge are there", callers(ix, one("apply_discount")).some((c) => c.id === "shop/pricing.py::round_up"));
    writeFileSync(join(root, "shop/extra.py"), "from .pricing import round_up\n\n\ndef twice(x):\n    return round_up(x) * 2\n");
    rmSync(join(root, "accounts/services.py"));
    const fr2 = freshness(root, third.graph);
    ok("added and removed files are noticed", fr2.added.includes("shop/extra.py") && fr2.removed.includes("accounts/services.py"));
    const ensured = await ensureGraph(root);
    ok("ensureGraph refreshes a stale graph by itself", ensured.refreshed && ensured.graph.nodes.some((n) => n.id === "shop/extra.py::twice") && !ensured.graph.nodes.some((n) => n.file === "accounts/services.py"));
    ok("…and leaves a fresh one alone", !(await ensureGraph(root)).refreshed);
    ok("--full re-parses everything", (await buildGraph({ root, full: true })).parsed === 17);
    writeFileSync(join(root, "fml/fml.json"), JSON.stringify({ graph: { exclude: ["accounts/"] } }));
    ok("graph.exclude in fml/fml.json drops a directory", !(await buildGraph({ root })).graph.nodes.some((n) => n.file.startsWith("accounts/")));
    rmSync(join(root, "fml/fml.json"));
    const rebuilt = await buildGraph({ root });
    ok("loadGraph reads back what was written", loadGraph(root)?.nodes.length === rebuilt.graph.nodes.length);
    mkdirSync(join(root, "scratch"));
    writeFileSync(join(root, "scratch/junk.py"), "def junk():\n    return 1\n");
    writeFileSync(join(root, ".gitignore"), "scratch/\n");
    ok("a .gitignored directory is not indexed", !(await buildGraph({ root })).graph.nodes.some((n) => n.file.startsWith("scratch/")));
    rmSync(join(root, ".gitignore"));
    rmSync(join(root, "scratch"), { recursive: true });
  }

  console.log("changed");
  {
    git(root, "checkout", "-q", "--", ".");
    git(root, "clean", "-fdq", "-e", "fml/graph");
    await buildGraph({ root });
    ix = new GraphIndex((await ensureGraph(root)).graph);
    ok("a clean tree has no changes", changed(ix, root)?.files.length === 0);
    const src = readFileSync(join(root, "shop/pricing.py"), "utf8").replace("return total * (100 - percent) / 100", "return round(total * (100 - percent) / 100, 2)");
    writeFileSync(join(root, "shop/pricing.py"), src);
    ix = new GraphIndex((await ensureGraph(root)).graph);
    const r = changed(ix, root);
    ok("an edited line maps to the symbol it is in", r?.files.length === 1 && r.files[0]?.file === "shop/pricing.py" && r.files[0].symbols.join() === "apply_discount", r?.files);
    ok("the impact is of that symbol, not the whole file", r?.impact.targets.length === 1 && r.impact.targets[0]?.id === "shop/pricing.py::apply_discount");
    ok("the affected flows are named", r?.affectedFlows.join() === "fml/flows/checkout.fml");
    ok("…with the command to run them", r?.review.some((l) => l.includes("fml run --affected")) === true);
    writeFileSync(join(root, "shop/newmod.py"), "def lonely():\n    return 1\n");
    ix = new GraphIndex((await ensureGraph(root)).graph);
    const r2 = changed(ix, root);
    ok("an untracked file is a change too, taken whole", r2?.files.some((f) => f.file === "shop/newmod.py" && f.status === "untracked") === true);
    ok("changed code no test reaches is called out", r2?.review.some((l) => l.startsWith("no test reaches") && l.includes("lonely")) === true, r2?.review);
    ok("the new file's symbols are in the radius", r2?.impact.targets.some((t) => t.id === "shop/newmod.py") === true);
    git(root, "add", "-A");
    git(root, "-c", "user.name=t", "-c", "user.email=t@e.c", "commit", "-q", "-m", "change");
    ix = new GraphIndex((await ensureGraph(root)).graph);
    ok("after committing, the working tree is clean again", changed(ix, root)?.files.length === 0);
    ok("--base compares with an earlier commit", changed(ix, root, "HEAD~1")?.files.some((f) => f.file === "shop/pricing.py") === true);
    writeFileSync(join(root, "fml/flows/checkout.fml"), `${readFileSync(join(root, "fml/flows/checkout.fml"), "utf8")}\n# touched\n`);
    ok("an edited flow is itself an affected flow", changed(ix, root)?.affectedFlows.includes("fml/flows/checkout.fml") === true && changed(ix, root)?.flowsChanged.length === 1);
    ok("outside git there is nothing to compare", !existsSync(join(root, "nope")) && changed(ix, join(root, "..", "definitely-not-a-repo-xyz")) === undefined);
  }
} finally {
  cleanup();
}
finish();
