import { execFile } from "child_process";
import { promisify } from "util";
import type { AddressInfo, Server } from "net";
import type { Checkout } from "../../core/checkout.ts";
import { listenRpc } from "./rpc.ts";
import { Nfs3Server } from "./nfs3.ts";

// NFS loopback channel for macOS: serves the Checkout over NFSv3 on 127.0.0.1 and mounts it with
// the built-in client. No macFUSE and no sudo: a macOS user may mount on a directory they own.
// Read-only for now; writes answer EROFS.

const run = promisify(execFile);

export interface NfsMount {
  port: number;
  unmount(): Promise<void>;
}

/** Starts the server without mounting, for tests that speak the protocol directly. */
export async function startNfsServer(co: Checkout, port = 0): Promise<Server> {
  return listenRpc(new Nfs3Server(co).handle, port);
}

export function mountOptions(port: number): string {
  return [
    "vers=3",
    "tcp",
    `port=${port}`,
    `mountport=${port}`, // MOUNT runs on the same port, so no portmap/rpcbind
    "nolocks", // no lock manager (NLM); lock calls fail with ENOTSUP
    "soft", // fail requests after retries instead of hanging forever if the daemon dies
    "timeo=10",
    "retrans=2",
    "rdonly",
    "nobrowse", // keep it out of Finder's sidebar
    "actimeo=1", // attribute cache of 1s, so pulls show up quickly
  ].join(",");
}

export async function mountNfs(co: Checkout, mountpoint: string): Promise<NfsMount> {
  const server = await startNfsServer(co);
  const port = (server.address() as AddressInfo).port;
  try {
    await run("/sbin/mount_nfs", ["-o", mountOptions(port), "127.0.0.1:/", mountpoint], { timeout: 15_000 });
  } catch (e) {
    server.close();
    const stderr = (e as { stderr?: string }).stderr?.trim();
    throw new Error(`mount_nfs failed${stderr ? `: ${stderr}` : ""}`);
  }
  return {
    port,
    async unmount() {
      try {
        await run("/sbin/umount", [mountpoint], { timeout: 15_000 });
      } catch {
        await run("/sbin/umount", ["-f", mountpoint], { timeout: 15_000 });
      }
      server.close();
    },
  };
}
