// What kind of map a .fml file is.
//
// One extension, two kinds of map. The file says which in its @meta:
//
//   @meta
//     type: roadmap
//
//   flowmap   pages, requests and decisions — the default when `type` is absent
//   roadmap   features and milestones, where `A -> B` means B depends on A
//
// The kind decides which node vocabulary the file is parsed with, so it has to
// be readable *before* a parse. That's what this module is for: a cheap scan of
// the file's first @meta, with the same comment rule as the lexer.
//
// Zero dependencies, like the rest of src/fml/.

export const MAP_TYPES = ["flowmap", "roadmap"] as const;
export type MapType = (typeof MAP_TYPES)[number];

/** `#` is a comment at column 0 or when preceded by whitespace (as in parse.ts). */
function stripComment(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) return raw.slice(0, i);
  }
  return raw;
}

interface MetaScan {
  /** Index of the `@meta` line, or -1. */
  metaLine: number;
  /** Index of the `type:` line inside it, or -1. */
  typeLine: number;
  /** The value as written, trimmed; undefined when there's no `type:`. */
  value?: string;
}

function scanMeta(lines: string[]): MetaScan {
  let metaLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const text = stripComment(lines[i]!).trim();
    if (text === "") continue;
    if (metaLine === -1) {
      // Only the file's own body counts: stop at the first @doc.
      if (/^@doc\b/.test(text)) break;
      if (text === "@meta") metaLine = i;
      continue;
    }
    if (text.startsWith("@")) break;
    const m = /^type\s*:\s*(.*)$/.exec(text);
    if (m) return { metaLine, typeLine: i, value: m[1]!.trim() };
  }
  return { metaLine, typeLine: -1 };
}

/** The `type:` written in the file's @meta, exactly as typed. */
export function declaredMapType(src: string): string | undefined {
  return scanMeta(src.split(/\r?\n/)).value;
}

export function isMapType(value: string | undefined): value is MapType {
  return (MAP_TYPES as readonly string[]).includes((value ?? "").toLowerCase());
}

/** The kind of map this file is. Anything but `roadmap` reads as a flowmap. */
export function mapTypeOf(src: string): MapType {
  const declared = declaredMapType(src)?.toLowerCase();
  return declared === "roadmap" ? "roadmap" : "flowmap";
}

/**
 * Write `type: <type>` into the file's @meta — replacing the value if a type is
 * already there, adding the line if @meta exists, adding an @meta if it doesn't.
 * Surgical, like every other edit: comments and formatting survive.
 */
export function withMapType(src: string, type: MapType): string {
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const lines = src.split(/\r?\n/);
  const scan = scanMeta(lines);

  if (scan.typeLine !== -1) {
    lines[scan.typeLine] = lines[scan.typeLine]!.replace(/^(\s*type\s*:\s*)(\S*)/, `$1${type}`);
    return lines.join(eol);
  }
  if (scan.metaLine !== -1) {
    lines.splice(scan.metaLine + 1, 0, `  type: ${type}`);
    return lines.join(eol);
  }
  // No @meta: put one ahead of the first section, after any leading comments.
  let at = lines.findIndex((l) => stripComment(l).trim().startsWith("@"));
  if (at === -1) {
    // Nothing but comments (or nothing at all): it goes at the end.
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
    at = lines.length;
  }
  const block = ["@meta", `  type: ${type}`, ""];
  if (at > 0 && lines[at - 1]!.trim() !== "") block.unshift("");
  lines.splice(at, 0, ...block);
  return lines.join(eol);
}
