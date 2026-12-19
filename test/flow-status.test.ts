// Usage: node test/flow-status.test.ts
//
// Flow status as a person meets it: a flow is new until something proves it,
// proven while the code under it stays the same, and flagged the moment that
// code changes. Real `fml` processes on a temp copy of the Django fixture.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASSWORD, startFixture } from "../scripts/testkit/fixtureServer.ts";
import { cleanup, finish, fixtureCopy, fml, git, json, ok } from "./kit.ts";

interface EnvS {
  env: string;
  state: string;
  by: string;
  source: string;
  commit?: string;
  note?: string;
  changedParts?: string[];
}
interface FlowS {
  flow: string;
  scope: { symbols: number; files: number };
  envs: EnvS[];
}

const fx = await startFixture();
const root = fixtureCopy("django", { git: true });
const CHECKOUT = "fml/flows/checkout.fml#main";
const who = { LORE_ACTOR: "tester" };
const statusOf = async (flow: string): Promise<FlowS> => {
  const r = json<{ flows: FlowS[] }>(await fml(["flow", "status", "--json"], root));
  const f = r.flows.find((x) => x.flow === flow);
  if (!f) throw new Error(`no ${flow} in ${JSON.stringify(r.flows.map((x) => x.flow))}`);
  return f;
};
const edit = (file: string, from: string, to: string): void => {
  const p = join(root, file);
  const s = readFileSync(p, "utf8");
  if (!s.includes(from)) throw new Error(`${file} has no ${from}`);
  writeFileSync(p, s.replace(from, to));
};

writeFileSync(
  join(root, "fml/flows/login.fml"),
  `@meta\n  title: Login\n  base: {apiBase}\n\n@nodes\n  login = api\n\n@node login {\n  method: POST\n  path: /login\n  body: {"password":"{password}"}\n  expect: 200\n}\n`,
);

