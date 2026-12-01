// XDR (RFC 4506): big-endian 32-bit words, variable-length data prefixed by its length and
// padded to a multiple of 4 bytes. Only the types NFSv3 and MOUNT v3 use are here.

export class XdrReader {
  private buf: Buffer;
  private off = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  private need(n: number) {
    if (this.off + n > this.buf.length) throw new RangeError("XDR: truncated message");
  }

  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32BE(this.off);
    this.off += 4;
    return v;
  }

  u64(): bigint {
    this.need(8);
    const v = this.buf.readBigUInt64BE(this.off);
    this.off += 8;
    return v;
  }

  bool(): boolean {
    return this.u32() !== 0;
  }

  fixed(n: number): Buffer {
    this.need(n);
    const v = this.buf.subarray(this.off, this.off + n);
    this.off += n + ((4 - (n % 4)) % 4);
    return v;
  }

  opaque(max = Infinity): Buffer {
    const n = this.u32();
    if (n > max) throw new RangeError(`XDR: opaque of ${n} bytes exceeds ${max}`);
    return this.fixed(n);
  }

  string(max = Infinity): string {
    return this.opaque(max).toString("utf8");
  }
}

export class XdrWriter {
  private parts: Buffer[] = [];

  u32(v: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v >>> 0);
    this.parts.push(b);
    return this;
  }

  u64(v: bigint | number): this {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(v));
    this.parts.push(b);
    return this;
  }

  bool(v: boolean): this {
    return this.u32(v ? 1 : 0);
  }

  fixed(data: Uint8Array): this {
    this.parts.push(Buffer.from(data));
    const pad = (4 - (data.length % 4)) % 4;
    if (pad) this.parts.push(Buffer.alloc(pad));
    return this;
  }

  opaque(data: Uint8Array): this {
    return this.u32(data.length).fixed(data);
  }

  string(s: string): this {
    return this.opaque(Buffer.from(s, "utf8"));
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.parts);
  }
}
