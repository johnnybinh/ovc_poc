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
import { merge, rebase } from "../../client/src/storage/operation.ts";
import { readCommit } from "../../client/src/storage/objects.ts";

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
  const head = await fetchHistory(repo.ovc, url);
  const pulled = await repo.pullTo(head, (h) => fetchBlobs(repo.ovc, url, h));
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
  await push(alice.ovc, await alice.headCommit(), url);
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
  await push(alice.ovc, await alice.headCommit(), url);

  const fetched: string[][] = [];
  const res = await bob.pullTo(await fetchHistory(bob.ovc, url), (h) => {
    fetched.push(h);
    return fetchBlobs(bob.ovc, url, h);
  });
  expect(res.status).toBe("fast-forward");
  expect(fetched).toEqual([[expect.any(String), expect.any(String)]]); // a.js and run.sh only
  expect(await read(bob, "src/a.js")).toBe("a2");
  expect(await Bun.file(join(bob.root, "docs/guide.md")).exists()).toBe(false);
  expect((await stat(join(bob.root, "run.sh"))).mode & 0o111).not.toBe(0);
  expect(await bob.headCommit()).toBe(c2);
  expect(await bob.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });

  expect((await bob.pullTo(await fetchHistory(bob.ovc, url))).status).toBe("up-to-date");
});

test("pull refuses to overwrite local edits to files it would change", async () => {
  const bob = await cloneFolder();
  await put(alice, "src/a.js", "a2");
  await commitAll(alice, "alice edits a");
  await push(alice.ovc, await alice.headCommit(), url);

  await put(bob, "src/a.js", "bob's edit");
  const target = await fetchHistory(bob.ovc, url);
  await expect(bob.pullTo(target, (h) => fetchBlobs(bob.ovc, url, h))).rejects.toThrow("src/a.js");
  expect(await read(bob, "src/a.js")).toBe("bob's edit");

  // edits to files the pull doesn't touch are fine
  await put(bob, "src/a.js", "a1");
  await put(bob, "README.md", "bob's readme");
  expect((await bob.pullTo(target, (h) => fetchBlobs(bob.ovc, url, h))).status).toBe("fast-forward");
  expect(await read(bob, "README.md")).toBe("bob's readme");
  expect(await read(bob, "src/a.js")).toBe("a2");
});

test("pullTo reports diverged histories instead of moving the branch", async () => {
  const bob = await cloneFolder();
  await put(alice, "src/a.js", "a2");
  await commitAll(alice, "alice");
  await push(alice.ovc, await alice.headCommit(), url);
  await put(bob, "README.md", "bob");
  await commitAll(bob, "bob");
  const head = await bob.headCommit();
  expect((await bob.pullTo(await fetchHistory(bob.ovc, url))).status).toBe("diverged");
  expect(await bob.headCommit()).toBe(head);
});

test("mount: pull swaps changed nodes without downloading anything", async () => {
  // a mount's Checkout, driven the way the daemon drives it
  const bob = await Repository.init(await tmp(), undefined);
  await bob.setRemote("origin", url);
  const c1 = await fetchHistory(bob.ovc, url);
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
  await push(alice.ovc, await alice.headCommit(), url);

  const before = co.file("/big/untouched.txt");
  const res = await mounted.pullTo(await fetchHistory(mounted.ovc, url));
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
  await push(alice.ovc, await alice.headCommit(), url);
  const head = (await alice.headCommit())!;

  // cut the connection after k object downloads, for every k, then fetch again
  const realFetch = globalThis.fetch;
  for (let k = 1; k < 20; k++) {
    const bob = await Repository.init(await tmp());
    let calls = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (String(input).includes("/api/objects/") && ++calls > k) throw new Error("connection lost");
      return realFetch(input, init);
    }) as typeof fetch;
    await fetchHistory(bob.ovc, url).catch(() => {});
    globalThis.fetch = realFetch;

    expect(await fetchHistory(bob.ovc, url)).toBe(head);
    await Bun.write(join(bob.ovc, "refs/heads/main"), head + "\n");
    const messages: string[] = [];
    for await (const [, c] of bob.log()) messages.push(c.message);
    expect(messages).toEqual(["commit 4", "commit 3", "commit 2", "first"]);
  }
});

