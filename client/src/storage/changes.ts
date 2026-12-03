import { diffTrees } from "../core/diff.ts";
import { flattenTree, type Entry, type TreeLoader } from "../core/merkle.ts";
import { childPath } from "../core/util.ts";
import type { FileChange } from "./objects.ts";

/**
 * The file-level changes from tree `a` to tree `b` (null = empty), as stored in a changeset:
 * one entry per file, a delete + add of the same content collapsed into a rename. Sorted by path.
 */
export async function computeFileChanges(a: string | null, b: string | null, load: TreeLoader): Promise<FileChange[]> {
  const cache = new Map<string, Promise<Entry[]>>();
  const cached: TreeLoader = (h) => {
    let p = cache.get(h);
    if (!p) cache.set(h, (p = load(h)));
    return p;
  };

  const entryAt = async (root: string | null, path: string): Promise<Entry | undefined> => {
    if (!root) return undefined;
    const parts = path.split("/");
    let entries = await cached(root);
    for (let i = 0; ; i++) {
      const e = entries.find((x) => x.name === parts[i]);
      if (!e || i === parts.length - 1) return e;
      if (e.type !== "tree") return undefined;
      entries = await cached(e.hash);
    }
  };

  /** The blob itself, or every blob under a tree. */
  const blobs = async (path: string, e: Entry): Promise<[string, Entry][]> =>
    e.type === "blob"
      ? [[path, e]]
      : [...(await flattenTree(e.hash, cached))].filter(([, x]) => x.type === "blob").map(([p, x]) => [childPath(path, p), x]);

  const added: FileChange[] = [];
  const deleted: FileChange[] = [];
  const out: FileChange[] = [];
  for (const c of await diffTrees(a, b, cached)) {
    const x = await entryAt(a, c.path);
    const y = await entryAt(b, c.path);
    if (c.status === "MODIFIED") {
      out.push({ path: c.path, status: "M", oldHash: x!.hash, newHash: y!.hash, mode: y!.mode });
      continue;
    }
    // ADDED / DELETED are blobs; TYPE_CHANGED swaps a blob and a tree, so expand both sides
    if (x) for (const [p, e] of await blobs(c.path, x)) deleted.push({ path: p, status: "D", oldHash: e.hash, newHash: null, mode: null });
    if (y) for (const [p, e] of await blobs(c.path, y)) added.push({ path: p, status: "A", oldHash: null, newHash: e.hash, mode: e.mode });
  }

  // a deleted file whose exact content reappears once elsewhere was renamed
  const addedByHash = new Map<string, FileChange[]>();
  for (const f of added) addedByHash.set(f.newHash!, [...(addedByHash.get(f.newHash!) ?? []), f]);
  const renamedTo = new Set<FileChange>();
  for (const d of deleted) {
    const targets = addedByHash.get(d.oldHash!)?.filter((t) => !renamedTo.has(t));
    if (targets?.length !== 1) {
      out.push(d);
      continue;
    }
    const t = targets[0]!;
    renamedTo.add(t);
    out.push({ path: t.path, status: "R", oldHash: d.oldHash, newHash: t.newHash, mode: t.mode, oldPath: d.path });
  }
  out.push(...added.filter((f) => !renamedTo.has(f)));
  return out.sort((p, q) => (p.path < q.path ? -1 : p.path > q.path ? 1 : 0));
}
