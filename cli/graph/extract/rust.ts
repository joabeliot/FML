// Rust facts: fns, structs, enums, traits, impl methods, `use` trees, calls
// (including the ones hidden inside macro token trees), axum/actix routes.

import type { Node } from "../parser.ts";
import type { FileFacts, ImportFact, RouteFact, SymbolFact } from "../types.ts";
import { HTTP_VERBS, RefSink, addHttp, emptyFacts, endLine, isTestPath, line } from "./common.ts";

const CORE = new Set([
  "String", "Vec", "Option", "Result", "Box", "Self", "Rc", "Arc", "HashMap", "HashSet", "BTreeMap", "BTreeSet", "PathBuf", "Path",
  "Ok", "Err", "Some", "None", "Cow", "RefCell", "Cell", "Mutex", "RwLock", "Pin", "Send", "Sync", "Sized", "Clone", "Copy", "Debug",
  "Default", "Display", "From", "Into", "Iterator", "ToString", "Fn", "FnMut", "FnOnce", "T", "E", "K", "V", "Duration", "Value",
]);

function rustString(n: Node | null | undefined): string | undefined {
  if (!n) return undefined;
  if (n.type === "string_literal" || n.type === "raw_string_literal") {
    const m = /^b?r?#*"([\s\S]*)"#*$/.exec(n.text);
    return m ? (m[1] ?? "") : undefined;
  }
  // format!("{}/v1/x", base)
  if (n.type === "macro_invocation" && n.childForFieldName("macro")?.text === "format") {
    const s = n.descendantsOfType("string_literal")[0];
    const v = rustString(s);
    return v === undefined ? undefined : v.replace(/\{[^}]*\}/g, "{}");
  }
  if (n.type === "reference_expression") return rustString(n.namedChildren[n.namedChildCount - 1]);
  return undefined;
}

function typeHead(n: Node | null | undefined): string | undefined {
  if (!n) return undefined;
  const ids = n.type === "type_identifier" ? [n] : n.descendantsOfType("type_identifier");
  for (const id of ids) if (id && !CORE.has(id.text)) return id.text;
  return undefined;
}

