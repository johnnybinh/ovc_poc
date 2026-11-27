import { createServer } from "net";
import { mkdirSync, existsSync, unlinkSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import Fuse from "@cocalc/fuse-native";
import { OVC_DIR, SOCK_PATH, PID_PATH, CACHE_DIR } from "./ipc.ts";
import type { Request, Response } from "./ipc.ts";
import { fetchTree } from "./remote-client.ts";
import { Vfs } from "./vfs.ts";

mkdirSync(OVC_DIR, { recursive: true });
mkdirSync(CACHE_DIR, { recursive: true });

interface Mount {
  remote: string;
  mountpoint: string;
  fuse: Fuse;
}

const mounts = new Map<string, Mount>(); // key: mountpoint

function cacheDirFor(remote: string): string {
  const hash = createHash("sha256").update(remote).digest("hex").slice(0, 16);
  return join(CACHE_DIR, hash);
}

async function handleMount(remote: string, mountpoint: string): Promise<Response> {
  if (mounts.has(mountpoint)) return { ok: false, error: `already mounted: ${mountpoint}` };
  mkdirSync(mountpoint, { recursive: true });

  const cacheDir = cacheDirFor(remote);
  mkdirSync(cacheDir, { recursive: true });
  const vfs = new Vfs(remote, cacheDir);

  try {
    vfs.loadTree(await fetchTree(remote));
  } catch (e) {
    return { ok: false, error: `failed to fetch tree: ${(e as Error).message}` };
  }

  const fuse = new Fuse(mountpoint, vfs.ops, { force: true, mkdir: true });
  return new Promise((resolve) => {
    fuse.mount((err) => {
      if (err) return resolve({ ok: false, error: String(err) });
      mounts.set(mountpoint, { remote, mountpoint, fuse });
      resolve({ ok: true });
    });
  });
}

async function handleUnmount(mountpoint: string): Promise<Response> {
  const mount = mounts.get(mountpoint);
  if (!mount) return { ok: false, error: `not mounted: ${mountpoint}` };
  return new Promise((resolve) => {
    mount.fuse.unmount((err) => {
      if (err) return resolve({ ok: false, error: String(err) });
      mounts.delete(mountpoint);
      resolve({ ok: true });
    });
  });
}

async function handle(req: Request): Promise<Response> {
  switch (req.cmd) {
    case "mount":
      return handleMount(req.remote, req.mountpoint);
    case "unmount":
      return handleUnmount(req.mountpoint);
    case "status":
      return { ok: true, mounts: [...mounts.values()].map(({ remote, mountpoint }) => ({ remote, mountpoint })) };
    case "shutdown":
      setTimeout(async () => {
        for (const mp of [...mounts.keys()]) await handleUnmount(mp);
        try {
          unlinkSync(SOCK_PATH);
          unlinkSync(PID_PATH);
        } catch {
          // already gone
        }
        process.exit(0);
      }, 50);
      return { ok: true };
  }
}

if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH);

const server = createServer((socket) => {
  let buf = "";
  socket.on("data", async (chunk) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\n");
    if (nl === -1) return;
    const line = buf.slice(0, nl);
    let res: Response;
    try {
      res = await handle(JSON.parse(line));
    } catch (e) {
      res = { ok: false, error: (e as Error).message };
    }
    socket.end(JSON.stringify(res) + "\n");
  });
});

server.listen(SOCK_PATH, () => {
  writeFileSync(PID_PATH, String(process.pid));
  console.log(`ovc daemon listening on ${SOCK_PATH}`);
});
