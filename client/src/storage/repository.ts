import { chmod, mkdir, readdir, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { diffTrees, findEntry, type Change } from "../core/diff.ts";
import { ancestors } from "../core/merge.ts";
import { isHash, sha256 } from "../core/hash.ts";
import { DEFAULT_IGNORE, loadIgnore, type IsIgnored } from "../core/ignore.ts";
import { buildTree, FILE_MODE, flattenTree, listFiles, type Trees, type WorkFile } from "../core/merkle.ts";
import { planUpdate, type Update } from "../core/update.ts";
import { compareStrings } from "../core/util.ts";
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
  parsePerson,
  type ChangesetV2,
  type Commit,
  type Person,
} from "./objects.ts";
import { computeFileChanges } from "./changes.ts";
import { usernameFor } from "../core/auth-token.ts";
import { markResolved, readOperation } from "./operation.ts";
import { hasAncestor } from "./sync.ts";

const exists = (p: string) => stat(p).then(() => true, () => false);

const BRANCH_REF = /^ref: refs\/heads\/([\w.\-/]+)$/;

export type StatusResult = {
  staged: Change[];
  unstaged: Change[];
  untracked: string[];
};

type RepoConfig = {
  version?: number;
  /** legacy "Name <email>"; `user` wins when set */
  author?: string;
  user?: { name?: string; email?: string };
  remotes?: Record<string, string>;
};

/** Lists a working copy's non-ignored files, keyed by repo-relative path. */
export type FileLister = (isIgnored: IsIgnored) => Promise<Map<string, WorkFile>>;

/** Changes a mount's working copy. Plain folders write to disk instead. */
export type Applier = (update: Update) => Promise<void>;

export type PullResult =
  | { status: "up-to-date" | "ahead" | "diverged" }
  | { status: "fast-forward"; from: string | null; to: string; changes: Change[]; update: Update };

const hashFile = async (f: WorkFile) => f.hash ?? sha256(await Bun.file(f.path).bytes());

/**
 * A repository: metadata in `ovc` (HEAD, refs, index, objects) and a working copy at `root`.
 * A plain folder keeps metadata in `<root>/.ovc` and is scanned from disk. A mount keeps metadata
 * outside the mount and passes `lister`, which asks the daemon, so files nobody opened are never read.
 */
export class Repository {
  readonly ovc: string;
  readonly indexPath: string;

  constructor(
    readonly root: string,
    ovc = join(root, ".ovc"),
    private readonly lister?: FileLister,
    private readonly applier?: Applier,
  ) {
    this.ovc = ovc;
    this.indexPath = join(this.ovc, "index");
  }

