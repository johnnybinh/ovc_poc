import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { isHash, sha256 } from "../core/hash.ts";
import { DEFAULT_IGNORE, loadIgnore } from "../core/ignore.ts";
import { buildTree, type Entry, type Trees } from "../core/merkle.ts";
import { diffTrees, type Change } from "../core/diff.ts";
import { hasObject, readBlob, readCommit, readTree, writeBlob, writeCommit, writeTree, type Commit } from "./objects.ts";
import { Index, type IndexEntry } from "./index.ts";

const exists = (p: string) => stat(p).then(() => true, () => false);

export type StatusResult = {
  staged: Change[];
  unstaged: Change[];
  untracked: string[];
};

export class Repository {
  readonly ovc: string;
  readonly indexPath: string;

  constructor(readonly root: string) {
    this.ovc = join(root, ".ovc");
    this.indexPath = join(this.ovc, "index");
  }

  static async init(root: string): Promise<Repository> {
    const repo = new Repository(root);
    if (await exists(repo.ovc)) throw new Error(`repository already exists at ${repo.ovc}`);
    await mkdir(join(repo.ovc, "objects"), { recursive: true });
    await mkdir(join(repo.ovc, "refs", "heads"), { recursive: true });
    await Bun.write(join(repo.ovc, "HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(repo.ovc, "config.json"), JSON.stringify({ version: 1 }, null, 2) + "\n");
    await Bun.write(join(repo.ovc, "ignore"), DEFAULT_IGNORE);
    return repo;
  }

  /** Walks up from `dir` to the nearest folder containing `.ovc`. */
  static async find(dir: string): Promise<Repository> {
    for (let d = dir; ; d = dirname(d)) {
      if (await exists(join(d, ".ovc", "HEAD"))) return new Repository(d);
      if (dirname(d) === d) throw new Error("not an ovc repository (run `ovc init`)");
    }
  }

  async getIndex(): Promise<Index> {
    return Index.load(this.indexPath);
  }

  /** Path of the branch file HEAD points to, e.g. .ovc/refs/heads/main. */
  async headRef(): Promise<string> {
    const head = (await Bun.file(join(this.ovc, "HEAD")).text()).trim();
    const m = /^ref: (refs\/heads\/[\w.\-/]+)$/.exec(head);
    if (!m || m[1]!.includes("..")) throw new Error(`unsupported HEAD: ${head}`);
    return join(this.ovc, m[1]!);
  }

  async headCommit(): Promise<string | null> {
    const headText = (await Bun.file(join(this.ovc, "HEAD")).text()).trim();
    if (isHash(headText)) return headText;
    const file = Bun.file(await this.headRef());
    if (!(await file.exists())) return null;
    const hash = (await file.text()).trim();
    if (!isHash(hash)) throw new Error(`corrupt branch ref: ${hash}`);
    return hash;
  }

  async restoreTree(treeHash: string, dir = this.root): Promise<void> {
    const entries = await readTree(this.ovc, treeHash);
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.type === "tree") {
        await mkdir(p, { recursive: true });
        await this.restoreTree(e.hash, p);
      } else {
        const bytes = await readBlob(this.ovc, e.hash);
        await Bun.write(p, bytes);
      }
    }
  }

  async currentBranch(): Promise<string | null> {
    const head = (await Bun.file(join(this.ovc, "HEAD")).text()).trim();
    const m = /^ref: refs\/heads\/([\w.\-/]+)$/.exec(head);
    return m ? m[1]! : null;
  }

  async listBranches(): Promise<{ current: string | null; branches: string[] }> {
    const current = await this.currentBranch();
    const headsDir = join(this.ovc, "refs", "heads");
    const entries = await readdir(headsDir, { recursive: true, withFileTypes: true }).catch(() => []);
    const branches = entries
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
    return { current, branches };
  }

  async checkout(target: string, createNew = false): Promise<{ branch: string | null; commit: string }> {
    const detailed = await this.statusDetailed();
    if (detailed.staged.length > 0 || detailed.unstaged.length > 0) {
      throw new Error("cannot checkout with unstaged changes. Please commit first.");
    }

    let targetCommitHash: string;
    let branchName: string | null = null;

    if (createNew) {
      const branchPath = join(this.ovc, "refs", "heads", target);
      if (await Bun.file(branchPath).exists()) {
        throw new Error(`fatal: a branch named '${target}' already exists`);
      }
      const cur = await this.headCommit();
      if (!cur) throw new Error("fatal: cannot create branch on empty repository without commits");
      await mkdir(dirname(branchPath), { recursive: true });
      await Bun.write(branchPath, cur + "\n");
      targetCommitHash = cur;
      branchName = target;
    } else {
      const branchPath = join(this.ovc, "refs", "heads", target);
      if (await Bun.file(branchPath).exists()) {
        targetCommitHash = (await Bun.file(branchPath).text()).trim();
        branchName = target;
      } else {
        targetCommitHash = await this.resolve(target);
      }
    }

    const targetCommit = await readCommit(this.ovc, targetCommitHash);
    const curHeadTree = await this.headTree();
    if (curHeadTree && curHeadTree !== targetCommit.treeHash) {
      const diff = await diffTrees(curHeadTree, targetCommit.treeHash, this.loader());
      for (const d of diff) {
        if (d.status === "DELETED") {
          await rm(join(this.root, d.path), { force: true, recursive: true });
        }
      }
    }

    await this.restoreTree(targetCommit.treeHash);
    await this.resetIndexToTree(targetCommit.treeHash);

    if (branchName) {
      await Bun.write(join(this.ovc, "HEAD"), `ref: refs/heads/${branchName}\n`);
    } else {
      await Bun.write(join(this.ovc, "HEAD"), targetCommitHash + "\n");
    }

    return { branch: branchName, commit: targetCommitHash };
  }

