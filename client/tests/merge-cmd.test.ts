import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCommit } from "../src/storage/objects.ts";
import {
  abort, checkoutSide, continueRebase, dryRun, finishMerge, merge, readOperation, rebase, skipRebase,
} from "../src/storage/operation.ts";
import { Repository } from "../src/storage/repository.ts";

let repo: Repository;
const put = (p: string, s: string) => Bun.write(join(repo.root, p), s);
const read = (p: string) => Bun.file(join(repo.root, p)).text();
const has = (p: string) => Bun.file(join(repo.root, p)).exists();
async function commit(msg: string, files: Record<string, string | null> = {}) {
  for (const [p, s] of Object.entries(files)) {
    if (s === null) await rm(join(repo.root, p));
    else await put(p, s);
  }
  await repo.add(["."]);
  return (await repo.commit(msg))!;
}
const clean = async () => expect(await repo.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });
const messages = async () => {
  const out: string[] = [];
  for await (const [, c] of repo.log()) out.push(c.message);
  return out;
};

/** main: base → "main edit"; feature: base → "feature edit". HEAD ends on main. */
async function fork(mainFiles: Record<string, string | null>, featureFiles: Record<string, string | null>) {
  await commit("base", { "a.txt": "1\n2\n3\n4\n5\n", "b.txt": "b\n" });
  await repo.createBranch("feature");
  await repo.checkout("feature");
  const feature = await commit("feature edit", featureFiles);
  await repo.checkout("main");
  const main = await commit("main edit", mainFiles);
  return { main, feature };
}

beforeEach(async () => {
  repo = await Repository.init(await mkdtemp(join(tmpdir(), "ovc-merge-")));
});
afterEach(() => rm(repo.root, { recursive: true, force: true }));

// ---------------------------------------------------------------- merge

test("merge: up to date, fast-forward, unrelated histories", async () => {
  const c1 = await commit("one", { "a.txt": "1" });
  await repo.createBranch("feature");
  await repo.checkout("feature");
  const c2 = await commit("two", { "a.txt": "2" });
  expect((await merge(repo, "main")).status).toBe("up-to-date");
  await repo.checkout("main");
  expect((await merge(repo, "feature")).status).toBe("fast-forward");
  expect(await repo.headCommit()).toBe(c2);
  expect(await read("a.txt")).toBe("2");
  await clean();

  await repo.writeHead("ref: refs/heads/lonely");
  await rm(join(repo.root, "a.txt"));
  await repo.resetIndexToTree(null);
  await commit("unrelated", { "z.txt": "z" });
  await expect(merge(repo, c1)).rejects.toThrow("unrelated");
});

test("merge: clean merge makes a two-parent commit", async () => {
  const { main, feature } = await fork({ "a.txt": "ONE\n2\n3\n4\n5\n" }, { "a.txt": "1\n2\n3\n4\nFIVE\n", "c.txt": "c" });
  const res = await merge(repo, "feature");
  expect(res.status).toBe("done");
  const c = await readCommit(repo.ovc, await repo.headCommit()!.then((h) => h!));
  expect(c.parents).toEqual([main, feature]);
  expect(c.message).toBe("Merge branch 'feature'");
  expect(await read("a.txt")).toBe("ONE\n2\n3\n4\nFIVE\n");
  expect(await read("c.txt")).toBe("c");
  expect(await messages()).toEqual(["Merge branch 'feature'", "main edit", "base"]);
  expect(await readOperation(repo)).toBeNull();
  await clean();
});

test("merge: conflict → fix → commit without -m; commit refused while markers remain", async () => {
  const { main, feature } = await fork({ "a.txt": "1\nmain\n3\n4\n5\n" }, { "a.txt": "1\nfeature\n3\n4\n5\n", "c.txt": "c" });
  const res = await merge(repo, "feature");
  expect(res.status).toBe("conflict");
  expect(await read("a.txt")).toContain("<<<<<<< main\nmain\n||||||| base\n2\n=======\nfeature\n>>>>>>> feature\n");
  expect(await read("c.txt")).toBe("c"); // the clean part is already there
  await expect(repo.commit("x")).rejects.toThrow("merge is in progress");
  await expect(merge(repo, "feature")).rejects.toThrow("in progress");

  const op = (await readOperation(repo))!;
  await expect(finishMerge(repo, op)).rejects.toThrow("conflict markers");
  await put("a.txt", "1\nboth\n3\n4\n5\n");
  const hash = await finishMerge(repo, (await readOperation(repo))!);
  const c = await readCommit(repo.ovc, hash);
  expect(c.parents).toEqual([main, feature]);
  expect(c.message).toBe("Merge branch 'feature'");
  expect(await readOperation(repo)).toBeNull();
  await clean();
});

