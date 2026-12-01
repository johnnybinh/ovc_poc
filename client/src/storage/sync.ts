import { sha256 } from "../core/hash.ts";
import { treeHash, type Entry } from "../core/merkle.ts";
import { hasObject, readCommit, readCompressed, readTree, writeRaw, type Commit } from "./objects.ts";
import type { Repository } from "./repository.ts";

/** True when `ancestor` is null (empty branch) or is `commit` or one of its parents. */
export async function hasAncestor(ovc: string, commit: string, ancestor: string | null): Promise<boolean> {
  for (let h: string | null = commit; h; h = (await readCommit(ovc, h)).parent) {
    if (h === ancestor) return true;
  }
  return ancestor === null;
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

  for (let cur: string | null = commitHash; cur && cur !== stopAtCommit && !hashes.has(cur); ) {
    hashes.add(cur);
    const commit = await readCommit(repo.ovc, cur);
    await walkTree(commit.treeHash);
    cur = commit.parent;
  }
  return hashes;
}

const postJson = (url: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

export async function push(
  repo: Repository,
  remoteUrl: string,
  branch = "main",
): Promise<{ pushed: boolean; message: string; objectsCount?: number }> {
  const localCommit = await repo.headCommit();
  if (!localCommit) throw new Error("No commits to push. Make a commit first.");
  const api = `${remoteUrl.replace(/\/+$/, "")}/api/sync`;

  // 1. Where is the remote branch now?
  const refRes = await fetch(`${api}/ref?branch=${encodeURIComponent(branch)}`);
  if (!refRes.ok) throw new Error(`Remote ref check failed: HTTP ${refRes.status}`);
  const { commit: remoteCommit } = (await refRes.json()) as { commit: string | null };
  if (remoteCommit === localCommit) return { pushed: false, message: "Everything up-to-date" };

  // 2. Ask which of our new objects the server lacks
  const hashes = await collectReachableObjects(repo, localCommit, remoteCommit);
  const checkRes = await postJson(`${api}/check-objects`, { hashes: [...hashes] });
  if (!checkRes.ok) throw new Error(`Object negotiation failed: HTTP ${checkRes.status}`);
  const { missing } = (await checkRes.json()) as { missing: string[] };

  // 3. Upload them as base64 of the stored (compressed) bytes
  if (missing.length > 0) {
    const objects = await Promise.all(
      missing.map(async (hash) => ({
        hash,
        data: Buffer.from(await readCompressed(repo.ovc, hash)).toString("base64"),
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
export async function fetchBlobs(repo: Repository, remoteUrl: string, hashes: string[]): Promise<number> {
  const base = remoteUrl.replace(/\/+$/, "");
  let fetched = 0;
  for (const hash of new Set(hashes)) {
    if (await hasObject(repo.ovc, hash)) continue;
    const res = await fetch(`${base}/api/objects/${hash}`);
    if (!res.ok) throw new Error(`fetching blob ${hash} failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes) !== hash) throw new Error(`blob ${hash} does not match its hash`);
    await writeRaw(repo.ovc, hash, bytes);
    fetched++;
  }
  return fetched;
}

export async function fetchHistory(repo: Repository, remoteUrl: string, branch = "main"): Promise<string> {
  const base = remoteUrl.replace(/\/+$/, "");
  const refRes = await fetch(`${base}/api/sync/ref?branch=${encodeURIComponent(branch)}`);
  if (!refRes.ok) throw new Error(`Remote ref check failed: HTTP ${refRes.status}`);
  const { commit } = (await refRes.json()) as { commit: string | null };
  if (!commit) throw new Error(`remote has no commits on branch '${branch}'`);

  // every object is checked against its hash, so the server can't hand back different content
  const get = async (hash: string, hashOf: (bytes: Uint8Array, json: any) => string) => {
    const res = await fetch(`${base}/api/objects/${hash}`);
    if (!res.ok) throw new Error(`fetching object ${hash} failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const json = JSON.parse(new TextDecoder().decode(bytes));
    if (hashOf(bytes, json) !== hash) throw new Error(`object ${hash} does not match its hash`);
    return { bytes, json };
  };
  // children are stored before their parent, so an interrupted fetch never leaves a tree with missing subtrees
  const getTree = async (hash: string): Promise<void> => {
    if (await hasObject(repo.ovc, hash)) return;
    const { bytes, json } = await get(hash, (_, t: { entries: Entry[] }) => treeHash(t.entries));
    for (const e of json.entries as Entry[]) if (e.type === "tree") await getTree(e.hash);
    await writeRaw(repo.ovc, hash, bytes);
  };
  // download missing commits first, then store them parent-first: a stored commit always has its
  // whole history, so an interrupted fetch can't make the next one stop early
  const missing: { hash: string; bytes: Uint8Array<ArrayBuffer>; commit: Commit }[] = [];
  for (let h: string | null = commit; h && !(await hasObject(repo.ovc, h)); ) {
    const { bytes, json } = await get(h, (b) => sha256(b));
    missing.push({ hash: h, bytes, commit: json as Commit });
    h = (json as Commit).parent;
  }
  for (const { hash, bytes, commit: c } of missing.reverse()) {
    await getTree(c.treeHash);
    await writeRaw(repo.ovc, hash, bytes);
  }
  return commit;
}
