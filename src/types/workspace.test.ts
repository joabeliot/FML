// Usage: node src/types/workspace.test.ts
import { mapTypeOf } from "../fml/index.ts";
import { fileKey, freeKey, importFile, migrateWorkspace } from "./workspace.ts";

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

const OLD_ROADMAP = "# my plan\n@nodes\n  start = milestone\n  ship = feature\n@flow\n  start -> ship\n";

// 1. keys -----------------------------------------------------------------------
{
  eq("a .fml path is keyed by its base name", fileKey("./screens/auth.fml"), "auth");
  eq("a legacy .rml path loses its extension too", fileKey("plans/roadmap.rml"), "roadmap");
  eq("freeKey takes the name when it's free", freeKey({}, "roadmap"), "roadmap");
  eq("…and counts up when it isn't", freeKey({ roadmap: "", roadmap2: "" }, "roadmap"), "roadmap3");
}

// 2. opening files by name --------------------------------------------------------
{
  const legacy = importFile("life.rml", OLD_ROADMAP);
  eq("a .rml file is stored without its extension", legacy.key, "life");
  eq("…and tagged, so it's still a roadmap", mapTypeOf(legacy.text), "roadmap");
  ok("its own text is kept", legacy.text.startsWith("# my plan\n") && legacy.text.endsWith(OLD_ROADMAP.slice("# my plan\n".length)));
  const flow = importFile("auth.fml", "@nodes\n  Login = page\n");
  eq("a .fml file is taken as written", flow, { key: "auth", text: "@nodes\n  Login = page\n" });
  const tagged = "@meta\n  type: roadmap\n@nodes\n  a = feature\n";
  eq("an already-tagged .rml isn't tagged twice", importFile("a.rml", tagged).text, tagged);
}

// 3. workspaces saved before the type tag -----------------------------------------
{
  const flow = "@nodes\n  Login = page\n";
  const before = { files: { sample: flow, "roadmap.rml": OLD_ROADMAP, "life.rml": OLD_ROADMAP }, entry: "sample" };
  const after = migrateWorkspace(before);
  eq("roadmaps are re-keyed without .rml", Object.keys(after.files).sort(), ["life", "roadmap", "sample"]);
  ok("each is tagged type: roadmap", mapTypeOf(after.files.roadmap!) === "roadmap" && mapTypeOf(after.files.life!) === "roadmap");
  eq("flows are untouched", after.files.sample, flow);
  eq("the entry is kept", after.entry, "sample");
  eq("the old workspace object isn't mutated", Object.keys(before.files).sort(), ["life.rml", "roadmap.rml", "sample"]);

  const clash = migrateWorkspace({ files: { roadmap: flow, "roadmap.rml": OLD_ROADMAP }, entry: "roadmap" });
  eq("a roadmap never lands on top of a flow of the same name", Object.keys(clash.files).sort(), ["roadmap", "roadmap2"]);
  eq("…the flow keeps its text", clash.files.roadmap, flow);
  eq("…and the roadmap is the renamed one", mapTypeOf(clash.files.roadmap2!), "roadmap");

  const current = { files: { sample: flow }, entry: "sample" };
  ok("a workspace with nothing to migrate comes back as the same object", migrateWorkspace(current) === current);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