test("merge: keeping all of ours still records the merge, and the next merge doesn't repeat it", async () => {
  await fork({ "a.txt": "1\nmain\n3\n4\n5\n" }, { "a.txt": "1\nfeature\n3\n4\n5\n" });
  const before = await repo.headTree();
  await merge(repo, "feature");
  await put("a.txt", "1\nmain\n3\n4\n5\n");
  const m = await finishMerge(repo, (await readOperation(repo))!);
  expect((await readCommit(repo.ovc, m)).treeHash).toBe(before!);

  // feature moves on in another file; the conflict resolved above must not come back
  await repo.checkout("feature");
  await commit("feature more", { "b.txt": "B\n" });
  await repo.checkout("main");
  expect((await merge(repo, "feature")).status).toBe("done");
  expect(await read("a.txt")).toBe("1\nmain\n3\n4\n5\n");
  expect(await read("b.txt")).toBe("B\n");
});

test("merge --abort restores touched files and keeps unrelated unstaged edits", async () => {
  const { main } = await fork({ "a.txt": "1\nmain\n3\n4\n5\n" }, { "a.txt": "1\nfeature\n3\n4\n5\n", "c.txt": "c" });
  await put("b.txt", "my unstaged edit\n");
  expect((await merge(repo, "feature")).status).toBe("conflict");
  await abort(repo, "merge");
  expect(await repo.headCommit()).toBe(main);
  expect(await read("a.txt")).toBe("1\nmain\n3\n4\n5\n");
  expect(await has("c.txt")).toBe(false);
  expect(await read("b.txt")).toBe("my unstaged edit\n");
  expect(await readOperation(repo)).toBeNull();
});

test("merge refuses to overwrite an unstaged edit in a file it changes", async () => {
  const { main } = await fork({ "b.txt": "main b\n" }, { "a.txt": "1\n2\n3\n4\nfeature\n" });
  await put("a.txt", "my edit\n");
  await expect(merge(repo, "feature")).rejects.toThrow("a.txt");
  expect(await read("a.txt")).toBe("my edit\n");
  expect(await repo.headCommit()).toBe(main);
  expect(await readOperation(repo)).toBeNull();
});

test("merge: modify/delete keeps the edited file; resolving by deleting it works", async () => {
  await fork({ "b.txt": null }, { "b.txt": "edited\n" });
  const res = await merge(repo, "feature");
  expect(res.status === "conflict" && res.conflicts.map((c) => c.kind)).toEqual(["modify/delete"]);
  expect(await read("b.txt")).toBe("edited\n");
  await expect(finishMerge(repo, (await readOperation(repo))!)).rejects.toThrow("ovc add b.txt");
  await rm(join(repo.root, "b.txt"));
  await repo.add(["b.txt"]); // accepted although the file is gone
  await finishMerge(repo, (await readOperation(repo))!);
  expect(await has("b.txt")).toBe(false);
  await clean();
});

// ---------------------------------------------------------------- rebase

test("rebase: clean replay keeps author, message and timestamp; the branch moves at the end", async () => {
  const { main } = await fork({ "a.txt": "ONE\n2\n3\n4\n5\n" }, { "a.txt": "1\n2\n3\n4\nFIVE\n" });
  await repo.checkout("feature");
  await commit("feature second", { "c.txt": "c" });
  const orig = await Promise.all((await Array.fromAsync(repo.log())).slice(0, 2).map(([, c]) => c));

  const res = await rebase(repo, "main");
  expect(res.status).toBe("done");
  expect(await repo.currentBranch()).toBe("feature");
  const log = await Array.fromAsync(repo.log());
  expect(log.map(([, c]) => c.message)).toEqual(["feature second", "feature edit", "main edit", "base"]);
  expect(log[2]![0]).toBe(main);
  for (const i of [0, 1]) {
    expect(log[i]![1].author).toEqual(orig[i]!.author);
    expect(log[i]![1].authorDate).toBe(orig[i]!.authorDate);
  }
  expect(await read("a.txt")).toBe("ONE\n2\n3\n4\nFIVE\n");
  await clean();
});

