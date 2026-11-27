import { existsSync, mkdirSync, renameSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { fetchBlob } from "./remote-client.ts";

/** Local cache of remote blobs, keyed by blob ID. Content is never modified here. */
export class BlobStore {
  remote: string;
  dir: string;
  private inflight = new Map<string, Promise<string>>();

  constructor(remote: string, dir: string) {
    this.remote = remote;
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  /** Returns a local path holding the blob, fetching it from the remote on first use. */
  fetch(blobId: string): Promise<string> {
    const path = join(this.dir, createHash("sha256").update(blobId).digest("hex"));
    if (existsSync(path)) return Promise.resolve(path);
    let pending = this.inflight.get(path);
    if (!pending) {
      pending = fetchBlob(this.remote, blobId)
        .then((data) => {
          // blob IDs are content hashes, so a server can't hand back different content
          if (createHash("sha256").update(data).digest("hex") !== blobId) {
            throw new Error(`blob ${blobId} does not match its hash`);
          }
          // write then rename so a crash never leaves a half-written blob
          writeFileSync(path + ".tmp", new Uint8Array(data));
          renameSync(path + ".tmp", path);
          return path;
        })
        .finally(() => this.inflight.delete(path));
      this.inflight.set(path, pending);
    }
    return pending;
  }
}
