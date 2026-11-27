export const sha256 = (data: string | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

export const isHash = (s: string) => /^[0-9a-f]{64}$/.test(s);
