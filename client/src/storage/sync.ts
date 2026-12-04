import { EMPTY_HASH, sha256 } from "../core/hash.ts";
import { ancestors } from "../core/merge.ts";
import { treeHash, type Entry } from "../core/merkle.ts";
import { hasObject, parentsOf, readCommit, readCompressed, readTree, writeRaw } from "./objects.ts";
import type { Repository } from "./repository.ts";
import { authHeaders, httpFailure } from "../core/auth-token.ts";

/** Upload batch size, as base64 bytes: well under Cloudflare's 100MB request limit. */
export const UPLOAD_BATCH_BYTES = 20 * 1024 * 1024;

/** GET with the saved token for `url`'s server. */
const get = (url: string) => fetch(url, { headers: authHeaders(url) });

/** The server's `{ error }` message, if it sent one. */
const errorOf = async (res: Response) =>
  ((await res.json().catch(() => null)) as { error?: string } | null)?.error;

/** True when `ancestor` is null (empty branch) or is `commit` or reachable through any of its parents. */
export async function hasAncestor(ovc: string, commit: string, ancestor: string | null): Promise<boolean> {
  if (ancestor === null) return true;
  const seen = new Set<string>();
  for (const queue = [commit]; queue.length; ) {
    const h = queue.pop()!;
    if (h === ancestor) return true;
    if (seen.has(h)) continue;
    seen.add(h);
    queue.push(...(await readCommit(ovc, h)).parents);
  }
  return false;
}

/** Every commit, tree and blob reachable from `commitHash`, stopping at `stopAtCommit`. */
export async function collectReachableObjects(
  repo: Repository,
  commitHash: string,
  stopAtCommit?: string | null,
): Promise<Set<string>> {
  const hashes = new Set<string>();

  async function walkTree(treeHash: string) {
    if (hashes.has(treeHash)) return;
    hashes.add(treeHash);
    for (const e of await readTree(repo.ovc, treeHash)) {
      // walkTree adds a subtree itself; adding it here first made it return before reading it
      if (e.type === "tree") await walkTree(e.hash);
      else hashes.add(e.hash);
    }
  }

  // a merge commit's second parent may not lead through `stopAtCommit`, so skip everything it reaches
  const load = (h: string) => readCommit(repo.ovc, h);
  // a remote commit we don't have means the push will be refused anyway; send everything like before
  const known = stopAtCommit && (await hasObject(repo.ovc, stopAtCommit));
  const remote = known ? await ancestors(stopAtCommit, load) : new Set<string>();
  for (const queue = [commitHash]; queue.length; ) {
    const cur = queue.pop()!;
    if (remote.has(cur) || hashes.has(cur)) continue;
    hashes.add(cur);
    const commit = await load(cur);
    await walkTree(commit.treeHash);
    queue.push(...commit.parents);
  }
  return hashes;
}

const postJson = (url: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(url) },
    body: JSON.stringify(body),
  });

export async function push(
  repo: Repository,
  remoteUrl: string,
  branch = "main",
  opts: { batchBytes?: number } = {},
): Promise<{ pushed: boolean; message: string; objectsCount?: number; batches?: number }> {
  const localCommit = await repo.headCommit();
  if (!localCommit) throw new Error("No commits to push. Make a commit first.");
  const api = `${remoteUrl.replace(/\/+$/, "")}/api/sync`;

  // 1. Where is the remote branch now?
  const refRes = await get(`${api}/ref?branch=${encodeURIComponent(branch)}`);
  if (!refRes.ok) throw httpFailure("Remote ref check failed", remoteUrl, refRes.status, await errorOf(refRes));
  const { commit: remoteCommit } = (await refRes.json()) as { commit: string | null };
  if (remoteCommit === localCommit) return { pushed: false, message: "Everything up-to-date" };

  // 2. Ask which of our new objects the server lacks
  const hashes = await collectReachableObjects(repo, localCommit, remoteCommit);
  const checkRes = await postJson(`${api}/check-objects`, { hashes: [...hashes] });
  if (!checkRes.ok) throw httpFailure("Object negotiation failed", remoteUrl, checkRes.status, await errorOf(checkRes));
  const { missing } = (await checkRes.json()) as { missing: string[] };

  // 3. Upload them as base64 of the stored (compressed) bytes, in batches of ~20MB
  const limit = opts.batchBytes ?? UPLOAD_BATCH_BYTES;
  let batch: { hash: string; data: string }[] = [];
  let batchBytes = 0;
  let batches = 0;
  const flush = async () => {
    if (!batch.length) return;
    const uploadRes = await postJson(`${api}/upload-objects`, { objects: batch });
    if (!uploadRes.ok) throw httpFailure("Object upload failed", remoteUrl, uploadRes.status, await errorOf(uploadRes));
    batch = [];
    batchBytes = 0;
    batches++;
  };
  for (const hash of missing) {
    const data = Buffer.from(await readCompressed(repo.ovc, hash)).toString("base64");
    if (batchBytes + data.length > limit) await flush();
    batch.push({ hash, data });
    batchBytes += data.length;
  }
  await flush();

  // 4. Move the remote branch
  const updateRes = await postJson(`${api}/update-ref`, {
    branch,
    commit: localCommit,
    expectedOldCommit: remoteCommit,
  });
  if (!updateRes.ok) {
    const err = await errorOf(updateRes);
    if (updateRes.status === 409) throw new Error(`Remote ref update rejected: ${err}`);
    throw httpFailure("Remote ref update rejected", remoteUrl, updateRes.status, err);
  }

  return {
    pushed: true,
    message: `Pushed [${localCommit.slice(0, 7)}] to ${branch}`,
    objectsCount: missing.length,
    batches,
  };
}

