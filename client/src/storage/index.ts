import { FILE_MODE, treeFromPaths, type Trees } from "../core/merkle.ts";
import { compareStrings } from "../core/util.ts";

export type IndexEntry = {
  path: string; // posix relative path from repo root
  hash: string;
  size: number;
  mtime: number;
  mode?: number; // missing in index files written before modes were tracked
};

export type IndexFile = {
  version: 1;
  entries: Record<string, IndexEntry>;
};

export class Index {
  private entries = new Map<string, IndexEntry>();

  constructor(readonly indexPath: string) {}

  static async load(indexPath: string): Promise<Index> {
    const idx = new Index(indexPath);
    const file = Bun.file(indexPath);
    if (await file.exists()) {
      try {
        const data = (await file.json()) as IndexFile;
        for (const [p, e] of Object.entries(data.entries ?? {})) idx.entries.set(p, e);
      } catch {
        // a corrupt index is treated as empty
      }
    }
    return idx;
  }

  async save(): Promise<void> {
    const data: IndexFile = {
      version: 1,
      entries: Object.fromEntries([...this.entries].sort(([a], [b]) => compareStrings(a, b))),
    };
    await Bun.write(this.indexPath, JSON.stringify(data, null, 2) + "\n");
  }

  get(path: string): IndexEntry | undefined {
    return this.entries.get(path);
  }

  /** Stored hash for `path` if its size and mtime still match, so the file needs no re-hash. */
  cachedHash(path: string, size: number, mtimeMs: number): string | undefined {
    const e = this.entries.get(path);
    return e && e.size === size && e.mtime === mtimeMs ? e.hash : undefined;
  }

  set(entry: IndexEntry): void {
    this.entries.set(entry.path, entry);
  }

  delete(path: string): boolean {
    return this.entries.delete(path);
  }

  list(): IndexEntry[] {
    return [...this.entries.values()].sort((a, b) => compareStrings(a.path, b.path));
  }

  clear(): void {
    this.entries.clear();
  }

  isEmpty(): boolean {
    return this.entries.size === 0;
  }

  /** Builds Merkle trees from the staged entries. */
  buildTree(): { hash: string; trees: Trees } {
    return treeFromPaths(this.list().map((e) => ({ ...e, mode: e.mode ?? FILE_MODE })));
  }
}
