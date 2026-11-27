import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Repository } from "../src/storage/repository.ts";
import { readCommit, readTree } from "../src/storage/objects.ts";

test("ovc add: staging specific files, partial commits, and staging area", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovc-add-test-"));
  const repo = await Repository.init(dir);

  try {
    // 1. Create 3 files
    await Bun.write(join(dir, "f1.txt"), "content 1");
    await Bun.write(join(dir, "f2.txt"), "content 2");
    await Bun.write(join(dir, "f3.txt"), "content 3");

    // All untracked initially
    let status = await repo.statusDetailed();
    expect(status.staged).toEqual([]);
    expect(status.unstaged).toEqual([]);
    expect(status.untracked).toEqual(["f1.txt", "f2.txt", "f3.txt"]);

    // 2. Stage only f1.txt and f2.txt
    const added = await repo.add(["f1.txt", "f2.txt"]);
    expect(added).toEqual(["f1.txt", "f2.txt"]);

    status = await repo.statusDetailed();
    expect(status.staged).toEqual([
      { path: "f1.txt", status: "ADDED" },
      { path: "f2.txt", status: "ADDED" },
    ]);
    expect(status.untracked).toEqual(["f3.txt"]);

    // 3. Commit only staged files
    const c1 = (await repo.commit("commit f1 and f2"))!;
    expect(c1).toMatch(/^[0-9a-f]{64}$/);

    const c1Obj = await readCommit(repo.ovc, c1);
    const c1TreeEntries = await readTree(repo.ovc, c1Obj.treeHash);
    expect(c1TreeEntries.map((e) => e.name)).toEqual(["f1.txt", "f2.txt"]);

    // After commit: f3.txt is still untracked, working tree has f3.txt unstaged/untracked
    status = await repo.statusDetailed();
    expect(status.staged).toEqual([]);
    expect(status.unstaged).toEqual([]);
    expect(status.untracked).toEqual(["f3.txt"]);

    // 4. Modify f1.txt (unstaged change) and stage f3.txt
    await Bun.write(join(dir, "f1.txt"), "modified 1");
    await repo.add(["f3.txt"]);

    status = await repo.statusDetailed();
    expect(status.staged).toEqual([{ path: "f3.txt", status: "ADDED" }]);
    expect(status.unstaged).toEqual([{ path: "f1.txt", status: "MODIFIED" }]);
    expect(status.untracked).toEqual([]);

    // 5. Stage f1.txt as well
    await repo.add(["f1.txt"]);
    status = await repo.statusDetailed();
    expect(status.staged).toEqual([
      { path: "f1.txt", status: "MODIFIED" },
      { path: "f3.txt", status: "ADDED" },
    ]);
    expect(status.unstaged).toEqual([]);

    // 6. Commit all staged
    const c2 = (await repo.commit("commit f3 and modified f1"))!;
    const c2Obj = await readCommit(repo.ovc, c2);
    const c2TreeEntries = await readTree(repo.ovc, c2Obj.treeHash);
    expect(c2TreeEntries.map((e) => e.name)).toEqual(["f1.txt", "f2.txt", "f3.txt"]);

    // 7. Delete file f2.txt and stage deletion
    await rm(join(dir, "f2.txt"));
    status = await repo.statusDetailed();
    expect(status.unstaged).toEqual([{ path: "f2.txt", status: "DELETED" }]);

    await repo.add(["f2.txt"]);
    status = await repo.statusDetailed();
    expect(status.staged).toEqual([{ path: "f2.txt", status: "DELETED" }]);

    const c3 = (await repo.commit("remove f2"))!;
    const c3Obj = await readCommit(repo.ovc, c3);
    const c3TreeEntries = await readTree(repo.ovc, c3Obj.treeHash);
    expect(c3TreeEntries.map((e) => e.name)).toEqual(["f1.txt", "f3.txt"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ovc add . stages entire directory tree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovc-add-dot-"));
  const repo = await Repository.init(dir);

  try {
    await Bun.write(join(dir, "src", "sub", "test.ts"), "console.log('hi');");
    await Bun.write(join(dir, "README.md"), "# Hello");

    await repo.add(["."]);
    const status = await repo.statusDetailed();
    expect(status.staged).toEqual([
      { path: "README.md", status: "ADDED" },
      { path: "src/sub/test.ts", status: "ADDED" },
    ]);
    expect(status.unstaged).toEqual([]);
    expect(status.untracked).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