  static async init(root: string, ovc?: string): Promise<Repository> {
    const repo = new Repository(root, ovc);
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

  writeHead(value: string) {
    return writeAtomic(join(this.ovc, "HEAD"), value + "\n");
  }

  /** Refuses while a merge or rebase is stopped at a conflict. */
  async assertNoOperation(): Promise<void> {
    const op = await readOperation(this);
    if (op) throw new Error(`a ${op.kind} is in progress; finish it or run 'ovc ${op.kind} --abort'`);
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
    const heads = join(this.ovc, "refs", "heads");
    const entries = await readdir(heads, { recursive: true, withFileTypes: true }).catch(() => []);
    const branches = entries
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => relative(heads, join(e.parentPath, e.name)).replace(/\\/g, "/"))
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

  /**
   * Every non-ignored file of the working copy. A file whose size and mtime match its index
   * entry gets the stored hash, so only changed files are read and hashed.
   */
  async files(): Promise<Map<string, WorkFile>> {
    const isIgnored = await loadIgnore(this.ovc);
    const files = this.lister ? await this.lister(isIgnored) : await listFiles(this.root, isIgnored);
    const index = await this.getIndex();
    for (const [path, f] of files) {
      if (!f.hash && f.mtime !== undefined) f.hash = index.cachedHash(path, f.size, f.mtime);
    }
    return files;
  }

  /** A plain folder's file mtime, stored in the index so the next scan can skip re-hashing it. */
  private async diskMtime(path: string, size: number): Promise<number> {
    if (this.lister) return Date.now(); // mounts report no mtime, so the cache doesn't apply
    const s = await stat(join(this.root, path)).catch(() => null);
    return s && s.size === size ? s.mtimeMs : 0; // 0 never matches, so the file gets hashed
  }

  async workingTree(store = false) {
    const onBlob = store ? (h: string, b: Uint8Array<ArrayBuffer>) => writeBlob(this.ovc, h, b) : undefined;
    const tree = await buildTree(await this.files(), onBlob);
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
        await chmod(p, e.mode & 0o777);
      }
    }
  }

  async resetIndexToTree(treeHash: string | null): Promise<void> {
    const index = await this.getIndex();
    index.clear();
    if (treeHash) {
      for (const [path, e] of await flattenTree(treeHash, this.loader())) {
        if (e.type === "blob") index.set({ path, hash: e.hash, size: e.size, mtime: await this.diskMtime(path, e.size), mode: e.mode });
      }
    }
    await index.save();
  }

  // ---------------------------------------------------------------- working copy

  async checkout(target: string, createNew = false): Promise<{ branch: string | null; commit: string }> {
    // shortcut: the kernel would keep stale entries after a mount's files change under it.
    // Mounts need cache invalidation before they can switch commits.
    if (this.lister) throw new Error("checkout is not supported inside a mount yet");
    await this.assertNoOperation();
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

    // writes only what differs, handles files that become directories, and never buries untracked files
    await this.applyTree(await this.headTree(), (await readCommit(this.ovc, commit)).treeHash);
    await this.writeHead(branch ? `ref: refs/heads/${branch}` : commit);
    return { branch, commit };
  }

  /** Stages files or directories (relative to `cwd`). Returns the paths whose index entry changed. */
  async add(paths: string[], cwd = this.root): Promise<string[]> {
    if (!paths.length) return [];
    const index = await this.getIndex();
    const files = await this.files();
    const changed: string[] = [];

    for (const p of paths) {
      const relPath = relative(this.root, resolve(cwd, p)).replace(/\\/g, "/");
      if (relPath.startsWith("..") || relPath.startsWith("/")) {
        throw new Error(`path '${p}' is outside repository root`);
      }
      // "" is the repo root, so `ovc add .` covers everything
      const inScope = (path: string) => !relPath || path === relPath || path.startsWith(`${relPath}/`);
      let matched = false;

      for (const [path, f] of files) {
        if (!inScope(path)) continue;
        matched = true;
        // known for mount files nobody opened and for files unchanged since the index: nothing to read or store
        let hash = f.hash;
        if (!hash) {
          const bytes = await Bun.file(f.path).bytes();
          hash = sha256(bytes);
          await writeBlob(this.ovc, hash, bytes);
        }
        const mtime = f.mtime ?? Date.now();
        const prev = index.get(path);
        const same = prev && prev.hash === hash && prev.size === f.size && prev.mtime === mtime && (prev.mode ?? FILE_MODE) === f.mode;
        if (same) continue;
        index.set({ path, hash, size: f.size, mtime, mode: f.mode });
        changed.push(path);
      }
      // staged files that are gone from the working copy get unstaged
      for (const e of index.list()) {
        if (inScope(e.path) && !files.has(e.path)) {
          matched = true;
          index.delete(e.path);
          changed.push(e.path);
        }
      }
      // adding a conflicted path resolves it, even when the answer is "delete" and nothing is left to stage
      if (await markResolved(this, inScope)) matched = true;
      if (!matched && relPath) throw new Error(`pathspec '${p}' did not match any files`);
    }

    await index.save();
    return changed;
  }

  /** HEAD vs index (staged), index vs working tree (unstaged), and files not in the index (untracked). */
  async statusDetailed(): Promise<StatusResult> {
    const index = await this.getIndex();
    const stagedTree = index.buildTree();
    const staged = await diffTrees(await this.headTree(), stagedTree.hash, this.loader(stagedTree.trees));

    const files = await this.files();
    const unstaged: Change[] = [];
    for (const ie of index.list()) {
      const wf = files.get(ie.path);
      if (!wf) {
        unstaged.push({ path: ie.path, status: "DELETED" });
      } else if (wf.mode !== (ie.mode ?? FILE_MODE) || wf.size !== ie.size || (await hashFile(wf)) !== ie.hash) {
        unstaged.push({ path: ie.path, status: "MODIFIED" });
      }
    }
    const untracked = [...files.keys()].filter((p) => !index.get(p));

    unstaged.sort((a, b) => compareStrings(a.path, b.path));
    untracked.sort();
    return { staged, unstaged, untracked };
  }

  /** All changes between HEAD and the working tree, ignoring the index. */
  async status(): Promise<Change[]> {
    const work = await this.workingTree();
    return diffTrees(await this.headTree(), work.hash, this.loader(work.trees));
  }

  /**
   * Moves the current branch forward to `target`, a commit whose trees are already stored.
   * Returns "diverged" when the local branch has commits `target` doesn't (that needs a merge
   * or a rebase). A plain folder downloads the changed files' contents with `fetchBlobs`.
   */
  async pullTo(target: string, fetchBlobs?: (hashes: string[]) => Promise<unknown>): Promise<PullResult> {
    await this.assertNoOperation();
    const head = await this.headCommit();
    if (head === target) return { status: "up-to-date" };
    if (head && (await hasAncestor(this.ovc, head, target))) return { status: "ahead" };
    if (!(await hasAncestor(this.ovc, target, head))) return { status: "diverged" };

    const headTree = await this.headTree();
    const targetTree = (await readCommit(this.ovc, target)).treeHash;
    const changes = await diffTrees(headTree, targetTree, this.loader());
    const update = await this.applyTree(headTree, targetTree, { fetchBlobs });
    await this.moveHead(target);
    return { status: "fast-forward", from: head, to: target, changes, update };
  }

  /**
   * Changes the working copy and index from `fromTree` to `toTree`, touching only paths that
   * differ (identical subtrees are skipped). Every touched path must match `fromTree` in both the
   * working copy and the index, and all checks run before any file is written, so a refusal
   * changes nothing. `force` skips those checks (abort and skip), and `restore` lists paths to put
   * back to `toTree` even when the two trees don't differ there. Paths in `indexFrom.paths` get
   * their index entry from `indexFrom.tree` instead (a conflict keeps "ours" staged).
   */
  async applyTree(
    fromTree: string | null,
    toTree: string,
    opts: {
      fetchBlobs?: (hashes: string[]) => Promise<unknown>;
      force?: boolean;
      restore?: string[];
      indexFrom?: { tree: string; paths: string[] };
    } = {},
  ): Promise<Update> {
    const update = await planUpdate(fromTree, toTree, this.loader());
    if (opts.restore?.length) {
      const files = await this.files();
      const planned = new Set([...update.deletes, ...update.writes.map((w) => w.path)]);
      for (const path of opts.restore) {
        if (planned.has(path)) continue;
        const e = await findEntry(toTree, path, this.loader());
        if (e?.type === "blob") update.writes.push({ path, hash: e.hash, size: e.size, mode: e.mode });
        else if (!e && files.has(path)) update.deletes.push(path);
      }
    }
    const index = await this.getIndex();
    const touched = [...update.deletes, ...update.writes.map((w) => w.path)];

    if (!opts.force) {
      const files = await this.files();
      const dirty: string[] = [];
      const untracked: string[] = [];
      for (const path of touched) {
        const want = await findEntry(fromTree, path, this.loader());
        const blob = want?.type === "blob" ? want : null;
        const ie = index.get(path);
        const wf = files.get(path);
        if (!blob && wf && !ie) untracked.push(path);
        else if (ie?.hash !== blob?.hash || (ie && (ie.mode ?? FILE_MODE) !== blob!.mode)) dirty.push(path);
        else if (!!wf !== !!blob || (wf && (wf.mode !== blob!.mode || (await hashFile(wf)) !== blob!.hash))) dirty.push(path);
      }
      if (dirty.length) throw new Error(`would overwrite local changes in: ${dirty.join(", ")}\ncommit them first`);
      if (untracked.length) throw new Error(`would overwrite untracked files: ${untracked.join(", ")}`);
    }

    await this.writeFiles(update, opts.fetchBlobs);

    // index entries for untouched files stay; only the changed ones are updated
    for (const p of update.deletes) index.delete(p);
    for (const w of update.writes) {
      index.set({ path: w.path, hash: w.hash, size: w.size, mtime: await this.diskMtime(w.path, w.size), mode: w.mode });
    }
    for (const path of opts.indexFrom?.paths ?? []) {
      const e = await findEntry(opts.indexFrom!.tree, path, this.loader());
      if (e?.type === "blob") index.set({ path, hash: e.hash, size: e.size, mtime: 0, mode: e.mode });
      else index.delete(path);
    }
    await index.save();
    return update;
  }

  /** Writes `update` to the working copy only: no index, no refs. */
  async writeFiles(update: Update, fetchBlobs?: (hashes: string[]) => Promise<unknown>): Promise<void> {
    await this.assertNothingBuried(update);
    if (this.applier) return this.applier(update); // a mount: the daemon swaps tree nodes, content downloads on open
    await fetchBlobs?.(update.writes.map((w) => w.hash)); // only the changed files' contents
    for (const p of update.deletes) {
      await rm(join(this.root, p), { force: true });
      // trees don't record empty directories; rmdir fails on one that still holds something
      for (let d = dirname(p); d !== "."; d = dirname(d)) {
        if (!(await rmdir(join(this.root, d)).then(() => true, () => false))) break;
      }
    }
    for (const w of update.writes) {
      const p = join(this.root, w.path);
      await rm(p, { recursive: true, force: true }); // an emptied directory may stand where the file goes
      await mkdir(dirname(p), { recursive: true });
      await Bun.write(p, await readBlob(this.ovc, w.hash));
      await chmod(p, w.mode & 0o777);
    }
  }

  /**
   * Refuses, before anything changes, when writing `update` would remove a file it doesn't list:
   * one inside a directory that becomes a file, or a file where a directory has to be created.
   */
  private async assertNothingBuried(update: Update): Promise<void> {
    const deleted = new Set(update.deletes);
    const buried: string[] = [];
    // every file, ignored ones included: those would be lost just the same
    const mounted = this.lister ? [...(await this.lister(() => false)).keys()] : null;
    const isFile = async (path: string) =>
      mounted ? mounted.includes(path) : !!(await stat(join(this.root, path)).catch(() => null))?.isFile();
    const filesUnder = async (dir: string) => {
      if (mounted) return mounted.filter((f) => f.startsWith(`${dir}/`));
      const found = await readdir(join(this.root, dir), { recursive: true, withFileTypes: true }).catch(() => []);
      return found
        .filter((d) => !d.isDirectory())
        .map((d) => relative(this.root, join(d.parentPath, d.name)).replace(/\\/g, "/"));
    };
    for (const { path } of update.writes) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join("/");
        if (!deleted.has(parent) && (await isFile(parent))) buried.push(parent);
      }
      buried.push(...(await filesUnder(path)).filter((f) => !deleted.has(f)));
    }
    if (buried.length) {
      throw new Error(`would delete files that are in the way: ${[...new Set(buried)].join(", ")}\nmove them first`);
    }
  }

  /** Points the current branch (or a detached HEAD) at `commit`. */
  async moveHead(commit: string) {
    if (isHash(await this.readHead())) return this.writeHead(commit);
    const ref = await this.headRef();
    await mkdir(dirname(ref), { recursive: true });
    await writeAtomic(ref, commit + "\n");
  }

  // ---------------------------------------------------------------- config

  private configPath() {
    return join(this.ovc, "config.json");
  }

  private readConfig(fallback: RepoConfig): Promise<RepoConfig> {
    return Bun.file(this.configPath()).json().catch(() => fallback);
  }

  /** OVC_AUTHOR ("Name <email>") wins, then `user.name`/`user.email`, then the legacy `author` key. */
  async author(): Promise<Person> {
    if (process.env.OVC_AUTHOR) return parsePerson(process.env.OVC_AUTHOR);
    const cfg = await this.readConfig({});
    if (cfg.user?.name || cfg.user?.email) return { name: cfg.user.name ?? "Unknown", email: cfg.user.email ?? "" };
    if (cfg.author) return parsePerson(cfg.author);
    // nothing configured: the account `ovc login` saved for origin's server
    const origin = cfg.remotes?.origin;
    const username = origin ? usernameFor(origin) : null;
    return username ? { name: username, email: "" } : parsePerson("Unknown <unknown@localhost>");
  }

  /** OVC_COMMITTER ("Name <email>"), else the author. */
  async committer(): Promise<Person> {
    return process.env.OVC_COMMITTER ? parsePerson(process.env.OVC_COMMITTER) : this.author();
  }

  async getConfig(key: "user.name" | "user.email"): Promise<string | null> {
    const user = (await this.readConfig({})).user;
    return (key === "user.name" ? user?.name : user?.email) ?? null;
  }

  async setConfig(key: "user.name" | "user.email", value: string): Promise<void> {
    const cfg = await this.readConfig({ version: 1 });
    cfg.user = { ...cfg.user, [key === "user.name" ? "name" : "email"]: value };
    await Bun.write(this.configPath(), JSON.stringify(cfg, null, 2) + "\n");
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
    await this.assertNoOperation();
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

    const now = Date.now();
    const commit: ChangesetV2 = {
      type: "changeset",
      version: 2,
      treeHash,
      parents: parent ? [parent] : [],
      author: await this.author(),
      authorDate: now,
      committer: await this.committer(),
      commitDate: now,
      message,
      fileChanges: await computeFileChanges(parentTree, treeHash, this.loader()),
    };
    const hash = await writeCommit(this.ovc, commit);
    await this.moveHead(hash);
    return hash;
  }

  /** HEAD's history along first parents, like `git log --first-parent`. */
  async *log(): AsyncGenerator<[string, Commit]> {
    for (let h = await this.headCommit(); h; ) {
      const c = await readCommit(this.ovc, h);
      yield [h, c];
      h = c.parents[0] ?? null; // first-parent history
    }
  }

  /** Accepts HEAD, a branch name, a full hash, or a unique prefix of a commit on any branch. */
  async resolve(rev: string): Promise<string> {
    if (rev === "HEAD") {
      const h = await this.headCommit();
      if (!h) throw new Error("no commits yet");
      return h;
    }
    const branchCommit = await this.readBranch(rev);
    if (branchCommit !== null) return branchCommit;
    if (isHash(rev) && (await hasObject(this.ovc, rev))) return rev;
    // prefixes match any commit reachable from a branch or HEAD, through every parent
    const tips = [await this.headCommit(), ...(await Promise.all((await this.listBranches()).branches.map((b) => this.readBranch(b))))];
    const seen = new Set<string>();
    for (const t of tips) if (t && !seen.has(t)) for (const h of await ancestors(t, (h) => readCommit(this.ovc, h))) seen.add(h);
    const hits = [...seen].filter((h) => h.startsWith(rev));
    if (hits.length !== 1) throw new Error(hits.length ? `ambiguous revision: ${rev}` : `unknown revision: ${rev}`);
    return hits[0]!;
  }
}
