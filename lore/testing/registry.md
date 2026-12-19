# Test Registry — F*ML

Three layers. None of them needs the internet: the CLI and e2e suites start
their own fixture API (`scripts/testkit/fixtureServer.ts`) and the e2e suite
starts its own Vite server.

| Command | What runs | Time |
|---|---|---|
| `npm test` | 23 suites: 14 unit, the script-CLI suite, and eight for the `fml` command and code graph | ~25 s |
| `npm run test:e2e` | the dashboard and browser-driving CLI, end to end (Playwright + Chrome) | ~40 s |
| `npm run test:all` | `npm test` + `npm run build:app` + `npm run test:e2e` | under a minute |

**Rule:** a feature adds its checks to the matching layer, and a bug fix
adds the test that would have caught it. Run `test:all` before any release
and after any change to `src/components`, `src/hooks` or `src/App.tsx`.

## Unit: `npm test` (plain Node scripts, no framework)

| Area | Test file | Notes |
|------|-----------|-------|
| Parser | `src/fml/parse.test.ts` | sections, `@doc`/`@fof`, edge notes, strict mode |
| Stats | `src/fml/stats.test.ts` | flows, entry points, terminals |
| Variables | `src/fml/variables.test.ts` | `{name}` resolution, `@vars`, captures, `ask.<name>` |
| Engine | `src/fml/run.test.ts` | interpolation, `readPath` (`.length`, `body.sha256`/`bytes`), statuses, requests, captures, `assert.*` grammar incl. page reads, header/ETag asserts, conditional GET vs fake origins, Range, **ui steps with a fake `UiDriver`** (action order, `fill.<field>`/`sel()`, captures, asserts, screenshot, skip without driver, walk rules, `examples/ui.fml` end to end), routing, guards, **asking a person (FML-26)**: pause then asks in order, secret detection, supplied-up-front skip, cancel, no handler, throwing handler, prompt interpolation |
| Lint | `src/fml/lint.test.ts` | typo'd keys, base checks, malformed asserts, ui-node checks, listed examples lint clean |
| Run report | `src/fml/report.test.ts` | shape, failure classification, value redaction, truncation, `.fml.env` parsing |
| Spec drift | `src/fml/drift.test.ts` | path/method matching, base prefixes incl. `{var}` bases, status coverage, multi-host skip, multi-doc, junk spec |
| Roadmap layout | `src/lib/radialLayout.test.ts` | centre root, one grid step per edge (octilinear), outward growth, deepest-prerequisite parent, no shared cells (incl. the example), cycles, area grouping |
| Map type | `src/fml/mapType.test.ts` | `@meta type:` read before parsing (default flowmap, comments, case, later `@doc`s ignored), the parser's warning on an unknown value, `withMapType` write-back (existing `@meta`, none, replace, CRLF, idempotent) |
| RML | `src/rml/rml.test.ts` | RML vocabulary on FML's parser, status/ready/locked, checks incl. cycles, `examples/roadmap.fml`, `parseMap` picking the vocabulary from the tag |
| Workspace | `src/types/workspace.test.ts` | file keys, opening a legacy `.rml` by name (tagged, extension dropped), migrating a saved workspace incl. a name clash with a flow |
| Write-back | `src/lib/fmlEdit.test.ts` | targeted surgery keeps comments/formatting, incl. flow lines with a trailing `# comment`; `@vars` add/change/remove/rename |
| Structural edits | `src/lib/fmlStructure.test.ts` | add/delete/rename node, add/delete edge, doc-local, no-ops; deletes and renames every node in every example |
| Data wires | `src/lib/dataWires.test.ts` | ports, one port per name, wires, sources, variable nodes + their wires, ports always visible, drop options |
| **CLIs** | `scripts/cli.test.ts` | `run.ts` as a process: pass/fail exit codes, missing inputs, `--var`/`FML_VAR_`/`FML_SECRET_`, `.fml.env` + `--secrets` (incl. errors), redaction in log/plan/report, `--dry` sends nothing, `--json` failure kinds, `--fail-fast`, `--report`, **ask/pause** (piped answers via `FML_ASK=stdin`, prompts on stderr, answer redacted, `q` cancels, non-interactive fails, `--yes`, `--json` records `asked`); `drift.ts` JSON/YAML/exit codes/coverage/usage; `demo.ts` lint and parse errors |

## The `fml` command and the code graph: `test/` (part of `npm test`)

Each suite copies a fixture project from `test/fixtures/` (mini Django, Flutter, TS, Rust) to a
temp dir; nothing is written under `test/fixtures/`. `test/kit.ts` holds the shared helpers and
the base environment (`LORE_LOG=0`, `GH_CONFIG_DIR` pointing nowhere).

