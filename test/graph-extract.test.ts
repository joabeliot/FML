// Usage: node test/graph-extract.test.ts
//
// One extractor per language, each against the fixture projects under
// test/fixtures: what a single file says on its own (symbols, imports,
// references, routes, client calls), before anything is linked.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractFile } from "../cli/graph/store.ts";
import { langOf } from "../cli/graph/parser.ts";
import { matchPath, normalizeRoute } from "../cli/graph/paths.ts";
import { isSourceFile } from "../cli/graph/files.ts";
import { urlPathOf } from "../cli/graph/extract/common.ts";
import type { FileFacts } from "../cli/graph/types.ts";
import { FIXTURES, finish, ok } from "./kit.ts";

async function facts(project: string, path: string): Promise<FileFacts> {
  const lang = langOf(path);
  if (!lang) throw new Error(`no language for ${path}`);
  return extractFile(path, lang, readFileSync(join(FIXTURES, project, path), "utf8"));
}
const sym = (f: FileFacts, q: string) => f.symbols.find((s) => s.qname === q);
const hasRef = (f: FileFacts, from: string, chain: string, call?: boolean) => f.refs.some((r) => r.from === from && r.chain === chain && (call === undefined || r.call === call));

console.log("python");
{
  const views = await facts("django", "shop/views.py");
  ok("functions, classes and methods are symbols", !!sym(views, "health") && sym(views, "ProductViewSet")?.kind === "class" && sym(views, "OrderViewSet.quote")?.kind === "method");
  ok("a class keeps its bases as written", sym(views, "OrderViewSet")?.bases?.[0] === "viewsets.ModelViewSet", sym(views, "OrderViewSet")?.bases);
  ok("a method knows its class", sym(views, "OrderViewSet.quote")?.parent === "OrderViewSet");
  ok("decorators are kept (the @action that makes a route)", (sym(views, "OrderViewSet.quote")?.decorators?.[0] ?? "").includes("@action(detail=True"));
  ok("a symbol's lines start at its decorator", (sym(views, "OrderViewSet.quote")?.line ?? 0) < (sym(views, "OrderViewSet.quote")?.endLine ?? 0));
  ok("from . import models → a relative import", views.imports.some((i) => i.level === 1 && i.module === "" && i.names?.[0]?.name === "models"));
  ok("from .pricing import PriceEngine", views.imports.some((i) => i.level === 1 && i.module === "pricing" && i.names?.some((n) => n.name === "PriceEngine")));
  ok("self.method() is a self call", hasRef(views, "OrderViewSet.quote", "self.label", true));
  ok("x = Foo(); x.m() is a typed call", hasRef(views, "OrderViewSet.quote", "@PriceEngine.quote", true));
  ok("module.Class.objects.all() keeps the whole chain", hasRef(views, "ProductViewSet", "models.Product.objects.all", true));
  ok("a class attribute naming an import is a reference", hasRef(views, "OrderViewSet", "OrderSerializer", false));
  ok("no symbol for a nested function or Meta", !views.symbols.some((s) => s.name === "Meta"));

  const urls = await facts("django", "config/urls.py");
  ok("path() with a view", urls.routes.some((r) => r.kind === "path" && r.pattern === "api/auth/me/" && r.target === "me" && r.name === "me"));
  ok("Class.as_view() names the class", urls.routes.some((r) => r.pattern === "api/auth/login/" && r.target === "LoginView"));
  ok("include('app.urls') names the module", urls.routes.some((r) => r.pattern === "api/shop/" && r.include === "shop.urls"));
  ok("module.view through an alias", urls.routes.some((r) => r.target === "shop_views.health"));

  const shopUrls = await facts("django", "shop/urls.py");
  ok("router.register is a route on that router", shopUrls.routes.some((r) => r.kind === "register" && r.container === "router" && r.pattern === "products" && r.target === "ProductViewSet"));
  ok("include(router.urls) mounts the router", shopUrls.routes.some((r) => r.kind === "path" && r.includeVar === "router.urls"));

  const models = await facts("django", "shop/models.py");
  ok("ForeignKey('app.Model') is a reference by model name", hasRef(models, "Order", "~Product", false));
  ok("ForeignKey(Model) is a plain reference", hasRef(models, "Order", "User", false));

  const tests = await facts("django", "shop/tests/test_api.py");
  ok("a file under tests/ is a test file", tests.isTest);
  ok("test methods are marked", sym(tests, "ApiTests.test_products_list")?.isTest === true);
  ok("self.client.get('/url/') is a client call", tests.http.some((h) => h.method === "GET" && h.path === "/api/shop/products/"));
  ok("reverse('name') is a call by route name", tests.http.some((h) => h.name === "login"));

  const acc = await facts("django", "accounts/views.py");
  ok("User.objects.get(...) types the variable", hasRef(acc, "me", "@User.display_name", true));
  ok("module.function() through `from . import module`", hasRef(acc, "LoginView.post", "services.find_user", true));
}

