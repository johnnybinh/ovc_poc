import { join } from "node:path";

// ._* are the metadata files macOS writes next to files on filesystems without extended attributes
export const DEFAULT_IGNORE = ".ovc\nnode_modules\n.git\n._*\n.DS_Store\n";

export type IsIgnored = (relPath: string, name: string) => boolean;

// Patterns match a basename ("node_modules") or a repo-relative path/glob ("src/*.log").
export function makeIgnore(text: string): IsIgnored {
  const globs = text
    .split("\n")
    .map((l) => l.trim().replace(/\/$/, ""))
    .filter((l) => l && !l.startsWith("#"))
    .map((p) => new Bun.Glob(p));
  // .ovc is always ignored so the repo never snapshots itself.
  return (relPath, name) => relPath === ".ovc" || globs.some((g) => g.match(name) || g.match(relPath));
}

/** Reads the ignore file from a repository's metadata folder (`.ovc`). */
export async function loadIgnore(ovc: string): Promise<IsIgnored> {
  const file = Bun.file(join(ovc, "ignore"));
  return makeIgnore((await file.exists()) ? await file.text() : DEFAULT_IGNORE);
}

/** True when `relPath` or any folder above it is ignored, so "node_modules" also covers "node_modules/x.js". */
export function ignoredPath(isIgnored: IsIgnored, relPath: string): boolean {
  const parts = relPath.split("/");
  return parts.some((name, i) => isIgnored(parts.slice(0, i + 1).join("/"), name));
}
