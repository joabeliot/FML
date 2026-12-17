// Facts → graph. Everything cross-file happens here: import resolution, call
// and reference resolution (with a confidence on every edge), inheritance,
// framework tags, URL routes, client endpoints, flow steps, tests.

import { posix } from "node:path";
import type { ProjectInfo } from "./files.ts";
import { joinRoute, matchPath, normalizeRoute } from "./paths.ts";
import type { Confidence, EdgeKind, FileFacts, GraphEdge, GraphNode, RouteFact, SymbolFact } from "./types.ts";
import { CONF_WEIGHT } from "./types.ts";

export interface FlowStep {
  id: string;
  method: string;
  path: string;
}
export interface FlowInput {
  /** Repo-relative path of the `.fml` file. */
  file: string;
  doc: string;
  title?: string;
  steps: FlowStep[];
  /** `page` nodes that name an app route. */
  pages: { id: string; route: string }[];
}

export interface LinkInput {
  files: Map<string, FileFacts>;
  flows: FlowInput[];
  project: ProjectInfo;
}

/** Method names too common to link on the name alone. */
const STOP_METHODS = new Set([
  "get", "post", "put", "patch", "head", "options", "set", "add", "save", "filter", "all", "items", "keys", "values", "append", "update", "delete", "create", "format", "join",
  "split", "strip", "read", "write", "close", "run", "start", "stop", "send", "emit", "call", "then", "map", "toString", "build",
  "of", "pop", "push", "dispose", "init", "initState", "setState", "copyWith", "toJson", "fromJson", "first", "last", "exists",
  "count", "order_by", "exclude", "objects", "is_valid", "json", "encode", "decode", "open", "next", "remove", "clear", "contains",
  "length", "forEach", "where", "toList", "listen", "cancel", "catch", "finally", "log", "info", "error", "warn", "debug", "len",
  "clone", "unwrap", "expect", "into", "iter", "collect", "as_str", "to_string", "is_some", "is_none", "ok", "err", "new", "default",
  "from", "insert", "extend", "sort", "reverse", "index", "find", "replace", "lower", "upper", "startswith", "endswith", "execute",
  "render", "main", "test", "setUp", "tearDown", "validate", "clean", "handle", "process", "load", "dump", "loads", "dumps", "copy",
  "isoformat", "strftime", "now", "sleep", "match", "search", "sub", "bind", "apply", "reduce", "slice", "trim", "includes", "some",
  "every", "entries", "resolve", "reject", "show", "hide", "toggle", "reset", "refresh", "submit", "select", "watch", "addAll",
  "isEmpty", "isNotEmpty", "compareTo", "hashCode", "toMap", "fromMap", "any", "min", "max", "abs", "round", "parse", "tryParse",
]);

const TAG_RULES: { tag: string; base: RegExp }[] = [
  { tag: "model", base: /(^|\.)models\.Model$|^Model$|^Abstract(Base)?User$|^(MPTT|TimeStamped|Polymorphic|Soft\w*)Model$/ },
  { tag: "serializer", base: /Serializer$/ },
  { tag: "view", base: /(View|ViewSet|APIView)$/ },
  { tag: "form", base: /Form$/ },
  { tag: "admin", base: /ModelAdmin$|(^|\.)admin\.\w*Inline$/ },
  { tag: "command", base: /^BaseCommand$/ },
  { tag: "schema", base: /^BaseModel$|(^|\.)Schema$/ },
  { tag: "test", base: /TestCase$/ },
  { tag: "widget", base: /^(Stateless|Stateful|Consumer|ConsumerStateful|Hook|HookConsumer|Inherited|PreferredSize)Widget$/ },
  { tag: "state", base: /^(Consumer)?State$/ },
  { tag: "cubit", base: /^(Cubit|Bloc|HydratedCubit|HydratedBloc|StateNotifier|ChangeNotifier|Notifier|AsyncNotifier)$/ },
];

const VIEW_VERBS = ["get", "post", "put", "patch", "delete", "head", "options"];
const VIEWSET_ACTIONS: Record<string, { method: string; detail: boolean }> = {
  list: { method: "GET", detail: false },
  create: { method: "POST", detail: false },
  retrieve: { method: "GET", detail: true },
  update: { method: "PUT", detail: true },
  partial_update: { method: "PATCH", detail: true },
  destroy: { method: "DELETE", detail: true },
};
/** What a DRF base class answers without the subclass writing a method. */
const BASE_ACTIONS: [RegExp, string[]][] = [
  [/ReadOnlyModelViewSet$/, ["list", "retrieve"]],
  [/(^|\.)ModelViewSet$/, ["list", "create", "retrieve", "update", "partial_update", "destroy"]],
  [/ListModelMixin$/, ["list"]],
  [/CreateModelMixin$/, ["create"]],
  [/RetrieveModelMixin$/, ["retrieve"]],
  [/UpdateModelMixin$/, ["update", "partial_update"]],
  [/DestroyModelMixin$/, ["destroy"]],
];
const BASE_VERBS: [RegExp, string[]][] = [
  [/ListCreateAPIView$/, ["GET", "POST"]],
  [/RetrieveUpdateDestroyAPIView$/, ["GET", "PUT", "PATCH", "DELETE"]],
  [/RetrieveUpdateAPIView$/, ["GET", "PUT", "PATCH"]],
  [/RetrieveDestroyAPIView$/, ["GET", "DELETE"]],
  [/ListAPIView$/, ["GET"]],
  [/CreateAPIView$/, ["POST"]],
  [/RetrieveAPIView$/, ["GET"]],
  [/UpdateAPIView$/, ["PUT", "PATCH"]],
  [/DestroyAPIView$/, ["DELETE"]],
  [/(Template|List|Detail|Redirect)View$/, ["GET"]],
  [/(Form|Create|Update)View$/, ["GET", "POST"]],
  [/DeleteView$/, ["GET", "POST", "DELETE"]],
];

type Target = { node: string } | { file: string } | { dir: string } | { pkg: string };

