import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Repository } from "../src/storage/repository.ts";

let repo: Repository;
const put = (p: string, s: string) => Bun.write(join(repo.root, p), s);
const read = (p: string) => Bun.file(join(repo.root, p)).text();
async function commit(msg: string) {
  await repo.add(["."]);
  return (await repo.commit(msg))!;
}

beforeEach(async () => {
  repo = await Repository.init(await mkdtemp(join(tmpdir(), "ovc-pull-safety-")));
});
afterEach(() => rm(repo.root, { recursive: true, force: true }));

test("pull never deletes untracked files in a directory that becomes a file", async () => {
  await put("d/tracked", "1");
  const base = await commit("base");
  await rm(join(repo.root, "d"), { recursive: true });
  await put("d", "now a file");
  const target = await commit("dir to file");
  // put the repository back on `base` by hand
  await rm(join(repo.root, "d"));
  await put("d/tracked", "1");
  await Bun.write(join(repo.ovc, "refs/heads/main"), base + "\n");
  await repo.resetIndexToTree(await repo.treeOf(base));

  await put("d/mine.txt", "untracked");
  await expect(repo.pullTo(target)).rejects.toThrow("d/mine.txt");
  expect(await read("d/mine.txt")).toBe("untracked");
  expect(await read("d/tracked")).toBe("1");
});

test("branch names with a slash are listed in full", async () => {
  await put("a", "1");
  await commit("base");
  await repo.createBranch("feat/nested");
  expect((await repo.listBranches()).branches).toEqual(["feat/nested", "main"]);
});
