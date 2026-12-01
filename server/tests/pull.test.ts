import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/index.ts";
import { BlobStore } from "../../client/src/core/store.ts";
import { Checkout } from "../../client/src/core/checkout.ts";
import { flattenTree } from "../../client/src/core/merkle.ts";
import { planUpdate } from "../../client/src/core/update.ts";
import { Repository } from "../../client/src/storage/repository.ts";
import { fetchBlobs, fetchHistory, push } from "../../client/src/storage/sync.ts";

let dirs: string[] = [];
let server: ReturnType<typeof createServer>;
let url: string;
let origin: Repository; // the server's repository
let alice: Repository; // a plain-folder clone that pushes new commits

const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "ovc-pull-"));
  dirs.push(d);
  return d;
};
const put = (repo: Repository, path: string, text: string) => Bun.write(join(repo.root, path), text);
const read = (repo: Repository, path: string) => Bun.file(join(repo.root, path)).text();

async function commitAll(repo: Repository, message: string) {
  await repo.add(["."]);
  return (await repo.commit(message))!;
}

/** A plain-folder clone of the server repo: history plus every file at HEAD. */
async function cloneFolder(): Promise<Repository> {
  const repo = await Repository.init(await tmp());
  await repo.setRemote("origin", url);
  const head = await fetchHistory(repo, url);
  const pulled = await repo.pullTo(head, (h) => fetchBlobs(repo, url, h));
  expect(pulled.status).toBe("fast-forward");
  return repo;
}

beforeEach(async () => {
  origin = await Repository.init(await tmp());
  server = createServer(origin.root, 0);
  url = `http://localhost:${server.port}`;

  alice = await Repository.init(await tmp());
  await alice.setRemote("origin", url);
  await put(alice, "README.md", "readme");
  await put(alice, "src/a.js", "a1");
  await put(alice, "src/deep/b.js", "b1");
  await put(alice, "docs/guide.md", "guide");
  await put(alice, "big/untouched.txt", "never changes");
  await commitAll(alice, "first");
  await push(alice, url);
});

afterEach(async () => {
  server.stop();
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  dirs = [];
});

test("planUpdate lists only changed files and skips identical subtrees", async () => {
  const t1 = (await alice.workingTree(true)).hash;
  await put(alice, "src/a.js", "a2"); // modified
  await rm(join(alice.root, "docs"), { recursive: true }); // whole directory deleted
  await put(alice, "new/n.txt", "n"); // new directory
  await Bun.$`chmod +x ${join(alice.root, "README.md")}`; // mode only
  const t2 = (await alice.workingTree(true)).hash;

  const loaded: string[] = [];
  const base = alice.loader();
  const update = await planUpdate(t1, t2, async (h) => {
    loaded.push(h);
    return base(h);
  });
  expect(update.deletes).toEqual(["docs/guide.md"]);
  expect(update.writes.map((w) => w.path).sort()).toEqual(["README.md", "new/n.txt", "src/a.js"]);

  // big/ and src/deep/ have the same hash in both trees, so they were never read
  const old = await flattenTree(t1, alice.loader());
  expect(loaded).not.toContain(old.get("big")!.hash);
  expect(loaded).not.toContain(old.get("src/deep")!.hash);
});

test("plain folder: pull updates changed files and downloads only their contents", async () => {
  const bob = await cloneFolder();
  expect(await read(bob, "src/deep/b.js")).toBe("b1");

  await put(alice, "src/a.js", "a2");
  await rm(join(alice.root, "docs/guide.md"));
  await put(alice, "run.sh", "echo hi");
  await Bun.$`chmod +x ${join(alice.root, "run.sh")}`;
  const c2 = await commitAll(alice, "second");
  await push(alice, url);

  const fetched: string[][] = [];
  const res = await bob.pullTo(await fetchHistory(bob, url), (h) => {
    fetched.push(h);
    return fetchBlobs(bob, url, h);
  });
  expect(res.status).toBe("fast-forward");
  expect(fetched).toEqual([[expect.any(String), expect.any(String)]]); // a.js and run.sh only
  expect(await read(bob, "src/a.js")).toBe("a2");
  expect(await Bun.file(join(bob.root, "docs/guide.md")).exists()).toBe(false);
  expect((await stat(join(bob.root, "run.sh"))).mode & 0o111).not.toBe(0);
  expect(await bob.headCommit()).toBe(c2);
  expect(await bob.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });

  expect((await bob.pullTo(await fetchHistory(bob, url))).status).toBe("up-to-date");
});