test("rebase: two conflicts in a row, resolved one after the other", async () => {
  await fork({ "a.txt": "1\nmain\n3\n4\n5\n", "b.txt": "main b\n" }, { "a.txt": "1\nfeat\n3\n4\n5\n" });
  await repo.checkout("feature");
  await commit("feature b", { "b.txt": "feat b\n" });

  const first = await rebase(repo, "main");
  expect(first.status).toBe("conflict");
  expect(await read("a.txt")).toContain("<<<<<<< main\nmain\n");
  await put("a.txt", "1\nmain+feat\n3\n4\n5\n");

  const second = await continueRebase(repo);
  expect(second.status === "conflict" && second.conflicts.map((c) => c.path)).toEqual(["b.txt"]);
  expect(await read("a.txt")).toBe("1\nmain+feat\n3\n4\n5\n"); // the first fix stays
  await put("b.txt", "main+feat b\n");

  expect((await continueRebase(repo)).status).toBe("done");
  expect(await messages()).toEqual(["feature b", "feature edit", "main edit", "base"]);
  expect(await repo.currentBranch()).toBe("feature");
  expect(await read("b.txt")).toBe("main+feat b\n");
  await clean();
});

test("rebase --abort at the second conflict restores HEAD, index and files", async () => {
  await fork({ "a.txt": "1\nmain\n3\n4\n5\n", "b.txt": "main b\n" }, { "a.txt": "1\nfeat\n3\n4\n5\n" });
  await repo.checkout("feature");
  const tip = await commit("feature b", { "b.txt": "feat b\n" });
  await rebase(repo, "main");
  await put("a.txt", "fixed\n");
  expect((await continueRebase(repo)).status).toBe("conflict");

  await abort(repo, "rebase");
  expect(await repo.currentBranch()).toBe("feature");
  expect(await repo.headCommit()).toBe(tip);
  expect(await read("a.txt")).toBe("1\nfeat\n3\n4\n5\n");
  expect(await read("b.txt")).toBe("feat b\n");
  await clean();
});

test("rebase: a commit already upstream is dropped; merge commits are refused", async () => {
  await fork({ "c.txt": "same" }, { "c.txt": "same" });
  await repo.checkout("feature");
  const res = await rebase(repo, "main");
  expect(res.status === "done" && res.skipped!.length).toBe(1);
  expect(await messages()).toEqual(["main edit", "base"]);

  await commit("f2", { "d.txt": "d" });
  await repo.checkout("main");
  await commit("m2", { "e.txt": "e" });
  await merge(repo, "feature");
  await repo.checkout("feature");
  await commit("f3", { "f.txt": "f" }); // so main's merge commit isn't in feature
  await repo.checkout("main");
  await expect(rebase(repo, "feature")).rejects.toThrow("merge commit");
});

test("rebase: an untracked file in the way blocks it without losing anything, then it goes on", async () => {
  await fork({ "new.txt": "from main" }, { "a.txt": "1\nfeat\n3\n4\n5\n" });
  await repo.checkout("feature");
  await put("new.txt", "mine, untracked");
  await expect(rebase(repo, "main")).rejects.toThrow("untracked");
  expect(await read("new.txt")).toBe("mine, untracked");
  expect(await readOperation(repo)).toBeNull();
  await rm(join(repo.root, "new.txt"));
  expect((await rebase(repo, "main")).status).toBe("done");
});

test("rebase --abort after a crash while the working copy was being changed", async () => {
  await fork({ "a.txt": "1\nmain\n3\n4\n5\n" }, { "a.txt": "1\nfeat\n3\n4\n5\n" });
  await repo.checkout("feature");
  const tip = await repo.headCommit();
  await rebase(repo, "main");
  // pretend a crash happened while moving to another tree: applying is set, files half-written
  const op = (await readOperation(repo))!;
  await Bun.write(join(repo.ovc, "OPERATION.json"), JSON.stringify({ ...op, applying: await repo.treeOf("main") }));
  await put("a.txt", "half written");
  await abort(repo, "rebase");
  expect(await repo.headCommit()).toBe(tip);
  expect(await read("a.txt")).toBe("1\nfeat\n3\n4\n5\n");
  await clean();
});

