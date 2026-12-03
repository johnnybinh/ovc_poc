import { authHeaders, httpFailure } from "./auth-token.ts";

/** One file of a commit, as the CLI hands it to the daemon at clone time. */
export interface TreeEntry {
  path: string;
  size: number;
  mode: number;
  blobId: string;
}

/**
 * Fetches one blob by hash from the ovc server. `remote` is the repository URL, e.g.
 * https://ovc-api.example/<owner>/<repo>: the path is appended, so the repository prefix is kept
 * (`new URL("/api/…", remote)` used to drop it).
 */
export async function fetchBlob(remote: string, blobId: string): Promise<Buffer> {
  const res = await fetch(`${remote.replace(/\/+$/, "")}/api/objects/${blobId}`, { headers: authHeaders(remote) });
  if (!res.ok) throw httpFailure(`fetchBlob ${blobId}`, remote, res.status);
  return Buffer.from(await res.arrayBuffer());
}
