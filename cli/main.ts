// The `fml` command line. `bin/fml.mjs` is the entry; this is everything behind it.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { VERSION, findRoot } from "./config.ts";
import { casesCommand } from "./commands/cases.ts";
import { lintCommand, listCommand, newCommand, passthrough, statusCommand } from "./commands/basic.ts";
import { selectFlows } from "./flowfiles.ts";
import { FLOW_VALUED, flowCommand } from "./commands/flow.ts";
import { MANIFEST_VALUED, flowLive, manifestCommand } from "./commands/manifest.ts";
import { GRAPH_VALUED, graphCommand } from "./commands/graph.ts";
import { openCommand } from "./commands/open.ts";
import { RUN_VALUED, runCommand } from "./commands/run.ts";
import { MCP_ENTRY, installMcp, serve } from "./mcp.ts";
import { UsageError, parseArgs, str } from "./util.ts";

const HELP = `fml ${VERSION} — flows you can run, and a code graph that knows what they touch

  flows
    fml run [flow|dir…]            run flows (all of the project's when none is given)
        --affected [--base REF]    only the flows the current diff touches
        --env E                    variables from Keel (.keel.toml) for environment E
        --env-file F               variables from a dotenv file
        --var name=value           a run-time input        --dry   the plan, nothing sent
        --json | --report out.json machine-readable result (secrets redacted)
    fml lint [flow|dir…]           parse + semantic checks        fml list [--json]
    fml new <name> [--roadmap]     scaffold fml/flows/<name>.fml
    fml drift <flow> <openapi>     flow ↔ OpenAPI spec            fml show <flow>   structural read
    fml open [--port N]            the visual editor on this project's flows (this machine only)

  flow status   (fml/status.json: what each flow was proven against, per environment)
    fml flow status [flow…] [--env E]   new / proven / changed since proven / failing
    fml flow mark <flow> --env E [--failed] [--note "…"]   record it by hand (e.g. checked in production)
    fml flow forget <flow> [--env E]    fml flow scope <flow>   the code a flow reaches

  live traffic   (a flow registry: FML_REGISTRY_URL, FML_REGISTRY_KEY)
    fml manifest [--push] [--service S]   compile flows to fml/manifest.json for the service to load
    fml flow live --env E [--all]         how each flow is doing on real traffic in E

  code graph   (every query takes --json; the graph refreshes itself when files changed)
    fml graph build [--full]       parse the repo → fml/graph/
    fml graph impact <target>…     what depends on this: dependents, routes, flows, tests
    fml graph context <file>…      the least to read before changing these files
    fml graph changed [--base REF] impact of the current diff: the review context
    fml graph callers|callees <symbol>
    fml graph tests-for <target>…  fml graph flows-for <target>…
    fml graph gaps                 routes no flow exercises      fml graph routes
    fml graph search <text>        fml graph stats | hubs | map

  cases   (fml/cases.md: every behaviour relied on, and the test or flow step that proves it)
    fml cases [--gaps] [--areas]   check every proof still exists; count proven and gaps (exit 1 if a link broke)
        --env E [--strict]         also name cases whose only proof is a flow not proven in E
        --json [--all]             machine-readable

  agents
    fml mcp                        MCP server on stdio
    fml mcp install                add it to this project's .mcp.json
    fml status [--json]            flows, lint, last runs, graph freshness

  A target is a file, a symbol (Name, Class.method, path/file.py:Name) or a route (/api/users/).
  -C <dir> / --root <dir> runs against another project.   Docs: HOW-TO.md ("FML for agents")`;

/** `show checkout` and `drift checkout spec.json`: the first argument may be a flow's name, as for `run`. */
function byName(rest: string[], cwd: string): string[] {
  const i = rest.findIndex((x) => !x.startsWith("--"));
  const given = rest[i];
  if (i === -1 || given === undefined || existsSync(resolve(cwd, given))) return rest;
  try {
    const hit = selectFlows(findRoot(cwd), cwd, [given])[0];
    return hit ? [...rest.slice(0, i), hit.abs, ...rest.slice(i + 1)] : rest;
  } catch {
    throw new UsageError(`no such flow: ${given} (fml list shows them)`);
  }
}

export async function main(argv: string[]): Promise<number> {
  const cwd = process.cwd();
  const first = argv[0];
  try {
    if (first === undefined || first === "help" || first === "--help" || first === "-h") {
      console.log(HELP);
      return first === undefined ? 2 : 0;
    }
    if (first === "--version" || first === "-v" || first === "version") {
      console.log(`fml ${VERSION}`);
      return 0;
    }
    const rest = argv.slice(1);
    const rootOf = (a: { flags: Map<string, string | true> }): string => {
      const r = a.flags.get("root");
      return typeof r === "string" ? resolve(cwd, r) : findRoot(cwd);
    };
    switch (first) {
      case "run": {
        const a = parseArgs(rest, RUN_VALUED);
        return await runCommand(a, rootOf(a), cwd, rest);
      }
      case "lint": {
        const a = parseArgs(rest, new Set(["root"]));
        return lintCommand(a, rootOf(a), cwd);
      }
      case "list":
      case "ls": {
        const a = parseArgs(rest, new Set(["root"]));
        return listCommand(a, rootOf(a));
      }
      case "new": {
        const a = parseArgs(rest, new Set(["root"]));
        return newCommand(a, rootOf(a));
      }
      case "cases": {
        const a = parseArgs(rest, new Set(["root", "file", "env"]));
        return casesCommand(a, rootOf(a));
      }
      case "status": {
        const a = parseArgs(rest, new Set(["root"]));
        return statusCommand(a, rootOf(a));
      }
      case "drift":
        if (rest.length < 2) throw new UsageError("usage: fml drift <flow.fml> <openapi.json|yaml> [--json] [--coverage]");
        return passthrough("drift.ts", byName(rest, cwd), cwd);
      case "show":
      case "demo":
        if (rest.length < 1) throw new UsageError("usage: fml show <flow> [--json] [--all]");
        return passthrough("demo.ts", byName(rest, cwd), cwd);
      case "open": {
        const a = parseArgs(rest, new Set(["root", "port"]));
        return await openCommand(a, rootOf(a));
      }
      case "manifest": {
        const a = parseArgs(rest, MANIFEST_VALUED);
        return await manifestCommand(a, rootOf(a), cwd);
      }
      case "flow": {
        if (rest[0] === "live") {
          const la = parseArgs(rest.slice(1), new Set(["env", "service", "registry", "root"]));
          return await flowLive(la, rootOf(la));
        }
        const a = parseArgs(rest.slice(1), FLOW_VALUED);
        return await flowCommand(rest[0], a, rootOf(a), cwd);
      }
      case "graph": {
        const a = parseArgs(rest.slice(1), GRAPH_VALUED);
        return await graphCommand(rest[0], a, rootOf(a), cwd);
      }
      case "mcp": {
        const a = parseArgs(rest, new Set(["root"]));
        const root = rootOf(a);
        if (a.pos[0] === "install") {
          const r = installMcp(root);
          console.log(r.changed ? `added fml to ${r.file}` : `fml is already in ${r.file}`);
          return 0;
        }
        if (a.pos[0] === "config") {
          console.log(JSON.stringify({ mcpServers: { fml: MCP_ENTRY } }, null, 2));
          return 0;
        }
        if (a.pos.length > 0) throw new UsageError("usage: fml mcp [install|config]");
        void str;
        return await serve(root);
      }
      default:
        throw new UsageError(`unknown command "${first}" — fml help`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`fml: ${err.message}`);
      return 2;
    }
    console.error(`fml: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
