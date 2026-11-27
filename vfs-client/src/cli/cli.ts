#!/usr/bin/env bun
import { createCLI, defineCommand } from "@bunli/core";
import { existsSync } from "fs";
import { join, resolve } from "path";
import { send, SOCK_PATH } from "../core/ipc.ts";
import type { Response } from "../core/ipc.ts";

async function ensureDaemon() {
  try {
    await send({ cmd: "status" });
    return;
  } catch {
    // not running, fall through to spawn
  }
  const daemonPath = join(import.meta.dir, "..", "daemon.ts");
  const proc = Bun.spawn(["node", daemonPath], {
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  });
  proc.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (existsSync(SOCK_PATH)) {
      try {
        await send({ cmd: "status" });
        return;
      } catch {
        // socket file exists but not accepting yet
      }
    }
  }
  throw new Error("daemon did not start in time");
}

function report(res: Response) {
  if (res.ok) {
    console.log("ok");
    if (res.mounts) {
      for (const m of res.mounts) console.log(`  ${m.mountpoint}  <-  ${m.remote}`);
    }
  } else {
    console.error("error:", res.error);
    process.exitCode = 1;
  }
}

const clone = defineCommand({
  name: "clone",
  description: "Clone a remote repo as a lazily-pulled virtual filesystem",
  handler: async ({ positional }) => {
    const [remote, mountpoint] = positional;
    if (!remote || !mountpoint) {
      console.error("usage: ovc clone <remote> <mountpoint>");
      process.exitCode = 1;
      return;
    }
    await ensureDaemon();
    report(await send({ cmd: "mount", remote, mountpoint: resolve(mountpoint) }));
  },
});

const rm = defineCommand({
  name: "rm",
  description: "Unmount a previously mounted virtual filesystem",
  handler: async ({ positional }) => {
    const [mountpoint] = positional;
    if (!mountpoint) {
      console.error("usage: ovc rm <mountpoint>");
      process.exitCode = 1;
      return;
    }
    report(await send({ cmd: "unmount", mountpoint: resolve(mountpoint) }));
  },
});

const status = defineCommand({
  name: "status",
  description: "List active mounts",
  handler: async () => {
    report(await send({ cmd: "status" }));
  },
});

const daemon = defineCommand({
  name: "daemon",
  description: "Control the ovc background daemon",
  handler: async ({ positional }) => {
    const sub = positional[0] ?? "status";
    if (!["status", "stop", "restart"].includes(sub)) {
      console.error("usage: ovc daemon [status|stop|restart]");
      process.exitCode = 1;
      return;
    }
    let res: Response;
    try {
      res = await send({ cmd: "status" });
    } catch {
      if (sub === "restart") {
        await ensureDaemon();
        console.log("ok");
      } else {
        console.log("daemon not running");
      }
      return;
    }
    if (sub === "status") {
      console.log("daemon running");
      return report(res);
    }
    report(await send({ cmd: "shutdown" }));
    if (sub === "stop") return;
    // the new daemon remounts what the old one had, from ~/.ovc/mounts.json
    for (let i = 0; i < 50 && existsSync(SOCK_PATH); i++) await new Promise((r) => setTimeout(r, 100));
    await ensureDaemon();
  },
});

const cli = await createCLI({ name: "ovc", version: "0.0.1", description: "Lazy VFS-backed version control POC" });
cli.command(clone);
cli.command(rm);
cli.command(status);
cli.command(daemon);
await cli.run();
