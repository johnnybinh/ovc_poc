import { createHash } from "crypto";
import { homedir } from "os";
import { join, sep } from "path";
import { PIPE_PATH } from "../channels/windows.ts";
import type { MountFile } from "./checkout.ts";
import type { TreeEntry } from "./remote-client.ts";
import type { Update } from "./update.ts";

// Running from source (ovc-dev: bun src/cli/cli.ts, node src/daemon.ts) keeps its own state in ~/.ovc-dev, so it
// never shares a daemon or mounts with an installed release, which uses ~/.ovc. OVC_HOME overrides both.
// A release is bundled into .js (daemon) or a compiled binary (CLI), so its module URL doesn't end in .ts.
export const FROM_SOURCE = import.meta.url.endsWith(".ts");
export const RELEASE_DIR = join(homedir(), ".ovc");
export const OVC_DIR = process.env.OVC_HOME || (FROM_SOURCE ? join(homedir(), ".ovc-dev") : RELEASE_DIR);
// Windows has no unix sockets for Node/Bun to share, so the daemon listens on a named pipe there. Pipe names are
// machine-wide: any folder but the release default gets its own pipe, so two daemons never answer for each other.
const pipePath = () =>
  OVC_DIR.toLowerCase() === RELEASE_DIR.toLowerCase()
    ? PIPE_PATH
    : `${PIPE_PATH}-${createHash("sha256").update(OVC_DIR.toLowerCase()).digest("hex").slice(0, 8)}`;
export const SOCK_PATH = process.platform === "win32" ? pipePath() : join(OVC_DIR, "daemon.sock");
export const PID_PATH = join(OVC_DIR, "daemon.pid");
export const CACHE_DIR = join(OVC_DIR, "cache");

/** Repository metadata (HEAD, refs, index, commits, trees) of a mount. Kept outside the mount. */
export const repoDir = (mountpoint: string) =>
  join(OVC_DIR, "repos", createHash("sha256").update(mountpoint).digest("hex").slice(0, 16));

/** A mount's saved tree and local edits (tree.json plus overlay copies). */
export const overlayDir = (mountpoint: string) =>
  join(CACHE_DIR, "overlay", createHash("sha256").update(mountpoint).digest("hex").slice(0, 16));

/**
 * An existing mount that `mountpoint` is inside of or would cover, if any. Mounting inside one of its
 * own mounts makes the daemon call into its own FUSE filesystem and hang; covering one hides it.
 */
export const overlappingMount = (mountpoint: string, mounts: string[]) =>
  mounts.find((mp) => mp === mountpoint || mountpoint.startsWith(mp + sep) || mp.startsWith(mountpoint + sep));

export type Request =
  // entries: the commit's files, used only when the mountpoint has no saved tree yet
  | { cmd: "mount"; remote: string; mountpoint: string; entries?: TreeEntry[] }
  | { cmd: "files"; mountpoint: string }
  | { cmd: "update"; mountpoint: string; update: Update }
  // committed: a file's content is now in the local object store, so its overlay copy is redundant
  | { cmd: "committed"; mountpoint: string; files: { repoPath: string; hash: string }[] }
  | { cmd: "unmount"; mountpoint: string }
  | { cmd: "status" }
  | { cmd: "shutdown" };

export type Response =
  | { ok: true; mounts?: { remote: string; mountpoint: string }[]; files?: MountFile[] }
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
      } catch {
        // daemons from before unknown commands got an error reply send back "undefined"
        reject(new Error(`daemon sent an unexpected reply to '${req.cmd}'; it may be outdated, run ovc daemon restart`));
      }
    });
    socket.on("error", reject);
  });
}
