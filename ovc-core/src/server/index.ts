import { computeLineDiff, diffTrees, findBlobHash, traceDiffTrees, type Change } from "../core/diff.ts";
import type { Entry } from "../core/merkle.ts";
import { hasObject, readBlob, readCommit, readTree, writeCompressed } from "../storage/objects.ts";
import { Repository } from "../storage/repository.ts";

const PORT = Number(process.env.PORT || 3000);

export function createServer(cwd = process.cwd(), port = PORT) {
  return Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);

      // API Routes
      if (url.pathname === "/api/status") {
        try {
          const repo = await Repository.find(cwd);
          const head = await repo.headCommit();
          const headTree = await repo.headTree();
          const work = await repo.workingTree();
          const changes = await diffTrees(headTree, work.hash, repo.loader(work.trees));
          return Response.json({
            initialized: true,
            root: repo.root,
            head,
            headTree,
            workingRoot: work.hash,
            changes,
          });
        } catch {
          return Response.json({ initialized: false, root: cwd });
        }
      }

      if (url.pathname === "/api/init" && req.method === "POST") {
        try {
          const repo = await Repository.init(cwd);
          return Response.json({ success: true, ovc: repo.ovc });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      if (url.pathname === "/api/commits") {
        try {
          const repo = await Repository.find(cwd);
          const { branches } = await repo.listBranches();
          const branchPointers = new Map<string, string[]>();
          for (const b of branches) {
            const file = Bun.file(`${repo.ovc}/refs/heads/${b}`);
            if (await file.exists()) {
              const h = (await file.text()).trim();
              const list = branchPointers.get(h) || [];
              list.push(b);
              branchPointers.set(h, list);
            }
          }
          const currentBranch = await repo.currentBranch();
          const headCommit = await repo.headCommit();

          const list = [];
          for await (const [hash, c] of repo.log()) {
            list.push({
              hash,
              ...c,
              branches: branchPointers.get(hash) || [],
              isHead: hash === headCommit,
            });
          }
          return Response.json({ commits: list, currentBranch });
        } catch {
          return Response.json({ commits: [], currentBranch: null });
        }
      }

      if (url.pathname === "/api/diff") {
        try {
          const repo = await Repository.find(cwd);
          const commitHash = url.searchParams.get("commit");
          if (!commitHash) {
            return Response.json({ error: "Missing commit parameter" }, { status: 400 });
          }
          const fullHash = await repo.resolve(commitHash);
          const commit = await readCommit(repo.ovc, fullHash);

          let parentTreeHash: string | null = null;
          if (commit.parent) {
            const parentCommit = await readCommit(repo.ovc, commit.parent);
            parentTreeHash = parentCommit.treeHash;
          }

          const loader = repo.loader();
          const changes = await diffTrees(parentTreeHash, commit.treeHash, loader);
          const textDecoder = new TextDecoder();
          let totalAdditions = 0;
          let totalDeletions = 0;

          const files = await Promise.all(
            changes.map(async (c) => {
              const oldBlobHash = await findBlobHash(parentTreeHash, c.path, loader);
              const newBlobHash = await findBlobHash(commit.treeHash, c.path, loader);

              let oldText = "";
              let newText = "";

              if (oldBlobHash) {
                try {
                  oldText = textDecoder.decode(await readBlob(repo.ovc, oldBlobHash));
                } catch {}
              }
              if (newBlobHash) {
                try {
                  newText = textDecoder.decode(await readBlob(repo.ovc, newBlobHash));
                } catch {}
              }

              const hunks = computeLineDiff(oldText, newText);
              const adds = hunks.filter((h) => h.type === "add").length;
              const dels = hunks.filter((h) => h.type === "del").length;
              totalAdditions += adds;
              totalDeletions += dels;

              return {
                path: c.path,
                status: c.status,
                oldBlobHash,
                newBlobHash,
                additions: adds,
                deletions: dels,
                hunks,
              };
            })
          );

          return Response.json({
            commit: { hash: fullHash, ...commit },
            summary: {
              filesCount: files.length,
              additions: totalAdditions,
              deletions: totalDeletions,
            },
            files,
          });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      if (url.pathname === "/api/diff-steps") {
        try {
          const repo = await Repository.find(cwd);
          const commitParam = url.searchParams.get("commit");
          const commitHash = commitParam ? await repo.resolve(commitParam) : await repo.headCommit();
          if (!commitHash) {
            return Response.json({ error: "No commit found" }, { status: 400 });
          }

          const commit = await readCommit(repo.ovc, commitHash);
          let parentTreeHash: string | null = null;
          let parentCommit: any = null;

          if (commit.parent) {
            parentCommit = await readCommit(repo.ovc, commit.parent);
            parentTreeHash = parentCommit.treeHash;
          }

          const loader = repo.loader();
          const steps = await traceDiffTrees(parentTreeHash, commit.treeHash, loader);

          return Response.json({
            commit: { hash: commitHash, ...commit },
            parentCommit: commit.parent ? { hash: commit.parent, ...parentCommit } : null,
            steps,
          });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      if (url.pathname === "/api/tree") {
        try {
          const repo = await Repository.find(cwd);
          const rev = url.searchParams.get("rev");
          let rootHash: string | null = null;
          let baseTreeHash: string | null = null;
          let loader: (h: string) => Promise<Entry[]>;

          if (rev) {
            const commitHash = await repo.resolve(rev);
            const commit = await readCommit(repo.ovc, commitHash);
            rootHash = commit.treeHash;
            if (commit.parent) {
              const parentCommit = await readCommit(repo.ovc, commit.parent);
              baseTreeHash = parentCommit.treeHash;
            }
            loader = repo.loader();
          } else {
            const work = await repo.workingTree();
            rootHash = work.hash;
            baseTreeHash = await repo.headTree();
            loader = repo.loader(work.trees);
          }

          // Build index of base tree
          const baseMap = new Map<string, Entry>();
          if (baseTreeHash && baseTreeHash !== rootHash) {
            async function indexBase(h: string, p = "") {
              const list = await loader(h);
              for (const e of list) {
                const fullP = p ? `${p}/${e.name}` : e.name;
                baseMap.set(fullP, e);
                if (e.type === "tree") await indexBase(e.hash, fullP);
              }
            }
            await indexBase(baseTreeHash);
          }

          let modifiedCount = 0;
          let addedCount = 0;
          let reusedCount = 0;

          async function buildHierarchy(hash: string, name: string, currentPath = ""): Promise<any> {
            const entries = await loader(hash);
            const children = await Promise.all(
              entries.map(async (e) => {
                const fullPath = currentPath ? `${currentPath}/${e.name}` : e.name;
                const old = baseTreeHash ? baseMap.get(fullPath) : null;
                let status = "REUSED";
                let oldHash = old?.hash;

                if (!baseTreeHash) {
                  status = "INITIAL";
                } else if (!old) {
                  status = "ADDED";
                  addedCount++;
                } else if (old.hash === e.hash) {
                  status = "REUSED";
                  reusedCount++;
                } else {
                  status = "MODIFIED";
                  modifiedCount++;
                }

                if (e.type === "tree") {
                  const sub = await buildHierarchy(e.hash, e.name, fullPath);
                  return { ...sub, status, oldHash };
                }
                return { name: e.name, type: "blob", hash: e.hash, size: e.size, status, oldHash };
              })
            );
            return { name, type: "tree", hash, children };
          }

          const treeData = rootHash ? await buildHierarchy(rootHash, "/") : null;
          return Response.json({
            rootHash,
            baseTreeHash,
            tree: treeData,
            summary: { modified: modifiedCount, added: addedCount, reused: reusedCount },
          });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      if (url.pathname === "/api/commit" && req.method === "POST") {
        try {
          const repo = await Repository.find(cwd);
          const body = (await req.json()) as { message?: string };
          if (!body.message?.trim()) {
            return Response.json({ error: "Commit message required" }, { status: 400 });
          }
          const hash = await repo.commit(body.message.trim());
          return Response.json({ hash, message: hash ? "Committed" : "Nothing to commit" });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      // Sync API Routes for `ovc push`
      if (url.pathname === "/api/sync/ref") {
        try {
          const repo = await Repository.find(cwd);
          const branch = url.searchParams.get("branch") || "main";
          const refFile = Bun.file(`${repo.ovc}/refs/heads/${branch}`);
          const commit = (await refFile.exists()) ? (await refFile.text()).trim() : null;
          return Response.json({ branch, commit });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      if (url.pathname === "/api/sync/check-objects" && req.method === "POST") {
        try {
          const repo = await Repository.find(cwd);
          const { hashes } = (await req.json()) as { hashes: string[] };
          const missing: string[] = [];
          for (const h of hashes) {
            if (!(await hasObject(repo.ovc, h))) missing.push(h);
          }
          return Response.json({ missing });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      if (url.pathname === "/api/sync/upload-objects" && req.method === "POST") {
        try {
          const repo = await Repository.find(cwd);
          const { objects } = (await req.json()) as { objects: Array<{ hash: string; data: string }> };
          for (const obj of objects) {
            const bytes = new Uint8Array(Buffer.from(obj.data, "base64"));
            await writeCompressed(repo.ovc, obj.hash, bytes);
          }
          return Response.json({ success: true, count: objects.length });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      if (url.pathname === "/api/sync/update-ref" && req.method === "POST") {
        try {
          const repo = await Repository.find(cwd);
          const { branch, commit } = (await req.json()) as { branch: string; commit: string };
          if (!commit || !(await hasObject(repo.ovc, commit))) {
            return Response.json({ error: `Commit object ${commit} not found on server` }, { status: 400 });
          }
          const refPath = `${repo.ovc}/refs/heads/${branch}`;
          await Bun.write(`${refPath}.tmp`, commit + "\n");
          const { rename } = await import("node:fs/promises");
          await rename(`${refPath}.tmp`, refPath);
          return Response.json({ success: true, branch, commit });
        } catch (e) {
          return Response.json({ error: (e as Error).message }, { status: 400 });
        }
      }

      // Serve HTML Dashboard
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(HTML_DASHBOARD, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      return new Response("Not Found", { status: 404 });
    },
  });
}

const HTML_DASHBOARD = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>OVC Local Testing Dashboard</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <style>
    .font-mono-code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  </style>
</head>
<body class="bg-slate-950 text-slate-100 min-h-screen p-6 font-sans">
  <div class="max-w-6xl mx-auto space-y-6">
    <!-- Header -->
    <header class="flex flex-col md:flex-row md:items-center justify-between pb-4 border-b border-slate-800 gap-4">
      <div>
        <div class="flex items-center gap-3">
          <span class="text-3xl">🌳</span>
          <h1 class="text-2xl font-bold tracking-tight">OVC Control Dashboard</h1>
          <span id="init-badge" class="px-2.5 py-0.5 text-xs font-semibold rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
            Checking...
          </span>
        </div>
        <p class="text-xs text-slate-400 mt-1" id="repo-root">Loading repository...</p>
      </div>

      <div class="flex items-center gap-3">
        <button onclick="refreshData()" class="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-800 hover:bg-slate-700 transition flex items-center gap-1.5 border border-slate-700">
          🔄 Refresh
        </button>
        <button id="btn-init" onclick="initRepo()" class="hidden px-3 py-1.5 text-xs font-medium rounded-lg bg-emerald-600 hover:bg-emerald-500 transition text-white">
          ✨ Initialize .ovc
        </button>
      </div>
    </header>

    <!-- Main Grid -->
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <!-- Left Column: Status & Commit Form -->
      <div class="space-y-6 lg:col-span-1">
        <!-- New Commit Card -->
        <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 shadow-xl space-y-4">
          <h2 class="text-sm font-bold uppercase tracking-wider text-slate-400 flex items-center gap-2">
            <span>📦</span> Create Commit
          </h2>
          <div class="space-y-3">
            <input id="commit-msg" type="text" placeholder="e.g. feat: add new feature"
              class="w-full px-3 py-2 text-sm rounded-lg bg-slate-950 border border-slate-700 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500"
              onkeydown="if(event.key === 'Enter') makeCommit()"
            />
            <button onclick="makeCommit()" class="w-full py-2 text-sm font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 transition text-white shadow-lg shadow-sky-600/20">
              Snapshot & Commit
            </button>
          </div>
          <div id="commit-feedback" class="text-xs text-slate-400 min-h-[1rem]"></div>
        </div>

        <!-- Worktree Changes (Diff) -->
        <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 shadow-xl space-y-4">
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-bold uppercase tracking-wider text-slate-400 flex items-center gap-2">
              <span>⚡</span> Worktree Status
            </h2>
            <span id="changes-count" class="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">0</span>
          </div>
          <div id="changes-list" class="space-y-2 max-h-60 overflow-y-auto pr-1 text-xs">
            <p class="text-slate-500 italic">No changes detected.</p>
          </div>
        </div>

        <!-- Commit History List -> GitHub Network Graph -->
        <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 shadow-xl space-y-4">
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-bold uppercase tracking-wider text-slate-400 flex items-center gap-2">
              <span>🔀</span> Commit Graph (Network)
            </h2>
            <span id="commits-count" class="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">0</span>
          </div>
          <div id="commits-list" class="space-y-1 max-h-96 overflow-y-auto pr-1 text-xs relative">
            <p class="text-slate-500 italic">No commits yet.</p>
          </div>
        </div>
      </div>

      <!-- Right Column: Dual View (Commit Diff & Merkle Tree) -->
      <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 shadow-xl space-y-4 lg:col-span-2 flex flex-col min-h-[620px]">
        <!-- Right Column Tabs -->
        <div class="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-slate-800 gap-3">
          <div class="flex items-center gap-2">
            <button id="main-tab-diff" onclick="switchMainTab('diff')" class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-600 text-white flex items-center gap-1.5 transition">
              <span>🔍</span> Commit Diff (GitHub View)
            </button>
            <button id="main-tab-merkle" onclick="switchMainTab('merkle')" class="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 hover:bg-slate-800 flex items-center gap-1.5 transition">
              <span>🌿</span> Merkle Tree
            </button>
            <button id="main-tab-algo" onclick="switchMainTab('algo')" class="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 hover:bg-slate-800 flex items-center gap-1.5 transition">
              <span>🎓</span> Step-by-Step Algorithm
            </button>
          </div>

          <div class="flex items-center gap-2">
            <!-- View Mode Switcher for Merkle Tab -->
            <div id="merkle-subtabs" class="hidden flex items-center bg-slate-950 p-1 rounded-lg border border-slate-800 text-xs">
              <button id="tab-graph" onclick="switchView('graph')" class="px-2.5 py-1 rounded font-medium bg-sky-600 text-white transition">
                📊 Diagram
              </button>
              <button id="tab-list" onclick="switchView('list')" class="px-2.5 py-1 rounded font-medium text-slate-400 hover:text-slate-200 transition">
                📁 List
              </button>
            </div>
            <span class="text-xs text-slate-400 font-mono-code bg-slate-950 px-2.5 py-1 rounded border border-slate-800" id="current-root-hash">
              Root: loading...
            </span>
          </div>
        </div>

        <!-- Panel 1: GitHub-Style Commit Diff Viewer -->
        <div id="panel-diff" class="flex-1 flex flex-col space-y-4">
          <div id="diff-header" class="p-4 rounded-xl bg-slate-950 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div class="flex items-start gap-3">
              <div id="commit-avatar" class="w-9 h-9 rounded-full bg-gradient-to-tr from-sky-500 to-indigo-600 flex items-center justify-center font-bold text-white text-xs shadow-md">
                C
              </div>
              <div>
                <h3 id="diff-commit-msg" class="text-sm font-bold text-slate-100">Select a commit from the graph</h3>
                <p id="diff-commit-meta" class="text-xs text-slate-400 mt-0.5">Click any commit on the left to inspect line-by-line file diffs.</p>
              </div>
            </div>
            <div id="diff-summary-pills" class="flex items-center gap-2"></div>
          </div>

          <!-- Files Diff List -->
          <div id="diff-files-container" class="flex-1 space-y-4 overflow-y-auto max-h-[520px] pr-1">
            <div class="p-8 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
              👈 Click a commit from the Commit Graph to inspect its changes
            </div>
          </div>
        </div>

        <!-- Panel 2: Merkle Tree Visualizer -->
        <div id="panel-merkle" class="hidden flex-1 flex flex-col space-y-3">
          <div class="flex flex-wrap items-center gap-3 text-[11px] pb-1">
            <span class="text-slate-400 font-bold">Legend:</span>
            <span class="flex items-center gap-1 text-amber-400 bg-amber-500/10 border border-amber-500/30 px-2 py-0.5 rounded">
              <span class="w-2 h-2 rounded-full bg-amber-400"></span> MODIFIED (Hash Bubble-Up)
            </span>
            <span class="flex items-center gap-1 text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 rounded">
              <span class="w-2 h-2 rounded-full bg-emerald-400"></span> ADDED (New Node)
            </span>
            <span class="flex items-center gap-1 text-slate-400 bg-slate-800 border border-slate-700 px-2 py-0.5 rounded">
              <span class="w-2 h-2 rounded-full bg-slate-500"></span> REUSED (Structural Sharing)
            </span>
          </div>

          <div id="tree-container" class="flex-1 bg-slate-950 p-4 rounded-xl border border-slate-800 overflow-auto min-h-[460px] relative">
            <div class="text-slate-500 italic">Loading Merkle tree diagram...</div>
          </div>

          <div id="node-inspector" class="p-3 bg-slate-950/80 rounded-lg border border-slate-800 text-xs text-slate-400 flex items-center justify-between">
            <span>Click on any node in the diagram to inspect SHA-256 and details.</span>
            <span class="text-slate-500">OVC Content-Addressable Storage</span>
          </div>
        </div>

        <!-- Panel 3: Step-by-Step Merkle Walkthrough Simulator -->
        <div id="panel-algo" class="hidden flex-1 flex flex-col space-y-4">
          <!-- Commit Context Comparison Header -->
          <div class="p-3 bg-slate-950 rounded-xl border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div class="flex items-center gap-2">
              <span class="font-bold text-slate-300">So sánh thực tế:</span>
              <span id="algo-compare-info" class="font-mono-code text-sky-400">Loading commits...</span>
            </div>
            <div id="algo-stepper-pills" class="flex items-center gap-1.5 overflow-x-auto py-1"></div>
          </div>

          <!-- Stepper Header Controls -->
          <div class="flex items-center justify-between bg-slate-950 p-3 rounded-xl border border-slate-800">
            <div class="flex items-center gap-2">
              <button onclick="algoPrev()" id="btn-algo-prev" class="px-3 py-1.5 text-xs font-semibold rounded bg-slate-800 text-slate-300 hover:bg-slate-700 disabled:opacity-40 transition">
                ◀ Bước trước
              </button>
              <span id="algo-step-text" class="text-xs font-mono-code px-2 text-slate-400 font-bold">Bước 1 / 1</span>
              <button onclick="algoNext()" id="btn-algo-next" class="px-3 py-1.5 text-xs font-semibold rounded bg-sky-600 text-white hover:bg-sky-500 disabled:opacity-40 transition">
                Bước tiếp theo ▶
              </button>
            </div>
            <span id="algo-scope-badge" class="px-2.5 py-1 rounded text-xs font-mono-code bg-sky-500/10 text-sky-400 border border-sky-500/30">
              Scope: /
            </span>
          </div>

          <!-- Algorithm Explanation Card -->
          <div class="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-1">
            <div class="flex items-center justify-between">
              <span id="sim-title" class="text-xs font-bold text-sky-400 uppercase tracking-wider"></span>
              <span id="sim-badge" class="px-2 py-0.5 rounded text-[10px] font-mono-code bg-sky-500/10 text-sky-400 border border-sky-500/30"></span>
            </div>
            <p id="sim-desc" class="text-xs leading-relaxed text-slate-300"></p>
          </div>

          <!-- Comparison Table of Process -->
          <div class="p-3.5 rounded-xl border border-slate-800 bg-slate-950 space-y-2">
            <div class="flex items-center justify-between">
              <h4 class="text-xs font-bold uppercase tracking-wider text-slate-300">Bảng So Sánh Quyết Định Của Thuật Toán</h4>
              <span id="sim-items-count" class="text-[11px] text-slate-500 font-mono-code">0 mục</span>
            </div>
            <div class="overflow-x-auto max-h-[360px]">
              <table class="w-full text-left border-collapse text-xs">
                <thead class="sticky top-0 bg-slate-950 border-b border-slate-800">
                  <tr class="text-slate-500">
                    <th class="py-2 px-2">Tên file / Thư mục</th>
                    <th class="py-2 px-2">Kiểu</th>
                    <th class="py-2 px-2">Hash ở Commit trước</th>
                    <th class="py-2 px-2">Hash ở Commit này</th>
                    <th class="py-2 px-2">Hành động của thuật toán</th>
                    <th class="py-2 px-2 text-right">Quyết định Diff</th>
                  </tr>
                </thead>
                <tbody id="sim-matrix-body" class="divide-y divide-slate-800/80 font-mono-code text-[11px]"></tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <script>
    let currentRev = null;
    let mainTab = 'diff'; // 'diff' or 'merkle'
    let viewMode = 'graph'; // 'graph' or 'list'
    let cachedTreeData = null;
    let cachedCommits = [];

    function switchMainTab(tab) {
      mainTab = tab;
      const btnDiff = document.getElementById('main-tab-diff');
      const btnMerkle = document.getElementById('main-tab-merkle');
      const btnAlgo = document.getElementById('main-tab-algo');
      const panelDiff = document.getElementById('panel-diff');
      const panelMerkle = document.getElementById('panel-merkle');
      const panelAlgo = document.getElementById('panel-algo');
      const merkleSubtabs = document.getElementById('merkle-subtabs');

      btnDiff.className = tab === 'diff'
        ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-600 text-white flex items-center gap-1.5 transition'
        : 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 hover:bg-slate-800 flex items-center gap-1.5 transition';
      btnMerkle.className = tab === 'merkle'
        ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-600 text-white flex items-center gap-1.5 transition'
        : 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 hover:bg-slate-800 flex items-center gap-1.5 transition';
      btnAlgo.className = tab === 'algo'
        ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-600 text-white flex items-center gap-1.5 transition'
        : 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 hover:bg-slate-800 flex items-center gap-1.5 transition';

      panelDiff.classList.toggle('hidden', tab !== 'diff');
      panelMerkle.classList.toggle('hidden', tab !== 'merkle');
      panelAlgo.classList.toggle('hidden', tab !== 'algo');
      merkleSubtabs.classList.toggle('hidden', tab !== 'merkle');

      if (tab === 'algo') renderAlgoSim();
    }

    let realAlgoTrace = null;
    let simStep = 1;

    async function loadRealAlgoTrace(commitHash) {
      if (!commitHash) return;
      try {
        const res = await fetch('/api/diff-steps?commit=' + commitHash).then(r => r.json());
        if (res.error) {
          document.getElementById('algo-compare-info').innerText = res.error;
          return;
        }
        realAlgoTrace = res;
        simStep = 1;
        if (mainTab === 'algo') renderAlgoSim();
      } catch (err) {
        console.error(err);
      }
    }

    function renderAlgoSim() {
      if (!realAlgoTrace || !realAlgoTrace.steps || !realAlgoTrace.steps.length) {
        document.getElementById('sim-title').innerText = 'Chưa có dữ liệu commit để so sánh';
        document.getElementById('sim-desc').innerText = 'Vui lòng chọn một commit từ Commit Graph bên trái.';
        document.getElementById('sim-matrix-body').innerHTML = '<tr><td colspan="6" class="p-4 text-center text-slate-500">Chưa chọn commit</td></tr>';
        return;
      }

      const c = realAlgoTrace.commit;
      const p = realAlgoTrace.parentCommit;
      const steps = realAlgoTrace.steps;
      const totalSteps = steps.length;

      const parentLabel = p ? ('[' + p.hash.slice(0, 7) + '] "' + p.message + '"') : '<span class="text-emerald-400 font-bold">Không có (Initial Commit)</span>';
      document.getElementById('algo-compare-info').innerHTML =
        '<span class="text-white font-bold">[' + c.hash.slice(0, 7) + ']</span> "' + c.message + '" <span class="text-slate-500 font-normal">so với</span> ' + parentLabel;

      const stepperPills = document.getElementById('algo-stepper-pills');
      stepperPills.innerHTML = steps.map((st, i) => {
        const stepNum = i + 1;
        const isActive = stepNum === simStep;
        const pillClass = isActive
          ? 'px-2 py-0.5 rounded bg-sky-500/20 text-sky-400 font-bold border border-sky-500/30'
          : 'px-2 py-0.5 rounded bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200';
        return '<span onclick="setAlgoStep(' + stepNum + ')" class="' + pillClass + ' cursor-pointer text-[11px] whitespace-nowrap">B' + stepNum + ': ' + st.scope + '</span>';
      }).join('');

      const cur = steps[simStep - 1] || steps[0];
      document.getElementById('algo-step-text').innerText = 'Bước ' + simStep + ' / ' + totalSteps;
      document.getElementById('btn-algo-prev').disabled = simStep === 1;
      document.getElementById('btn-algo-next').disabled = simStep === totalSteps;
      document.getElementById('algo-scope-badge').innerText = 'Scope: ' + cur.scope;

      document.getElementById('sim-title').innerText = 'Bước ' + simStep + ': So sánh thư mục "' + cur.scope + '"';
      document.getElementById('sim-badge').innerText = cur.hashA === cur.hashB ? 'O(1) Skip' : (cur.scope === '/' ? 'Root Comparison' : 'Tree Recursion');
      document.getElementById('sim-desc').innerHTML =
        'Đang so sánh đối tượng tại <code>' + cur.scope + '</code>:<br/>' +
        '• <strong>Hash Commit Trước (A):</strong> <code>' + (cur.hashA ? cur.hashA : 'null (chưa tồn tại)') + '</code><br/>' +
        '• <strong>Hash Commit Này (B):</strong> <code>' + (cur.hashB ? cur.hashB : 'null') + '</code>';

      document.getElementById('sim-items-count').innerText = cur.decisions.length + ' mục';
      const body = document.getElementById('sim-matrix-body');

      const decisionColors = {
        SKIPPED_REUSED: 'text-slate-400 bg-slate-800/80 border border-slate-700',
        TRAVERSE_DEEPER: 'text-amber-400 bg-amber-500/10 border border-amber-500/30 font-bold',
        MODIFIED: 'text-amber-400 bg-amber-500/15 border border-amber-500/40 font-bold',
        ADDED: 'text-emerald-400 bg-emerald-500/15 border border-emerald-500/40 font-bold',
        DELETED: 'text-rose-400 bg-rose-500/15 border border-rose-500/40 font-bold',
        TYPE_CHANGED: 'text-purple-400 bg-purple-500/15 border border-purple-500/40 font-bold'
      };

      body.innerHTML = cur.decisions.map(d => {
        const icon = d.type === 'tree' ? '📁' : '📄';
        const color = decisionColors[d.decision] || '';
        return '<tr class="hover:bg-slate-900/60 transition">' +
          '<td class="py-2 px-2 font-bold text-slate-100 flex items-center gap-1.5">' +
            '<span>' + icon + '</span>' +
            '<span>' + d.name + '</span>' +
          '</td>' +
          '<td class="py-2 px-2 text-slate-400 uppercase text-[10px]">' + d.type + '</td>' +
          '<td class="py-2 px-2 text-slate-500">' + (d.hashA ? d.hashA.slice(0, 8) + '...' : '—') + '</td>' +
          '<td class="py-2 px-2 text-sky-400 font-bold">' + (d.hashB ? d.hashB.slice(0, 8) + '...' : '—') + '</td>' +
          '<td class="py-2 px-2 text-slate-300 text-[11px]">' + d.reason + '</td>' +
          '<td class="py-2 px-2 text-right">' +
            '<span class="px-2 py-0.5 rounded text-[10px] ' + color + '">' + d.decision + '</span>' +
          '</td>' +
        '</tr>';
      }).join('');
    }

    function algoNext() {
      if (realAlgoTrace && simStep < realAlgoTrace.steps.length) {
        simStep++;
        renderAlgoSim();
      }
    }
    function algoPrev() {
      if (simStep > 1) {
        simStep--;
        renderAlgoSim();
      }
    }
    function setAlgoStep(s) {
      simStep = s;
      renderAlgoSim();
    }

    function switchView(mode) {
      viewMode = mode;
      document.getElementById('tab-graph').className = mode === 'graph'
        ? 'px-2.5 py-1 rounded font-medium bg-sky-600 text-white transition'
        : 'px-2.5 py-1 rounded font-medium text-slate-400 hover:text-slate-200 transition';
      document.getElementById('tab-list').className = mode === 'list'
        ? 'px-2.5 py-1 rounded font-medium bg-sky-600 text-white transition'
        : 'px-2.5 py-1 rounded font-medium text-slate-400 hover:text-slate-200 transition';
      if (cachedTreeData) renderCurrentView(cachedTreeData);
    }

    async function refreshData() {
      try {
        const [statusRes, commitsRes] = await Promise.all([
          fetch('/api/status').then(r => r.json()),
          fetch('/api/commits').then(r => r.json())
        ]);

        const initBadge = document.getElementById('init-badge');
        const btnInit = document.getElementById('btn-init');
        const repoRoot = document.getElementById('repo-root');

        if (!statusRes.initialized) {
          initBadge.className = 'px-2.5 py-0.5 text-xs font-semibold rounded-full bg-amber-500/20 text-amber-400 border border-amber-500/30';
          initBadge.innerText = 'Not Initialized';
          btnInit.classList.remove('hidden');
          repoRoot.innerText = statusRes.root || 'Current directory';
          document.getElementById('tree-container').innerHTML = '<div class="text-amber-400 p-4">Chưa khởi tạo .ovc repo. Hãy bấm "Initialize .ovc" để bắt đầu!</div>';
          return;
        }

        initBadge.className = 'px-2.5 py-0.5 text-xs font-semibold rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
        initBadge.innerText = statusRes.head ? ('HEAD: ' + statusRes.head.slice(0, 7)) : 'Empty Repo';
        btnInit.classList.add('hidden');
        repoRoot.innerText = statusRes.root;

        renderChanges(statusRes.changes || []);

        const commits = commitsRes.commits || [];
        cachedCommits = commits;
        renderCommitGraph(commits, commitsRes.currentBranch);

        // Auto select first commit if none selected
        if (!currentRev && commits.length > 0) {
          selectCommit(commits[0].hash);
        } else if (currentRev) {
          loadDiff(currentRev);
          loadTree(currentRev);
        }
      } catch (err) {
        console.error(err);
      }
    }

    function renderChanges(changes) {
      const container = document.getElementById('changes-list');
      const count = document.getElementById('changes-count');
      count.innerText = changes.length;

      if (!changes.length) {
        container.innerHTML = '<p class="text-emerald-400/80 flex items-center gap-1.5">✓ Working tree clean (No changes)</p>';
        return;
      }

      const colors = {
        ADDED: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
        MODIFIED: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
        DELETED: 'bg-rose-500/10 text-rose-400 border-rose-500/20',
        TYPE_CHANGED: 'bg-purple-500/10 text-purple-400 border-purple-500/20'
      };

      container.innerHTML = changes.map(c => \`
        <div class="flex items-center justify-between p-2 rounded-lg bg-slate-950 border border-slate-800">
          <span class="truncate text-slate-200 font-mono-code">\${c.path}</span>
          <span class="px-2 py-0.5 rounded text-[10px] font-bold border \${colors[c.status] || ''}">\${c.status}</span>
        </div>
      \`).join('');
    }

    // GitHub-Style Network Commit Graph with Railroad Lines
    function renderCommitGraph(commits, currentBranch) {
      const container = document.getElementById('commits-list');
      const countBadge = document.getElementById('commits-count');
      countBadge.innerText = commits.length;

      if (!commits.length) {
        container.innerHTML = '<p class="text-slate-500 italic p-3">No commits yet.</p>';
        return;
      }

      container.innerHTML = commits.map((c, idx) => {
        const isSelected = currentRev === c.hash;
        const isLast = idx === commits.length - 1;

        const branchBadges = (c.branches || []).map(b => \`
          <span class="px-1.5 py-0.2 rounded text-[10px] font-bold \${b === currentBranch ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-purple-500/20 text-purple-300 border border-purple-500/40'}">
            \${b}
          </span>
        \`).join('');

        const circleColor = isSelected ? 'bg-sky-400 ring-4 ring-sky-500/30' : 'bg-slate-700 hover:bg-sky-400';
        const cardBg = isSelected ? 'bg-sky-950/30 border-sky-500/80 shadow-md' : 'bg-slate-950/60 border-slate-800/80 hover:bg-slate-900';

        return \`
          <div onclick="selectCommit('\${c.hash}')" class="flex items-start gap-3 relative cursor-pointer group p-2 rounded-xl transition border \${cardBg}">
            <!-- Railroad track line -->
            <div class="flex flex-col items-center flex-shrink-0 pt-1 relative" style="width: 20px;">
              <div class="w-3.5 h-3.5 rounded-full \${circleColor} transition z-10"></div>
              \${!isLast ? '<div class="w-0.5 bg-slate-800 absolute top-4 bottom-[-16px] z-0"></div>' : ''}
            </div>

            <!-- Commit details -->
            <div class="flex-1 min-w-0">
              <div class="flex items-center justify-between gap-1">
                <div class="flex items-center gap-1.5 truncate">
                  <span class="font-bold text-slate-100 truncate text-xs group-hover:text-sky-300 transition">\${c.message}</span>
                  \${branchBadges}
                </div>
                <span class="font-mono-code text-[11px] text-sky-400 font-bold bg-slate-900 px-1.5 py-0.5 rounded border border-slate-800 flex-shrink-0">
                  \${c.hash.slice(0, 7)}
                </span>
              </div>
              <div class="flex items-center justify-between text-[11px] text-slate-500 mt-1">
                <span class="truncate">\${c.author || 'User'}</span>
                <span>\${new Date(c.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </div>
            </div>
          </div>
        \`;
      }).join('');
    }

    async function selectCommit(hash) {
      currentRev = hash;
      const commits = cachedCommits;
      renderCommitGraph(commits, null);

      // Load Diff, Merkle, and Step-by-Step Algorithm Trace
      await Promise.all([loadDiff(hash), loadTree(hash), loadRealAlgoTrace(hash)]);
    }

    // GitHub-Style Diff Viewer
    async function loadDiff(hash) {
      const container = document.getElementById('diff-files-container');
      const headerMsg = document.getElementById('diff-commit-msg');
      const headerMeta = document.getElementById('diff-commit-meta');
      const pillsContainer = document.getElementById('diff-summary-pills');
      const avatar = document.getElementById('commit-avatar');

      container.innerHTML = '<div class="text-slate-500 italic p-6">Loading file diffs...</div>';

      const res = await fetch('/api/diff?commit=' + hash).then(r => r.json());
      if (res.error) {
        container.innerHTML = '<div class="text-rose-400 p-4">' + res.error + '</div>';
        return;
      }

      const c = res.commit;
      const s = res.summary;

      headerMsg.innerText = c.message;
      avatar.innerText = (c.author ? c.author[0] : 'U').toUpperCase();
      headerMeta.innerHTML = \`
        <span>Commit <code class="font-mono-code text-sky-400">\${c.hash.slice(0, 10)}...</code></span>
        \${c.parent ? \`<span class="ml-2">• Parent: <code class="font-mono-code text-slate-400">\${c.parent.slice(0, 7)}</code></span>\` : '• <span class="text-emerald-400">Initial Commit</span>'}
        <span class="ml-2">• by \${c.author}</span>
      \`;

      pillsContainer.innerHTML = \`
        <span class="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-300 font-medium">
          \${s.filesCount} files changed
        </span>
        <span class="px-2 py-0.5 rounded text-xs font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
          +\${s.additions}
        </span>
        <span class="px-2 py-0.5 rounded text-xs font-bold bg-rose-500/10 text-rose-400 border border-rose-500/30">
          -\${s.deletions}
        </span>
      \`;

      if (!res.files || !res.files.length) {
        container.innerHTML = '<div class="text-slate-500 italic p-6 border border-dashed border-slate-800 rounded-xl">No files changed in this snapshot.</div>';
        return;
      }

      container.innerHTML = res.files.map(file => {
        const badgeColors = {
          ADDED: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
          MODIFIED: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
          DELETED: 'bg-rose-500/20 text-rose-300 border-rose-500/40'
        };

        // Render code lines with split line numbers and colors
        let oldNo = 1;
        let newNo = 1;
        const codeLines = file.hunks.map(h => {
          let lineBg = 'hover:bg-slate-900/50 text-slate-300';
          let sign = ' ';
          let oldCol = '';
          let newCol = '';

          if (h.type === 'add') {
            lineBg = 'bg-emerald-950/40 text-emerald-200 border-l-2 border-emerald-500';
            sign = '+';
            newCol = newNo++;
          } else if (h.type === 'del') {
            lineBg = 'bg-rose-950/40 text-rose-200 border-l-2 border-rose-500';
            sign = '-';
            oldCol = oldNo++;
          } else {
            oldCol = oldNo++;
            newCol = newNo++;
          }

          // Escape HTML
          const escaped = h.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') || ' ';

          return \`
            <tr class="\${lineBg} font-mono-code text-[12px] leading-5 select-text">
              <td class="w-10 text-right pr-2 text-slate-600 select-none py-0.5 border-r border-slate-800/60">\${oldCol}</td>
              <td class="w-10 text-right pr-2 text-slate-600 select-none py-0.5 border-r border-slate-800/60">\${newCol}</td>
              <td class="w-6 text-center select-none font-bold py-0.5 \${h.type === 'add' ? 'text-emerald-400' : h.type === 'del' ? 'text-rose-400' : 'text-slate-600'}">\${sign}</td>
              <td class="pl-2 whitespace-pre-wrap py-0.5 font-mono-code">\${escaped}</td>
            </tr>
          \`;
        }).join('');

        return \`
          <div class="rounded-xl border border-slate-800 bg-slate-950 overflow-hidden shadow-lg">
            <!-- File Header -->
            <div class="p-3 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between">
              <div class="flex items-center gap-2">
                <span class="text-sm">📄</span>
                <span class="font-mono-code font-bold text-slate-100 text-xs">\${file.path}</span>
                <span class="px-2 py-0.5 rounded text-[10px] font-bold border \${badgeColors[file.status] || ''}">
                  \${file.status}
                </span>
              </div>
              <div class="flex items-center gap-2 text-xs font-mono-code">
                \${file.additions ? \`<span class="text-emerald-400 font-bold">+\${file.additions}</span>\` : ''}
                \${file.deletions ? \`<span class="text-rose-400 font-bold">-\${file.deletions}</span>\` : ''}
              </div>
            </div>

            <!-- Code Diff Table -->
            <div class="overflow-x-auto max-h-[350px]">
              <table class="w-full text-left border-collapse">
                <tbody>
                  \${codeLines}
                </tbody>
              </table>
            </div>
          </div>
        \`;
      }).join('');
    }

    async function loadTree(rev = null) {
      const treeContainer = document.getElementById('tree-container');
      const rootBadge = document.getElementById('current-root-hash');

      const url = rev ? ('/api/tree?rev=' + rev) : '/api/tree';
      const data = await fetch(url).then(r => r.json());

      if (data.error) {
        treeContainer.innerHTML = '<div class="text-rose-400 p-4">' + data.error + '</div>';
        return;
      }

      cachedTreeData = data;
      rootBadge.innerText = 'Root: ' + (data.rootHash ? data.rootHash.slice(0, 8) + '...' : 'none');
      renderCurrentView(data);
    }

    function renderCurrentView(data) {
      const treeContainer = document.getElementById('tree-container');
      if (!data.tree) {
        treeContainer.innerHTML = '<div class="text-slate-500 p-4">Empty directory</div>';
        return;
      }

      if (viewMode === 'list') {
        renderListView(data);
      } else {
        renderDiagramView(data);
      }
    }

    function renderListView(data) {
      const treeContainer = document.getElementById('tree-container');
      const s = data.summary || { modified: 0, added: 0, reused: 0 };
      let summaryHtml = '';
      if (s.modified > 0 || s.added > 0 || s.reused > 0) {
        summaryHtml = \`
          <div class="mb-3 pb-2 border-b border-slate-800 flex items-center gap-3 text-[11px]">
            <span class="text-slate-400 font-bold">Merkle Diff:</span>
            \${s.modified ? \`<span class="px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20 font-bold">\${s.modified} MODIFIED</span>\` : ''}
            \${s.added ? \`<span class="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-bold">\${s.added} ADDED</span>\` : ''}
            \${s.reused ? \`<span class="px-2 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">\${s.reused} REUSED</span>\` : ''}
          </div>
        \`;
      }

      function renderNode(node, depth = 0) {
        const isTree = node.type === 'tree';
        const icon = isTree ? '📁' : '📄';
        const padding = 'padding-left: ' + (depth * 20) + 'px;';
        let statusBadge = '';
        let rowClass = 'hover:bg-slate-900/60';
        let nameColor = isTree ? 'text-amber-300' : 'text-slate-300';

        if (node.status === 'MODIFIED') {
          statusBadge = '<span class="px-1.5 py-0.5 text-[9px] rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-bold">MODIFIED</span>';
          rowClass = 'bg-amber-500/5 hover:bg-amber-500/10 border-l-2 border-amber-500';
          nameColor = 'text-amber-300 font-bold';
        } else if (node.status === 'ADDED') {
          statusBadge = '<span class="px-1.5 py-0.5 text-[9px] rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-bold">ADDED</span>';
          rowClass = 'bg-emerald-500/5 hover:bg-emerald-500/10 border-l-2 border-emerald-500';
          nameColor = 'text-emerald-300 font-bold';
        } else if (node.status === 'REUSED') {
          statusBadge = '<span class="px-1.5 py-0.5 text-[9px] rounded bg-slate-800 text-slate-400">REUSED</span>';
          nameColor = 'text-slate-400';
        }

        let html = \`
          <div style="\${padding}" class="py-1 \${rowClass} rounded px-2 flex items-center justify-between cursor-pointer group transition my-0.5" onclick="inspectNode('\${node.type}', '\${node.name}', '\${node.hash}', \${node.size || 0}, '\${node.status || ''}', '\${node.oldHash || ''}')">
            <div class="flex items-center gap-2 truncate">
              <span>\${icon}</span>
              <span class="\${nameColor}">\${node.name}</span>
              \${statusBadge}
            </div>
            <div class="text-slate-500 group-hover:text-slate-300 font-mono-code text-[11px] flex items-center gap-2">
              <span>[\${node.type}: \${node.hash.slice(0, 8)}]</span>
            </div>
          </div>
        \`;

        if (node.children && node.children.length) {
          html += node.children.map(ch => renderNode(ch, depth + 1)).join('');
        }
        return html;
      }

      treeContainer.innerHTML = summaryHtml + renderNode(data.tree);
    }

    // Graphical Merkle Tree Diagram with SVG Edges and Node Cards
    function renderDiagramView(data) {
      const treeContainer = document.getElementById('tree-container');
      const root = JSON.parse(JSON.stringify(data.tree));

      const cardW = 190;
      const cardH = 76;
      const hGap = 26;
      const vGap = 80;

      let leafIndex = 0;
      const allNodes = [];
      const edges = [];

      function layout(node, depth = 0, parent = null) {
        node.depth = depth;
        node.y = depth * (cardH + vGap) + 30;
        node.id = 'node_' + Math.random().toString(36).slice(2, 9);
        allNodes.push(node);

        if (parent) {
          edges.push({ from: parent, to: node });
        }

        if (!node.children || node.children.length === 0) {
          node.x = leafIndex * (cardW + hGap) + 30;
          leafIndex++;
        } else {
          node.children.forEach(ch => layout(ch, depth + 1, node));
          const firstChild = node.children[0];
          const lastChild = node.children[node.children.length - 1];
          node.x = (firstChild.x + lastChild.x) / 2;
        }
      }

      layout(root);

      const totalWidth = Math.max(760, leafIndex * (cardW + hGap) + 60);
      const maxDepth = Math.max(...allNodes.map(n => n.depth));
      const totalHeight = (maxDepth + 1) * (cardH + vGap) + 60;

      const svgPaths = edges.map(e => {
        const x1 = e.from.x + cardW / 2;
        const y1 = e.from.y + cardH;
        const x2 = e.to.x + cardW / 2;
        const y2 = e.to.y;
        const cy = (y1 + y2) / 2;

        let strokeColor = '#334155';
        let strokeWidth = '2';

        if (e.to.status === 'MODIFIED') {
          strokeColor = '#f59e0b';
          strokeWidth = '2.5';
        } else if (e.to.status === 'ADDED') {
          strokeColor = '#10b981';
          strokeWidth = '2.5';
        }

        return \`
          <path d="M \${x1} \${y1} C \${x1} \${cy}, \${x2} \${cy}, \${x2} \${y2}"
            fill="none" stroke="\${strokeColor}" stroke-width="\${strokeWidth}" stroke-linecap="round" />
        \`;
      }).join('');

      const nodeCards = allNodes.map(n => {
        const isTree = n.type === 'tree';
        const icon = isTree ? '📁' : '📄';

        let borderClass = 'border-slate-800 bg-slate-900';
        let statusBadge = '<span class="text-[9px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-400">REUSED</span>';
        let nameColor = isTree ? 'text-amber-300 font-bold' : 'text-slate-200';

        if (n.status === 'MODIFIED') {
          borderClass = 'border-amber-500 bg-amber-500/10 shadow-lg shadow-amber-500/10 ring-1 ring-amber-500/50';
          statusBadge = '<span class="text-[9px] px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 font-bold border border-amber-500/40">MODIFIED</span>';
        } else if (n.status === 'ADDED') {
          borderClass = 'border-emerald-500 bg-emerald-500/10 shadow-lg shadow-emerald-500/10 ring-1 ring-emerald-500/50';
          statusBadge = '<span class="text-[9px] px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/40">ADDED</span>';
        } else if (n.status === 'INITIAL') {
          statusBadge = '<span class="text-[9px] px-1.5 py-0.2 rounded bg-sky-500/20 text-sky-300">CLEAN</span>';
        }

        return \`
          <div style="position: absolute; left: \${n.x}px; top: \${n.y}px; width: \${cardW}px; height: \${cardH}px;"
            onclick="inspectNode('\${n.type}', '\${n.name}', '\${n.hash}', \${n.size || 0}, '\${n.status || ''}', '\${n.oldHash || ''}')"
            class="p-2.5 rounded-xl border \${borderClass} cursor-pointer hover:scale-105 hover:z-20 transition-all flex flex-col justify-between select-none">
            <div class="flex items-center justify-between gap-1">
              <span class="truncate text-xs flex items-center gap-1.5 \${nameColor}">
                <span>\${icon}</span>
                <span class="truncate font-semibold">\${n.name}</span>
              </span>
              \${statusBadge}
            </div>
            <div class="flex items-center justify-between text-[10px] font-mono-code pt-1 border-t border-slate-800/80">
              <span class="text-sky-400 bg-slate-950/80 px-1.5 py-0.5 rounded border border-slate-800 truncate">
                \${n.hash.slice(0, 8)}...
              </span>
              <span class="text-slate-500 uppercase text-[9px] font-bold">\${n.type}</span>
            </div>
          </div>
        \`;
      }).join('');

      treeContainer.innerHTML = \`
        <div style="position: relative; width: \${totalWidth}px; height: \${totalHeight}px;">
          <svg style="position: absolute; top: 0; left: 0; width: \${totalWidth}px; height: \${totalHeight}px; pointer-events: none;">
            \${svgPaths}
          </svg>
          \${nodeCards}
        </div>
      \`;
    }

    function inspectNode(type, name, hash, size, status, oldHash) {
      const inspector = document.getElementById('node-inspector');
      let statusDetails = '';
      if (status === 'MODIFIED' && oldHash) {
        statusDetails = \`<span class="text-amber-400 font-bold text-[11px] bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/30">Changed from: \${oldHash.slice(0, 8)}...</span>\`;
      } else if (status === 'REUSED') {
        statusDetails = \`<span class="text-slate-400 text-[11px] bg-slate-900 px-2 py-0.5 rounded border border-slate-800">100% Reused (Structural Sharing)</span>\`;
      } else if (status === 'ADDED') {
        statusDetails = \`<span class="text-emerald-400 font-bold text-[11px] bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/30">New Node in Storage</span>\`;
      }

      inspector.innerHTML = \`
        <div class="flex flex-wrap items-center gap-3">
          <span class="font-bold text-slate-200 text-sm">\${name} (\${type.toUpperCase()})</span>
          <span class="font-mono-code text-sky-400 bg-slate-900 px-2.5 py-1 rounded-lg border border-slate-800">\${hash}</span>
          \${type === 'blob' ? \`<span class="text-slate-400">\${size} bytes</span>\` : ''}
          \${statusDetails}
        </div>
        <button onclick="navigator.clipboard.writeText('\${hash}')" class="text-xs text-sky-400 hover:underline px-2 py-1 bg-slate-900 rounded border border-slate-800">
          📋 Copy Full Hash
        </button>
      \`;
    }

    async function makeCommit() {
      const input = document.getElementById('commit-msg');
      const msg = input.value.trim();
      const feedback = document.getElementById('commit-feedback');
      if (!msg) {
        feedback.innerText = '⚠️ Please enter a commit message';
        feedback.className = 'text-xs text-amber-400';
        return;
      }

      feedback.innerText = 'Creating snapshot...';
      const res = await fetch('/api/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: msg })
      }).then(r => r.json());

      if (res.error) {
        feedback.innerText = '❌ ' + res.error;
        feedback.className = 'text-xs text-rose-400';
      } else {
        feedback.innerText = res.hash ? ('✓ Committed [' + res.hash.slice(0, 7) + ']') : 'ℹ️ ' + res.message;
        feedback.className = 'text-xs text-emerald-400';
        input.value = '';
        currentRev = res.hash;
        refreshData();
      }
    }

    async function initRepo() {
      const res = await fetch('/api/init', { method: 'POST' }).then(r => r.json());
      if (res.error) alert(res.error);
      refreshData();
    }

    refreshData();
  </script>
</body>
</html>
`;

if (import.meta.main) {
  const server = createServer();
  console.log(`🚀 OVC Server listening on http://localhost:${server.port}`);
}
