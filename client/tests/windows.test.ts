import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { join } from "path";
import koffi from "koffi";
import { BlobStore } from "../src/core/store.ts";
import { Checkout, FsError } from "../src/core/checkout.ts";
import {
  dirInfo,
  fileTime,
  fromFileTime,
  listAfter,
  ntstatus,
  STATUS,
  toCheckoutPath,
  volumeParams,
  winfspOps,
} from "../src/channels/windows.ts";

// Exercises the WinFsp callbacks on Linux: real memory through Koffi, a fake FspFileSystemAddDirInfo,
// and a synchronous fake download. The mount itself needs Windows and WinFsp.

const HELLO = createHash("sha256").update("hello").digest("hex");
const SD = new Uint8Array([1, 2, 3, 4, 5, 6]);
const FILE_READ_DATA = 0x1;
const FILE_WRITE_DATA = 0x2;

function setup(paths: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "ovc-win-"));
  const blobs = join(dir, "blobs");
  const co = new Checkout(new BlobStore("http://unused.invalid", blobs), join(dir, "overlay"), "X:");
  co.loadTree(paths.map((path) => ({ path, blobId: HELLO, size: 5, mode: 0o100644 })));
  const fetched: string[] = [];
  const listed: { name: string; size: number }[] = [];
  const ops = winfspOps(co, {
    view: (ptr, len) => koffi.view(ptr, len),
    addDirInfo: (info) => {
      if (info) {
        const dv = new DataView(info.buffer);
        const name = Buffer.from(info.subarray(104)).toString("utf16le");
        listed.push({ name, size: Number(dv.getBigUint64(8 + 16, true)) });
      }
      return true;
    },
    fetchBlob: (id) => {
      fetched.push(id);
      // same layout as BlobStore's cache: file named by the sha256 of the blob ID
      writeFileSync(join(blobs, createHash("sha256").update(id).digest("hex")), "hello");
    },
    securityDescriptor: SD,
  });
  return { co, ops, fetched, listed, dir };
}

const mem = (n: number) => {
  const buf = Buffer.alloc(n);
  return { buf, ptr: koffi.address(buf) };
};

/** Opens `path` and returns its handle id, as WinFsp would pass it back as FileContext. */
function open(ops: ReturnType<typeof winfspOps>, path: string, access: number): bigint {
  const ctx = mem(8);
  const info = mem(72);
  expect(ops.Open(null, path, 0, access, ctx.ptr, info.ptr)).toBe(STATUS.SUCCESS);
  return ctx.buf.readBigUInt64LE(0);
}

function read(ops: ReturnType<typeof winfspOps>, h: bigint, offset: number, length: number) {
  const out = mem(length);
  const n = mem(4);
  const status = ops.Read(null, h, out.ptr, offset, length, n.ptr);
  return { status, text: out.buf.subarray(0, n.buf.readUInt32LE(0)).toString() };
}

function write(ops: ReturnType<typeof winfspOps>, h: bigint, text: string, offset = 0) {
  const data = Buffer.from(text);
  const n = mem(4);
  expect(ops.Write(null, h, koffi.address(data), offset, data.length, 0, 0, n.ptr, mem(72).ptr)).toBe(STATUS.SUCCESS);
  expect(n.buf.readUInt32LE(0)).toBe(data.length);
}

test("struct layouts match the sizes winfsp's headers assert", () => {
  const params = volumeParams();
  expect(params.length).toBe(504);
  expect(Buffer.from(params.subarray(424, 430)).toString("utf16le")).toBe("ovc");
  const info = dirInfo("ab", { attributes: 0x20, size: 7, time: 0n, index: 3 });
  expect(info.length).toBe(104 + 4);
  expect(new DataView(info.buffer).getUint16(0, true)).toBe(108);
});

test("helpers: paths, NTSTATUS, FILETIME, directory markers", () => {
  expect(toCheckoutPath("\\src\\a.ts")).toBe("/src/a.ts");
  expect(toCheckoutPath("\\")).toBe("/");
  expect(ntstatus(new FsError("ENOENT"))).toBe(STATUS.OBJECT_NAME_NOT_FOUND);
  expect(ntstatus(new FsError("ENOTEMPTY"))).toBe(STATUS.DIRECTORY_NOT_EMPTY);
  expect(ntstatus(new Error("boom"))).toBe(STATUS.UNEXPECTED_IO_ERROR);
  const d = new Date("2026-12-01T10:00:00.123Z");
  expect(fromFileTime(fileTime(d)).getTime()).toBe(d.getTime());
  expect(fileTime(new Date(0))).toBe(116444736000000000n);
  expect(listAfter(["b", "a"], null, true)).toEqual(["a", "b"]);
  expect(listAfter(["b", "a"], null, false)).toEqual([".", "..", "a", "b"]);
  expect(listAfter(["b", "a"], "..", false)).toEqual(["a", "b"]);
  expect(listAfter(["c", "b", "a"], "a", true)).toEqual(["b", "c"]);
});