test("pull refuses to overwrite local edits to files it would change", async () => {
  const bob = await cloneFolder();
  await put(alice, "src/a.js", "a2");
  await commitAll(alice, "alice edits a");
  await push(alice, url);

  await put(bob, "src/a.js", "bob's edit");
  const target = await fetchHistory(bob, url);
  await expect(bob.pullTo(target, (h) => fetchBlobs(bob, url, h))).rejects.toThrow("src/a.js");
  expect(await read(bob, "src/a.js")).toBe("bob's edit");

  // edits to files the pull doesn't touch are fine
  await put(bob, "src/a.js", "a1");
  await put(bob, "README.md", "bob's readme");
  expect((await bob.pullTo(target, (h) => fetchBlobs(bob, url, h))).status).toBe("fast-forward");
  expect(await read(bob, "README.md")).toBe("bob's readme");
  expect(await read(bob, "src/a.js")).toBe("a2");
});

test("pull refuses when local and remote commits diverged", async () => {
  const bob = await cloneFolder();
  await put(alice, "src/a.js", "a2");
  await commitAll(alice, "alice");
  await push(alice, url);
  await put(bob, "README.md", "bob");
  await commitAll(bob, "bob");
  await expect(bob.pullTo(await fetchHistory(bob, url))).rejects.toThrow("diverged");
});

test("mount: pull swaps changed nodes without downloading anything", async () => {
  // a mount's Checkout, driven the way the daemon drives it
  const bob = await Repository.init(await tmp(), undefined);
  await bob.setRemote("origin", url);
  const c1 = await fetchHistory(bob, url);
  const store = new BlobStore(url, join(await tmp(), "blobs"));
  const co = new Checkout(store, join(await tmp(), "overlay"), "/mnt");
  const entries = [];
  for (const [path, e] of await flattenTree((await bob.treeOf(c1)) ?? "", bob.loader())) {
    if (e.type === "blob") entries.push({ path, size: e.size, mode: e.mode, blobId: e.hash });
  }
  co.loadTree(entries);
  const mounted = new Repository(
    bob.root,
    bob.ovc,
    async () => new Map(co.workingFiles().map((f) => [f.repoPath, { ...f, path: f.path }])),
    async (update) => co.applyUpdate(update),
  );
  await mounted.resetIndexToTree(await bob.treeOf(c1));
  await Bun.write(join(bob.ovc, "refs/heads/main"), c1 + "\n");

  await put(alice, "src/a.js", "a2");
  await rm(join(alice.root, "docs"), { recursive: true });
  await commitAll(alice, "second");
  await push(alice, url);

  const before = co.file("/big/untouched.txt");
  const res = await mounted.pullTo(await fetchHistory(mounted, url));
  expect(res.status).toBe("fast-forward");
  expect(co.file("/src/a.js").materialized).toBe(false); // new content downloads on open
  expect(() => co.lookup("/docs")).toThrow("ENOENT"); // emptied directory is gone
  expect(co.file("/big/untouched.txt")).toBe(before); // untouched node is the same object
  expect(await mounted.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });
});

test("fetchHistory: an interrupted fetch never leaves a commit without its history", async () => {
  for (const n of ["2", "3", "4"]) {
    await put(alice, "src/a.js", `a${n}`);
    await commitAll(alice, `commit ${n}`);
  }
  await push(alice, url);
  const head = await alice.headCommit();

  // cut the connection after k object downloads, for every k, then fetch again
  const realFetch = globalThis.fetch;
  for (let k = 1; k < 20; k++) {
    const bob = await Repository.init(await tmp());
    let calls = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (String(input).includes("/api/objects/") && ++calls > k) throw new Error("connection lost");
      return realFetch(input, init);
    }) as typeof fetch;
    await fetchHistory(bob, url).catch(() => {});
    globalThis.fetch = realFetch;

    expect(await fetchHistory(bob, url)).toBe(head);
    await Bun.write(join(bob.ovc, "refs/heads/main"), head + "\n");
    const messages: string[] = [];
    for await (const [, c] of bob.log()) messages.push(c.message);
    expect(messages).toEqual(["commit 4", "commit 3", "commit 2", "first"]);
  }
});
