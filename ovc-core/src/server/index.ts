import { computeLineDiff, diffTrees, findBlobHash, traceDiffTrees } from "../core/diff.ts";
import { flattenTree, type Entry, type TreeLoader } from "../core/merkle.ts";
import { hasObject, readBlob, readCommit, writeAtomic, writeCompressed, type Commit } from "../storage/objects.ts";
import { Repository } from "../storage/repository.ts";
import { childPath } from "../core/util.ts";
import { HTML_DASHBOARD } from "./dashboard.ts";

const PORT = Number(process.env.PORT || 3000);

type Ctx = { req: Request; url: URL; cwd: string };
type Route = { method?: "POST"; handle: (ctx: Ctx) => Promise<Response> };

const badRequest = (error: string) => Response.json({ error }, { status: 400 });

/** Turns any thrown error into a 400 `{ error }` response. */
const guarded =
  (handle: Route["handle"]): Route["handle"] =>
  (ctx) =>
    handle(ctx).catch((e) => badRequest((e as Error).message));

const parentTreeOf = async (repo: Repository, commit: Commit) =>
  commit.parent ? (await readCommit(repo.ovc, commit.parent)).treeHash : null;

async function readText(repo: Repository, blobHash: string | null): Promise<string> {
  if (!blobHash) return "";
  try {
    return new TextDecoder().decode(await readBlob(repo.ovc, blobHash));
  } catch {
    return "";
  }
}

// ------------------------------------------------------------------ dashboard API

async function status({ cwd }: Ctx) {
  try {
    const repo = await Repository.find(cwd);
    const head = await repo.headCommit();
    const headTree = await repo.headTree();
    const work = await repo.workingTree();
    const changes = await diffTrees(headTree, work.hash, repo.loader(work.trees));
    return Response.json({ initialized: true, root: repo.root, head, headTree, workingRoot: work.hash, changes });
  } catch {
    return Response.json({ initialized: false, root: cwd });
  }
}

async function init({ cwd }: Ctx) {
  const repo = await Repository.init(cwd);
  return Response.json({ success: true, ovc: repo.ovc });
}

async function commits({ cwd }: Ctx) {
  try {
    const repo = await Repository.find(cwd);
    const { branches } = await repo.listBranches();
    const branchesAt = new Map<string, string[]>();
    for (const b of branches) {
      const h = await repo.readBranch(b);
      if (h !== null) branchesAt.set(h, [...(branchesAt.get(h) ?? []), b]);
    }
    const currentBranch = await repo.currentBranch();
    const headCommit = await repo.headCommit();

    const list = [];
    for await (const [hash, c] of repo.log()) {
      list.push({ hash, ...c, branches: branchesAt.get(hash) || [], isHead: hash === headCommit });
    }
    return Response.json({ commits: list, currentBranch });
  } catch {
    return Response.json({ commits: [], currentBranch: null });
  }
}

async function diff({ cwd, url }: Ctx) {
  const repo = await Repository.find(cwd);
  const rev = url.searchParams.get("commit");
  if (!rev) return badRequest("Missing commit parameter");
  const hash = await repo.resolve(rev);
  const commit = await readCommit(repo.ovc, hash);
  const parentTree = await parentTreeOf(repo, commit);
  const loader = repo.loader();

  const changes = await diffTrees(parentTree, commit.treeHash, loader);
  const files = await Promise.all(
    changes.map(async (c) => {
      const oldBlobHash = await findBlobHash(parentTree, c.path, loader);
      const newBlobHash = await findBlobHash(commit.treeHash, c.path, loader);
      const hunks = computeLineDiff(await readText(repo, oldBlobHash), await readText(repo, newBlobHash));
      return {
        path: c.path,
        status: c.status,
        oldBlobHash,
        newBlobHash,
        additions: hunks.filter((h) => h.type === "add").length,
        deletions: hunks.filter((h) => h.type === "del").length,
        hunks,
      };
    }),
  );

  const sum = (key: "additions" | "deletions") => files.reduce((n, f) => n + f[key], 0);
  return Response.json({
    commit: { hash, ...commit },
    summary: { filesCount: files.length, additions: sum("additions"), deletions: sum("deletions") },
    files,
  });
}

async function diffSteps({ cwd, url }: Ctx) {
  const repo = await Repository.find(cwd);
  const rev = url.searchParams.get("commit");
  const hash = rev ? await repo.resolve(rev) : await repo.headCommit();
  if (!hash) return badRequest("No commit found");

  const commit = await readCommit(repo.ovc, hash);
  const parent = commit.parent ? await readCommit(repo.ovc, commit.parent) : null;
  const steps = await traceDiffTrees(parent?.treeHash ?? null, commit.treeHash, repo.loader());

  return Response.json({
    commit: { hash, ...commit },
    parentCommit: commit.parent ? { hash: commit.parent, ...parent } : null,
    steps,
  });
}

type TreeNode = {
  name: string;
  type: "blob" | "tree";
  hash: string;
  size?: number;
  status?: string;
  oldHash?: string;
  children?: TreeNode[];
};

