// Usage: node src/fml/mapType.test.ts
import { declaredMapType, mapTypeOf, parse, withMapType } from "./index.ts";

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail?: string) => {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
};
const eq = <T,>(name: string, actual: T, expected: T) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(name, a === e, `got ${a}, want ${e}`);
};

// 1. reading the type ---------------------------------------------------------
{
  eq("no @meta is a flowmap", mapTypeOf("@nodes\n  a = page\n"), "flowmap");
  eq("@meta without a type is a flowmap", mapTypeOf("@meta\n  title: x\n@nodes\n  a = page\n"), "flowmap");
  eq("type: roadmap is a roadmap", mapTypeOf("@meta\n  title: x\n  type: roadmap\n@nodes\n  a = feature\n"), "roadmap");
  eq("type: flowmap can be said out loud", mapTypeOf("@meta\n  type: flowmap\n"), "flowmap");
  eq("case and a trailing comment don't matter", mapTypeOf("@meta\n  type: Roadmap   # the plan\n"), "roadmap");
  eq("a commented-out type doesn't count", mapTypeOf("@meta\n  # type: roadmap\n  title: x\n"), "flowmap");
  eq("a node's own `type` key isn't the file's", mapTypeOf("@nodes\n  a = page\n@node a {\n  type: roadmap\n}\n"), "flowmap");
  eq("only the file's own @meta counts, not a later @doc's", mapTypeOf("@nodes\n  a = page\n@doc other\n@meta\n  type: roadmap\n"), "flowmap");
  eq("an unknown value reads as a flowmap", mapTypeOf("@meta\n  type: mindmap\n"), "flowmap");
  eq("…and is reported as written", declaredMapType("@meta\n  type: mindmap\n"), "mindmap");
  eq("no type is undefined", declaredMapType("@meta\n  title: x\n"), undefined);
}

// 2. the parser says so when the type is a typo ---------------------------------
{
  const typo = parse("@meta\n  type: raodmap\n@nodes\n  a = page\n");
  ok("an unknown type is a warning naming the two kinds", typo.warnings.some((w) => w.message.includes('"raodmap"') && w.message.includes("flowmap, roadmap")));
  eq("…not an error", typo.errors, []);
  eq("a known type is silent", parse("@meta\n  type: flowmap\n@nodes\n  a = page\n").warnings, []);
}

// 3. writing the type -----------------------------------------------------------
{
  eq(
    "added to an existing @meta, right under it",
    withMapType("# mine\n@meta\n  title: x\n@nodes\n  a = feature\n", "roadmap"),
    "# mine\n@meta\n  type: roadmap\n  title: x\n@nodes\n  a = feature\n",
  );
  eq(
    "with no @meta, one is added after the leading comments",
    withMapType("# a roadmap\n@nodes\n  a = feature\n", "roadmap"),
    "# a roadmap\n\n@meta\n  type: roadmap\n\n@nodes\n  a = feature\n",
  );
  eq("an existing type is replaced in place, comment kept", withMapType("@meta\n  type: flowmap  # for now\n", "roadmap"), "@meta\n  type: roadmap  # for now\n");
  eq("an empty file gets just the @meta", withMapType("", "roadmap"), "@meta\n  type: roadmap\n");
  const tagged = withMapType("@nodes\n  a = feature\n", "roadmap");
  eq("what it writes reads back", mapTypeOf(tagged), "roadmap");
  eq("writing it twice changes nothing", withMapType(tagged, "roadmap"), tagged);
  eq("CRLF files stay CRLF", withMapType("@meta\r\n  title: x\r\n", "roadmap"), "@meta\r\n  type: roadmap\r\n  title: x\r\n");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