test("opening never downloads; the first read fetches once and reads the blob in place", () => {
  const { co, ops, fetched } = setup(["a.txt"]);
  const h = open(ops, "\\a.txt", FILE_READ_DATA);
  expect(fetched).toEqual([]);
  expect(read(ops, h, 0, 5)).toEqual({ status: STATUS.SUCCESS, text: "hello" });
  expect(read(ops, h, 5, 5).status).toBe(STATUS.END_OF_FILE);
  ops.Close(null, h);
  const h2 = open(ops, "\\a.txt", FILE_READ_DATA);
  expect(read(ops, h2, 1, 3).text).toBe("ell");
  ops.Close(null, h2);
  expect(fetched).toEqual([HELLO]);
  const file = co.file("/a.txt");
  expect(file.materialized).toBe(false);
  expect(existsSync(co.overlayPath(file))).toBe(false);
});

test("a write goes to the overlay copy, never the cached blob", async () => {
  const { co, ops } = setup(["a.txt"]);
  const h = open(ops, "\\a.txt", FILE_READ_DATA | FILE_WRITE_DATA);
  write(ops, h, "HE");
  ops.Close(null, h);
  const file = co.file("/a.txt");
  expect(file.dirty).toBe(true);
  expect(readFileSync(co.overlayPath(file), "utf8")).toBe("HEllo");
  expect(readFileSync(co.store.cachedPath(HELLO)!, "utf8")).toBe("hello");
});

test("a write-intent open that never writes leaves no overlay copy", () => {
  const { co, ops, fetched } = setup(["a.txt"]);
  ops.Close(null, open(ops, "\\a.txt", FILE_WRITE_DATA));
  expect(co.file("/a.txt").materialized).toBe(false);
  expect(fetched).toEqual([]);
});

test("overwrite empties the file without downloading it", () => {
  const { co, ops, fetched } = setup(["a.txt"]);
  const h = open(ops, "\\a.txt", FILE_WRITE_DATA);
  const info = mem(72);
  expect(ops.Overwrite(null, h, 0, 0, 0, info.ptr)).toBe(STATUS.SUCCESS);
  expect(info.buf.readBigUInt64LE(16)).toBe(0n); // FileSize
  write(ops, h, "new");
  ops.Close(null, h);
  expect(fetched).toEqual([]);
  expect(readFileSync(co.overlayPath(co.file("/a.txt")), "utf8")).toBe("new");
});

test("an allocation size below the file size truncates it; above, it changes nothing", () => {
  // PowerShell's Set-Content truncates this way
  const { co, ops } = setup(["a.txt"]);
  const h = open(ops, "\\a.txt", FILE_READ_DATA | FILE_WRITE_DATA);
  expect(ops.SetFileSize(null, h, 4096, 1, mem(72).ptr)).toBe(STATUS.SUCCESS);
  expect(co.file("/a.txt").materialized).toBe(false); // preallocation only: nothing copied
  expect(ops.SetFileSize(null, h, 0, 1, mem(72).ptr)).toBe(STATUS.SUCCESS);
  write(ops, h, "X");
  ops.Close(null, h);
  expect(readFileSync(co.overlayPath(co.file("/a.txt")), "utf8")).toBe("X");
});

test("create, list, rename and delete go through Checkout", () => {
  const { co, ops, listed } = setup(["a.txt"]);
  const ctx = mem(8);
  expect(ops.Create(null, "\\docs", 0x1, 0, 0, null, 0, ctx.ptr, mem(72).ptr)).toBe(STATUS.SUCCESS);
  ops.Close(null, ctx.buf.readBigUInt64LE(0));
  expect(ops.Create(null, "\\docs\\b.txt", 0, 0, 0, null, 0, ctx.ptr, mem(72).ptr)).toBe(STATUS.SUCCESS);
  const b = ctx.buf.readBigUInt64LE(0);
  write(ops, b, "bee");
  ops.Close(null, b);

  const root = open(ops, "\\", FILE_READ_DATA);
  expect(ops.ReadDirectory(null, root, null, null, mem(8).ptr, 4096, mem(4).ptr)).toBe(STATUS.SUCCESS);
  expect(listed).toEqual([
    { name: "a.txt", size: 5 },
    { name: "docs", size: 0 },
  ]);

  const a = open(ops, "\\a.txt", FILE_READ_DATA);
  expect(ops.Rename(null, a, "\\a.txt", "\\docs\\b.txt", 0)).toBe(STATUS.OBJECT_NAME_COLLISION);
  expect(ops.Rename(null, a, "\\a.txt", "\\docs\\c.txt", 0)).toBe(STATUS.SUCCESS);
  expect(co.file("/docs/c.txt").blobId).toBe(HELLO);
  // the handle follows the rename, so delete-on-close removes the new name
  ops.Cleanup(null, a, "\\docs\\c.txt", 0x1);
  ops.Close(null, a);
  expect(() => co.lookup("/docs/c.txt")).toThrow();

  const docs = open(ops, "\\docs", FILE_READ_DATA);
  expect(ops.CanDelete(null, docs, "\\docs")).toBe(STATUS.DIRECTORY_NOT_EMPTY);
  ops.Close(null, docs);
  expect(readFileSync(co.overlayPath(co.file("/docs/b.txt")), "utf8")).toBe("bee");
});

