/** One file of a commit, as the CLI hands it to the daemon at clone time. */
export interface TreeEntry {
  path: string;
  size: number;
  mode: number;
  blobId: string;
}

/** Fetches one blob by hash from the ovc server. */
export async function fetchBlob(remote: string, blobId: string): Promise<Buffer> {
  const res = await fetch(new URL(`/api/objects/${blobId}`, remote));
  if (!res.ok) throw new Error(`fetchBlob failed for ${blobId}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
