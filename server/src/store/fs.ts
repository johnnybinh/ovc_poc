import { existsSync } from "node:fs";
import { join } from "node:path";
import { hasObject, readCompressed, readRaw, writeAtomic, writeCompressed } from "../../../client/src/storage/objects.ts";
import { Repository } from "../../../client/src/storage/repository.ts";
import { NotFound } from "./history.ts";
import type { RepoStore, StoreProvider } from "./types.ts";

/** Serializes ref updates per branch: the read-check-write below is atomic within this process. */
const locks = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

/** A repository in an ovc folder on disk. Single process only: refs are locked in memory. */
export class FsRepoStore implements RepoStore {
  constructor(readonly repo: Repository) {}

  async missing(hashes: string[]) {
    const out: string[] = [];
    for (const h of hashes) if (!(await hasObject(this.repo.ovc, h))) out.push(h);
    return out;
  }
  has(hash: string) {
    return hasObject(this.repo.ovc, hash);
  }
  async getCompressed(hash: string) {
    return (await this.has(hash)) ? readCompressed(this.repo.ovc, hash) : null;
  }
  async getRaw(hash: string) {
    return (await this.has(hash)) ? readRaw(this.repo.ovc, hash) : null;
  }
  putCompressed(hash: string, compressed: Uint8Array) {
    return writeCompressed(this.repo.ovc, hash, new Uint8Array(compressed));
  }

  getRef(branch: string) {
    return this.repo.readBranch(branch);
  }
  async listRefs() {
    const refs = new Map<string, string>();
    for (const b of (await this.repo.listBranches()).branches) {
      const h = await this.repo.readBranch(b);
      if (h) refs.set(b, h);
    }
    return refs;
  }
  casRef(branch: string, expected: string | null, next: string) {
    return withLock(`${this.repo.ovc}\0${branch}`, async () => {
      if ((await this.repo.readBranch(branch)) !== expected) return false;
      await writeAtomic(this.repo.branchPath(branch), next + "\n");
      return true;
    });
  }
  async defaultBranch() {
    return (await this.repo.currentBranch()) ?? "main";
  }
}

/**
 * `default` is the repository at `defaultDir` (the legacy single-repo server); `owner/repo` is the
 * ovc repository at `<reposDir>/owner/repo`, when `reposDir` is set and that folder exists.
 */
export function fsProvider(defaultDir: string, reposDir?: string): StoreProvider {
  return {
    kind: "fs",
    async open(key) {
      if (key === "default") return new FsRepoStore(await Repository.find(defaultDir));
      const dir = reposDir && join(reposDir, key);
      if (!dir || !existsSync(join(dir, ".ovc"))) throw new NotFound(`repository not found: ${key}`);
      return new FsRepoStore(await Repository.find(dir));
    },
  };
}
