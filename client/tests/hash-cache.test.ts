import { expect, test } from "bun:test";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Repository } from "../src/storage/repository.ts";

test("files with unchanged size and mtime are not re-hashed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovc-hash-cache-"));
  const repo = await Repository.init(dir);
  try {
    const file = join(dir, "a.txt");
    await Bun.write(file, "aaaa");
    await Bun.write(join(dir, "b.txt"), "bbbb");
    const t = 1_700_000_000; // whole seconds so utimes can restore it exactly
    await utimes(file, t, t);
    await repo.add(["."]);
    await repo.commit("init");

    // Re-adding untouched files changes nothing in the index.
    expect(await repo.add(["."])).toEqual([]);

    // Swap content but keep size and mtime: the cache trusts the stored hash,
    // which shows the file was not read.
    await Bun.write(file, "zzzz");
    await utimes(file, t, t);
    expect((await repo.statusDetailed()).unstaged).toEqual([]);
    expect(await repo.status()).toEqual([]);

    // A normal edit changes mtime, so the file is hashed and the change is found.
    await utimes(file, t, t + 5);
    expect((await repo.statusDetailed()).unstaged).toEqual([{ path: "a.txt", status: "MODIFIED" }]);
    expect(await repo.status()).toEqual([{ path: "a.txt", status: "MODIFIED" }]);
    expect(await repo.add(["."])).toEqual(["a.txt"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
