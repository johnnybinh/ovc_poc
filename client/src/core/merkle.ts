import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./hash.ts";
import type { IsIgnored } from "./ignore.ts";
import { childPath, compareStrings } from "./util.ts";

/** `mode` is 0o100755 for executables, 0o100644 for other files, 0o040000 for trees (like git). */
export type Entry = { name: string; type: "blob" | "tree"; hash: string; size: number; mode: number };

export const FILE_MODE = 0o100644;
export const EXEC_MODE = 0o100755;
export const TREE_MODE = 0o040000;
/** Collapses any permission bits to git's two file modes. */
export const fileMode = (mode: number) => (mode & 0o111 ? EXEC_MODE : FILE_MODE);
export type Trees = Map<string, Entry[]>;
export type TreeLoader = (hash: string) => Promise<Entry[]>;

// NUL can't appear in file names, so this serialization is unambiguous.
export const treeHash = (entries: Entry[]) =>
  sha256(entries.map((e) => `${e.type}\0${e.mode.toString(8)}\0${e.name}\0${e.hash}`).join("\n"));

/** Sorts `entries` by name, hashes them and records the node in `trees`. Returns the tree hash. */
export function addTree(trees: Trees, entries: Entry[]): string {
  entries.sort((a, b) => compareStrings(a.name, b.name));
  const hash = treeHash(entries);
  trees.set(hash, entries);
  return hash;
}

/** Maps every repo-relative path under `hash` (trees and blobs) to its entry. */
export async function flattenTree(hash: string, load: TreeLoader): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  async function walk(h: string, prefix: string) {
    for (const e of await load(h)) {
      const path = childPath(prefix, e.name);
      out.set(path, e);
      if (e.type === "tree") await walk(e.hash, path);
    }
  }
  await walk(hash, "");
  return out;
}

/**
 * One file of a working copy. `hash` is set when it's known without reading the file
 * (a mount file that was never opened, or a file whose size and mtime match the index);
 * otherwise the content is read from `path`. `mtime` is set for files on disk.
 */
export type WorkFile = { path: string; size: number; mode: number; hash?: string; mtime?: number };

/** Lists every non-ignored regular file under `root`, keyed by repo-relative path. Unreadable dirs are skipped. */
export async function listFiles(root: string, isIgnored: IsIgnored): Promise<Map<string, WorkFile>> {
  const out = new Map<string, WorkFile>();
  async function walk(dir: string, rel: string) {
    for (const d of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const relPath = childPath(rel, d.name);
      if (isIgnored(relPath, d.name)) continue;
      const full = join(dir, d.name);
      if (d.isDirectory()) await walk(full, relPath);
      else if (d.isFile()) {
        const s = await stat(full);
        out.set(relPath, { path: full, size: s.size, mode: fileMode(s.mode), mtime: s.mtimeMs });
      }
      // shortcut: symlinks and special files are skipped, track them when needed
    }
  }
  await walk(root, "");
  return out;
}

/** Builds nested Merkle trees from flat file paths. Returns the root hash and every tree node by hash. */
export function treeFromPaths(files: { path: string; hash: string; size: number; mode: number }[]): {
  hash: string;
  trees: Trees;
} {
  type Dir = { blobs: Entry[]; dirs: Map<string, Dir> };
  const root: Dir = { blobs: [], dirs: new Map() };
  for (const f of files) {
    const parts = f.path.split("/").filter(Boolean);
    const name = parts.pop()!;
    let dir = root;
    for (const seg of parts) {
      let next = dir.dirs.get(seg);
      if (!next) dir.dirs.set(seg, (next = { blobs: [], dirs: new Map() }));
      dir = next;
    }
    dir.blobs.push({ name, type: "blob", hash: f.hash, size: f.size, mode: f.mode });
  }

  // empty dirs never get here: only file paths create them, so they're not tracked
  const trees: Trees = new Map();
  const assemble = (dir: Dir): string => {
    const entries = [...dir.blobs];
    for (const [name, sub] of dir.dirs) entries.push({ name, type: "tree", hash: assemble(sub), size: 0, mode: TREE_MODE });
    return addTree(trees, entries);
  };
  return { hash: assemble(root), trees };
}

/** Hashes a working copy into Merkle trees. `onBlob` gets the bytes of every file that had to be read. */
export async function buildTree(
  files: Map<string, WorkFile>,
  onBlob?: (hash: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
): Promise<{ hash: string; trees: Trees }> {
  const hashed = [];
  for (const [path, f] of files) {
    let hash = f.hash;
    if (!hash) {
      // shortcut: whole file is read into memory, stream it if huge files matter
      const bytes = await Bun.file(f.path).bytes();
      hash = sha256(bytes);
      await onBlob?.(hash, bytes);
    }
    hashed.push({ path, hash, size: f.size, mode: f.mode });
  }
  return treeFromPaths(hashed);
}
