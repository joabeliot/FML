# Grammars

Tree-sitter grammars compiled to WebAssembly, used by the code graph (`cli/graph/parser.ts`).
They are committed so that `fml graph build` works straight after install: no compiler, no
download, no network.

| File | Language | sha256 (first 16) |
|---|---|---|
| `tree-sitter-dart.wasm` | Dart | `7f5364e4256cf7e5` |
| `tree-sitter-javascript.wasm` | JavaScript, JSX | `63812b9e275d2685` |
| `tree-sitter-python.wasm` | Python | `9056d0fb0c337810` |
| `tree-sitter-rust.wasm` | Rust | `4409921a70d0aa5b` |
| `tree-sitter-tsx.wasm` | TSX | `6aa3b2c70e76f5d4` |
| `tree-sitter-typescript.wasm` | TypeScript | `8515404dceed38e1` |

Source: the npm package `tree-sitter-wasms@0.1.13` (Unlicense, see `LICENSE.tree-sitter-wasms`),
copied unchanged.

## The runtime is pinned

`web-tree-sitter` is pinned to exactly **0.25.10** in `package.json`. These files load on 0.25.x
only: 0.22.6 and 0.24.7 are too old for them, 0.26.7 and 0.27.3 refuse them. Change the runtime
and the grammars together, then run `node test/graph-extract.test.ts`.

## Updating

1. `npm pack tree-sitter-wasms@<version>` in a scratch directory and unpack it.
2. Copy the six `out/tree-sitter-<lang>.wasm` files here.
3. Update the table (`shasum -a 256 grammars/*.wasm`) and the version above.
4. `npm test`. The extractor tests read node types by name, so a grammar that renamed one fails there.
