export interface TreeEntry {
  path: string;
  size: number;
  mode: number;
  blobId: string;
}

export async function fetchTree(remote: string): Promise<TreeEntry[]> {
  const res = await fetch(new URL("/tree", remote));
  if (!res.ok) throw new Error(`fetchTree failed: ${res.status}`);
  const body = (await res.json()) as { entries: TreeEntry[] };
  return body.entries;
}

export async function fetchBlob(remote: string, blobId: string): Promise<Buffer> {
  const res = await fetch(new URL(`/blob/${blobId}`, remote));
  if (!res.ok) throw new Error(`fetchBlob failed for ${blobId}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
