# Architecture Overview — F*ML

Rewritten 2026-12-17 for 0.2.0 (the old text described protoarque, the tech-tree idea this
repo started as).

Three things share one language core:

```
                       src/fml/  (+ src/rml/)        zero dependencies, Node and browser
                       parse · lint · variables · run engine · report · drift
                          ▲                 ▲                    ▲
        ┌─────────────────┘                 │                    └──────────────────┐
  the editor (src/)                  the runner scripts                      the fml command
  React 19 + React Flow + dagre      scripts/run.ts, drift.ts, demo.ts       bin/ + cli/
  workspace in localStorage          Node transport, Playwright for ui       run · lint · status · open
  built by Vite → dist/              started by `fml run`                    graph · mcp
  deployed to Firebase                                                              │
  copied to editor/ for `fml open`                                           cli/graph/
                                                                             tree-sitter (grammars/*.wasm)
                                                                             facts → link → query → MAP.md
```

## Rules that hold it together

- `src/fml/` and `src/rml/` take no dependency and never touch the network or the file system:
  the run engine takes its transport as an argument. That is what lets the same code run in the
  browser, in the CLI and under test.
- The editor has no backend. `fml open` does not change that: it serves the same static build
  and injects a script that loads and saves files over loopback.
- `cli/` may read files and start processes; it adds only `web-tree-sitter` and `yaml` at
  run time. Nothing in `src/` imports from `cli/`.
- Everything that runs in Node is TypeScript run directly: erasable syntax only, no build.

## Data

| What | Where |
|---|---|
| A flow | a `.fml` text file; the diagram is a view of it |
| The editor's workspace | `localStorage` (`{ files, entry }`), or the project's files under `fml open` |
| A project's flows | `fml/flows/`, `lore/fml/` (+ `fml/fml.json` `flows`) |
| The code graph | `fml/graph/` (`MAP.md` committed; `graph.json`, `facts.json` ignored) |
| Last run per flow | `fml/.state/runs.json` (ignored) |

## Outside

| Thing | Role |
|---|---|
| Firebase Hosting (`protoarch`) | serves `dist/`: the public editor |
| Lore, Keel | optional siblings: run logging, `--env` variables (`../TOOL-LINK-CONTRACT.md`) |
| An agent host | talks to `fml mcp` over stdio |

Details: `lore/features/cli.md`, `lore/features/code-graph.md`, `lore/ideas/flow-execution.md`.
