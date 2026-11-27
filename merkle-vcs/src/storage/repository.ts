import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { diffTrees, type Change } from "../core/diff.ts";
import { isHash, sha256 } from "../core/hash.ts";
import { DEFAULT_IGNORE, loadIgnore, type IsIgnored } from "../core/ignore.ts";
import { buildTree, flattenTree, type Trees } from "../core/merkle.ts";
import { childPath, compareStrings } from "../core/util.ts";
import { Index } from "./index.ts";
import {
  hasObject,
  readBlob,
  readCommit,
  readTree,
  writeAtomic,
  writeBlob,
  writeCommit,
  writeTree,
  type Commit,
} from "./objects.ts";

const exists = (p: string) => stat(p).then(() => true, () => false);

const BRANCH_REF = /^ref: refs\/heads\/([\w.\-/]+)$/;

export type StatusResult = {
  staged: Change[];
  unstaged: Change[];
  untracked: string[];
};

type RepoConfig = { version?: number; author?: string; remotes?: Record<string, string> };

/** Visits every non-ignored regular file under `dir`; unreadable dirs are skipped. */
async function walkFiles(
  dir: string,
  rel: string,
  isIgnored: IsIgnored,
  onFile: (fullPath: string, relPath: string) => Promise<void>,
): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, e.name);
    const relPath = childPath(rel, e.name);
    if (isIgnored(relPath, e.name)) continue;
    if (e.isDirectory()) await walkFiles(full, relPath, isIgnored, onFile);
    else if (e.isFile()) await onFile(full, relPath);
  }
}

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
    await repo.writeHead("ref: refs/heads/main");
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

  getIndex(): Promise<Index> {
    return Index.load(this.indexPath);
  }

  // ---------------------------------------------------------------- HEAD & refs

  private async readHead(): Promise<string> {
    return (await Bun.file(join(this.ovc, "HEAD")).text()).trim();
  }

  private writeHead(value: string) {
    return Bun.write(join(this.ovc, "HEAD"), value + "\n");
  }

  /** Path of a branch file, e.g. .ovc/refs/heads/main. */
  branchPath(name: string): string {
    return join(this.ovc, "refs", "heads", name);
  }

  /** Commit a branch points to, or null if the branch doesn't exist. */
  async readBranch(name: string): Promise<string | null> {
    const file = Bun.file(this.branchPath(name));
    return (await file.exists()) ? (await file.text()).trim() : null;
  }

  /** Path of the branch file HEAD points to, e.g. .ovc/refs/heads/main. */
  async headRef(): Promise<string> {
    const head = await this.readHead();
    const m = BRANCH_REF.exec(head);
    if (!m || m[1]!.includes("..")) throw new Error(`unsupported HEAD: ${head}`);
    return this.branchPath(m[1]!);
  }

  async currentBranch(): Promise<string | null> {
    return BRANCH_REF.exec(await this.readHead())?.[1] ?? null;
  }

  async headCommit(): Promise<string | null> {
    const head = await this.readHead();
    if (isHash(head)) return head; // detached
    const file = Bun.file(await this.headRef());
    if (!(await file.exists())) return null;
    const hash = (await file.text()).trim();
    if (!isHash(hash)) throw new Error(`corrupt branch ref: ${hash}`);
    return hash;
  }

  async headTree(): Promise<string | null> {
    const c = await this.headCommit();
    return c ? (await readCommit(this.ovc, c)).treeHash : null;
  }

  /** Root tree of a revision (branch, hash, prefix or HEAD). */
  async treeOf(rev: string): Promise<string> {
    return (await readCommit(this.ovc, await this.resolve(rev))).treeHash;
  }

  async listBranches(): Promise<{ current: string | null; branches: string[] }> {
    const current = await this.currentBranch();
    const entries = await readdir(join(this.ovc, "refs", "heads"), { recursive: true, withFileTypes: true })
      .catch(() => []);
    const branches = entries
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
    return { current, branches };
  }

  /** Creates a branch at the current HEAD commit. */
  async createBranch(name: string): Promise<string> {
    const path = this.branchPath(name);
    if (await Bun.file(path).exists()) throw new Error(`fatal: a branch named '${name}' already exists`);
    const cur = await this.headCommit();
    if (!cur) throw new Error("fatal: cannot create branch on empty repository without commits");
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, cur + "\n");
    return cur;
  }

  // ---------------------------------------------------------------- trees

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

  /** Writes every file of `treeHash` into `dir` (does not delete extra files). */
  async restoreTree(treeHash: string, dir = this.root): Promise<void> {
    for (const e of await readTree(this.ovc, treeHash)) {
      const p = join(dir, e.name);
      if (e.type === "tree") {
        await mkdir(p, { recursive: true });
        await this.restoreTree(e.hash, p);
      } else {
        await Bun.write(p, await readBlob(this.ovc, e.hash));
      }
    }
  }

  async resetIndexToTree(treeHash: string | null): Promise<void> {
    const index = await this.getIndex();
    index.clear();
    if (treeHash) {
      for (const [path, e] of await flattenTree(treeHash, this.loader())) {
        if (e.type === "blob") index.set({ path, hash: e.hash, size: e.size, mtime: Date.now() });
      }
    }
    await index.save();
  }

  // ---------------------------------------------------------------- working copy

  async checkout(target: string, createNew = false): Promise<{ branch: string | null; commit: string }> {
    const { staged, unstaged } = await this.statusDetailed();
    if (staged.length > 0 || unstaged.length > 0) {
      throw new Error("cannot checkout with unstaged changes. Please commit first.");
    }

    let commit: string;
    let branch: string | null = null;
    if (createNew) {
      commit = await this.createBranch(target);
      branch = target;
    } else {
      const branchCommit = await this.readBranch(target);
      if (branchCommit !== null) {
        commit = branchCommit;
        branch = target;
      } else {
        commit = await this.resolve(target);
      }
    }

    const targetTree = (await readCommit(this.ovc, commit)).treeHash;
    const curTree = await this.headTree();
    if (curTree && curTree !== targetTree) {
      for (const d of await diffTrees(curTree, targetTree, this.loader())) {
        if (d.status === "DELETED") await rm(join(this.root, d.path), { force: true, recursive: true });
      }
    }

    await this.restoreTree(targetTree);
    await this.resetIndexToTree(targetTree);
    await this.writeHead(branch ? `ref: refs/heads/${branch}` : commit);
    return { branch, commit };
  }

  /** Stages files or directories (relative to `cwd`). Returns the paths whose index entry changed. */
  async add(paths: string[], cwd = this.root): Promise<string[]> {
    if (!paths.length) return [];
    const index = await this.getIndex();
    const isIgnored = await loadIgnore(this.root);
    const changed: string[] = [];

    const unstage = (relPath: string) => {
      if (index.delete(relPath)) changed.push(relPath);
    };

    const stageFile = async (fullPath: string, relPath: string) => {
      const fstat = await stat(fullPath).catch(() => null);
      if (!fstat) return unstage(relPath);
      if (!fstat.isFile()) return;
      const bytes = await Bun.file(fullPath).bytes();
      const hash = sha256(bytes);
      await writeBlob(this.ovc, hash, bytes);
      index.set({ path: relPath, hash, size: bytes.length, mtime: fstat.mtimeMs });
      changed.push(relPath);
    };

    for (const p of paths) {
      const absPath = resolve(cwd, p);
      const relPath = relative(this.root, absPath).replace(/\\/g, "/");
      if (relPath.startsWith("..") || relPath.startsWith("/")) {
        throw new Error(`path '${p}' is outside repository root`);
      }

      if (relPath === "" || relPath === ".") {
        // whole repo: stage everything, then drop index entries whose file is gone
        await walkFiles(this.root, "", isIgnored, stageFile);
        for (const entry of index.list()) {
          if (!(await exists(join(this.root, entry.path)))) unstage(entry.path);
        }
        continue;
      }

      const s = await stat(absPath).catch(() => null);
      if (!s) {
        if (!index.get(relPath)) throw new Error(`pathspec '${p}' did not match any files`);
        unstage(relPath);
      } else if (s.isDirectory()) {
        await walkFiles(absPath, relPath, isIgnored, stageFile);
      } else if (s.isFile() && !isIgnored(relPath, basename(absPath))) {
        await stageFile(absPath, relPath);
      }
    }

    await index.save();
    return changed;
  }

  /** HEAD vs index (staged), index vs working tree (unstaged), and files not in the index (untracked). */
  async statusDetailed(): Promise<StatusResult> {
    const index = await this.getIndex();
    const stagedTree = index.buildTree();
    const staged = await diffTrees(await this.headTree(), stagedTree.hash, this.loader(stagedTree.trees));

    const working = new Map<string, { size: number }>();
    await walkFiles(this.root, "", await loadIgnore(this.root), async (full, rel) => {
      working.set(rel, { size: (await stat(full)).size });
    });

    const unstaged: Change[] = [];
    for (const ie of index.list()) {
      const wf = working.get(ie.path);
      if (!wf) {
        unstaged.push({ path: ie.path, status: "DELETED" });
      } else if (wf.size !== ie.size || sha256(await Bun.file(join(this.root, ie.path)).bytes()) !== ie.hash) {
        unstaged.push({ path: ie.path, status: "MODIFIED" });
      }
    }
    const untracked = [...working.keys()].filter((p) => !index.get(p));

    unstaged.sort((a, b) => compareStrings(a.path, b.path));
    untracked.sort();
    return { staged, unstaged, untracked };
  }

  /** All changes between HEAD and the working tree, ignoring the index. */
  async status(): Promise<Change[]> {
    const work = await this.workingTree();
    return diffTrees(await this.headTree(), work.hash, this.loader(work.trees));
  }

  // ---------------------------------------------------------------- config

  private configPath() {
    return join(this.ovc, "config.json");
  }

  private readConfig(fallback: RepoConfig): Promise<RepoConfig> {
    return Bun.file(this.configPath()).json().catch(() => fallback);
  }

  async author(): Promise<string> {
    if (process.env.OVC_AUTHOR) return process.env.OVC_AUTHOR;
    return (await this.readConfig({})).author ?? "Unknown <unknown@localhost>";
  }

  async getRemote(name = "origin"): Promise<string | null> {
    return (await this.readConfig({})).remotes?.[name] ?? null;
  }

  async setRemote(name: string, url: string): Promise<void> {
    const cfg = await this.readConfig({ version: 1 });
    cfg.remotes = { ...cfg.remotes, [name]: url };
    await Bun.write(this.configPath(), JSON.stringify(cfg, null, 2) + "\n");
  }

  // ---------------------------------------------------------------- history

  /**
   * Commits the staged tree. With no index file yet, snapshots the whole working tree
   * and creates the index from it. Returns null when the tree equals HEAD's.
   */
  async commit(message: string): Promise<string | null> {
    const parent = await this.headCommit();
    const parentTree = await this.headTree();

    let treeHash: string;
    if (!(await Bun.file(this.indexPath).exists())) {
      treeHash = (await this.workingTree(true)).hash;
      await this.resetIndexToTree(treeHash);
    } else {
      const built = (await this.getIndex()).buildTree();
      treeHash = built.hash;
      for (const [h, entries] of built.trees) await writeTree(this.ovc, h, entries);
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
    if (isHash(await this.readHead())) {
      await this.writeHead(hash);
    } else {
      const ref = await this.headRef();
      await mkdir(dirname(ref), { recursive: true });
      await writeAtomic(ref, hash + "\n");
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

  /** Accepts HEAD, a branch name, a full hash, or a unique prefix of a commit in HEAD's history. */
  async resolve(rev: string): Promise<string> {
    if (rev === "HEAD") {
      const h = await this.headCommit();
      if (!h) throw new Error("no commits yet");
      return h;
    }
    const branchCommit = await this.readBranch(rev);
    if (branchCommit !== null) return branchCommit;
    if (isHash(rev) && (await hasObject(this.ovc, rev))) return rev;
    const hits: string[] = [];
    for await (const [h] of this.log()) if (h.startsWith(rev)) hits.push(h);
    if (hits.length !== 1) throw new Error(hits.length ? `ambiguous revision: ${rev}` : `unknown revision: ${rev}`);
    return hits[0]!;
  }
}
