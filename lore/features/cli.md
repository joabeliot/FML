# The `fml` command (0.2.0, 2026-12-17)

Joab: "FML to be a proper system that we can use for our system … fml will need a cli …
which the agent can use to test the flows as well." And: a way to link FML, Lore and Keel.

One command, usable from any repo. Everything it does is listed by `fml help`; how to use it
is HOW-TO.md → "FML for agents". This file is the why, and the things that are easy to break.

## Shape

- `bin/fml.mjs` is the launcher; `cli/main.ts` dispatches; one file per command group in
  `cli/commands/`. `fml run` does not reimplement the runner: it starts `scripts/run.ts` once per
  flow with `--report <tmp>` and aggregates. The engine stays in `src/fml/run.ts`.
- **No build step.** FML is TypeScript that Node runs directly (type stripping, Node ≥ 22.18).
  Node refuses to strip types under `node_modules`, which is where
  `npm install -g github:joabeliot/FML` puts the package, so `bin/strip.mjs` registers a load
  hook (`module.registerHooks` + `module.stripTypeScriptTypes`) for FML's own `.ts` files when,
  and only when, FML sits under `node_modules`. Every child process goes through `nodeScript()`
  (`cli/config.ts`), which passes `--import bin/strip.mjs`. `test/install.test.ts` lays the
  package out under a `node_modules/` and runs it, using the `files` list from `package.json`,
  so a file the CLI needs but `files` forgot fails there.
- **There is no npm script named `build`** (it is `build:app`). npm treats a git package that has
  a `build`, `prepare`, `prepack` or install script as one it must build: it runs `npm install` in
  a temp clone, and `npm install -g github:…` then leaves a symlink to that clone, which is
  deleted. Found by installing from GitHub after the first push; `test/install.test.ts` guards it.
- **Runtime dependencies: `web-tree-sitter` and `yaml`.** React, React Flow, dagre and d3 moved to
  devDependencies: Vite bundles them, an install of the CLI should not pull them.
- **The editor ships built** in `editor/` (628 KB, committed), because a package install has no
  `dist/`. `fml open` prefers a fresh `dist/` in a checkout. Refresh with `npm run build:editor`
  at release; nothing checks that `editor/` matches `src/` (ticket filed).

## Decisions

| Decision | Why |
|---|---|
| Flows live in `fml/flows/`; `lore/fml/` is always searched too | `fml/` keeps flows, settings, the graph and run state in one place. The Stablish service repos already keep flows in `lore/fml/`, so that works with no config. `fml new` writes to whichever exists. `fml/fml.json` `flows` adds more. |
| The project root is the nearest ancestor with `.git`, `fml/flows`, `fml/fml.json`, `lore/fml` or `.keel.toml` | So every command works from a subdirectory. `-C <dir>` overrides. |
| `fml run --json` is always the aggregate shape `{tool, ok, actor, env?, summary, flows:[…]}` | One shape for one flow or twenty; each entry carries the runner's own report unchanged. |
| Exit codes 0 / 1 / 2 (ok / a check failed / usage) | The link contract's rule for `status`, applied to every command. |
| With `--env` or `--env-file`, a missing `{apiBase}` is read from env `apiBase` or `API_BASE` | Keel and dotenv files hold `UPPER_SNAKE` names; flows use `{camelCase}`. Only on those two flags (`FML_ENV_INPUTS=1`), so a plain `fml run` never picks up stray environment. Values read this way are redacted as secrets unless they are a bare http(s) URL. |
| `fml status` never builds or refreshes the graph | A session-start hook calls it with a 10 s timeout. It stats files (git's file list, size + mtime, hashing only what differs): ~80 ms on a 660-file Flutter app. |
| `fml open` injects the workspace into the built editor | The editor keeps its workspace in `localStorage`. The server puts a small script before the app's that seeds it from disk, posts changed files back to `/__fml/save` and forwards the runner's requests through `/__fml/proxy` (no CORS wall). No editor code changed. |
| `fml open` is loopback only | Binds 127.0.0.1, refuses any other `Host` (DNS rebinding), refuses cross-origin writes, and writes need a per-session token only the served page has. |

## The link with Lore and Keel (`../TOOL-LINK-CONTRACT.md`)

- §1 actor: `actor()` in `cli/util.ts`. `LORE_ACTOR` → `LORE_USER` → `git config lore.user` → the
  gh login (the `user:` line of the `github.com:` block in gh's `hosts.yml`; the tokens beside it
  are never read) → `git config user.name` → `$USER`. Tests set `GH_CONFIG_DIR` to a path that
  does not exist so they never read this machine's login.
- §2 `fml status [--json]`: `status()` in `cli/commands/basic.ts`. Item ids: `flows`, `never-run`,
  `lint:<file>`, `run:<file>`, `graph`, `graph-missing`, `graph-stale`, `routes`, `routes-untested`,
  `steps-unmatched`. Only lint errors and failing last runs make it not ok.
- §4 lore log: after a run, `lore log add --kind tool "fml run <file> (<env>): 7/7 passed"` or
  `… FAILED at <step> (3/7 passed)`; more than three flows are summed into one line. File names,
  step ids and counts only. `LORE_LOG=0` skips it. Checked against the real lore 0.2.0.
- §5 Keel: `--env E` with `.keel.toml` and `keel` on PATH re-executes `fml run` under
  `keel run -e E -s <service> --` (`FML_KEEL=1` stops a loop). Without either, it says so on
  stderr and uses `--env-file` or the environment. Checked for syntax against keel 0.3.0; the
  tests use a stand-in `keel`, since a real one needs credentials.
- All of it is silent when the other tool is missing.

## Not done

- Nothing verifies `editor/` is the build of the current `src/`.
- `fml open` has no test in a real browser (the server is tested over HTTP).
- Node 22.18.0 exactly was not available to test; 22.24 and 26.10 pass every suite.
- Windows is untested (paths are normalised to `/`, the launcher uses `process.execPath`).
