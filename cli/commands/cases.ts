// fml cases — the case catalogue (fml/cases.md): every behaviour a project relies on, and what proves it.
//
//   - [CORE-AUTH-001] A wrong code is refused :: test: apps/identity/test_otp.py::OtpTests.test_wrong_code
//   - [CORE-AUTH-002] A code works once :: flow: fml/flows/sign-in.fml#verifyAgain
//   - [CORE-AUTH-003] Ten wrong codes lock the number :: GAP P1 (F-CORE-004)
//
// A case is proven by a test that exists, a flow step that exists, or it is an honest GAP.
// `fml cases` checks that every proof still points at something real (exit 1 if not) and counts.
// With --env E, a flow proof also has to be proven in that environment (fml/status.json).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../../src/fml/parse.ts";
import { readStatus } from "../flowstatus.ts";
import { UsageError, has, str, type Args } from "../util.ts";

export interface Proof {
  kind: "test" | "flow";
  file: string;
  name: string;
  ok: boolean;
  why?: string;
}
export interface Case {
  id: string;
  line: number;
  area: string;
  text: string;
  gap?: string; // severity, e.g. "P1"
  finding?: string;
  proofs: Proof[];
}
export interface CasesReport {
  tool: "fml";
  file: string;
  ok: boolean;
  cases: number;
  proven: number;
  gaps: Record<string, number>;
  broken: { id: string; line: number; message: string }[];
  unproven?: { id: string; flow: string; state: string }[];
  byArea: { area: string; cases: number; proven: number; gaps: number }[];
  list?: Case[];
}

