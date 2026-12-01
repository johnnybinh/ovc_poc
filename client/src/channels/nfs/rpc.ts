import { createServer, type Server, type Socket } from "net";
import { XdrReader, XdrWriter } from "./xdr.ts";

// ONC RPC v2 over TCP (RFC 5531). Each message is sent as record fragments: a 4-byte header whose
// top bit marks the last fragment and whose low 31 bits give the fragment length.

const CALL = 0;
const REPLY = 1;
const MSG_ACCEPTED = 0;
const MSG_DENIED = 1;
const RPC_MISMATCH = 0;
const AUTH_NONE = 0;
const MAX_RECORD = 4 * 1024 * 1024; // larger than any READ/WRITE we advertise in FSINFO

// a plain object, not an enum: the daemon runs under Node's type stripping, which rejects enums
export const AcceptStat = {
  SUCCESS: 0,
  PROG_UNAVAIL: 1,
  PROG_MISMATCH: 2,
  PROC_UNAVAIL: 3,
  GARBAGE_ARGS: 4,
  SYSTEM_ERR: 5,
} as const;
export type AcceptStat = (typeof AcceptStat)[keyof typeof AcceptStat];

export interface RpcCall {
  prog: number;
  vers: number;
  proc: number;
  args: XdrReader;
}

/** What a handler returns: result bytes on success, or an accept_stat error (with version range for mismatch). */
export type RpcResult = Buffer | { error: AcceptStat; low?: number; high?: number };

export type RpcHandler = (call: RpcCall) => Promise<RpcResult>;

function encodeReply(xid: number, result: RpcResult): Buffer {
  const w = new XdrWriter().u32(xid).u32(REPLY).u32(MSG_ACCEPTED).u32(AUTH_NONE).u32(0);
  if (Buffer.isBuffer(result)) return Buffer.concat([w.u32(AcceptStat.SUCCESS).toBuffer(), result]);
  w.u32(result.error);
  if (result.error === AcceptStat.PROG_MISMATCH) w.u32(result.low ?? 0).u32(result.high ?? 0);
  return w.toBuffer();
}

function frame(msg: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE((0x80000000 | msg.length) >>> 0);
  return Buffer.concat([header, msg]);
}

/** Decodes one call and runs the handler. Returns undefined for messages that get no reply. */
async function dispatch(msg: Buffer, handler: RpcHandler): Promise<Buffer | undefined> {
  const r = new XdrReader(msg);
  const xid = r.u32();
  if (r.u32() !== CALL) return undefined;
  if (r.u32() !== 2) {
    // RPC version mismatch: MSG_DENIED / RPC_MISMATCH, supported range 2..2
    return new XdrWriter().u32(xid).u32(REPLY).u32(MSG_DENIED).u32(RPC_MISMATCH).u32(2).u32(2).toBuffer();
  }
  const prog = r.u32();
  const vers = r.u32();
  const proc = r.u32();
  r.u32(); // credential flavor; AUTH_SYS fields aren't checked, the mount belongs to the daemon's user
  r.opaque(400);
  r.u32(); // verifier flavor
  r.opaque(400);
  let result: RpcResult;
  try {
    result = await handler({ prog, vers, proc, args: r });
  } catch (e) {
    result = { error: e instanceof RangeError ? AcceptStat.GARBAGE_ARGS : AcceptStat.SYSTEM_ERR };
    if (!(e instanceof RangeError)) console.error("nfs: handler failed", e);
  }
  return encodeReply(xid, result);
}

function serveSocket(socket: Socket, handler: RpcHandler) {
  let pending = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentsSize = 0;
  socket.on("data", (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 4) {
      const header = pending.readUInt32BE(0);
      const len = header & 0x7fffffff;
      if (fragmentsSize + len > MAX_RECORD) return socket.destroy();
      if (pending.length < 4 + len) break;
      fragments.push(pending.subarray(4, 4 + len));
      fragmentsSize += len;
      pending = pending.subarray(4 + len);
      if (header & 0x80000000) {
        const msg = Buffer.concat(fragments);
        fragments = [];
        fragmentsSize = 0;
        // replies may go out of order; the client matches them by xid
        dispatch(msg, handler).then(
          (reply) => {
            if (reply && !socket.destroyed) socket.write(frame(reply));
          },
          () => socket.destroy(),
        );
      }
    }
  });
  socket.on("error", () => socket.destroy());
}

/** Starts an RPC server on 127.0.0.1. Pass port 0 to let the OS pick one. */
export function listenRpc(handler: RpcHandler, port = 0): Promise<Server> {
  const server = createServer((socket) => serveSocket(socket, handler));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
