import { open } from "fs/promises";
import { statSync } from "fs";
import type { Checkout, DirNode, Node } from "../../core/checkout.ts";
import { XdrReader, XdrWriter } from "./xdr.ts";
import { AcceptStat, type RpcCall, type RpcResult } from "./rpc.ts";

// Read-only NFSv3 (RFC 1813) and MOUNT v3 server over a Checkout. Both programs share one port, so
// the client is mounted with port=<p>,mountport=<p> and never needs portmap/rpcbind.
//
// File handles are the node's 8-byte ID, which tree.json keeps across restarts, so handles stay
// valid after the daemon restarts. NFS has no open/close: the first READ of a file downloads it.

export const NFS_PROG = 100003;
export const MOUNT_PROG = 100005;

const NFS3_OK = 0;
const NFS3ERR_NOENT = 2;
const NFS3ERR_IO = 5;
const NFS3ERR_NOTDIR = 20;
const NFS3ERR_ISDIR = 21;
const NFS3ERR_INVAL = 22;
const NFS3ERR_ROFS = 30;
const NFS3ERR_STALE = 70;
const NFS3ERR_BADHANDLE = 10001;
const NFS3ERR_TOOSMALL = 10005;

const NF3REG = 1;
const NF3DIR = 2;

const ACCESS3_READ = 0x01;
const ACCESS3_LOOKUP = 0x02;
const ACCESS3_EXECUTE = 0x20;

const MAX_IO = 1024 * 1024; // rtmax/wtmax advertised in FSINFO
const FH_SIZE = 8;

/** Thrown inside procedures to answer with an NFS status instead of NFS3_OK. */
class NfsStatus extends Error {
  status: number;
  constructor(status: number) {
    super(`nfs status ${status}`);
    this.status = status;
  }
}

/** Maps Checkout's FsError codes (and Node fs codes) to nfsstat3. */
function statusOf(e: unknown): number {
  if (e instanceof NfsStatus) return e.status;
  switch ((e as { code?: unknown } | null)?.code) {
    case "ENOENT":
      return NFS3ERR_NOENT;
    case "ENOTDIR":
      return NFS3ERR_NOTDIR;
    case "EISDIR":
      return NFS3ERR_ISDIR;
    case "EINVAL":
      return NFS3ERR_INVAL;
    default:
      console.error("nfs: unexpected error", e);
      return NFS3ERR_IO;
  }
}

// Mutating procedures answer NFS3ERR_ROFS. On failure each one returns its status followed by
// some "attributes not present" flags (wcc_data = 2, post_op_attr = 1); this is how many.
const READ_ONLY_FAILURE_FLAGS: Record<number, number> = {
  2: 2, // SETATTR: wcc_data
  7: 2, // WRITE: wcc_data
  8: 2, // CREATE: dir_wcc
  9: 2, // MKDIR: dir_wcc
  10: 2, // SYMLINK: dir_wcc
  11: 2, // MKNOD: dir_wcc
  12: 2, // REMOVE: dir_wcc
  13: 2, // RMDIR: dir_wcc
  14: 4, // RENAME: fromdir_wcc, todir_wcc
  15: 3, // LINK: file_attributes, linkdir_wcc
  21: 2, // COMMIT: file_wcc
};

export class Nfs3Server {
  private co: Checkout;
  private uid = process.getuid?.() ?? 0;
  private gid = process.getgid?.() ?? 0;
  /** node ID -> node and its parent, rebuilt from the tree when an ID is missing */
  private index = new Map<number, { node: Node; parent: DirNode }>();

  constructor(co: Checkout) {
    this.co = co;
  }

