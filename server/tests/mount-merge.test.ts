// Merge and rebase inside a mount: a real Checkout, driven the way the daemon drives it,
// over a lazy clone that has commits and trees but no file contents.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/index.ts";
import { Checkout } from "../../client/src/core/checkout.ts";
import { flattenTree } from "../../client/src/core/merkle.ts";
import { BlobStore } from "../../client/src/core/store.ts";
import { hasObject, readBlob, readCommit } from "../../client/src/storage/objects.ts";
import { abort, checkoutSide, continueRebase, finishMerge, merge, readOperation, rebase } from "../../client/src/storage/operation.ts";
import { Repository } from "../../client/src/storage/repository.ts";
import { fetchHistory, push } from "../../client/src/storage/sync.ts";

let dirs: string[] = [];
let server: ReturnType<typeof createServer>;
let url: string;
let origin: Repository;
let alice: Repository;

const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "ovc-mm-"));
  dirs.push(d);
  return d;
};
async function commitFiles(repo: Repository, message: string, files: Record<string, string>) {
  for (const [p, s] of Object.entries(files)) await Bun.write(join(repo.root, p), s);
  await repo.add(["."]);
  return (await repo.commit(message))!;
}

beforeEach(async () => {
  origin = await Repository.init(await tmp());
  server = createServer(origin.root, 0);
  url = `http://localhost:${server.port}`;
  alice = await Repository.init(await tmp());
  await alice.setRemote("origin", url);
  await commitFiles(alice, "first", { "shared.txt": "1\n2\n3\n4\n5\n", "logo": "base\0", "big/never-read": "huge", "mine.txt": "m" });
  await push(alice.ovc, await alice.headCommit(), url);
});
afterEach(async () => {
  server.stop();
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  dirs = [];
});

async function mountClone() {
  const bob = await Repository.init(await tmp(), await tmp().then((d) => join(d, "repo")));
  await bob.setRemote("origin", url);
  const head = await fetchHistory(bob.ovc, url);
  const overlay = await tmp();
  const store = new BlobStore(url, await tmp(), async (id) => ((await hasObject(bob.ovc, id)) ? readBlob(bob.ovc, id) : null));
  const co = new Checkout(store, overlay, bob.root);
  const entries = [];
  for (const [path, e] of await flattenTree((await readCommit(bob.ovc, head)).treeHash, bob.loader())) {
    if (e.type === "blob") entries.push({ path, blobId: e.hash, size: e.size, mode: e.mode });
  }
  co.loadTree(entries);
  const repo = new Repository(
    bob.root,
    bob.ovc,
    async () => new Map(co.workingFiles().map((f) => [f.repoPath, { ...f, path: f.path }])),
    async (update) => co.applyUpdate(update),
  );
  await Bun.write(join(repo.ovc, "refs/heads/main"), head + "\n");
  await repo.resetIndexToTree((await readCommit(repo.ovc, head)).treeHash);

  /** What an editor does inside the mount. */
  const edit = async (path: string, text: string) => {
    await co.materialize(co.file("/" + path));
    writeFileSync(co.overlayPath(co.file("/" + path)), text);
    co.markDirty(co.file("/" + path));
  };
  const read = async (path: string) => {
    const f = co.file("/" + path);
    return readFileSync(f.materialized ? co.overlayPath(f) : await co.sourcePath(f), "utf8");
  };
  /** What the CLI does after new commits. */
  const dropOverlays = async () =>
    co.onCommitted((await repo.getIndex()).list().map((e) => ({ repoPath: e.path, hash: e.hash })));
  return { repo, co, edit, read, dropOverlays };
}

async function diverge() {
  const m = await mountClone();
  await m.edit("shared.txt", "1\nbob\n3\n4\n5\n");
  await m.edit("logo", "bob\0");
  await m.repo.add(["."]);
  await m.repo.commit("bob");
  await m.dropOverlays();
  await commitFiles(alice, "alice", { "shared.txt": "1\nalice\n3\n4\n5\n", logo: "alice\0", "new.txt": "from alice" });
  await push(alice.ovc, await alice.headCommit(), url);
  const target = await fetchHistory(m.repo.ovc, url);
  return { ...m, target };
}

const hashOf = async (repo: Repository, rev: string, path: string) =>
  (await flattenTree(await repo.treeOf(rev), repo.loader())).get(path)!.hash;

for (const kind of ["merge", "rebase"] as const) {
  test(`mount: ${kind} with conflicts, resolve, push; only the needed contents download`, async () => {
    const { repo, co, edit, read, dropOverlays, target } = await diverge();
    const untouched = co.file("/big/never-read");

    const run = kind === "merge" ? merge : rebase;
    const res = await run(repo, target, { remote: "origin", label: "origin/main" });
    expect(res.status === "conflict" && res.conflicts.map((c) => c.path).sort()).toEqual(["logo", "shared.txt"]);
    expect(await read("shared.txt")).toContain("<<<<<<< ");
    expect(await read("new.txt")).toBe("from alice");

    // contents nobody needed were never downloaded
    for (const path of ["big/never-read", "mine.txt"]) expect(await hasObject(repo.ovc, await hashOf(repo, target, path))).toBe(false);
    expect(co.file("/big/never-read")).toBe(untouched);

    await checkoutSide(repo, "theirs", ["logo"]);
    await repo.add(["logo"]);
    const finish = async () =>
      kind === "merge" ? finishMerge(repo, (await readOperation(repo))!) : continueRebase(repo);
    await expect(finish()).rejects.toThrow("conflict markers");
    await edit("shared.txt", "1\nboth\n3\n4\n5\n");
    await finish();
    await dropOverlays();

    expect(await readOperation(repo)).toBeNull();
    expect(await repo.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });
    expect(co.file("/shared.txt").materialized).toBe(false);
    expect(await read("shared.txt")).toBe("1\nboth\n3\n4\n5\n"); // served from the object store
    await push(repo.ovc, await repo.headCommit(), url);
    expect(await origin.headCommit()).toBe(await repo.headCommit());
  });

  test(`mount: ${kind} --abort restores the mount`, async () => {
    const { repo, edit, read, target } = await diverge();
    const head = await repo.headCommit();
    await edit("mine.txt", "unsaved work");
    if (kind === "rebase") {
      await repo.add(["mine.txt"]);
      await repo.commit("mine");
    }
    const tip = await repo.headCommit();
    await (kind === "merge" ? merge : rebase)(repo, target, { remote: "origin" });
    await edit("shared.txt", "half resolved");
    await abort(repo, kind);
    expect(await repo.headCommit()).toBe(tip ?? head);
    expect(await read("shared.txt")).toBe("1\nbob\n3\n4\n5\n");
    expect(await read("logo")).toBe("bob\0");
    expect(await read("mine.txt")).toBe("unsaved work");
    expect((await repo.statusDetailed()).untracked).toEqual([]);
  });
}

test("mount: a change that would bury a file is refused before anything changes", async () => {
  const { repo, co, edit, read } = await mountClone();
  await rm(join(alice.root, "mine.txt"));
  await commitFiles(alice, "file to dir", { "slot/inner": "x" });
  await push(alice.ovc, await alice.headCommit(), url);
  co.createFile("/slot", 0o644); // an untracked file where the directory has to go
  await expect(repo.pullTo(await fetchHistory(repo.ovc, url))).rejects.toThrow("slot");
  expect(await read("mine.txt")).toBe("m"); // not even the deletions happened
  expect(co.file("/slot").materialized).toBe(true);
});
