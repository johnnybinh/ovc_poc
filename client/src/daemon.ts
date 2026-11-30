import { createServer } from "net";
import { mkdirSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import Fuse from "@cocalc/fuse-native";
import { OVC_DIR, SOCK_PATH, PID_PATH, CACHE_DIR, repoDir } from "./core/ipc.ts";
import { inflateRawSync } from "zlib";
import { objPath } from "./storage/objects.ts";
import type { Request, Response } from "./core/ipc.ts";
import type { TreeEntry } from "./core/remote-client.ts";
import { BlobStore } from "./core/store.ts";
import { Checkout } from "./core/checkout.ts";
import { fuseOps } from "./channels/fuse.ts";
import { macosOps, macosMountOptions } from "./channels/macos.ts";
import { mountNfs, type NfsMount } from "./channels/nfs/index.ts";

mkdirSync(OVC_DIR, { recursive: true });
mkdirSync(CACHE_DIR, { recursive: true });

interface Mount {
  remote: string;
  mountpoint: string;
  fuse?: Fuse;
  nfs?: NfsMount;
  checkout: Checkout;
}

const mounts = new Map<string, Mount>(); // key: mountpoint
const MOUNT_TIMEOUT_MS = 15_000;

// Mounts to bring back when the daemon starts. Shutdown leaves it alone; only `ovc rm` removes an entry.
const MOUNTS_PATH = join(OVC_DIR, "mounts.json");
function saveMounts() {
  writeFileSync(MOUNTS_PATH, JSON.stringify([...mounts.values()].map(({ remote, mountpoint }) => ({ remote, mountpoint }))));
}

function hashOf(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

async function handleMount(remote: string, mountpoint: string, entries?: TreeEntry[]): Promise<Response> {
  if (mounts.has(mountpoint)) return { ok: false, error: `already mounted: ${mountpoint}` };
  mkdirSync(mountpoint, { recursive: true });

  // Blobs are shared by every mount of a remote; overlays (local edits) are per mount.
  // Blobs already committed from this mountpoint come off disk instead of over the network.
  // Read with node:fs and node:zlib: this process runs under Node, so Bun.* is unavailable here.
  const ovc = repoDir(mountpoint);
  const store = new BlobStore(remote, join(CACHE_DIR, "blobs", hashOf(remote)), async (blobId) => {
    const path = objPath(ovc, blobId);
    if (!existsSync(path)) return null;
    // raw: Bun.deflateSync writes a headerless stream, so inflateSync would reject it
    return new Uint8Array(inflateRawSync(new Uint8Array(readFileSync(path))));
  });
  let checkout: Checkout;
  try {
    // restores the saved tree (and local edits) if this mountpoint was mounted before
    checkout = new Checkout(store, join(CACHE_DIR, "overlay", hashOf(mountpoint)), mountpoint);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (!checkout.restored) {
    if (!entries) return { ok: false, error: `no saved tree for ${mountpoint}; run ovc clone` };
    checkout.loadTree(entries);
  }

  // experimental: OVC_CHANNEL=nfs mounts through the built-in NFS client (read-only for now)
  if (process.env.OVC_CHANNEL === "nfs") {
    try {
      const nfs = await mountNfs(checkout, mountpoint);
      mounts.set(mountpoint, { remote, mountpoint, nfs, checkout });
      saveMounts();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  const fuse =
    process.platform === "darwin"
      ? new Fuse(mountpoint, macosOps(checkout), macosMountOptions(mountpoint))
      : new Fuse(mountpoint, fuseOps(checkout), { force: true, mkdir: true });
  return new Promise((resolve) => {
    // fuse-native never calls back when the native mount fails (seen with macFUSE/FSKit),
    // so give up after a while instead of leaving `ovc clone` hanging.
    const timer = setTimeout(
      () => resolve({ ok: false, error: `mount timed out after ${MOUNT_TIMEOUT_MS / 1000}s (see daemon log / macFUSE setup)` }),
      MOUNT_TIMEOUT_MS,
    );
    fuse.mount((err) => {
      clearTimeout(timer);
      if (err) return resolve({ ok: false, error: String(err) });
      mounts.set(mountpoint, { remote, mountpoint, fuse, checkout });
      saveMounts();
      resolve({ ok: true });
    });
  });
}

async function handleUnmount(mountpoint: string, forget = true): Promise<Response> {
  const mount = mounts.get(mountpoint);
  if (!mount) return { ok: false, error: `not mounted: ${mountpoint}` };
  if (mount.nfs) {
    try {
      await mount.nfs.unmount();
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    mounts.delete(mountpoint);
    if (forget) saveMounts();
    return { ok: true };
  }
  const fuse = mount.fuse!;
  return new Promise((resolve) => {
    fuse.unmount((err) => {
      if (err) return resolve({ ok: false, error: String(err) });
      mounts.delete(mountpoint);
      if (forget) saveMounts();
      resolve({ ok: true });
    });
  });
}

async function handle(req: Request): Promise<Response> {
  switch (req.cmd) {
    case "mount":
      return handleMount(req.remote, req.mountpoint, req.entries);
    case "files": {
      const mount = mounts.get(req.mountpoint);
      if (!mount) return { ok: false, error: `not mounted: ${req.mountpoint}` };
      return { ok: true, files: mount.checkout.workingFiles() };
    }
    case "update": {
      const mount = mounts.get(req.mountpoint);
      if (!mount) return { ok: false, error: `not mounted: ${req.mountpoint}` };
      mount.checkout.applyUpdate(req.update);
      return { ok: true };
    }
    case "committed": {
      const mount = mounts.get(req.mountpoint);
      if (!mount) return { ok: false, error: `not mounted: ${req.mountpoint}` };
      mount.checkout.onCommitted(req.files);
      return { ok: true };
    }
    case "unmount":
      return handleUnmount(req.mountpoint);
    case "status":
      return { ok: true, mounts: [...mounts.values()].map(({ remote, mountpoint }) => ({ remote, mountpoint })) };
    case "shutdown":
      setTimeout(shutdown, 50); // after the reply is written
      return { ok: true };
  }
}

async function shutdown() {
  for (const mp of [...mounts.keys()]) await handleUnmount(mp, false);
  try {
    unlinkSync(SOCK_PATH);
    unlinkSync(PID_PATH);
  } catch {
    // already gone
  }
  process.exit(0);
}

// systemd stops the service with SIGTERM; unmount first or the mountpoints stay stuck
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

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

server.listen(SOCK_PATH, async () => {
  writeFileSync(PID_PATH, String(process.pid));
  console.log(`ovc daemon listening on ${SOCK_PATH}`);
  const saved: { remote: string; mountpoint: string }[] = existsSync(MOUNTS_PATH)
    ? JSON.parse(readFileSync(MOUNTS_PATH, "utf8"))
    : [];
  for (const m of saved) {
    const res = await handleMount(m.remote, m.mountpoint);
    if (!res.ok) console.error(`could not remount ${m.mountpoint}: ${res.error}`);
  }
});