  handle = async (call: RpcCall): Promise<RpcResult> => {
    if (call.prog === MOUNT_PROG) {
      if (call.vers !== 3) return { error: AcceptStat.PROG_MISMATCH, low: 3, high: 3 };
      return this.mount(call.proc, call.args);
    }
    if (call.prog !== NFS_PROG) return { error: AcceptStat.PROG_UNAVAIL };
    if (call.vers !== 3) return { error: AcceptStat.PROG_MISMATCH, low: 3, high: 3 };

    const flags = READ_ONLY_FAILURE_FLAGS[call.proc];
    if (flags !== undefined) {
      const w = new XdrWriter().u32(NFS3ERR_ROFS);
      for (let i = 0; i < flags; i++) w.bool(false);
      return w.toBuffer();
    }
    const proc = this.procs[call.proc];
    if (!proc) return { error: AcceptStat.PROC_UNAVAIL };
    return proc(call.args);
  };

  // ---- MOUNT v3 ----

  private mount(proc: number, args: XdrReader): RpcResult {
    switch (proc) {
      case 0: // NULL
      case 3: // UMNT
      case 4: // UMNTALL
        return Buffer.alloc(0);
      case 1: {
        // MNT: every export path maps to the root; the client gets the root handle and AUTH_SYS
        args.string(1024);
        return new XdrWriter().u32(0).opaque(this.fh(this.co.root)).u32(1).u32(1).toBuffer();
      }
      case 2: // DUMP: no mount list kept
        return new XdrWriter().bool(false).toBuffer();
      case 5: // EXPORT: one export "/", open to every host
        return new XdrWriter().bool(true).string("/").bool(false).bool(false).toBuffer();
      default:
        return { error: AcceptStat.PROC_UNAVAIL };
    }
  }

  // ---- NFSv3 read-only procedures ----

  private procs: Record<number, (args: XdrReader) => Promise<Buffer> | Buffer> = {
    0: () => Buffer.alloc(0), // NULL

    1: (args) => {
      // GETATTR
      return this.reply(() => {
        const node = this.nodeOf(args);
        return (w) => this.fattr(w, node);
      });
    },

    3: (args) => {
      // LOOKUP: on failure the reply still carries the directory's attributes
      let dir: Node | undefined;
      return this.reply(
        () => {
          dir = this.nodeOf(args);
          const name = args.string(255);
          if (dir.kind !== "dir") throw new NfsStatus(NFS3ERR_NOTDIR);
          const child = this.child(dir, name);
          return (w) => {
            w.opaque(this.fh(child));
            this.postOpAttr(w, child);
            this.postOpAttr(w, dir);
          };
        },
        (w) => this.postOpAttr(w, dir),
      );
    },

    4: (args) => {
      // ACCESS: read, list and execute are allowed; modify, extend and delete never are
      let node: Node | undefined;
      return this.reply(
        () => {
          node = this.nodeOf(args);
          const wanted = args.u32();
          return (w) => {
            this.postOpAttr(w, node);
            w.u32(wanted & (ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_EXECUTE));
          };
        },
        (w) => this.postOpAttr(w, node),
      );
    },

    6: async (args) => {
      // READ: downloads the file on first read, then serves the overlay copy
      let node: Node | undefined;
      try {
        node = this.nodeOf(args);
        const offset = args.u64();
        const count = Math.min(args.u32(), MAX_IO);
        if (node.kind !== "file") throw new NfsStatus(NFS3ERR_ISDIR);
        const path = await this.co.materialize(node);
        const fh = await open(path, "r");
        try {
          const size = (await fh.stat()).size;
          const buf = Buffer.alloc(offset >= BigInt(size) ? 0 : Math.min(count, size - Number(offset)));
          const { bytesRead } = await fh.read(buf, 0, buf.length, Number(offset));
          const w = new XdrWriter().u32(NFS3_OK);
          this.postOpAttr(w, node);
          w.u32(bytesRead).bool(Number(offset) + bytesRead >= size).opaque(buf.subarray(0, bytesRead));
          return w.toBuffer();
        } finally {
          await fh.close();
        }
      } catch (e) {
        if (e instanceof RangeError) throw e;
        const w = new XdrWriter().u32(statusOf(e));
        this.postOpAttr(w, node);
        return w.toBuffer();
      }
    },

    16: (args) => this.readdir(args, false), // READDIR
    17: (args) => this.readdir(args, true), // READDIRPLUS

    18: (args) => {
      // FSSTAT: a virtual tree has no real capacity; report large, mostly free numbers
      let node: Node | undefined;
      return this.reply(
        () => {
          node = this.nodeOf(args);
          return (w) => {
            this.postOpAttr(w, node);
            const big = 1n << 40n;
            w.u64(big).u64(0).u64(0).u64(1n << 20n).u64(0).u64(0).u32(0);
          };
        },
        (w) => this.postOpAttr(w, node),
      );
    },

    19: (args) => {
      // FSINFO: transfer sizes and properties (homogeneous, times settable)
      let node: Node | undefined;
      return this.reply(
        () => {
          node = this.nodeOf(args);
          return (w) => {
            this.postOpAttr(w, node);
            w.u32(MAX_IO).u32(MAX_IO).u32(4096); // rtmax, rtpref, rtmult
            w.u32(MAX_IO).u32(MAX_IO).u32(4096); // wtmax, wtpref, wtmult
            w.u32(64 * 1024); // dtpref
            w.u64((1n << 63n) - 1n); // maxfilesize
            w.u32(0).u32(1_000_000); // time_delta: 1 ms
            w.u32(0x08 | 0x10); // FSF3_HOMOGENEOUS | FSF3_CANSETTIME
          };
        },
        (w) => this.postOpAttr(w, node),
      );
    },

    20: (args) => {
      // PATHCONF: case-sensitive and case-preserving, like a Git tree
      let node: Node | undefined;
      return this.reply(
        () => {
          node = this.nodeOf(args);
          return (w) => {
            this.postOpAttr(w, node);
            w.u32(1).u32(255).bool(true).bool(true).bool(false).bool(true);
          };
        },
        (w) => this.postOpAttr(w, node),
      );
    },
  };

