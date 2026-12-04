/**
 * The cloud store against a real MongoDB + S3 (MinIO). Skipped unless OVC_TEST_MONGO_URL is set:
 *
 *   docker run -d --name ovc-test-mongo -p 127.0.0.1:27018:27017 mongo:8
 *   docker run -d --name ovc-test-minio -p 127.0.0.1:9100:9000 \
 *     -e MINIO_ROOT_USER=ovctest -e MINIO_ROOT_PASSWORD=ovctest-secret quay.io/minio/minio server /data
 *   docker exec ovc-test-minio sh -c 'mc alias set l http://127.0.0.1:9000 ovctest ovctest-secret && mc mb l/ovc-objects-test'
 *   OVC_TEST_MONGO_URL='mongodb://127.0.0.1:27018/?directConnection=true' bun test tests/cloud.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "bun";
import { MongoClient } from "mongodb";
import { writeAtomic, writeCommit, readCommit as readLocal, type ChangesetV2 } from "../../client/src/storage/objects.ts";
import { Repository } from "../../client/src/storage/repository.ts";
import { fetchHistory, push } from "../../client/src/storage/sync.ts";
import { createServer } from "../src/index.ts";
import { cloudProvider } from "../src/store/cloud.ts";
import { fsProvider } from "../src/store/fs.ts";
import type { StoreProvider } from "../src/store/types.ts";

const MONGO = process.env.OVC_TEST_MONGO_URL;
const s3cfg = {
  endpoint: process.env.OVC_TEST_S3_ENDPOINT ?? "http://127.0.0.1:9100",
  bucket: process.env.OVC_TEST_S3_BUCKET ?? "ovc-objects-test",
  accessKeyId: process.env.OVC_TEST_S3_KEY ?? "ovctest",
  secretAccessKey: process.env.OVC_TEST_S3_SECRET ?? "ovctest-secret",
};
const run = Date.now().toString(36);
const dbName = `ovc_test_${run}`;
const prefix = `test-${run}/`;

const tmp: string[] = [];
const newRepo = async () => {
  const d = await mkdtemp(join(tmpdir(), "ovc-cloud-"));
  tmp.push(d);
  return Repository.init(d);
};
const write = (r: Repository, p: string, s: string) => Bun.write(join(r.root, p), s);
const commitAll = async (r: Repository, msg: string) => {
  await r.add(["."]);
  return (await r.commit(msg))!;
};
/** A fresh clone: history only, as `ovc clone` does. */
const cloneOf = async (url: string) => {
  const r = await newRepo();
  const head = await fetchHistory(r, url);
  await writeAtomic(r.branchPath("main"), head + "\n");
  await r.resetIndexToTree((await readLocal(r.ovc, head)).treeHash);
  return r;
};

