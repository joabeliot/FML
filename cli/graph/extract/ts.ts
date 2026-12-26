// TypeScript / TSX / JavaScript facts: functions, classes, components, imports,
// references, Express/Hono-style server routes and client HTTP calls.

import type { Node } from "../parser.ts";
import type { FileFacts, ImportFact, Lang, RouteFact, SymbolFact } from "../types.ts";
import { HTTP_GENERIC, HTTP_VERBS, RefSink, addHttp, emptyFacts, endLine, isTestPath, line, urlPathOf } from "./common.ts";

const TEST_FUNCS = new Set(["it", "test", "describe"]);
const FUNC_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
const SERVER_OBJECTS = /^(app|router|server|routes?|api|v\d+|[a-z]\w*(Router|App|Routes))$/;

/** A string or template literal's text, `${…}` replaced by `{}`. */
export function jsString(n: Node | null | undefined): string | undefined {
  if (!n) return undefined;
  if (n.type === "string") {
    const t = n.text;
    return t.length >= 2 ? t.slice(1, -1) : "";
  }
  if (n.type === "template_string") return n.text.slice(1, -1).replace(/\$\{[^}]*\}/g, "{}");
  return undefined;
}

interface Chain {
  parts: string[];
  pure: boolean;
}

function chainOf(n: Node | null): Chain {
  if (!n) return { parts: [], pure: false };
  if (n.type === "identifier" || n.type === "type_identifier" || n.type === "property_identifier") return { parts: [n.text], pure: true };
  if (n.type === "this" || n.type === "super") return { parts: [n.type], pure: true };
  if (n.type === "member_expression" || n.type === "nested_identifier" || n.type === "nested_type_identifier") {
    const obj = chainOf(n.childForFieldName("object") ?? n.namedChildren[0] ?? null);
    const prop = (n.childForFieldName("property") ?? n.namedChildren[n.namedChildCount - 1])?.text ?? "";
    return { parts: [...obj.parts, prop], pure: obj.pure };
  }
  if (n.type === "non_null_expression" || n.type === "parenthesized_expression" || n.type === "as_expression" || n.type === "await_expression") return chainOf(n.namedChildren[0] ?? null);
  return { parts: [], pure: false };
}

