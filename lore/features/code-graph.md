# Code graph (0.2.0, 2026-12-17)

Joab liked code-review-graph (an MCP tool that parses a repo with tree-sitter and answers
"what does this change touch") and wanted that inside FML: "FML makes more sense for this."
Decision (his): build it natively in FML, not wrap the other tool.

What FML adds that the original cannot: **flows are in the graph.** A flow step is linked to
the route it calls, the route to its view, the view to the models. So "which flows cover this
function", "run only the flows this diff touches" and "which routes have no flow" are one hop.

## How it works

Two layers, in `cli/graph/`:

1. **Facts** (`extract/<lang>.ts`, one per language). One file in, plain data out: symbols,
   imports, references, routes, client calls. Nothing here knows about other files, so facts
   are cached by content hash (`facts.json`) and a rebuild re-parses only what changed.
2. **Link** (`link.ts`). All facts in, the graph out: imports resolved to files, references
   resolved to symbols, routes composed, flows matched. Always runs whole; it is fast
   (expresspayapp: 660 files, 8.6k nodes, 32k edges, ~2.3 s cold including parsing).

A reference is a small string the linker interprets: `a.b.c` (a chain from a known name),
`self.x`, `super.x`, `@Type.method` (the receiver's type was inferred), `?.name` (unknown
receiver), `~Model` (a Django model named in a string).

Nodes: `file`, `class`, `function`, `method`, `const`, `type`, `route`, `flow`. Ids are
`<file>::<Qualified.name>`, `route:<path>` (server), `screen:<path>` (app), `endpoint:<path>`
(a URL the code calls that no route in this repo serves), `flow:<file>#<doc>`.
Edges: `contains`, `imports`, `calls`, `uses`, `inherits`, `tests`, `routes`, `requests`,
`exercises` (flow → route/screen/endpoint).

## Confidence

Every edge has one: `exact` (an import, `self.`/`this.`, a same-file name), `likely` (a typed
receiver, an inherited method, a route path that only matches as a tail), `name-only` (only
the method name matched). Queries carry the weakest link along a path and a score that falls
per hop (weights 1 / 0.7 / 0.35). Common method names (`get`, `save`, `post`, `build`…) are
never linked by name alone: that list is `STOP_METHODS` in `link.ts`.

This is syntax, not a type checker. On real repos (2026-12-17), calls + uses edges:

| Repo | exact | likely | name-only |
|---|---|---|---|
| healthchecks (Django, 511 files) | 3263 | 1323 | 998 |
| expresspayapp (Flutter, 660 files) | 14903 | 2164 | 914 |
| stablishEngine (Python, 43 files) | 491 | 34 | 21 |

## Storage: what is committed

| File | Committed | Why |
|---|---|---|
| `fml/graph/MAP.md` | yes | A readable map of the surface: routes → handlers → flows, routes with no flow, screens, outbound endpoints, hubs. No timestamps or counts, sorted, so it only changes when the surface does and reads well in a diff. Useful with no tooling at all (a laptop with just the repo, a review on GitHub). |
| `fml/graph/graph.json`, `facts.json` | no | Megabytes (9 MB + 7 MB on the Flutter app), change on every edit, would conflict on every merge, and rebuild from source in seconds. The build writes `fml/graph/.gitignore` itself. |

JSON, not SQLite: no native module to compile, and the whole graph loads in ~25 ms at the
size we have. Revisit if a repo passes ~50k files.

## Parsers

`web-tree-sitter` **0.25.10 exactly**, with grammars vendored in `grammars/` from
`tree-sitter-wasms@0.1.13` (7.6 MB, committed). Other runtime versions do not load these
files; see `grammars/README.md`. Vendored rather than depended on so an install needs no
network beyond npm and no post-install step.

## What each language understands

- **Python**: Django `path`/`re_path`/`include()` composed across files, DRF `router.register`
  and `@action`, `as_view()`, `@api_view` methods, Flask/FastAPI decorators, `reverse('name')`;
  models, serializers (`Meta.model`), views (`serializer_class`, `queryset`), forms, admin,
  commands; ForeignKey by class or by string; types from annotations, `x = Foo()`,
  `Model.objects.get(...)`, `get_object_or_404`; test client calls, including a URL kept in
  `self.url` or a local (found on healthchecks: route test edges went from 162 to 913).
- **Dart**: classes, mixins, extensions, enums; widgets, `State<T>` tied to its widget, cubits/
  blocs; typed fields and `widget.x`; go_router `GoRoute` (literal or constant path, nested);
  endpoint constants and enum → path `switch`es (`ApiEndpoint.x.fullUrl()`); `test()`/`group()`.
- **TypeScript / JavaScript**: imports, re-exports, `require`, tsconfig path aliases; classes,
  functions, arrow constants, React components and hooks, JSX use; Express/Hono routes, Worker
  `pathname === "/x"` routing, `<Route path>`; `fetch` and axios-style client calls; `describe`/`it`.
- **Rust**: `mod`/`use` trees, structs, traits, `impl` methods, `Type::function()`, calls inside
  macros, axum `.route()`, actix `#[get]`, `#[test]`.

## Honest gaps

- **Dart is the weakest grammar.** 11 of 660 files in expresspayapp parse with errors and are
  indexed only as far as tree-sitter recovered (tagged `parse-errors`, counted in `stats`).
  Dart 3 patterns, records and sealed classes parse in the test; extension types and macros are
  unchecked. No `MaterialApp(routes:)` / `onGenerateRoute`, no auto_route. Riverpod providers
  are plain variables to it.
- **Calls through an unknown receiver are name-only**, and the stop list hides the common ones
  entirely. A call on a value returned from another call is usually untyped. Generic types are
  reduced to their head name. Nothing dynamic (`getattr`, DI containers, signals by string,
  Celery task names) is followed.
- FastAPI `include_router(prefix=…)` and Flask blueprints' `url_prefix` are not composed: those
  routes appear without the prefix (marked "prefix unknown" in MAP.md).
- A URL built from several variables is not followed; only one literal, or one variable set once.
- Rust trait-method calls resolve by name only; no cross-crate workspace resolution.
- A flow whose `base:` is a variable matches a route by path tail (`likely`), so two services
  with the same path in one repo cannot be told apart.
- No watch mode; staleness is checked on each query (cheap), not pushed.

## Tests

`test/graph-extract.test.ts` (facts, per language), `test/graph-link.test.ts` (the linked graph
per fixture, incl. flows), `test/graph-query.test.ts` (queries, incremental build, `changed`
against real git), plus the graph sections of `test/fml-cli.test.ts` and `test/mcp.test.ts`.
Fixtures: `test/fixtures/{django,flutter,ts,rust}`.
