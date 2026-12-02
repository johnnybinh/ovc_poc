import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveToken } from "../../client/src/core/auth.ts";
import { Repository } from "../../client/src/storage/repository.ts";
import { fetchBlobs, fetchHistory, push } from "../../client/src/storage/sync.ts";
import { Store } from "../src/db.ts";
import { hostedHandler } from "../src/hosted.ts";
import { createServer } from "../src/index.ts";

// needs a MongoDB: MONGODB_TEST_URI=mongodb://127.0.0.1:27099 bun test
const uri = process.env.MONGODB_TEST_URI;
const it = uri ? test : test.skip;

let store: Store;
let server: ReturnType<typeof createServer>;
let base: string;
const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "ovc-hosted-"));
  dirs.push(d);
  return d;
};

beforeAll(async () => {
  if (!uri) return;
  // keep the test's tokens out of the real ~/.ovc
  process.env.OVC_HOME = await tmp();
  store = await Store.connect(`${uri}/ovc_test_${Date.now()}`);
  server = createServer(await tmp(), 0, false, hostedHandler(store, await tmp()));
  base = `http://localhost:${server.port}`;
});

afterAll(async () => {
  if (!uri) return;
  server.stop(true);
  await (store as any).db.dropDatabase();
  await store.close();
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function commitFile(repo: Repository, path: string, text: string, msg: string) {
  await Bun.write(join(repo.root, path), text);
  await repo.add(["."]);
  return (await repo.commit(msg))!;
}

it("only members get in, readers can't push, and two users share a repo", async () => {
  const alice = await store.addUser("alice");
  const bob = await store.addUser("bob");
  const eve = await store.addUser("eve");
  const aliceToken = await store.addToken(alice._id);
  const bobToken = await store.addToken(bob._id);
  const eveToken = await store.addToken(eve._id);
  const repo = await store.addRepo(alice, "game");
  await store.grant(repo._id, bob._id, "read");
  const url = `${base}/alice/game`;

  const a = await Repository.init(await tmp());
  const head = await commitFile(a, "f.txt", "hello", "first");

  // no token
  await expect(push(a.ovc, head, url)).rejects.toThrow("401");
  // a stranger sees nothing, not even that the repo exists
  saveToken(base, eveToken);
  await expect(push(a.ovc, head, url)).rejects.toThrow("404");
  // a reader can read but not push
  saveToken(base, bobToken);
  await expect(push(a.ovc, head, url)).rejects.toThrow("403");

  saveToken(base, aliceToken);
  expect((await push(a.ovc, head, url)).pushed).toBe(true);
  expect(await store.getRef(repo._id, "main")).toBe(head);

  // bob, now a writer, pulls alice's commit and pushes on top of it
  await store.grant(repo._id, bob._id, "write");
  saveToken(base, bobToken);
  const b = await Repository.init(await tmp());
  const target = await fetchHistory(b.ovc, url);
  await b.pullTo(target, (h) => fetchBlobs(b.ovc, url, h));
  expect(await Bun.file(join(b.root, "f.txt")).text()).toBe("hello");
  const bobHead = await commitFile(b, "g.txt", "bob", "bob's");
  expect((await push(b.ovc, bobHead, url)).pushed).toBe(true);

  // alice's stale push is refused instead of dropping bob's commit
  saveToken(base, aliceToken);
  const stale = await commitFile(a, "f.txt", "changed", "alice again");
  await expect(push(a.ovc, stale, url)).rejects.toThrow("has new commits on the server");
  expect(await store.getRef(repo._id, "main")).toBe(bobHead);
});

it("two pushes racing for the same branch: exactly one wins", async () => {
  const carol = await store.addUser("carol");
  const repo = await store.addRepo(carol, "race");
  const results = await Promise.all(
    ["a", "b", "c", "d"].map((c) => store.casRef(repo._id, "main", null, c.repeat(64), carol._id)),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = await store.getRef(repo._id, "main");
  const next = await Promise.all(["e", "f"].map((c) => store.casRef(repo._id, "main", winner, c.repeat(64), carol._id)));
  expect(next.filter(Boolean)).toHaveLength(1);
});

it("repos are isolated: objects of one repo can't be read through another", async () => {
  const dan = await store.addUser("dan");
  await store.addRepo(dan, "one");
  await store.addRepo(dan, "two");
  const token = await store.addToken(dan._id);
  saveToken(base, token);
  const r = await Repository.init(await tmp());
  const head = await commitFile(r, "secret.txt", "s3cret", "s");
  await push(r.ovc, head, `${base}/dan/one`);
  const res = await fetch(`${base}/dan/two/api/objects/${head}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(404);
});