  /**
   * READDIR and READDIRPLUS. Cookies are positions: 1 is ".", 2 is "..", 3+ index the children.
   * The cookie verifier is the directory's mtime, so a client resuming a listing after a change
   * restarts it (a stale verifier answers NFS3ERR_BAD_COOKIE).
   */
  private readdir(args: XdrReader, plus: boolean): Buffer {
    let dir: Node | undefined;
    return this.reply(
      () => {
        dir = this.nodeOf(args);
        const cookie = Number(args.u64());
        const verf = args.fixed(8);
        if (plus) args.u32(); // dircount: only maxcount limits the reply here
        const maxcount = args.u32();
        if (dir.kind !== "dir") throw new NfsStatus(NFS3ERR_NOTDIR);
        const d = dir;
        const ownVerf = this.cookieVerf(d);
        if (cookie !== 0 && !verf.equals(ownVerf)) throw new NfsStatus(10003); // NFS3ERR_BAD_COOKIE

        const entries: [string, Node][] = [
          [".", d],
          ["..", this.parentOf(d)],
          ...[...d.children].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ];
        const body = new XdrWriter();
        let size = 200; // reply header, dir attributes, verifier and eof, rounded up
        let i = cookie;
        for (; i < entries.length; i++) {
          const [name, node] = entries[i]!;
          const entry = new XdrWriter().bool(true).u64(node.id).string(name).u64(i + 1);
          if (plus) {
            this.postOpAttr(entry, node);
            entry.bool(true).opaque(this.fh(node));
          }
          const bytes = entry.toBuffer();
          if (size + bytes.length > maxcount) break;
          size += bytes.length;
          body.fixed(bytes);
        }
        if (i === cookie && i < entries.length) throw new NfsStatus(NFS3ERR_TOOSMALL);
        return (w) => {
          this.postOpAttr(w, d);
          w.fixed(ownVerf).fixed(body.toBuffer()).bool(false).bool(i >= entries.length);
        };
      },
      (w) => this.postOpAttr(w, dir),
    );
  }

  // ---- helpers ----

