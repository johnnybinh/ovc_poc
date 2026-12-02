import { createHash } from "crypto";
import { homedir } from "os";
import { join } from "path";
import { PIPE_PATH } from "../channels/windows.ts";
import type { MountFile } from "./checkout.ts";
import type { TreeEntry } from "./remote-client.ts";
import type { Update } from "./update.ts";

export const OVC_DIR = join(homedir(), ".ovc");
// Windows has no unix sockets for Node/Bun to share, so the daemon listens on a named pipe there
export const SOCK_PATH = process.platform === "win32" ? PIPE_PATH : join(OVC_DIR, "daemon.sock");
export const PID_PATH = join(OVC_DIR, "daemon.pid");
export const CACHE_DIR = join(OVC_DIR, "cache");

/** Repository metadata (HEAD, refs, index, commits, trees) of a mount. Kept outside the mount. */
export const repoDir = (mountpoint: string) =>
  join(OVC_DIR, "repos", createHash("sha256").update(mountpoint).digest("hex").slice(0, 16));

export type Request =
  // entries: the commit's files, used only when the mountpoint has no saved tree yet
  | { cmd: "mount"; remote: string; mountpoint: string; entries?: TreeEntry[] }
  | { cmd: "files"; mountpoint: string }
  | { cmd: "update"; mountpoint: string; update: Update }
  // committed: a file's content is now in the local object store, so its overlay copy is redundant
  | { cmd: "committed"; mountpoint: string; files: { repoPath: string; hash: string }[] }
  | { cmd: "unmount"; mountpoint: string }
  | { cmd: "status" }
  // server traffic of push/pull: the daemon talks HTTP, the CLI only plans and applies the result
  | { cmd: "push"; ovc: string; commit: string | null; remote: string; branch: string }
  | { cmd: "fetch"; ovc: string; remote: string; branch: string }
  | { cmd: "blobs"; ovc: string; remote: string; hashes: string[] }
  | { cmd: "shutdown" };

export type Response =
  | { ok: true; mounts?: { remote: string; mountpoint: string }[]; files?: MountFile[]; result?: unknown }
  | { ok: false; error: string };

/** Sends one JSON request over the daemon socket (a named pipe on Windows) and resolves with the single JSON response line. */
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
