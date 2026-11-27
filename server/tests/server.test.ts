import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/index.ts";
import { Repository } from "../../client/src/storage/repository.ts";

test("server API: init, status, commit, tree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovc-server-"));
  const server = createServer(dir, 0); // port 0 for random free port

  try {
    const base = `http://localhost:${server.port}`;

    // 1. Uninitialized status
    const s1: any = await fetch(`${base}/api/status`).then((r) => r.json());
    expect(s1.initialized).toBe(false);

    // 2. Init via API
    const initRes: any = await fetch(`${base}/api/init`, { method: "POST" }).then((r) => r.json());
    expect(initRes.success).toBe(true);

    // 3. Status after init
    const s2: any = await fetch(`${base}/api/status`).then((r) => r.json());
    expect(s2.initialized).toBe(true);

    // 4. Create file and commit
    await Bun.write(join(dir, "hello.txt"), "world");
    const commitRes: any = await fetch(`${base}/api/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "initial commit" }),
    }).then((r) => r.json());
    expect(commitRes.hash).toBeDefined();

    // 5. Tree API
    const treeRes: any = await fetch(`${base}/api/tree`).then((r) => r.json());
    expect(treeRes.tree.name).toBe("/");
    expect(treeRes.tree.children.length).toBe(1);
    expect(treeRes.tree.children[0].name).toBe("hello.txt");

    // 6. Diff API
    const diffRes: any = await fetch(`${base}/api/diff?commit=${commitRes.hash}`).then((r) => r.json());
    expect(diffRes.commit.hash).toBe(commitRes.hash);
    expect(diffRes.summary.filesCount).toBe(1);
    expect(diffRes.summary.additions).toBe(1);
    expect(diffRes.files[0].path).toBe("hello.txt");
    expect(diffRes.files[0].status).toBe("ADDED");
    expect(diffRes.files[0].hunks[0].type).toBe("add");
    expect(diffRes.files[0].hunks[0].text).toBe("world");

    // 7. Diff Steps API (Real Merkle Trace)
    const traceRes: any = await fetch(`${base}/api/diff-steps?commit=${commitRes.hash}`).then((r) => r.json());
    expect(traceRes.commit.hash).toBe(commitRes.hash);
    expect(traceRes.steps.length).toBeGreaterThan(0);
    expect(traceRes.steps[0].decisions[0].name).toBe("hello.txt");
    expect(traceRes.steps[0].decisions[0].decision).toBe("ADDED");
  } finally {
    server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
