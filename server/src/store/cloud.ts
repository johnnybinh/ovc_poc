import { inflateRawSync } from "node:zlib";
import { S3Client } from "bun";
import { MongoClient, MongoServerError, type Collection, type Db } from "mongodb";
import { isHash } from "../../../client/src/core/hash.ts";
import type { Commit } from "../../../client/src/storage/objects.ts";
import { MAX_OBJECT_BYTES } from "./history.ts";
import type { RepoStore, StoreProvider } from "./types.ts";

type RefDoc = { _id: { r: string; b: string }; commit: string; updatedAt: Date };
type ChangesetDoc = Omit<Commit, "type"> & { _id: { r: string; h: string }; branch: string; pushedAt: Date };
type PushDoc = { repo: string; branch: string; from: string | null; to: string; count: number; at: Date };

export type CloudConfig = {
  mongoUrl: string;
  mongoDb?: string;
  s3: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region?: string };
  /** Key prefix inside the bucket, e.g. `dev/` or `prod/`; separates environments sharing a bucket. */
  prefix?: string;
};

/** Small immutable objects (trees, commits, small files) kept in memory, least recently used out. */
class ObjectCache {
  private map = new Map<string, Uint8Array>();
  private bytes = 0;
  constructor(private maxBytes = 64 * 1024 * 1024, private maxItem = 1024 * 1024) {}
  get(key: string) {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, v: Uint8Array) {
    if (v.byteLength > this.maxItem || this.map.has(key)) return;
    this.map.set(key, v);
    this.bytes += v.byteLength;
    for (const [k, old] of this.map) {
      if (this.bytes <= this.maxBytes) break;
      this.map.delete(k);
      this.bytes -= old.byteLength;
    }
  }
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Objects in S3/MinIO under `<prefix><repo>/<hh>/<rest>`; refs and changeset metadata in MongoDB. */
export class CloudRepoStore implements RepoStore {
  constructor(
    private readonly repo: string,
    private readonly s3: S3Client,
    private readonly prefix: string,
    private readonly db: Db,
    private readonly cache: ObjectCache,
  ) {}

  private get refs(): Collection<RefDoc> {
    return this.db.collection<RefDoc>("refs");
  }
  private get changesets(): Collection<ChangesetDoc> {
    return this.db.collection<ChangesetDoc>("changesets");
  }

  private key(hash: string) {
    if (!isHash(hash)) throw new Error(`invalid object hash: ${hash}`);
    return `${this.prefix}${this.repo}/${hash.slice(0, 2)}/${hash.slice(2)}`;
  }

  async has(hash: string) {
    return this.cache.get(this.key(hash)) !== undefined || (await this.s3.exists(this.key(hash)));
  }
  async missing(hashes: string[]) {
    const present = await mapLimit(hashes, 32, (h) => this.has(h));
    return hashes.filter((_, i) => !present[i]);
  }
  async getCompressed(hash: string) {
    const key = this.key(hash);
    const hit = this.cache.get(key);
    if (hit) return hit;
    const file = this.s3.file(key);
    try {
      const bytes = await file.bytes();
      this.cache.set(key, bytes);
      return bytes;
    } catch (e) {
      if ((e as { code?: string }).code === "NoSuchKey") return null;
      throw e;
    }
  }
  async getRaw(hash: string) {
    const c = await this.getCompressed(hash);
    return c && new Uint8Array(inflateRawSync(c, { maxOutputLength: MAX_OBJECT_BYTES }));
  }
  async putCompressed(hash: string, compressed: Uint8Array) {
    if (await this.has(hash)) return; // content-addressed: same key, same bytes
    await this.s3.write(this.key(hash), compressed, { type: "application/octet-stream" });
  }