/** Alice and Bob both commit on top of "first"; Alice pushes. Returns Bob's fetched remote tip. */
async function bothEdit() {
  const bob = await cloneFolder();
  await put(alice, "src/a.js", "alice");
  await commitAll(alice, "alice edits a");
  await push(alice.ovc, await alice.headCommit(), url);
  await put(bob, "README.md", "bob");
  await commitAll(bob, "bob edits readme");
  const target = await fetchHistory(bob.ovc, url);
  expect((await bob.pullTo(target)).status).toBe("diverged");
  return { bob, target };
}

const messages = async (repo: Repository) => (await Array.fromAsync(repo.log())).map(([, c]) => c.message);

test("two people: pull --rebase then push", async () => {
  const { bob, target } = await bothEdit();
  expect((await rebase(bob, target, { remote: "origin", label: "origin/main" })).status).toBe("done");
  await push(bob.ovc, await bob.headCommit(), url);
  expect(await origin.headCommit()).toBe(await bob.headCommit());
  expect(await messages(bob)).toEqual(["bob edits readme", "alice edits a", "first"]);
  expect(await read(bob, "src/a.js")).toBe("alice");
});

test("two people: pull (merge) then push; a fresh clone gets the whole history", async () => {
  const { bob, target } = await bothEdit();
  const res = await merge(bob, target, { remote: "origin", label: "origin/main" });
  expect(res.status).toBe("done");
  await push(bob.ovc, await bob.headCommit(), url);
  const tip = (await origin.headCommit())!;
  expect((await readCommit(origin.ovc, tip)).parents?.length).toBe(2);

  // alice pulls the merge as a fast-forward; a new clone has both sides
  expect((await alice.pullTo(await fetchHistory(alice.ovc, url), (h) => fetchBlobs(alice.ovc, url, h))).status).toBe("fast-forward");
  const carol = await cloneFolder();
  expect(await carol.headCommit()).toBe(tip);
  for (const side of (await readCommit(carol.ovc, tip)).parents!) expect(await carol.resolve(side.slice(0, 10))).toBe(side);
  expect(await read(carol, "README.md")).toBe("bob");
  expect(await read(carol, "src/a.js")).toBe("alice");

  // the server still refuses a push that would drop its commits
  await put(alice, "x", "1");
  await commitAll(alice, "alice again");
  await push(alice.ovc, await alice.headCommit(), url);
  await put(bob, "y", "1");
  await commitAll(bob, "bob again");
  await expect(push(bob.ovc, await bob.headCommit(), url)).rejects.toThrow("has new commits on the server");
});

test("fetchHistory: an interrupted fetch of a merge history completes on the next fetch", async () => {
  const { bob, target } = await bothEdit();
  await merge(bob, target, { remote: "origin", label: "origin/main" });
  await push(bob.ovc, await bob.headCommit(), url);
  const tip = (await origin.headCommit())!;

  const realFetch = globalThis.fetch;
  for (let k = 1; k < 15; k++) {
    const dave = await Repository.init(await tmp());
    let calls = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (String(input).includes("/api/objects/") && ++calls > k) throw new Error("connection lost");
      return realFetch(input, init);
    }) as typeof fetch;
    await fetchHistory(dave.ovc, url).catch(() => {});
    globalThis.fetch = realFetch;
    expect(await fetchHistory(dave.ovc, url)).toBe(tip);
    for (const side of (await readCommit(dave.ovc, tip)).parents!) {
      await Bun.write(join(dave.ovc, "refs/heads/main"), side + "\n");
      expect((await messages(dave)).at(-1)).toBe("first");
    }
  }
});
