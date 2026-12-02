import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abort, merge } from "../src/storage/operation.ts";
import { Repository } from "../src/storage/repository.ts";

let repo: Repository;
const put = (p: string, s: string) => Bun.write(join(repo.root, p), s);
const read = (p: string) => Bun.file(join(repo.root, p)).text();
async function commit(msg: string) {
  await repo.add(["."]);
  return (await repo.commit(msg))!;
}

beforeEach(async () => {
  repo = await Repository.init(await mkdtemp(join(tmpdir(), "ovc-safety-")));
});
afterEach(() => rm(repo.root, { recursive: true, force: true }));

test("merge --abort restores a conflicted file that the merge itself never rewrote", async () => {
  await put("bin", "base\0");
  await commit("base");
  await repo.createBranch("feature");
  await repo.checkout("feature");
  await put("bin", "theirs\0");
  await commit("theirs");
  await repo.checkout("main");
  await put("bin", "ours\0");
  await commit("ours");

  await merge(repo, "feature");
  await put("bin", "picked by hand\0"); // binary conflict: the working copy holds "ours"
  await abort(repo, "merge");
  expect(await read("bin")).toBe("ours\0");
  expect(await repo.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });
});

test("replacing a directory with a file never deletes untracked files inside it", async () => {
  await put("d/tracked", "1");
  await commit("base");
  await repo.createBranch("feature");
  await repo.checkout("feature");
  await rm(join(repo.root, "d"), { recursive: true });
  await put("d", "now a file");
  const target = await commit("dir to file");
  // back to main by hand: checkout can't switch a file back into a directory
  await repo.writeHead("ref: refs/heads/main");
  await repo.applyTree(await repo.treeOf("feature"), await repo.treeOf("main"), { force: true });

  await put("d/mine.txt", "untracked");
  await expect(repo.pullTo(target)).rejects.toThrow("d/mine.txt");
  expect(await read("d/mine.txt")).toBe("untracked");
  expect(await read("d/tracked")).toBe("1");
});

test("removing files also removes the directories they leave empty, but not ones holding other files", async () => {
  await put("keep.txt", "k");
  await commit("base");
  await repo.createBranch("feature");
  await repo.checkout("feature");
  await put("gone/deep/f", "1");
  await put("shared/tracked", "2");
  await commit("add dirs");
  await put("shared/mine.log", "untracked");
  await repo.checkout("main");
  const there = (p: string) => stat(join(repo.root, p)).then(() => true, () => false);
  expect([await there("gone"), await there("shared/tracked"), await there("shared/mine.log")]).toEqual([false, false, true]);
});