const CASE_LINE = /^- \[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\]\s+(.+?)\s+::\s*(.+)$/;

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Is a test of this name defined in this file? Reads text, so it works for any language. */
export function testExists(src: string, name: string): boolean {
  const quoted = name.match(/^["'`](.+)["'`]$/);
  if (quoted) return src.includes(quoted[1]!) || titledTestExists(src, quoted[1]!);
  const parts = name.split(".");
  const fn = parts[parts.length - 1]!;
  const defined = new RegExp(`(^|[^A-Za-z0-9_])(def|async def|void|Future<void>|function|fun|fn|func)\\s+${escape(fn)}\\s*[(<]`, "m");
  const called = new RegExp(`(test|it|testWidgets|blocTest|describe|group)(\\.[a-z]+)?(<[^>]*>)?\\(\\s*["'\`]${escape(fn)}["'\`]`);
  if (!defined.test(src) && !called.test(src)) return generatedTestExists(src, parts);
  if (parts.length === 1) return true;
  const cls = parts[parts.length - 2]!;
  return new RegExp(`(^|[^A-Za-z0-9_])(class|describe\\(|group\\()\\s*["'\`]?${escape(cls)}[^A-Za-z0-9_]`, "m").test(src);
}

/** Python tests made in a loop: `setattr(SomeTests, f'test_{name}__signed_out_is_refused', fn)`.
 *  The name exists at run time only, so match it against the template. */
function generatedTestExists(src: string, parts: string[]): boolean {
  const fn = parts[parts.length - 1]!;
  const cls = parts.length > 1 ? parts[parts.length - 2]! : undefined;
  for (const m of src.matchAll(/setattr\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*,\s*[fF]?(["'])((?:(?!\2).)+)\2/g)) {
    if (cls !== undefined && m[1] !== cls && m[1] !== "cls") continue;
    const pattern = m[3]!
      .split(/(\{[^}]*\})/)
      .map((piece, i) => (i % 2 === 1 ? "[A-Za-z0-9_]+" : escape(piece)))
      .join("");
    if (new RegExp(`^${pattern}$`).test(fn)) return true;
  }
  return false;
}

/** Runners name a test by its groups and its own title joined with spaces ("describe title test title").
 *  True when `full` can be cut into titles this file declares, in any nesting, up to 6 deep. A title built
 *  from variables (`$x is sent as $y`, `${a}`) matches whatever the variables became. */
export function titledTestExists(src: string, full: string): boolean {
  const titles: RegExp[] = [];
  // 'a long title ' 'split over two lines' is one title; so is "a" + "b".
  const joined = src.replace(/(["'])\s*\+?\s*\n\s*\1/g, "");
  // describe("…"), test('…'), it.each(rows)("… %s"), blocTest<A, B>('…')
  const call = /(?:(?:describe|it|test|group|testWidgets|blocTest)(?:\.[A-Za-z]+)*(?:<[^>]*>)?|\))\(\s*(["'`])((?:\\.|(?!\1).)+)\1/g;
  for (const m of joined.matchAll(call)) {
    const body = m[2]!.replace(/\\(.)/g, "$1");
    const pattern = body
      .split(/(\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_.]*|%[sdipjo])/)
      .map((piece, i) => (i % 2 === 1 ? ".*?" : escape(piece)))
      .join("");
    titles.push(new RegExp(`^${pattern}(?= |$)`));
  }
  const walk = (rest: string, depth: number): boolean => {
    if (rest === "") return true;
    if (depth === 0) return false;
    for (const t of titles) {
      // a lazy wildcard gives the shortest match; lengthen it word by word for the others
      let cut = rest.match(t)?.[0].length;
      while (cut !== undefined) {
        if (walk(rest.slice(cut).replace(/^ /, ""), depth - 1)) return true;
        const next = rest.indexOf(" ", cut + 1);
        const longer = next === -1 ? rest.length : next;
        cut = longer > cut && new RegExp(t.source.replace("(?= |$)", "$")).test(rest.slice(0, longer)) ? longer : undefined;
      }
    }
    return false;
  };
  return walk(full, 6);
}

function flowNodes(abs: string): Set<string> {
  const ids = new Set<string>();
  try {
    const r = parse(readFileSync(abs, "utf8"), { strict: false });
    const docs = (r as unknown as { docs?: { nodes: { id: string }[] }[] }).docs;
    for (const n of (r as unknown as { nodes?: { id: string }[] }).nodes ?? []) ids.add(n.id);
    for (const d of docs ?? []) for (const n of d.nodes) ids.add(n.id);
  } catch {
    /* fall through to the text scan */
  }
  for (const m of readFileSync(abs, "utf8").matchAll(/^\s+([A-Za-z0-9_]+)\s*=\s*[A-Za-z]+\s*(#.*)?$/gm)) ids.add(m[1]!);
  return ids;
}

export function readCases(root: string, file: string): { cases: Case[]; broken: CasesReport["broken"] } {
  const abs = join(root, file);
  if (!existsSync(abs)) throw new UsageError(`no ${file} — write the cases there (HOW-TO.md, "Cases")`);
  const cases: Case[] = [];
  const broken: CasesReport["broken"] = [];
  const seen = new Map<string, number>();
  const sources = new Map<string, string | null>();
  const nodes = new Map<string, Set<string> | null>();
  const source = (f: string): string | null => {
    if (!sources.has(f)) sources.set(f, existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : null);
    return sources.get(f)!;
  };
  let area = "";
  readFileSync(abs, "utf8").split("\n").forEach((raw, i) => {
    const line = i + 1;
    const head = raw.match(/^##+\s+(.+?)\s*$/);
    if (head) {
      area = head[1]!;
      return;
    }
    if (!raw.startsWith("- [")) return;
    const m = raw.match(CASE_LINE);
    if (!m) {
      broken.push({ id: raw.slice(2, 40), line, message: "not in the case format: - [ID] sentence :: test: file::name | flow: file#node | GAP P1" });
      return;
    }
    const [, id, text, rest] = m as unknown as [string, string, string, string];
    if (seen.has(id)) broken.push({ id, line, message: `id already used on line ${seen.get(id)}` });
    seen.set(id, line);
    const c: Case = { id, line, area, text, proofs: [] };
    for (const part of rest.split(/\s+::\s+/).map((p) => p.trim()).filter(Boolean)) {
      const gap = part.match(/^GAP\s+(P[0-9])(?:\s*\(([^)]+)\))?/);
      const test = part.match(/^test:\s*(\S+?)::(.+?)\s*$/);
      const flow = part.match(/^flow:\s*(\S+?)#([A-Za-z0-9_]+)\s*$/);
      if (gap) {
        c.gap = gap[1]!;
        if (gap[2]) c.finding = gap[2];
      } else if (test) {
        const src = source(test[1]!);
        const p: Proof = { kind: "test", file: test[1]!, name: test[2]!, ok: true };
        if (src === null) Object.assign(p, { ok: false, why: `no file ${p.file}` });
        else if (!testExists(src, p.name)) Object.assign(p, { ok: false, why: `no test ${p.name} in ${p.file}` });
        c.proofs.push(p);
      } else if (flow) {
        const p: Proof = { kind: "flow", file: flow[1]!, name: flow[2]!, ok: true };
        if (!nodes.has(p.file)) nodes.set(p.file, existsSync(join(root, p.file)) ? flowNodes(join(root, p.file)) : null);
        const ids = nodes.get(p.file)!;
        if (ids === null) Object.assign(p, { ok: false, why: `no flow ${p.file}` });
        else if (!ids.has(p.name)) Object.assign(p, { ok: false, why: `no step ${p.name} in ${p.file}` });
        c.proofs.push(p);
      } else broken.push({ id, line, message: `cannot read the proof "${part.slice(0, 60)}"` });
    }
    if (!c.gap && c.proofs.length === 0) broken.push({ id, line, message: "no proof and not marked GAP" });
    if (c.gap && c.proofs.length > 0) broken.push({ id, line, message: "both a proof and GAP: pick one" });
    for (const p of c.proofs) if (!p.ok) broken.push({ id, line, message: p.why! });
    cases.push(c);
  });
  return { cases, broken };
}

export function casesReport(root: string, file: string, env?: string): CasesReport {
  const { cases, broken } = readCases(root, file);
  const gaps: Record<string, number> = {};
  const areas = new Map<string, { area: string; cases: number; proven: number; gaps: number }>();
  for (const c of cases) {
    const a = areas.get(c.area) ?? { area: c.area, cases: 0, proven: 0, gaps: 0 };
    a.cases++;
    if (c.gap) {
      gaps[c.gap] = (gaps[c.gap] ?? 0) + 1;
      a.gaps++;
    } else a.proven++;
    areas.set(c.area, a);
  }
  const report: CasesReport = {
    tool: "fml",
    file,
    ok: broken.length === 0,
    cases: cases.length,
    proven: cases.filter((c) => !c.gap).length,
    gaps: Object.fromEntries(Object.entries(gaps).sort()),
    broken,
    byArea: [...areas.values()],
  };
  if (env) {
    // A flow proof counts in an environment only once the flow passed there.
    const status = readStatus(root);
    const flows = (status as unknown as { flows?: Record<string, Record<string, { ok?: boolean; state?: string }>> }).flows ?? {};
    const stateOf = (flowFile: string): string => {
      const keys = Object.keys(flows).filter((k) => k === flowFile || k.startsWith(`${flowFile}#`));
      if (keys.length === 0) return "new";
      return keys.every((k) => flows[k]?.[env]?.ok === true) ? "proven" : keys.some((k) => flows[k]?.[env]?.ok === false) ? "failing" : "new";
    };
    report.unproven = [];
    for (const c of cases)
      for (const p of c.proofs)
        if (p.kind === "flow" && p.ok && c.proofs.every((q) => q.kind === "flow")) {
          const state = stateOf(p.file);
          if (state !== "proven") report.unproven.push({ id: c.id, flow: p.file, state });
        }
  }
  return report;
}

export function casesCommand(a: Args, root: string): number {
  const file = str(a, "file") ?? "fml/cases.md";
  const env = str(a, "env");
  const report = casesReport(root, file, env);
  const strictEnv = env !== undefined && has(a, "strict") && (report.unproven?.length ?? 0) > 0;
  if (has(a, "json")) {
    if (has(a, "all")) report.list = readCases(root, file).cases;
    console.log(JSON.stringify(report, null, 2));
    return report.ok && !strictEnv ? 0 : 1;
  }
  const gapCount = Object.values(report.gaps).reduce((n, v) => n + v, 0);
  const gapText = Object.entries(report.gaps).map(([sev, n]) => `${sev} ${n}`).join(", ");
  console.log(`${report.file}: ${report.cases} case(s), ${report.proven} proven, ${gapCount} gap(s)${gapText ? ` (${gapText})` : ""}`);
  if (has(a, "areas") || has(a, "all"))
    for (const r of report.byArea) console.log(`  ${String(r.proven).padStart(4)}/${String(r.cases).padEnd(4)} ${r.area}${r.gaps ? `  (${r.gaps} gap${r.gaps === 1 ? "" : "s"})` : ""}`);
  if (has(a, "gaps")) {
    const order = (c: Case): string => `${c.gap} ${c.id}`;
    for (const c of readCases(root, file).cases.filter((x) => x.gap).sort((x, y) => order(x).localeCompare(order(y))))
      console.log(`  ${c.gap}  ${c.id}  ${c.text}${c.finding ? `  (${c.finding})` : ""}`);
  }
  if (report.unproven && report.unproven.length > 0) {
    console.log(`\n${report.unproven.length} case(s) rest on a flow not proven in ${env}:`);
    for (const u of report.unproven.slice(0, has(a, "all") ? undefined : 20)) console.log(`  ${u.id}  ${u.flow}  (${u.state})`);
  }
  if (report.broken.length > 0) {
    console.log(`\n${report.broken.length} broken:`);
    for (const b of report.broken) console.log(`  line ${b.line}  ${b.id}: ${b.message}`);
  }
  return report.ok && !strictEnv ? 0 : 1;
}