  async resetIndexToTree(treeHash: string | null): Promise<void> {
    const index = await this.getIndex();
    index.clear();
    if (!treeHash) {
      await index.save();
      return;
    }

    const loader = this.loader();
    async function walk(h: string, prefix = "") {
      const entries = await loader(h);
      for (const e of entries) {
        const fullP = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.type === "tree") {
          await walk(e.hash, fullP);
        } else {
          index.set({
            path: fullP,
            hash: e.hash,
            size: e.size,
            mtime: Date.now(),
          });
        }
      }
    }

    await walk(treeHash);
    await index.save();
  }

  async headTree(): Promise<string | null> {
    const c = await this.headCommit();
    return c ? (await readCommit(this.ovc, c)).treeHash : null;
  }

  async workingTree(store = false) {
    const onBlob = store ? (h: string, b: Uint8Array<ArrayBuffer>) => writeBlob(this.ovc, h, b) : undefined;
    const tree = await buildTree(this.root, await loadIgnore(this.root), onBlob);
    if (store) for (const [h, entries] of tree.trees) await writeTree(this.ovc, h, entries);
    return tree;
  }

  /** Loads trees from the working snapshot first, then from the object store. */
  loader(trees: Trees = new Map()) {
    return async (hash: string) => trees.get(hash) ?? readTree(this.ovc, hash);
  }

  /**
   * Stage one or more paths (files or directories).
   * Supports relative paths and cwd resolution.
   */
  async add(paths: string[], cwd = this.root): Promise<string[]> {
    if (!paths.length) return [];
    const index = await this.getIndex();
    const isIgnored = await loadIgnore(this.root);
    const addedPaths: string[] = [];

    const processFile = async (fullPath: string, relPath: string) => {
      const fstat = await stat(fullPath).catch(() => null);
      if (!fstat) {
        if (index.delete(relPath)) {
          addedPaths.push(relPath);
        }
        return;
      }
      if (fstat.isFile()) {
        const bytes = await Bun.file(fullPath).bytes();
        const hash = sha256(bytes);
        await writeBlob(this.ovc, hash, bytes);
        index.set({
          path: relPath,
          hash,
          size: bytes.length,
          mtime: fstat.mtimeMs,
        });
        addedPaths.push(relPath);
      }
    };

    const processDir = async (fullDir: string, relDir: string) => {
      const entries = await readdir(fullDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const full = join(fullDir, e.name);
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (isIgnored(rel, e.name)) continue;
        if (e.isDirectory()) {
          await processDir(full, rel);
        } else if (e.isFile()) {
          await processFile(full, rel);
        }
      }
    };

    for (const p of paths) {
      const absPath = resolve(cwd, p);
      const relPath = relative(this.root, absPath).replace(/\\/g, "/");

      if (relPath.startsWith("..") || relPath.startsWith("/")) {
        throw new Error(`path '${p}' is outside repository root`);
      }

      if (relPath === "" || relPath === ".") {
        await processDir(this.root, "");
        for (const entry of index.list()) {
          const fileExists = await exists(join(this.root, entry.path));
          if (!fileExists) {
            index.delete(entry.path);
            addedPaths.push(entry.path);
          }
        }
        continue;
      }

      const s = await stat(absPath).catch(() => null);
      if (!s) {
        if (index.get(relPath)) {
          index.delete(relPath);
          addedPaths.push(relPath);
        } else {
          throw new Error(`pathspec '${p}' did not match any files`);
        }
      } else if (s.isDirectory()) {
        await processDir(absPath, relPath);
      } else if (s.isFile()) {
        if (!isIgnored(relPath, absPath.split("/").pop()!)) {
          await processFile(absPath, relPath);
        }
      }
    }

    await index.save();
    return addedPaths;
  }

  /**
   * Detailed status comparing HEAD vs Index (staged),
   * Index vs Working Tree (unstaged), and Untracked files.
   */
  async statusDetailed(): Promise<StatusResult> {
    const headTree = await this.headTree();
    const index = await this.getIndex();
    const isIgnored = await loadIgnore(this.root);

    // Staged: diff between HEAD tree and Index tree
    const stagedTree = index.buildTree();
    const loader = this.loader(stagedTree.trees);
    const staged = await diffTrees(headTree, stagedTree.hash, loader);

    // Working directory scan
    const workingFiles = new Map<string, { size: number; mtime: number }>();
    const scanDir = async (dir: string, rel: string) => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const full = join(dir, e.name);
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (isIgnored(relPath, e.name)) continue;
        if (e.isDirectory()) {
          await scanDir(full, relPath);
        } else if (e.isFile()) {
          const s = await stat(full);
          workingFiles.set(relPath, { size: s.size, mtime: s.mtimeMs });
        }
      }
    };
    await scanDir(this.root, "");

    const unstaged: Change[] = [];
    const untracked: string[] = [];

    // Compare index entries against working files
    for (const ie of index.list()) {
      const wf = workingFiles.get(ie.path);
      if (!wf) {
        unstaged.push({ path: ie.path, status: "DELETED" });
      } else {
        if (wf.size !== ie.size) {
          unstaged.push({ path: ie.path, status: "MODIFIED" });
        } else {
          const bytes = await Bun.file(join(this.root, ie.path)).bytes();
          const h = sha256(bytes);
          if (h !== ie.hash) {
            unstaged.push({ path: ie.path, status: "MODIFIED" });
          }
        }
      }
    }

    // Working files not in index
    for (const [wp] of workingFiles) {
      if (!index.get(wp)) {
        untracked.push(wp);
      }
    }

    unstaged.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    untracked.sort();

    return { staged, unstaged, untracked };
  }

  /** Backwards compatible status list (all changes vs HEAD) */
  async status(): Promise<Change[]> {
    const work = await this.workingTree();
    return diffTrees(await this.headTree(), work.hash, this.loader(work.trees));
  }

  async author(): Promise<string> {
    if (process.env.OVC_AUTHOR) return process.env.OVC_AUTHOR;
    const cfg = await Bun.file(join(this.ovc, "config.json")).json().catch(() => ({}));
    return cfg.author ?? "Unknown <unknown@localhost>";
  }

  async getRemote(name = "origin"): Promise<string | null> {
    const cfg = await Bun.file(join(this.ovc, "config.json")).json().catch(() => ({}));
    return cfg.remotes?.[name] ?? null;
  }

  async setRemote(name: string, url: string): Promise<void> {
    const p = join(this.ovc, "config.json");
    const cfg = await Bun.file(p).json().catch(() => ({ version: 1 }));
    cfg.remotes = cfg.remotes || {};
    cfg.remotes[name] = url;
    await Bun.write(p, JSON.stringify(cfg, null, 2) + "\n");
  }

  /**
   * Commit staged changes.
   * If index has never been created or staged changes exist, commit that tree.
   * If index exists but nothing is staged, return null (nothing staged to commit).
   */
  async commit(message: string): Promise<string | null> {
    const parent = await this.headCommit();
    const parentTree = await this.headTree();

    const indexFileExists = await Bun.file(this.indexPath).exists();
    let treeHash: string;
    let treesMap: Trees;

    if (!indexFileExists) {
      // Auto-fallback: snapshot whole working tree and initialize index
      const work = await this.workingTree(true);
      treeHash = work.hash;
      treesMap = work.trees;
      await this.resetIndexToTree(treeHash);
    } else {
      const index = await this.getIndex();
      const built = index.buildTree();
      treeHash = built.hash;
      treesMap = built.trees;
      for (const [h, entries] of treesMap) {
        await writeTree(this.ovc, h, entries);
      }
    }

    if (treeHash === parentTree) return null;

    const commit: Commit = {
      type: "commit",
      treeHash,
      parent,
      message,
      author: await this.author(),
      timestamp: Date.now(),
    };
    const hash = await writeCommit(this.ovc, commit);
    const headText = (await Bun.file(join(this.ovc, "HEAD")).text()).trim();
    if (isHash(headText)) {
      await Bun.write(join(this.ovc, "HEAD"), hash + "\n");
    } else {
      const ref = await this.headRef();
      await mkdir(dirname(ref), { recursive: true });
      await Bun.write(`${ref}.tmp`, hash + "\n");
      await rename(`${ref}.tmp`, ref);
    }
    return hash;
  }

  async *log(): AsyncGenerator<[string, Commit]> {
    for (let h = await this.headCommit(); h; ) {
      const c = await readCommit(this.ovc, h);
      yield [h, c];
      h = c.parent;
    }
  }

  /** Accepts a branch name, full hash, or unique prefix of a commit. */
  async resolve(rev: string): Promise<string> {
    if (rev === "HEAD") {
      const h = await this.headCommit();
      if (!h) throw new Error("no commits yet");
      return h;
    }
    const branchFile = Bun.file(join(this.ovc, "refs", "heads", rev));
    if (await branchFile.exists()) {
      return (await branchFile.text()).trim();
    }
    if (isHash(rev) && (await hasObject(this.ovc, rev))) {
      return rev;
    }
    const hits: string[] = [];
    for await (const [h] of this.log()) if (h.startsWith(rev)) hits.push(h);
    if (hits.length !== 1) throw new Error(hits.length ? `ambiguous revision: ${rev}` : `unknown revision: ${rev}`);
    return hits[0]!;
  }
}