export function extractTs(root: Node, path: string, lang: Lang): FileFacts {
  const facts = emptyFacts(lang, isTestPath(path, lang));
  const sink = new RefSink();
  const known = new Set<string>();

  // ── imports and re-exports
  const addImport = (imp: ImportFact): void => {
    facts.imports.push(imp);
    if (imp.alias) known.add(imp.alias);
    for (const nm of imp.names ?? []) known.add(nm.alias ?? nm.name);
  };
  for (const n of root.descendantsOfType(["import_statement", "export_statement"])) {
    if (!n) continue;
    const src = jsString(n.childForFieldName("source"));
    if (src === undefined) continue;
    const imp: ImportFact = { module: src, line: line(n) };
    if (n.type === "export_statement") {
      imp.reexport = true;
      const clause = n.namedChildren.find((c) => c?.type === "export_clause");
      if (clause) {
        imp.names = [];
        for (const s of clause.namedChildren) {
          if (s?.type !== "export_specifier") continue;
          const name = s.childForFieldName("name")?.text ?? "";
          const alias = s.childForFieldName("alias")?.text;
          imp.names.push(alias ? { name, alias } : { name });
        }
      } else imp.star = true;
      facts.imports.push(imp);
      continue;
    }
    const clause = n.namedChildren.find((c) => c?.type === "import_clause");
    if (clause) {
      const names: { name: string; alias?: string }[] = [];
      for (const c of clause.namedChildren) {
        if (!c) continue;
        if (c.type === "identifier") names.push({ name: "default", alias: c.text });
        else if (c.type === "namespace_import") imp.alias = c.namedChildren[0]?.text ?? "";
        else if (c.type === "named_imports") {
          for (const s of c.namedChildren) {
            if (s?.type !== "import_specifier") continue;
            const name = s.childForFieldName("name")?.text ?? "";
            const alias = s.childForFieldName("alias")?.text;
            names.push(alias ? { name, alias } : { name });
          }
        }
      }
      if (names.length > 0) imp.names = names;
    }
    addImport(imp);
  }

  // ── top-level names
  const declNames = (n: Node): void => {
    const d = n.type === "export_statement" ? (n.childForFieldName("declaration") ?? n.namedChildren.find((c) => c && c.type.endsWith("_declaration"))) : n;
    if (!d) return;
    if (d.type === "lexical_declaration" || d.type === "variable_declaration") {
      for (const v of d.namedChildren) {
        const nm = v?.type === "variable_declarator" ? v.childForFieldName("name") : null;
        if (nm?.type === "identifier") known.add(nm.text);
      }
    } else {
      const nm = d.childForFieldName("name");
      if (nm) known.add(nm.text);
    }
  };
  for (const c of root.namedChildren) if (c) declNames(c);

  interface Ctx {
    from: string;
    cls?: string;
    types: Map<string, string>;
    group: string;
  }

  const typeName = (ann: Node | null | undefined): string | undefined => {
    if (!ann) return undefined;
    const ids = ann.type === "type_identifier" ? [ann] : ann.descendantsOfType("type_identifier");
    for (const id of ids) if (id && known.has(id.text)) return id.text;
    return undefined;
  };

  const args = (call: Node): Node[] => (call.childForFieldName("arguments")?.namedChildren ?? []).filter((c): c is Node => !!c && c.type !== "comment");

  const handleCall = (n: Node, ctx: Ctx): void => {
    const fn0 = n.childForFieldName(n.type === "new_expression" ? "constructor" : "function");
    const fn = fn0?.type === "non_null_expression" || fn0?.type === "parenthesized_expression" ? (fn0.namedChildren[0] ?? fn0) : fn0;
    const as = args(n);
    const ln = line(n);
    let callee = "";
    let inner = ctx;
    if (fn && (fn.type === "identifier" || fn.type === "type_identifier")) {
      callee = fn.text;
      if (known.has(callee)) sink.add(ctx.from, callee, true, ln);
      // require("./x")
      if (callee === "require" && as[0]) {
        const src = jsString(as[0]);
        if (src !== undefined) {
          const imp: ImportFact = { module: src, line: ln };
          const decl = n.parent?.type === "variable_declarator" ? n.parent.childForFieldName("name") : null;
          if (decl?.type === "identifier") imp.alias = decl.text;
          else if (decl?.type === "object_pattern") imp.names = decl.namedChildren.filter((k): k is Node => !!k).map((k) => ({ name: (k.childForFieldName("key") ?? k).text }));
          addImport(imp);
        }
      }
    } else if (fn?.type === "member_expression") {
      callee = fn.childForFieldName("property")?.text ?? "";
      const objNode = fn.childForFieldName("object");
      const obj = chainOf(objNode);
      const head = obj.parts[0] ?? "";
      if (obj.pure && obj.parts.length > 0) {
        if (head === "this") {
          if (obj.parts.length === 1) sink.add(ctx.from, `self.${callee}`, true, ln);
          else {
            const t = obj.parts.length === 2 ? ctx.types.get(`this.${obj.parts[1]}`) : undefined;
            sink.add(ctx.from, t ? `@${t}.${callee}` : `?.${callee}`, true, ln);
          }
        } else if (head === "super") sink.add(ctx.from, `super.${callee}`, true, ln);
        else if (ctx.types.has(head) && obj.parts.length === 1) sink.add(ctx.from, `@${ctx.types.get(head)}.${callee}`, true, ln);
        else if (known.has(head)) sink.add(ctx.from, [...obj.parts, callee].join("."), true, ln);
        else sink.add(ctx.from, `?.${callee}`, true, ln);
      } else {
        if (objNode) visit(objNode, ctx);
        sink.add(ctx.from, `?.${callee}`, true, ln);
      }

      // server route vs client call
      const first = jsString(as[0]);
      const lower = callee.toLowerCase();
      if (first !== undefined && (HTTP_VERBS.has(lower) || lower === "all") && n.type === "call_expression") {
        const handler = as.length >= 2 ? as[as.length - 1] : undefined;
        const inline = !!handler && FUNC_VALUES.has(handler.type);
        const named = !!handler && (handler.type === "identifier" || handler.type === "member_expression") && SERVER_OBJECTS.test(obj.parts[obj.parts.length - 1] ?? "");
        if (first.startsWith("/") && (inline || named)) {
          const route: RouteFact = { kind: "handler", pattern: first, from: ctx.from, line: ln, container: obj.parts.join(".") };
          if (lower !== "all") route.methods = [lower.toUpperCase()];
          if (named && handler) route.target = chainOf(handler).parts.join(".");
          facts.routes.push(route);
        } else addHttp(facts.http, ctx.from, callee, first, ln);
      } else if (first !== undefined && HTTP_GENERIC.has(lower)) addHttp(facts.http, ctx.from, callee, first, ln);
    } else if (fn) visit(fn, ctx);

    // fetch("/x", { method: "POST" })
    if (fn?.type === "identifier" && (callee === "fetch" || callee === "$fetch") && as[0]) {
      const first = jsString(as[0]);
      const p = first === undefined ? undefined : urlPathOf(first);
      if (p !== undefined) {
        const m = /method\s*:\s*["'`]([A-Za-z]+)["'`]/.exec(as[1]?.text ?? "");
        facts.http.push({ from: ctx.from, ...(m ? { method: (m[1] ?? "").toUpperCase() } : {}), path: p, line: ln });
      }
    }

    // describe/it/test("…", () => { … }) in a test file: a test symbol
    if (facts.isTest && fn) {
      const base = chainOf(fn).parts[0] ?? "";
      const lit = jsString(as[0]);
      if (TEST_FUNCS.has(base) && lit !== undefined) {
        if (base === "describe") inner = { ...ctx, group: ctx.group ? `${ctx.group} › ${lit}` : lit };
        else {
          const name = (ctx.group ? `${ctx.group} › ${lit}` : lit).slice(0, 120);
          const qname = `test:${name}@${ln}`;
          facts.symbols.push({ name, qname, kind: "function", line: ln, endLine: endLine(n), isTest: true });
          inner = { ...ctx, from: qname };
        }
      }
    }
    const typeArgs = n.childForFieldName("type_arguments");
    if (typeArgs) visit(typeArgs, ctx);
    for (const a of as) visit(a, inner);
  };

  const paramTypes = (params: Node | null, types: Map<string, string>, cls: Map<string, string> | undefined, ctx: Ctx): void => {
    if (!params) return;
    for (const p of params.namedChildren) {
      if (!p) continue;
      const pat = p.childForFieldName("pattern") ?? p.childForFieldName("name");
      const ann = p.childForFieldName("type");
      const t = typeName(ann);
      if (pat?.type === "identifier" && t) {
        types.set(pat.text, t);
        // constructor(private repo: Repo) declares this.repo
        if (cls && p.namedChildren.some((k) => k?.type === "accessibility_modifier" || k?.text === "readonly")) cls.set(`this.${pat.text}`, t);
      }
      if (ann) visit(ann, ctx);
      const dflt = p.childForFieldName("value");
      if (dflt) visit(dflt, ctx);
    }
  };

  const defineFunction = (name: string, fnNode: Node, whole: Node, ctx: Ctx, kind: "function" | "method"): void => {
    const nested = ctx.from !== "" && ctx.from !== ctx.cls;
    let from = ctx.from;
    if (!nested && name) {
      const qname = ctx.cls ? `${ctx.cls}.${name}` : name;
      const sym: SymbolFact = { name, qname, kind, line: line(whole), endLine: endLine(whole) };
      if (ctx.cls) sym.parent = ctx.cls;
      if (lang !== "typescript" && /^[A-Z]/.test(name) && kind === "function") sym.meta = { component: "1" };
      if (/^use[A-Z]/.test(name)) sym.meta = { hook: "1" };
      if (facts.isTest && /^test/i.test(name)) sym.isTest = true;
      facts.symbols.push(sym);
      from = qname;
    }
    const types = new Map(ctx.types);
    const inner: Ctx = { ...ctx, from, types };
    paramTypes(fnNode.childForFieldName("parameters"), types, undefined, inner);
    const single = fnNode.childForFieldName("parameter");
    void single;
    const ret = fnNode.childForFieldName("return_type");
    if (ret) visit(ret, inner);
    const body = fnNode.childForFieldName("body");
    if (body) visit(body, inner);
  };

  const defineClass = (n: Node, ctx: Ctx): void => {
    const name = n.childForFieldName("name")?.text ?? "";
    const nested = ctx.from !== "";
    if (nested || !name) {
      for (const c of n.namedChildren) if (c) visit(c, ctx);
      return;
    }
    const sym: SymbolFact = { name, qname: name, kind: "class", line: line(n), endLine: endLine(n) };
    const bases: string[] = [];
    for (const h of n.descendantsOfType(["extends_clause", "implements_clause", "extends_type_clause"])) {
      if (!h || h.parent?.parent?.id !== n.id && h.parent?.id !== n.id) continue;
      for (const v of h.namedChildren) {
        if (!v || v.type === "type_arguments") continue;
        const ch = chainOf(v.type === "generic_type" ? (v.namedChildren[0] ?? null) : v);
        if (ch.pure) bases.push(ch.parts.join("."));
      }
    }
    if (bases.length > 0) sym.bases = bases;
    if (facts.isTest) sym.isTest = false;
    facts.symbols.push(sym);
    const types = new Map<string, string>();
    const inner: Ctx = { from: name, cls: name, types, group: "" };
    const body = n.childForFieldName("body");
    for (const c of n.namedChildren) if (c && c.id !== body?.id && c.type !== "type_identifier" && c.type !== "identifier") visit(c, inner);
    if (!body) return;
    for (const m of body.namedChildren) {
      if (!m) continue;
      if (m.type === "public_field_definition" || m.type === "field_definition" || m.type === "property_signature") {
        const t = typeName(m.childForFieldName("type"));
        const nm = (m.childForFieldName("name") ?? m.childForFieldName("property"))?.text;
        if (nm && t) types.set(`this.${nm}`, t);
        const v = m.childForFieldName("value");
        if (nm && !t && v?.type === "new_expression") {
          const ch = chainOf(v.childForFieldName("constructor"));
          if (ch.pure && known.has(ch.parts[0] ?? "")) types.set(`this.${nm}`, ch.parts.join("."));
        }
      } else if (m.type === "method_definition" && m.childForFieldName("name")?.text === "constructor") {
        paramTypes(m.childForFieldName("parameters"), new Map(), types, inner);
      }
    }
    for (const m of body.namedChildren) {
      if (!m) continue;
      if (m.type === "method_definition" || m.type === "method_signature" || m.type === "abstract_method_signature") {
        const nm = m.childForFieldName("name")?.text ?? "";
        if (nm === "constructor") {
          const mctx: Ctx = { ...inner, types: new Map(types) };
          paramTypes(m.childForFieldName("parameters"), mctx.types, undefined, mctx);
          const b = m.childForFieldName("body");
          if (b) visit(b, mctx);
        } else defineFunction(nm, m, m, inner, "method");
      } else if (m.type === "public_field_definition" || m.type === "field_definition") {
        const v = m.childForFieldName("value");
        const nm = (m.childForFieldName("name") ?? m.childForFieldName("property"))?.text ?? "";
        if (v && FUNC_VALUES.has(v.type) && nm) defineFunction(nm, v, m, inner, "method");
        else {
          const ann = m.childForFieldName("type");
          if (ann) visit(ann, inner);
          if (v) visit(v, inner);
        }
      } else visit(m, inner);
    }
  };

  /** `const Foo = () => …` / `memo(() => …)` / `forwardRef(function …)` */
  const functionValue = (v: Node | null): Node | undefined => {
    if (!v) return undefined;
    if (FUNC_VALUES.has(v.type)) return v;
    if (v.type === "call_expression") {
      for (const a of args(v)) if (FUNC_VALUES.has(a.type)) return a;
    }
    return undefined;
  };

  function visit(n: Node, ctx: Ctx): void {
    switch (n.type) {
      case "import_statement":
      case "comment":
        return;
      case "export_statement": {
        if (n.childForFieldName("source")) return;
        for (const c of n.namedChildren) if (c) visit(c, ctx);
        return;
      }
      case "function_declaration":
      case "generator_function_declaration":
      case "function_signature":
        defineFunction(n.childForFieldName("name")?.text ?? "", n, n, ctx, "function");
        return;
      case "class_declaration":
      case "abstract_class_declaration":
      case "class":
        defineClass(n, ctx);
        return;
      case "interface_declaration":
      case "type_alias_declaration":
      case "enum_declaration": {
        const nm = n.childForFieldName("name")?.text ?? "";
        if (ctx.from === "" && nm) {
          facts.symbols.push({ name: nm, qname: nm, kind: "type", line: line(n), endLine: endLine(n) });
          const inner: Ctx = { ...ctx, from: nm };
          for (const c of n.namedChildren) if (c && c.type !== "type_identifier" && c.type !== "identifier") visit(c, inner);
        } else for (const c of n.namedChildren) if (c) visit(c, ctx);
        return;
      }
      case "variable_declarator": {
        const nameNode = n.childForFieldName("name");
        const value = n.childForFieldName("value");
        const ann = n.childForFieldName("type");
        if (ann) visit(ann, ctx);
        const fnNode = functionValue(value);
        if (ctx.from === "" && nameNode?.type === "identifier" && fnNode) {
          const whole = n.parent?.parent?.type === "export_statement" ? n.parent.parent : (n.parent ?? n);
          if (value && value.id !== fnNode.id) {
            // the wrapper call (memo, forwardRef, …) is a reference too
            const w = value.childForFieldName("function");
            if (w) visit(w, ctx);
          }
          defineFunction(nameNode.text, fnNode, whole, ctx, "function");
          return;
        }
        if (nameNode?.type === "identifier" && value) {
          const t = typeName(ann) ?? (value.type === "new_expression" ? chainOf(value.childForFieldName("constructor")).parts.join(".") : undefined);
          if (t && known.has(t.split(".")[0] ?? "")) ctx.types.set(nameNode.text, t);
          // a URL constant: `const LOGIN = "/auth/login"`
          const lit = jsString(value);
          const p = ctx.from === "" && lit !== undefined ? urlPathOf(lit) : undefined;
          if (p !== undefined) facts.symbols.push({ name: nameNode.text, qname: nameNode.text, kind: "const", line: line(n), endLine: endLine(n), meta: { path: p } });
        }
        if (nameNode && nameNode.type !== "identifier") visit(nameNode, ctx);
        if (value) visit(value, ctx);
        return;
      }
      case "call_expression":
      case "new_expression":
        handleCall(n, ctx);
        return;
      case "member_expression": {
        const ch = chainOf(n);
        if (ch.pure && known.has(ch.parts[0] ?? "")) sink.add(ctx.from, ch.parts.slice(0, 3).join("."), false, line(n));
        else {
          const obj = n.childForFieldName("object");
          if (obj) visit(obj, ctx);
        }
        return;
      }
      case "jsx_opening_element":
      case "jsx_self_closing_element": {
        const nameNode = n.childForFieldName("name");
        const ch = chainOf(nameNode);
        if (ch.pure && known.has(ch.parts[0] ?? "")) sink.add(ctx.from, ch.parts.join("."), true, line(n));
        // <Route path="/x" element={<Foo />} />
        if (ch.parts.join(".") === "Route") {
          let pattern: string | undefined;
          let target: string | undefined;
          for (const a of n.namedChildren) {
            if (a?.type !== "jsx_attribute") continue;
            const key = a.namedChildren[0]?.text;
            const val = a.namedChildren[1];
            if (key === "path") pattern = jsString(val?.type === "jsx_expression" ? val.namedChildren[0] : val);
            else if (key === "element" || key === "component" || key === "Component") {
              const el = val?.descendantsOfType(["jsx_self_closing_element", "jsx_opening_element"])[0];
              target = el ? chainOf(el.childForFieldName("name")).parts.join(".") : chainOf(val?.namedChildren[0] ?? null).parts.join(".");
            }
          }
          if (pattern !== undefined) facts.routes.push({ kind: "app", pattern, ...(target ? { target } : {}), from: ctx.from, line: line(n) });
        }
        for (const a of n.namedChildren) if (a && a.id !== nameNode?.id) visit(a, ctx);
        return;
      }
      case "identifier":
      case "type_identifier":
      case "shorthand_property_identifier":
        if (known.has(n.text)) sink.add(ctx.from, n.text, false, line(n));
        return;
      case "binary_expression": {
        // Worker-style routing: url.pathname === "/health"
        const l = n.childForFieldName("left");
        const r = n.childForFieldName("right");
        const op = n.childForFieldName("operator")?.text ?? "";
        if ((op === "===" || op === "==") && l && r) {
          const [m, s] = l.type === "string" ? [r, l] : [l, r];
          const lit = jsString(s);
          // only a request's own path: `h.path === "/x"` in a test or a table lookup is not routing
          if (!facts.isTest && lit?.startsWith("/") && /^(pathname|path)$|(^|\.)pathname$|(^|\.)(req|request|ctx|c\.req)\.path$/.test(m.text) && urlPathOf(lit) !== undefined) {
            facts.routes.push({ kind: "handler", pattern: lit, from: ctx.from, line: line(n), container: "pathname" });
          }
        }
        for (const c of n.namedChildren) if (c) visit(c, ctx);
        return;
      }
      default:
        for (const c of n.namedChildren) if (c) visit(c, ctx);
    }
  }

  visit(root, { from: "", types: new Map(), group: "" });
  facts.refs = sink.refs;
  if (root.hasError) facts.parseErrors = true;
  if (!facts.isTest) nextAppRoutes(path, root, facts);
  return facts;
}

const NEXT_VERBS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** The URL a file under Next's `app/` serves, or undefined when it is not one.
 *  `app/(app)/batches/[batchId]/page.tsx` → `/batches/:batchId`; a catch-all `[...path]` is one parameter. */
export function nextAppPath(path: string): { url: string; kind: "page" | "route" } | undefined {
  const m = /(?:^|\/)(?:src\/)?app\/(.*?)(page|route)\.(?:tsx|ts|jsx|js|mjs)$/.exec(path);
  if (!m) return undefined;
  const segs: string[] = [];
  for (const seg of (m[1] ?? "").split("/").filter(Boolean)) {
    if (/^\(.*\)$/.test(seg) || seg.startsWith("@")) continue; // route group, parallel slot: not in the URL
    if (seg.startsWith("_")) return undefined; // private folder: never routed
    const rest = /^\[\[?\.\.\.(.+?)\]\]?$/.exec(seg);
    const one = /^\[(.+)\]$/.exec(seg);
    segs.push(rest ? `:${rest[1]}` : one ? `:${one[1]}` : seg);
  }
  return { url: `/${segs.join("/")}`, kind: m[2] as "page" | "route" };
}

/** Next App Router: the folder is the route. `route.ts` exports one function per HTTP method;
 *  `page.tsx` is a screen. */
function nextAppRoutes(path: string, root: Node, facts: FileFacts): void {
  const at = nextAppPath(path);
  if (!at) return;
  if (at.kind === "page") {
    facts.routes.push({ kind: "handler", pattern: at.url, methods: ["GET"], from: "", line: 1, container: "next-page" });
    return;
  }
  for (const n of root.descendantsOfType("export_statement")) {
    if (!n) continue;
    const decl = n.childForFieldName("declaration");
    const names: string[] = [];
    if (decl?.type === "function_declaration") names.push(decl.childForFieldName("name")?.text ?? "");
    else if (decl?.type === "lexical_declaration") for (const d of decl.descendantsOfType("variable_declarator")) names.push(d?.childForFieldName("name")?.text ?? "");
    else for (const spec of n.descendantsOfType("export_specifier")) names.push((spec?.childForFieldName("alias") ?? spec?.childForFieldName("name"))?.text ?? "");
    for (const name of names) {
      if (!NEXT_VERBS.has(name)) continue;
      facts.routes.push({ kind: "handler", pattern: at.url, methods: [name], target: name, from: "", line: n.startPosition.row + 1, container: "next-route" });
    }
  }
}
