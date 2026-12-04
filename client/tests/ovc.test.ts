import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffTrees } from "../src/core/diff.ts";
import { ignoredPath, makeIgnore } from "../src/core/ignore.ts";
import { buildTree, listFiles } from "../src/core/merkle.ts";
import { readCommit } from "../src/storage/objects.ts";
import { Repository } from "../src/storage/repository.ts";

let dir: string;
const put = (p: string, s: string) => Bun.write(join(dir, p), s);
const hashDir = async (ignore: string) => buildTree(await listFiles(dir, makeIgnore(ignore)));
const snap = () => hashDir(".ovc\nnode_modules");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ovc-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function diffDirs(edit: () => Promise<unknown>) {
  const a = await snap();
  await edit();
  const b = await snap();
  const trees = new Map([...a.trees, ...b.trees]);
  return diffTrees(a.hash, b.hash, async (h) => trees.get(h)!);
}

test("hashing is deterministic and content-sensitive", async () => {
  await put("b.txt", "b");
  await put("src/a.ts", "a");
  const h1 = (await hashDir("")).hash;
  expect((await hashDir("")).hash).toBe(h1);
  await put("src/a.ts", "A");
  expect((await hashDir("")).hash).not.toBe(h1);
});

test("ignore matches names and paths", () => {
  const ig = makeIgnore("node_modules\n# comment\nsrc/*.log\n");
  expect(ig("x/node_modules", "node_modules")).toBe(true);
  expect(ig("src/a.log", "a.log")).toBe(true);
  expect(ig("a.log", "a.log")).toBe(false);
  expect(ig(".ovc", ".ovc")).toBe(true);
  expect(ignoredPath(ig, "x/node_modules/y.js")).toBe(true);
  expect(ignoredPath(ig, "src/sub/a.log")).toBe(false);
});

test("diff: no changes, deep nested, delete, rename, type change", async () => {
  await put("a/b/c/deep.txt", "1");
  await put("keep.txt", "k");
  await put("old.txt", "o");
  await put("x", "file");
  expect(await diffDirs(async () => {})).toEqual([]);

  const changes = await diffDirs(async () => {
    await put("a/b/c/deep.txt", "2");
    await rm(join(dir, "old.txt"));
    await put("new.txt", "o"); // rename shows as delete + add
    await rm(join(dir, "x"));
    await put("x/inner.txt", "now a dir");
    await put("a/b/added/n.txt", "n");
  });
  expect(changes).toEqual([
    { path: "a/b/added/n.txt", status: "ADDED" },
    { path: "a/b/c/deep.txt", status: "MODIFIED" },
    { path: "new.txt", status: "ADDED" },
    { path: "old.txt", status: "DELETED" },
    { path: "x", status: "TYPE_CHANGED" },
  ]);
});

test("empty directories are not tracked", async () => {
  await put("f.txt", "f");
  expect(await diffDirs(() => mkdir(join(dir, "empty")))).toEqual([]);
});

test("end to end: init, status, commit, log, diff between commits", async () => {
  const repo = await Repository.init(dir);
  await expect(Repository.init(dir)).rejects.toThrow("already exists");
  await put("a.txt", "1");
  await put("node_modules/x.js", "ignored");
  await repo.add(["."]);
  expect(await repo.status()).toEqual([{ path: "a.txt", status: "ADDED" }]);

  const c1 = await repo.commit("first");
  expect(c1).toMatch(/^[0-9a-f]{64}$/);
  expect(await repo.status()).toEqual([]);
  expect(await repo.commit("noop")).toBeNull();

  await put("a.txt", "2");
  await repo.add(["a.txt"]);
  const c2 = (await repo.commit("second"))!;
  const found = await Repository.find(join(dir, "node_modules"));
  const log: unknown[] = [];
  for await (const [h, c] of found.log()) log.push([h, c.message, c.parents]);
  expect(log).toEqual([[c2, "second", [c1]], [c1, "first", []]]);

  expect(await repo.resolve(c1!.slice(0, 8))).toBe(c1!);
  const t = (h: string) => readCommit(repo.ovc, h);
  expect(await diffTrees((await t(c1!)).treeHash, (await t(c2)).treeHash, repo.loader())).toEqual([
    { path: "a.txt", status: "MODIFIED" },
  ]);
});

test("file mode is part of the tree hash and survives checkout", async () => {
  const repo = await Repository.init(dir);
  await put("run.sh", "echo hi");
  await repo.add(["."]);
  const plain = (await repo.workingTree()).hash;
  await Bun.$`chmod +x ${join(dir, "run.sh")}`;
  expect((await repo.workingTree()).hash).not.toBe(plain);
  expect((await repo.statusDetailed()).unstaged).toEqual([{ path: "run.sh", status: "MODIFIED" }]);

  await repo.add(["run.sh"]);
  await repo.commit("executable");
  await rm(join(dir, "run.sh"));
  await repo.restoreTree((await repo.headTree())!);
  expect((await stat(join(dir, "run.sh"))).mode & 0o111).not.toBe(0);
});
