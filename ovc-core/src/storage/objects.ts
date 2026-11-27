import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { isHash, sha256 } from "../core/hash.ts";
import type { Entry } from "../core/merkle.ts";

export type Commit = {
  type: "commit";
  treeHash: string;
  parent: string | null;
  message: string;
  author: string;
  timestamp: number;
};

export const objPath = (ovc: string, hash: string) => {
  if (!isHash(hash)) throw new Error(`invalid object hash: ${hash}`);
  return join(ovc, "objects", hash.slice(0, 2), hash.slice(2));
};

export async function hasObject(ovc: string, hash: string): Promise<boolean> {
  return Bun.file(objPath(ovc, hash)).exists();
}

export async function readCompressed(ovc: string, hash: string): Promise<Uint8Array> {
  const file = Bun.file(objPath(ovc, hash));
  if (!(await file.exists())) throw new Error(`object not found: ${hash}`);
  return file.bytes();
}

export async function writeCompressed(ovc: string, hash: string, compressedBytes: Uint8Array<ArrayBuffer>) {
  const path = objPath(ovc, hash);
  if (await Bun.file(path).exists()) return;
  await mkdir(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random()}`;
  await Bun.write(tmp, compressedBytes);
  await rename(tmp, path);
}

/** Writes deflated bytes under `hash`. Content-addressed, so existing objects are skipped. */
export async function writeRaw(ovc: string, hash: string, bytes: Uint8Array<ArrayBuffer>) {
  const path = objPath(ovc, hash);
  if (await Bun.file(path).exists()) return;
  await mkdir(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await Bun.write(tmp, Bun.deflateSync(bytes));
  await rename(tmp, path); // atomic, so a crash never leaves a half-written object
}

export async function readRaw(ovc: string, hash: string): Promise<Uint8Array> {
  const file = Bun.file(objPath(ovc, hash));
  if (!(await file.exists())) throw new Error(`object not found: ${hash}`);
  return Bun.inflateSync(await file.bytes());
}

export const writeBlob = (ovc: string, hash: string, bytes: Uint8Array<ArrayBuffer>) => writeRaw(ovc, hash, bytes);
export const readBlob = readRaw;

export const writeTree = (ovc: string, hash: string, entries: Entry[]) =>
  writeRaw(ovc, hash, new TextEncoder().encode(JSON.stringify({ type: "tree", entries })));

export async function readTree(ovc: string, hash: string): Promise<Entry[]> {
  const obj = JSON.parse(new TextDecoder().decode(await readRaw(ovc, hash)));
  if (obj.type !== "tree") throw new Error(`not a tree: ${hash}`);
  return obj.entries;
}

export async function writeCommit(ovc: string, commit: Commit): Promise<string> {
  const json = JSON.stringify(commit);
  const hash = sha256(json);
  await writeRaw(ovc, hash, new TextEncoder().encode(json));
  return hash;
}

export async function readCommit(ovc: string, hash: string): Promise<Commit> {
  const obj = JSON.parse(new TextDecoder().decode(await readRaw(ovc, hash)));
  if (obj.type !== "commit") throw new Error(`not a commit: ${hash}`);
  return obj;
}
