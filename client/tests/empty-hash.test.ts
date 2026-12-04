import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_HASH, sha256 } from "../src/core/hash.ts";
import { treeHash } from "../src/core/merkle.ts";
import { BlobStore } from "../src/core/store.ts";
import { readBlob, readTree, writeBlob, writeTree } from "../src/storage/objects.ts";
import { overlappingMount } from "../src/core/ipc.ts";

// An empty file and an empty tree hash to the same value, so the object stored under it may be either.
test("the empty blob and the empty tree share a hash", () => {
  expect(sha256("")).toBe(EMPTY_HASH);
  expect(treeHash([])).toBe(EMPTY_HASH);
});

test("a mount reads an empty file even when the server sends the empty tree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovc-empty-"));
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ type: "tree", entries: [] }))) as any;
  try {
    const path = await new BlobStore("http://unused.invalid", join(dir, "blobs")).fetch(EMPTY_HASH);
    expect(readFileSync(path).length).toBe(0);
  } finally {
    globalThis.fetch = original;
    await rm(dir, { recursive: true, force: true });
  }
});

test("local reads of the shared hash return the right kind of object", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovc-empty-"));
  try {
    await writeTree(dir, EMPTY_HASH, []); // stored first, so the empty blob write is skipped
    await writeBlob(dir, EMPTY_HASH, new Uint8Array());
    expect((await readBlob(dir, EMPTY_HASH)).length).toBe(0);
    expect(await readTree(dir, EMPTY_HASH)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// mounting inside (or over) a mount makes the daemon call into its own FUSE filesystem and hang
test("a mountpoint inside or around an existing mount is refused", () => {
  const mounts = ["/w/a", "/w/x/y"];
  expect(overlappingMount("/w/a/b", mounts)).toBe("/w/a");
  expect(overlappingMount("/w/x", mounts)).toBe("/w/x/y");
  expect(overlappingMount("/w/ab", mounts)).toBeUndefined();
  expect(overlappingMount("/w/b", mounts)).toBeUndefined();
});
