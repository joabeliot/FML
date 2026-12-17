// Python facts: classes, functions, methods, imports, references, plus what
// Django / DRF / Flask / FastAPI say about routes.

import type { Node } from "../parser.ts";
import type { FileFacts, ImportFact, RouteFact, SymbolFact } from "../types.ts";
import { HTTP_VERBS, RefSink, addHttp, emptyFacts, endLine, isTestPath, line } from "./common.ts";

const URL_FUNCS = new Set(["path", "re_path", "url"]);
const RELATION_FIELDS = new Set(["ForeignKey", "OneToOneField", "ManyToManyField"]);
const ORM_ONE = new Set(["get", "create", "first", "last", "earliest", "latest"]);
const TYPING_NOISE = new Set(["Optional", "List", "Dict", "Union", "Type", "Sequence", "Iterable", "Set", "Tuple", "Any", "Annotated", "Callable", "typing", "t"]);

/** The text of a plain or f-string, interpolations replaced by `{}`. */
function stringValue(n: Node | null | undefined): string | undefined {
  if (!n || n.type !== "string") return undefined;
  let out = "";
  let sawContent = false;
  for (const c of n.children) {
    if (!c) continue;
    if (c.type === "string_content") {
      out += c.text;
      sawContent = true;
    } else if (c.type === "interpolation") {
      out += "{}";
      sawContent = true;
    }
  }
  if (!sawContent) {
    // Older grammar shape: the whole literal is one token.
    const m = /^[A-Za-z]{0,3}("""|'''|"|')([\s\S]*)\1$/.exec(n.text);
    return m ? (m[2] ?? "") : "";
  }
  return out;
}

interface Chain {
  parts: string[];
  /** false when the chain passes through a call result or a subscript. */
  pure: boolean;
}

function chainOf(n: Node | null): Chain {
  if (!n) return { parts: [], pure: false };
  if (n.type === "identifier") return { parts: [n.text], pure: true };
  if (n.type === "attribute") {
    const obj = chainOf(n.childForFieldName("object"));
    const attr = n.childForFieldName("attribute")?.text ?? "";
    return { parts: [...obj.parts, attr], pure: obj.pure };
  }
  if (n.type === "call") {
    const fn = n.childForFieldName("function");
    if (fn?.type === "identifier" && fn.text === "super") return { parts: ["super"], pure: true };
    return { parts: [], pure: false };
  }
  return { parts: [], pure: false };
}

function positional(args: Node | null): Node[] {
  if (!args) return [];
  return args.namedChildren.filter((c): c is Node => !!c && c.type !== "keyword_argument" && c.type !== "comment");
}

function keyword(args: Node | null, name: string): Node | undefined {
  if (!args) return undefined;
  for (const c of args.namedChildren) {
    if (c?.type === "keyword_argument" && c.childForFieldName("name")?.text === name) return c.childForFieldName("value") ?? undefined;
  }
  return undefined;
}

function stringList(n: Node | undefined): string[] | undefined {
  if (!n) return undefined;
  const out: string[] = [];
  for (const s of n.descendantsOfType("string")) {
    const v = stringValue(s);
    if (v) out.push(v.toUpperCase());
  }
  return out.length > 0 ? out : undefined;
}

export function extractPython(root: Node, path: string): FileFacts {
  const facts = emptyFacts("python", isTestPath(path, "python"));
  const sink = new RefSink();
  /** Names that mean something file-wide: imports and top-level definitions. */
  const known = new Set<string>();

  // ── imports (anywhere in the file: Django code imports inside functions to dodge cycles)
  for (const n of root.descendantsOfType(["import_statement", "import_from_statement"])) {
    if (!n) continue;
    if (n.type === "import_statement") {
      for (const c of n.namedChildren) {
        if (!c) continue;
        if (c.type === "dotted_name") {
          facts.imports.push({ module: c.text, line: line(n) });
          known.add(c.text.split(".")[0] ?? c.text);
        } else if (c.type === "aliased_import") {
          const mod = c.childForFieldName("name")?.text ?? "";
          const alias = c.childForFieldName("alias")?.text ?? "";
          facts.imports.push({ module: mod, alias, line: line(n) });
          known.add(alias);
        }
      }
      continue;
    }
    const modNode = n.childForFieldName("module_name");
    let module = "";
    let level = 0;
    if (modNode?.type === "relative_import") {
      for (const c of modNode.children) {
        if (c?.type === "import_prefix") level = c.text.length;
        else if (c?.type === "dotted_name") module = c.text;
      }
    } else if (modNode) module = modNode.text;
    const imp: ImportFact = { module, line: line(n), names: [] };
    if (level > 0) imp.level = level;
    for (const c of n.namedChildren) {
      if (!c || c.id === modNode?.id) continue;
      if (c.type === "wildcard_import") imp.star = true;
      else if (c.type === "dotted_name") {
        imp.names!.push({ name: c.text });
        known.add(c.text);
      } else if (c.type === "aliased_import") {
        const name = c.childForFieldName("name")?.text ?? "";
        const alias = c.childForFieldName("alias")?.text ?? "";
        imp.names!.push({ name, alias });
        known.add(alias);
      }
    }
    facts.imports.push(imp);
  }

  const hasStar = facts.imports.some((i) => i.star);

  // ── top-level names
  for (const c of root.namedChildren) {
    if (!c) continue;
    const def = c.type === "decorated_definition" ? c.childForFieldName("definition") : c;
    if (def && (def.type === "function_definition" || def.type === "class_definition")) {
      const nm = def.childForFieldName("name")?.text;
      if (nm) known.add(nm);
    } else if (c.type === "expression_statement") {
      const a = c.namedChildren[0];
      if (a?.type === "assignment") {
        const left = a.childForFieldName("left");
        if (left?.type === "identifier") known.add(left.text);
      }
    }
  }

  // ── URLs kept in a variable: `self.url = f"/api/checks/{code}/pause"` in setUp, then
  //    `self.client.post(self.url)` in each test. `Class|self.url` or `|name` → the literal;
  //    a name given two different URLs is dropped (we could not say which one a call means).
  const urlVars = new Map<string, string | null>();
  for (const a of root.descendantsOfType("assignment")) {
    if (!a) continue;
    const left = a.childForFieldName("left");
    const value = stringValue(a.childForFieldName("right"));
    if (!left || value === undefined || !/^(\{\})?\//.test(value) || /\s/.test(value)) continue;
    let key: string | undefined;
    if (left.type === "identifier") key = `|${left.text}`;
    else if (left.type === "attribute" && left.childForFieldName("object")?.text === "self") {
      let cls = "";
      for (let p = a.parent; p; p = p.parent) {
        if (p.type === "class_definition") {
          cls = p.childForFieldName("name")?.text ?? "";
          break;
        }
      }
      key = `${cls}|${left.text}`;
    }
    if (!key) continue;
    const had = urlVars.get(key);
    urlVars.set(key, had === undefined || had === value ? value : null);
  }
  const urlOf = (n: Node | undefined, cls: string | undefined): string | undefined => {
    if (!n) return undefined;
    if (n.type === "identifier") return urlVars.get(`|${n.text}`) ?? undefined;
    if (n.type === "attribute" && n.childForFieldName("object")?.text === "self") return urlVars.get(`${cls ?? ""}|${n.text}`) ?? undefined;
    return undefined;
  };

  const typeFrom = (text: string): string | undefined => {
    for (const tok of text.match(/[A-Za-z_][\w.]*/g) ?? []) {
      const head = tok.split(".")[0] ?? tok;
      if (TYPING_NOISE.has(head)) continue;
      if (known.has(head)) return tok;
    }
    return undefined;
  };

  interface Ctx {
    from: string;
    cls?: string;
    /** variable (or `self.x`) → type expression */
    types: Map<string, string>;
  }

  const containerOf = (n: Node): string => {
    for (let p = n.parent; p; p = p.parent) {
      if (p.type === "assignment" || p.type === "augmented_assignment") {
        const left = p.childForFieldName("left");
        if (left) return left.text;
      }
      if (p.type === "function_definition" || p.type === "class_definition") break;
    }
    return "urlpatterns";
  };

  const routeTarget = (n: Node): string | undefined => {
    if (n.type === "identifier" || n.type === "attribute") {
      const ch = chainOf(n);
      return ch.pure ? ch.parts.join(".") : undefined;
    }
    if (n.type === "call") {
      const fn = n.childForFieldName("function");
      // Foo.as_view(...), csrf_exempt(Foo.as_view()), login_required(view)
      if (fn?.type === "attribute" && fn.childForFieldName("attribute")?.text === "as_view") {
        const ch = chainOf(fn.childForFieldName("object"));
        return ch.pure ? ch.parts.join(".") : undefined;
      }
      const first = positional(n.childForFieldName("arguments"))[0];
      return first ? routeTarget(first) : undefined;
    }
    return undefined;
  };

  const handleCall = (n: Node, ctx: Ctx): void => {
    const fn = n.childForFieldName("function");
    const args = n.childForFieldName("arguments");
    const pos = positional(args);
    let callee = "";
    if (fn?.type === "identifier") {
      callee = fn.text;
      // An unbound bare name is a builtin, a local or a parameter — nothing to link.
      if (callee !== "super" && (known.has(callee) || hasStar)) sink.add(ctx.from, callee, true, line(n));
    } else if (fn?.type === "attribute") {
      callee = fn.childForFieldName("attribute")?.text ?? "";
      const objNode = fn.childForFieldName("object");
      const obj = chainOf(objNode);
      const head = obj.parts[0] ?? "";
      if (obj.pure && obj.parts.length > 0) {
        if (head === "self" || head === "cls") {
          if (obj.parts.length === 1) sink.add(ctx.from, `self.${callee}`, true, line(n));
          else {
            const t = obj.parts.length === 2 ? ctx.types.get(`self.${obj.parts[1]}`) : undefined;
            sink.add(ctx.from, t ? `@${t}.${callee}` : `?.${callee}`, true, line(n));
          }
        } else if (head === "super") sink.add(ctx.from, `super.${callee}`, true, line(n));
        else if (ctx.types.has(head) && obj.parts.length === 1) sink.add(ctx.from, `@${ctx.types.get(head)}.${callee}`, true, line(n));
        else if (known.has(head)) sink.add(ctx.from, [...obj.parts, callee].join("."), true, line(n));
        else sink.add(ctx.from, `?.${callee}`, true, line(n));
      } else {
        if (objNode) visit(objNode, ctx);
        sink.add(ctx.from, `?.${callee}`, true, line(n));
      }
    } else if (fn) visit(fn, ctx);

    // Django URL conf: path("x/", view) / path("x/", include(...))
    const first = stringValue(pos[0]);
    if (URL_FUNCS.has(callee) && first !== undefined && pos.length >= 2 && pos[1]) {
      const second = pos[1];
      const route: RouteFact = { kind: "path", pattern: first, from: ctx.from, line: line(n), container: containerOf(n) };
      const nameKw = stringValue(keyword(args, "name"));
      if (nameKw) route.name = nameKw;
      const secondFn = second.type === "call" ? second.childForFieldName("function") : null;
      if (secondFn && (secondFn.text === "include" || secondFn.text.endsWith(".include"))) {
        let inc: Node | undefined = positional(second.childForFieldName("arguments"))[0];
        if (inc && (inc.type === "tuple" || inc.type === "list")) inc = inc.namedChildren[0] ?? undefined;
        const mod = stringValue(inc);
        if (mod !== undefined) route.include = mod;
        else if (inc) route.includeVar = inc.text;
      } else {
        const t = routeTarget(second);
        if (t) route.target = t;
      }
      if (route.include !== undefined || route.includeVar !== undefined || route.target !== undefined) facts.routes.push(route);
    } else if (callee === "register" && fn?.type === "attribute" && first !== undefined && pos[1]) {
      // DRF: router.register(r"users", UserViewSet, basename="user")
      const t = routeTarget(pos[1]);
      const owner = chainOf(fn.childForFieldName("object"));
      if (t && owner.pure) {
        const route: RouteFact = { kind: "register", pattern: first, target: t, container: owner.parts.join("."), from: ctx.from, line: line(n) };
        const base = stringValue(keyword(args, "basename")) ?? stringValue(keyword(args, "base_name"));
        if (base) route.name = base;
        facts.routes.push(route);
      }
    } else if (callee === "reverse" || callee === "reverse_lazy") {
      if (first) facts.http.push({ from: ctx.from, name: first, line: line(n) });
    } else if (RELATION_FIELDS.has(callee) && first !== undefined) {
      if (first !== "self") sink.add(ctx.from, `~${first.split(".").pop() ?? first}`, false, line(n));
    } else if (first !== undefined && fn?.type === "attribute") {
      addHttp(facts.http, ctx.from, callee, first, line(n));
    } else if (fn?.type === "attribute" && HTTP_VERBS.has(callee)) {
      const viaVar = urlOf(pos[0], ctx.cls);
      if (viaVar !== undefined) addHttp(facts.http, ctx.from, callee, viaVar, line(n));
    }
    if (RELATION_FIELDS.has(callee)) {
      const to = stringValue(keyword(args, "to"));
      if (to) sink.add(ctx.from, `~${to.split(".").pop() ?? to}`, false, line(n));
    }
    if (args) for (const a of args.namedChildren) if (a) visit(a, ctx);
  };

  const decoratorRoute = (dec: Node, target: string, from: string): void => {
    const expr = dec.namedChildren[0];
    if (!expr || expr.type !== "call") return;
    const fn = expr.childForFieldName("function");
    if (fn?.type !== "attribute") return;
    const attr = fn.childForFieldName("attribute")?.text ?? "";
    const verb = HTTP_VERBS.has(attr);
    if (!verb && attr !== "route" && attr !== "api_route" && attr !== "websocket") return;
    const args = expr.childForFieldName("arguments");
    const pattern = stringValue(positional(args)[0]);
    if (pattern === undefined || (pattern !== "" && !pattern.startsWith("/"))) return;
    const route: RouteFact = { kind: "decorator", pattern, target, container: fn.childForFieldName("object")?.text ?? "", from, line: line(dec) };
    const methods = verb ? [attr.toUpperCase()] : stringList(keyword(args, "methods"));
    if (methods) route.methods = methods;
    facts.routes.push(route);
  };

  const defineFunction = (n: Node, ctx: Ctx, decorators: Node[]): void => {
    const name = n.childForFieldName("name")?.text ?? "";
    const insideFunction = ctx.from !== "" && ctx.from !== ctx.cls;
    const types = new Map(ctx.types);
    const params = n.childForFieldName("parameters");
    if (params) {
      for (const p of params.namedChildren) {
        if (!p) continue;
        if (p.type === "typed_parameter" || p.type === "typed_default_parameter") {
          const id = p.type === "typed_parameter" ? p.namedChildren[0] : p.childForFieldName("name");
          const ty = p.childForFieldName("type");
          const t = ty ? typeFrom(ty.text) : undefined;
          if (id && t) types.set(id.text, t);
          if (ty) visit(ty, ctx);
        }
      }
    }
    let from = ctx.from;
    if (!insideFunction) {
      const qname = ctx.cls ? `${ctx.cls}.${name}` : name;
      const sym: SymbolFact = { name, qname, kind: ctx.cls ? "method" : "function", line: line(decorators[0] ?? n), endLine: endLine(n) };
      if (ctx.cls) sym.parent = ctx.cls;
      if (decorators.length > 0) sym.decorators = decorators.map((d) => d.text.replace(/\s+/g, " ").slice(0, 160));
      const clsName = ctx.cls?.split(".").pop() ?? "";
      if (name.startsWith("test") && (facts.isTest || clsName.startsWith("Test") || clsName.endsWith("Tests") || clsName.endsWith("TestCase"))) sym.isTest = true;
      facts.symbols.push(sym);
      from = qname;
      for (const d of decorators) decoratorRoute(d, qname, ctx.from);
    }
    const inner: Ctx = { from, types, ...(insideFunction || !ctx.cls ? {} : { cls: ctx.cls }) };
    for (const d of decorators) for (const c of d.namedChildren) if (c) visit(c, { ...inner, from: ctx.from === "" ? from : ctx.from });
    const body = n.childForFieldName("body");
    if (body) visit(body, inner);
    const ret = n.childForFieldName("return_type");
    if (ret) visit(ret, inner);
  };

  const defineClass = (n: Node, ctx: Ctx, decorators: Node[]): void => {
    const name = n.childForFieldName("name")?.text ?? "";
    const insideFunction = ctx.from !== "" && ctx.from !== ctx.cls;
    const body = n.childForFieldName("body");
    const supers = n.childForFieldName("superclasses");
    // `class Meta:` / nested config: part of the outer class, not a symbol of its own.
    if (insideFunction || (ctx.cls && (name === "Meta" || name === "Config"))) {
      if (supers) visit(supers, ctx);
      if (body) visit(body, ctx);
      return;
    }
    const qname = ctx.cls ? `${ctx.cls}.${name}` : name;
    const bases = supers ? positional(supers).map((b) => b.text.replace(/\s+/g, "")) : [];
    const sym: SymbolFact = { name, qname, kind: "class", line: line(decorators[0] ?? n), endLine: endLine(n) };
    if (bases.length > 0) sym.bases = bases;
    if (decorators.length > 0) sym.decorators = decorators.map((d) => d.text.replace(/\s+/g, " ").slice(0, 160));
    if (facts.isTest && (name.startsWith("Test") || name.endsWith("Tests") || name.endsWith("TestCase") || name.endsWith("Test"))) sym.isTest = true;
    if (ctx.cls) sym.parent = ctx.cls;
    facts.symbols.push(sym);
    const types = new Map<string, string>();
    const inner: Ctx = { from: qname, cls: qname, types };
    if (supers) visit(supers, inner);
    for (const d of decorators) for (const c of d.namedChildren) if (c) visit(c, inner);
    if (body) {
      // Field types: `self.repo = Repo()`, `self.repo: Repo = …`, `repo: Repo` at class level.
      for (const a of body.descendantsOfType("assignment")) {
        if (!a) continue;
        const left = a.childForFieldName("left");
        if (!left) continue;
        let key: string | undefined;
        if (left.type === "attribute" && left.childForFieldName("object")?.text === "self") key = `self.${left.childForFieldName("attribute")?.text ?? ""}`;
        else if (left.type === "identifier" && a.parent?.parent?.id === body.id) key = `self.${left.text}`;
        if (!key) continue;
        const ann = a.childForFieldName("type");
        const right = a.childForFieldName("right");
        let t = ann ? typeFrom(ann.text) : undefined;
        if (!t && right?.type === "call") {
          const ch = chainOf(right.childForFieldName("function"));
          const last = ch.parts[ch.parts.length - 1] ?? "";
          if (ch.pure && known.has(ch.parts[0] ?? "") && /^[A-Z]/.test(last)) t = ch.parts.join(".");
        }
        if (t) types.set(key, t);
      }
      visit(body, inner);
    }
  };

  function visit(n: Node, ctx: Ctx): void {
    switch (n.type) {
      case "decorated_definition": {
        const def = n.childForFieldName("definition");
        const decs = n.namedChildren.filter((c): c is Node => !!c && c.type === "decorator");
        if (def?.type === "class_definition") defineClass(def, ctx, decs);
        else if (def?.type === "function_definition") defineFunction(def, ctx, decs);
        return;
      }
      case "class_definition":
        defineClass(n, ctx, []);
        return;
      case "function_definition":
        defineFunction(n, ctx, []);
        return;
      case "call":
        handleCall(n, ctx);
        return;
      case "attribute": {
        const ch = chainOf(n);
        if (ch.pure && known.has(ch.parts[0] ?? "")) sink.add(ctx.from, ch.parts.join("."), false, line(n));
        else {
          const obj = n.childForFieldName("object");
          if (obj) visit(obj, ctx);
        }
        return;
      }
      case "identifier":
        if (known.has(n.text)) sink.add(ctx.from, n.text, false, line(n));
        return;
      case "keyword_argument": {
        const v = n.childForFieldName("value");
        if (v) visit(v, ctx);
        return;
      }
      case "import_statement":
      case "import_from_statement":
      case "comment":
        return;
      case "string":
        for (const c of n.namedChildren) if (c?.type === "interpolation") visit(c, ctx);
        return;
      case "assignment":
      case "augmented_assignment": {
        const left = n.childForFieldName("left");
        const right = n.childForFieldName("right");
        const ann = n.childForFieldName("type");
        if (ann) visit(ann, ctx);
        if (left && left.type !== "identifier") visit(left, ctx);
        if (right) {
          // x = Foo(...) → x is a Foo for the rest of this function
          if (left?.type === "identifier" && right.type === "call") {
            const ch = chainOf(right.childForFieldName("function"));
            const last = ch.parts[ch.parts.length - 1] ?? "";
            if (ch.pure && known.has(ch.parts[0] ?? "") && /^[A-Z]/.test(last)) ctx.types.set(left.text, ch.parts.join("."));
            // user = User.objects.get(...) / get_object_or_404(User, ...)
            const mgr = ch.parts.indexOf("objects");
            if (ch.pure && mgr >= 1 && known.has(ch.parts[0] ?? "") && ORM_ONE.has(last)) ctx.types.set(left.text, ch.parts.slice(0, mgr).join("."));
            if (last === "get_object_or_404") {
              const model = chainOf(positional(right.childForFieldName("arguments"))[0] ?? null);
              if (model.pure && known.has(model.parts[0] ?? "")) ctx.types.set(left.text, model.parts.join("."));
            }
          }
          // urlpatterns = router.urls / urlpatterns += router.urls
          if (ctx.from === "" && left) {
            for (const a of [right, ...right.descendantsOfType("attribute")]) {
              if (!a || a.type !== "attribute" || a.childForFieldName("attribute")?.text !== "urls") continue;
              if (a.parent?.type === "argument_list") continue;
              facts.routes.push({ kind: "mount", pattern: "", includeVar: a.text, container: left.text, from: "", line: line(a) });
            }
          }
          visit(right, ctx);
        }
        return;
      }
      default:
        for (const c of n.namedChildren) if (c) visit(c, ctx);
    }
  }

  visit(root, { from: "", types: new Map() });
  facts.refs = sink.refs;
  if (root.hasError) facts.parseErrors = true;
  return facts;
}
