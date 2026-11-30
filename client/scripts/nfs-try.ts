// Manual test of the NFS channel on macOS: serves a small fake repository and mounts it.
//   node scripts/nfs-try.ts [mountpoint]     (default: ~/ovc-nfs-try)
// Then try `ls -la`, `cat hello.txt`, `cat docs/readme.md` in another terminal. Ctrl+C unmounts.

import { mkdirSync, mkdtempSync } from "fs";
import { createServer } from "http";
import { createHash } from "crypto";
import { homedir, tmpdir } from "os";
import { join } from "path";
import type { AddressInfo } from "net";
import { BlobStore } from "../src/core/store.ts";
import { Checkout } from "../src/core/checkout.ts";
import { mountNfs } from "../src/channels/nfs/index.ts";

const files: Record<string, string> = {
  "hello.txt": "hello from ovc over NFS\n",
  "docs/readme.md": "# readme\n\nServed lazily: this blob downloads on first read.\n",
  "src/main.ts": 'console.log("hi");\n',
};
const blobs = new Map<string, string>();
for (const content of Object.values(files)) blobs.set(createHash("sha256").update(content).digest("hex"), content);

// fake remote: answers any request whose URL ends in a known blob hash
const remote = createServer((req, res) => {
  const hash = req.url?.split("/").pop() ?? "";
  const content = blobs.get(hash);
  console.log(`remote: ${content ? "serve" : "miss"} ${req.url}`);
  res.writeHead(content ? 200 : 404).end(content ?? "");
});
await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
const remoteUrl = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;

const mountpoint = process.argv[2] ?? join(homedir(), "ovc-nfs-try");
mkdirSync(mountpoint, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "ovc-nfs-try-"));
const co = new Checkout(new BlobStore(remoteUrl, join(dir, "blobs")), join(dir, "overlay"), mountpoint);
co.loadTree(
  Object.entries(files).map(([path, content]) => ({
    path,
    blobId: createHash("sha256").update(content).digest("hex"),
    size: Buffer.byteLength(content),
    mode: 0o100644,
  })),
);

const mount = await mountNfs(co, mountpoint);
console.log(`mounted ${mountpoint} (NFS port ${mount.port}). Ctrl+C to unmount.`);

let stopping = false;
process.on("SIGINT", async () => {
  if (stopping) return;
  stopping = true;
  await mount.unmount().catch((e) => console.error("unmount failed:", e.message));
  remote.close();
  console.log("unmounted");
  process.exit(0);
});
