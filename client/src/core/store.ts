import { existsSync, mkdirSync, renameSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { EMPTY_HASH } from "./hash.ts";
import { fetchBlob } from "./remote-client.ts";

/** Reads a blob already committed locally, or null. Lets the cache skip the network for those. */
export type LocalBlobs = (blobId: string) => Promise<Uint8Array | null>;

/** Local cache of remote blobs, keyed by blob ID. Content is never modified here. */
export class BlobStore {
  remote: string;
  dir: string;
  private inflight = new Map<string, Promise<string>>();
  private local?: LocalBlobs;

  constructor(remote: string, dir: string, local?: LocalBlobs) {
    this.remote = remote;
    this.dir = dir;
    this.local = local;
    mkdirSync(dir, { recursive: true });
  }

  private pathOf(blobId: string): string {
    return join(this.dir, createHash("sha256").update(blobId).digest("hex"));
  }

  /** The blob's local path if it's already cached, else null. Synchronous, for callers that can't await. */
  cachedPath(blobId: string): string | null {
    const path = this.pathOf(blobId);
    return existsSync(path) ? path : null;
  }

  /** Returns a local path holding the blob, from the committed objects or the remote on first use. */
  fetch(blobId: string): Promise<string> {
    const cached = this.cachedPath(blobId);
    if (cached) return Promise.resolve(cached);
    const path = this.pathOf(blobId);
    let pending = this.inflight.get(path);
    if (!pending) {
      pending = this.read(blobId)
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

  /** A blob already in the local object store, else from the remote. Both are hash-checked above. */
  private async read(blobId: string): Promise<Uint8Array> {
    if (blobId === EMPTY_HASH) return new Uint8Array(); // the server may hold the empty tree under it
    const committed = await this.local?.(blobId);
    if (committed) return new Uint8Array(committed);
    return new Uint8Array(await fetchBlob(this.remote, blobId));
  }
}