export function extractRust(root: Node, path: string): FileFacts {
  const facts = emptyFacts("rust", isTestPath(path, "rust"));
  const sink = new RefSink();

  // ── use trees
  const flatten = (n: Node, prefix: string[], out: ImportFact[], ln: number): void => {
    switch (n.type) {
      case "identifier":
      case "scoped_identifier":
      case "crate":
      case "self":
      case "super": {
        const parts = [...prefix, ...n.text.split("::").map((s) => s.trim())];
        const name = parts.pop() ?? "";
        if (name === "self") {
          const m = parts.pop() ?? "";
          out.push({ module: parts.join("::"), names: [{ name: m }], line: ln });
        } else out.push({ module: parts.join("::"), names: [{ name }], line: ln });
        return;
      }
      case "use_as_clause": {
        const p = n.childForFieldName("path");
        const alias = n.childForFieldName("alias")?.text ?? "";
        const parts = [...prefix, ...(p?.text.split("::").map((s) => s.trim()) ?? [])];
        const name = parts.pop() ?? "";
        out.push({ module: parts.join("::"), names: [{ name, alias }], line: ln });
        return;
      }
      case "use_wildcard": {
        const p = n.namedChildren[0];
        out.push({ module: [...prefix, ...(p?.text.split("::").map((s) => s.trim()) ?? [])].join("::"), star: true, line: ln });
        return;
      }
      case "scoped_use_list": {
        const p = n.childForFieldName("path");
        const list = n.childForFieldName("list");
        const next = [...prefix, ...(p?.text.split("::").map((s) => s.trim()) ?? [])];
        for (const c of list?.namedChildren ?? []) if (c) flatten(c, next, out, ln);
        return;
      }
      case "use_list":
        for (const c of n.namedChildren) if (c) flatten(c, prefix, out, ln);
        return;
      default:
        return;
    }
  };

  interface Ctx {
    from: string;
    cls?: string;
    mod: string;
    types: Map<string, string>;
    test: boolean;
  }

  const attrsBefore = (n: Node): string[] => {
    const out: string[] = [];
    for (let p = n.previousNamedSibling; p; p = p.previousNamedSibling) {
      if (p.type === "attribute_item") out.unshift(p.text.replace(/\s+/g, " ").slice(0, 160));
      else if (p.type !== "line_comment" && p.type !== "block_comment") break;
    }
    return out;
  };

  const scoped = (text: string): string[] => text.split("::").map((s) => s.trim().replace(/<.*$/, "")).filter(Boolean);

  const emitPathCall = (parts: string[], ctx: Ctx, ln: number, call: boolean): void => {
    if (parts.length === 0) return;
    if (parts[0] === "Self") parts = ["self", ...parts.slice(1)];
    if (parts.length === 1 && CORE.has(parts[0] ?? "")) return;
    sink.add(ctx.from, parts.join("."), call, ln);
  };

  const tokenTree = (tt: Node, ctx: Ctx): void => {
    const cs = tt.namedChildren.filter((c): c is Node => !!c);
    const all = tt.children.filter((c): c is Node => !!c);
    for (let i = 0; i < all.length; i++) {
      const c = all[i];
      if (!c) continue;
      if (c.type === "token_tree") {
        if (c.text.startsWith("(")) {
          // walk back: ident (:: ident)*
          const parts: string[] = [];
          let k = i - 1;
          while (k >= 0) {
            const p = all[k];
            if (!p || (p.type !== "identifier" && p.type !== "type_identifier" && p.type !== "self" && p.type !== "crate")) break;
            parts.unshift(p.text);
            if (all[k - 1]?.text === "::") k -= 2;
            else {
              k--;
              break;
            }
          }
          const before = k >= 0 ? all[k]?.text : undefined;
          if (parts.length > 0) {
            if (before === ".") {
              const recv = all[k - 1];
              sink.add(ctx.from, recv?.type === "self" ? `self.${parts[0]}` : `?.${parts[0]}`, true, line(c));
            } else emitPathCall(parts, ctx, line(c), true);
          }
        }
        tokenTree(c, ctx);
      }
    }
    void cs;
  };

  const handleCall = (n: Node, ctx: Ctx): void => {
    let fn = n.childForFieldName("function");
    if (fn?.type === "generic_function") fn = fn.childForFieldName("function");
    const argsNode = n.childForFieldName("arguments");
    const as = (argsNode?.namedChildren ?? []).filter((c): c is Node => !!c);
    const ln = line(n);
    if (fn?.type === "identifier") emitPathCall([fn.text], ctx, ln, true);
    else if (fn?.type === "scoped_identifier") emitPathCall(scoped(fn.text), ctx, ln, true);
    else if (fn?.type === "field_expression") {
      const value = fn.childForFieldName("value");
      const field = fn.childForFieldName("field")?.text ?? "";
      if (value?.type === "self") sink.add(ctx.from, `self.${field}`, true, ln);
      else if (value?.type === "identifier" && ctx.types.has(value.text)) sink.add(ctx.from, `@${ctx.types.get(value.text)}.${field}`, true, ln);
      else if (value?.type === "field_expression" && value.childForFieldName("value")?.type === "self") {
        const t = ctx.types.get(`self.${value.childForFieldName("field")?.text ?? ""}`);
        sink.add(ctx.from, t ? `@${t}.${field}` : `?.${field}`, true, ln);
      } else {
        if (value) visit(value, ctx);
        sink.add(ctx.from, `?.${field}`, true, ln);
      }
      const first = rustString(as[0]);
      const lower = field.toLowerCase();
      if (field === "route" && first?.startsWith("/") && as[1]) {
        // axum: .route("/x", get(list).post(create))
        const methods: string[] = [];
        let target: string | undefined;
        // get(a).post(b) parses outside-in; walk it inside-out so the first handler written wins
        for (const c of [as[1], ...as[1].descendantsOfType("call_expression")].reverse()) {
          if (!c || c.type !== "call_expression") continue;
          const f = c.childForFieldName("function");
          const nm = (f?.type === "field_expression" ? f.childForFieldName("field")?.text : f?.text.split("::").pop()) ?? "";
          if (!HTTP_VERBS.has(nm)) continue;
          methods.push(nm.toUpperCase());
          const h = c.childForFieldName("arguments")?.namedChildren[0];
          if (h && (h.type === "identifier" || h.type === "scoped_identifier")) target ??= scoped(h.text).join(".");
        }
        const route: RouteFact = { kind: "handler", pattern: first, from: ctx.from, line: ln };
        if (methods.length > 0) route.methods = [...new Set(methods)];
        if (target) route.target = target;
        facts.routes.push(route);
      } else if (first !== undefined && (HTTP_VERBS.has(lower) || lower === "request")) addHttp(facts.http, ctx.from, field, first, ln);
    } else if (fn) visit(fn, ctx);
    for (const a of as) visit(a, ctx);
  };

  const defineFn = (n: Node, ctx: Ctx): void => {
    const name = n.childForFieldName("name")?.text ?? "";
    const attrs = attrsBefore(n);
    const nested = ctx.from !== "" && ctx.from !== ctx.cls;
    let from = ctx.from;
    if (!nested && name) {
      const qname = ctx.cls ? `${ctx.cls}.${name}` : `${ctx.mod}${name}`;
      const sym: SymbolFact = { name, qname, kind: ctx.cls ? "method" : "function", line: line(n), endLine: endLine(n) };
      if (ctx.cls) sym.parent = ctx.cls;
      if (attrs.length > 0) sym.decorators = attrs;
      if (attrs.some((a) => /#\[(\w+::)*(test|rstest|bench)\b/.test(a)) || (facts.isTest && name.startsWith("test"))) sym.isTest = true;
      facts.symbols.push(sym);
      from = qname;
      // actix / rocket: #[get("/x")]
      for (const a of attrs) {
        const m = /#\[(?:\w+::)*(get|post|put|patch|delete|head)\s*\(\s*"([^"]+)"/.exec(a);
        if (m) facts.routes.push({ kind: "decorator", pattern: m[2] ?? "", methods: [(m[1] ?? "").toUpperCase()], target: qname, from: "", line: line(n) });
      }
    }
    const types = new Map(ctx.types);
    const inner: Ctx = { ...ctx, from, types };
    const params = n.childForFieldName("parameters");
    for (const p of params?.namedChildren ?? []) {
      if (p?.type !== "parameter") continue;
      const pat = p.childForFieldName("pattern");
      const t = typeHead(p.childForFieldName("type"));
      if (pat?.type === "identifier" && t) types.set(pat.text, t);
    }
    if (params) visit(params, inner);
    const ret = n.childForFieldName("return_type");
    if (ret) visit(ret, inner);
    const body = n.childForFieldName("body");
    if (body) visit(body, inner);
  };

  function visit(n: Node, ctx: Ctx): void {
    switch (n.type) {
      case "use_declaration": {
        const arg = n.childForFieldName("argument");
        const found: ImportFact[] = [];
        if (arg) flatten(arg, [], found, line(n));
        // Inside an inline `mod x { … }`, `super` is this file's own module.
        const inlineDepth = ctx.mod ? ctx.mod.split(".").length - 1 : 0;
        for (const imp of found) {
          const segs = imp.module.split("::").filter(Boolean);
          let up = 0;
          while (up < inlineDepth && segs[up] === "super") up++;
          if (up > 0) imp.module = ["self", ...segs.slice(up)].join("::");
          else if (inlineDepth > 0 && segs.length === 0 && imp.names?.[0]?.name === "super") continue;
          facts.imports.push(imp);
        }
        return;
      }
      case "mod_item": {
        const name = n.childForFieldName("name")?.text ?? "";
        const body = n.childForFieldName("body");
        if (!body) {
          facts.imports.push({ module: "self", names: [{ name }], line: line(n) });
          return;
        }
        const isTestMod = attrsBefore(n).some((a) => a.includes("cfg(test)")) || name === "tests";
        visit(body, { ...ctx, mod: ctx.from === "" ? `${ctx.mod}${name}.` : ctx.mod, test: ctx.test || isTestMod });
        return;
      }
      case "function_item":
      case "function_signature_item":
        defineFn(n, ctx);
        return;
      case "struct_item":
      case "enum_item":
      case "union_item":
      case "trait_item":
      case "type_item": {
        const name = n.childForFieldName("name")?.text ?? "";
        if (ctx.from !== "" || !name) {
          for (const c of n.namedChildren) if (c) visit(c, ctx);
          return;
        }
        const qname = `${ctx.mod}${name}`;
        const sym: SymbolFact = { name, qname, kind: n.type === "type_item" ? "type" : "class", line: line(n), endLine: endLine(n) };
        if (n.type !== "struct_item") sym.meta = { rust: n.type.replace("_item", "") };
        const attrs = attrsBefore(n);
        if (attrs.length > 0) sym.decorators = attrs;
        facts.symbols.push(sym);
        const types = new Map(ctx.types);
        const body = n.childForFieldName("body");
        if (n.type === "struct_item" && body) {
          for (const f of body.namedChildren) {
            if (f?.type !== "field_declaration") continue;
            const t = typeHead(f.childForFieldName("type"));
            const nm = f.childForFieldName("name")?.text;
            if (nm && t) structFields.set(`${qname}\u0000${nm}`, t);
          }
        }
        const inner: Ctx = { ...ctx, from: qname, cls: qname, types };
        for (const c of n.namedChildren) if (c && c.type !== "type_identifier") visit(c, inner);
        return;
      }
      case "impl_item": {
        const tyNode = n.childForFieldName("type");
        const ty = typeHead(tyNode) ?? tyNode?.text ?? "";
        const trait = typeHead(n.childForFieldName("trait"));
        const qname = `${ctx.mod}${ty}`;
        let sym = facts.symbols.find((s) => s.qname === qname && s.kind === "class");
        if (!sym) {
          sym = { name: ty, qname, kind: "class", line: line(n), endLine: endLine(n), meta: { rust: "impl" } };
          facts.symbols.push(sym);
        }
        if (trait) sym.bases = [...new Set([...(sym.bases ?? []), trait])];
        const types = new Map(ctx.types);
        for (const [k, v] of structFields) {
          const [owner, field] = k.split("\u0000");
          if (owner === qname && field) types.set(`self.${field}`, v);
        }
        const body = n.childForFieldName("body");
        if (body) visit(body, { ...ctx, from: qname, cls: qname, types });
        return;
      }
      case "call_expression":
        handleCall(n, ctx);
        return;
      case "struct_expression": {
        const nm = n.childForFieldName("name");
        if (nm) emitPathCall(scoped(nm.text), ctx, line(n), true);
        const body = n.childForFieldName("body");
        if (body) visit(body, ctx);
        return;
      }
      case "macro_invocation": {
        const tt = n.namedChildren.find((c) => c?.type === "token_tree");
        if (tt) tokenTree(tt, ctx);
        return;
      }
      case "let_declaration": {
        const pat = n.childForFieldName("pattern");
        const value = n.childForFieldName("value");
        let t = typeHead(n.childForFieldName("type"));
        if (!t && value) {
          const v = value.type === "try_expression" || value.type === "await_expression" ? (value.namedChildren[0] ?? value) : value;
          if (v.type === "call_expression") {
            const f = v.childForFieldName("function");
            const parts = f?.type === "scoped_identifier" ? scoped(f.text) : [];
            if (parts.length >= 2 && /^[A-Z]/.test(parts[parts.length - 2] ?? "") && !CORE.has(parts[parts.length - 2] ?? "")) t = parts[parts.length - 2];
          } else if (v.type === "struct_expression") t = typeHead(v.childForFieldName("name"));
        }
        if (pat?.type === "identifier" && t) ctx.types.set(pat.text, t);
        for (const c of n.namedChildren) if (c && c.id !== pat?.id) visit(c, ctx);
        return;
      }
      case "type_identifier":
        if (!CORE.has(n.text)) sink.add(ctx.from, n.text, false, line(n));
        return;
      case "scoped_identifier":
      case "scoped_type_identifier": {
        const parts = scoped(n.text);
        if (parts.length >= 2) emitPathCall(parts, ctx, line(n), false);
        return;
      }
      case "attribute_item":
      case "line_comment":
      case "block_comment":
      case "string_literal":
        return;
      default:
        for (const c of n.namedChildren) if (c) visit(c, ctx);
    }
  }

  const structFields = new Map<string, string>();
  visit(root, { from: "", mod: "", types: new Map(), test: false });
  // #[cfg(test)] mod tests { … }: everything inside is test code.
  for (const s of facts.symbols) if (s.qname.startsWith("tests.") && s.kind === "function" && s.decorators?.some((d) => d.includes("test"))) s.isTest = true;
  facts.refs = sink.refs;
  if (root.hasError) facts.parseErrors = true;
  return facts;
}
