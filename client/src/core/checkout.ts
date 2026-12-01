import { createHash } from "crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import type { TreeEntry } from "./remote-client.ts";
import type { BlobStore } from "./store.ts";
import type { Update } from "./update.ts";

// Platform-independent filesystem state for one mount. Channels (FUSE, NFS,
// WinFsp) translate OS requests into calls on Checkout.

export type ErrorCode = "ENOENT" | "EEXIST" | "ENOTDIR" | "EISDIR" | "ENOTEMPTY" | "EINVAL";

export class FsError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

export interface FileNode {
  kind: "file";
  id: number;
  mode: number;
  mtime: Date;
  size: number; // source size; the overlay file is authoritative once materialized
  blobId: string | null; // source-control object; null for files created locally
  materialized: boolean; // true once content lives in the overlay
  dirty?: boolean; // true once something wrote to the overlay copy; absent means untouched
}

export interface DirNode {
  kind: "dir";
  id: number;
  mode: number;
  mtime: Date;
  children: Map<string, Node>;
}

export type Node = FileNode | DirNode;

/**
 * One file as the CLI needs it to build a commit. `hash` is set for files nobody opened, so they're
 * never read; otherwise `path` is the overlay copy to hash. `mode` is the node's mode as is.
 */
export interface MountFile {
  repoPath: string;
  path: string;
  size: number;
  mode: number;
  hash?: string;
}

/** A directory with no file anywhere under it. */
const isEmptyTree = (node: Node): boolean => node.kind === "dir" && [...node.children.values()].every(isEmptyTree);

function split(path: string): string[] {
  return path.split("/").filter(Boolean);
}

export class Checkout {
  store: BlobStore;
  overlayDir: string;
  mountpoint: string;
  root: DirNode;
  /** true when the tree came from tree.json, so the caller must not loadTree() again */
  restored = false;
  private nextId = 1;
  /** node id -> open handles; an overlay copy in use is never dropped. Not saved: fds don't outlive the daemon. */
  private pinned = new Map<number, number>();

  constructor(store: BlobStore, overlayDir: string, mountpoint: string) {
    this.store = store;
    this.overlayDir = overlayDir;
    this.mountpoint = mountpoint;
    // overlay files without a tree.json can't be matched to nodes, so start clean
    if (!existsSync(this.statePath)) rmSync(overlayDir, { recursive: true, force: true });
    mkdirSync(overlayDir, { recursive: true });
    this.root = this.newDir(0o040755);
    if (existsSync(this.statePath)) {
      // turn plain node objects back into Maps and Dates (match on node shape, not key,
      // since a file may itself be named "mtime" or "children")
      const state = JSON.parse(readFileSync(this.statePath, "utf8"), (_, value) => {
        if (value?.kind === "file" || value?.kind === "dir") value.mtime = new Date(value.mtime);
        if (value?.kind === "dir") value.children = new Map(Object.entries(value.children));
        return value;
      });
      // version 1 held mock-server paths as blob IDs; they're content hashes now
      if (state.version !== 2) {
        throw new Error(`${mountpoint} has saved state from an older ovc; delete ${overlayDir} and clone again`);
      }
      if (state.remote !== store.remote) {
        throw new Error(`${mountpoint} has saved state for ${state.remote}, not ${store.remote}`);
      }
      this.root = state.root;
      this.nextId = state.nextId;
      this.restored = true;
    }
  }

  get statePath(): string {
    return join(this.overlayDir, "tree.json");
  }

  /** Writes the tree to tree.json. Called after every change, so a crash loses nothing. */
  save() {
    const state = { version: 2, remote: this.store.remote, mountpoint: this.mountpoint, nextId: this.nextId, root: this.root };
    const json = JSON.stringify(state, (_, value) => (value instanceof Map ? Object.fromEntries(value) : value));
    // write then rename so a crash never leaves a half-written tree.json
    writeFileSync(this.statePath + ".tmp", json);
    renameSync(this.statePath + ".tmp", this.statePath);
  }

  loadTree(entries: TreeEntry[]) {
    for (const e of entries) {
      const parts = split(e.path);
      const name = parts.pop()!;
      this.dirFor(parts).children.set(name, {
        kind: "file",
        id: this.nextId++,
        mode: e.mode,
        mtime: new Date(),
        size: e.size,
        blobId: e.blobId,
        materialized: false,
      });
    }
    this.save();
  }

  lookup(path: string): Node {
    let node: Node = this.root;
    for (const part of split(path)) {
      if (node.kind !== "dir") throw new FsError("ENOTDIR");
      const child: Node | undefined = node.children.get(part);
      if (!child) throw new FsError("ENOENT");
      node = child;
    }
    return node;
  }

  file(path: string): FileNode {
    const node = this.lookup(path);
    if (node.kind !== "file") throw new FsError("EISDIR");
    return node;
  }

