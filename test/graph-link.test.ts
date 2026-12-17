// Usage: node test/graph-link.test.ts
//
// The linked graph for each fixture project: imports resolved to files,
// calls resolved with a confidence, inheritance, framework tags, routes,
// client endpoints, tests → code and — the FML part — flows → routes → code.

import { GraphIndex } from "../cli/graph/query.ts";
import { buildGraph } from "../cli/graph/store.ts";
import type { Confidence, EdgeKind } from "../cli/graph/types.ts";
import { cleanup, finish, fixtureCopy, ok, tempDir } from "./kit.ts";

async function graphOf(name: string): Promise<GraphIndex> {
  const root = fixtureCopy(name);
  const r = await buildGraph({ root, full: true, outDir: tempDir("fml-graph-") });
  return new GraphIndex(r.graph);
}
const edge = (ix: GraphIndex, from: string, to: string, kind: EdgeKind) => ix.graph.edges.find((e) => e.from === from && e.to === to && e.kind === kind);
const has = (ix: GraphIndex, from: string, to: string, kind: EdgeKind, conf?: Confidence): boolean => {
  const e = edge(ix, from, to, kind);
  return !!e && (conf === undefined || e.conf === conf);
};
const tags = (ix: GraphIndex, id: string): string[] => ix.node(id)?.tags ?? [];

