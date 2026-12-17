// Dart / Flutter facts.
//
// tree-sitter-dart's tree is flat where other grammars nest: a call is an
// `identifier` followed by sibling `selector` nodes (`.name`, `(args)`), and a
// function body is the sibling after its signature. So this extractor walks
// each parent's children as a sequence and stitches chains back together.

import type { Node } from "../parser.ts";
import type { FileFacts, ImportFact, RouteFact, SymbolFact } from "../types.ts";
import { HTTP_VERBS, RefSink, addHttp, emptyFacts, endLine, isTestPath, line, urlPathOf } from "./common.ts";

const CORE_TYPES = new Set([
  "String", "int", "double", "bool", "num", "void", "dynamic", "Object", "Null", "Never", "List", "Map", "Set", "Iterable",
  "Future", "Stream", "FutureOr", "Duration", "DateTime", "Function", "Type", "Symbol", "Uri", "Widget", "BuildContext",
  "Key", "State", "StatelessWidget", "StatefulWidget", "Color", "Text", "Container", "Column", "Row", "SizedBox", "Padding",
  "EdgeInsets", "Center", "Expanded", "Scaffold", "Icon", "Icons", "TextStyle", "Colors", "Navigator", "MaterialPageRoute",
  "Exception", "Error", "Record", "T", "E", "K", "V", "Stack", "Align", "Alignment", "BoxDecoration", "BorderRadius",
  "MainAxisAlignment", "CrossAxisAlignment", "MediaQuery", "Theme", "GestureDetector", "InkWell", "Offset", "Size",
]);
const TEST_FUNCS = new Set(["test", "testWidgets", "blocTest", "testGoldens", "patrolTest"]);
const NAV_FUNCS = new Set([
  "go", "push", "pushNamed", "goNamed", "pushReplacement", "pushReplacementNamed", "replace", "replaceNamed",
  "popAndPushNamed", "pushNamedAndRemoveUntil", "restorablePushNamed",
]);
const ROUTE_WRAPPERS = /^(BlocProvider|MultiBlocProvider|Provider|MultiProvider|ChangeNotifierProvider|RepositoryProvider|Builder|MaterialPage|CupertinoPage|CustomTransitionPage|NoTransitionPage|MaterialPageRoute|PopScope|WillPopScope|ProviderScope|Consumer|BlocBuilder|BlocListener|GoRouterState|BuildContext|Key|ValueKey)$/;