  dir(path: string): DirNode {
    const node = this.lookup(path);
    if (node.kind !== "dir") throw new FsError("ENOTDIR");
    return node;
  }

  /** Every file in the tree, for status and commit. */
  workingFiles(): MountFile[] {
    const out: MountFile[] = [];
    const walk = (dir: DirNode, prefix: string) => {
      for (const [name, node] of dir.children) {
        const repoPath = prefix + name;
        if (node.kind === "dir") {
          walk(node, repoPath + "/");
        } else if (node.materialized) {
          const path = this.overlayPath(node);
          out.push({ repoPath, path, size: statSync(path).size, mode: node.mode });
        } else {
          out.push({ repoPath, path: "", size: node.size, mode: node.mode, hash: node.blobId! });
        }
      }
    };
    walk(this.root, "");
    return out;
  }

  overlayPath(file: FileNode): string {
    return join(this.overlayDir, String(file.id));
  }

  /** The cached source blob, for reading only: no overlay copy, so reads cost no extra disk. */
  sourcePath(file: FileNode): Promise<string> {
    return this.store.fetch(file.blobId!);
  }

  /** Copies the file's source blob into the overlay so it can be read and written locally. */
  async materialize(file: FileNode): Promise<string> {
    if (file.materialized) return this.overlayPath(file);
    // re-checked in materializeFrom: a concurrent open may have materialized (and written to) it meanwhile
    return this.materializeFrom(file, await this.store.fetch(file.blobId!));
  }

  /** materialize() for a blob already on disk at `blobPath`. Synchronous, for channels that can't await. */
  materializeFrom(file: FileNode, blobPath: string): string {
    const path = this.overlayPath(file);
    if (file.materialized) return path;
    copyFileSync(blobPath, path);
    file.materialized = true;
    this.save();
    return path;
  }

  /**
   * Points each committed file at the hash just stored for it and drops its overlay copy: the
   * content now lives in the object store, which BlobStore reads from without the network.
   * Files opened for writing right now keep their copy, since it may already differ again.
   */
  onCommitted(files: { repoPath: string; hash: string }[]): number {
    let dropped = 0;
    for (const { repoPath, hash } of files) {
      let node: Node;
      try {
        node = this.lookup("/" + repoPath);
      } catch {
        continue; // renamed or deleted since the commit was built
      }
      if (node.kind !== "file" || !node.materialized) continue;
      // the index also lists files edited since they were staged: their copy is the only one of that edit
      if (createHash("sha256").update(readFileSync(this.overlayPath(node))).digest("hex") !== hash) continue;
      node.blobId = hash;
      node.size = statSync(this.overlayPath(node)).size;
      node.dirty = false;
      if (this.dematerialize(node)) dropped++;
    }
    if (dropped) this.save();
    return dropped;
  }

  /** Records that the overlay copy was written to, so it can't be dropped as a redundant cache. */
  markDirty(file: FileNode) {
    if (file.dirty) return;
    file.dirty = true;
    this.save();
  }

  /** Counts a file as open, so its overlay copy stays while a handle is using it. */
  pin(file: FileNode) {
    this.pinned.set(file.id, (this.pinned.get(file.id) ?? 0) + 1);
  }

  /** Drops one open handle. Returns true when that was the last one. */
  unpin(file: FileNode): boolean {
    const left = (this.pinned.get(file.id) ?? 1) - 1;
    if (left > 0) {
      this.pinned.set(file.id, left);
      return false;
    }
    this.pinned.delete(file.id);
    return true;
  }

  /**
   * Drops the overlay copy of a file whose content is back in source control, so reads go to the
   * blob again. Only safe for a file that was never written to, or whose `blobId` is now the hash
   * of what was committed. Keeps a locally created file (no blobId) as is.
   */
  dematerialize(file: FileNode): boolean {
    if (!file.materialized || file.dirty || !file.blobId || this.pinned.has(file.id)) return false;
    // state first: a crash after this leaves a stale overlay file, which materialize() overwrites;
    // the other order would leave materialized set with no file behind it
    file.materialized = false;
    this.save();
    rmSync(this.overlayPath(file), { force: true });
    return true;
  }

  createFile(path: string, mode: number): FileNode {
    const [dir, name] = this.parentOf(path);
    if (dir.children.has(name)) throw new FsError("EEXIST");
    const file: FileNode = {
      kind: "file",
      id: this.nextId++,
      mode: 0o100000 | (mode & 0o777),
      mtime: new Date(),
      size: 0,
      blobId: null,
      materialized: true,
    };
    writeFileSync(this.overlayPath(file), "");
    dir.children.set(name, file);
    this.save();
    return file;
  }

  /** Records a new modification time (materialized files also get it on their overlay file). */
  setMtime(path: string, mtime: Date) {
    const node = this.lookup(path);
    node.mtime = mtime;
    if (node.kind === "file" && node.materialized) utimesSync(this.overlayPath(node), mtime, mtime);
    this.save();
  }