try {
  console.log("django");
  {
    const ix = await graphOf("django");
    ok("migrations are left out of the graph", !ix.node("shop/migrations/0001_initial.py") && !!ix.node("shop/models.py"));
    ok("a file imports the files it names", has(ix, "shop/views.py", "shop/models.py", "imports", "exact") && has(ix, "shop/serializers.py", "shop/models.py", "imports"));
    ok("an imported function call is exact", has(ix, "accounts/views.py::LoginView.post", "accounts/services.py::find_user", "calls", "exact"));
    ok("self.method() is exact", has(ix, "shop/views.py::OrderViewSet.quote", "shop/views.py::OrderViewSet.label", "calls", "exact"));
    ok("a call on a variable of a known type is likely", has(ix, "shop/views.py::OrderViewSet.quote", "shop/pricing.py::PriceEngine.quote", "calls", "likely"));
    ok("a call on an unknown receiver is name-only", has(ix, "shop/pricing.py::PriceEngine.quote", "shop/models.py::Order.total", "calls", "name-only"));
    ok("a common method name is not linked by name alone", !ix.graph.edges.some((e) => e.from === "shop/tests/test_api.py::ApiTests.test_login_by_name" && e.kind === "calls" && e.to.endsWith("LoginView.post")));
    ok("inheritance inside the repo", has(ix, "shop/models.py::Product", "shop/models.py::TimeStamped", "inherits", "exact"));
    ok("models are tagged, through an abstract base too", tags(ix, "accounts/models.py::User").includes("model") && tags(ix, "shop/models.py::Order").includes("model"));
    ok("serializers and views are tagged", tags(ix, "shop/serializers.py::OrderSerializer").includes("serializer") && tags(ix, "shop/views.py::OrderViewSet").includes("view") && tags(ix, "accounts/views.py::me").includes("view"));
    ok("serializer → model (Meta.model)", has(ix, "shop/serializers.py::OrderSerializer", "shop/models.py::Order", "uses", "exact"));
    ok("view → serializer (serializer_class)", has(ix, "shop/views.py::OrderViewSet", "shop/serializers.py::OrderSerializer", "uses", "exact"));
    ok("view → model through module.Model.objects", has(ix, "shop/views.py::ProductViewSet", "shop/models.py::Product", "uses", "exact"));
    ok("ForeignKey by string reaches the model", has(ix, "shop/models.py::Order", "shop/models.py::Product", "uses"));
    ok("ForeignKey across apps", has(ix, "shop/models.py::Order", "accounts/models.py::User", "uses", "exact"));

    const r = (p: string) => ix.node(`route:${p}`);
    ok("path() → class view, with the method it answers", has(ix, "route:/api/auth/login/", "accounts/views.py::LoginView", "routes", "exact") && r("/api/auth/login/")?.meta?.methods === "POST");
    ok("…and → the handler method", has(ix, "route:/api/auth/login/", "accounts/views.py::LoginView.post", "routes"));
    ok("@api_view(['GET']) gives the method", r("/api/auth/me/")?.meta?.methods === "GET" && r("/api/auth/me/")?.meta?.name === "me");
    ok("include() + router.register compose the full path", !!r("/api/shop/products/") && !!r("/api/shop/products/{pk}/") && !!r("/api/shop/orders/{pk}/"));
    ok("a ReadOnlyModelViewSet only reads", r("/api/shop/products/")?.meta?.methods === "GET" && r("/api/shop/products/{pk}/")?.meta?.methods === "GET");
    ok("a ModelViewSet does it all", r("/api/shop/orders/")?.meta?.methods === "GET,POST" && r("/api/shop/orders/{pk}/")?.meta?.methods === "DELETE,GET,PATCH,PUT");
    ok("@action adds its own route → that method", r("/api/shop/orders/{pk}/quote/")?.meta?.methods === "POST" && has(ix, "route:/api/shop/orders/{pk}/quote/", "shop/views.py::OrderViewSet.quote", "routes"));
    ok("the Django admin is not listed as our route", !r("/admin/"));

    ok("a test calling code tests it", has(ix, "shop/tests/test_pricing.py::PricingTests.test_discount", "shop/pricing.py::apply_discount", "tests", "exact"));
    ok("a test hitting a URL tests the route and its view", has(ix, "shop/tests/test_api.py::ApiTests.test_products_list", "route:/api/shop/products/", "tests") && has(ix, "shop/tests/test_api.py::ApiTests.test_products_list", "shop/views.py::ProductViewSet", "tests", "likely"));
    ok("reverse('name') reaches the route by name", has(ix, "shop/tests/test_api.py::ApiTests.test_login_by_name", "route:/api/auth/login/", "requests", "exact"));
    ok("test_x.py is paired with x.py by name, weakly", has(ix, "shop/tests/test_pricing.py", "shop/pricing.py", "tests", "name-only"));

    const flow = "flow:fml/flows/checkout.fml#main";
    ok("a flow step is linked to the route it calls", has(ix, flow, "route:/api/auth/login/", "exercises", "exact") && edge(ix, flow, "route:/api/auth/login/", "exercises")?.via === "login POST");
    ok("a flow variable in the path lines up with the route parameter", has(ix, flow, "route:/api/shop/orders/{pk}/quote/", "exercises", "exact"));
    ok("the method picks the right route when two share a path", has(ix, flow, "route:/api/shop/orders/", "exercises") && !edge(ix, flow, "route:/api/shop/orders/{pk}/", "exercises"));
    ok("contains edges tie a method to its class and a class to its file", has(ix, "shop/views.py::OrderViewSet", "shop/views.py::OrderViewSet.quote", "contains") && has(ix, "shop/views.py", "shop/views.py::OrderViewSet", "contains"));
    const again = await graphOf("django");
    ok("the graph is deterministic (same nodes and edges on a second build)", JSON.stringify(again.graph.nodes) === JSON.stringify(ix.graph.nodes) && JSON.stringify(again.graph.edges) === JSON.stringify(ix.graph.edges));
  }

  console.log("flutter");
  {
    const ix = await graphOf("flutter");
    ok("package: imports resolve through pubspec's name", has(ix, "lib/data/auth_repository.dart", "lib/core/api_endpoints.dart", "imports"));
    ok("widgets, states and screens are tagged", tags(ix, "lib/screens/login_screen.dart::LoginScreen").includes("widget") && tags(ix, "lib/screens/login_screen.dart::_LoginScreenState").includes("state") && tags(ix, "lib/screens/home_screen.dart::HomeScreen").includes("screen"));
    ok("a State is tied to its widget both ways", has(ix, "lib/screens/login_screen.dart::_LoginScreenState", "lib/screens/login_screen.dart::LoginScreen", "uses") && has(ix, "lib/screens/login_screen.dart::LoginScreen", "lib/screens/login_screen.dart::_LoginScreenState", "uses"));
    ok("an unqualified call to an own method is exact", has(ix, "lib/data/auth_repository.dart::AuthRepositoryImpl.login", "lib/data/auth_repository.dart::AuthRepositoryImpl._tokenOf", "calls", "exact"));
    ok("a call through a typed field is likely", has(ix, "lib/data/product_repository.dart::ProductRepository.all", "lib/data/api_client.dart::ApiClient.get", "calls", "likely"));
    ok("a call on an interface also reaches its implementation", has(ix, "lib/screens/login_screen.dart::_LoginScreenState._submit", "lib/data/auth_repository.dart::AuthRepository.login", "calls", "likely") && has(ix, "lib/screens/login_screen.dart::_LoginScreenState._submit", "lib/data/auth_repository.dart::AuthRepositoryImpl.login", "calls", "likely"));
    ok("a widget built by another is a call", has(ix, "lib/screens/home_screen.dart::HomeScreen.build", "lib/screens/login_screen.dart::PrimaryButton", "calls", "exact"));
    ok("implements is inheritance", has(ix, "lib/data/auth_repository.dart::AuthRepositoryImpl", "lib/data/auth_repository.dart::AuthRepository", "inherits"));
    ok("GoRoute → screen, literal path", has(ix, "screen:/home", "lib/screens/home_screen.dart::HomeScreen", "routes", "exact"));
    ok("GoRoute → screen, constant path", has(ix, "screen:/login", "lib/screens/login_screen.dart::LoginScreen", "routes") && has(ix, "lib/core/api_endpoints.dart::AppRoutes.login", "screen:/login", "uses"));
    ok("a nested GoRoute gets its parent's path", !!ix.node("screen:/home/details/{id}"));
    ok("a route constant names its screen even when the GoRoute spells the path", has(ix, "lib/core/api_endpoints.dart::AppRoutes.home", "screen:/home", "uses"));
    ok("the endpoints the app calls are nodes", has(ix, "lib/data/product_repository.dart::ProductRepository.all", "endpoint:/api/shop/products/", "requests") && has(ix, "lib/data/auth_repository.dart::AuthRepositoryImpl.login", "endpoint:/api/auth/login/", "requests"));
    ok("…with the methods used", ix.node("endpoint:/api/auth/login/")?.meta?.methods === "POST");
    const flow = "flow:fml/flows/login.fml#main";
    ok("a flow step is linked to the endpoint the app calls", has(ix, flow, "endpoint:/api/auth/login/", "exercises", "exact") && has(ix, flow, "endpoint:/api/shop/products/", "exercises"));
    ok("a flow page with route: is linked to the screen", has(ix, flow, "screen:/login", "exercises") && has(ix, flow, "screen:/home", "exercises"));
    ok("a Dart test() is linked to what it calls", ix.graph.edges.some((e) => e.kind === "tests" && e.from.startsWith("test/auth_repository_test.dart::test:") && e.to === "lib/data/auth_repository.dart::AuthRepositoryImpl.login"));
  }

  console.log("typescript");
  {
    const ix = await graphOf("ts");
    ok("relative imports with and without extension, and a tsconfig alias", has(ix, "src/cart.ts", "src/money.ts", "imports") && has(ix, "src/api.ts", "src/cart.ts", "imports") && has(ix, "src/server.ts", "src/api.ts", "imports"));
    ok("an imported function call is exact", has(ix, "src/cart.ts::Cart.total", "src/money.ts::toCents", "calls", "exact"));
    ok("this.x() and super.x()", has(ix, "src/cart.ts::Cart.label", "src/cart.ts::Cart.total", "calls", "exact") && has(ix, "src/cart.ts::GiftCart.label", "src/cart.ts::Cart.label", "calls", "exact"));
    ok("a typed parameter's method is likely, and reaches the override", has(ix, "src/api.ts::checkout", "src/cart.ts::Cart.label", "calls", "likely") && has(ix, "src/api.ts::checkout", "src/cart.ts::GiftCart.label", "calls", "likely"));
    ok("new Class() is a call of the class", has(ix, "src/api.ts::loadCart", "src/cart.ts::Cart", "calls", "exact"));
    ok("a component rendering another", has(ix, "src/CartBadge.tsx::CartBadge", "src/CartBadge.tsx::Badge", "calls", "exact") && tags(ix, "src/CartBadge.tsx::CartBadge").includes("component"));
    ok("server routes → handlers", has(ix, "route:/api/carts/{id}", "src/server.ts::showCart", "routes") && ix.node("route:/api/checkout")?.meta?.methods === "POST");
    ok("a client fetch is linked to the server route it hits", has(ix, "src/api.ts::loadCart", "route:/api/carts/{id}", "requests", "exact") && has(ix, "src/api.ts::checkout", "route:/api/checkout", "requests"));
    ok("the flow is linked to the route", has(ix, "flow:fml/flows/checkout.fml#main", "route:/api/checkout", "exercises", "exact"));
    ok("it() is linked to what it calls", ix.graph.edges.some((e) => e.kind === "tests" && e.from.startsWith("src/cart.test.ts::test:") && e.to === "src/cart.ts::Cart.total"));
  }

  console.log("rust");
  {
    const ix = await graphOf("rust");
    ok("mod and use resolve to files", has(ix, "src/main.rs", "src/config.rs", "imports") && has(ix, "src/store.rs", "src/config.rs", "imports"));
    ok("use super::* in an inline test module does not import the parent file", !edge(ix, "src/store.rs", "src/main.rs", "imports"));
    ok("Type::function() is exact", has(ix, "src/main.rs::main", "src/config.rs::Config.load", "calls", "exact"));
    ok("an imported function and a local one", has(ix, "src/main.rs::main", "src/store.rs::open", "calls", "exact") && has(ix, "src/main.rs::main", "src/main.rs::render", "calls", "exact"));
    ok("self.method() inside an impl", has(ix, "src/store.rs::Store.put", "src/store.rs::Store.remember", "calls", "exact"));
    ok("impl Trait for Type is inheritance", has(ix, "src/store.rs::Store", "src/store.rs::Backend", "inherits"));
    ok("a #[test] is linked to what it calls", has(ix, "src/store.rs::tests.remembers_keys", "src/store.rs::Store.put", "tests"));
    ok("a type in a signature is a use", has(ix, "src/store.rs::open", "src/config.rs::Config", "uses", "exact"));
  }
} finally {
  cleanup();
}
finish();
