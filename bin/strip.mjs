// Lets FML's own .ts files run when FML is installed as a package.
//
// Node runs TypeScript directly (type stripping) but refuses to for files under
// node_modules — which is exactly where `npm install -g github:joabeliot/FML`
// puts FML. This hook strips the types itself, for FML's files only, so the
// install needs no build step and no compiler. In a checkout it does nothing.

import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const home = join(dirname(fileURLToPath(import.meta.url)), "..");
const prefix = pathToFileURL(home + sep).href;
const packaged = home.split(sep).includes("node_modules");

if (packaged && typeof nodeModule.registerHooks === "function" && typeof nodeModule.stripTypeScriptTypes === "function") {
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith(prefix) && url.endsWith(".ts") && !url.slice(prefix.length).includes("node_modules/")) {
        const source = nodeModule.stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"));
        return { format: "module", source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

export const STRIP = fileURLToPath(import.meta.url);