  mkdir(path: string, mode: number) {
    const [dir, name] = this.parentOf(path);
    if (dir.children.has(name)) throw new FsError("EEXIST");
    dir.children.set(name, this.newDir(0o040000 | (mode & 0o777)));
    this.save();
  }

  unlink(path: string) {
    const [dir, name] = this.parentOf(path);
    const node = dir.children.get(name);
    if (!node) throw new FsError("ENOENT");
    if (node.kind === "dir") throw new FsError("EISDIR");
    dir.children.delete(name);
    this.save();
    rmSync(this.overlayPath(node), { force: true });
  }

  rmdir(path: string) {
    const [dir, name] = this.parentOf(path);
    const node = dir.children.get(name);
    if (!node) throw new FsError("ENOENT");
    if (node.kind !== "dir") throw new FsError("ENOTDIR");
    if (node.children.size > 0) throw new FsError("ENOTEMPTY");
    dir.children.delete(name);
    this.save();
  }

  /** Changes permission bits; the file type bits stay. */
  chmod(path: string, mode: number) {
    const node = this.lookup(path);
    node.mode = (node.mode & ~0o7777) | (mode & 0o7777);
    this.save();
  }

  /** Moves a node. Overlay content is keyed by node ID, so nothing on disk moves. */
  rename(src: string, dest: string) {
    if (src === dest) return;
    if (dest.startsWith(src + "/")) throw new FsError("EINVAL");
    const [srcDir, srcName] = this.parentOf(src);
    const node = srcDir.children.get(srcName);
    if (!node) throw new FsError("ENOENT");
    const [destDir, destName] = this.parentOf(dest);
    const existing = destDir.children.get(destName);
    if (existing?.kind === "dir") {
      if (node.kind !== "dir") throw new FsError("EISDIR");
      if (existing.children.size > 0) throw new FsError("ENOTEMPTY");
    } else if (existing) {
      if (node.kind === "dir") throw new FsError("ENOTDIR");
    }
    srcDir.children.delete(srcName);
    destDir.children.set(destName, node);
    this.save();
    if (existing?.kind === "file") rmSync(this.overlayPath(existing), { force: true });
  }

  /**
   * Applies a pull: removes and replaces files. Replaced files go back to "on server only",
   * so their new content downloads the first time something opens them.
   */
  applyUpdate(update: Update) {
    try {
      for (const path of update.deletes) {
        const [dir, name] = this.parentOf(path);
        const node = dir.children.get(name);
        if (node?.kind !== "file") continue; // already gone
        dir.children.delete(name);
        rmSync(this.overlayPath(node), { force: true });
        // macOS's metadata for the deleted file goes with it, or its directory would never empty
        const meta = dir.children.get(`._${name}`);
        if (meta?.kind === "file") {
          dir.children.delete(`._${name}`);
          rmSync(this.overlayPath(meta), { force: true });
        }
        this.pruneEmptyDirs(path);
      }
      for (const w of update.writes) {
        const parts = split(w.path);
        const name = parts.pop()!;
        const dir = this.dirFor(parts);
        const existing = dir.children.get(name);
        if (existing?.kind === "dir" && !isEmptyTree(existing)) throw new FsError("EISDIR");
        const fields = { mode: w.mode, size: w.size, blobId: w.hash, materialized: false, mtime: new Date() };
        if (existing?.kind === "file") {
          rmSync(this.overlayPath(existing), { force: true });
          Object.assign(existing, fields);
        } else {
          dir.children.set(name, { kind: "file", id: this.nextId++, ...fields });
        }
      }
    } finally {
      this.save(); // also after a failure, so the saved tree matches the overlay files already removed
    }
  }

  /** Removes directories left empty above `path`; trees don't record empty directories. */
  private pruneEmptyDirs(path: string) {
    const parts = split(path);
    for (parts.pop(); parts.length; parts.pop()) {
      const [parent, name] = this.parentOf(parts.join("/"));
      const node = parent.children.get(name);
      if (node?.kind !== "dir" || node.children.size > 0) return;
      parent.children.delete(name);
    }
  }

  /** The directory at `parts`, creating missing ones. */
  private dirFor(parts: string[]): DirNode {
    let dir = this.root;
    for (const part of parts) {
      let child = dir.children.get(part);
      if (!child) dir.children.set(part, (child = this.newDir(0o040755)));
      if (child.kind !== "dir") throw new FsError("ENOTDIR");
      dir = child;
    }
    return dir;
  }

  private parentOf(path: string): [DirNode, string] {
    const parts = split(path);
    const name = parts.pop();
    if (!name) throw new FsError("EINVAL"); // the root has no parent
    return [this.dir("/" + parts.join("/")), name];
  }

  private newDir(mode: number): DirNode {
    return { kind: "dir", id: this.nextId++, mode, mtime: new Date(), children: new Map() };
  }
}