test("a second handle keeps the overlay copy while the first is closed", () => {
  const { co, ops } = setup(["a.txt"]);
  const h1 = open(ops, "\\a.txt", FILE_READ_DATA | FILE_WRITE_DATA);
  const h2 = open(ops, "\\a.txt", FILE_READ_DATA | FILE_WRITE_DATA);
  read(ops, h1, 0, 5); // materializes into the overlay (lazy, like fuse.ts: Open is metadata-only)
  ops.Close(null, h1);
  expect(co.file("/a.txt").materialized).toBe(true); // h2 is still open on it
  ops.Close(null, h2);
  expect(co.file("/a.txt").materialized).toBe(false);
});

test("renaming a directory moves its files and keeps each one's source blob", () => {
  const { co, ops } = setup(["src/a.txt"]);
  const h = open(ops, "\\src", FILE_READ_DATA);
  expect(ops.Rename(null, h, "\\src", "\\dest", 0)).toBe(STATUS.SUCCESS);
  ops.Close(null, h);
  expect(() => co.lookup("/src/a.txt")).toThrow(FsError);
  expect(co.file("/dest/a.txt").blobId).toBe(HELLO);
  const h2 = open(ops, "\\dest\\a.txt", FILE_READ_DATA);
  expect(read(ops, h2, 0, 5).text).toBe("hello");
  ops.Close(null, h2);
});

test("a daemon restart (a fresh Checkout on the same overlay dir) restores the tree and local edits", () => {
  const { co, ops, dir } = setup(["docs/a.txt"]);
  const h = open(ops, "\\docs\\a.txt", FILE_READ_DATA | FILE_WRITE_DATA);
  write(ops, h, "hello"); // a real local edit: materializes, and the write keeps it past Close
  ops.Close(null, h);
  co.createFile("/new.txt", 0o644);
  co.rename("\\docs".replace(/\\/g, "/"), "/notes");

  // simulates the daemon dying and restarting: a new Checkout against the same overlay, no clean shutdown
  const again = new Checkout(new BlobStore("http://unused.invalid", join(dir, "blobs")), join(dir, "overlay"), "X:");
  expect(again.restored).toBe(true);
  const a = again.file("/notes/a.txt");
  expect(a.blobId).toBe(HELLO);
  expect(a.materialized).toBe(true);
  expect(readFileSync(again.overlayPath(a), "utf8")).toBe("hello");
  expect(again.file("/new.txt").blobId).toBe(null);
  // nextId survived the restart, so the next created file can't collide with an existing overlay file
  expect(again.createFile("/b.txt", 0o644).id).toBeGreaterThan(again.file("/new.txt").id);
});

test("security descriptor: size query, too-small buffer, then copy", () => {
  const { ops } = setup(["a.txt"]);
  const attrs = mem(4);
  const size = mem(8);
  expect(ops.GetSecurityByName(null, "\\a.txt", attrs.ptr, null, size.ptr)).toBe(STATUS.SUCCESS);
  expect(attrs.buf.readUInt32LE(0)).toBe(0x20); // archive, writable
  expect(size.buf.readBigUInt64LE(0)).toBe(BigInt(SD.length));
  const sd = mem(16);
  size.buf.writeBigUInt64LE(2n);
  expect(ops.GetSecurityByName(null, "\\a.txt", null, sd.ptr, size.ptr)).toBe(STATUS.BUFFER_OVERFLOW);
  size.buf.writeBigUInt64LE(16n);
  expect(ops.GetSecurityByName(null, "\\a.txt", null, sd.ptr, size.ptr)).toBe(STATUS.SUCCESS);
  expect([...sd.buf.subarray(0, SD.length)]).toEqual([...SD]);
  expect(() => ops.GetSecurityByName(null, "\\missing", null, null, null)).toThrow(FsError);
});
