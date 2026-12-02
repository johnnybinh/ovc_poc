import { authHeaders } from "../core/auth.ts";
import { sha256 } from "../core/hash.ts";
import { ancestors, parentsOf } from "../core/merge.ts";
import { treeHash, type Entry } from "../core/merkle.ts";
import { hasObject, readCommit, readCompressed, readTree, writeRaw, type Commit } from "./objects.ts";

/** True when `ancestor` is null (empty branch) or is `commit` or one of its ancestors. */
export async function hasAncestor(ovc: string, commit: string, ancestor: string | null): Promise<boolean> {
  return ancestor === null || (await ancestors(commit, (h) => readCommit(ovc, h))).has(ancestor);
}

/** Every commit, tree and blob reachable from `commitHash`, stopping at `stopAtCommit`. */
export async function collectReachableObjects(
  ovc: string,
  commitHash: string,
  stopAtCommit?: string | null,
): Promise<Set<string>> {
  const hashes = new Set<string>();

  async function walkTree(treeHash: string) {
    if (hashes.has(treeHash)) return;
    hashes.add(treeHash);
    for (const e of await readTree(ovc, treeHash)) {
      // walkTree adds a subtree itself; adding it here first made it return before reading it
      if (e.type === "tree") await walkTree(e.hash);
      else hashes.add(e.hash);
    }
  }

  // a merge commit's second parent may not lead through `stopAtCommit`, so skip everything it reaches
  const load = (h: string) => readCommit(ovc, h);
  // a remote commit we don't have means the push will be refused anyway; send everything like before
  const known = stopAtCommit && (await hasObject(ovc, stopAtCommit));
  const remote = known ? await ancestors(stopAtCommit, load) : new Set<string>();
  for (const queue = [commitHash]; queue.length; ) {
    const cur = queue.pop()!;
    if (remote.has(cur) || hashes.has(cur)) continue;
    hashes.add(cur);
    const commit = await load(cur);
    await walkTree(commit.treeHash);
    queue.push(...parentsOf(commit));
  }
  return hashes;
}

/** A GET to the remote with the saved token for its server. */
const getAuthed = (url: string) => fetch(url, { headers: authHeaders(url) });

const postJson = (url: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(url) },
    body: JSON.stringify(body),
  });

export async function push(
  ovc: string,
  localCommit: string | null,
  remoteUrl: string,
  branch = "main",
): Promise<{ pushed: boolean; message: string; objectsCount?: number }> {
  if (!localCommit) throw new Error("No commits to push. Make a commit first.");
  const api = `${remoteUrl.replace(/\/+$/, "")}/api/sync`;

  // 1. Where is the remote branch now?
  const refRes = await getAuthed(`${api}/ref?branch=${encodeURIComponent(branch)}`);
  if (!refRes.ok) throw new Error(`Remote ref check failed: HTTP ${refRes.status}`);
  const { commit: remoteCommit } = (await refRes.json()) as { commit: string | null };
  if (remoteCommit === localCommit) return { pushed: false, message: "Everything up-to-date" };

  // 2. Ask which of our new objects the server lacks
  const hashes = await collectReachableObjects(ovc, localCommit, remoteCommit);
  const checkRes = await postJson(`${api}/check-objects`, { hashes: [...hashes] });
  if (!checkRes.ok) throw new Error(`Object negotiation failed: HTTP ${checkRes.status}`);
  const { missing } = (await checkRes.json()) as { missing: string[] };

  // 3. Upload them as base64 of the stored (compressed) bytes
  if (missing.length > 0) {
    const objects = await Promise.all(
      missing.map(async (hash) => ({
        hash,
        data: Buffer.from(await readCompressed(ovc, hash)).toString("base64"),
      })),
    );
    const uploadRes = await postJson(`${api}/upload-objects`, { objects });
    if (!uploadRes.ok) throw new Error(`Object upload failed: HTTP ${uploadRes.status}`);
  }

  // 4. Move the remote branch
  const updateRes = await postJson(`${api}/update-ref`, {
    branch,
    commit: localCommit,
    expectedOldCommit: remoteCommit,
  });
  if (!updateRes.ok) {
    const err = (await updateRes.json().catch(() => ({ error: "Unknown error" }))) as { error?: string };
    throw new Error(`Remote ref update rejected: ${err.error || updateRes.statusText}`);
  }

  return {
    pushed: true,
    message: `Pushed [${localCommit.slice(0, 7)}] to ${branch}`,
    objectsCount: missing.length,
  };
}

