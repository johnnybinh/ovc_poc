import { inflateRawSync } from "node:zlib";
import { isHash, sha256 } from "../../../client/src/core/hash.ts";
import { treeHash, type Entry, type TreeLoader } from "../../../client/src/core/merkle.ts";
import { computeFileChanges } from "../../../client/src/storage/changes.ts";
import { normalizeCommit, type Commit, type FileChange } from "../../../client/src/storage/objects.ts";
import type { RepoStore } from "./types.ts";

/** Largest object the server accepts once inflated. */
export const MAX_OBJECT_BYTES = 512 * 1024 * 1024;

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

export class NotFound extends Error {}

async function json(store: RepoStore, hash: string): Promise<any> {
  const raw = await store.getRaw(hash);
  if (!raw) throw new NotFound(`object not found: ${hash}`);
  return JSON.parse(decode(raw));
}

export async function readCommit(store: RepoStore, hash: string): Promise<Commit> {
  const obj = await json(store, hash);
  if (obj.type !== "commit" && obj.type !== "changeset") throw new Error(`not a commit: ${hash}`);
  return normalizeCommit(obj);
}

/** Tree loader over a store, caching each tree for the loader's lifetime (one request). */
export function treeLoader(store: RepoStore): TreeLoader {
  const cache = new Map<string, Promise<Entry[]>>();
  return (hash) => {
    let p = cache.get(hash);
    if (!p) {
      p = json(store, hash).then((obj) => {
        if (obj.type !== "tree") throw new Error(`not a tree: ${hash}`);
        return obj.entries as Entry[];
      });
      cache.set(hash, p);
    }
    return p;
  };
}

/**
 * Checks uploaded deflated bytes against the hash they claim: blobs and commits hash their bytes,
 * trees hash their entries. Returns an error message, or null when the object is valid.
 */
export function verifyObject(hash: string, compressed: Uint8Array): string | null {
  if (!isHash(hash)) return `invalid object hash: ${hash}`;
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateRawSync(compressed, { maxOutputLength: MAX_OBJECT_BYTES }));
  } catch (e) {
    return `object ${hash} is not valid deflate data (${(e as Error).message})`;
  }
  if (sha256(raw) === hash) return null;
  try {
    const obj = JSON.parse(decode(raw));
    if (obj?.type === "tree" && Array.isArray(obj.entries) && treeHash(obj.entries) === hash) return null;
  } catch {}
  return `object ${hash} does not match its hash`;
}

/** True when `ancestor` is null or reachable from `commit` through any parents. */
export async function hasAncestor(store: RepoStore, commit: string, ancestor: string | null): Promise<boolean> {
  if (ancestor === null) return true;
  const seen = new Set<string>();
  for (const queue = [commit]; queue.length; ) {
    const h = queue.pop()!;
    if (h === ancestor) return true;
    if (seen.has(h)) continue;
    seen.add(h);
    queue.push(...(await readCommit(store, h)).parents);
  }
  return false;
}

/** First-parent history from `from`, newest first. */
export async function* firstParentLog(store: RepoStore, from: string | null, limit = Infinity) {
  for (let h = from, n = 0; h && n < limit; n++) {
    const c = await readCommit(store, h);
    yield [h, c] as [string, Commit];
    h = c.parents[0] ?? null;
  }
}

/** A branch name, a full hash, or a unique prefix of a commit on the default branch. */
export async function resolveRev(store: RepoStore, rev: string): Promise<string> {
  const head = await store.defaultBranch().then((b) => (b ? store.getRef(b) : null));
  if (rev === "HEAD") {
    if (!head) throw new Error("no commits yet");
    return head;
  }
  const ref = await store.getRef(rev);
  if (ref) return ref;
  if (isHash(rev) && (await store.has(rev))) return rev;
  const hits: string[] = [];
  for await (const [h] of firstParentLog(store, head)) if (h.startsWith(rev)) hits.push(h);
  if (hits.length !== 1) throw new Error(hits.length ? `ambiguous revision: ${rev}` : `unknown revision: ${rev}`);
  return hits[0]!;
}

/**
 * Validates the changesets a push makes reachable: from `to` back to `from` (or to commits the
 * store already knows). Each must parse, have its tree and parents stored, and — for v2 — carry
 * the fileChanges the server computes itself, with every new blob stored. Returns them newest first.
 */
export async function validateNewCommits(
  store: RepoStore,
  to: string,
  from: string | null,
  isKnown: (hash: string) => Promise<boolean> = async () => false,
): Promise<[string, Commit][]> {
  const out: [string, Commit][] = [];
  const seen = new Set<string>();
  const load = treeLoader(store);
  for (const queue = [to]; queue.length; ) {
    const h = queue.shift()!;
    if (h === from || seen.has(h)) continue;
    seen.add(h);
    if (h !== to && (await isKnown(h))) continue;
    const c = await readCommit(store, h).catch((e) => {
      throw new Error(e instanceof NotFound ? `commit ${h} is missing` : `commit ${h}: ${(e as Error).message}`);
    });
    if (!(await store.has(c.treeHash))) throw new Error(`commit ${h}: tree ${c.treeHash} is missing`);
    const absent = await store.missing(c.parents);
    if (absent.length) throw new Error(`commit ${h}: parent ${absent[0]} is missing`);
    if (c.fileChanges) {
      const parentTree = c.parents[0] ? (await readCommit(store, c.parents[0])).treeHash : null;
      const expected = await computeFileChanges(parentTree, c.treeHash, load);
      const key = (f: FileChange) => [f.path, f.status, f.oldHash, f.newHash, f.mode, f.oldPath ?? null].join("\0");
      if (expected.map(key).join("\n") !== c.fileChanges.map(key).join("\n")) {
        throw new Error(`commit ${h}: fileChanges do not match its tree`);
      }
      const blobs = expected.flatMap((f) => (f.newHash ? [f.newHash] : []));
      const lost = await store.missing([...new Set(blobs)]);
      if (lost.length) throw new Error(`commit ${h}: blob ${lost[0]} is missing`);
    }
    out.push([h, c]);
    queue.push(...c.parents);
  }
  return out;
}