{
  const t = await extractFile("shop/tests/test_pause.py", "python", 'class PauseTests(TestCase):\n    def setUp(self):\n        self.url = f"/api/checks/{self.check.code}/pause"\n\n    def test_it(self):\n        r = self.client.post(self.url, "")\n\n    def test_other(self):\n        url = "/api/other/"\n        self.client.get(url)\n\n\nclass Two(TestCase):\n    def a(self):\n        self.url = "/a/"\n    def b(self):\n        self.url = "/b/"\n    def c(self):\n        self.client.get(self.url)\n');
  ok("a URL kept in self.url (set in setUp) is followed to the call", t.http.some((h) => h.from === "PauseTests.test_it" && h.method === "POST" && h.path === "/api/checks/{}/pause"), t.http);
  ok("…and one in a local variable", t.http.some((h) => h.from === "PauseTests.test_other" && h.path === "/api/other/"));
  ok("a variable given two different URLs is not guessed at", !t.http.some((h) => h.from === "Two.c"));
}

console.log("dart");
{
  const repo = await facts("flutter", "lib/data/auth_repository.dart");
  ok("classes, abstract methods and methods are symbols", !!sym(repo, "AuthRepository") && sym(repo, "AuthRepository.login")?.kind === "method" && !!sym(repo, "AuthRepositoryImpl._tokenOf"));
  ok("implements is a base", sym(repo, "AuthRepositoryImpl")?.bases?.includes("AuthRepository") === true);
  ok("package: and relative imports", repo.imports.some((i) => i.module === "package:mini_app/core/api_endpoints.dart") && repo.imports.some((i) => i.module === "api_client.dart"));
  ok("a typed field makes the call typed", hasRef(repo, "AuthRepositoryImpl.login", "@ApiClient.post", true));
  ok("an unqualified call is a bare call", hasRef(repo, "AuthRepositoryImpl.login", "_tokenOf", true));
  ok("client.post(Const.member) is a client call through a constant", repo.http.some((h) => h.method === "POST" && h.ref === "ApiEndpoints.login"));

  const products = await facts("flutter", "lib/data/product_repository.dart");
  ok("a literal URL is a client call", products.http.some((h) => h.method === "GET" && h.path === "/api/shop/products/"));
  ok("$id in a URL becomes a parameter", products.http.some((h) => h.path === "/api/shop/products/{}/"));

  const consts = await facts("flutter", "lib/core/api_endpoints.dart");
  ok("a URL constant is a symbol with its path", sym(consts, "ApiEndpoints.login")?.meta?.path === "/api/auth/login/" && sym(consts, "AppRoutes.home")?.kind === "const");

  const main = await facts("flutter", "lib/main.dart");
  ok("GoRoute with a literal path and its screen", main.routes.some((r) => r.kind === "app" && r.pattern === "/home" && r.target === "HomeScreen"));
  ok("GoRoute with a constant path", main.routes.some((r) => r.patternRef === "AppRoutes.login" && r.target === "LoginScreen" && r.name === "login"));
  ok("a nested GoRoute remembers its parent", main.routes.some((r) => r.pattern === "details/:id" && r.container === "/home"));

  const login = await facts("flutter", "lib/screens/login_screen.dart");
  ok("State<T> remembers its widget", sym(login, "_LoginScreenState")?.meta?.typeArg === "LoginScreen" && sym(login, "_LoginScreenState")?.bases?.[0] === "State");
  ok("widget.field.method() is typed through the widget", hasRef(login, "_LoginScreenState._submit", "@AuthRepository.login", true));
  ok("a constructor call is a call", hasRef(login, "_LoginScreenState.build", "PrimaryButton", true));
  ok("a tear-off passed as an argument is a reference", hasRef(login, "_LoginScreenState.build", "_submit", false));
  ok("context.go(Const) is a reference to the constant", hasRef(login, "_LoginScreenState._submit", "AppRoutes.home", false));

  const test = await facts("flutter", "test/auth_repository_test.dart");
  ok("test('…') inside group('…') is a test symbol", test.symbols.some((s) => s.isTest && s.name === "AuthRepository › login returns the token"));
  ok("calls inside the test belong to it", test.refs.some((r) => r.from.startsWith("test:") && r.chain === "AuthRepositoryImpl" && r.call));

  const enumMap = await extractFile(
    "lib/api.dart",
    "dart",
    "enum Api { login, me, other }\nextension ApiX on Api {\n  String get path {\n    switch (this) {\n      case Api.login:\n        return '/auth/login/';\n      case Api.me:\n      case Api.other:\n        return '/auth/me/';\n    }\n  }\n}\nclass C { final Dio dio; C(this.dio); Future<void> f(int id) async { await dio.get('${Api.me.path}$id/'); await dio.post(Api.login.path); } }\n",
  );
  ok("an enum mapped to paths in a switch gives path constants", sym(enumMap, "Api.login")?.meta?.path === "/auth/login/" && sym(enumMap, "Api.other")?.meta?.path === "/auth/me/");
  ok("…and a call through the enum is a client call", enumMap.http.some((h) => h.ref === "Api.login" && h.method === "POST") && enumMap.http.some((h) => h.ref === "Api.me" && h.path === "{}/"), enumMap.http);
  const modern = await extractFile("lib/m.dart", "dart", "sealed class Shape {}\nclass Sq extends Shape { final double s; Sq(this.s); }\ndouble area(Shape x) => switch (x) { Sq(:final s) => s * s };\n(int, String) pair() => (1, 'a');\n");
  ok("Dart 3 syntax (sealed, patterns, records) still yields symbols", !!sym(modern, "Shape") && !!sym(modern, "Sq") && !!sym(modern, "area"), modern.symbols.map((s) => s.qname));
}

