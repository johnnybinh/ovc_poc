import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/index.ts";
import { hasObject, readCommit, readTree } from "../../client/src/storage/objects.ts";
import { Repository } from "../../client/src/storage/repository.ts";
import { collectReachableObjects, push } from "../../client/src/storage/sync.ts";

test("push: transfers missing Merkle objects and updates remote ref", async () => {
  const serverDir = await mkdtemp(join(tmpdir(), "ovc-server-"));
  const clientDir = await mkdtemp(join(tmpdir(), "ovc-client-"));

  // 1. Initialize server repository and start server
  const serverRepo = await Repository.init(serverDir);
  const server = createServer(serverDir, 0);

  try {
    const remoteUrl = `http://localhost:${server.port}`;

    // 2. Initialize client repository & create 1st commit
    const clientRepo = await Repository.init(clientDir);
    await Bun.write(join(clientDir, "a.txt"), "hello a");
    await Bun.write(join(clientDir, "b.txt"), "hello b");
    await clientRepo.add(["."]);
    const c1 = (await clientRepo.commit("commit 1"))!;

    // 3. Push to remote server
    const p1 = await push(clientRepo.ovc, await clientRepo.headCommit(), remoteUrl, "main");
    expect(p1.pushed).toBe(true);
    expect(p1.objectsCount).toBeGreaterThan(0);

    // Verify remote server has the commit and objects
    const remoteHead = await serverRepo.headCommit();
    expect(remoteHead).toBe(c1);
    const remoteCommitObj = await readCommit(serverRepo.ovc, c1);
    expect(remoteCommitObj.message).toBe("commit 1");
    const remoteEntries = await readTree(serverRepo.ovc, remoteCommitObj.treeHash);
    expect(remoteEntries.map((e) => e.name)).toEqual(["a.txt", "b.txt"]);

    // 4. Push again without changes -> up-to-date
    const p2 = await push(clientRepo.ovc, await clientRepo.headCommit(), remoteUrl, "main");
    expect(p2.pushed).toBe(false);
    expect(p2.message).toBe("Everything up-to-date");

    // 5. Modify only 1 file (a.txt), create 2nd commit
    await Bun.write(join(clientDir, "a.txt"), "hello a modified");
    await clientRepo.add(["a.txt"]);
    const c2 = (await clientRepo.commit("commit 2"))!;

    // 6. Push 2nd commit -> only transfers modified blob, new tree, new commit (b.txt is reused!)
    const p3 = await push(clientRepo.ovc, await clientRepo.headCommit(), remoteUrl, "main");
    expect(p3.pushed).toBe(true);
    // Transferred objects should be 3: 1 modified blob (a.txt), 1 new root tree, 1 new commit
    expect(p3.objectsCount).toBe(3);

    const remoteHead2 = await serverRepo.headCommit();
    expect(remoteHead2).toBe(c2);

    // 7. An unrelated history can't replace the remote branch
    const otherDir = await mkdtemp(join(tmpdir(), "ovc-other-"));
    try {
      const other = await Repository.init(otherDir);
      await Bun.write(join(otherDir, "x.txt"), "x");
      await other.add(["."]);
      await other.commit("unrelated");
      await expect(push(other.ovc, await other.headCommit(), remoteUrl, "main")).rejects.toThrow("has new commits on the server");
      expect(await serverRepo.headCommit()).toBe(c2);
    } finally {
      await rm(otherDir, { recursive: true, force: true });
    }
  } finally {
    server.stop();
    await rm(serverDir, { recursive: true, force: true });
    await rm(clientDir, { recursive: true, force: true });
  }
});

test("push uploads every level of nested folders", async () => {
  const serverDir = await mkdtemp(join(tmpdir(), "ovc-server-"));
  const clientDir = await mkdtemp(join(tmpdir(), "ovc-client-"));
  const serverRepo = await Repository.init(serverDir);
  const server = createServer(serverDir, 0);
  try {
    const clientRepo = await Repository.init(clientDir);
    await Bun.write(join(clientDir, "a/b/c/deep.txt"), "deep");
    await clientRepo.add(["."]);
    await clientRepo.commit("nested");
    await push(clientRepo.ovc, await clientRepo.headCommit(), `http://localhost:${server.port}`, "main");
    // every object the commit reaches must exist on the server
    for (const h of await collectReachableObjects(clientRepo.ovc, (await clientRepo.headCommit())!)) {
      expect(await hasObject(serverRepo.ovc, h)).toBe(true);
    }
  } finally {
    server.stop();
    await rm(serverDir, { recursive: true, force: true });
    await rm(clientDir, { recursive: true, force: true });
  }
});
