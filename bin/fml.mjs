#!/usr/bin/env node
// The `fml` command. FML is TypeScript run directly by Node (type stripping),
// so this launcher only makes sure the running Node can do that.

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);

// Children (the flow runner, the MCP server's runs) inherit this: no
// "Type Stripping is an experimental feature" noise on stderr.
const quiet = "--disable-warning=ExperimentalWarning";
if (!(process.env.NODE_OPTIONS ?? "").includes(quiet)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${quiet}`.trim();

if (!process.features.typescript) {
  if (major > 22 || (major === 22 && minor >= 6)) {
    // Node 22.6–22.17: type stripping exists but is behind a flag.
    if (!(process.env.NODE_OPTIONS ?? "").includes("--experimental-strip-types")) {
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
        stdio: "inherit",
        env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS} --experimental-strip-types` },
      });
      process.exit(r.status ?? 1);
    }
  } else {
    console.error(`fml needs Node 22.18 or newer (this is ${process.versions.node}).`);
    process.exit(2);
  }
}

const emit = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
  if (type === "ExperimentalWarning") return;
  return emit.call(process, warning, ...rest);
};

await import("./strip.mjs");
const { main } = await import(pathToFileURL(join(here, "..", "cli", "main.ts")).href);
process.exitCode = await main(process.argv.slice(2));
