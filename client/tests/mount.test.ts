import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync } from "fs";
import { constants, tmpdir } from "os";
import { createHash } from "crypto";
import { join } from "path";
import Fuse from "@cocalc/fuse-native";
import { BlobStore } from "../src/core/store.ts";
import { Checkout } from "../src/core/checkout.ts";
import { fuseOps } from "../src/channels/fuse.ts";

// Exercises the core and FUSE channel without a real mount (that needs /dev/fuse).

// the fake server below always answers "hello", so every blob ID is that content's hash
const HELLO = createHash("sha256").update("hello").digest("hex");

function call<T>(fn: (cb: (...args: any[]) => void) => void): Promise<T[]> {
  return new Promise((resolve) => fn((...args) => resolve(args as T[])));
}

function setup(paths: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "ovc-"));
  const co = new Checkout(new BlobStore("http://unused.invalid", join(dir, "blobs")), join(dir, "overlay"), "/mnt");
  co.loadTree(paths.map((path) => ({ path, blobId: HELLO, size: 5, mode: 0o100644 })));
  return { co, ops: fuseOps(co), dir };
}

async function withFetch(fn: () => Promise<void>) {
  const fetched: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: URL) => {
    fetched.push(String(url));
    return new Response("hello");
  }) as any;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return fetched;
}

test("open() lazily fetches a blob once, then reuses the materialized file", async () => {
  const { co, ops } = setup(["a.txt"]);
  const fetched = await withFetch(async () => {
    const [err, fd] = await call<number>((cb) => ops.open!("/a.txt", 0, cb));
    expect(err).toBe(0);
    expect(readFileSync(co.overlayPath(co.file("/a.txt")), "utf8")).toBe("hello");
    ops.release!("/a.txt", fd!, () => {});
    const [err2] = await call<number>((cb) => ops.open!("/a.txt", 0, cb));
    expect(err2).toBe(0);
  });
  expect(fetched.length).toBe(1);
});

test("rmdir rejects a non-empty directory and succeeds once emptied", async () => {
  const { co, ops } = setup(["d/f.txt"]);
  // the channel returns this OS's errno (66 on macOS, 39 on Linux), not fuse-native's Linux constant
  expect((await call<number>((cb) => ops.rmdir!("/d", cb)))[0]).toBe(-constants.errno.ENOTEMPTY);
  expect((await call<number>((cb) => ops.unlink!("/d/f.txt", cb)))[0]).toBe(0);
  expect((await call<number>((cb) => ops.rmdir!("/d", cb)))[0]).toBe(0);
  expect(() => co.lookup("/d")).toThrow("ENOENT");
});

test("chmod, chown, utimens and ftruncate work on a new file (macOS calls them on create)", async () => {
  const { co, ops } = setup([]);
  const [err, fd] = await call<number>((cb) => ops.create!("/n.txt", 0o644, cb));
  expect(err).toBe(0);
  expect((await call<number>((cb) => ops.write!("/n.txt", fd!, Buffer.from("hello"), 5, 0, cb)))[0]).toBe(5);
  expect((await call<number>((cb) => ops.ftruncate!("/n.txt", fd!, 2, cb)))[0]).toBe(0);
  expect((await call<number>((cb) => ops.chmod!("/n.txt", 0o600, cb)))[0]).toBe(0);
  expect((await call<number>((cb) => ops.chown!("/n.txt", 501, 20, cb)))[0]).toBe(0);
  const mtime = Date.UTC(2020, 0, 1);
  expect((await call<number>((cb) => ops.utimens!("/n.txt", mtime as any, mtime as any, cb)))[0]).toBe(0);
  ops.release!("/n.txt", fd!, () => {});

  const [, st] = await call<any>((cb) => ops.getattr!("/n.txt", cb));
  expect(st.mode).toBe(0o100600);
  expect(st.size).toBe(2);
  expect(st.mtime.getTime()).toBe(mtime);
  expect((await call<number>((cb) => ops.chmod!("/missing", 0o600, cb)))[0]).toBe(-constants.errno.ENOENT);
});

test("rename moves a directory and keeps each file's source blob", async () => {
  const { co, ops } = setup(["src/a.txt"]);
  expect((await call<number>((cb) => ops.rename!("/src", "/dest", cb)))[0]).toBe(0);
  expect((await call<number>((cb) => ops.getattr!("/src/a.txt", cb)))[0]).toBe(Fuse.ENOENT);
  // the old code overwrote blobId with the new path, so this fetched the wrong blob
  const fetched = await withFetch(async () => {
    expect((await call<number>((cb) => ops.open!("/dest/a.txt", 0, cb)))[0]).toBe(0);
  });
  expect(fetched).toEqual([`http://unused.invalid/api/objects/${HELLO}`]);
  expect(co.file("/dest/a.txt").blobId).toBe(HELLO);
});

test("a new Checkout restores the saved tree and local edits", async () => {
  const { co, ops, dir } = setup(["docs/a.txt"]);
  await withFetch(async () => {
    await call((cb) => ops.open!("/docs/a.txt", 0, cb));
  });
  co.createFile("/new.txt", 0o644);
  co.rename("/docs", "/notes");

  const again = new Checkout(new BlobStore("http://unused.invalid", join(dir, "blobs")), join(dir, "overlay"), "/mnt");
  expect(again.restored).toBe(true);
  const a = again.file("/notes/a.txt");
  expect(a.blobId).toBe(HELLO);
  expect(a.materialized).toBe(true);
  expect(a.mtime).toBeInstanceOf(Date);
  expect(readFileSync(again.overlayPath(a), "utf8")).toBe("hello");
  expect(again.file("/new.txt").blobId).toBe(null);
  // nextId was restored, so a new node can't reuse an existing node's overlay file
  expect(again.createFile("/b.txt", 0o644).id).toBeGreaterThan(again.file("/new.txt").id);
});

test("a blob whose content doesn't match its hash is rejected", async () => {
  const { ops } = setup(["a.txt"]);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("tampered")) as any;
  try {
    expect((await call<number>((cb) => ops.open!("/a.txt", 0, cb)))[0]).toBe(Fuse.EIO);
  } finally {
    globalThis.fetch = original;
  }
});

test("workingFiles lists unopened files by hash and opened ones by overlay path", async () => {
  const { co, ops } = setup(["a.txt", "d/b.txt"]);
  await withFetch(async () => {
    await call((cb) => ops.open!("/a.txt", 0, cb));
  });
  co.chmod("/d/b.txt", 0o755);
  expect(co.workingFiles()).toEqual([
    { repoPath: "a.txt", path: co.overlayPath(co.file("/a.txt")), size: 5, mode: 0o100644 },
    { repoPath: "d/b.txt", path: "", size: 5, mode: 0o100755, hash: HELLO },
  ]);
});