/** Tree of a commit (vs. its parent) or of the working copy (vs. HEAD), each node tagged by status. */
async function tree({ cwd, url }: Ctx) {
  const repo = await Repository.find(cwd);
  const rev = url.searchParams.get("rev");
  let rootHash: string;
  let baseTreeHash: string | null;
  let loader: TreeLoader;

  if (rev) {
    const commit = await readCommit(repo.ovc, await repo.resolve(rev));
    rootHash = commit.treeHash;
    baseTreeHash = await parentTreeOf(repo, commit);
    loader = repo.loader();
  } else {
    const work = await repo.workingTree();
    rootHash = work.hash;
    baseTreeHash = await repo.headTree();
    loader = repo.loader(work.trees);
  }

  const base =
    baseTreeHash && baseTreeHash !== rootHash ? await flattenTree(baseTreeHash, loader) : new Map<string, Entry>();
  const summary = { modified: 0, added: 0, reused: 0 };

  const statusOf = (e: Entry, old: Entry | undefined) => {
    if (!baseTreeHash) return "INITIAL";
    if (!old) {
      summary.added++;
      return "ADDED";
    }
    if (old.hash === e.hash) {
      summary.reused++;
      return "REUSED";
    }
    summary.modified++;
    return "MODIFIED";
  };

  async function build(hash: string, name: string, path: string): Promise<TreeNode> {
    const children = await Promise.all(
      (await loader(hash)).map(async (e): Promise<TreeNode> => {
        const fullPath = childPath(path, e.name);
        const old = baseTreeHash ? base.get(fullPath) : undefined;
        const status = statusOf(e, old);
        const oldHash = old?.hash;
        if (e.type === "tree") return { ...(await build(e.hash, e.name, fullPath)), status, oldHash };
        return { name: e.name, type: "blob", hash: e.hash, size: e.size, status, oldHash };
      }),
    );
    return { name, type: "tree", hash, children };
  }

  return Response.json({ rootHash, baseTreeHash, tree: await build(rootHash, "/", ""), summary });
}

async function commit({ cwd, req }: Ctx) {
  const repo = await Repository.find(cwd);
  const { message } = (await req.json()) as { message?: string };
  if (!message?.trim()) return badRequest("Commit message required");
  const hash = await repo.commit(message.trim());
  return Response.json({ hash, message: hash ? "Committed" : "Nothing to commit" });
}

// ------------------------------------------------------------------ sync API (used by `ovc push`)

async function syncRef({ cwd, url }: Ctx) {
  const repo = await Repository.find(cwd);
  const branch = url.searchParams.get("branch") || "main";
  return Response.json({ branch, commit: await repo.readBranch(branch) });
}

async function checkObjects({ cwd, req }: Ctx) {
  const repo = await Repository.find(cwd);
  const { hashes } = (await req.json()) as { hashes: string[] };
  const missing: string[] = [];
  for (const h of hashes) if (!(await hasObject(repo.ovc, h))) missing.push(h);
  return Response.json({ missing });
}

async function uploadObjects({ cwd, req }: Ctx) {
  const repo = await Repository.find(cwd);
  const { objects } = (await req.json()) as { objects: Array<{ hash: string; data: string }> };
  for (const { hash, data } of objects) {
    await writeCompressed(repo.ovc, hash, new Uint8Array(Buffer.from(data, "base64")));
  }
  return Response.json({ success: true, count: objects.length });
}

async function updateRef({ cwd, req }: Ctx) {
  const repo = await Repository.find(cwd);
  const { branch, commit } = (await req.json()) as { branch: string; commit: string };
  if (!commit || !(await hasObject(repo.ovc, commit))) {
    return badRequest(`Commit object ${commit} not found on server`);
  }
  await writeAtomic(repo.branchPath(branch), commit + "\n");
  return Response.json({ success: true, branch, commit });
}

// ------------------------------------------------------------------ server

const ROUTES: Record<string, Route> = {
  "/api/status": { handle: status },
  "/api/init": { method: "POST", handle: guarded(init) },
  "/api/commits": { handle: commits },
  "/api/diff": { handle: guarded(diff) },
  "/api/diff-steps": { handle: guarded(diffSteps) },
  "/api/tree": { handle: guarded(tree) },
  "/api/commit": { method: "POST", handle: guarded(commit) },
  "/api/sync/ref": { handle: guarded(syncRef) },
  "/api/sync/check-objects": { method: "POST", handle: guarded(checkObjects) },
  "/api/sync/upload-objects": { method: "POST", handle: guarded(uploadObjects) },
  "/api/sync/update-ref": { method: "POST", handle: guarded(updateRef) },
};

export function createServer(cwd = process.cwd(), port = PORT) {
  return Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const route = ROUTES[url.pathname];
      if (route && (!route.method || route.method === req.method)) return route.handle({ req, url, cwd });

      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(HTML_DASHBOARD, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
}

if (import.meta.main) {
  const server = createServer();
  console.log(`🚀 OVC Server listening on http://localhost:${server.port}`);
}
