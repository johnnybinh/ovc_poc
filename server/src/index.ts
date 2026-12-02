import { computeLineDiff, diffTrees, findBlobHash, traceDiffTrees } from "../../client/src/core/diff.ts";
import { flattenTree, type Entry, type TreeLoader } from "../../client/src/core/merkle.ts";
import {
  hasObject,
  readBlob,
  readCommit,
  readRaw,
  writeAtomic,
  writeCompressed,
  type Commit,
} from "../../client/src/storage/objects.ts";
import { Repository } from "../../client/src/storage/repository.ts";
import { hasAncestor } from "../../client/src/storage/sync.ts";
import { childPath } from "../../client/src/core/util.ts";
import { HTML_DASHBOARD } from "./dashboard.ts";
import { Store } from "./db.ts";
import { hostedHandler } from "./hosted.ts";

const PORT = Number(process.env.PORT || 3000);

type Ctx = { req: Request; url: URL; cwd: string };
type Route = { method?: "POST"; handle: (ctx: Ctx) => Promise<Response> };

const badRequest = (error: string) => Response.json({ error }, { status: 400 });

/** Turns any thrown error into a 400 `{ error }` response. */
const guarded =
  (handle: Route["handle"]): Route["handle"] =>
  (ctx) =>
    handle(ctx).catch((e) => badRequest((e as Error).message));

// merge commits are shown against their first parent, like `git diff <merge>^`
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
  const { branch, commit, expectedOldCommit } = (await req.json()) as {
    branch: string;
    commit: string;
    expectedOldCommit?: string | null;
  };
  if (!commit || !(await hasObject(repo.ovc, commit))) {
    return badRequest(`Commit object ${commit} not found on server`);
  }
  // only fast-forwards: the server's commit must be in the pushed history, or its commits would be lost
  // shortcut: read-then-write isn't atomic, two pushes in the same instant can still race
  const current = await repo.readBranch(branch);
  if ((expectedOldCommit ?? null) !== current || !(await hasAncestor(repo.ovc, commit, current))) {
    return Response.json({ error: `${branch} has new commits on the server; fetch them first` }, { status: 409 });
  }
  await writeAtomic(repo.branchPath(branch), commit + "\n");
  return Response.json({ success: true, branch, commit });
}

/** GET /api/objects/<hash>: one object's uncompressed bytes. Mounts fetch file contents and trees with it. */
async function object({ cwd, url }: Ctx) {
  const repo = await Repository.find(cwd);
  const hash = url.pathname.slice("/api/objects/".length);
  if (!(await hasObject(repo.ovc, hash))) return new Response("Not Found", { status: 404 }); // throws on a non-hash
  return new Response(await readRaw(repo.ovc, hash));
}

// ------------------------------------------------------------------ server

const ROUTES: Record<string, Route> = {
  "/api/health": { handle: async () => Response.json({ ok: true }) },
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

/** Prints one line per request; failed requests also get the error message the client received. */
async function logRequest(req: Request, url: URL, res: Response) {
  let line = `${req.method} ${url.pathname}${url.search} -> ${res.status}`;
  if (res.status >= 400) line += `  ${await res.clone().text()}`;
  console.log(line);
}

type Hosted = ReturnType<typeof hostedHandler>;

/**
 * Without `hosted`: one repository at `cwd`, no accounts (local use, SSH tunnel).
 * With it: many users and repos at /<owner>/<repo>/api/..., and the single-repo API is off.
 */
export function createServer(cwd = process.cwd(), port = PORT, log = false, hosted?: Hosted) {
  return Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const res = hosted
        ? ((await hosted(req, url)) ?? Response.json({ error: "Not Found" }, { status: 404 }))
        : await dispatch(req, url);
      if (log) await logRequest(req, url, res);
      return res;
    },
  });

  async function dispatch(req: Request, url: URL): Promise<Response> {
    const route = ROUTES[url.pathname];
    if (route && (!route.method || route.method === req.method)) return route.handle({ req, url, cwd });
    if (url.pathname.startsWith("/api/objects/") && req.method === "GET") return guarded(object)({ req, url, cwd });

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(HTML_DASHBOARD, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("Not Found", { status: 404 });
  }
}

if (import.meta.main) {
  // usage: bun src/index.ts [<repo dir>]  (defaults to the current directory)
  // with MONGODB_URI set, <repo dir> is the data folder holding every hosted repo
  const repoDir = process.argv[2] ?? process.cwd();
  if (process.env.MONGODB_URI) {
    const store = await Store.connect(process.env.MONGODB_URI);
    const server = createServer(repoDir, PORT, true, hostedHandler(store, repoDir));
    console.log(`🚀 OVC Server (hosted, MongoDB) listening on http://localhost:${server.port}`);
    console.log(`Repository data in: ${repoDir}/repos`);
  } else {
    const server = createServer(repoDir, PORT, true);
    console.log(`🚀 OVC Server listening on http://localhost:${server.port}`);
    console.log(`Serving repository at: ${repoDir}`);
    Repository.find(repoDir).catch(() =>
      console.log(`⚠️  ${repoDir} is not an ovc repository; requests will fail. Pass a repo folder: bun src/index.ts <repo>`),
    );
  }
}
