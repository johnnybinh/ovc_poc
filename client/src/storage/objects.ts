import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { dirname, join } from "node:path";
import { EMPTY_HASH, isHash, sha256 } from "../core/hash.ts";
import type { Entry } from "../core/merkle.ts";

export type Person = { name: string; email: string };
export type FileChangeStatus = "A" | "M" | "D" | "R";
export type FileChange = {
  path: string;
  status: FileChangeStatus;
  oldHash: string | null;
  newHash: string | null;
  mode: number | null;
  /** previous path, for status "R" */
  oldPath?: string;
};

/** A changeset as stored (version 2). Its hash is sha256 of its JSON. */
export type ChangesetV2 = {
  type: "changeset";
  version: 2;
  treeHash: string;
  parents: string[];
  author: Person;
  authorDate: number;
  committer: Person;
  commitDate: number;
  message: string;
  fileChanges: FileChange[];
};

/** The original commit format, still readable. */
export type CommitV1 = {
  type: "commit";
  treeHash: string;
  parent: string | null; // the first parent
  parents?: string[]; // only on merge commits made before v2; new merges are v2 changesets
  message: string;
  author: string;
  timestamp: number;
};

/**
 * What readers see: a v2 changeset, with v1 commits converted on read (`fileChanges` is null for
 * them, since v1 never recorded it). The stored bytes are never rewritten, so hashes stay valid.
 */
export type Commit = Omit<ChangesetV2, "fileChanges"> & { fileChanges: FileChange[] | null };

/** Parses "Name <email>" (git style); anything else becomes the name. */
export function parsePerson(s: string): Person {
  const m = /^\s*(.*?)\s*<([^>]*)>\s*$/.exec(s);
  return m ? { name: m[1] || m[2]!, email: m[2]! } : { name: s.trim() || "Unknown", email: "" };
}

export const formatPerson = (p: Person) => (p.email ? `${p.name} <${p.email}>` : p.name);

/** Converts a stored commit object (v1 or v2) to the reader shape. */
export function normalizeCommit(obj: CommitV1 | ChangesetV2): Commit {
  if (obj.type === "changeset") {
    if (obj.version !== 2) throw new Error(`unsupported changeset version: ${obj.version}`);
    return obj;
  }
  const author = parsePerson(obj.author);
  return {
    type: "changeset",
    version: 2,
    treeHash: obj.treeHash,
    // v1 merge commits made by the first ovc merge stored both parents in `parents`
    parents: parentsOf(obj),
    author,
    authorDate: obj.timestamp,
    committer: author,
    commitDate: obj.timestamp,
    message: obj.message,
    fileChanges: null,
  };
}

/** Parents of a stored commit object of either version, without converting the rest. */
export const parentsOf = (obj: { parent?: string | null; parents?: string[] }) =>
  obj.parents ?? (obj.parent ? [obj.parent] : []);

export const objPath = (ovc: string, hash: string) => {
  if (!isHash(hash)) throw new Error(`invalid object hash: ${hash}`);
  return join(ovc, "objects", hash.slice(0, 2), hash.slice(2));
};

/**
 * Reads a blob from a repository's local object store, or null. Lets a mount's BlobStore skip the
 * network for content committed from it. node:fs and node:zlib: the daemon runs under Node, not Bun.
 */
export const localBlobs = (ovc: string) => async (blobId: string) => {
  const path = objPath(ovc, blobId);
  if (!existsSync(path)) return null;
  // raw: Bun.deflateSync writes a headerless stream, so inflateSync would reject it
  return new Uint8Array(inflateRawSync(new Uint8Array(readFileSync(path))));
};

/** Writes via a temp file + rename, so a crash never leaves a half-written file. */
export async function writeAtomic(path: string, data: string | Uint8Array<ArrayBuffer>) {
  const tmp = `${path}.tmp-${process.pid}-${Math.random()}`;
  await Bun.write(tmp, data);
  await rename(tmp, path);
}

export async function hasObject(ovc: string, hash: string): Promise<boolean> {
  return Bun.file(objPath(ovc, hash)).exists();
}

/** Reads the stored (deflated) bytes of an object. */
export async function readCompressed(ovc: string, hash: string): Promise<Uint8Array<ArrayBuffer>> {
  const file = Bun.file(objPath(ovc, hash));
  if (!(await file.exists())) throw new Error(`object not found: ${hash}`);
  return file.bytes();
}

/** Stores already-deflated bytes under `hash`. Content-addressed, so existing objects are skipped. */
export async function writeCompressed(ovc: string, hash: string, compressedBytes: Uint8Array<ArrayBuffer>) {
  const path = objPath(ovc, hash);
  if (await Bun.file(path).exists()) return;
  await mkdir(dirname(path), { recursive: true });
  await writeAtomic(path, compressedBytes);
}

/** Deflates and stores `bytes` under `hash`. */
export async function writeRaw(ovc: string, hash: string, bytes: Uint8Array<ArrayBuffer>) {
  if (await hasObject(ovc, hash)) return;
  await writeCompressed(ovc, hash, Bun.deflateSync(bytes));
}

export async function readRaw(ovc: string, hash: string): Promise<Uint8Array> {
  return Bun.inflateSync(await readCompressed(ovc, hash));
}

export const writeBlob = writeRaw;
// the object under EMPTY_HASH may be the empty tree, so never read it as a file
export const readBlob = async (ovc: string, hash: string) => (hash === EMPTY_HASH ? new Uint8Array() : readRaw(ovc, hash));

const writeJson = (ovc: string, hash: string, value: unknown) =>
  writeRaw(ovc, hash, new TextEncoder().encode(JSON.stringify(value)));

async function readTyped<T>(ovc: string, hash: string, type: string): Promise<T> {
  const obj = JSON.parse(new TextDecoder().decode(await readRaw(ovc, hash)));
  if (obj.type !== type) throw new Error(`not a ${type}: ${hash}`);
  return obj;
}

export const writeTree = (ovc: string, hash: string, entries: Entry[]) =>
  writeJson(ovc, hash, { type: "tree", entries });

export async function readTree(ovc: string, hash: string): Promise<Entry[]> {
  if (hash === EMPTY_HASH) return []; // the object stored under it may be the empty file
  return (await readTyped<{ entries: Entry[] }>(ovc, hash, "tree")).entries;
}

export async function writeCommit(ovc: string, commit: ChangesetV2 | CommitV1): Promise<string> {
  const json = JSON.stringify(commit);
  const hash = sha256(json);
  await writeRaw(ovc, hash, new TextEncoder().encode(json));
  return hash;
}

export async function readCommit(ovc: string, hash: string): Promise<Commit> {
  const obj = JSON.parse(new TextDecoder().decode(await readRaw(ovc, hash)));
  if (obj.type !== "commit" && obj.type !== "changeset") throw new Error(`not a commit: ${hash}`);
  return normalizeCommit(obj);
}
