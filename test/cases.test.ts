// Usage: node test/cases.test.ts
//
// The case catalogue as a person meets it: every case points at a test or a flow step, or
// says GAP; `fml cases` says so the moment a proof stops existing.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { titledTestExists, testExists } from "../cli/commands/cases.ts";
import { cleanup, finish, fixtureCopy, fml, json, ok } from "./kit.ts";

interface Report {
  ok: boolean;
  cases: number;
  proven: number;
  gaps: Record<string, number>;
  broken: { id: string; line: number; message: string }[];
  unproven?: { id: string; flow: string; state: string }[];
  byArea: { area: string; cases: number; proven: number; gaps: number }[];
}

const root = fixtureCopy("django");
const write = (text: string): void => writeFileSync(join(root, "fml", "cases.md"), text);
const GOOD = `# Cases: shop

## Pricing
- [SHOP-PRICE-001] A discount lowers the price :: test: shop/tests/test_pricing.py::PricingTests.test_discount
- [SHOP-PRICE-002] A quote comes from the engine :: test: shop/tests/test_pricing.py::PricingTests.test_engine_quotes :: flow: fml/flows/checkout.fml#quote
- [SHOP-PRICE-003] A price is never negative :: GAP P1 (F-SHOP-002)

## Sign-in
- [SHOP-AUTH-001] Signing in gives a token :: flow: fml/flows/checkout.fml#login
- [SHOP-AUTH-002] Ten wrong passwords lock the account :: GAP P0
`;

console.log("a sound catalogue");
write(GOOD);
let r = await fml(["cases", "--json"], root);
let rep = json<Report>(r);
ok("exit 0", r.code === 0, r);
ok("counts cases, proven and gaps by severity", rep.cases === 5 && rep.proven === 3 && rep.gaps.P0 === 1 && rep.gaps.P1 === 1, rep);
ok("counts by area", rep.byArea.length === 2 && rep.byArea[0]?.area === "Pricing" && rep.byArea[0]?.gaps === 1, rep.byArea);
r = await fml(["cases", "--gaps"], root);
ok("the one-line summary", r.out.includes("5 case(s), 3 proven, 2 gap(s) (P0 1, P1 1)"), r.out);
ok("--gaps lists them worst first with the finding", r.out.indexOf("SHOP-AUTH-002") < r.out.indexOf("SHOP-PRICE-003") && r.out.includes("(F-SHOP-002)"), r.out);

console.log("\nproofs that stopped existing");
write(
  GOOD.replace("PricingTests.test_discount", "PricingTests.test_renamed")
    .replace("checkout.fml#login", "checkout.fml#signIn")
    .replace("shop/tests/test_pricing.py::PricingTests.test_engine_quotes", "shop/tests/gone.py::X.test_y"),
);
r = await fml(["cases", "--json"], root);
rep = json<Report>(r);
ok("exit 1", r.code === 1, r.code);
const said = rep.broken.map((b) => `${b.id}: ${b.message}`).join("\n");
ok("names the missing test", said.includes("SHOP-PRICE-001: no test PricingTests.test_renamed in shop/tests/test_pricing.py"), said);
ok("names the missing flow step", said.includes("SHOP-AUTH-001: no step signIn in fml/flows/checkout.fml"), said);
ok("names the missing file", said.includes("SHOP-PRICE-002: no file shop/tests/gone.py"), said);
ok("and nothing else", rep.broken.length === 3, rep.broken);

console.log("\na catalogue that is itself wrong");
write(`## A
- [SHOP-A-001] First use :: GAP P3
- [SHOP-A-001] The id again :: GAP P2
- [SHOP-A-002] Both :: GAP P2 :: flow: fml/flows/checkout.fml#quote
- [SHOP-A-003] Nonsense proof :: maybe later
- [shop-a-004] bad id :: GAP P1
- [SHOP-A-005] no separator
`);
rep = json<Report>(await fml(["cases", "--json"], root));
const wrong = rep.broken.map((b) => b.message).join("\n");
ok("an id used twice", wrong.includes("id already used on line 2"), wrong);
ok("a proof and GAP together", wrong.includes("both a proof and GAP"), wrong);
ok("a proof it cannot read", wrong.includes('cannot read the proof "maybe later"'), wrong);
ok("lines not in the format", (wrong.match(/not in the case format/g) ?? []).length === 2, wrong);

console.log("\nno catalogue");
writeFileSync(join(root, "fml", "cases.md"), "");
r = await fml(["cases", "--file", "fml/none.md"], root);
ok("says where to write one, exit 2", r.code === 2 && r.err.includes("no fml/none.md"), r);

console.log("\nflow proofs in an environment");
write(GOOD);
rep = json<Report>(await fml(["cases", "--json", "--env", "staging"], root));
ok("a case resting only on an unproven flow is named", rep.unproven?.length === 1 && rep.unproven[0]?.id === "SHOP-AUTH-001" && rep.unproven[0]?.state === "new", rep.unproven);
ok("which is not an error by default", rep.ok === true);
r = await fml(["cases", "--env", "staging", "--strict"], root);
ok("--strict makes it one", r.code === 1 && r.out.includes("rest on a flow not proven in staging"), r);

console.log("\nhow runners name tests");
const py = "class OtpTests(TestCase):\n    def test_wrong_code(self):\n        pass\n\ndef test_plain():\n    pass\n";
ok("python Class.method", testExists(py, "OtpTests.test_wrong_code") && testExists(py, "test_plain"));
const gen = "class TenantTests(TestCase):\n    pass\n\nfor name in ROUTES:\n    setattr(TenantTests, f'test_{name}__signed_out_is_refused', make(name))\n";
ok("python tests made in a loop", testExists(gen, "TenantTests.test_funds__signed_out_is_refused") && !testExists(gen, "TenantTests.test_funds__other") && !testExists(gen, "Other.test_funds__signed_out_is_refused"));
ok("python wrong class or method", !testExists(py, "Other.test_wrong_code") && !testExists(py, "OtpTests.test_other"));
const js = `describe("session renewal", () => {\n  it("reads a token's own expiry", () => {})\n  it.each(rows)("is turned away from %s", () => {})\n  describe('inner', () => { test(\`sends \${n} rows\`, () => {}) })\n})`;
ok("jest describe + it", testExists(js, `"session renewal reads a token's own expiry"`));
ok("jest it.each", testExists(js, `"session renewal is turned away from /activity (app/page.tsx)"`));
ok("jest nested with a template", testExists(js, `"session renewal inner sends 3 rows"`));
ok("jest it.each with an empty value", testExists(`describe("d", () => { it.each(["", "0"])("a rent of '%s' cannot be sent", () => {}) })`, `"d a rent of '' cannot be sent"`));
ok("jest a title that is not there", !testExists(js, `"session renewal does something else"`));
const dart = "group('amount box', () {\n  test('GIVE-1 typing over the limit shows the message '\n      'and empties the box', () {});\n  for (final c in cases) { test('$input is sent as $expected', () {}); }\n});";
ok("dart group + test split over lines", titledTestExists(dart, "amount box GIVE-1 typing over the limit shows the message and empties the box"));
ok("dart generated names", titledTestExists(dart, "amount box 25.5 is sent as 25.50"));

cleanup();
finish();
