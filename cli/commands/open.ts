// fml open — the visual editor on this project's flows, served on loopback.
//
// The built editor (dist/) keeps its workspace in localStorage and knows
// nothing about disks. So the page is served with a small script ahead of the
// app that (1) seeds that workspace from the project's .fml files, (2) posts a
// file back whenever the app saves a changed one, and (3) routes the runner's
// cross-origin requests through this server, the way the Vite dev proxy does.
// The editor itself is unchanged.
//
// Loopback only: bound to 127.0.0.1, Host header checked (DNS rebinding), and
// every write or proxied request needs the per-session token baked into the page.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { FML_HOME, discoverFlows, loadConfig, newFlowDir } from "../config.ts";
import { UsageError, has, num, type Args } from "../util.ts";

const WS_KEY = "protoarque_fml_ws";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

export interface OpenServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage, max = 8 * 1024 * 1024): Promise<string> {
  return new Promise((done, fail) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        fail(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    req.on("error", fail);
  });
}

/** key (file base name, as the editor stores it) → repo-relative path. */
export function workspaceOf(root: string): { files: Record<string, string>; paths: Record<string, string>; entry: string; dir: string } {
  const cfg = loadConfig(root);
  const files: Record<string, string> = {};
  const paths: Record<string, string> = {};
  for (const rel of discoverFlows(root, cfg)) {
    const base = (rel.split("/").pop() ?? rel).replace(/\.fml$/, "");
    let key = base;
    for (let n = 2; files[key] !== undefined; n++) key = `${base}${n}`;
    try {
      files[key] = readFileSync(join(root, rel), "utf8");
      paths[key] = rel;
    } catch {
      /* unreadable: leave it out */
    }
  }
  const keys = Object.keys(files);
  const entry = keys.find((k) => /^@fof\b/m.test(files[k] ?? "")) ?? (files.app !== undefined ? "app" : files.main !== undefined ? "main" : (keys[0] ?? "main"));
  return { files, paths, entry, dir: newFlowDir(root, cfg) };
}

function bootScript(ws: { files: Record<string, string>; paths: Record<string, string>; entry: string }, token: string): string {
  const data = JSON.stringify({ files: ws.files, entry: ws.entry }).replace(/</g, "\\u003c");
  return `<script>(function(){
var KEY=${JSON.stringify(WS_KEY)},TOKEN=${JSON.stringify(token)};
var seed=${data};
var known=Object.assign({},seed.files);
var rawSet=Storage.prototype.setItem;
if(Object.keys(seed.files).length>0){rawSet.call(localStorage,KEY,JSON.stringify(seed));}
var nativeFetch=window.fetch.bind(window);
function post(path,body){return nativeFetch(path,{method:"POST",headers:{"Content-Type":"application/json","X-FML-Token":TOKEN},body:JSON.stringify(body)});}
Storage.prototype.setItem=function(k,v){rawSet.call(this,k,v);if(k!==KEY)return;try{var ws=JSON.parse(v);Object.keys(ws.files||{}).forEach(function(name){var text=ws.files[name];if(known[name]===text)return;known[name]=text;post("/__fml/save",{key:name,text:text}).catch(function(){});});}catch(e){}};
window.fetch=function(input,init){var url=typeof input==="string"?input:(input&&input.url)||String(input);var abs;try{abs=new URL(url,location.href);}catch(e){return nativeFetch(input,init);}
if(abs.origin===location.origin)return nativeFetch(input,init);
init=init||{};var headers={};if(init.headers){if(typeof init.headers.forEach==="function")init.headers.forEach(function(v,k){headers[k]=v;});else Object.keys(init.headers).forEach(function(k){headers[k]=init.headers[k];});}
return post("/__fml/proxy",{method:init.method||"GET",url:abs.href,headers:headers,body:typeof init.body==="string"?init.body:undefined}).then(function(r){return r.json();}).then(function(p){if(!p.ok)throw new TypeError(p.error||"proxy failed");var bin=atob(p.bodyBase64),bytes=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);var nobody=p.status===204||p.status===205||p.status===304||p.status<200;return new Response(nobody?null:bytes,{status:p.status<200?200:p.status,headers:p.headers});});};
window.__FML_DISK__={entry:seed.entry,files:Object.keys(seed.files)};
})();</script>`;
}

/** The built editor: a fresh `dist/` in a checkout, else the copy committed as `editor/` (what a package install has). */
export function editorDir(): string {
  for (const d of ["dist", "editor"]) if (existsSync(join(FML_HOME, d, "index.html"))) return join(FML_HOME, d);
  return join(FML_HOME, "dist");
}

