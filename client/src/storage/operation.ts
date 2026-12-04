import { rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { sha256 } from "../core/hash.ts";
import type { Trees } from "../core/merkle.ts";
import type { Update } from "../core/update.ts";
import { mergeBase, mergeTrees, parentsOf, type Conflict, type MergeIO } from "../core/merge.ts";
import { computeFileChanges } from "./changes.ts";
import {
  hasObject,
  readBlob,
  readCommit,
  writeAtomic,
  writeBlob,
  writeCommit,
  writeTree,
  type ChangesetV2,
  type Commit,
  type Person,
} from "./objects.ts";
import type { Repository } from "./repository.ts";
import { fetchBlobs, hasAncestor } from "./sync.ts";

/**
 * A merge or rebase stopped at a conflict, stored in .ovc/OPERATION.json. It's written before the
 * working copy changes, so `--abort` can always put back `origHead`. `applied` is the tree the
 * working copy holds; `applying` is set while it's being changed to that tree.
 */
export type Operation = {
  kind: "merge" | "rebase";
  origHead: string;
  branch: string | null; // null when HEAD is detached
  applied: string;
  applying?: string;
  conflicts: Conflict[];
  remote: string | null; // where missing blobs download from
  // merge
  theirs?: string;
  message?: string;
  // rebase: commits still to replay, the one that conflicted, and the new commit chain's tip
  upstream?: string;
  todo?: string[];
  current?: string | null;
  head?: string;
  squash?: boolean; // `todo` and `current` hold the one commit that stands for the whole range
};

const opPath = (repo: Repository) => join(repo.ovc, "OPERATION.json");

export async function readOperation(repo: Repository): Promise<Operation | null> {
  const f = Bun.file(opPath(repo));
  return (await f.exists()) ? f.json() : null;
}
export const saveOperation = (repo: Repository, op: Operation) => writeAtomic(opPath(repo), JSON.stringify(op, null, 2) + "\n");
export const clearOperation = (repo: Repository) => rm(opPath(repo), { force: true });

const treeOf = async (repo: Repository, commit: string) => (await readCommit(repo.ovc, commit)).treeHash;

/**
 * Writes a v2 changeset. `fileChanges` are against the first parent, as the server checks them.
 * A replayed commit passes its original author and authorDate; the committer is always whoever runs this.
 */
async function writeChangeset(
  repo: Repository,
  c: { treeHash: string; parents: string[]; message: string; author?: Person; authorDate?: number },
): Promise<string> {
  const now = Date.now();
  const parentTree = c.parents[0] ? await treeOf(repo, c.parents[0]) : null;
  const commit: ChangesetV2 = {
    type: "changeset",
    version: 2,
    treeHash: c.treeHash,
    parents: c.parents,
    author: c.author ?? (await repo.author()),
    authorDate: c.authorDate ?? now,
    committer: await repo.committer(),
    commitDate: now,
    message: c.message,
    fileChanges: await computeFileChanges(parentTree, c.treeHash, repo.loader()),
  };
  return writeCommit(repo.ovc, commit);
}

/** `c` replayed onto `parent` with `treeHash`: same author, date and message, new committer. */
const replayCommit = (repo: Repository, c: Commit, parent: string, treeHash: string) =>
  writeChangeset(repo, { treeHash, parents: [parent], message: c.message, author: c.author, authorDate: c.authorDate });
const short = (h: string) => h.slice(0, 7);

/**
 * Reads and writes blobs for mergeTrees, downloading the ones a lazy clone or mount doesn't have.
 * With `memory`, new blobs and trees stay in it instead of the object store (dry runs).
 */
async function mergeIO(
  repo: Repository,
  remote: string | null,
  memory?: { blobs: Map<string, Uint8Array>; trees: Trees },
): Promise<MergeIO> {
  const url = remote ? await repo.getRemote(remote) : null;
  return {
    load: repo.loader(memory?.trees),
    readBlob: async (h) => {
      const held = memory?.blobs.get(h);
      if (held) return held;
      if (url && !(await hasObject(repo.ovc, h))) await fetchBlobs(repo, url, [h]);
      return readBlob(repo.ovc, h);
    },
    writeBlob: async (bytes) => {
      const h = sha256(bytes);
      if (memory) memory.blobs.set(h, bytes);
      else await writeBlob(repo.ovc, h, bytes as Uint8Array<ArrayBuffer>);
      return h;
    },
  };
}

async function fetcher(repo: Repository, remote: string | null) {
  const url = remote ? await repo.getRemote(remote) : null;
  return url ? (hashes: string[]) => fetchBlobs(repo, url, hashes) : undefined;
}

/**
 * Moves the working copy from `op.applied` to `to`, recording `applying` first so a crash midway
 * can still be aborted. When it's refused (local changes, untracked files), nothing was written:
 * the state on disk goes back to what it was (none for a fresh operation) and the error is rethrown.
 */
async function moveWorkingCopy(
  repo: Repository,
  op: Operation,
  to: string,
  opts: { force?: boolean; restore?: string[]; conflicts?: Conflict[]; oursTree?: string } = {},
) {
  const before = await readOperation(repo);
  await saveOperation(repo, { ...op, applying: to });
  try {
    await repo.applyTree(op.applied, to, {
      fetchBlobs: await fetcher(repo, op.remote),
      force: opts.force,
      restore: opts.restore,
      // file/dir keeps the merged entries: "ours" there would stage a file and a directory under one name
      indexFrom: opts.conflicts?.length
        ? { tree: opts.oursTree!, paths: opts.conflicts.filter((c) => c.kind !== "file/dir").map((c) => c.path) }
        : undefined,
    });
  } catch (e) {
    await (before ? saveOperation(repo, before) : clearOperation(repo));
    throw e;
  }
  op.applied = to;
  delete op.applying;
}

async function storeTrees(repo: Repository, trees: Trees) {
  for (const [h, entries] of trees) await writeTree(repo.ovc, h, entries);
}

export type OpResult =
  | { status: "up-to-date" | "fast-forward" }
  | { status: "done"; commit: string; skipped?: string[] }
  | { status: "conflict"; conflicts: Conflict[]; current?: string };

// ---------------------------------------------------------------- merge

/** Merges `rev` into HEAD: fast-forwards when it can, otherwise makes a two-parent commit. */
export async function merge(
  repo: Repository,
  rev: string,
  opts: { remote?: string | null; message?: string; label?: string } = {},
): Promise<OpResult> {
  await repo.assertNoOperation();
  const head = await repo.headCommit();
  if (!head) throw new Error("no commits yet");
  const theirs = await repo.resolve(rev);
  const remote = opts.remote ?? (await defaultRemote(repo));
  if (await hasAncestor(repo.ovc, head, theirs)) return { status: "up-to-date" };
  if (await hasAncestor(repo.ovc, theirs, head)) {
    await repo.applyTree(await treeOf(repo, head), await treeOf(repo, theirs), { fetchBlobs: await fetcher(repo, remote) });
    await repo.moveHead(theirs);
    return { status: "fast-forward" };
  }
  if ((await repo.statusDetailed()).staged.length) throw new Error("you have staged changes; commit them first");
  const base = await mergeBase(head, theirs, (h) => readCommit(repo.ovc, h));
  if (!base) throw new Error(`refusing to merge unrelated histories`);

  const branch = await repo.currentBranch();
  const ours = await treeOf(repo, head);
  const labels = { ours: branch ?? "HEAD", theirs: opts.label ?? rev };
  const r = await mergeTrees(await treeOf(repo, base), ours, await treeOf(repo, theirs), await mergeIO(repo, remote), labels);
  await storeTrees(repo, r.trees);

  const op: Operation = {
    kind: "merge",
    origHead: head,
    branch,
    applied: ours,
    conflicts: r.conflicts,
    remote,
    theirs,
    message: opts.message ?? `Merge branch '${labels.theirs}'`,
  };
  await moveWorkingCopy(repo, op, r.tree, { conflicts: r.conflicts, oursTree: ours });
  if (r.conflicts.length) {
    await saveOperation(repo, op);
    return { status: "conflict", conflicts: r.conflicts };
  }
  const commit = await writeMergeCommit(repo, op, r.tree);
  return { status: "done", commit };
}

/** Records the merge commit for `op` and ends the merge. `ovc commit` calls it after conflicts. */
export async function writeMergeCommit(repo: Repository, op: Operation, treeHash: string, message?: string): Promise<string> {
  const hash = await writeChangeset(repo, {
    treeHash,
    parents: [op.origHead, op.theirs!],
    message: message?.trim() || op.message!,
  });
  await repo.moveHead(hash);
  await clearOperation(repo);
  return hash;
}

// ---------------------------------------------------------------- rebase

/** What rebasing HEAD onto `upstream` takes: nothing, a fast-forward, or replaying `todo`. */
async function planRebase(
  repo: Repository,
  head: string,
  upstream: string,
  squash?: boolean,
): Promise<{ status: "up-to-date" | "fast-forward" } | { status: "replay"; base: string; todo: string[] }> {
  const contains = await hasAncestor(repo.ovc, head, upstream);
  // squashing still has work to do when the upstream is already in HEAD
  if (contains && !squash) return { status: "up-to-date" };
  if (!contains && (await hasAncestor(repo.ovc, upstream, head))) return { status: "fast-forward" };
  const base = contains ? upstream : await mergeBase(head, upstream, (h) => readCommit(repo.ovc, h));
  if (!base) throw new Error("refusing to rebase onto an unrelated history");

  const todo: string[] = [];
  for (let h: string | null = head; h && h !== base; ) {
    const c = await readCommit(repo.ovc, h);
    if (parentsOf(c).length > 1) throw new Error(`cannot rebase: ${short(h)} is a merge commit`);
    todo.unshift(h);
    h = c.parents[0] ?? null;
  }
  if (contains && todo.length < 2) return { status: "up-to-date" };
  return { status: "replay", base, todo };
}

const defaultRemote = async (repo: Repository) => ((await repo.getRemote()) ? "origin" : null);

/**
 * Replays the commits on HEAD that `rev` lacks on top of `rev`, one by one, or as a single commit
 * with `squash`. The branch only moves at the end.
 */
export async function rebase(
  repo: Repository,
  rev: string,
  opts: { remote?: string | null; label?: string; squash?: boolean; message?: string } = {},
): Promise<OpResult> {
  await repo.assertNoOperation();
  const head = await repo.headCommit();
  if (!head) throw new Error("no commits yet");
  const { staged, unstaged } = await repo.statusDetailed();
  if (staged.length || unstaged.length) throw new Error("cannot rebase: you have uncommitted changes; commit them first");
  const upstream = await repo.resolve(rev);
  const remote = opts.remote ?? (await defaultRemote(repo));
  const plan = await planRebase(repo, head, upstream, opts.squash);
  if (plan.status !== "replay") {
    if (plan.status === "fast-forward") {
      await repo.applyTree(await treeOf(repo, head), await treeOf(repo, upstream), { fetchBlobs: await fetcher(repo, remote) });
      await repo.moveHead(upstream);
    }
    return { status: plan.status };
  }

  let todo = plan.todo;
  if (opts.squash) {
    // one commit holding the whole range, so replaying it is a single three-way merge
    const messages = await Promise.all(todo.map(async (h) => (await readCommit(repo.ovc, h)).message));
    todo = [
      await writeChangeset(repo, {
        treeHash: await treeOf(repo, head),
        parents: [plan.base],
        message: opts.message?.trim() || messages.join("\n\n"),
      }),
    ];
  }
  const op: Operation = {
    kind: "rebase",
    origHead: head,
    branch: await repo.currentBranch(),
    applied: await treeOf(repo, head),
    conflicts: [],
    remote,
    upstream: opts.label ?? rev,
    todo,
    current: null,
    head: upstream,
    squash: opts.squash,
  };
  return replay(repo, op, []);
}

async function replay(repo: Repository, op: Operation, skipped: string[]): Promise<OpResult> {
  const io = await mergeIO(repo, op.remote);
  // the loop works on the object store only; the working copy changes at a conflict or at the end
  while (op.todo!.length) {
    const ci = op.todo![0]!;
    const c = await readCommit(repo.ovc, ci);
    const ours = await treeOf(repo, op.head!);
    // the base is the replayed commit's parent: this applies exactly that commit's change
    const base = c.parents[0] ? await treeOf(repo, c.parents[0]) : null;
    const labels = { ours: op.upstream!, theirs: `${short(ci)} ${c.message.split("\n")[0]}` };
    const r = await mergeTrees(base, ours, c.treeHash, io, labels);
    await storeTrees(repo, r.trees);
    op.todo!.shift();
    if (r.conflicts.length) {
      op.current = ci;
      op.conflicts = r.conflicts;
      await moveWorkingCopy(repo, op, r.tree, { conflicts: r.conflicts, oursTree: ours });
      await saveOperation(repo, op);
      await repo.writeHead(op.head!); // detached at the replayed tip, so status and commit see the right base
      return { status: "conflict", conflicts: r.conflicts, current: ci };
    }
    if (r.tree === ours) skipped.push(ci); // already upstream
    else op.head = await replayCommit(repo, c, op.head!, r.tree);
  }

  op.current = null;
  op.conflicts = [];
  await moveWorkingCopy(repo, op, await treeOf(repo, op.head!));
  await saveOperation(repo, op);
  if (op.branch) {
    await writeAtomic(repo.branchPath(op.branch), op.head + "\n");
    await repo.writeHead(`ref: refs/heads/${op.branch}`);
  } else await repo.writeHead(op.head!);
  await clearOperation(repo);
  return { status: "done", commit: op.head!, skipped };
}

/** Conflicts with no markers in the file, so only `ovc add` shows the user looked at them. */
export const NEEDS_ADD: Conflict["kind"][] = ["binary", "modify/delete", "rename"];
export const isPending = (c: Conflict) => !(c.resolved && NEEDS_ADD.includes(c.kind));

/** Records that `ovc add` covered these conflicts. Returns whether `inScope` matched any of them. */
export async function markResolved(repo: Repository, inScope: (path: string) => boolean): Promise<boolean> {
  const op = await readOperation(repo);
  const hit = (op?.conflicts ?? []).filter((c) => [c.path, ...(c.others ?? [])].some(inScope));
  if (!hit.length) return false;
  for (const c of hit) c.resolved = true;
  await saveOperation(repo, op!);
  return true;
}

/** Every path a conflict wrote or asks the user to decide on. */
const conflictPaths = (conflicts: Conflict[]) => conflicts.flatMap((c) => [c.path, ...(c.others ?? [])]);

const MARKER = /^(<{7}|\|{7}|>{7}) /m;

/**
 * Stages the conflicted paths as the user left them. Refuses while any still has conflict
 * markers. A conflicted file the user deleted is removed from the index.
 */
async function stageConflicts(repo: Repository, op: Operation) {
  const files = await repo.files();
  const io = await mergeIO(repo, op.remote); // a mount may not have downloaded a conflicted file's content
  const unresolved: string[] = [];
  for (const c of op.conflicts) {
    const { path, kind, others } = c;
    if (kind === "file/dir" && files.has(others![0]!)) {
      unresolved.push(`${others![0]} (move or delete it: the directory '${path}' has its name)`);
    }
    if (NEEDS_ADD.includes(kind)) {
      if (isPending(c)) unresolved.push(`${path} (${kind}: keep or change it, then run 'ovc add ${path}')`);
      continue;
    }
    const f = files.get(path);
    if (!f || kind === "file/dir") continue;
    const bytes = f.hash ? await io.readBlob(f.hash) : await Bun.file(f.path).bytes();
    if (MARKER.test(new TextDecoder().decode(bytes))) unresolved.push(`${path} (conflict markers)`);
  }
  if (unresolved.length) throw new Error(`fix the conflicts first:\n  ${unresolved.join("\n  ")}`);

  const paths = conflictPaths(op.conflicts);
  const present = paths.filter((p) => files.has(p));
  if (present.length) await repo.add(present);
  const index = await repo.getIndex();
  for (const p of paths) if (!files.has(p)) index.delete(p);
  await index.save();
  op.conflicts = [];
}

/** Commits the staged tree of the conflict-free index. */
async function indexTree(repo: Repository): Promise<string> {
  const built = (await repo.getIndex()).buildTree();
  await storeTrees(repo, built.trees);
  return built.hash;
}

/** `ovc commit` during a merge: records the two-parent commit, even when the tree equals HEAD's. */
export async function finishMerge(repo: Repository, op: Operation, message?: string): Promise<string> {
  await stageConflicts(repo, op);
  return writeMergeCommit(repo, op, await indexTree(repo), message);
}

/** `ovc rebase --continue`: commits the resolved replay and goes on with the rest. */
export async function continueRebase(repo: Repository): Promise<OpResult> {
  const op = await readOperation(repo);
  if (op?.kind !== "rebase") throw new Error("no rebase in progress");
  await stageConflicts(repo, op);
  // anything left unstaged would be missing from this commit
  const left = (await repo.statusDetailed()).unstaged.map((c) => c.path);
  if (left.length) throw new Error(`'ovc add' these changes first: ${left.join(", ")}`);
  const tree = await indexTree(repo);
  const skipped: string[] = [];
  if (op.current) {
    const c = await readCommit(repo.ovc, op.current);
    if (tree === (await treeOf(repo, op.head!))) skipped.push(op.current);
    else {
      op.head = await replayCommit(repo, c, op.head!, tree);
      await repo.moveHead(op.head);
    }
  }
  op.applied = tree;
  op.current = null;
  await saveOperation(repo, op);
  return replay(repo, op, skipped);
}

/** `ovc rebase --skip`: throws away the conflicted commit, including any fixes, and goes on. */
export async function skipRebase(repo: Repository): Promise<OpResult> {
  const op = await readOperation(repo);
  if (op?.kind !== "rebase") throw new Error("no rebase in progress");
  if (op.squash) throw new Error("a squash is a single commit; use 'ovc rebase --abort'");
  if (!op.current) throw new Error("no commit is stopped here; run 'ovc rebase --continue'");
  const tree = await treeOf(repo, op.head!);
  // the conflicts stay in the state while the files move back, so a crash can still be aborted
  await moveWorkingCopy(repo, op, tree, { force: true, restore: conflictPaths(op.conflicts) });
  await repo.resetIndexToTree(tree);
  op.current = null;
  op.conflicts = [];
  await saveOperation(repo, op);
  return replay(repo, op, []);
}

/** `ovc checkout --ours|--theirs`: puts one side's version of conflicted files in the working copy. */
export async function checkoutSide(repo: Repository, side: "ours" | "theirs", paths: string[], cwd = repo.root): Promise<void> {
  const op = await readOperation(repo);
  if (!op) throw new Error("--ours and --theirs only work while a merge or rebase has conflicts");
  // check every path before writing any
  const picked = paths.map((p) => {
    const path = relative(repo.root, resolve(cwd, p)).replace(/\\/g, "/");
    const c = op.conflicts.find((c) => c.path === path);
    if (!c) throw new Error(`'${p}' is not a conflicted path`);
    if (c.kind === "file/dir" || c.kind === "rename") {
      throw new Error(`'${p}' is a ${c.kind} conflict: keep, move or delete these yourself: ${[c.path, ...c.others!].join(", ")}`);
    }
    return c;
  });
  const io = await mergeIO(repo, op.remote);
  const files = await repo.files();
  const update: Update = { deletes: [], writes: [] };
  for (const c of picked) {
    const v = c[side];
    if (v) update.writes.push({ path: c.path, hash: v.hash, size: (await io.readBlob(v.hash)).length, mode: v.mode });
    else if (files.has(c.path)) update.deletes.push(c.path); // that side deleted it
  }
  await repo.writeFiles(update);
}

export type DryRun =
  | { status: "up-to-date" | "fast-forward" | "clean" }
  | { status: "conflict"; conflicts: Conflict[]; current?: string };

/**
 * Runs the same merges as `merge` or `rebase` without writing a commit, ref, state, index or
 * working file (blobs it needs may still be downloaded). A step-by-step rebase stops at the first
 * conflict: later commits depend on how it gets resolved.
 */
export async function dryRun(
  repo: Repository,
  kind: Operation["kind"],
  rev: string,
  opts: { squash?: boolean } = {},
): Promise<DryRun> {
  await repo.assertNoOperation();
  const head = await repo.headCommit();
  if (!head) throw new Error("no commits yet");
  const target = await repo.resolve(rev);
  let steps: { base: string | null; theirs: string; commit?: string }[];

  if (kind === "merge") {
    if (await hasAncestor(repo.ovc, head, target)) return { status: "up-to-date" };
    if (await hasAncestor(repo.ovc, target, head)) return { status: "fast-forward" };
    const base = await mergeBase(head, target, (h) => readCommit(repo.ovc, h));
    if (!base) throw new Error("refusing to merge unrelated histories");
    steps = [{ base: await treeOf(repo, base), theirs: await treeOf(repo, target) }];
  } else {
    const plan = await planRebase(repo, head, target, opts.squash);
    if (plan.status !== "replay") return { status: plan.status };
    if (opts.squash) steps = [{ base: await treeOf(repo, plan.base), theirs: await treeOf(repo, head) }];
    else {
      steps = [];
      for (const h of plan.todo) {
        const c = await readCommit(repo.ovc, h);
        steps.push({ base: c.parents[0] ? await treeOf(repo, c.parents[0]) : null, theirs: c.treeHash, commit: h });
      }
    }
  }

  const memory = { blobs: new Map<string, Uint8Array>(), trees: new Map() as Trees };
  const io = await mergeIO(repo, await defaultRemote(repo), memory);
  // merge keeps HEAD as "ours"; rebase starts from the upstream
  let ours = await treeOf(repo, kind === "merge" ? head : target);
  for (const step of steps) {
    const r = await mergeTrees(step.base, ours, step.theirs, io, { ours: "ours", theirs: "theirs" });
    if (r.conflicts.length) return { status: "conflict", conflicts: r.conflicts, current: step.commit };
    for (const [h, entries] of r.trees) memory.trees.set(h, entries);
    ours = r.tree;
  }
  return { status: "clean" };
}

/**
 * Puts back HEAD, the index and every path the merge or rebase wrote. Files it never touched,
 * including the user's own unstaged edits there, are left alone.
 */
export async function abort(repo: Repository, kind: Operation["kind"]): Promise<void> {
  const op = await readOperation(repo);
  if (op?.kind !== kind) throw new Error(`no ${kind} in progress`);
  // a crash after the final ref move leaves only the state file behind
  const finished = kind === "merge"
    ? (await repo.headCommit()) !== op.origHead && (await repo.currentBranch()) === op.branch
    : op.branch !== null && (await repo.readBranch(op.branch)) !== op.origHead;
  if (!finished) {
    const orig = await treeOf(repo, op.origHead);
    const restore = conflictPaths(op.conflicts);
    for (const from of [op.applying, op.applied]) if (from) await repo.applyTree(from, orig, { force: true, restore });
    await repo.resetIndexToTree(orig);
    await repo.writeHead(op.branch ? `ref: refs/heads/${op.branch}` : op.origHead);
  }
  await clearOperation(repo);
}
