import { readCommit, readCompressed, readTree } from "./objects.ts";
import type { Repository } from "./repository.ts";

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
      if (hashes.has(e.hash)) continue;
      hashes.add(e.hash);
      if (e.type === "tree") await walkTree(e.hash);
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