test("rebase on a detached HEAD stays detached", async () => {
  await fork({ "a.txt": "ONE\n2\n3\n4\n5\n" }, { "c.txt": "c" });
  await repo.checkout(await repo.resolve("feature"));
  const res = await rebase(repo, "main");
  expect(res.status).toBe("done");
  expect(await repo.currentBranch()).toBeNull();
  expect(await read("c.txt")).toBe("c");
  expect(await read("a.txt")).toBe("ONE\n2\n3\n4\n5\n");
});

// ---------------------------------------------------------------- checkout --ours / --theirs

const bytesOf = async () => {
  const out: Record<string, string> = {};
  for await (const p of new Bun.Glob("**/*").scan({ cwd: repo.root, dot: true })) {
    if (!p.startsWith(".ovc/objects/")) out[p] = await read(p);
  }
  return out;
};

test("checkout --theirs / --ours: content, binary and modify/delete conflicts", async () => {
  await commit("base", { "t.txt": "base\n", "bin": "base\0", "gone.txt": "base" });
  await repo.createBranch("feature");
  await repo.checkout("feature");
  await commit("theirs", { "t.txt": "theirs\n", "bin": "theirs\0", "gone.txt": null });
  await repo.checkout("main");
  await commit("ours", { "t.txt": "ours\n", "bin": "ours\0", "gone.txt": "edited" });
  await merge(repo, "feature");

  await expect(checkoutSide(repo, "theirs", ["bin", "nope"])).rejects.toThrow("not a conflicted path");
  expect(await read("bin")).toBe("ours\0"); // nothing written when any path is wrong
  await checkoutSide(repo, "theirs", ["t.txt", "bin", "gone.txt"]);
  expect([await read("t.txt"), await read("bin"), await has("gone.txt")]).toEqual(["theirs\n", "theirs\0", false]);
  await checkoutSide(repo, "ours", ["t.txt"]);
  expect(await read("t.txt")).toBe("ours\n");
  expect((await readOperation(repo))!.conflicts.length).toBe(3); // choosing a side doesn't resolve it
  await expect(finishMerge(repo, (await readOperation(repo))!)).rejects.toThrow("ovc add bin");
  await repo.add(["bin", "gone.txt"]);

  await finishMerge(repo, (await readOperation(repo))!);
  expect([await read("t.txt"), await read("bin"), await has("gone.txt")]).toEqual(["ours\n", "theirs\0", false]);
  await clean();
  await expect(checkoutSide(repo, "ours", ["t.txt"])).rejects.toThrow("only work while");
});

// ---------------------------------------------------------------- file against directory

/** main has a file "x"; feature has "x/y". */
async function fileAgainstDir() {
  await commit("base", { keep: "k" });
  await repo.createBranch("feature");
  await repo.checkout("feature");
  await commit("dir", { "x/y": "in dir" });
  await repo.writeHead("ref: refs/heads/main");
  await repo.applyTree(await repo.treeOf("feature"), await repo.treeOf("main"), { force: true });
  await rm(join(repo.root, "x"), { recursive: true, force: true });
  return commit("file", { x: "a file" });
}

test("file/dir: both versions are kept; commit waits until the side file is moved", async () => {
  await fileAgainstDir();
  const res = await merge(repo, "feature");
  expect(res.status === "conflict" && res.conflicts.map((c) => c.kind)).toEqual(["file/dir"]);
  expect([await read("x/y"), await read("x~ours")]).toEqual(["in dir", "a file"]);
  await expect(checkoutSide(repo, "ours", ["x"])).rejects.toThrow("move or delete");
  await expect(finishMerge(repo, (await readOperation(repo))!)).rejects.toThrow("x~ours");

  await Bun.write(join(repo.root, "x.bak"), await read("x~ours"));
  await rm(join(repo.root, "x~ours"));
  await repo.add(["x.bak"]);
  await finishMerge(repo, (await readOperation(repo))!);
  await clean();
  expect((await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: repo.root }))).sort()).toEqual(["keep", "x.bak", "x/y"]);
});