export function link(input: LinkInput): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const { files, project } = input;
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const fileSet = new Set(files.keys());
  const dirSet = new Set<string>();
  for (const f of fileSet) {
    let d = posix.dirname(f);
    while (d !== "." && !dirSet.has(d)) {
      dirSet.add(d);
      d = posix.dirname(d);
    }
  }

  const rank = (c: Confidence): number => CONF_WEIGHT[c];
  const addEdge = (from: string, to: string, kind: EdgeKind, conf: Confidence, extra: { line?: number; via?: string } = {}): void => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const key = `${from}\u0000${to}\u0000${kind}${extra.via && kind === "exercises" ? `\u0000${extra.via}` : ""}`;
    const prev = edges.get(key);
    if (prev && rank(prev.conf) >= rank(conf)) return;
    edges.set(key, { from, to, kind, conf, ...(extra.line !== undefined ? { line: extra.line } : {}), ...(extra.via !== undefined ? { via: extra.via } : {}) });
  };
  const tag = (id: string, t: string): void => {
    const n = nodes.get(id);
    if (!n) return;
    if (!n.tags) n.tags = [];
    if (!n.tags.includes(t)) n.tags.push(t);
  };

  // ── nodes and indexes ──────────────────────────────────────────────────
  const symId = (file: string, qname: string): string => `${file}::${qname}`;
  const symFact = new Map<string, SymbolFact>();
  const topByName = new Map<string, Map<string, string>>(); // file → name → node id
  const membersOf = new Map<string, Map<string, string>>(); // class id → member name → node id
  const byName = new Map<string, string[]>(); // non-method symbols
  const methodsByName = new Map<string, string[]>();

  for (const [path, facts] of files) {
    nodes.set(path, { id: path, kind: "file", name: posix.basename(path), file: path, lang: facts.lang, ...(facts.isTest || facts.parseErrors ? { tags: [...(facts.isTest ? ["test"] : []), ...(facts.parseErrors ? ["parse-errors"] : [])] } : {}) });
    const top = new Map<string, string>();
    topByName.set(path, top);
    for (const s of facts.symbols) {
      const id = symId(path, s.qname);
      if (nodes.has(id)) continue;
      const node: GraphNode = { id, kind: s.kind, name: s.name, file: path, line: s.line, endLine: s.endLine, lang: facts.lang };
      if (s.isTest) node.tags = ["test"];
      if (s.meta) node.meta = { ...s.meta };
      nodes.set(id, node);
      symFact.set(id, s);
      if (s.parent) {
        const pid = symId(path, s.parent);
        let m = membersOf.get(pid);
        if (!m) membersOf.set(pid, (m = new Map()));
        if (!m.has(s.name)) m.set(s.name, id);
        if (s.kind === "method") {
          const list = methodsByName.get(s.name);
          if (list) list.push(id);
          else methodsByName.set(s.name, [id]);
        }
      } else {
        if (!top.has(s.name)) top.set(s.name, id);
        if (!top.has(s.qname)) top.set(s.qname, id);
        if (!s.isTest && !s.qname.startsWith("test:")) {
          const list = byName.get(s.name);
          if (list) list.push(id);
          else byName.set(s.name, [id]);
        }
      }
    }
  }
  for (const [path, facts] of files) {
    for (const s of facts.symbols) {
      const id = symId(path, s.qname);
      addEdge(s.parent ? symId(path, s.parent) : path, id, "contains", "exact");
    }
  }

  // ── module resolution ──────────────────────────────────────────────────
  const pyModules = new Map<string, string[]>();
  for (const f of fileSet) {
    if (!f.endsWith(".py")) continue;
    const parts = f.replace(/\.py$/, "").split("/");
    if (parts[parts.length - 1] === "__init__") parts.pop();
    for (let i = 0; i < parts.length; i++) {
      const key = parts.slice(i).join(".");
      const list = pyModules.get(key);
      if (list) list.push(f);
      else pyModules.set(key, [f]);
    }
  }
  const shared = (a: string, b: string): number => {
    const x = a.split("/");
    const y = b.split("/");
    let i = 0;
    while (i < x.length && i < y.length && x[i] === y[i]) i++;
    return i;
  };
  const pick = (cands: string[] | undefined, near: string): string | undefined => {
    if (!cands || cands.length === 0) return undefined;
    if (cands.length === 1) return cands[0];
    return [...cands].sort((a, b) => shared(b, near) - shared(a, near) || a.length - b.length || a.localeCompare(b))[0];
  };
  const pyAt = (base: string): Target | undefined => {
    if (fileSet.has(`${base}.py`)) return { file: `${base}.py` };
    if (fileSet.has(`${base}/__init__.py`)) return { file: `${base}/__init__.py` };
    if (dirSet.has(base)) return { dir: base };
    return undefined;
  };
  const pyModule = (importer: string, module: string, level: number): Target | undefined => {
    if (level > 0) {
      let dir = posix.dirname(importer);
      for (let i = 1; i < level; i++) dir = posix.dirname(dir);
      const base = module ? posix.join(dir, ...module.split(".")) : dir;
      return pyAt(base === "." ? "" : base) ?? (module ? undefined : { dir });
    }
    const f = pick(pyModules.get(module), importer);
    if (f) return { file: f };
    // a namespace package (a dir with no __init__.py)
    const tail = module.split(".").join("/");
    for (const d of dirSet) if (d === tail || d.endsWith(`/${tail}`)) return { dir: d };
    return undefined;
  };

  const TS_EXT = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
  const tsAt = (base: string): string | undefined => {
    for (const ext of TS_EXT) if (fileSet.has(base + ext)) return base + ext;
    const m = /\.(m|c)?js$/.exec(base);
    if (m) for (const ext of [".ts", ".tsx", ".mts"]) if (fileSet.has(base.slice(0, -m[0].length) + ext)) return base.slice(0, -m[0].length) + ext;
    return undefined;
  };
  const tsModule = (importer: string, spec: string): string | undefined => {
    if (spec.startsWith(".")) return tsAt(posix.normalize(posix.join(posix.dirname(importer), spec)));
    for (const { prefix, targets } of project.tsPaths) {
      if (!spec.startsWith(prefix)) continue;
      for (const t of targets) {
        const hit = tsAt(posix.normalize(posix.join(t, spec.slice(prefix.length))));
        if (hit) return hit;
      }
    }
    return undefined;
  };

  const dartModule = (importer: string, uri: string): string | undefined => {
    if (uri.startsWith("dart:")) return undefined;
    if (uri.startsWith("package:")) {
      const rest = uri.slice("package:".length);
      const slash = rest.indexOf("/");
      const lib = project.dartPackages[slash === -1 ? rest : rest.slice(0, slash)];
      if (!lib || slash === -1) return undefined;
      const f = `${lib}/${rest.slice(slash + 1)}`;
      return fileSet.has(f) ? f : undefined;
    }
    const f = posix.normalize(posix.join(posix.dirname(importer), uri));
    return fileSet.has(f) ? f : undefined;
  };

  // Rust: a file's module path inside its crate, and back again.
  const crateOf = (file: string): { src: string; mod: string[] } | undefined => {
    let best: string | undefined;
    for (const src of Object.values(project.rustCrates)) if (file.startsWith(`${src}/`) && (!best || src.length > best.length)) best = src;
    if (!best) {
      const i = file.lastIndexOf("/src/");
      best = i === -1 ? (file.startsWith("src/") ? "src" : undefined) : file.slice(0, i + 4);
    }
    if (!best) return undefined;
    const rel = file.slice(best.length + 1).replace(/\.rs$/, "").split("/");
    const last = rel[rel.length - 1];
    if (last === "mod" || (rel.length === 1 && (last === "lib" || last === "main"))) rel.pop();
    return { src: best, mod: rel };
  };
  const rustFile = (src: string, mod: string[]): string | undefined => {
    if (mod.length === 0) return fileSet.has(`${src}/lib.rs`) ? `${src}/lib.rs` : fileSet.has(`${src}/main.rs`) ? `${src}/main.rs` : undefined;
    const base = `${src}/${mod.join("/")}`;
    return fileSet.has(`${base}.rs`) ? `${base}.rs` : fileSet.has(`${base}/mod.rs`) ? `${base}/mod.rs` : undefined;
  };
  /** Resolve `a::b::C` from a file: the deepest module file, plus what is left over. */
  const rustPath = (importer: string, segs: string[]): { file: string; rest: string[] } | undefined => {
    const here = crateOf(importer);
    if (!here || segs.length === 0) return undefined;
    const tryFrom = (src: string, base: string[], rest: string[]): { file: string; rest: string[] } | undefined => {
      let mod = [...base];
      let file = rustFile(src, mod);
      let i = 0;
      for (; i < rest.length; i++) {
        const next = rustFile(src, [...mod, rest[i] ?? ""]);
        if (!next) break;
        mod = [...mod, rest[i] ?? ""];
        file = next;
      }
      return file ? { file, rest: rest.slice(i) } : undefined;
    };
    const head = segs[0] ?? "";
    if (head === "crate") return tryFrom(here.src, [], segs.slice(1));
    if (head === "self") return tryFrom(here.src, here.mod, segs.slice(1));
    if (head === "super") {
      let mod = here.mod.slice(0, -1);
      let rest = segs.slice(1);
      while (rest[0] === "super") {
        mod = mod.slice(0, -1);
        rest = rest.slice(1);
      }
      return tryFrom(here.src, mod, rest);
    }
    const other = project.rustCrates[head];
    if (other && other !== here.src) return tryFrom(other, [], segs.slice(1));
    const local = tryFrom(here.src, here.mod, segs);
    if (local && local.rest.length < segs.length) return local;
    const fromRoot = tryFrom(here.src, [], segs);
    if (fromRoot && fromRoot.rest.length < segs.length) return fromRoot;
    if (other) return tryFrom(other, [], segs.slice(1));
    return undefined;
  };

  // ── scopes ─────────────────────────────────────────────────────────────
  type Binding = Target | { file: string; name: string };
  const scope = new Map<string, Map<string, Binding>>();
  /** Files whose exported names are all visible in this file. */
  const stars = new Map<string, string[]>();
  /** Names this file passes on to its importers (re-exports). */
  const exportsOf = new Map<string, Map<string, Binding>>();
  const exportStars = new Map<string, string[]>();
  const importedFiles = new Map<string, Set<string>>();

  const push = (m: Map<string, string[]>, k: string, v: string): void => {
    const l = m.get(k);
    if (l) {
      if (!l.includes(v)) l.push(v);
    } else m.set(k, [v]);
  };
  const noteImport = (from: string, to: string | undefined): void => {
    if (!to || to === from) return;
    let s = importedFiles.get(from);
    if (!s) importedFiles.set(from, (s = new Set()));
    s.add(to);
  };

  for (const [path, facts] of files) {
    const sc = new Map<string, Binding>();
    const ex = new Map<string, Binding>();
    scope.set(path, sc);
    exportsOf.set(path, ex);
    for (const imp of facts.imports) {
      if (facts.lang === "python") {
        if (!imp.names && !imp.star) {
          if (imp.alias) {
            const t = pyModule(path, imp.module, 0);
            if (t) sc.set(imp.alias, t);
            if (t && "file" in t) noteImport(path, t.file);
          } else {
            sc.set(imp.module.split(".")[0] ?? imp.module, { pkg: imp.module.split(".")[0] ?? imp.module });
            const t = pyModule(path, imp.module, 0);
            if (t && "file" in t) noteImport(path, t.file);
          }
          continue;
        }
        const mod = pyModule(path, imp.module, imp.level ?? 0);
        if (!mod) continue;
        if ("file" in mod) noteImport(path, mod.file);
        if (imp.star && "file" in mod) push(stars, path, mod.file);
        for (const nm of imp.names ?? []) {
          const local = nm.alias ?? nm.name;
          const dir = "dir" in mod ? mod.dir : "file" in mod && mod.file.endsWith("/__init__.py") ? posix.dirname(mod.file) : undefined;
          const sub = dir !== undefined ? pyAt(dir ? `${dir}/${nm.name}` : nm.name) : undefined;
          if ("file" in mod && (topByName.get(mod.file)?.has(nm.name) || !sub)) sc.set(local, { file: mod.file, name: nm.name });
          else if (sub) {
            sc.set(local, sub);
            if ("file" in sub) noteImport(path, sub.file);
          }
        }
      } else if (facts.lang === "dart") {
        const f = dartModule(path, imp.module);
        if (!f) continue;
        noteImport(path, f);
        push(stars, path, f);
        if (imp.reexport) {
          push(exportStars, path, f);
          // `part` / `part of`: the two files are one library.
          if (!/^(package:|dart:)/.test(imp.module)) push(stars, f, path);
        }
      } else if (facts.lang === "rust") {
        if (imp.star) {
          const r = rustPath(path, imp.module.split("::").filter(Boolean));
          if (r && r.rest.length === 0) {
            push(stars, path, r.file);
            noteImport(path, r.file);
          }
          continue;
        }
        for (const nm of imp.names ?? []) {
          const segs = [...imp.module.split("::").filter(Boolean), nm.name];
          const r = rustPath(path, segs);
          if (!r) continue;
          noteImport(path, r.file);
          const b: Binding = r.rest.length === 0 ? { file: r.file } : { file: r.file, name: r.rest.join(".") };
          sc.set(nm.alias ?? nm.name, b);
          ex.set(nm.alias ?? nm.name, b);
        }
      } else {
        const f = tsModule(path, imp.module);
        if (!f) continue;
        noteImport(path, f);
        const into = imp.reexport ? ex : sc;
        if (imp.star) push(exportStars, path, f);
        if (imp.alias) sc.set(imp.alias, { file: f });
        for (const nm of imp.names ?? []) into.set(nm.alias ?? nm.name, { file: f, name: nm.name === "default" ? (nm.alias ?? "default") : nm.name });
      }
    }
  }
  for (const [from, tos] of importedFiles) for (const to of tos) addEdge(from, to, "imports", "exact");

  const bindingTarget = (b: Binding, depth: number): Target | undefined => {
    if ("name" in b) return exported(b.file, b.name, depth + 1) ?? { file: b.file };
    return b;
  };
  /** The thing `name` means when imported from `file`. */
  function exported(file: string, name: string, depth = 0, seen: Set<string> = new Set()): Target | undefined {
    if (depth > 8 || seen.has(file)) return undefined;
    seen.add(file);
    const own = topByName.get(file)?.get(name);
    if (own) return { node: own };
    const lang = files.get(file)?.lang;
    const b = (lang === "python" ? scope.get(file) : exportsOf.get(file))?.get(name);
    if (b) {
      const t = bindingTarget(b, depth);
      if (t) return t;
    }
    for (const s of [...(exportStars.get(file) ?? []), ...(lang === "python" || lang === "rust" ? (stars.get(file) ?? []) : [])]) {
      const t = exported(s, name, depth + 1, seen);
      if (t) return t;
    }
    if (lang === "python" && file.endsWith("/__init__.py")) {
      const sub = pyAt(`${posix.dirname(file)}/${name}`);
      if (sub) return sub;
    }
    return undefined;
  }

  /** What a bare name means inside `file`. */
  const lookup = (file: string, name: string): Target | undefined => {
    const own = topByName.get(file)?.get(name);
    if (own) return { node: own };
    const b = scope.get(file)?.get(name);
    if (b) return bindingTarget(b, 0);
    for (const s of stars.get(file) ?? []) {
      const t = exported(s, name, 1);
      if (t) return t;
    }
    return undefined;
  };

  // ── inheritance ────────────────────────────────────────────────────────
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const baseText = new Map<string, string[]>();
  const cleanBase = (b: string): string => b.replace(/[<[(].*$/, "").trim();

  const member = (cls: string, name: string, seen: Set<string> = new Set()): { id: string; own: boolean } | undefined => {
    if (seen.has(cls)) return undefined;
    seen.add(cls);
    const own = membersOf.get(cls)?.get(name);
    if (own) return { id: own, own: seen.size === 1 };
    for (const p of parents.get(cls) ?? []) {
      const hit = member(p, name, seen);
      if (hit) return { id: hit.id, own: false };
    }
    return undefined;
  };

  /** Follow a dotted expression as far as the repo can name it. */
  const walk = (file: string, parts: string[]): { target: Target; consumed: number } | undefined => {
    const head = parts[0] ?? "";
    let cur: Target | undefined = lookup(file, head);
    let consumed = 1;
    if (!cur) return undefined;
    if ("pkg" in cur) {
      // `import a.b.c` binds `a`; the longest module prefix of the chain wins.
      let found: Target | undefined;
      for (let n = parts.length; n >= 1; n--) {
        const t = pyModule(file, parts.slice(0, n).join("."), 0);
        if (t) {
          found = t;
          consumed = n;
          break;
        }
      }
      if (!found) return undefined;
      cur = found;
    }
    for (; consumed < parts.length; consumed++) {
      const p = parts[consumed] ?? "";
      let next: Target | undefined;
      if ("file" in cur) next = exported(cur.file, p);
      else if ("dir" in cur) next = pyAt(cur.dir ? `${cur.dir}/${p}` : p);
      else if ("node" in cur) {
        const n = nodes.get(cur.node);
        if (n?.kind === "class") {
          const m = member(cur.node, p);
          if (m) next = { node: m.id };
        }
      }
      if (!next) break;
      cur = next;
    }
    return { target: cur, consumed };
  };
  const targetId = (t: Target): string | undefined => ("node" in t ? t.node : "file" in t ? t.file : undefined);

  for (const [path, facts] of files) {
    for (const s of facts.symbols) {
      if (s.kind !== "class" || !s.bases) continue;
      const id = symId(path, s.qname);
      baseText.set(id, s.bases.map(cleanBase));
      for (const b of s.bases) {
        const parts = cleanBase(b).split(/\.|::/).filter(Boolean);
        if (parts.length === 0) continue;
        const w = walk(path, parts);
        let to = w && w.consumed === parts.length && "node" in w.target ? w.target.node : undefined;
        let conf: Confidence = "exact";
        if (!to) {
          const cands = (byName.get(parts[parts.length - 1] ?? "") ?? []).filter((c) => nodes.get(c)?.kind === "class" && nodes.get(c)?.lang === facts.lang);
          if (cands.length === 1) {
            to = cands[0];
            conf = "name-only";
          }
        }
        if (!to || to === id || nodes.get(to)?.kind !== "class") continue;
        push(parents, id, to);
        push(children, to, id);
        addEdge(id, to, "inherits", conf);
      }
    }
  }

  // ── framework tags ─────────────────────────────────────────────────────
  for (const [id, bases] of baseText) {
    for (const b of bases) for (const r of TAG_RULES) if (r.base.test(b)) tag(id, r.tag);
  }
  for (const [id, s] of symFact) {
    for (const d of s.decorators ?? []) {
      if (/^@(\w+\.)*(shared_task|task)\b/.test(d)) tag(id, "task");
      else if (/^@(\w+\.)*receiver\b/.test(d)) tag(id, "signal");
      else if (/^@(\w+\.)*api_view\b/.test(d)) tag(id, "view");
      else if (/^@(\w+\.)*admin\.register\b/.test(d)) tag(id, "admin");
      else if (/^@(\w+\.)*(pytest\.)?fixture\b/.test(d)) tag(id, "fixture");
    }
    if (s.meta?.component) tag(id, "component");
    if (s.meta?.hook) tag(id, "hook");
  }
  // tags run down the inheritance tree
  const INHERITED = new Set(["model", "serializer", "view", "form", "admin", "widget", "state", "cubit", "schema", "command"]);
  const queue = [...nodes.values()].filter((n) => n.tags?.some((t) => INHERITED.has(t))).map((n) => n.id);
  while (queue.length > 0) {
    const id = queue.shift() ?? "";
    const tags = (nodes.get(id)?.tags ?? []).filter((t) => INHERITED.has(t));
    for (const c of children.get(id) ?? []) {
      const before = nodes.get(c)?.tags?.length ?? 0;
      for (const t of tags) tag(c, t);
      if ((nodes.get(c)?.tags?.length ?? 0) !== before) queue.push(c);
    }
  }
  // State<Foo> belongs to Foo
  for (const [path, facts] of files) {
    for (const s of facts.symbols) {
      if (!s.meta?.typeArg) continue;
      const w = walk(path, [s.meta.typeArg]);
      if (w && "node" in w.target) addEdge(symId(path, s.qname), w.target.node, "uses", "exact");
      // …and the widget depends on its state (createState)
      if (w && "node" in w.target && nodes.get(symId(path, s.qname))?.tags?.includes("state")) addEdge(w.target.node, symId(path, s.qname), "uses", "exact");
    }
  }

  // ── references ─────────────────────────────────────────────────────────
  const classOf = (file: string, from: string): string | undefined => {
    if (!from) return undefined;
    const id = symId(file, from);
    const s = symFact.get(id);
    if (!s) return undefined;
    if (s.kind === "class") return id;
    return s.parent ? symId(file, s.parent) : undefined;
  };
  const overriders = (cls: string, name: string, out: string[] = [], depth = 0): string[] => {
    if (depth > 4 || out.length >= 8) return out;
    for (const c of children.get(cls) ?? []) {
      const m = membersOf.get(c)?.get(name);
      if (m && !out.includes(m)) out.push(m);
      overriders(c, name, out, depth + 1);
    }
    return out;
  };

  interface Resolved {
    to: string;
    conf: Confidence;
    /** The chain ended on the thing itself (a call of it), not somewhere short of it. */
    whole: boolean;
  }
  const resolve = (file: string, from: string, chain: string, call: boolean): Resolved[] => {
    const lang = files.get(file)?.lang;
    const parts = chain.split(".");
    const head = parts[0] ?? "";
    const cls = classOf(file, from);
    if (head === "self" || head === "super") {
      if (!cls || parts.length < 2) return [];
      const name = parts[1] ?? "";
      if (head === "super") {
        for (const p of parents.get(cls) ?? []) {
          const m = member(p, name);
          if (m) return [{ to: m.id, conf: "exact", whole: true }];
        }
        return [];
      }
      const m = member(cls, name);
      if (m) return [{ to: m.id, conf: m.own ? "exact" : "likely", whole: true }];
      // a template method: defined only in subclasses
      return overriders(cls, name).map((to) => ({ to, conf: "likely" as const, whole: true }));
    }
    if (head.startsWith("@")) {
      const tparts = [head.slice(1), ...parts.slice(1, -1)].join(".").split(".");
      const name = parts.length > 1 ? (parts[parts.length - 1] ?? "") : "";
      const w = walk(file, tparts);
      let clsId = w && w.consumed === tparts.length && "node" in w.target ? w.target.node : undefined;
      if (!clsId) {
        const cands = (byName.get(tparts[tparts.length - 1] ?? "") ?? []).filter((c) => nodes.get(c)?.kind === "class" && nodes.get(c)?.lang === lang);
        if (cands.length === 1) clsId = cands[0];
      }
      if (!clsId) return name && call ? nameOnly(file, name) : [];
      if (!name) return [{ to: clsId, conf: "likely", whole: false }];
      const m = member(clsId, name);
      const out: Resolved[] = [];
      if (m) out.push({ to: m.id, conf: "likely", whole: true });
      for (const o of overriders(clsId, name)) out.push({ to: o, conf: "likely", whole: true });
      if (out.length === 0) out.push({ to: clsId, conf: "likely", whole: false });
      return out;
    }
    if (head === "?") return call ? nameOnly(file, parts[1] ?? "") : [];
    if (head.startsWith("~")) {
      const cands = (byName.get(head.slice(1)) ?? []).filter((c) => nodes.get(c)?.kind === "class" && nodes.get(c)?.lang === "python");
      const best = pick(cands.map((c) => nodes.get(c)?.file ?? ""), file);
      const hit = cands.find((c) => nodes.get(c)?.file === best);
      return hit ? [{ to: hit, conf: cands.length === 1 ? "exact" : "likely", whole: false }] : [];
    }
    // Dart (and Rust inside an impl) call their own methods without `this.`
    if (cls && parts.length === 1 && (lang === "dart" || lang === "rust")) {
      const m = member(cls, head);
      if (m) return [{ to: m.id, conf: m.own ? "exact" : "likely", whole: true }];
    }
    const w = walk(file, parts);
    if (w) {
      const to = targetId(w.target);
      if (to && nodes.has(to)) return [{ to, conf: "exact", whole: w.consumed === parts.length }];
      return [];
    }
    // Nothing in scope by that name. If the repo has exactly one thing called this, say so — weakly.
    if (parts.length <= 2 && (call || /^_?[A-Z]/.test(head))) {
      const cands = (byName.get(head) ?? []).filter((c) => nodes.get(c)?.lang === lang && nodes.get(c)?.file !== file);
      if (cands.length === 1 && cands[0]) {
        const base = cands[0];
        if (parts.length === 2 && nodes.get(base)?.kind === "class") {
          const m = member(base, parts[1] ?? "");
          if (m) return [{ to: m.id, conf: "name-only", whole: true }];
        }
        return [{ to: base, conf: "name-only", whole: parts.length === 1 }];
      }
    }
    return [];
  };
  function nameOnly(file: string, name: string): Resolved[] {
    if (!name || STOP_METHODS.has(name) || name.startsWith("__")) return [];
    const lang = files.get(file)?.lang;
    let cands = (methodsByName.get(name) ?? []).filter((c) => nodes.get(c)?.lang === lang);
    if (cands.length === 0) return [];
    const near = importedFiles.get(file);
    const narrowed = cands.filter((c) => nodes.get(c)?.file === file || near?.has(nodes.get(c)?.file ?? ""));
    if (narrowed.length > 0) cands = narrowed;
    if (cands.length > 4) return [];
    return cands.map((to) => ({ to, conf: "name-only" as const, whole: true }));
  }

  for (const [path, facts] of files) {
    for (const r of facts.refs) {
      const fromId = r.from && nodes.has(symId(path, r.from)) ? symId(path, r.from) : path;
      for (const res of resolve(path, r.from, r.chain, r.call)) {
        const kind: EdgeKind = r.call && res.whole && nodes.get(res.to)?.kind !== "file" && nodes.get(res.to)?.kind !== "const" ? "calls" : "uses";
        addEdge(fromId, res.to, kind, res.conf, { line: r.line });
      }
    }
  }

  // ── routes ─────────────────────────────────────────────────────────────
  const routeNodes: GraphNode[] = [];
  const addRoute = (path: string, side: "server" | "app" | "client", meta: Record<string, string>): string => {
    const prefix = side === "server" ? "route" : side === "app" ? "screen" : "endpoint";
    let id = `${prefix}:${path}`;
    const existing = nodes.get(id);
    if (existing) {
      if (side === "client" || existing.meta?.target === meta.target) {
        if (meta.methods && existing.meta) existing.meta.methods = [...new Set([...(existing.meta.methods ?? "").split(",").filter(Boolean), ...meta.methods.split(",")])].sort().join(",");
        return id;
      }
      for (let n = 2; nodes.has(id); n++) id = `${prefix}:${path}#${n}`;
    }
    const node: GraphNode = { id, kind: "route", name: path, file: meta.file ?? "", tags: [side] };
    if (meta.line) node.line = Number(meta.line);
    const m: Record<string, string> = {};
    for (const [k, v] of Object.entries(meta)) if (v && k !== "file" && k !== "line") m[k] = v;
    if (Object.keys(m).length > 0) node.meta = m;
    nodes.set(id, node);
    routeNodes.push(node);
    return id;
  };

  const resolveExpr = (file: string, expr: string | undefined): string | undefined => {
    if (!expr) return undefined;
    const parts = expr.split(".");
    const w = walk(file, parts);
    const id = w && w.consumed === parts.length ? targetId(w.target) : undefined;
    if (id && nodes.has(id) && nodes.get(id)?.kind !== "file") return id;
    const cands = (byName.get(parts[parts.length - 1] ?? "") ?? []).filter((c) => nodes.get(c)?.lang === files.get(file)?.lang);
    return cands.length === 1 ? cands[0] : undefined;
  };

  const ancestorBases = (cls: string, out: string[] = [], seen: Set<string> = new Set()): string[] => {
    if (seen.has(cls)) return out;
    seen.add(cls);
    out.push(...(baseText.get(cls) ?? []));
    for (const p of parents.get(cls) ?? []) ancestorBases(p, out, seen);
    return out;
  };
  const allMembers = (cls: string, out: Map<string, string> = new Map(), seen: Set<string> = new Set()): Map<string, string> => {
    if (seen.has(cls)) return out;
    seen.add(cls);
    for (const [k, v] of membersOf.get(cls) ?? []) if (!out.has(k)) out.set(k, v);
    for (const p of parents.get(cls) ?? []) allMembers(p, out, seen);
    return out;
  };
  const decoratorMethods = (id: string): string[] | undefined => {
    for (const d of symFact.get(id)?.decorators ?? []) {
      if (/require_POST\b/.test(d)) return ["POST"];
      if (/require_GET\b/.test(d)) return ["GET"];
      if (/require_safe\b/.test(d)) return ["GET", "HEAD"];
      if (/(api_view|require_http_methods|action)\b/.test(d)) {
        const inner = /methods\s*=\s*[[(]([^\])]*)/.exec(d) ?? /(?:api_view|require_http_methods)\(\s*[[(]([^\])]*)/.exec(d);
        const found = inner ? [...(inner[1] ?? "").matchAll(/["']([A-Za-z]+)["']/g)].map((m) => (m[1] ?? "").toUpperCase()) : [];
        if (found.length > 0) return found;
        if (/api_view\b/.test(d)) return ["GET"];
      }
    }
    return undefined;
  };

  const emitServerRoute = (path: string, viewId: string | undefined, f: RouteFact, file: string, methods: string[] | undefined, handlers: [string, string][], extra: Record<string, string> = {}): string => {
    const meta: Record<string, string> = { file, line: String(f.line), ...extra };
    if (methods && methods.length > 0) meta.methods = [...new Set(methods)].sort().join(",");
    if (f.name) meta.name = f.name;
    if (viewId) meta.target = viewId;
    else if (f.target) meta.targetText = f.target;
    const id = addRoute(path, "server", meta);
    if (viewId) {
      addEdge(id, viewId, "routes", "exact", { line: f.line });
      if (nodes.get(viewId)?.lang === "python") tag(viewId, "view");
      else tag(viewId, "handler");
    }
    for (const [method, h] of handlers) addEdge(id, h, "routes", "exact", { via: method });
    return id;
  };

  // Django: compose urlpatterns through include() and DRF routers.
  const containers = new Map<string, RouteFact[]>(); // `${file}\0${container}` → entries
  const included = new Set<string>();
  const ckey = (file: string, c: string): string => `${file}\u0000${c}`;
  for (const [path, facts] of files) {
    if (facts.lang !== "python") continue;
    for (const r of facts.routes) {
      if (r.kind !== "path" && r.kind !== "register" && r.kind !== "mount") continue;
      const k = ckey(path, r.container ?? "urlpatterns");
      const l = containers.get(k);
      if (l) l.push(r);
      else containers.set(k, [r]);
    }
  }
  const containerOf = (file: string, expr: string): string | undefined => {
    // router.urls → the router; api_patterns → that list; a module → its urlpatterns
    const parts = expr.replace(/\.urls$/, "").split(".");
    if (containers.has(ckey(file, parts.join(".")))) return ckey(file, parts.join("."));
    const b = scope.get(file)?.get(parts[0] ?? "");
    if (b && "file" in b) {
      const name = "name" in b ? b.name : (parts[1] ?? "urlpatterns");
      if (containers.has(ckey(b.file, name))) return ckey(b.file, name);
      if (containers.has(ckey(b.file, "urlpatterns"))) return ckey(b.file, "urlpatterns");
    }
    return undefined;
  };
  const childOf = (file: string, r: RouteFact): string | undefined => {
    if (r.include !== undefined) {
      const t = pyModule(file, r.include, 0);
      return t && "file" in t ? ckey(t.file, "urlpatterns") : undefined;
    }
    if (r.includeVar !== undefined) return containerOf(file, r.includeVar);
    return undefined;
  };
  for (const [k, entries] of containers) {
    const file = k.split("\u0000")[0] ?? "";
    for (const r of entries) {
      const child = childOf(file, r);
      if (child && child !== k) included.add(child);
    }
  }
  const expand = (k: string, prefix: string, depth: number, trail: Set<string>, mounted: boolean): void => {
    if (depth > 12 || trail.has(k)) return;
    const entries = containers.get(k);
    if (!entries) return;
    const file = k.split("\u0000")[0] ?? "";
    const next = new Set(trail).add(k);
    const extra: Record<string, string> = mounted ? {} : { unmounted: "1" };
    for (const r of entries) {
      if (r.kind === "mount" || r.include !== undefined || r.includeVar !== undefined) {
        const child = childOf(file, r);
        if (child) expand(child, r.kind === "mount" ? prefix : joinRoute(prefix, normalizeRoute(r.pattern)), depth + 1, next, mounted);
        continue;
      }
      if (r.target && /(^|\.)site\.urls$/.test(r.target)) continue; // Django admin: the framework's, not ours
      const view = resolveExpr(file, r.target);
      if (r.kind === "register") {
        const base = joinRoute(prefix, `${normalizeRoute(r.pattern).replace(/\/$/, "")}/`);
        const members = view ? allMembers(view) : new Map<string, string>();
        const bases = view ? ancestorBases(view) : [];
        const actions = new Set<string>();
        for (const a of Object.keys(VIEWSET_ACTIONS)) if (members.has(a)) actions.add(a);
        for (const [re, acts] of BASE_ACTIONS) if (bases.some((b) => re.test(b))) for (const a of acts) actions.add(a);
        const mk = (detail: boolean): void => {
          const acts = [...actions].filter((a) => VIEWSET_ACTIONS[a]?.detail === detail);
          if (acts.length === 0 && actions.size > 0) return;
          const handlers: [string, string][] = [];
          for (const a of acts) {
            const h = members.get(a);
            if (h) handlers.push([VIEWSET_ACTIONS[a]?.method ?? "", h]);
          }
          emitServerRoute(detail ? joinRoute(base, "{pk}/") : base, view, r, file, acts.map((a) => VIEWSET_ACTIONS[a]?.method ?? ""), handlers, extra);
        };
        mk(false);
        mk(true);
        // @action(detail=…, methods=[…], url_path="…")
        for (const [name, mid] of members) {
          const dec = symFact.get(mid)?.decorators?.find((d) => /^@(\w+\.)*action\b/.test(d));
          if (!dec) continue;
          const detail = /detail\s*=\s*True/.test(dec);
          const urlPath = /url_path\s*=\s*r?["']([^"']+)["']/.exec(dec)?.[1] ?? name;
          const p = joinRoute(detail ? joinRoute(base, "{pk}/") : base, `${normalizeRoute(urlPath).replace(/^\/|\/$/g, "")}/`);
          emitServerRoute(p, view, r, file, decoratorMethods(mid) ?? ["GET"], [["", mid]], extra);
        }
        continue;
      }
      const path = joinRoute(prefix, normalizeRoute(r.pattern));
      let methods: string[] | undefined;
      const handlers: [string, string][] = [];
      if (view && nodes.get(view)?.kind === "class") {
        const members = allMembers(view);
        const found = VIEW_VERBS.filter((v) => members.has(v));
        for (const v of found) handlers.push([v.toUpperCase(), members.get(v) ?? ""]);
        const fromBases: string[] = [];
        const bases = ancestorBases(view);
        for (const [re, verbs] of BASE_VERBS) if (bases.some((b) => re.test(b))) fromBases.push(...verbs);
        methods = [...found.map((v) => v.toUpperCase()), ...fromBases];
      } else if (view) methods = decoratorMethods(view);
      emitServerRoute(path, view, r, file, methods, handlers, extra);
    }
  };
  const roots = [...containers.keys()].filter((k) => !included.has(k) && k.endsWith("\u0000urlpatterns"));
  for (const k of roots.sort()) expand(k, "/", 0, new Set(), true);
  // Routers and lists nobody mounts: still endpoints, prefix unknown.
  const reached = new Set<string>();
  const markReached = (k: string, trail: Set<string>): void => {
    if (trail.has(k)) return;
    reached.add(k);
    const file = k.split("\u0000")[0] ?? "";
    for (const r of containers.get(k) ?? []) {
      const child = childOf(file, r);
      if (child) markReached(child, new Set(trail).add(k));
    }
  };
  for (const k of roots) markReached(k, new Set());
  for (const k of [...containers.keys()].sort()) if (!reached.has(k) && !included.has(k)) expand(k, "/", 0, new Set(), false);

  // Flask / FastAPI decorators, Express / Hono / axum handlers, app (screen) routes.
  const constPath = (file: string, ref: string | undefined): { path: string; id: string } | undefined => {
    const id = resolveExpr(file, ref);
    const p = id ? nodes.get(id)?.meta?.path : undefined;
    return id && p ? { path: p, id } : undefined;
  };
  for (const [path, facts] of files) {
    for (const r of facts.routes) {
      if (r.kind === "decorator" || r.kind === "handler") {
        const target = r.target ? (nodes.has(symId(path, r.target)) ? symId(path, r.target) : resolveExpr(path, r.target)) : r.from && nodes.has(symId(path, r.from)) ? symId(path, r.from) : path;
        const id = emitServerRoute(normalizeRoute(r.pattern), target && nodes.get(target)?.kind !== "file" ? target : undefined, r, path, r.methods, []);
        if (target && nodes.get(target)?.kind === "file") addEdge(id, target, "routes", "likely", { line: r.line });
      } else if (r.kind === "app") {
        const segs: string[] = [];
        const consts: string[] = [];
        let known = true;
        for (const piece of [...(r.container ? r.container.split("|") : []), r.patternRef ? `@${r.patternRef}` : r.pattern]) {
          if (piece.startsWith("@")) {
            const c = constPath(path, piece.slice(1));
            if (!c) {
              known = false;
              continue;
            }
            segs.push(c.path);
            consts.push(c.id);
          } else segs.push(piece);
        }
        if (!known && segs.length === 0) continue;
        let full = "";
        for (const s of segs) full = s.startsWith("/") ? s : joinRoute(full || "/", s);
        const target = resolveExpr(path, r.target);
        const meta: Record<string, string> = { file: path, line: String(r.line) };
        if (r.name) meta.name = r.name;
        if (target) meta.target = target;
        else if (r.target) meta.targetText = r.target;
        const id = addRoute(normalizeRoute(full), "app", meta);
        if (target) {
          addEdge(id, target, "routes", "exact", { line: r.line });
          tag(target, "screen");
        }
        const last = consts[consts.length - 1];
        if (last && r.patternRef) addEdge(last, id, "uses", "exact");
      }
    }
  }

  // `AppRoutes.home = '/home'` names the screen at /home even when the GoRoute spells the path out.
  for (const [id, s] of symFact) {
    if (s.kind !== "const" || !s.meta?.path) continue;
    const n = nodes.get(id);
    if (!n || !/route|screen|nav|page/i.test(`${s.parent ?? ""} ${posix.basename(n.file)}`)) continue;
    const want = normalizeRoute(s.meta.path).replace(/\/$/, "");
    for (const r of routeNodes) if (r.tags?.includes("app") && r.name.replace(/\/$/, "") === want) addEdge(id, r.id, "uses", "likely");
  }

  const serverRoutes = (): GraphNode[] => routeNodes.filter((n) => n.tags?.includes("server"));
  const appRoutes = (): GraphNode[] => routeNodes.filter((n) => n.tags?.includes("app"));
  const methodsOf = (n: GraphNode): string[] => (n.meta?.methods ?? "").split(",").filter(Boolean);

  /** The routes a client path hits, best first. */
  const hit = (used: string, method: string | undefined, pool: GraphNode[]): { node: GraphNode; conf: Confidence }[] => {
    const scored: { node: GraphNode; conf: Confidence; score: number }[] = [];
    for (const n of pool) {
      const m = matchPath(used, n.name);
      if (!m) continue;
      const ms = methodsOf(n);
      const methodOk = !method || ms.length === 0 || ms.includes(method);
      scored.push({ node: n, conf: methodOk ? m.conf : "name-only", score: m.score + (methodOk ? 100 : 0) + (m.conf === "exact" ? 1000 : 0) });
    }
    if (scored.length === 0) return [];
    scored.sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id));
    const top = scored[0]?.score ?? 0;
    const best = scored.filter((s) => s.score === top).slice(0, 3);
    return best.map((s) => ({ node: s.node, conf: best.length > 1 && s.conf !== "name-only" ? "likely" : s.conf }));
  };

  // ── client HTTP calls and navigation ───────────────────────────────────
  const routeByName = new Map<string, string[]>();
  for (const n of routeNodes) if (n.meta?.name) push(routeByName, n.meta.name, n.id);
  for (const [path, facts] of files) {
    for (const h of facts.http) {
      const fromId = h.from && nodes.has(symId(path, h.from)) ? symId(path, h.from) : path;
      if (h.name !== undefined) {
        const ids = routeByName.get(h.name.split(":").pop() ?? h.name) ?? [];
        for (const id of ids) addEdge(fromId, id, "requests", ids.length === 1 ? "exact" : "likely", { line: h.line });
        continue;
      }
      let used = h.path;
      if (h.ref) {
        const c = constPath(path, h.ref)?.path;
        used = c === undefined ? undefined : `${c.replace(/\/$/, "")}${h.path ? `/${h.path.replace(/^\//, "")}` : c.endsWith("/") ? "/" : ""}`;
      }
      if (used === undefined) continue;
      used = normalizeRoute(used);
      if (h.method === "NAV") {
        for (const m of hit(used, undefined, appRoutes())) addEdge(fromId, m.node.id, "uses", m.conf, { line: h.line });
        continue;
      }
      const matches = hit(used, h.method, serverRoutes());
      if (matches.length > 0) {
        for (const m of matches) addEdge(fromId, m.node.id, "requests", m.conf, { line: h.line });
      } else if (!facts.isTest) {
        const id = addRoute(used, "client", { ...(h.method ? { methods: h.method } : {}) });
        addEdge(fromId, id, "requests", "exact", { line: h.line });
      }
    }
  }

  // ── flows ──────────────────────────────────────────────────────────────
  for (const flow of input.flows) {
    const id = `flow:${flow.file}#${flow.doc}`;
    const unmatched: string[] = [];
    nodes.set(id, { id, kind: "flow", name: flow.title ? `${flow.title} (${flow.doc})` : `${posix.basename(flow.file)}#${flow.doc}`, file: flow.file, lang: "fml", meta: { doc: flow.doc, steps: String(flow.steps.length) } });
    const clients = routeNodes.filter((n) => n.tags?.includes("client"));
    for (const step of flow.steps) {
      const used = normalizeRoute(step.path);
      let matches = hit(used, step.method, serverRoutes());
      if (matches.length === 0) matches = hit(used, step.method, clients);
      if (matches.length === 0) unmatched.push(`${step.id} ${step.method} ${step.path}`);
      for (const m of matches) addEdge(id, m.node.id, "exercises", m.conf, { via: `${step.id} ${step.method}` });
    }
    for (const page of flow.pages) {
      for (const m of hit(normalizeRoute(page.route), undefined, appRoutes())) addEdge(id, m.node.id, "exercises", m.conf, { via: page.id });
    }
    const n = nodes.get(id);
    if (n?.meta && unmatched.length > 0) n.meta.unmatched = unmatched.slice(0, 50).join("; ");
  }

  // ── tests ──────────────────────────────────────────────────────────────
  const isTestNode = (id: string): boolean => {
    const n = nodes.get(id);
    if (!n) return false;
    if (n.tags?.includes("test")) return true;
    return n.kind !== "route" && n.kind !== "flow" && (files.get(n.file)?.isTest ?? false);
  };
  const testOrigin = (id: string): string => {
    const n = nodes.get(id);
    if (!n) return id;
    if (n.tags?.includes("test")) return id;
    const s = symFact.get(id);
    if (s?.parent && nodes.get(symId(n.file, s.parent))?.tags?.includes("test")) return symId(n.file, s.parent);
    return n.kind === "file" ? id : n.file;
  };
  const routeTargets = new Map<string, string[]>();
  for (const e of edges.values()) if (e.kind === "routes") push(routeTargets, e.from, e.to);
  for (const e of [...edges.values()]) {
    if (e.kind !== "calls" && e.kind !== "uses" && e.kind !== "requests") continue;
    if (!isTestNode(e.from) || isTestNode(e.to)) continue;
    const origin = testOrigin(e.from);
    addEdge(origin, e.to, "tests", e.conf, e.line !== undefined ? { line: e.line } : {});
    if (nodes.get(e.to)?.kind === "route") for (const t of routeTargets.get(e.to) ?? []) addEdge(origin, t, "tests", e.conf === "exact" ? "likely" : e.conf);
  }
  // test_foo.py ↔ foo.py, foo_test.dart ↔ foo.dart, foo.test.ts ↔ foo.ts
  const byStem = new Map<string, string[]>();
  for (const [path, facts] of files) {
    if (facts.isTest) continue;
    push(byStem, `${facts.lang === "tsx" || facts.lang === "javascript" ? "typescript" : facts.lang}:${posix.basename(path).replace(/\.[^.]+$/, "")}`, path);
  }
  for (const [path, facts] of files) {
    if (!facts.isTest) continue;
    const stem = posix.basename(path).replace(/\.[^.]+$/, "").replace(/^test_|_test$|\.(test|spec)$|_tests$/g, "");
    if (/^(__init__|index|mod|main|lib|conftest|tests?)$/.test(stem)) continue;
    const lang = facts.lang === "tsx" || facts.lang === "javascript" ? "typescript" : facts.lang;
    const cands = byStem.get(`${lang}:${stem}`);
    if (!cands || cands.length > 6) continue;
    const mirror = path.replace(/(^|\/)(tests?|__tests__)\//, "$1");
    const best = cands.length === 1 ? cands[0] : [...cands].sort((a, b) => commonTail(b, mirror) - commonTail(a, mirror))[0];
    if (best) addEdge(path, best, "tests", "name-only");
  }

  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return {
    nodes: [...nodes.values()].sort((a, b) => order(a.id, b.id)),
    edges: [...edges.values()].sort((a, b) => order(a.from, b.from) || order(a.to, b.to) || order(a.kind, b.kind) || order(a.via ?? "", b.via ?? "")),
  };
}

function commonTail(a: string, b: string): number {
  const x = a.replace(/\.[^.]+$/, "").split("/").reverse();
  const y = b.replace(/\.[^.]+$/, "").split("/").reverse();
  let i = 0;
  // the file name itself differs (test_ prefix), so compare the directories
  while (i + 1 < x.length && i + 1 < y.length && x[i + 1] === y[i + 1]) i++;
  return i;
}
