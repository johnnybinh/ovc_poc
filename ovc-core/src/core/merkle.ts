import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./hash.ts";
import type { IsIgnored } from "./ignore.ts";

export type Entry = { name: string; type: "blob" | "tree"; hash: string; size: number };
export type Trees = Map<string, Entry[]>;

// NUL can't appear in file names, so this serialization is unambiguous.
export const treeHash = (entries: Entry[]) =>
  sha256(entries.map((e) => `${e.type}\0${e.name}\0${e.hash}`).join("\n"));

/** Builds the Merkle tree bottom-up. Returns the root hash and every tree node by hash. */
export async function buildTree(
  root: string,
  isIgnored: IsIgnored,
  onBlob?: (hash: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
): Promise<{ hash: string; trees: Trees }> {
  const trees: Trees = new Map();

  async function walk(dir: string, rel: string): Promise<string | null> {
    const entries: Entry[] = [];
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${d.name}` : d.name;
      if (isIgnored(relPath, d.name)) continue;
      const full = join(dir, d.name);
      if (d.isDirectory()) {
        const hash = await walk(full, relPath);
        if (hash) entries.push({ name: d.name, type: "tree", hash, size: 0 });
      } else if (d.isFile()) {
        // shortcut: whole file is read into memory, stream it if huge files matter
        const bytes = await Bun.file(full).bytes();
        const hash = sha256(bytes);
        await onBlob?.(hash, bytes);
        entries.push({ name: d.name, type: "blob", hash, size: bytes.length });
      }
      // shortcut: symlinks and special files are skipped, track them when needed
    }
    if (!entries.length && rel) return null; // empty dirs are not tracked
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const hash = treeHash(entries);
    trees.set(hash, entries);
    return hash;
  }

  return { hash: (await walk(root, ""))!, trees };
}
