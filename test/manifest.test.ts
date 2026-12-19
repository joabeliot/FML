// Usage: node test/manifest.test.ts
//
// `fml manifest`: the project's flows compiled to what a running service needs,
// and the two calls FML makes to a flow registry (a stand-in http server here).

import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { cleanup, finish, fixtureCopy, fml, json, ok } from "./kit.ts";

interface Step {
  id: string;
  method: string;
  route: string;
  expect: string;
  allowed: string[];
  matched: boolean;
}
interface Flow {
  id: string;
  title: string;
  origin: string;
  fingerprint: string;
  steps: Step[];
}
interface Manifest {
  service: string;
  commit: string;
  flows: Flow[];
}

const root = fixtureCopy("django", { git: true });
const read = (): Manifest => JSON.parse(readFileSync(join(root, "fml/manifest.json"), "utf8")) as Manifest;

// a stand-in registry: remembers what it was sent, answers /flows
const got: { method: string; url: string; auth: string; body: string }[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    got.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization ?? "", body });
    res.setHeader("content-type", "application/json");
    if (req.url === "/manifests") res.end(JSON.stringify({ ok: true, flows: 5 }));
    else if ((req.url ?? "").startsWith("/flows")) res.end(JSON.stringify({ deployed: { commit: "abc1234", seenAt: "2026-01-01T10:00:00.000Z" }, flows: [
      { id: "fml/flows/checkout.fml#main", title: "Checkout", origin: "authored", state: "degraded", score: 0.8, requests: 90, steps: [{ id: "quote", expected: 70, allowed: 0, unexpected: 20 }] },
      { id: "generated:/health/", title: "ANY /health/", origin: "generated", state: "proven", score: 0.99, requests: 400, steps: [] },
    ] }));
    else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

try {
  console.log("the manifest");
  {
    writeFileSync(join(root, "fml/flows/checkout.fml"), readFileSync(join(root, "fml/flows/checkout.fml"), "utf8").replace("  login -200> products", "  login -200> products\n  login -401,429> Done"));
    const r = await fml(["manifest", "--service", "shop", "--json"], root);
    const j = json<{ flows: number; authored: number; generated: number; service: string }>(r);
    ok("fml manifest writes fml/manifest.json and says what is in it", r.code === 0 && j.service === "shop" && j.authored === 1 && j.generated === j.flows - 1, j);
    const m = read();
    const checkout = m.flows.find((f) => f.id === "fml/flows/checkout.fml#main");
    ok("an authored flow lists its steps with the repo's route patterns", checkout?.steps.map((s) => `${s.method} ${s.route}`).join() === "POST /api/auth/login/,GET /api/shop/products/,POST /api/shop/orders/,POST /api/shop/orders/{pk}/quote/", checkout?.steps);
    ok("each step carries what the flow expects", checkout?.steps.find((s) => s.id === "order")?.expect === "201" && checkout.steps.every((s) => s.matched));
    ok("statuses on a step's other arrows are allowed, not failures", checkout?.steps.find((s) => s.id === "login")?.allowed.join() === "401,429", checkout?.steps[0]);
    writeFileSync(join(root, "fml/flows/browse.fml"), "@nodes\n  login = api\n  products = api\n@node login {\n  method: POST\n  path: /api/auth/login/\n  expect: 200\n}\n@node products {\n  method: GET\n  path: /api/shop/products/\n  expect: 200,304\n}\n@flow\n  login -200> products\n");
    await fml(["manifest", "--service", "shop"], root);
    const two = read();
    const stepOf = (flow: string, step: string): Step | undefined => two.flows.find((f) => f.id === flow)?.steps.find((s) => s.id === step);
    ok("a status one flow declares for an endpoint is allowed in every flow that uses it", stepOf("fml/flows/browse.fml#main", "login")?.allowed.join() === "401,429", stepOf("fml/flows/browse.fml#main", "login"));
    ok("…including a status another flow expects there", stepOf("fml/flows/checkout.fml#main", "products")?.allowed.join() === "304" && stepOf("fml/flows/browse.fml#main", "products")?.allowed.length === 0);
    const gen = m.flows.filter((f) => f.origin === "generated");
    ok("every route no flow covers gets a one-step generated flow", gen.some((f) => f.id === "generated:/health/") && gen.some((f) => f.id === "generated:/api/auth/me/") && !gen.some((f) => f.id.includes("/api/auth/login/")), gen.map((f) => f.id));
    ok("a generated flow treats success as expected and client errors as neutral", gen[0]?.steps[0]?.expect === "2xx,3xx" && gen[0].steps[0].allowed.join() === "4xx");
    ok("it carries the commit, and a fingerprint per flow", /^[0-9a-f]{7,}$/.test(m.commit) && m.flows.every((f) => f.fingerprint.length >= 12));
  }

  console.log("fingerprints follow the code");
  {
    const before = read();
    const p = join(root, "shop/pricing.py");
    writeFileSync(p, readFileSync(p, "utf8").replace("/ 100", "/ 100.0"));
    await fml(["manifest", "--service", "shop"], root);
    const after = read();
    const fp = (m: Manifest, id: string): string | undefined => m.flows.find((f) => f.id === id)?.fingerprint;
    ok("editing code under a flow changes that flow's fingerprint", fp(before, "fml/flows/checkout.fml#main") !== fp(after, "fml/flows/checkout.fml#main"));
    ok("…and no other flow's", fp(before, "generated:/health/") === fp(after, "generated:/health/") && fp(before, "generated:/api/auth/me/") === fp(after, "generated:/api/auth/me/"));
  }

  console.log("the registry");
  {
    ok("--push without a registry is a usage error", (await fml(["manifest", "--push"], root)).code === 2);
    const p = await fml(["manifest", "--service", "shop", "--push"], root, { FML_REGISTRY_URL: url, FML_REGISTRY_KEY: "k-ci" });
    const sent = got.find((g) => g.url === "/manifests");
    ok("--push posts the manifest with the key", p.code === 0 && sent?.method === "POST" && sent.auth === "Bearer k-ci" && (JSON.parse(sent.body) as Manifest).service === "shop", p.out + p.err);
    const l = await fml(["flow", "live", "--env", "staging", "--service", "shop"], root, { FML_REGISTRY_URL: url, FML_REGISTRY_KEY: "k-read" });
    ok("flow live asks the registry for this service and environment", got.some((g) => g.url === "/flows?service=shop&env=staging" && g.auth === "Bearer k-read"));
    ok("it shows the state, and the failing step of a degraded flow", l.out.includes("degraded") && l.out.includes("step quote: 20 unexpected of 90"), l.out);
    ok("healthy generated flows are folded away unless --all", l.out.includes("1 healthy or idle generated flow(s) hidden") && (await fml(["flow", "live", "--env", "staging", "--service", "shop", "--all"], root, { FML_REGISTRY_URL: url })).out.includes("ANY /health/"));
    ok("flow live needs --env", (await fml(["flow", "live"], root, { FML_REGISTRY_URL: url })).code === 2);
    ok("a registry that is not there is an error, not a crash", (await fml(["flow", "live", "--env", "staging"], root, { FML_REGISTRY_URL: "http://127.0.0.1:9" })).code === 1);
  }
} finally {
  server.close();
  cleanup();
}
finish();