export async function startOpenServer(root: string, opts: { port?: number; dist?: string } = {}): Promise<OpenServer> {
  const dist = opts.dist ?? editorDir();
  if (!existsSync(join(dist, "index.html"))) throw new Error(`the editor is not built (${dist}/index.html is missing)`);
  const token = randomBytes(24).toString("hex");
  let port = 0;

  const send = (res: ServerResponse, status: number, body: string | Buffer, type = "application/json"): void => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(body);
  };

  const server = createServer((req, res) => {
    void (async () => {
      const host = (req.headers.host ?? "").toLowerCase();
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, JSON.stringify({ ok: false, error: "loopback only" }));
      const url = new URL(req.url ?? "/", `http://${host}`);

      if (url.pathname.startsWith("/__fml/")) {
        if (req.method !== "POST") return send(res, 405, JSON.stringify({ ok: false, error: "POST only" }));
        const origin = req.headers.origin;
        if (req.headers["x-fml-token"] !== token || (origin !== undefined && origin !== `http://${host}`)) return send(res, 403, JSON.stringify({ ok: false, error: "bad token" }));
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        } catch {
          return send(res, 400, JSON.stringify({ ok: false, error: "bad JSON" }));
        }
        if (url.pathname === "/__fml/save") {
          const key = typeof body.key === "string" ? body.key : "";
          const text = typeof body.text === "string" ? body.text : undefined;
          if (!/^[A-Za-z0-9][\w.-]*$/.test(key) || text === undefined) return send(res, 400, JSON.stringify({ ok: false, error: "bad file" }));
          const ws = workspaceOf(root);
          const relPath = ws.paths[key] ?? `${ws.dir}/${key.replace(/\.(fml|rml)$/i, "")}.fml`;
          const abs = resolve(root, relPath);
          if (!abs.startsWith(resolve(root) + "/") || !abs.endsWith(".fml")) return send(res, 400, JSON.stringify({ ok: false, error: "outside the project" }));
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, text);
          return send(res, 200, JSON.stringify({ ok: true, path: relPath }));
        }
        if (url.pathname === "/__fml/proxy") {
          const target = typeof body.url === "string" ? body.url : "";
          if (!/^https?:\/\//.test(target)) return send(res, 200, JSON.stringify({ ok: false, error: "only http(s) URLs can be requested" }));
          try {
            const r = await fetch(target, {
              method: typeof body.method === "string" ? body.method : "GET",
              headers: (body.headers as Record<string, string> | undefined) ?? {},
              ...(typeof body.body === "string" ? { body: body.body } : {}),
              redirect: "follow",
            });
            const headers: Record<string, string> = {};
            r.headers.forEach((v, k) => {
              if (k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding") headers[k] = v;
            });
            return send(res, 200, JSON.stringify({ ok: true, status: r.status, headers, bodyBase64: Buffer.from(await r.arrayBuffer()).toString("base64") }));
          } catch (err) {
            return send(res, 200, JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          }
        }
        return send(res, 404, JSON.stringify({ ok: false, error: "unknown" }));
      }

      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed", "text/plain");
      let rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
      if (rel === "" || rel.includes("..")) rel = "index.html";
      let file = join(dist, rel);
      if (!existsSync(file) || !statSync(file).isFile()) {
        if (extname(rel) !== "") return send(res, 404, "not found", "text/plain");
        file = join(dist, "index.html");
      }
      if (file.endsWith("index.html")) {
        const html = readFileSync(file, "utf8");
        const boot = bootScript(workspaceOf(root), token);
        const at = html.indexOf("<script");
        return send(res, 200, at === -1 ? html + boot : html.slice(0, at) + boot + html.slice(at), MIME[".html"]);
      }
      return send(res, 200, readFileSync(file), MIME[extname(file)] ?? "application/octet-stream");
    })().catch((err: unknown) => send(res, 500, JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })));
  });

  await new Promise<void>((ready, fail) => {
    server.once("error", fail);
    server.listen(opts.port ?? 0, "127.0.0.1", () => ready());
  });
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : (opts.port ?? 0);
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    token,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}

export async function openCommand(a: Args, root: string): Promise<number> {
  if (!existsSync(join(editorDir(), "index.html"))) {
    if (existsSync(join(FML_HOME, "node_modules", "vite"))) {
      console.error("fml: building the editor once (npm run build:app)…");
      const r = spawnSync("npm", ["run", "build:app"], { cwd: FML_HOME, stdio: ["ignore", "ignore", "inherit"] });
      if (r.status !== 0) throw new UsageError(`could not build the editor — run \`npm install && npm run build:app\` in ${FML_HOME}`);
    } else throw new UsageError(`the editor is not built — run \`npm install && npm run build:app\` in ${FML_HOME}`);
  }
  const srv = await startOpenServer(root, { port: num(a, "port") ?? 4747 }).catch(async (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") return startOpenServer(root);
    throw err;
  });
  const ws = workspaceOf(root);
  console.log(`F*ML editor on ${srv.url}  (this machine only)`);
  console.log(`  ${Object.keys(ws.files).length} flow file(s) from ${loadConfig(root).flows.join(", ")}; edits are written back to disk`);
  console.log("  Ctrl-C to stop");
  if (!has(a, "no-browser")) {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", srv.url] : [srv.url];
    try {
      spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
    } catch {
      /* no browser to open: the URL is printed */
    }
  }
  await new Promise<void>((stop) => {
    process.on("SIGINT", () => stop());
    process.on("SIGTERM", () => stop());
  });
  await srv.close();
  return 0;
}