console.log("typescript");
{
  const cart = await facts("ts", "src/cart.ts");
  ok("classes, methods, interfaces", sym(cart, "Cart")?.kind === "class" && sym(cart, "Cart.total")?.kind === "method" && sym(cart, "Line")?.kind === "type");
  ok("extends is a base", sym(cart, "GiftCart")?.bases?.[0] === "Cart");
  ok("named imports", cart.imports.some((i) => i.module === "./money.ts" && i.names?.some((n) => n.name === "toCents")));
  ok("an imported function call", hasRef(cart, "Cart.total", "toCents", true));
  ok("this.method() and super.method()", hasRef(cart, "Cart.label", "self.total", true) && hasRef(cart, "GiftCart.label", "super.label", true));
  const money = await facts("ts", "src/money.ts");
  ok("an arrow function constant is a function", sym(money, "format")?.kind === "function");
  const api = await facts("ts", "src/api.ts");
  ok("fetch with a template URL is a client call", api.http.some((h) => h.path === "/api/carts/{}"));
  ok("fetch with { method } carries the method", api.http.some((h) => h.path === "/api/checkout" && h.method === "POST"));
  ok("a typed parameter types the call", hasRef(api, "checkout", "@Cart.label", true));
  const server = await facts("ts", "src/server.ts");
  ok("app.get(path, handler) is a server route", server.routes.some((r) => r.kind === "handler" && r.pattern === "/api/carts/:id" && r.methods?.[0] === "GET" && r.target === "showCart"));
  ok("an inline handler is a route too", server.routes.some((r) => r.pattern === "/api/checkout" && r.methods?.[0] === "POST"));
  const badge = await facts("ts", "src/CartBadge.tsx");
  ok("TSX components are functions; <Badge /> is a call", sym(badge, "CartBadge")?.meta?.component === "1" && hasRef(badge, "CartBadge", "Badge", true));
  const test = await facts("ts", "src/cart.test.ts");
  ok("describe/it make a test symbol", test.isTest && test.symbols.some((s) => s.isTest && s.name === "Cart › totals in cents"));
  const worker = await extractFile("src/worker.js", "javascript", "export default { async fetch(req) { const url = new URL(req.url); if (url.pathname === '/health') return ok(); const { a } = require('./lib'); return a(); } };\nfunction ok() { return new Response('ok'); }\n");
  ok("Worker-style pathname === '/x' is a route; require() is an import", worker.routes.some((r) => r.pattern === "/health") && worker.imports.some((i) => i.module === "./lib"));
}

