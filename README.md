# F*ML

**FML — a Flowchart Markup Language for app flows.** Write your navigation and
API journeys as plain text; F\*ML draws them, checks them and runs them. One
command, `fml`, does that from any repo, and also keeps a **code graph** of the
repo so you (or an agent) can ask what a change touches and which flows cover it.

Live at **[protoarch.web.app](https://protoarch.web.app)**.

```
@nodes
  Login     = page
  authLogin = api
  Home      = page
  Denied    = page

@node authLogin {
  method: POST
  path: /auth/login
  capture.token: $.data.token
  expect: 200
}

@flow
  Login -submit> authLogin
  authLogin:
    -200> Home
    -401> Denied {
      note: three strikes locks the account
    }
```

## Install

Node 22.18 or newer. No build step, no compiler.

```bash
npm install -g github:joabeliot/FML
fml --version        # fml 0.2.0
```

From a checkout instead: `npm install && npm link`.

## The `fml` command

```bash
fml new login                  # scaffold fml/flows/login.fml
fml lint                       # parse + semantic checks on every flow
fml run login --env staging    # run it; variables from Keel when the repo has .keel.toml
fml run --affected             # only the flows the current diff touches
fml open                       # the visual editor on this repo's flows (this machine only)

fml graph build                # parse the repo into fml/graph/
fml graph context <file>       # the least to read before changing a file
fml graph impact <target>      # what depends on it: code, routes, flows, tests
fml graph changed              # the same, for the current diff
fml graph gaps                 # routes no flow exercises
fml status                     # flows, lint, last runs, graph freshness
fml mcp install                # give the same tools to an agent over MCP
```

Flows live in **`fml/flows/`** or **`lore/fml/`** (both are searched, recursively, with no
config); an explicit path always works. The graph reads Python (Django, DRF, Flask, FastAPI),
Dart (Flutter, go_router), TypeScript/JavaScript (Express, Hono, Workers, React) and Rust
(axum, actix). Every edge says how sure it is: `exact`, `likely` or `name-only`.

The full guide, written for agents and people alike, is
**[HOW-TO.md → FML for agents](HOW-TO.md#fml-for-agents)**. FML also links with
[Lore](https://github.com/joabeliot/lore) (runs are logged) and
[Keel](https://github.com/joabeliot/keel) (`--env` variables); both are optional.

## Why

Flow diagrams rot because they live in a drawing tool, disconnected from the
thing they describe. FML is text: it diffs, it reviews, an LLM can write it, and
one file can hold the whole app. The diagram is a *view* of the source, not the
artifact.

Flows are **executable**: `fml run` fires the requests in order, threads captured
values between them and asserts the responses. The diagram is the test. See
[`lore/ideas/flow-execution.md`](lore/ideas/flow-execution.md).

## The language

Full reference: **[HOW-TO.md](HOW-TO.md)**.

| Section | Purpose |
|---|---|
| `@meta` | title, version, `base:` URL |
| `@vars` | default values for `{name}` interpolation |
| `@nodes` | the roster — `<id> = <type>` |
| `@node <id> { }` | metadata for one node |
| `@flow` | the arrows, inline or grouped |
| `@doc <name>` | more than one diagram in one file |
| `@fof <path>` | pull in another `.fml` file (no extension — it's always `.fml`) |

Six node types carry the meaning: `page`, `api`, `decision`, `event`, `flow`, `ui`.
Anything else draws but warns.

## Development

```bash
npm install
npm run dev        # vite dev server
npm test           # 21 suites: language, editor logic, the CLIs, the code graph, MCP (no internet)
npm run test:e2e   # the dashboard, end to end, in Chrome via Playwright (--headed to watch)
npm run test:all   # test + build + e2e — before any release
npm run demo -- examples/shop.fml   # structural read, no canvas needed
npm run build:app  # tsc -b && vite build (not named `build`: see lore/features/cli.md)
npm run build:editor   # build, then refresh editor/ (the built copy `fml open` serves from an install)
node bin/fml.mjs …     # the CLI from the checkout
```

No backend, no database, no auth — the workspace lives in `localStorage`.
Node 22 runs the `.ts` files directly, so the tests and the demo CLI need no
build step.

### Layout

```
bin/ cli/       the `fml` command: flows, the code graph (cli/graph/), the MCP server
grammars/       tree-sitter grammars (WebAssembly) the code graph parses with
editor/         the built editor, committed so `fml open` works from an install
test/           code graph, CLI, MCP and install suites + fixture projects
src/fml/        the language: parser, node-type standard, stats. Zero deps.
src/lib/        write-back text surgery, layout, React Flow mapping, styling
src/components/ canvas, sidebar, toolbar, property panel, source editor
examples/       reference .fml files — all parse clean under strict
lore/           project memory: mission, context, decisions, ideas
```

## Deploy

Firebase Hosting, project `protoarch`, serving `dist/`:

```bash
npm run build:app
npx firebase-tools deploy --only hosting --project protoarch
```

Every deploy is paired with a commit and push to `main`.
