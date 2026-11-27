import { test, expect } from "bun:test";
import { mkdtempSync, existsSync, readFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { writeFileSync } from "fs";
import Fuse from "@cocalc/fuse-native";
import { Vfs } from "./vfs.ts";

// These exercise Vfs logic directly against a fake cache dir, without an
// actual FUSE mount (already verified manually end-to-end against a real
// mount; a real mount in a unit test would need /dev/fuse and is slow).

function call<T>(fn: (cb: (...args: any[]) => void) => void): Promise<T[]> {
  return new Promise((resolve) => fn((...args) => resolve(args as T[])));
}

test("open() lazily fetches a blob once, then reuses the cached file", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "ovc-vfs-"));
  const vfs = new Vfs("http://unused.invalid", cacheDir);
  vfs.loadTree([{ path: "a.txt", size: 5, mode: 0o100644, blobId: "a.txt" }]);

  let fetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCount++;
    return new Response("hello");
  }) as any;

  try {
    const [err, fd] = await call<number>((cb) => vfs.ops.open!("/a.txt", 0, cb));
    expect(err).toBe(0);
    expect(typeof fd).toBe("number");
    expect(existsSync(join(cacheDir, "/a.txt"))).toBe(true);
    expect(readFileSync(join(cacheDir, "/a.txt"), "utf8")).toBe("hello");
    expect(fetchCount).toBe(1);

    vfs.ops.release!("/a.txt", fd!, () => {});

    // second open: already materialized, must not re-fetch
    const [err2, fd2] = await call<number>((cb) => vfs.ops.open!("/a.txt", 0, cb));
    expect(err2).toBe(0);
    expect(fetchCount).toBe(1);
    vfs.ops.release!("/a.txt", fd2!, () => {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rmdir rejects a non-empty directory and succeeds once emptied", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "ovc-vfs-"));
  const vfs = new Vfs("http://unused.invalid", cacheDir);
  vfs.dirs.add("/d");
  vfs.files.set("/d/f.txt", { size: 1, mode: 0o100644, blobId: "/d/f.txt" });

  const [errBusy] = await call<number>((cb) => vfs.ops.rmdir!("/d", cb));
  expect(errBusy).toBe(Fuse.ENOTEMPTY);

  vfs.files.delete("/d/f.txt");
  const [errOk] = await call<number>((cb) => vfs.ops.rmdir!("/d", cb));
  expect(errOk).toBe(0);
  expect(vfs.dirs.has("/d")).toBe(false);
});

test("rename moves a directory's files and materialized cache content", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "ovc-vfs-"));
  const vfs = new Vfs("http://unused.invalid", cacheDir);
  vfs.files.set("/src/a.txt", { size: 5, mode: 0o100644, blobId: "/src/a.txt" });
  mkdirSync(join(cacheDir, "src"), { recursive: true });
  writeFileSync(join(cacheDir, "src/a.txt"), "hello");

  const [err] = await call<number>((cb) => vfs.ops.rename!("/src", "/dest", cb));
  expect(err).toBe(0);
  expect(vfs.files.has("/src/a.txt")).toBe(false);
  expect(vfs.files.has("/dest/a.txt")).toBe(true);
  expect(readFileSync(join(cacheDir, "dest/a.txt"), "utf8")).toBe("hello");
});