{
  const t = await extractFile("src/rows.ts", "typescript", 'export function pick(rows: { path: string }[]) { return rows.filter((h) => h.path === "/api/x/"); }\nexport function serve(req: { path: string }) { if (req.path === "/api/y/") return 1; return 0; }\n');
  ok("only a request's own path is routing: h.path === '/x' is not, req.path === '/y' is", t.routes.length === 1 && t.routes[0]?.pattern === "/api/y/", t.routes);
}

console.log("rust");
{
  const store = await facts("rust", "src/store.rs");
  ok("structs, traits, impl methods and functions", sym(store, "Store")?.kind === "class" && sym(store, "Backend")?.meta?.rust === "trait" && sym(store, "Store.len")?.kind === "method" && sym(store, "open")?.kind === "function");
  ok("impl Trait for Type records the trait", sym(store, "Store")?.bases?.includes("Backend") === true);
  ok("use crate::config::Config", store.imports.some((i) => i.module === "crate::config" && i.names?.[0]?.name === "Config"));
  ok("self.method()", hasRef(store, "Store.put", "self.remember", true));
  ok("#[test] in mod tests is a test", sym(store, "tests.remembers_keys")?.isTest === true);
  ok("use super::* inside an inline mod means this file", store.imports.some((i) => i.star && i.module === "self"), store.imports);
  const main = await facts("rust", "src/main.rs");
  ok("mod x; is an import of the module", main.imports.some((i) => i.module === "self" && i.names?.[0]?.name === "store"));
  ok("Type::function() and a bare call", hasRef(main, "main", "Config.load", true) && hasRef(main, "main", "open", true));
  ok("a call inside a macro is seen", hasRef(main, "main", "render", true));
  const web = await extractFile("src/web.rs", "rust", 'fn app() -> Router { Router::new().route("/items/:id", get(show).delete(remove)) }\n#[get("/ping")]\nasync fn ping() -> &\'static str { "pong" }\nasync fn call(c: &Client, base: &str) { c.post(format!("{}/v1/keys", base)).send().await; }\n');
  ok("axum .route(path, get(handler))", web.routes.some((r) => r.pattern === "/items/:id" && r.methods?.includes("GET") && r.methods.includes("DELETE") && r.target === "show"), web.routes);
  ok("actix #[get(\"/x\")]", web.routes.some((r) => r.kind === "decorator" && r.pattern === "/ping" && r.target === "ping"));
  ok("client.post(format!(\"{}/path\", base)) is a client call", web.http.some((h) => h.method === "POST" && h.path === "/v1/keys"), web.http);
}

console.log("paths and files");
{
  ok("Django converters", normalizeRoute("users/<int:pk>/cards/<slug>/") === "/users/{pk}/cards/{slug}/");
  ok("regex routes", normalizeRoute("^users/(?P<pk>[0-9]+)/$") === "/users/{pk}/");
  ok("express params", normalizeRoute("/users/:id/posts") === "/users/{id}/posts");
  ok("same path, trailing slash or not → exact", matchPath("/api/users", "/api/users/")?.conf === "exact");
  ok("a value where the route has a parameter → exact", matchPath("/api/users/42/", "/api/users/{pk}/")?.conf === "exact");
  ok("a flow variable where the route has a parameter → exact", matchPath("/api/users/{userId}/", "/api/users/{pk}/")?.conf === "exact");
  ok("a variable where the route has a word is no match", matchPath("/api/users/{id}/", "/api/users/me/") === undefined);
  ok("a tail (the base URL holds the prefix) → likely", matchPath("/users/", "/api/v1/users/")?.conf === "likely");
  ok("different words never match", matchPath("/api/orders/", "/api/users/") === undefined);
  ok("only parameters in common is no match", matchPath("/{a}/", "/x/{b}/") === undefined);
  ok("urlPathOf drops host, base variable and query", urlPathOf("https://h.example/api/x/?a=1") === "/api/x/" && urlPathOf("{}/api/x") === "/api/x" && urlPathOf("hello world") === undefined);
  ok("migrations, generated and vendored files are not source", !isSourceFile("shop/migrations/0001_initial.py") && !isSourceFile("lib/x.g.dart") && !isSourceFile("node_modules/a/b.js") && isSourceFile("shop/migrations/__init__.py") && isSourceFile("lib/x.dart"));
  ok("graph.exclude from fml.json is honoured", !isSourceFile("legacy/a.py", ["legacy/"]) && !isSourceFile("src/a.gen.ts", ["*.gen.ts"]));
}

finish();