/**
 * Downloads `branch`'s commits and trees from the remote, but no blobs: a mount fetches file
 * contents lazily (like git's `--filter=blob:none`). Returns the commit the branch points to.
 */
/** Downloads the blobs in `hashes` that aren't stored yet, checking each against its hash. */
export async function fetchBlobs(ovc: string, remoteUrl: string, hashes: string[]): Promise<number> {
  const base = remoteUrl.replace(/\/+$/, "");
  let fetched = 0;
  for (const hash of new Set(hashes)) {
    if (await hasObject(ovc, hash)) continue;
    const res = await getAuthed(`${base}/api/objects/${hash}`);
    if (!res.ok) throw new Error(`fetching blob ${hash} failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes) !== hash) throw new Error(`blob ${hash} does not match its hash`);
    await writeRaw(ovc, hash, bytes);
    fetched++;
  }
  return fetched;
}

export async function fetchHistory(ovc: string, remoteUrl: string, branch = "main"): Promise<string> {
  const base = remoteUrl.replace(/\/+$/, "");
  const refRes = await getAuthed(`${base}/api/sync/ref?branch=${encodeURIComponent(branch)}`);
  if (!refRes.ok) throw new Error(`Remote ref check failed: HTTP ${refRes.status}`);
  const { commit } = (await refRes.json()) as { commit: string | null };
  if (!commit) throw new Error(`remote has no commits on branch '${branch}'`);

  // every object is checked against its hash, so the server can't hand back different content
  const get = async (hash: string, hashOf: (bytes: Uint8Array, json: any) => string) => {
    const res = await getAuthed(`${base}/api/objects/${hash}`);
    if (!res.ok) throw new Error(`fetching object ${hash} failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const json = JSON.parse(new TextDecoder().decode(bytes));
    if (hashOf(bytes, json) !== hash) throw new Error(`object ${hash} does not match its hash`);
    return { bytes, json };
  };
  // children are stored before their parent, so an interrupted fetch never leaves a tree with missing subtrees
  const getTree = async (hash: string): Promise<void> => {
    if (await hasObject(ovc, hash)) return;
    const { bytes, json } = await get(hash, (_, t: { entries: Entry[] }) => treeHash(t.entries));
    for (const e of json.entries as Entry[]) if (e.type === "tree") await getTree(e.hash);
    await writeRaw(ovc, hash, bytes);
  };
  // download missing commits first, then store them parent-first: a stored commit always has its
  // whole history, so an interrupted fetch can't make the next one stop early
  const missing = new Map<string, { bytes: Uint8Array<ArrayBuffer>; commit: Commit }>();
  for (const queue = [commit]; queue.length; ) {
    const h = queue.pop()!;
    if (missing.has(h) || (await hasObject(ovc, h))) continue;
    const { bytes, json } = await get(h, (b) => sha256(b));
    missing.set(h, { bytes, commit: json as Commit });
    queue.push(...parentsOf(json as Commit));
  }
  // post-order walk, iterative so a long history can't overflow the stack
  const stored = new Set<string>();
  for (const stack = [commit]; stack.length; ) {
    const h = stack[stack.length - 1]!;
    const m = missing.get(h);
    if (!m || stored.has(h)) {
      stack.pop();
      continue;
    }
    const pending = parentsOf(m.commit).filter((p) => missing.has(p) && !stored.has(p));
    if (pending.length) {
      stack.push(...pending);
      continue;
    }
    stack.pop();
    stored.add(h);
    await getTree(m.commit.treeHash);
    await writeRaw(ovc, h, m.bytes);
  }
  return commit;
}
