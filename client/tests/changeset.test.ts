import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFileChanges } from "../src/storage/changes.ts";
import { parsePerson, readCommit, writeCommit, type ChangesetV2 } from "../src/storage/objects.ts";
import { Repository } from "../src/storage/repository.ts";
import { collectReachableObjects, hasAncestor } from "../src/storage/sync.ts";

let dir: string;
let repo: Repository;
const put = (p: string, s: string) => Bun.write(join(dir, p), s);
const commitAll = async (msg: string) => {
  await repo.add(["."]);
  return (await repo.commit(msg))!;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ovc-cs-"));
  repo = await Repository.init(dir);
  process.env.OVC_AUTHOR = "Ann Lee <ann@example.com>";
  delete process.env.OVC_COMMITTER;
});
afterEach(async () => {
  delete process.env.OVC_AUTHOR;
  await rm(dir, { recursive: true, force: true });
});

test("commit writes a v2 changeset with author, committer, dates and fileChanges", async () => {
  await put("a.txt", "a");
  await put("dir/b.txt", "b");
  const c1 = await commitAll("first");
  const cs1 = await readCommit(repo.ovc, c1);
  expect(cs1).toMatchObject({
    type: "changeset",
    version: 2,
    parents: [],
    author: { name: "Ann Lee", email: "ann@example.com" },
    committer: { name: "Ann Lee", email: "ann@example.com" },
    message: "first",
  });
  expect(cs1.authorDate).toBe(cs1.commitDate);
  expect(cs1.fileChanges!.map((f) => [f.path, f.status])).toEqual([
    ["a.txt", "A"],
    ["dir/b.txt", "A"],
  ]);

  process.env.OVC_COMMITTER = "Bot <bot@example.com>";
  await put("a.txt", "a2");
  await rm(join(dir, "dir/b.txt"));
  await put("moved/b.txt", "b"); // same content, new path -> rename
  await put("c.txt", "c");
  const c2 = await commitAll("second");
  const cs2 = await readCommit(repo.ovc, c2);
  expect(cs2.parents).toEqual([c1]);
  expect(cs2.committer).toEqual({ name: "Bot", email: "bot@example.com" });
  expect(cs2.fileChanges!.map(({ path, status, oldPath }) => ({ path, status, oldPath }))).toEqual([
    { path: "a.txt", status: "M", oldPath: undefined },
    { path: "c.txt", status: "A", oldPath: undefined },
    { path: "moved/b.txt", status: "R", oldPath: "dir/b.txt" },
  ]);
});

test("user.name / user.email config sets the author", async () => {
  delete process.env.OVC_AUTHOR;
  await repo.setConfig("user.name", "Bob");
  await repo.setConfig("user.email", "bob@example.com");
  expect(await repo.getConfig("user.email")).toBe("bob@example.com");
  await put("x", "1");
  const cs = await readCommit(repo.ovc, await commitAll("m"));
  expect(cs.author).toEqual({ name: "Bob", email: "bob@example.com" });
});

test("v1 commits stay readable and mix with v2 history", async () => {
  await put("a.txt", "1");
  await repo.add(["."]);
  // hand-write a v1 commit on top of an empty history
  const treeHash = (await repo.workingTree(true)).hash;
  const v1 = await writeCommit(repo.ovc, {
    type: "commit",
    treeHash,
    parent: null,
    message: "old",
    author: "Old Timer <old@example.com>",
    timestamp: 1000,
  });
  await (repo as unknown as { moveHead(h: string): Promise<void> }).moveHead(v1);
  await put("a.txt", "2");
  const v2 = await commitAll("new");

  const old = await readCommit(repo.ovc, v1);
  expect(old).toMatchObject({
    parents: [],
    author: { name: "Old Timer", email: "old@example.com" },
    authorDate: 1000,
    commitDate: 1000,
    fileChanges: null,
  });
  const log: string[] = [];
  for await (const [, c] of repo.log()) log.push(c.message);
  expect(log).toEqual(["new", "old"]);
  expect(await hasAncestor(repo.ovc, v2, v1)).toBe(true);
});

test("merge parents are followed by hasAncestor and collectReachableObjects", async () => {
  await put("a", "1");
  const base = await commitAll("base");
  await put("b", "2");
  const left = await commitAll("left");
  const leftTree = (await readCommit(repo.ovc, left)).treeHash;
  const right = await writeCommit(repo.ovc, {
    ...(await readCommit(repo.ovc, base)),
    parents: [base],
    message: "right",
    fileChanges: [],
  } as ChangesetV2);
  const merge = await writeCommit(repo.ovc, {
    ...(await readCommit(repo.ovc, left)),
    treeHash: leftTree,
    parents: [left, right],
    message: "merge",
    fileChanges: [],
  } as ChangesetV2);

  expect(await hasAncestor(repo.ovc, merge, right)).toBe(true);
  expect(await hasAncestor(repo.ovc, left, right)).toBe(false);
  const reachable = await collectReachableObjects(repo, merge, base);
  expect([merge, left, right].every((h) => reachable.has(h))).toBe(true);
  expect(reachable.has(base)).toBe(false);
});

test("computeFileChanges expands a file replaced by a directory", async () => {
  await put("x", "file");
  const c1 = await commitAll("1");
  await rm(join(dir, "x"));
  await put("x/inner.txt", "i");
  const c2 = await commitAll("2");
  const t = async (h: string) => (await readCommit(repo.ovc, h)).treeHash;
  const changes = await computeFileChanges(await t(c1), await t(c2), repo.loader());
  expect(changes.map((f) => [f.path, f.status])).toEqual([
    ["x", "D"],
    ["x/inner.txt", "A"],
  ]);
});

test("parsePerson", () => {
  expect(parsePerson("A B <a@b>")).toEqual({ name: "A B", email: "a@b" });
  expect(parsePerson("solo")).toEqual({ name: "solo", email: "" });
});
