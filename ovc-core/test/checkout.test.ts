import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Repository } from "../src/storage/repository.ts";

test("checkout: branch switching and new branch creation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovc-branch-"));
  const repo = await Repository.init(dir);

  try {
    // 1. Initial commit on main
    await Bun.write(join(dir, "file.txt"), "main branch content");
    await repo.add(["."]);
    await repo.commit("initial commit");
    expect(await repo.currentBranch()).toBe("main");

    // 2. Create and checkout new branch 'feature'
    const resNew = await repo.checkout("feature", true);
    expect(resNew.branch).toBe("feature");
    expect(await repo.currentBranch()).toBe("feature");

    // 3. Commit on 'feature'
    await Bun.write(join(dir, "feature.txt"), "feature only");
    await Bun.write(join(dir, "file.txt"), "feature updated");
    await repo.add(["."]);
    await repo.commit("feature commit");

    expect(await Bun.file(join(dir, "feature.txt")).exists()).toBe(true);
    expect(await Bun.file(join(dir, "file.txt")).text()).toBe("feature updated");

    // 4. Switch back to 'main'
    const resMain = await repo.checkout("main");
    expect(resMain.branch).toBe("main");
    expect(await repo.currentBranch()).toBe("main");

    // File on main should be restored, feature.txt should be gone
    expect(await Bun.file(join(dir, "file.txt")).text()).toBe("main branch content");
    expect(await Bun.file(join(dir, "feature.txt")).exists()).toBe(false);

    // 5. List branches
    const list = await repo.listBranches();
    expect(list.current).toBe("main");
    expect(list.branches).toEqual(["feature", "main"]);

    // 6. Switch back to 'feature'
    await repo.checkout("feature");
    expect(await repo.currentBranch()).toBe("feature");
    expect(await Bun.file(join(dir, "feature.txt")).exists()).toBe(true);
    expect(await Bun.file(join(dir, "file.txt")).text()).toBe("feature updated");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
