import { addTree, type Entry, type Trees } from "../core/merkle.ts";
import { compareStrings } from "../core/util.ts";

export type IndexEntry = {
  path: string; // posix relative path from repo root
  hash: string;
  size: number;
  mtime: number;
};

export type IndexFile = {
  version: 1;
  entries: Record<string, IndexEntry>;
};

/** In-memory directory node used to turn flat index paths into nested trees. */
type DirNode = { blobs: Map<string, IndexEntry>; dirs: Map<string, DirNode> };
const newDir = (): DirNode => ({ blobs: new Map(), dirs: new Map() });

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

  /** Builds Merkle trees from the staged entries: groups paths into directories, then hashes bottom-up. */
  buildTree(): { hash: string; trees: Trees } {
    const root = newDir();
    for (const e of this.list()) {
      const parts = e.path.split("/").filter(Boolean);
      const fileName = parts.pop()!;
      let dir = root;
      for (const seg of parts) {
        let next = dir.dirs.get(seg);
        if (!next) dir.dirs.set(seg, (next = newDir()));
        dir = next;
      }
      dir.blobs.set(fileName, e);
    }

    const trees: Trees = new Map();
    const assemble = (node: DirNode): string => {
      const entries: Entry[] = [];
      for (const [name, { hash, size }] of node.blobs) entries.push({ name, type: "blob", hash, size });
      for (const [name, sub] of node.dirs) entries.push({ name, type: "tree", hash: assemble(sub), size: 0 });
      return addTree(trees, entries);
    };

    return { hash: assemble(root), trees };
  }
}