| Area | Test file | Notes |
|------|-----------|-------|
| Extractors | `test/graph-extract.test.ts` (91) | one file → facts, per language: symbols, bases, decorators, imports, typed/self/unknown calls, Django `path`/`include`/`register`, GoRoute, enum → path, Express/Worker/axum/actix routes, client calls incl. a URL kept in `self.url`; route path matching; which files count as source |
| Linker | `test/graph-link.test.ts` (67) | per fixture: imports → files, call confidence (exact/likely/name-only), stop-listed names, inheritance, tags, serializer → model, view → serializer, composed routes and their methods, tests → code and → routes, **flow step → route / endpoint / screen**, a deterministic build |
| Queries | `test/graph-query.test.ts` (72) | target resolution, impact (score, weakest-link confidence, depth, limit), callers/callees, tests-for, flows-for, context (ranges, token estimate), search, gaps, stats, MAP.md (no timestamps, index ignored), incremental build and freshness, `changed` against a real git repo incl. `--base` |
| `fml` CLI | `test/fml-cli.test.ts` (100) | the real binary: version, help, exit codes, list/lint/new/show, `lore/fml` discovery, `status --json` shape, run (pass, fail, `--json`, `--report`, `--env-file`, `--dry`, several flows), the actor order, **stand-in `keel` and `lore` on PATH** (re-exec, log lines, `LORE_LOG=0`), graph commands, auto-refresh, `-C`/`--out`, `run --affected`, `mcp install`, the `open` server (seed, save, token, Host, origin, proxy) |
| MCP | `test/mcp.test.ts` (28) | a real `fml mcp` process: initialize, tools/list, a call to each main tool, the graph building and refreshing itself, a real flow run with no secret in the result, error shapes, nothing but JSON-RPC on stdout |
| Install | `test/install.test.ts` (12) | the package's `files` laid out under `node_modules/`: no install script, two runtime deps, the pinned parser runtime, `--version`, status, graph build, a run through the child runner, the built editor present |

## End to end: `npm run test:e2e` (`scripts/e2e.ts`)

Each scenario runs in a fresh browser context and fails on any console
error, React Flow warning or failed request (except the favicon).

| Scenario | Checks |
|---|---|
| Sample + portals | sample draws; portal expands inline; **double-click drills into the doc** |
| Source + property write-back | typing in Source redraws; a panel edit lands in the `@node` block; comments survive |
| Structural editing (FML-22) | + Node declares and selects; rename rewrites; taken id refused; **drag handle → card** makes an edge; dropping exactly on a handle makes one, not two; label; Delete; Ctrl+Z; panel Delete cascades without touching the rest |
| Variables (FML-27) | ports show with nothing selected; @vars + run-time inputs are nodes; + Node → Variable; rename + value via panel; drop on an input port repoints the reference; delete |
| Data wires (FML-20) | none when off; selection shows a node's wires; Data shows all; drag port → card → picker writes `auth: bearer {token}`; new wire drawn |
| Roadmap (FML-21, FML-28) | example loads (20 tiles, 3 NEXT); status change; + Feature unlocked by the selection; rename; description; kind switch; drag link handle adds a dependency; loop refused; Delete; Ctrl+Z; view switching clean; New roadmap grows from `start` |
| Asking a person (FML-26) | asked value isn't requested up front; dialog mid-run, WAITING FOR YOU; masked secret; pause at the next node; Continue → PASS; Stop run → FAIL "you stopped it at me" |
| In-app run | two api steps pass through the dev proxy against the fixture API; ui step shows skipped `–` |
| ui steps from the CLI (FML-19) | real Chrome against a fixture form: `fill.<field>` and `sel()`, captures, screenshot saved; wrong assert → JSON `kind: assert`; missing element names the action |

## Bugs these suites have already caught

- `drift` treated a variable base (`base: {apiBase}`) as a path segment. Found by the CLI suite.
- Data wires (FML-20) rebuilt every canvas node on each selection change, which swallowed the double-click that opens a portal. Found by e2e and bisected to FML-20.
- A wire dropped on an input port sometimes opened the field picker instead: React Flow snapped to the control-flow handle beside the port. Found by e2e as a 1-in-3 flake.
- Connecting by dropping on a card (not exactly on its handle) did nothing; React Flow only connects within ~20px of a handle. Found by e2e as a zoom-dependent flake.

## Not covered

- Visual appearance (colours, layout pixels). The e2e suite checks behaviour and file text, not looks.
- Live network examples (`examples/*.fml` against httpbin / jsonplaceholder). Run them by hand: `node scripts/run.ts examples/<file>.fml`.
- `fml open` in a real browser: the server is tested over HTTP, the injected script is not driven.
- `fml run --env` against a real Keel (it needs credentials): a stand-in `keel` checks what FML hands it.
- The code graph on Windows, and on Node 22.18.0 exactly (22.24 and 26.10 are what ran).
