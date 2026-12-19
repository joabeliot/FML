// fml flow <status|mark|forget|scope> — what each flow has been proven against.

import { selectFlows } from "../flowfiles.ts";
import { flowScope, flowStatuses, forget, record, type FlowStatus } from "../flowstatus.ts";
import { GraphIndex } from "../graph/query.ts";
import { ensureGraph } from "../graph/store.ts";
import { UsageError, actor, has, str, type Args } from "../util.ts";

export const FLOW_VALUED = new Set(["env", "note", "root"]);

const USAGE = `usage: fml flow status [flow…] [--env E] [--json]     new / proven / changed / failing, per environment
       fml flow mark <flow…> --env E [--failed] [--note "…"]   record that a flow works (or does not) in E
       fml flow forget <flow…> [--env E]              drop what was recorded
       fml flow scope <flow>                          the code a flow reaches`;

/** `checkout`, `fml/flows/checkout.fml` or `fml/flows/checkout.fml#main` → flow ids the graph knows. */
function resolveFlows(ix: GraphIndex, root: string, cwd: string, given: string[]): string[] {
  const known = ix.graph.nodes.filter((n) => n.kind === "flow").map((n) => n.id.slice("flow:".length));
  if (given.length === 0) return known;
  const out: string[] = [];
  for (const g of given) {
    const hash = g.lastIndexOf("#");
    const filePart = hash === -1 ? g : g.slice(0, hash);
    const doc = hash === -1 ? undefined : g.slice(hash + 1);
    let files: string[];
    try {
      files = selectFlows(root, cwd, [filePart]).map((f) => f.shown);
    } catch (err) {
      throw new UsageError(err instanceof Error ? err.message : String(err));
    }
    const hits = known.filter((k) => files.some((f) => k.startsWith(`${f}#`)) && (doc === undefined || k.endsWith(`#${doc}`)));
    if (hits.length === 0) throw new UsageError(`no flow in the code graph matches ${g} (is the file under fml/flows or lore/fml?)`);
    out.push(...hits);
  }
  return [...new Set(out)];
}

const MARK: Record<string, string> = { proven: "✔", changed: "!", failing: "✖", new: "·" };

function printStatus(list: FlowStatus[], env?: string): void {
  if (list.length === 0) {
    console.log("no flows");
    return;
  }
  for (const f of list) {
    const envs = env === undefined ? f.envs : f.envs.filter((e) => e.env === env);
    console.log(`${f.flow}${f.title ? `  — ${f.title}` : ""}   (reaches ${f.scope.symbols} symbol(s) in ${f.scope.files} file(s))`);
    if (envs.length === 0) console.log(`  ${MARK.new} new${env ? ` in ${env}` : ""}: nothing has proven it yet`);
    for (const e of envs) {
      const when = `${e.at.slice(0, 10)} by ${e.by}${e.source === "mark" ? " (marked by hand)" : ""}${e.commit ? ` at ${e.commit}` : ""}`;
      const text = e.state === "proven" ? `proven ${when}` : e.state === "failing" ? `failing since ${when}` : `changed since it was proven ${when}`;
      console.log(`  ${MARK[e.state] ?? "·"} ${e.env.padEnd(11)} ${text}${e.note ? `  — ${e.note}` : ""}`);
      if (e.changedParts && e.changedParts.length > 0) console.log(`      differs: ${e.changedParts.slice(0, 8).join(", ")}${e.changedParts.length > 8 ? ` (+${e.changedParts.length - 8} more)` : ""}`);
    }
  }
}

export async function flowCommand(sub: string | undefined, a: Args, root: string, cwd: string): Promise<number> {
  const json = has(a, "json");
  const env = str(a, "env");
  if (sub === undefined || !["status", "mark", "forget", "scope"].includes(sub)) throw new UsageError(USAGE);
  const { graph } = await ensureGraph(root);
  const ix = new GraphIndex(graph);

  switch (sub) {
    case "status": {
      const ids = resolveFlows(ix, root, cwd, a.pos);
      const list = flowStatuses(ix, root, new Set(ids));
      if (json) console.log(JSON.stringify({ ...(env ? { env } : {}), flows: env === undefined ? list : list.map((f) => ({ ...f, envs: f.envs.filter((e) => e.env === env) })) }, null, 2));
      else printStatus(list, env);
      return 0;
    }
    case "mark": {
      if (a.pos.length === 0 || env === undefined) throw new UsageError(`fml flow mark needs a flow and --env\n${USAGE}`);
      const ids = resolveFlows(ix, root, cwd, a.pos);
      const note = str(a, "note");
      const ok = !has(a, "failed");
      const by = actor(cwd);
      const changed = record(ix, root, ids.map((flow) => ({ flow, env, ok, by, source: "mark" as const, ...(note ? { note } : {}) })));
      if (json) console.log(JSON.stringify({ env, ok, marked: ids, changed }, null, 2));
      else for (const id of ids) console.log(`${id}: ${ok ? "proven" : "failing"} in ${env}${changed.includes(id) ? "" : " (already recorded)"}`);
      return 0;
    }
    case "forget": {
      if (a.pos.length === 0) throw new UsageError(`fml flow forget needs a flow\n${USAGE}`);
      const ids = resolveFlows(ix, root, cwd, a.pos);
      const gone = ids.filter((id) => forget(root, id, env));
      if (json) console.log(JSON.stringify({ forgotten: gone }, null, 2));
      else console.log(gone.length > 0 ? `forgot ${gone.join(", ")}${env ? ` in ${env}` : ""}` : "nothing was recorded for that");
      return 0;
    }
    default: {
      if (a.pos.length !== 1) throw new UsageError(`fml flow scope takes one flow\n${USAGE}`);
      const ids = resolveFlows(ix, root, cwd, a.pos);
      const scopes = ids.map((flow) => ({ flow, symbols: flowScope(ix, flow).map((n) => ({ id: n.id, kind: n.kind, file: n.file, ...(n.line !== undefined ? { line: n.line } : {}) })) }));
      if (json) console.log(JSON.stringify({ scopes }, null, 2));
      else
        for (const s of scopes) {
          console.log(`${s.flow} reaches ${s.symbols.length} symbol(s)`);
          for (const n of s.symbols) console.log(`  ${n.kind.padEnd(8)} ${n.id.split("::")[1] ?? n.id}  ${n.file}${n.line !== undefined ? `:${n.line}` : ""}`);
        }
      return 0;
    }
  }
}