test("file/dir: --abort restores the file, and never deletes an untracked file in the directory", async () => {
  const main = await fileAgainstDir();
  await merge(repo, "feature");
  await put("x/mine", "untracked");
  await expect(abort(repo, "merge")).rejects.toThrow("x/mine");
  expect(await read("x/mine")).toBe("untracked");
  await rm(join(repo.root, "x/mine"));
  await abort(repo, "merge");
  expect(await repo.headCommit()).toBe(main);
  expect(await read("x")).toBe("a file");
  expect(await has("x~ours")).toBe(false);
  await clean();
});

// ---------------------------------------------------------------- rebase --skip

test("rebase --skip drops the conflicted commit, its clean changes and any fixes", async () => {
  await fork({ "a.txt": "1\nmain\n3\n4\n5\n", bin: "main\0" }, { "a.txt": "1\nfeat\n3\n4\n5\n", bin: "feat\0", "from-skipped": "s" });
  await repo.checkout("feature");
  await commit("second", { "b.txt": "second\n" });
  expect((await rebase(repo, "main")).status).toBe("conflict");
  await expect(continueRebase(repo)).rejects.toThrow("fix the conflicts");
  await put("a.txt", "half fixed");
  await put("bin", "picked\0"); // unchanged by the merge, still has to be put back

  expect((await skipRebase(repo)).status).toBe("done");
  expect(await messages()).toEqual(["second", "main edit", "base"]);
  expect([await read("a.txt"), await read("bin"), await has("from-skipped"), await read("b.txt")])
    .toEqual(["1\nmain\n3\n4\n5\n", "main\0", false, "second\n"]);
  await clean();
  await expect(skipRebase(repo)).rejects.toThrow("no rebase");
});

test("rebase --skip on the last commit ends the rebase at the upstream", async () => {
  const { main } = await fork({ "a.txt": "main\n" }, { "a.txt": "feat\n" });
  await repo.checkout("feature");
  await rebase(repo, "main");
  expect((await skipRebase(repo)).status).toBe("done");
  expect(await repo.headCommit()).toBe(main);
  expect(await repo.currentBranch()).toBe("feature");
  await clean();
});

test("rebase --continue refuses to leave other edits behind", async () => {
  await fork({ "a.txt": "main\n" }, { "a.txt": "feat\n" });
  await repo.checkout("feature");
  await rebase(repo, "main");
  await put("a.txt", "fixed\n");
  await put("b.txt", "also edited\n");
  await expect(continueRebase(repo)).rejects.toThrow("b.txt");
  await repo.add(["b.txt"]);
  expect((await continueRebase(repo)).status).toBe("done");
  expect(await read("b.txt")).toBe("also edited\n");
  await clean();
});

// ---------------------------------------------------------------- rebase --squash

test("squash: several commits become one, with joined messages or -m", async () => {
  for (const message of [undefined, "all in one"]) {
    const { main } = await fork({ "a.txt": "ONE\n2\n3\n4\n5\n" }, { "c.txt": "c" });
    await repo.checkout("feature");
    await commit("second", { "d.txt": "d" });
    expect((await rebase(repo, "main", { squash: true, message })).status).toBe("done");
    const c = await readCommit(repo.ovc, (await repo.headCommit())!);
    expect(c.parents).toEqual([main]);
    expect(c.message).toBe(message ?? "feature edit\n\nsecond");
    expect([await read("c.txt"), await read("d.txt"), await read("a.txt")]).toEqual(["c", "d", "ONE\n2\n3\n4\n5\n"]);
    await clean();
    await rm(repo.root, { recursive: true, force: true });
    repo = await Repository.init(await mkdtemp(join(tmpdir(), "ovc-merge-")));
  }
});

test("squash: also combines commits when the upstream is already in HEAD", async () => {
  const base = await commit("base", { f: "1" });
  await repo.createBranch("start");
  await commit("two", { f: "2" });
  await commit("three", { f: "3" });
  expect((await rebase(repo, "start", { squash: true })).status).toBe("done");
  expect(await messages()).toEqual(["two\n\nthree", "base"]);
  expect((await readCommit(repo.ovc, (await repo.headCommit())!)).parents).toEqual([base]);
  expect((await rebase(repo, "start", { squash: true })).status).toBe("up-to-date"); // one commit left
});