  async getRef(branch: string) {
    return (await this.refs.findOne({ _id: { r: this.repo, b: branch } }))?.commit ?? null;
  }
  async listRefs() {
    const docs = await this.refs.find({ "_id.r": this.repo }).toArray();
    return new Map(docs.map((d) => [d._id.b, d.commit]));
  }
  async casRef(branch: string, expected: string | null, next: string) {
    const _id = { r: this.repo, b: branch };
    if (expected === null) {
      try {
        await this.refs.insertOne({ _id, commit: next, updatedAt: new Date() });
        return true;
      } catch (e) {
        if (e instanceof MongoServerError && e.code === 11000) return false; // created by someone else
        throw e;
      }
    }
    const res = await this.refs.updateOne({ _id, commit: expected }, { $set: { commit: next, updatedAt: new Date() } });
    return res.matchedCount === 1;
  }
  async defaultBranch() {
    return "main";
  }

  async isKnownCommit(hash: string) {
    return (await this.changesets.countDocuments({ _id: { r: this.repo, h: hash } }, { limit: 1 })) > 0;
  }
  async recordPush({ branch, from, to, changesets }: Parameters<NonNullable<RepoStore["recordPush"]>>[0]) {
    const now = new Date();
    if (changesets.length) {
      await this.changesets.bulkWrite(
        changesets.map(([h, { type: _, ...c }]) => ({
          updateOne: {
            filter: { _id: { r: this.repo, h } },
            update: { $setOnInsert: { ...c, branch, pushedAt: now } },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    }
    await this.db
      .collection<PushDoc>("pushes")
      .insertOne({ repo: this.repo, branch, from, to, count: changesets.length, at: now });
  }
}

export async function cloudProvider(cfg: CloudConfig): Promise<StoreProvider & { db: Db }> {
  const mongo = new MongoClient(cfg.mongoUrl);
  await mongo.connect();
  const db = mongo.db(cfg.mongoDb ?? "ovc");
  await Promise.all([
    db.collection("changesets").createIndex({ "_id.r": 1, commitDate: -1 }),
    db.collection("pushes").createIndex({ repo: 1, at: -1 }),
  ]);
  const s3 = new S3Client({ ...cfg.s3 });
  const prefix = cfg.prefix ? cfg.prefix.replace(/\/*$/, "/") : "";
  const cache = new ObjectCache();
  return {
    kind: "cloud",
    db,
    async open(key) {
      return new CloudRepoStore(key, s3, prefix, db, cache);
    },
    async destroy(key) {
      if (!key || key.includes("..")) throw new Error(`invalid repository key: ${key}`);
      await Promise.all([
        db.collection<RefDoc>("refs").deleteMany({ "_id.r": key }),
        db.collection<ChangesetDoc>("changesets").deleteMany({ "_id.r": key }),
        db.collection<PushDoc>("pushes").deleteMany({ repo: key }),
      ]);
      // the trailing slash keeps repo "ab" from matching "abc/..."
      const keyPrefix = `${prefix}${key}/`;
      let continuationToken: string | undefined;
      do {
        const page = await s3.list({ prefix: keyPrefix, maxKeys: 1000, continuationToken });
        await mapLimit(page.contents ?? [], 32, (o) => s3.delete(o.key));
        continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
      } while (continuationToken);
    },
    close: () => mongo.close(),
  };
}

/** Reads the cloud store settings from the environment (see server/README or the chart). */
export function cloudConfigFromEnv(env = process.env): CloudConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`OVC_STORE=cloud needs ${k}`);
    return v;
  };
  return {
    mongoUrl: need("MONGO_URL"),
    mongoDb: env.MONGO_DB || "ovc",
    s3: {
      endpoint: need("S3_ENDPOINT"),
      bucket: need("S3_BUCKET"),
      accessKeyId: need("S3_ACCESS_KEY_ID"),
      secretAccessKey: need("S3_SECRET_ACCESS_KEY"),
      region: env.S3_REGION || "us-east-1",
    },
    prefix: env.S3_PREFIX || "",
  };
}
