import { hasObject, readCommit, readCompressed, readTree, writeCompressed } from "./objects.ts";
import type { Repository } from "./repository.ts";

export async function collectReachableObjects(
  repo: Repository,
  commitHash: string,
  stopAtCommit?: string | null
): Promise<Set<string>> {
  const hashes = new Set<string>();

  async function walkTree(treeHash: string) {
    if (hashes.has(treeHash)) return;
    hashes.add(treeHash);
    const entries = await readTree(repo.ovc, treeHash);
    for (const e of entries) {
      if (!hashes.has(e.hash)) {
        hashes.add(e.hash);
        if (e.type === "tree") {
          await walkTree(e.hash);
        }
      }
    }
  }

  let cur: string | null = commitHash;
  while (cur) {
    if (cur === stopAtCommit || hashes.has(cur)) break;
    hashes.add(cur);
    const commit = await readCommit(repo.ovc, cur);
    await walkTree(commit.treeHash);
    cur = commit.parent;
  }

  return hashes;
}

export async function push(
  repo: Repository,
  remoteUrl: string,
  branch = "main"
): Promise<{ pushed: boolean; message: string; objectsCount?: number }> {
  const localCommit = await repo.headCommit();
  if (!localCommit) throw new Error("No commits to push. Make a commit first.");

  // Clean remote URL trailing slash
  const base = remoteUrl.replace(/\/+$/, "");

  // 1. Check remote branch tip
  const refRes = await fetch(`${base}/api/sync/ref?branch=${encodeURIComponent(branch)}`);
  if (!refRes.ok) throw new Error(`Remote ref check failed: HTTP ${refRes.status}`);
  const { commit: remoteCommit } = (await refRes.json()) as { commit: string | null };

  if (remoteCommit === localCommit) {
    return { pushed: false, message: "Everything up-to-date" };
  }

  // 2. Collect all reachable objects needed for local commit
  const allHashes = await collectReachableObjects(repo, localCommit, remoteCommit);

  // 3. Negotiate missing objects with server
  const checkRes = await fetch(`${base}/api/sync/check-objects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hashes: [...allHashes] }),
  });
  if (!checkRes.ok) throw new Error(`Object negotiation failed: HTTP ${checkRes.status}`);
  const { missing } = (await checkRes.json()) as { missing: string[] };

  // 4. Upload missing objects (compressed bytes base64 encoded)
  if (missing.length > 0) {
    const payload = await Promise.all(
      missing.map(async (hash) => {
        const bytes = await readCompressed(repo.ovc, hash);
        return {
          hash,
          data: Buffer.from(bytes).toString("base64"),
        };
      })
    );

    const uploadRes = await fetch(`${base}/api/sync/upload-objects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ objects: payload }),
    });
    if (!uploadRes.ok) throw new Error(`Object upload failed: HTTP ${uploadRes.status}`);
  }

  // 5. Update remote branch ref
  const updateRes = await fetch(`${base}/api/sync/update-ref`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      branch,
      commit: localCommit,
      expectedOldCommit: remoteCommit,
    }),
  });
  if (!updateRes.ok) {
    const err = await updateRes.json().catch(() => ({ error: "Unknown error" })) as any;
    throw new Error(`Remote ref update rejected: ${err.error || updateRes.statusText}`);
  }

  return {
    pushed: true,
    message: `Pushed [${localCommit.slice(0, 7)}] to ${branch}`,
    objectsCount: missing.length,
  };
}
