import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { dirname, join } from "node:path";
import { isHash, sha256 } from "../core/hash.ts";
import type { Entry } from "../core/merkle.ts";

export type Commit = {
  type: "commit";
  treeHash: string;
  parent: string | null; // the first parent
  parents?: string[]; // only written for merge commits, so other commits keep their hash
  message: string;
  author: string;
  timestamp: number;
};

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
  await writeFile(tmp, data);
  await rename(tmp, path);
}

export async function hasObject(ovc: string, hash: string): Promise<boolean> {
  return existsSync(objPath(ovc, hash));
}

/** Reads the stored (deflated) bytes of an object. */
export async function readCompressed(ovc: string, hash: string): Promise<Uint8Array<ArrayBuffer>> {
  const path = objPath(ovc, hash);
  if (!existsSync(path)) throw new Error(`object not found: ${hash}`);
  return new Uint8Array(await readFile(path));
}

/** Stores already-deflated bytes under `hash`. Content-addressed, so existing objects are skipped. */
export async function writeCompressed(ovc: string, hash: string, compressedBytes: Uint8Array<ArrayBuffer>) {
  const path = objPath(ovc, hash);
  if (existsSync(path)) return;
  await mkdir(dirname(path), { recursive: true });
  await writeAtomic(path, compressedBytes);
}

/** Deflates and stores `bytes` under `hash`. */
export async function writeRaw(ovc: string, hash: string, bytes: Uint8Array<ArrayBuffer>) {
  if (await hasObject(ovc, hash)) return;
  await writeCompressed(ovc, hash, new Uint8Array(deflateRawSync(bytes)));
}

export async function readRaw(ovc: string, hash: string): Promise<Uint8Array> {
  return new Uint8Array(inflateRawSync(await readCompressed(ovc, hash)));
}

export const writeBlob = writeRaw;
export const readBlob = readRaw;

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
  return (await readTyped<{ entries: Entry[] }>(ovc, hash, "tree")).entries;
}

export async function writeCommit(ovc: string, commit: Commit): Promise<string> {
  const json = JSON.stringify(commit);
  const hash = sha256(json);
  await writeRaw(ovc, hash, new TextEncoder().encode(json));
  return hash;
}

export const readCommit = (ovc: string, hash: string) => readTyped<Commit>(ovc, hash, "commit");
