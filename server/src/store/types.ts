import type { Commit } from "../../../client/src/storage/objects.ts";

/**
 * Storage of one repository on the server: content-addressed objects plus branch refs.
 * `fs` keeps them in an ovc folder on disk (local dev, tests); `cloud` keeps objects in S3/MinIO
 * and refs + changeset metadata in MongoDB, so any number of api pods can serve the same repo.
 */
export interface RepoStore {
  /** The hashes in `hashes` that are not stored. */
  missing(hashes: string[]): Promise<string[]>;
  has(hash: string): Promise<boolean>;
  /** Stored (deflated) bytes, or null. */
  getCompressed(hash: string): Promise<Uint8Array | null>;
  /** Uncompressed bytes, or null. */
  getRaw(hash: string): Promise<Uint8Array | null>;
  /** Stores deflated bytes. The caller has already checked them against `hash`. */
  putCompressed(hash: string, compressed: Uint8Array): Promise<void>;

  getRef(branch: string): Promise<string | null>;
  listRefs(): Promise<Map<string, string>>;
  /**
   * Atomically moves `branch` from `expected` (null = must not exist) to `next`.
   * False when the branch was not at `expected`: someone else pushed first.
   */
  casRef(branch: string, expected: string | null, next: string): Promise<boolean>;
  /** Branch the repo's history is shown from by default. */
  defaultBranch(): Promise<string | null>;

  /** True when a changeset was already validated and recorded (lets push validation stop early). */
  isKnownCommit?(hash: string): Promise<boolean>;
  /** Called after a ref moved, with the changesets that became reachable (newest first). */
  recordPush?(push: { branch: string; from: string | null; to: string; changesets: [string, Commit][] }): Promise<void>;
}

export interface StoreProvider {
  readonly kind: "fs" | "cloud";
  /** The store for repository `key` (`owner/repo`, or `default` for the legacy `/api/*` routes). */
  open(key: string): Promise<RepoStore>;
  /** Removes every object, ref and changeset stored for `key`. Used after a repository is deleted. */
  destroy?(key: string): Promise<void>;
  close?(): Promise<void>;
}
