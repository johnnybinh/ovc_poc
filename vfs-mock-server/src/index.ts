import { readdirSync, statSync } from "fs";
import { join, relative } from "path";

const FIXTURES_DIR = join(import.meta.dir, "..", "fixtures");
const PORT = Number(process.env.PORT ?? 8787);

interface TreeEntry {
  path: string; // posix-style relative path, e.g. "docs/guide.md"
  size: number;
  mode: number; // 0o100644
  blobId: string; // same as path; fixtures dir is the content store
}

function walk(dir: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      entries.push(...walk(full));
    } else {
      const relPath = relative(FIXTURES_DIR, full).split("/").join("/");
      entries.push({ path: relPath, size: stat.size, mode: 0o100644, blobId: relPath });
    }
  }
  return entries;
}

function safeBlobPath(blobId: string): string | null {
  // reject traversal outside FIXTURES_DIR
  const full = join(FIXTURES_DIR, blobId);
  if (!full.startsWith(FIXTURES_DIR + "/") && full !== FIXTURES_DIR) return null;
  return full;
}

function logged(handler: (req: Request) => Response | Promise<Response>) {
  return async (req: Request) => {
    const res = await handler(req);
    console.log(`${req.method} ${new URL(req.url).pathname} -> ${res.status}`);
    return res;
  };
}

Bun.serve({
  port: PORT,
  routes: {
    "/tree": {
      GET: logged(() => Response.json({ entries: walk(FIXTURES_DIR) })),
    },
    "/blob/*": {
      GET: logged((req) => {
        const id = decodeURIComponent(new URL(req.url).pathname.slice("/blob/".length));
        const full = safeBlobPath(id);
        if (!full) return new Response("not found", { status: 404 });
        const file = Bun.file(full);
        return file.exists().then((ok) =>
          ok ? new Response(file) : new Response("not found", { status: 404 }),
        );
      }),
    },
  },
});

console.log(`ovc mock server listening on http://localhost:${PORT}`);
