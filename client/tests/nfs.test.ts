import { test, expect, afterEach } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { join } from "path";
import { connect, type AddressInfo, type Server, type Socket } from "net";
import { BlobStore } from "../src/core/store.ts";
import { Checkout } from "../src/core/checkout.ts";
import { startNfsServer } from "../src/channels/nfs/index.ts";
import { MOUNT_PROG, NFS_PROG } from "../src/channels/nfs/nfs3.ts";
import { XdrReader, XdrWriter } from "../src/channels/nfs/xdr.ts";

// Speaks NFSv3 to the server over TCP, so it runs anywhere without mounting.

const HELLO = createHash("sha256").update("hello").digest("hex");

let server: Server | undefined;
let socket: Socket | undefined;
afterEach(() => {
  socket?.destroy();
  server?.close();
});

async function setup(paths: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "ovc-nfs-"));
  const co = new Checkout(new BlobStore("http://unused.invalid", join(dir, "blobs")), join(dir, "overlay"), "/mnt");
  co.loadTree(paths.map((path) => ({ path, blobId: HELLO, size: 5, mode: 0o100644 })));
  server = await startNfsServer(co);
  const port = (server.address() as AddressInfo).port;
  socket = await new Promise<Socket>((resolve) => {
    const s = connect(port, "127.0.0.1", () => resolve(s));
  });
  return { co, client: rpcClient(socket) };
}

/** Minimal RPC client: one call at a time, AUTH_NONE. */
function rpcClient(s: Socket) {
  let xid = 1;
  let buf = Buffer.alloc(0);
  let waiting: ((msg: Buffer) => void) | undefined;
  s.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const len = buf.length >= 4 ? buf.readUInt32BE(0) & 0x7fffffff : -1;
    if (len >= 0 && buf.length >= 4 + len) {
      const msg = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      waiting?.(msg);
    }
  });
  return async (prog: number, proc: number, args: XdrWriter = new XdrWriter()): Promise<XdrReader> => {
    const call = new XdrWriter().u32(xid++).u32(0).u32(2).u32(prog).u32(3).u32(proc);
    call.u32(0).opaque(Buffer.alloc(0)).u32(0).opaque(Buffer.alloc(0));
    const body = Buffer.concat([call.toBuffer(), args.toBuffer()]);
    const header = Buffer.alloc(4);
    header.writeUInt32BE((0x80000000 | body.length) >>> 0);
    const reply = new Promise<Buffer>((resolve) => (waiting = resolve));
    s.write(Buffer.concat([header, body]));
    const r = new XdrReader(await reply);
    r.u32(); // xid
    expect(r.u32()).toBe(1); // REPLY
    expect(r.u32()).toBe(0); // MSG_ACCEPTED
    r.u32(); // verifier flavor
    r.opaque();
    expect(r.u32()).toBe(0); // SUCCESS
    return r;
  };
}

function skipFattr(r: XdrReader) {
  for (let i = 0; i < 5; i++) r.u32(); // type, mode, nlink, uid, gid
  r.u64(); // size
  r.u64(); // used
  r.u32();
  r.u32(); // rdev
  r.u64(); // fsid
  r.u64(); // fileid
  for (let i = 0; i < 6; i++) r.u32(); // atime, mtime, ctime
}

function skipPostOp(r: XdrReader) {
  if (r.bool()) skipFattr(r);
}

async function rootHandle(client: ReturnType<typeof rpcClient>): Promise<Buffer> {
  const r = await client(MOUNT_PROG, 1, new XdrWriter().string("/"));
  expect(r.u32()).toBe(0);
  return r.opaque();
}

async function lookup(client: ReturnType<typeof rpcClient>, dir: Buffer, name: string) {
  const r = await client(NFS_PROG, 3, new XdrWriter().opaque(dir).string(name));
  const status = r.u32();
  return { status, fh: status === 0 ? r.opaque() : undefined };
}

test("MNT returns the root handle and GETATTR reports a directory", async () => {
  const { client } = await setup(["a.txt"]);
  const root = await rootHandle(client);
  const r = await client(NFS_PROG, 1, new XdrWriter().opaque(root));
  expect(r.u32()).toBe(0);
  expect(r.u32()).toBe(2); // NF3DIR
});

test("LOOKUP finds nested files and reports NOENT for missing names", async () => {
  const { client } = await setup(["d/f.txt"]);
  const root = await rootHandle(client);
  const d = await lookup(client, root, "d");
  expect(d.status).toBe(0);
  expect((await lookup(client, d.fh!, "f.txt")).status).toBe(0);
  expect((await lookup(client, root, "missing")).status).toBe(2); // NFS3ERR_NOENT
});

test("GETATTR reports the source size without downloading", async () => {
  const { co, client } = await setup(["a.txt"]);
  const { fh } = await lookup(client, await rootHandle(client), "a.txt");
  const r = await client(NFS_PROG, 1, new XdrWriter().opaque(fh!));
  expect(r.u32()).toBe(0);
  expect(r.u32()).toBe(1); // NF3REG
  r.u32();
  r.u32();
  r.u32();
  r.u32();
  expect(r.u64()).toBe(5n);
  expect(co.file("/a.txt").materialized).toBe(false);
});

test("READ downloads the blob on first read and returns its bytes", async () => {
  const { co, client } = await setup(["a.txt"]);
  const { fh } = await lookup(client, await rootHandle(client), "a.txt");
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches++;
    return new Response("hello");
  }) as any;
  try {
    for (let i = 0; i < 2; i++) {
      const r = await client(NFS_PROG, 6, new XdrWriter().opaque(fh!).u64(0).u32(1024));
      expect(r.u32()).toBe(0);
      skipPostOp(r);
      expect(r.u32()).toBe(5); // count
      expect(r.bool()).toBe(true); // eof
      expect(r.opaque().toString()).toBe("hello");
    }
  } finally {
    globalThis.fetch = original;
  }
  expect(fetches).toBe(1);
  expect(co.file("/a.txt").materialized).toBe(true);
});

test("READDIRPLUS lists ., .. and every child in one reply", async () => {
  const { client } = await setup(["b.txt", "a.txt", "d/f.txt"]);
  const root = await rootHandle(client);
  const args = new XdrWriter().opaque(root).u64(0).fixed(Buffer.alloc(8)).u32(8192).u32(32768);
  const r = await client(NFS_PROG, 17, args);
  expect(r.u32()).toBe(0);
  skipPostOp(r);
  r.fixed(8); // cookieverf
  const names: string[] = [];
  while (r.bool()) {
    r.u64(); // fileid
    names.push(r.string());
    r.u64(); // cookie
    skipPostOp(r);
    if (r.bool()) r.opaque(); // handle
  }
  expect(r.bool()).toBe(true); // eof
  expect(names).toEqual([".", "..", "a.txt", "b.txt", "d"]);
});

test("writes answer read-only, and unknown handles answer STALE", async () => {
  const { client } = await setup(["a.txt"]);
  const root = await rootHandle(client);
  const mkdir = await client(NFS_PROG, 9, new XdrWriter().opaque(root).string("x"));
  expect(mkdir.u32()).toBe(30); // NFS3ERR_ROFS
  const bogus = Buffer.alloc(8);
  bogus.writeBigUInt64BE(999999n);
  const r = await client(NFS_PROG, 1, new XdrWriter().opaque(bogus));
  expect(r.u32()).toBe(70); // NFS3ERR_STALE
});
