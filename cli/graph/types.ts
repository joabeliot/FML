// The code graph's data model. Two layers:
//
//   facts  what one file says on its own (symbols, imports, references,
//          routes, endpoint literals). Extracted with tree-sitter, cached by
//          content hash, so a changed file is the only one parsed again.
//   graph  facts linked across files: nodes and edges with a confidence on
//          every edge that had to be resolved. Rebuilt from facts in memory;
//          never parsed from source.
//
// Resolution in Python/Dart/JS is approximate by nature, so an edge says how
// it was found instead of pretending:
//   exact      syntactically certain (an imported name, self.method, a path)
//   likely     inferred (a typed receiver, an inherited method, a route match
//              with an unknown prefix)
//   name-only  only the name matched (an untyped receiver `x.save()`)

export type Lang = "python" | "dart" | "typescript" | "tsx" | "javascript" | "rust";
export type Confidence = "exact" | "likely" | "name-only";

export type SymbolKind = "class" | "function" | "method" | "const" | "type";

export interface SymbolFact {
  name: string;
  /** Dotted within the file: `UserViewSet.create`. */
  qname: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  /** qname of the enclosing class, for methods. */
  parent?: string;
  /** Base classes / implemented interfaces as written. */
  bases?: string[];
  decorators?: string[];
  isTest?: boolean;
  /** Extra per-language facts (a const's string value, a Dart mixin…). */
  meta?: Record<string, string>;
}

export interface ImportFact {
  /** Module as written: `app.models`, `./x`, `package:app/x.dart`, `crate::a::b`. */
  module: string;
  /** Python relative-import depth (`from ..x import y` is 2). */
  level?: number;
  /** Imported names; absent means the module itself is bound (or, in Dart, everything). */
  names?: { name: string; alias?: string }[];
  /** `import x as alias` / `import * as alias`. */
  alias?: string;
  star?: boolean;
  /** `export … from` / Dart `export` / Dart `part`: names flow through this file. */
  reexport?: boolean;
  line: number;
}

/**
 * A reference from inside a symbol (or the module body when `from` is "").
 * `chain` is the dotted expression: `views.UserViewSet`, `self.save`,
 * `?.login` (unknown receiver), `@AuthRepository.login` (receiver of a known type).
 */
export interface RefFact {
  from: string;
  chain: string;
  call: boolean;
  line: number;
}

export interface RouteFact {
  kind: "path" | "register" | "mount" | "decorator" | "handler" | "app";
  /** URL pattern as written (Django converters, regex, `:id`, …). */
  pattern: string;
  /** The pattern is a constant, not a literal: `AppRoutes.home`. Resolved when linking. */
  patternRef?: string;
  /** Expression naming the handler: `views.login`, `UserViewSet`. */
  target?: string;
  /** `include("app.urls")` — a module. */
  include?: string;
  /** `include(router.urls)` / `include(api_patterns)` — a variable in this file. */
  includeVar?: string;
  /** The list or router variable this entry belongs to (`urlpatterns`, `router`). */
  container?: string;
  methods?: string[];
  name?: string;
  /** qname of the symbol the route was declared in ("" for module level). */
  from: string;
  line: number;
}

/** A URL path literal used as a client call (`dio.get('/api/x/')`, `client.post(...)`). */
export interface HttpFact {
  from: string;
  method?: string;
  path?: string;
  /** Django `reverse("name")`. */
  name?: string;
  /** The path is a constant, not a literal: `ApiEndpoints.login`. Resolved when linking. */
  ref?: string;
  line: number;
}

export interface FileFacts {
  lang: Lang;
  symbols: SymbolFact[];
  imports: ImportFact[];
  refs: RefFact[];
  routes: RouteFact[];
  http: HttpFact[];
  isTest: boolean;
  /** Parse errors tree-sitter recovered from (the file is still indexed). */
  parseErrors?: boolean;
}

export type NodeKind = "file" | "class" | "function" | "method" | "const" | "type" | "route" | "flow";

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  /** Repo-relative path ("" for routes that span files). */
  file: string;
  line?: number;
  endLine?: number;
  lang?: Lang | "fml";
  /** model, serializer, view, widget, test, component, cubit, app-route… */
  tags?: string[];
  meta?: Record<string, string>;
}

export type EdgeKind =
  | "contains"
  | "imports"
  | "calls"
  | "uses"
  | "inherits"
  | "tests"
  | "routes"
  | "requests"
  | "exercises";

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  conf: Confidence;
  line?: number;
  /** For `exercises`: the flow step; for `routes`: the HTTP method. */
  via?: string;
}

export interface FileEntry {
  hash: string;
  size: number;
  mtimeMs: number;
}

export interface Graph {
  version: number;
  fmlVersion: string;
  builtAt: string;
  buildMs: number;
  /** Every source file the graph was built from, for the freshness check. */
  files: Record<string, FileEntry>;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export const GRAPH_VERSION = 1;
export const CONF_WEIGHT: Record<Confidence, number> = { exact: 1, likely: 0.7, "name-only": 0.35 };
