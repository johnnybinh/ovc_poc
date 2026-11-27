import { join } from "node:path";

export const DEFAULT_IGNORE = ".ovc\nnode_modules\n.git\n";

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

export async function loadIgnore(root: string): Promise<IsIgnored> {
  const file = Bun.file(join(root, ".ovc", "ignore"));
  return makeIgnore((await file.exists()) ? await file.text() : DEFAULT_IGNORE);
}
