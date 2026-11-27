import type { Entry, TreeLoader } from "./merkle.ts";
import { childPath } from "./util.ts";

// No Bun APIs here: the daemon (Node) imports the Update type.

export type FileWrite = { path: string; hash: string; size: number; mode: number };

/** What a pull changes in a working copy: files to remove, then files to create or overwrite. */
export type Update = { deletes: string[]; writes: FileWrite[] };

/**
 * Lists the files that differ between two trees. Subtrees with the same hash are skipped without
 * being read, so the work grows with the size of the change, not the size of the repository.
 * Deletes are always files; directories left empty afterwards are for the caller to remove.
 */
export async function planUpdate(oldTree: string | null, newTree: string, load: TreeLoader): Promise<Update> {
  const update: Update = { deletes: [], writes: [] };
  const write = (path: string, e: Entry) => update.writes.push({ path, hash: e.hash, size: e.size, mode: e.mode });
  const del = (path: string) => update.deletes.push(path);

  /** Every file under a tree that exists on only one side. */
  async function eachFile(hash: string, prefix: string, onFile: (path: string, e: Entry) => void) {
    for (const e of await load(hash)) {
      const path = childPath(prefix, e.name);
      if (e.type === "tree") await eachFile(e.hash, path, onFile);
      else onFile(path, e);
    }
  }

  async function walk(a: string | null, b: string, prefix: string) {
    if (a === b) return;
    const olds = new Map((a ? await load(a) : []).map((e) => [e.name, e]));
    for (const y of await load(b)) {
      const x = olds.get(y.name);
      olds.delete(y.name);
      const path = childPath(prefix, y.name);
      if (x && x.type === y.type && x.hash === y.hash && x.mode === y.mode) continue;
      if (x?.type === "tree" && y.type === "tree") {
        await walk(x.hash, y.hash, path);
        continue;
      }
      if (x?.type === "tree") await eachFile(x.hash, path, del); // a directory became a file
      else if (x && y.type === "tree") del(path); // a file became a directory
      if (y.type === "tree") await eachFile(y.hash, path, write);
      else write(path, y);
    }
    for (const [name, x] of olds) {
      const path = childPath(prefix, name);
      if (x.type === "tree") await eachFile(x.hash, path, del);
      else del(path);
    }
  }

  await walk(oldTree, newTree, "");
  return update;
}