  /** Runs a procedure: `ok` returns a writer for the success body, `fail` writes the failure body. */
  private reply(ok: () => (w: XdrWriter) => void, fail?: (w: XdrWriter) => void): Buffer {
    const w = new XdrWriter();
    try {
      const body = ok();
      w.u32(NFS3_OK);
      body(w);
    } catch (e) {
      if (e instanceof RangeError) throw e; // malformed arguments: GARBAGE_ARGS from the RPC layer
      const failed = new XdrWriter().u32(statusOf(e));
      fail?.(failed);
      return failed.toBuffer();
    }
    return w.toBuffer();
  }

  private fh(node: Node): Buffer {
    const b = Buffer.alloc(FH_SIZE);
    b.writeBigUInt64BE(BigInt(node.id));
    return b;
  }

  /** Reads a file handle argument and resolves it to a node. */
  private nodeOf(args: XdrReader): Node {
    const fh = args.opaque(64);
    if (fh.length !== FH_SIZE) throw new NfsStatus(NFS3ERR_BADHANDLE);
    const id = Number(fh.readBigUInt64BE());
    const node = this.lookupId(id);
    if (!node) throw new NfsStatus(NFS3ERR_STALE);
    return node;
  }

  private lookupId(id: number): Node | undefined {
    if (id === this.co.root.id) return this.co.root;
    if (!this.index.has(id)) this.rebuildIndex();
    return this.index.get(id)?.node;
  }

  /** Children of directories are replaced by pulls and renames, so the index is rebuilt on a miss. */
  private rebuildIndex() {
    this.index.clear();
    const walk = (dir: DirNode) => {
      for (const node of dir.children.values()) {
        this.index.set(node.id, { node, parent: dir });
        if (node.kind === "dir") walk(node);
      }
    };
    walk(this.co.root);
  }

  private parentOf(dir: DirNode): DirNode {
    if (dir === this.co.root) return dir;
    let entry = this.index.get(dir.id);
    if (!entry || ![...entry.parent.children.values()].includes(dir)) {
      this.rebuildIndex();
      entry = this.index.get(dir.id);
    }
    return entry?.parent ?? this.co.root;
  }

  private child(dir: DirNode, name: string): Node {
    if (name === ".") return dir;
    if (name === "..") return this.parentOf(dir);
    const child = dir.children.get(name);
    if (!child) throw new NfsStatus(NFS3ERR_NOENT);
    this.index.set(child.id, { node: child, parent: dir });
    return child;
  }

  private cookieVerf(dir: DirNode): Buffer {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(dir.mtime.getTime()));
    return b;
  }

  /** Size and mtime as a client should see them: the overlay copy wins once the file is downloaded. */
  private sizeAndTime(node: Node): { size: number; mtime: Date } {
    if (node.kind === "dir") return { size: 4096, mtime: node.mtime };
    if (!node.materialized) return { size: node.size, mtime: node.mtime };
    const st = statSync(this.co.overlayPath(node));
    return { size: st.size, mtime: st.mtime };
  }

  private fattr(w: XdrWriter, node: Node) {
    const { size, mtime } = this.sizeAndTime(node);
    const ms = mtime.getTime();
    const sec = Math.floor(ms / 1000);
    const nsec = (ms % 1000) * 1_000_000;
    w.u32(node.kind === "dir" ? NF3DIR : NF3REG);
    w.u32(node.mode & 0o7777);
    w.u32(node.kind === "dir" ? 2 : 1); // nlink
    w.u32(this.uid).u32(this.gid);
    w.u64(size).u64(Math.ceil(size / 4096) * 4096); // size, used
    w.u32(0).u32(0); // rdev
    w.u64(1); // fsid
    w.u64(node.id); // fileid
    for (let i = 0; i < 3; i++) w.u32(sec).u32(nsec); // atime, mtime, ctime
  }

  private postOpAttr(w: XdrWriter, node: Node | undefined) {
    if (!node) {
      w.bool(false);
      return;
    }
    w.bool(true);
    this.fattr(w, node);
  }
}
