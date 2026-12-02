import { join } from "node:path";
import { hasObject, readRaw, writeCompressed } from "../../client/src/storage/objects.ts";
import { hasAncestor } from "../../client/src/storage/sync.ts";
import { allows, type Role, type Store, type User } from "./db.ts";

/**
 * Many users, many repos: `/<owner>/<repo>/api/...`. Who you are comes from the bearer token,
 * what you may do from your role in the repo (MongoDB). Objects stay on disk, one folder per repo.
 */
export function hostedHandler(store: Store, dataDir: string) {
  const objectsDir = (repoId: string) => join(dataDir, "repos", repoId); // objects live in <dir>/objects

  return async function handle(req: Request, url: URL): Promise<Response | null> {
    // for the container healthcheck: no token, and healthy only while MongoDB answers
    if (url.pathname === "/api/health") {
      return store.ping().then(
        () => Response.json({ ok: true }),
        () => Response.json({ ok: false }, { status: 503 }),
      );
    }
    const m = url.pathname.match(/^\/([^/]+)\/([^/]+)\/api\/(sync\/ref|sync\/check-objects|sync\/upload-objects|sync\/update-ref|objects\/[0-9a-f]{64})$/);
    if (!m) return null;
    const [, owner, name, route] = m as unknown as [string, string, string, string];

    const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const user = token ? await store.userForToken(token) : null;
    if (!user) return Response.json({ error: "authentication required: run ovc login" }, { status: 401 });

    // reads need "read", everything that changes the repo needs "write"
    const need: Role = route === "sync/ref" || route.startsWith("objects/") || route === "sync/check-objects" ? "read" : "write";
    const access = await store.access(owner, name, user._id);
    // a repo you can't see answers like one that doesn't exist
    if (!access) return Response.json({ error: `repository ${owner}/${name} not found` }, { status: 404 });
    if (!allows(access.role, need)) return Response.json({ error: `you have ${access.role} access to ${owner}/${name}` }, { status: 403 });

    const repoId = access.repo._id;
    const ovc = objectsDir(repoId.toHexString());
    try {
      return await run(route, req, url, ovc, repoId, user);
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 400 });
    }
  };

  async function run(route: string, req: Request, url: URL, ovc: string, repoId: User["_id"], user: User) {
    if (route.startsWith("objects/")) {
      const hash = route.slice("objects/".length);
      if (!(await hasObject(ovc, hash))) return new Response("Not Found", { status: 404 });
      return new Response(await readRaw(ovc, hash));
    }
    switch (route) {
      case "sync/ref": {
        const branch = url.searchParams.get("branch") || "main";
        return Response.json({ branch, commit: await store.getRef(repoId, branch) });
      }
      case "sync/check-objects": {
        const { hashes } = (await req.json()) as { hashes: string[] };
        const missing: string[] = [];
        for (const h of hashes) if (!(await hasObject(ovc, h))) missing.push(h);
        return Response.json({ missing });
      }
      case "sync/upload-objects": {
        const { objects } = (await req.json()) as { objects: Array<{ hash: string; data: string }> };
        // shortcut: stored as sent, not re-hashed; a writer could store bad bytes under a hash in their own repo
        for (const { hash, data } of objects) await writeCompressed(ovc, hash, new Uint8Array(Buffer.from(data, "base64")));
        return Response.json({ success: true, count: objects.length });
      }
      case "sync/update-ref": {
        const { branch, commit, expectedOldCommit = null } = (await req.json()) as {
          branch: string;
          commit: string;
          expectedOldCommit?: string | null;
        };
        if (!branch || !commit || !(await hasObject(ovc, commit))) {
          return Response.json({ error: `Commit object ${commit} not found on server` }, { status: 400 });
        }
        // only fast-forwards, so nobody's commits are dropped from the branch
        if (!(await hasAncestor(ovc, commit, expectedOldCommit)) || !(await store.casRef(repoId, branch, expectedOldCommit, commit, user._id))) {
          return Response.json({ error: `${branch} has new commits on the server; fetch them first` }, { status: 409 });
        }
        return Response.json({ success: true, branch, commit });
      }
    }
    return new Response("Not Found", { status: 404 });
  }
}
