import { homedir } from "os";
import { join } from "path";

export const OVC_DIR = join(homedir(), ".ovc");
export const SOCK_PATH = join(OVC_DIR, "daemon.sock");
export const PID_PATH = join(OVC_DIR, "daemon.pid");
export const CACHE_DIR = join(OVC_DIR, "cache");

export type Request =
  | { cmd: "mount"; remote: string; mountpoint: string }
  | { cmd: "unmount"; mountpoint: string }
  | { cmd: "status" }
  | { cmd: "shutdown" };

export type Response =
  | { ok: true; mounts?: { remote: string; mountpoint: string }[] }
  | { ok: false; error: string };

/** Sends one JSON request over a unix socket and resolves with the single JSON response line. */
export function send(req: Request): Promise<Response> {
  return new Promise((resolve, reject) => {
    const net = require("net");
    const socket = net.createConnection(SOCK_PATH);
    let buf = "";
    socket.on("connect", () => socket.write(JSON.stringify(req) + "\n"));
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      socket.end();
      try {
        resolve(JSON.parse(buf.slice(0, nl)));
      } catch (e) {
        reject(e);
      }
    });
    socket.on("error", reject);
  });
}
