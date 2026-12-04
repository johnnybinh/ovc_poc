export const sha256 = (data: string | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

export const isHash = (s: string) => /^[0-9a-f]{64}$/.test(s);

/**
 * sha256 of no bytes: the hash of an empty file and, since treeHash([]) hashes an empty string, of
 * an empty tree too. The object stored under it may be either, so readers must not trust its bytes.
 */
export const EMPTY_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