/**
 * Downloads `branch`'s commits and trees from the remote, but no blobs: a mount fetches file
 * contents lazily (like git's `--filter=blob:none`). Returns the commit the branch points to.
 */
/** Downloads the blobs in `hashes` that aren't stored yet, checking each against its hash. */
export async function fetchBlobs(repo: Repository, remoteUrl: string, hashes: string[]): Promise<number> {
  const base = remoteUrl.replace(/\/+$/, "");
  let fetched = 0;
  for (const hash of new Set(hashes)) {
    if (hash === EMPTY_HASH || (await hasObject(repo.ovc, hash))) continue; // readBlob knows the empty file
    const res = await get(`${base}/api/objects/${hash}`);
    if (!res.ok) throw httpFailure(`fetching blob ${hash} failed`, remoteUrl, res.status);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes) !== hash) throw new Error(`blob ${hash} does not match its hash`);
    await writeRaw(repo.ovc, hash, bytes);
    fetched++;
  }
  return fetched;
}

export async function fetchHistory(repo: Repository, remoteUrl: string, branch = "main"): Promise<string> {
  const base = remoteUrl.replace(/\/+$/, "");
  const refRes = await get(`${base}/api/sync/ref?branch=${encodeURIComponent(branch)}`);
  if (!refRes.ok) throw httpFailure("Remote ref check failed", remoteUrl, refRes.status, await errorOf(refRes));
  const { commit } = (await refRes.json()) as { commit: string | null };
  if (!commit) throw new Error(`remote has no commits on branch '${branch}'`);

  // every object is checked against its hash, so the server can't hand back different content
  const getObject = async (hash: string, hashOf: (bytes: Uint8Array, json: any) => string) => {
    const res = await get(`${base}/api/objects/${hash}`);
    if (!res.ok) throw httpFailure(`fetching object ${hash} failed`, remoteUrl, res.status);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const json = JSON.parse(new TextDecoder().decode(bytes));
    if (hashOf(bytes, json) !== hash) throw new Error(`object ${hash} does not match its hash`);
    return { bytes, json };
  };
  // children are stored before their parent, so an interrupted fetch never leaves a tree with missing subtrees
  const getTree = async (hash: string): Promise<void> => {
    if (hash === EMPTY_HASH || (await hasObject(repo.ovc, hash))) return; // readTree knows the empty tree
    const { bytes, json } = await getObject(hash, (_, t: { entries: Entry[] }) => treeHash(t.entries));
    for (const e of json.entries as Entry[]) if (e.type === "tree") await getTree(e.hash);
    await writeRaw(repo.ovc, hash, bytes);
  };
  // download missing commits first, then store them parents-first: a stored commit always has its
  // whole history, so an interrupted fetch can't make the next one stop early
  const fetched = new Map<string, { bytes: Uint8Array<ArrayBuffer>; treeHash: string; parents: string[] }>();
  for (const queue = [commit]; queue.length; ) {
    const h = queue.pop()!;
    if (fetched.has(h) || (await hasObject(repo.ovc, h))) continue;
    const { bytes, json } = await getObject(h, (b) => sha256(b));
    const parents = parentsOf(json);
    fetched.set(h, { bytes, treeHash: json.treeHash, parents });
    queue.push(...parents);
  }
  // iterative post-order (parents before children): history can be thousands of commits deep
  const stored = new Set<string>();
  for (const stack: [string, boolean][] = [[commit, false]]; stack.length; ) {
    const [h, parentsDone] = stack.pop()!;
    const c = fetched.get(h);
    if (!c || stored.has(h)) continue;
    if (!parentsDone) {
      stack.push([h, true], ...c.parents.map((p): [string, boolean] => [p, false]));
      continue;
    }
    stored.add(h);
    await getTree(c.treeHash);
    await writeRaw(repo.ovc, h, c.bytes);
  }
  return commit;
}