/** A Dart string literal's text with interpolations as `{}`; undefined when not a plain literal. */
export function dartString(n: Node | null | undefined): string | undefined {
  if (!n || n.type !== "string_literal") return undefined;
  const m = /^r?("""|'''|"|')([\s\S]*)\1$/.exec(n.text);
  if (!m) return undefined;
  return (m[2] ?? "").replace(/\$\{[^}]*\}|\$[A-Za-z_]\w*/g, "{}");
}

const isUpper = (s: string): boolean => /^_?[A-Z]/.test(s);

export function extractDart(root: Node, path: string): FileFacts {
  const facts = emptyFacts("dart", isTestPath(path, "dart"));
  const sink = new RefSink();
  const prefixes = new Set<string>();

  interface Ctx {
    from: string;
    cls?: string;
    types: Map<string, string>;
    /** Enclosing GoRoute paths, outermost first (a literal, or `@Const.ref`). */
    routePrefix: string[];
    group: string;
    /** In a State<T>: the field types of the widget T (`widget.repo.load()`). */
    widget?: Map<string, string>;
  }
  const fieldTypes = new Map<string, Map<string, string>>();

  const typeRef = (n: Node, ctx: Ctx): void => {
    const t = n.text;
    if (!CORE_TYPES.has(t)) sink.add(ctx.from, t, false, line(n));
  };

  // ── directives
  for (const c of root.namedChildren) {
    if (!c) continue;
    if (c.type === "import_or_export") {
      const isExport = c.descendantsOfType("library_export").length > 0;
      const uri = dartString(c.descendantsOfType("string_literal")[0]);
      if (uri === undefined) continue;
      const imp: ImportFact = { module: uri, line: line(c) };
      if (isExport) imp.reexport = true;
      const spec = c.descendantsOfType("import_specification")[0];
      if (spec) {
        for (const k of spec.namedChildren) {
          if (k?.type === "identifier") {
            imp.alias = k.text;
            prefixes.add(k.text);
          }
        }
      }
      for (const comb of c.descendantsOfType("combinator")) {
        if (!comb || !comb.text.startsWith("show")) continue;
        imp.names = [...(imp.names ?? []), ...comb.namedChildren.filter((k): k is Node => !!k && k.type === "identifier").map((k) => ({ name: k.text }))];
      }
      facts.imports.push(imp);
    } else if (c.type === "part_directive" || c.type === "part_of_directive") {
      const uri = dartString(c.descendantsOfType("string_literal")[0]);
      if (uri !== undefined) facts.imports.push({ module: uri, line: line(c), reexport: true });
    }
  }

  const firstArg = (argPart: Node): Node | undefined => {
    const args = argPart.type === "arguments" ? argPart : argPart.namedChildren.find((k) => k?.type === "arguments");
    const a = args?.namedChildren.find((k) => k?.type === "argument");
    return a?.namedChildren[0] ?? undefined;
  };
  const positionalArgs = (argPart: Node): Node[] => {
    const args = argPart.type === "arguments" ? argPart : argPart.namedChildren.find((k) => k?.type === "arguments");
    return (args?.namedChildren ?? []).filter((k): k is Node => !!k && k.type === "argument");
  };
  const namedArg = (argPart: Node, name: string): Node | undefined => {
    const args = argPart.type === "arguments" ? argPart : argPart.namedChildren.find((k) => k?.type === "arguments");
    for (const a of args?.namedChildren ?? []) {
      if (a?.type !== "named_argument") continue;
      const label = a.namedChildren.find((k) => k?.type === "label");
      if (label?.namedChildren[0]?.text === name) return a;
    }
    return undefined;
  };
  /** `Const.member` written as an argument's value. */
  const constChain = (holder: Node | undefined): string | undefined => {
    if (!holder) return undefined;
    const kids = holder.namedChildren.filter((k): k is Node => !!k && k.type !== "label");
    const head = kids[0];
    if (!head || head.type !== "identifier") return undefined;
    const parts = [head.text];
    for (const k of kids.slice(1)) {
      const sel = k.type === "selector" ? k.namedChildren[0] : undefined;
      const id = sel && sel.type.endsWith("assignable_selector") ? sel.namedChildren.find((x) => x?.type === "identifier") : undefined;
      // `ApiEndpoint.login.fullUrl()` — the constant is the part before the call
      if (!id) break;
      parts.push(id.text);
    }
    if (prefixes.has(parts[0] ?? "")) parts.shift();
    if (parts.length < 2) return undefined;
    return parts.slice(0, 2).join(".");
  };

  /** The screen a GoRoute builder returns: prefer *Screen/*Page/*View, skip providers. */
  const builtWidget = (n: Node): string | undefined => {
    const names: string[] = [];
    const walk = (x: Node): void => {
      if (x.type === "type_identifier" && (x.parent?.type === "const_object_expression" || x.parent?.type === "new_expression")) names.push(x.text);
      else if (x.type === "identifier" && isUpper(x.text)) {
        const next = x.nextNamedSibling;
        if (next?.type === "selector" && next.namedChildren[0]?.type === "argument_part") names.push(x.text);
      }
      for (const c of x.namedChildren) if (c) walk(c);
    };
    walk(n);
    const real = names.filter((x) => !ROUTE_WRAPPERS.test(x) && !CORE_TYPES.has(x));
    return real.find((x) => /(Screen|Page|View)$/.test(x)) ?? real[0];
  };

  const emitCall = (parts: string[], mode: "pure" | "typed" | "unknown", argPart: Node, ctx: Ctx): Ctx => {
    if (mode === "pure" && parts.length > 1 && prefixes.has(parts[0] ?? "")) parts = parts.slice(1);
    const head = parts[0] ?? "";
    const last = parts[parts.length - 1] ?? "";
    const ln = line(argPart);
    let inner = ctx;
    if (mode === "typed") {
      if (parts.length === 2) sink.add(ctx.from, parts.join("."), true, ln);
      else if (parts.length > 2) sink.add(ctx.from, `?.${last}`, true, ln);
    } else if (mode === "unknown") {
      if (parts.length >= 2) sink.add(ctx.from, `?.${last}`, true, ln);
    } else if (head === "this" || head === "super") {
      if (parts.length === 2) sink.add(ctx.from, `${head === "this" ? "self" : "super"}.${last}`, true, ln);
      else if (parts.length === 3) {
        const t = ctx.types.get(parts[1] ?? "");
        sink.add(ctx.from, t ? `@${t}.${last}` : `?.${last}`, true, ln);
      } else if (parts.length > 3) sink.add(ctx.from, `?.${last}`, true, ln);
    } else if (isUpper(head)) {
      sink.add(ctx.from, parts.join("."), true, ln);
    } else if (parts.length === 1) {
      sink.add(ctx.from, head, true, ln);
    } else if (head === "widget" && parts.length === 3 && ctx.widget?.has(parts[1] ?? "")) {
      sink.add(ctx.from, `@${ctx.widget.get(parts[1] ?? "")}.${last}`, true, ln);
    } else {
      const t = parts.length === 2 ? ctx.types.get(head) : undefined;
      sink.add(ctx.from, t ? `@${t}.${last}` : `?.${last}`, true, ln);
    }

    // client HTTP calls and navigation
    const lower = last.toLowerCase();
    const pos = positionalArgs(argPart);
    if (parts.length >= 2 && (HTTP_VERBS.has(lower) || lower === "request" || lower === "geturi")) {
      const a0 = pos[0]?.namedChildren[0];
      const lit = dartString(a0);
      const tmpl = a0?.type === "string_literal" ? /^r?["']\$\{([A-Z]\w*\.\w+)[^}]*\}(.*)["']$/s.exec(a0.text) : null;
      if (tmpl && HTTP_VERBS.has(lower)) {
        // '${ApiEndpoint.orders.fullUrl()}$id/' — a constant plus a tail
        const tail = (tmpl[2] ?? "").replace(/\$\{[^}]*\}|\$[A-Za-z_]\w*/g, "{}");
        facts.http.push({ from: ctx.from, method: lower.toUpperCase(), ref: tmpl[1] ?? "", ...(tail ? { path: tail } : {}), line: ln });
      } else if (lit !== undefined) addHttp(facts.http, ctx.from, last, lit, ln);
      else if (HTTP_VERBS.has(lower)) {
        const ref = constChain(pos[0]);
        if (ref && isUpper(ref)) facts.http.push({ from: ctx.from, method: lower.toUpperCase(), ref, line: ln });
      }
    } else if (NAV_FUNCS.has(last)) {
      for (const a of pos.slice(0, 2)) {
        const lit = dartString(a.namedChildren[0]);
        const p = lit === undefined ? undefined : urlPathOf(lit);
        if (p !== undefined) {
          facts.http.push({ from: ctx.from, method: "NAV", path: p, line: ln });
          break;
        }
      }
    }

    // go_router
    if (mode === "pure" && parts.length === 1 && head === "GoRoute") {
      const pathArg = namedArg(argPart, "path");
      const lit = dartString(pathArg?.namedChildren.find((k) => k?.type === "string_literal"));
      const ref = lit === undefined ? constChain(pathArg) : undefined;
      if (lit !== undefined || ref !== undefined) {
        const route: RouteFact = { kind: "app", pattern: lit ?? "", from: ctx.from, line: ln };
        if (ref !== undefined) route.patternRef = ref;
        if (ctx.routePrefix.length > 0) route.container = ctx.routePrefix.join("|");
        const nm = dartString(namedArg(argPart, "name")?.namedChildren.find((k) => k?.type === "string_literal"));
        if (nm) route.name = nm;
        const builder = namedArg(argPart, "builder") ?? namedArg(argPart, "pageBuilder");
        const target = builder ? builtWidget(builder) : undefined;
        if (target) route.target = target;
        facts.routes.push(route);
        inner = { ...ctx, routePrefix: [...ctx.routePrefix, lit ?? `@${ref ?? ""}`] };
      }
    }

    // test('…', () { … }) becomes a test symbol; everything inside belongs to it.
    if (facts.isTest && mode === "pure" && parts.length === 1) {
      const lit = dartString(firstArg(argPart));
      if (head === "group" && lit !== undefined) inner = { ...inner, group: ctx.group ? `${ctx.group} › ${lit}` : lit };
      else if (TEST_FUNCS.has(head) && lit !== undefined) {
        const name = (ctx.group ? `${ctx.group} › ${lit}` : lit).slice(0, 120);
        const qname = `test:${name}@${ln}`;
        facts.symbols.push({ name, qname, kind: "function", line: ln, endLine: endLine(argPart), isTest: true });
        inner = { ...inner, from: qname };
      }
    }
    return inner;
  };

  const emitRef = (parts: string[], mode: "pure" | "typed" | "unknown", at: Node, parent: Node, ctx: Ctx): void => {
    if (mode === "unknown" || parts.length === 0) return;
    if (mode === "typed") {
      if (parts.length === 2) sink.add(ctx.from, parts.join("."), false, line(at));
      return;
    }
    if (parts.length > 1 && prefixes.has(parts[0] ?? "")) parts = parts.slice(1);
    const head = parts[0] ?? "";
    if (head === "this" || head === "super") return;
    if (isUpper(head)) {
      if (!(parts.length === 1 && CORE_TYPES.has(head))) sink.add(ctx.from, parts.slice(0, 3).join("."), false, line(at));
    } else if (parts.length === 1) {
      // A tear-off: `onTap: _submit`, `map(toDto)`.
      if (parent.type === "argument" || parent.type === "named_argument") sink.add(ctx.from, head, false, line(at));
    } else if (parts.length === 2) {
      const t = ctx.types.get(head);
      if (t) sink.add(ctx.from, `@${t}.${parts[1]}`, false, line(at));
    }
  };

  const singleTypeArg = (argPart: Node): string | undefined => {
    const ta = argPart.namedChildren.find((k) => k?.type === "type_arguments");
    if (!ta) return undefined;
    const ids = ta.namedChildren.filter((k): k is Node => !!k && k.type === "type_identifier");
    return ids.length === 1 && ta.namedChildCount === 1 ? ids[0]?.text : undefined;
  };

  const DECL_PARENTS = new Set(["static_final_declaration", "initialized_identifier", "constructor_param", "field_initializer", "label", "combinator", "annotation", "enum_constant", "type_parameter", "super_formal_parameter"]);

  function visitSeq(parent: Node, ctx: Ctx): void {
    const cs = parent.children;
    let declSeen = false;
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      if (!c) continue;
      switch (c.type) {
        case "identifier":
        case "this":
        case "super": {
          if (c.type === "identifier") {
            if (parent.fieldNameForChild(i) === "name") break;
            if (DECL_PARENTS.has(parent.type) && !declSeen) {
              declSeen = true;
              break;
            }
          }
          let parts: string[] = [c.type === "identifier" ? c.text : c.type];
          let mode: "pure" | "typed" | "unknown" = "pure";
          let pending = true;
          let j = i + 1;
          for (; j < cs.length; j++) {
            const sel = cs[j];
            if (!sel || (sel.type !== "selector" && sel.type !== "cascade_section")) break;
            if (sel.type === "cascade_section") {
              // x..a()..b = 1 — calls on the same receiver; treat each as its own short chain.
              visitSeq(sel, ctx);
              continue;
            }
            const inner = sel.namedChildren[0];
            if (!inner) continue; // `!`
            if (inner.type.endsWith("assignable_selector")) {
              const id = inner.namedChildren.find((x) => x?.type === "identifier");
              if (id) {
                if (mode === "unknown") parts = ["?", id.text];
                else parts.push(id.text);
                pending = true;
              } else {
                for (const k of inner.namedChildren) if (k) visitNode(k, ctx);
                if (pending) emitRef(parts, mode, c, parent, ctx);
                parts = ["?"];
                mode = "unknown";
                pending = false;
              }
            } else if (inner.type === "argument_part") {
              const innerCtx = emitCall(parts, mode, inner, ctx);
              const t = singleTypeArg(inner);
              for (const k of inner.namedChildren) if (k) visitNode(k, innerCtx);
              if (t && !CORE_TYPES.has(t)) {
                parts = [`@${t}`];
                mode = "typed";
              } else if (mode === "pure" && parts.length === 1 && isUpper(parts[0] ?? "")) {
                // Foo(...) builds a Foo: Foo().bar() is a call on Foo.
                parts = [`@${parts[0]}`];
                mode = "typed";
              } else {
                parts = ["?"];
                mode = "unknown";
              }
              pending = false;
            } else visitNode(inner, ctx);
          }
          if (pending) emitRef(parts, mode, c, parent, ctx);
          i = j - 1;
          break;
        }
        case "type_identifier":
          typeRef(c, ctx);
          break;
        case "const_object_expression":
        case "new_expression": {
          const ty = c.namedChildren.find((k) => k?.type === "type_identifier");
          const args = c.namedChildren.find((k) => k?.type === "arguments");
          let innerCtx = ctx;
          if (ty && args) innerCtx = emitCall([ty.text], "pure", args, ctx);
          else if (ty) typeRef(ty, ctx);
          for (const k of c.namedChildren) if (k && k.id !== ty?.id) visitNode(k, innerCtx);
          break;
        }
        case "label":
        case "comment":
        case "documentation_comment":
        case "annotation":
          break;
        default:
          visitNode(c, ctx);
      }
    }
  }

  function visitNode(n: Node, ctx: Ctx): void {
    if (n.childCount === 0) return;
    if (n.type === "string_literal") {
      for (const c of n.namedChildren) if (c?.type === "template_substitution") visitSeq(c, ctx);
      return;
    }
    if (n.type === "switch_statement" || n.type === "switch_expression") switchConsts(n);
    if (n.type === "formal_parameter" || n.type === "initialized_variable_definition" || n.type === "declaration") noteTypes(n, ctx.types);
    visitSeq(n, ctx);
  }

  /**
   * An enum mapped to paths in a switch — `case ApiEndpoint.login: return '/auth/login/';`
   * or `ApiEndpoint.login => '/auth/login/'` — makes each `Enum.member` a path constant.
   */
  function switchConsts(sw: Node): void {
    let pending: { owner: string; name: string; at: Node }[] = [];
    for (const c of sw.descendantsOfType(["switch_statement_case", "switch_expression_case"])) {
      if (!c) continue;
      for (const q of c.descendantsOfType("qualified")) {
        if (!q || q.parent?.type !== "constant_pattern") continue;
        const owner = q.namedChildren[0];
        const nm = q.namedChildren[1];
        if (owner?.type === "type_identifier" && nm?.type === "identifier") pending.push({ owner: owner.text, name: nm.text, at: c });
      }
      const lit = c.descendantsOfType("string_literal").map((x) => dartString(x)).find((x) => x !== undefined && urlPathOf(x) !== undefined);
      const hasBody = c.namedChildren.some((k) => k && k.type !== "constant_pattern" && k.type !== "case_builtin" && k.type !== "comment");
      if (lit !== undefined) {
        const p = urlPathOf(lit) ?? "";
        for (const e of pending) {
          const qname = `${e.owner}.${e.name}`;
          if (!facts.symbols.some((x) => x.qname === qname)) facts.symbols.push({ name: e.name, qname, kind: "const", parent: e.owner, line: line(e.at), endLine: endLine(e.at), meta: { path: p } });
        }
      }
      if (hasBody) pending = [];
    }
  }

  /** `Foo x`, `final Foo x = …`, `final x = Foo(…)` → x is a Foo. */
  function noteTypes(n: Node, types: Map<string, string>): void {
    const kids = n.namedChildren.filter((k): k is Node => !!k);
    const ty = kids.find((k) => k.type === "type_identifier" || k.type === "nullable_type");
    const tyName = ty ? (ty.type === "type_identifier" ? ty.text : (ty.descendantsOfType("type_identifier")[0]?.text ?? "")) : "";
    const names: string[] = [];
    const direct = n.childForFieldName("name");
    if (direct?.type === "identifier") names.push(direct.text);
    for (const list of kids) {
      if (list.type === "initialized_identifier_list" || list.type === "static_final_declaration_list") {
        for (const d of list.namedChildren) {
          const id = d?.namedChildren[0];
          if (id?.type === "identifier") names.push(id.text);
        }
      }
    }
    if (tyName && !CORE_TYPES.has(tyName)) {
      for (const nm of names) types.set(nm, tyName);
      return;
    }
    // inferred from a constructor call
    const value = n.childForFieldName("value");
    if (direct && value?.type === "identifier" && isUpper(value.text) && value.nextNamedSibling?.type === "selector") types.set(direct.text, value.text);
  }

  const annotationsBefore = (cs: (Node | null)[], i: number): string[] => {
    const out: string[] = [];
    for (let k = i - 1; k >= 0; k--) {
      const p = cs[k];
      if (!p) continue;
      if (p.type === "annotation") out.unshift(p.text.replace(/\s+/g, " ").slice(0, 120));
      else if (p.type !== "comment" && p.type !== "documentation_comment") break;
    }
    return out;
  };

  const signatureName = (sig: Node): { name: string; ctor: boolean } | undefined => {
    const inner = sig.type === "method_signature" ? (sig.namedChildren.find((k) => k && k.type.endsWith("_signature")) ?? sig) : sig;
    if (inner.type === "constructor_signature" || inner.type === "factory_constructor_signature" || inner.type === "constant_constructor_signature" || inner.type === "redirecting_factory_constructor_signature") return { name: "", ctor: true };
    if (inner.type === "operator_signature") return undefined;
    const nm = inner.childForFieldName("name") ?? inner.namedChildren.find((k) => k?.type === "identifier");
    return nm ? { name: nm.text, ctor: false } : undefined;
  };

  /** A URL-looking string constant becomes a symbol so `Api.login` / `AppRoutes.home` can be followed. */
  const pathConsts = (decl: Node, cls: string | undefined): void => {
    for (const d of decl.descendantsOfType("static_final_declaration")) {
      if (!d) continue;
      const id = d.namedChildren[0];
      const lit = dartString(d.namedChildren[1]);
      if (id?.type !== "identifier" || lit === undefined || d.namedChildCount !== 2) continue;
      const p = urlPathOf(lit);
      if (p === undefined) continue;
      const sym: SymbolFact = { name: id.text, qname: cls ? `${cls}.${id.text}` : id.text, kind: "const", line: line(d), endLine: endLine(d), meta: { path: p } };
      if (cls) sym.parent = cls;
      facts.symbols.push(sym);
    }
  };

  const classLike = (n: Node, decorators: string[]): void => {
    const nameNode = n.childForFieldName("name") ?? n.namedChildren.find((k) => k?.type === "identifier");
    const name = nameNode?.text ?? (n.type === "extension_declaration" ? `extension@${line(n)}` : "");
    if (!name) return;
    const sym: SymbolFact = { name, qname: name, kind: "class", line: line(n), endLine: endLine(n) };
    const bases: string[] = [];
    const meta: Record<string, string> = {};
    const sup = n.childForFieldName("superclass");
    if (sup) {
      const first = sup.namedChildren[0];
      if (first?.type === "type_identifier") {
        bases.push(first.text);
        const targ = sup.namedChildren[1];
        if (targ?.type === "type_arguments") {
          const inner = targ.descendantsOfType("type_identifier")[0];
          if (inner) meta.typeArg = inner.text;
        }
      }
      for (const m of sup.descendantsOfType("mixins")) for (const t of m?.namedChildren ?? []) if (t?.type === "type_identifier") bases.push(t.text);
    }
    for (const part of n.namedChildren) {
      if (!part) continue;
      if (part.type === "interfaces" || part.type === "mixins") for (const t of part.namedChildren) if (t?.type === "type_identifier") bases.push(t.text);
      if (n.type === "mixin_declaration" && part.type === "type_identifier") bases.push(part.text);
      if (n.type === "extension_declaration" && part.type === "type_identifier") meta.on = part.text;
    }
    if (n.type !== "class_definition") meta.dart = n.type.replace(/_(declaration|definition)$/, "");
    if (bases.length > 0) sym.bases = [...new Set(bases)];
    if (decorators.length > 0) sym.decorators = decorators;
    if (Object.keys(meta).length > 0) sym.meta = meta;
    facts.symbols.push(sym);

    const types = new Map<string, string>();
    fieldTypes.set(name, types);
    const widget = meta.typeArg ? fieldTypes.get(meta.typeArg) : undefined;
    const ctx: Ctx = { from: name, cls: name, types, routePrefix: [], group: "", ...(widget ? { widget } : {}) };
    for (const part of n.namedChildren) {
      if (!part || part.type.endsWith("_body")) continue;
      if (part.id !== nameNode?.id) visitNode(part, ctx);
    }
    const body = n.childForFieldName("body") ?? n.namedChildren.find((k) => k && k.type.endsWith("_body"));
    if (!body) return;
    const cs = body.children;
    for (const m of cs) if (m?.type === "declaration") noteTypes(m, types);
    for (let i = 0; i < cs.length; i++) {
      const m = cs[i];
      if (!m || !m.isNamed) continue;
      if (m.type === "declaration") {
        pathConsts(m, name);
        const sig = m.namedChildren.find((k) => k && k.type.endsWith("_signature"));
        const sn = sig ? signatureName(sig) : undefined;
        if (sig && sn && !sn.ctor) {
          // abstract method: a symbol with no body
          facts.symbols.push({ name: sn.name, qname: `${name}.${sn.name}`, kind: "method", parent: name, line: line(m), endLine: endLine(m) });
          visitNode(m, { ...ctx, from: `${name}.${sn.name}`, types: new Map(types) });
        } else visitNode(m, ctx);
      } else if (m.type === "method_signature") {
        const sn = signatureName(m);
        let bodyNode: Node | undefined;
        const next = cs[i + 1];
        if (next?.type === "function_body") {
          bodyNode = next;
          i++;
        }
        let from = name;
        if (sn && !sn.ctor) {
          from = `${name}.${sn.name}`;
          const decs = annotationsBefore(cs, bodyNode ? i - 1 : i);
          const s: SymbolFact = { name: sn.name, qname: from, kind: "method", parent: name, line: line(m), endLine: endLine(bodyNode ?? m) };
          if (decs.length > 0) s.decorators = decs;
          facts.symbols.push(s);
        }
        const mctx: Ctx = { ...ctx, from, types: new Map(types) };
        visitNode(m, mctx);
        if (bodyNode) visitNode(bodyNode, mctx);
      } else if (m.type !== "annotation" && m.type !== "comment" && m.type !== "documentation_comment") visitNode(m, ctx);
    }
  };

  // ── top level
  const top = root.children;
  const topTypes = new Map<string, string>();
  for (let i = 0; i < top.length; i++) {
    const c = top[i];
    if (!c || !c.isNamed) continue;
    switch (c.type) {
      case "import_or_export":
      case "part_directive":
      case "part_of_directive":
      case "library_name":
      case "comment":
      case "documentation_comment":
      case "annotation":
        break;
      case "class_definition":
      case "mixin_declaration":
      case "enum_declaration":
      case "extension_declaration":
      case "extension_type_declaration":
        classLike(c, annotationsBefore(top, i));
        break;
      case "function_signature":
      case "getter_signature":
      case "setter_signature": {
        const nm = c.childForFieldName("name")?.text ?? "";
        let bodyNode: Node | undefined;
        const next = top[i + 1];
        if (next?.type === "function_body") {
          bodyNode = next;
          i++;
        }
        if (nm) facts.symbols.push({ name: nm, qname: nm, kind: "function", line: line(c), endLine: endLine(bodyNode ?? c) });
        const ctx: Ctx = { from: nm, types: new Map(topTypes), routePrefix: [], group: "" };
        visitNode(c, ctx);
        if (bodyNode) visitNode(bodyNode, ctx);
        break;
      }
      default: {
        // top-level variables and constants
        pathConsts(c, undefined);
        const ctx: Ctx = { from: "", types: topTypes, routePrefix: [], group: "" };
        if (c.type === "type_identifier") typeRef(c, ctx);
        else visitNode(c, ctx);
      }
    }
  }

  facts.refs = sink.refs;
  if (root.hasError) facts.parseErrors = true;
  return facts;
}
