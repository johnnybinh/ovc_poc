import { authHeaders } from "./auth.ts";

/** One file of a commit, as the CLI hands it to the daemon at clone time. */
export interface TreeEntry {
  path: string;
  size: number;
  mode: number;
  blobId: string;
}

/** Fetches one blob by hash from the ovc server. */
export async function fetchBlob(remote: string, blobId: string): Promise<Buffer> {
  // appended, not resolved: a hosted remote has a path (/<owner>/<repo>) that must be kept
  const url = `${remote.replace(/\/+$/, "")}/api/objects/${blobId}`;
  const res = await fetch(url, { headers: authHeaders(url) });
  if (!res.ok) throw new Error(`fetchBlob failed for ${blobId}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