try {
  console.log("a flow nobody has proven");
  {
    const c = await statusOf(CHECKOUT);
    ok("is new: no environment has anything recorded", c.envs.length === 0, c);
    ok("it knows the code it reaches: the views, and the pricing code the quote view calls", c.scope.symbols >= 3 && c.scope.files >= 2, c.scope);
    const scope = await fml(["flow", "scope", "checkout"], root);
    ok("scope lists that code by name", scope.code === 0 && scope.out.includes("OrderViewSet") && scope.out.includes("PriceEngine"), scope.out);
    ok("…and follows calls below the view (apply_discount)", scope.out.includes("apply_discount"), scope.out);
    ok("tests are not part of a flow's code", !scope.out.includes("test_pricing"), scope.out);
    ok("nothing is written until something is recorded", !existsSync(join(root, "fml/status.json")));
    const text = await fml(["flow", "status"], root);
    ok("the text says it is new", text.code === 0 && text.out.includes("new: nothing has proven it yet"), text.out);
  }

  console.log("marking a flow as working in production");
  {
    ok("mark needs an environment", (await fml(["flow", "mark", "checkout"], root)).code === 2);
    ok("an unknown flow is a usage error", (await fml(["flow", "mark", "nope", "--env", "production"], root)).code === 2);
    const m = await fml(["flow", "mark", "checkout", "--env", "production", "--note", "checked by hand after release"], root, who);
    ok("mark records it", m.code === 0 && m.out.includes("proven in production"), m.out + m.err);
    const c = await statusOf(CHECKOUT);
    const p = c.envs.find((e) => e.env === "production");
    ok("it is proven in production, with who, how and the note", p?.state === "proven" && p.by === "tester" && p.source === "mark" && p.note === "checked by hand after release", c);
    ok("…and the commit it was proven at", typeof p?.commit === "string" && p.commit.length >= 7, p);
    ok("staging is still unproven: environments are separate", !c.envs.some((e) => e.env === "staging"));
    const before = readFileSync(join(root, "fml/status.json"), "utf8");
    ok("the file holds hashes and names, no source text", !before.includes("apply_discount(") && before.includes('"fingerprint"'));
    const again = await fml(["flow", "mark", "checkout", "--env", "production", "--note", "checked by hand after release"], root, who);
    ok("marking the same thing again changes nothing", again.out.includes("already recorded") && readFileSync(join(root, "fml/status.json"), "utf8") === before);
  }

  console.log("touching code under a proven flow");
  {
    edit("accounts/models.py", "class", "# a comment\nclass");
    ok("editing code the flow does not reach leaves it proven", (await statusOf(CHECKOUT)).envs[0]?.state === "proven");
    git(root, "add", "-A");
    git(root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "unrelated");

    edit("shop/pricing.py", "return total * (100 - percent) / 100", "return total * (100 - percent) / 100.0");
    const c = await statusOf(CHECKOUT);
    const p = c.envs.find((e) => e.env === "production");
    ok("editing a function two calls below the view flags the flow as changed", p?.state === "changed", c);
    ok("…and names what differs", p?.changedParts?.some((x) => x.includes("apply_discount")) === true && !p.changedParts.some((x) => x.includes("ProductViewSet")), p);
    const text = await fml(["flow", "status", "checkout"], root);
    ok("the text says changed since proven, and what differs", text.out.includes("changed since it was proven") && text.out.includes("differs:") && text.out.includes("apply_discount"), text.out);

    const ch = await fml(["graph", "changed", "--json"], root);
    const cj = json<{ review: string[]; provenTouched: { flow: string; env: string; changedParts: string[] }[] }>(ch);
    ok("fml graph changed warns that the diff touches a proven flow", cj.provenTouched.some((t) => t.flow === CHECKOUT && t.env === "production") && (cj.review[0] ?? "").includes("proven flow"), cj.review);
    ok("…in the text output too", (await fml(["graph", "changed"], root)).out.includes("changes code under 1 proven flow(s)"));
    const st = json<{ ok: boolean; items: { level: string; id: string; text: string }[] }>(await fml(["status", "--json"], root));
    ok("fml status carries the warning (a warning, not an error)", st.ok && st.items.some((i) => i.level === "warn" && i.id === "flows-changed" && i.text.includes(CHECKOUT)), st.items);

    edit("shop/pricing.py", "/ 100.0", "/ 100");
    ok("putting the code back makes it proven again", (await statusOf(CHECKOUT)).envs[0]?.state === "proven");

    edit("fml/flows/checkout.fml", "expect: 201", "expect: 200,201");
    const f = (await statusOf(CHECKOUT)).envs[0];
    ok("editing the flow itself also counts as changed", f?.state === "changed" && f.changedParts?.includes("the flow file") === true, f);
    edit("fml/flows/checkout.fml", "expect: 200,201", "expect: 201");
  }

  console.log("a run is evidence");
  {
    const LOGIN = "fml/flows/login.fml#main";
    const inputs = { FML_VAR_apiBase: fx.url, FML_SECRET_password: PASSWORD, ...who };
    ok("a dry run proves nothing", (await fml(["run", "login", "--dry"], root, inputs)).code === 0 && (await statusOf(LOGIN)).envs.length === 0);
    const r = await fml(["run", "login", "--json"], root, inputs);
    ok("the run passes", r.code === 0, r.out + r.err);
    const l = await statusOf(LOGIN);
    ok("a passing run with no --env proves the flow in `local`", l.envs.length === 1 && l.envs[0]?.env === "local" && l.envs[0].state === "proven" && l.envs[0].source === "run", l);
    const fail = await fml(["run", "login", "--json"], root, { ...inputs, FML_SECRET_password: "wrong" });
    ok("a failing run makes it failing", fail.code === 1 && (await statusOf(LOGIN)).envs[0]?.state === "failing");
    await fml(["run", "login", "--json"], root, inputs);
    ok("the next passing run makes it proven again", (await statusOf(LOGIN)).envs[0]?.state === "proven");
    ok("the run did not disturb another flow's evidence", (await statusOf(CHECKOUT)).envs[0]?.state === "proven");
    ok("--env filters the listing", json<{ flows: FlowS[] }>(await fml(["flow", "status", "--env", "production", "--json"], root)).flows.find((f) => f.flow === LOGIN)?.envs.length === 0);
  }

  console.log("failing by hand, and forgetting");
  {
    await fml(["flow", "mark", "checkout", "--env", "staging", "--failed", "--note", "quote returns 500"], root, who);
    const s = (await statusOf(CHECKOUT)).envs.find((e) => e.env === "staging");
    ok("mark --failed records a failure in that environment only", s?.state === "failing" && (await statusOf(CHECKOUT)).envs.find((e) => e.env === "production")?.state === "proven", s);
    ok("forget --env drops one environment", (await fml(["flow", "forget", "checkout", "--env", "staging"], root)).code === 0 && (await statusOf(CHECKOUT)).envs.length === 1);
    ok("forget drops the rest", (await fml(["flow", "forget", "checkout"], root)).out.includes("forgot") && (await statusOf(CHECKOUT)).envs.length === 0);
    ok("forgetting nothing says so", (await fml(["flow", "forget", "checkout"], root)).out.includes("nothing was recorded"));
    ok("fml flow with no subcommand prints its usage", (await fml(["flow"], root)).code === 2);
  }
} finally {
  await fx.close();
  cleanup();
}
finish();