/** Shared behaviour for both stores. */
function storeSuite(name: string, makeProvider: () => Promise<StoreProvider>, url: (base: string) => string) {
  describe(name, () => {
    let provider: StoreProvider;
    let server: ReturnType<typeof createServer>;
    let remote: string;

    beforeAll(async () => {
      provider = await makeProvider();
      server = createServer(tmpdir(), 0, false, provider);
      remote = url(`http://localhost:${server.port}`);
    });
    afterAll(async () => {
      server.stop(true);
      await provider.close?.();
    });

    test("push, then a clone sees the same history", async () => {
      const a = await newRepo();
      await write(a, "a.txt", "hello");
      await write(a, "src/b.txt", "b");
      const c1 = await commitAll(a, "first");
      expect((await push(a, remote)).pushed).toBe(true);
      await write(a, "a.txt", "hello 2");
      const c2 = await commitAll(a, "second");
      expect((await push(a, remote)).pushed).toBe(true);

      const b = await cloneOf(remote);
      const log: string[] = [];
      for await (const [h] of b.log()) log.push(h);
      expect(log).toEqual([c2, c1]);

      const commits: any = await fetch(`${remote}/api/commits`).then((r) => r.json());
      expect(commits.commits.map((c: any) => c.hash)).toEqual([c2, c1]);
      expect(commits.commits[0].fileChanges).toEqual([
        expect.objectContaining({ path: "a.txt", status: "M" }),
      ]);
      const diff: any = await fetch(`${remote}/api/diff?commit=${c2.slice(0, 8)}`).then((r) => r.json());
      expect(diff.files[0].hunks.some((h: any) => h.type === "add" && h.text === "hello 2")).toBe(true);

      // a branch with its own commit is listed, though main's history never reaches it
      await write(a, "f.txt", "feature");
      const c3 = await commitAll(a, "on feature");
      expect((await push(a, remote, "feature")).pushed).toBe(true);
      const refs: any = await fetch(`${remote}/api/refs`).then((r) => r.json());
      expect(refs.branches).toEqual([
        { name: "feature", commit: c3 },
        { name: "main", commit: c2 },
      ]);
    });

    test("two pushes racing from the same base: exactly one wins, the other gets 409", async () => {
      const base = await newRepo();
      await write(base, "x", "0");
      await commitAll(base, "base");
      await push(base, `${remote.replace(/\/[^/]+$/, "")}/race`);
      const raceUrl = `${remote.replace(/\/[^/]+$/, "")}/race`;
      const [p, q] = [await cloneOf(raceUrl), await cloneOf(raceUrl)];
      await write(p, "x", "p");
      await write(q, "x", "q");
      const [cp, cq] = [await commitAll(p, "p"), await commitAll(q, "q")];
      const results = await Promise.allSettled([push(p, raceUrl), push(q, raceUrl)]);
      const ok = results.filter((r) => r.status === "fulfilled");
      const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(ok.length).toBe(1);
      expect(failed.length).toBe(1);
      expect(String(failed[0]!.reason)).toContain("fetch them first");
      const ref: any = await fetch(`${raceUrl}/api/sync/ref`).then((r) => r.json());
      expect([cp, cq]).toContain(ref.commit);
    });

    test("an object that does not match its hash is rejected", async () => {
      const res = await fetch(`${remote}/api/sync/upload-objects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          objects: [{ hash: "a".repeat(64), data: Buffer.from(Bun.deflateSync(new TextEncoder().encode("evil"))).toString("base64") }],
        }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error).toContain("does not match");
    });

    test("a changeset whose fileChanges lie about its tree is rejected and the ref stays", async () => {
      const r = await cloneOf(remote);
      const before: any = await fetch(`${remote}/api/sync/ref`).then((x) => x.json());
      await write(r, "lie.txt", "x");
      const honest = await commitAll(r, "honest");
      const c = (await readLocal(r.ovc, honest)) as ChangesetV2;
      const forged = await writeCommit(r.ovc, { ...c, message: "forged", fileChanges: [] });
      await writeAtomic(r.branchPath("main"), forged + "\n");
      await expect(push(r, remote)).rejects.toThrow("fileChanges do not match");
      const after: any = await fetch(`${remote}/api/sync/ref`).then((x) => x.json());
      expect(after.commit).toBe(before.commit);
    });

    test("bad names and branches are refused", async () => {
      expect((await fetch(`${remote.replace(/\/[^/]+$/, "")}/..%2F/api/sync/ref`)).status).toBe(400);
      expect((await fetch(`${remote}/api/sync/ref?branch=../../x`)).status).toBe(400);
      expect((await fetch(`${remote}/api/objects/nothex`)).status).toBe(400);
      expect((await fetch(`${remote}/api/objects/${"b".repeat(64)}`)).status).toBe(404);
    });
  });
}

let fsRoot: string;
storeSuite(
  "fs store, /<owner>/<repo> routes",
  async () => {
    fsRoot = await mkdtemp(join(tmpdir(), "ovc-fsrepos-"));
    tmp.push(fsRoot);
    for (const name of ["demo", "race"]) await Repository.init(join(fsRoot, "alice", name));
    return fsProvider(tmpdir(), fsRoot);
  },
  (base) => `${base}/alice/demo`,
);

describe.skipIf(!MONGO)("cloud store", () => {
  storeSuite(
    "MongoDB + S3",
    () => cloudProvider({ mongoUrl: MONGO!, mongoDb: dbName, s3: s3cfg, prefix }),
    (base) => `${base}/alice/demo`,
  );

  test("objects live under <prefix><repo>/ and changesets/pushes are recorded", async () => {
    const s3 = new S3Client(s3cfg);
    const listed = await s3.list({ prefix: `${prefix}alice/demo/` });
    expect(listed.contents?.length ?? 0).toBeGreaterThan(0);
    const mongo = await new MongoClient(MONGO!).connect();
    try {
      const db = mongo.db(dbName);
      expect(await db.collection("changesets").countDocuments({ "_id.r": "alice/demo" })).toBeGreaterThanOrEqual(2);
      expect(await db.collection("pushes").countDocuments({ repo: "alice/race" })).toBe(2);
      expect(await db.collection("refs").countDocuments({ "_id.r": "alice/race" })).toBe(1);
    } finally {
      await mongo.db(dbName).dropDatabase();
      await mongo.close();
    }
  });
});

afterAll(async () => {
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  if (MONGO) {
    const s3 = new S3Client(s3cfg);
    for (const o of (await s3.list({ prefix, maxKeys: 1000 })).contents ?? []) await s3.delete(o.key);
  }
});
