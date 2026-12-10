import { mapTypeOf, withMapType } from "../fml/index.ts";

/** The set of .fml files loaded into the viewer, and which one we parse from. */
export interface Workspace {
  /** File name (without the `.fml` extension) → file contents. */
  files: Record<string, string>;
  /** Key into `files` — the file `@fof` resolution starts from. */
  entry: string;
}

/**
 * `./screens/auth.fml` → `auth` — the key files are stored under. A legacy
 * `.rml` name loses its extension the same way: roadmaps are `.fml` files
 * now, told apart by `type: roadmap` in their @meta, not by their name.
 */
export function fileKey(path: string): string {
  return (path.split(/[/\\]/).pop() ?? path).replace(/\.(fml|rml)$/i, "");
}

/** A name not yet taken in `files`: `roadmap`, then `roadmap2`, `roadmap3`… */
export function freeKey(files: Record<string, string>, base: string): string {
  let key = base;
  for (let n = 2; files[key] !== undefined; n++) key = `${base}${n}`;
  return key;
}

/**
 * What a file picked or dropped by name is stored as. A `.rml` file from
 * before the type tag is given `type: roadmap` on the way in, so it stays a
 * roadmap once its extension is gone.
 */
export function importFile(name: string, text: string): { key: string; text: string } {
  const legacy = /\.rml$/i.test(name) && mapTypeOf(text) !== "roadmap";
  return { key: fileKey(name), text: legacy ? withMapType(text, "roadmap") : text };
}

/**
 * Workspaces saved before the type tag kept roadmaps under `<name>.rml`.
 * Re-key each one without the extension and tag it. Returns the same object
 * when there is nothing to do.
 */
export function migrateWorkspace(ws: Workspace): Workspace {
  const legacy = Object.keys(ws.files).filter((k) => /\.rml$/i.test(k));
  if (legacy.length === 0) return ws;
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries(ws.files)) if (!legacy.includes(k)) files[k] = v;
  for (const k of legacy) {
    const moved = importFile(k, ws.files[k] ?? "");
    files[freeKey(files, moved.key)] = moved.text;
  }
  return { files, entry: ws.entry };
}

/** An `@fof` resolver backed by an in-memory file set, keyed by base name. */
export function makeResolver(files: Record<string, string>) {
  return (path: string): string | undefined => files[fileKey(path)];
}
