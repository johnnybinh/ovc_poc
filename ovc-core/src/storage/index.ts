import { treeHash, type Entry, type Trees } from "../core/merkle.ts";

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

export class Index {
  private entries = new Map<string, IndexEntry>();

  constructor(readonly indexPath: string) {}

  static async load(indexPath: string): Promise<Index> {
    const idx = new Index(indexPath);
    const file = Bun.file(indexPath);
    if (await file.exists()) {
      try {
        const data = (await file.json()) as IndexFile;
        if (data.entries) {
          for (const [p, e] of Object.entries(data.entries)) {
            idx.entries.set(p, e);
          }
        }
      } catch {}
    }
    return idx;
  }

  async save(): Promise<void> {
    const data: IndexFile = {
      version: 1,
      entries: Object.fromEntries(
        [...this.entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      ),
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
    return [...this.entries.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  clear(): void {
    this.entries.clear();
  }

  isEmpty(): boolean {
    return this.entries.size === 0;
  }

  /**
   * Builds Merkle trees from the staged index entries.
   * Groups paths hierarchically and creates tree nodes bottom-up.
   */
  buildTree(): { hash: string; trees: Trees } {
    type TreeNode = {
      blobs: Map<string, { hash: string; size: number }>;
      subtrees: Map<string, TreeNode>;
    };

    const rootNode: TreeNode = {
      blobs: new Map(),
      subtrees: new Map(),
    };

    for (const e of this.list()) {
      const parts = e.path.split("/").filter(Boolean);
      let curr = rootNode;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i]!;
        let next = curr.subtrees.get(seg);
        if (!next) {
          next = { blobs: new Map(), subtrees: new Map() };
          curr.subtrees.set(seg, next);
        }
        curr = next;
      }
      const fileName = parts[parts.length - 1]!;
      curr.blobs.set(fileName, { hash: e.hash, size: e.size });
    }

    const trees: Trees = new Map();

    function assemble(node: TreeNode): string {
      const entries: Entry[] = [];

      for (const [name, blob] of node.blobs) {
        entries.push({
          name,
          type: "blob",
          hash: blob.hash,
          size: blob.size,
        });
      }

      for (const [name, subtree] of node.subtrees) {
        const subHash = assemble(subtree);
        entries.push({
          name,
          type: "tree",
          hash: subHash,
          size: 0,
        });
      }

      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const hash = treeHash(entries);
      trees.set(hash, entries);
      return hash;
    }

    const hash = assemble(rootNode);
    return { hash, trees };
  }
}