test("squash: a line changed and changed back doesn't conflict; a real conflict continues once; no --skip", async () => {
  await fork({ "a.txt": "main\n" }, { "a.txt": "tmp\n" });
  await repo.checkout("feature");
  await commit("revert", { "a.txt": "1\n2\n3\n4\n5\n", "c.txt": "c" });
  expect((await rebase(repo, "main", { squash: true })).status).toBe("done");
  expect(await read("a.txt")).toBe("main\n");

  await repo.checkout("main");
  await commit("main again", { "b.txt": "main\n" });
  await repo.checkout("feature");
  await commit("feat b", { "b.txt": "feat\n" });
  expect((await rebase(repo, "main", { squash: true, message: "squashed" })).status).toBe("conflict");
  await expect(skipRebase(repo)).rejects.toThrow("single commit");
  await put("b.txt", "both\n");
  expect((await continueRebase(repo)).status).toBe("done");
  expect(await messages()).toEqual(["squashed", "main again", "main edit", "base"]);
  await clean();
});

// ---------------------------------------------------------------- dry run

test("dry run changes nothing and reports the same conflicts as the real run", async () => {
  await fork({ "a.txt": "1\nmain\n3\n4\n5\n", "b.txt": "main\n" }, { "a.txt": "1\n2\n3\n4\nfeat\n" });
  await repo.checkout("feature");
  const second = await commit("second", { "b.txt": "feat\n" });
  const before = await bytesOf();

  const picked = await dryRun(repo, "rebase", "main");
  expect(picked.status === "conflict" && [picked.current, picked.conflicts.map((c) => c.path)]).toEqual([second, ["b.txt"]]);
  for (const r of [await dryRun(repo, "rebase", "main", { squash: true }), await dryRun(repo, "merge", "main")]) {
    expect(r.status === "conflict" && r.conflicts.map((c) => c.path)).toEqual(["b.txt"]);
  }
  expect(await bytesOf()).toEqual(before);
});

test("dry run: later commits see earlier merged content that was never stored", async () => {
  await fork({ "a.txt": "ONE\n2\n3\n4\n5\n" }, { "a.txt": "1\n2\nTHREE\n4\n5\n" });
  await repo.checkout("feature");
  await commit("second", { "a.txt": "1\n2\nTHREE\n4\nFIVE\n" });
  const objects = async () => (await Array.fromAsync(new Bun.Glob("*/*").scan({ cwd: join(repo.ovc, "objects") }))).sort();
  const stored = await objects();
  expect((await dryRun(repo, "rebase", "main")).status).toBe("clean");
  expect(await objects()).toEqual(stored);
});

// ---------------------------------------------------------------- renames

test("a rename conflict needs 'ovc add', which also keeps ours unchanged", async () => {
  await fork({ "b.txt": null, "mine": "b\n" }, { "b.txt": null, "theirs-name": "b\n" });
  const res = await merge(repo, "feature");
  expect(res.status === "conflict" && res.conflicts.map((c) => c.kind)).toEqual(["rename"]);
  await expect(finishMerge(repo, (await readOperation(repo))!)).rejects.toThrow("rename");
  await rm(join(repo.root, "theirs-name"));
  await repo.add(["b.txt"]); // the old name: gone, but still the way to confirm
  await repo.add(["."]);
  await finishMerge(repo, (await readOperation(repo))!);
  expect([await has("mine"), await has("theirs-name")]).toEqual([true, false]);
  await clean();
});

test("rebase follows a rename: the edit lands in the renamed file", async () => {
  await fork({ "a.txt": null, "moved/a.txt": "1\n2\n3\n4\n5\n" }, { "a.txt": "1\n2\n3\n4\nedited\n" });
  await repo.checkout("feature");
  expect((await rebase(repo, "main")).status).toBe("done");
  expect(await has("a.txt")).toBe(false);
  expect(await read("moved/a.txt")).toBe("1\n2\n3\n4\nedited\n");
  await clean();
});
