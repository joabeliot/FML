# Flow status (FML-51, step one)

What each flow has been proven against, per environment, and a flag when the
code under a proven flow changes. Built 2026-12-19 by joabeliot Claude (Fable).
No server, no database: one committed file. The registry outside the services
(FML-53) and Watcher as the sensor (FML-52) are later steps and can read and
write the same shape.

## The idea

- A flow is an entity with an id: `<file>#<doc>` (`fml/flows/checkout.fml#main`).
- **Evidence** is "this flow worked (or failed) in environment E", plus a
  fingerprint of the code the flow reaches at that moment.
- The **state** of a flow in an environment is worked out, never stored:

| State | Meaning |
|---|---|
| `new` | nothing recorded in that environment |
| `proven` | it passed, and the code under it is the same now |
| `changed` | it passed, and the code under it is different now (says which symbols) |
| `failing` | the last thing recorded was a failure |

## Where evidence comes from

- `fml run` (not `--dry`): every flow it runs is recorded for `--env E`, or
  `local` with no env. A run now builds or refreshes the code graph to do this.
- `fml flow mark <flow> --env production --note "…"`: by hand, for what a
  person checked (`--failed` for a failure). This is how "tested in production
  and working" gets in today.
- Later: Watcher (FML-52) writes the same record from real traffic.

## What "the code under a flow" is

`flowScope` in `cli/flowstatus.ts`: flow step → route → handler, then calls,
uses and inherits edges for `SCOPE_DEPTH` (3) hops below the handler. Name-only
edges and tests are left out. The fingerprint hashes the flow file and the
source lines of each reached symbol, so an edit elsewhere in the same file does
not flip the state. On stablishApi the RevenueCat webhook flow reaches 23
symbols in 5 files; a graph build there takes under a second.

Known limits:
- Code reached only by name-only edges (dynamic dispatch, signals, Celery
  tasks by string) is not in the scope, so a change there is not flagged.
- Settings, env values, migrations and templates are not code symbols: not seen.
- `SCOPE_DEPTH` is a guess. Too shallow misses changes, too deep flags everything.
  Tune it on a real repo before trusting it as a gate.

## The file: `fml/status.json` (commit it)

```json
{ "version": 1, "flows": { "fml/flows/checkout.fml#main": { "envs": {
  "production": { "ok": true, "fingerprint": "…", "parts": { "flow": "…", "shop/views.py::OrderViewSet": "…" },
                  "at": "2026-12-19T…", "by": "joabeliot", "source": "mark", "commit": "abc1234", "note": "…" } } } } }
```

Names, hashes and dates only. A repeat of the same outcome on the same code
does not rewrite the file, so it only moves when the truth does. `at` is when
that fingerprint was first proven, not the last time it was confirmed.

## Where it shows

- `fml flow status [flow…] [--env E] [--json]`, `fml flow scope <flow>`,
  `fml flow forget <flow> [--env E]`.
- `fml graph changed` and MCP `fml_changed`: first review line when the diff
  changes code under a proven flow, and `provenTouched` in the JSON.
- `fml status`: a `flows-changed` warning (only from a fresh graph: status
  never builds or refreshes it). The Stablish SDK session-start hook prints
  `fml status`, so an agent sees it before it starts.
- MCP `fml_flow_status`.

## Not done

- Blocking anything. It warns; a person or an agent decides.
- A "last confirmed" date, run counts, or reputation (FML-52).
- Evidence shared across repos or machines beyond git (FML-53).

## Step two: the manifest and the registry (FML-52/53, dummy built 2026-12-20)

- `fml manifest [--service S] [--push]` writes `fml/manifest.json`: per flow its id, fingerprint and steps (method, route pattern from the code graph, `expect`, and `allowed` = the statuses on the step's other arrows). A route no flow covers gets a generated one-step flow (`generated:<route>`, 2xx/3xx expected, 4xx allowed).
- `--push` posts it to `FML_REGISTRY_URL/manifests` (bearer `FML_REGISTRY_KEY`). `fml flow live --env E` reads `/flows?service=&env=`.
- The registry and a Django observer that loads the manifest are not in this repo: the working dummy is `jb-sio/ctrl` (registry in Node + SQLite written Worker-style, `flowwatch` middleware, a traffic simulator, `./demo.sh`).
- Known limit found there: `fml graph changed` does not map the diff when the FML project is a subfolder of the git repo.
