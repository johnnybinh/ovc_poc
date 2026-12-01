import { test, expect } from "bun:test";
import { constants as fsConstants, existsSync, mkdtempSync, readFileSync } from "fs";
import { constants, tmpdir } from "os";
import { createHash } from "crypto";
import { join } from "path";
import Fuse from "@cocalc/fuse-native";
import { BlobStore } from "../src/core/store.ts";
import { Checkout } from "../src/core/checkout.ts";
import { fuseOps } from "../src/channels/fuse.ts";
import { DEFAULT_IGNORE, makeIgnore } from "../src/core/ignore.ts";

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

test("a read-only open() fetches the blob once and makes no overlay copy", async () => {
  const { co, ops } = setup(["a.txt"]);
  const fetched = await withFetch(async () => {
    const [err, fd] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDONLY, cb));
    expect(err).toBe(0);
    const buf = Buffer.alloc(5);
    const [n] = await call<number>((cb) => ops.read!("/a.txt", fd!, buf, 5, 0, cb));
    expect(n).toBe(5);
    expect(buf.toString()).toBe("hello");
    ops.release!("/a.txt", fd!, () => {});
    const [err2] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDONLY, cb));
    expect(err2).toBe(0);
  });
  expect(fetched.length).toBe(1);
  expect(co.file("/a.txt").materialized).toBe(false);
  expect(existsSync(co.overlayPath(co.file("/a.txt")))).toBe(false);
});

test("opening for write materializes into the overlay", async () => {
  const { co, ops } = setup(["a.txt"]);
  await withFetch(async () => {
    const [err, fd] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
    expect(err).toBe(0);
    await call<number>((cb) => ops.write!("/a.txt", fd!, Buffer.from("HELLO"), 5, 0, cb));
    ops.release!("/a.txt", fd!, () => {});
  });
  const file = co.file("/a.txt");
  expect(file.materialized).toBe(true);
  expect(readFileSync(co.overlayPath(file), "utf8")).toBe("HELLO");
  // the shared cache blob must not have been written through
  expect(readFileSync(await co.sourcePath(file), "utf8")).toBe("hello");
});

test("a write-intent open that never writes drops its overlay copy on release", async () => {
  const { co, ops } = setup(["a.txt"]);
  await withFetch(async () => {
    const [err, fd] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
    expect(err).toBe(0);
    const file = co.file("/a.txt");
    expect(file.materialized).toBe(true); // copied on open, since it may be written
    await call<number>((cb) => ops.release!("/a.txt", fd!, cb));
  });
  const file = co.file("/a.txt");
  expect(file.dirty).toBeFalsy();
  expect(file.materialized).toBe(false);
  expect(existsSync(co.overlayPath(file))).toBe(false);
});

test("a second handle keeps the overlay copy while the first is released", async () => {
  const { co, ops } = setup(["a.txt"]);
  await withFetch(async () => {
    const [, fd1] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
    const [, fd2] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
    await call<number>((cb) => ops.release!("/a.txt", fd1!, cb));
    expect(co.file("/a.txt").materialized).toBe(true); // fd2 is still reading it
    await call<number>((cb) => ops.release!("/a.txt", fd2!, cb));
  });
  expect(co.file("/a.txt").materialized).toBe(false);
});

test("onCommitted repoints the blob and drops the overlay copy", async () => {
  const { co, ops } = setup(["a.txt"]);
  await withFetch(async () => {
    const [, fd] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
    await call<number>((cb) => ops.write!("/a.txt", fd!, Buffer.from("HELLO"), 5, 0, cb));
    await call<number>((cb) => ops.release!("/a.txt", fd!, cb));
  });
  const edited = co.file("/a.txt");
  expect(edited.dirty).toBe(true); // written, so release kept the copy
  expect(edited.materialized).toBe(true);

  const COMMITTED = createHash("sha256").update("HELLO").digest("hex");
  expect(co.onCommitted([{ repoPath: "a.txt", hash: COMMITTED }])).toBe(1);
  const file = co.file("/a.txt");
  expect(file.blobId).toBe(COMMITTED);
  expect(file.size).toBe(5);
  expect(file.materialized).toBe(false);
  expect(file.dirty).toBe(false);
  expect(existsSync(co.overlayPath(file))).toBe(false);
});

test("onCommitted keeps a copy that a handle still has open", async () => {
  const { co, ops } = setup(["a.txt"]);
  const COMMITTED = createHash("sha256").update("HELLO").digest("hex");
  await withFetch(async () => {
    const [, fd] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
    await call<number>((cb) => ops.write!("/a.txt", fd!, Buffer.from("HELLO"), 5, 0, cb));
    expect(co.onCommitted([{ repoPath: "a.txt", hash: COMMITTED }])).toBe(0);
    expect(co.file("/a.txt").materialized).toBe(true);
    await call<number>((cb) => ops.release!("/a.txt", fd!, cb));
  });
});

test("BlobStore reads a committed blob from the object store instead of the network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ovc-"));
  const store = new BlobStore("http://unused.invalid", join(dir, "blobs"), async (id) =>
    id === HELLO ? new TextEncoder().encode("hello") : null,
  );
  const fetched = await withFetch(async () => {
    expect(readFileSync(await store.fetch(HELLO), "utf8")).toBe("hello");
  });
  expect(fetched).toEqual([]);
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
    await call((cb) => ops.open!("/docs/a.txt", fsConstants.O_RDWR, cb));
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

test("workingFiles lists unmaterialized files by hash and materialized ones by overlay path", async () => {
  const { co, ops } = setup(["a.txt", "d/b.txt"]);
  await withFetch(async () => {
    await call((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
  });
  co.chmod("/d/b.txt", 0o755);
  expect(co.workingFiles()).toEqual([
    { repoPath: "a.txt", path: co.overlayPath(co.file("/a.txt")), size: 5, mode: 0o100644 },
    { repoPath: "d/b.txt", path: "", size: 5, mode: 0o100755, hash: HELLO },
  ]);
});

test("onCommitted never drops an edit that wasn't part of the commit", async () => {
  const { co, ops } = setup(["a.txt"]);
  await withFetch(async () => {
    const [, fd] = await call<number>((cb) => ops.open!("/a.txt", fsConstants.O_RDWR, cb));
    await call<number>((cb) => ops.write!("/a.txt", fd!, Buffer.from("LATER"), 5, 0, cb));
    await call<number>((cb) => ops.release!("/a.txt", fd!, cb));
  });
  // the index (and the commit) still has the old content: the edit was never added
  expect(co.onCommitted([{ repoPath: "a.txt", hash: HELLO }])).toBe(0);
  const file = co.file("/a.txt");
  expect(file.materialized).toBe(true);
  expect(readFileSync(co.overlayPath(file), "utf8")).toBe("LATER");
});

test("truncating a file to its current size doesn't download it", async () => {
  const { co, ops } = setup(["a.txt"]);
  const fetched = await withFetch(async () => {
    expect((await call<number>((cb) => ops.truncate!("/a.txt", 5, cb)))[0]).toBe(0);
  });
  expect(fetched).toEqual([]);
  expect(co.file("/a.txt").materialized).toBe(false);
});

test("macOS metadata files are ignored by default", () => {
  const ignored = makeIgnore(DEFAULT_IGNORE);
  expect(ignored("src/._a.txt", "._a.txt")).toBe(true);
  expect(ignored(".DS_Store", ".DS_Store")).toBe(true);
  expect(ignored("a._txt", "a._txt")).toBe(false);
});
