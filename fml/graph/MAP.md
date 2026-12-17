# Code map

Written by `fml graph build`; do not edit by hand. It lists what the code graph knows about this
repo's surface: routes, the code behind them, and the flows that exercise them. The full graph
(callers, impact, tests) is rebuilt from source on any machine with `fml graph build`.

## Routes

| Route | Methods | Handler | Flows |
|---|---|---|---|
| `/__fml/proxy` | any | `cli/commands/open.ts::startOpenServer` | — |
| `/__fml/save` | any | `cli/commands/open.ts::startOpenServer` | — |

## Routes with no flow

- `ANY /__fml/proxy` → `cli/commands/open.ts::startOpenServer`
- `ANY /__fml/save` → `cli/commands/open.ts::startOpenServer`

## Flows

- `examples/app.fml#main`: no route in this repo
- `examples/ask.fml#main`: no route in this repo
- `examples/assertions.fml#main`: no route in this repo
- `examples/auth.fml#main`: no route in this repo
- `examples/branching.fml#main`: no route in this repo
- `examples/bytes.fml#main`: no route in this repo
- `examples/conditional-get.fml#main`: no route in this repo
- `examples/fof/app.fml#main`: no route in this repo
- `examples/fof/auth.fml#main`: no route in this repo
- `examples/fof/checkout.fml#main`: no route in this repo
- `examples/fof/payment.fml#main`: no route in this repo
- `examples/long-chain.fml#main`: no route in this repo
- `examples/multi-host.fml#main`: no route in this repo
- `examples/multi.fml#account`: no route in this repo
- `examples/multi.fml#checkout`: no route in this repo
- `examples/multi.fml#main`: no route in this repo
- `examples/run.fml#main`: no route in this repo
- `examples/shop.fml#main`: no route in this repo
- `examples/ui.fml#main`: no route in this repo

## Hubs

The most depended-on symbols (alphabetical). A change here travels: run `fml graph impact <name>` first.

- `cli/config.ts::loadConfig`
- `cli/graph/query.ts::GraphIndex`
- `cli/graph/types.ts::Confidence`
- `cli/graph/types.ts::GraphNode`
- `cli/util.ts::Args`
- `editor/assets/index-CGqRVu5E.js::An`
- `editor/assets/index-CGqRVu5E.js::Be`
- `editor/assets/index-CGqRVu5E.js::Cn`
- `editor/assets/index-CGqRVu5E.js::Ph`
- `editor/assets/index-CGqRVu5E.js::gt`
- `editor/assets/index-CGqRVu5E.js::lt`
- `editor/assets/index-CGqRVu5E.js::sn`
- `editor/assets/index-CGqRVu5E.js::tt`
- `editor/assets/index-CGqRVu5E.js::yt`
- `src/fml/run.ts::StepResult`
- `src/fml/types.ts::FmlDoc`
- `src/fml/types.ts::FmlEdge`
- `src/fml/types.ts::FmlIssue`
- `src/fml/types.ts::FmlNode`
- `src/types/chart.ts::FmlFlowNode`
