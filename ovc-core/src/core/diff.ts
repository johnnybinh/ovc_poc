import type { Entry } from "./merkle.ts";

export type Status = "ADDED" | "DELETED" | "MODIFIED" | "TYPE_CHANGED";
export type Change = { path: string; status: Status };
export type TreeLoader = (hash: string) => Promise<Entry[]>;
export type LineDiff = { type: "add" | "del" | "same"; text: string };

export type StepDecision = {
  name: string;
  type: string;
  hashA: string | null;
  hashB: string | null;
  decision: "SKIPPED_REUSED" | "TRAVERSE_DEEPER" | "MODIFIED" | "ADDED" | "DELETED" | "TYPE_CHANGED";
  reason: string;
};

export type DiffStep = {
  step: number;
  scope: string;
  hashA: string | null;
  hashB: string | null;
  decisions: StepDecision[];
};

/** Traces execution steps of the Merkle diff algorithm between two real trees. */
export async function traceDiffTrees(
  rootA: string | null,
  rootB: string | null,
  load: TreeLoader
): Promise<DiffStep[]> {
  const steps: DiffStep[] = [];
  let stepCounter = 1;

  async function walk(a: string | null, b: string | null, path = "/") {
    if (a === b) {
      steps.push({
        step: stepCounter++,
        scope: path,
        hashA: a,
        hashB: b,
        decisions: [
          {
            name: path,
            type: "tree",
            hashA: a,
            hashB: b,
            decision: "SKIPPED_REUSED",
            reason: "Mã băm hoàn toàn trùng khớp -> Bỏ qua toàn bộ nhánh con (O(1) exit)",
          },
        ],
      });
      return;
    }

    const ma = new Map((a ? await load(a) : []).map((e) => [e.name, e]));
    const mb = new Map((b ? await load(b) : []).map((e) => [e.name, e]));
    const names = [...new Set([...ma.keys(), ...mb.keys()])].sort();

    const decisions: StepDecision[] = [];
    const subtreesToTraverse: { name: string; hashA: string | null; hashB: string | null }[] = [];

    for (const name of names) {
      const x = ma.get(name);
      const y = mb.get(name);

      if (x?.hash === y?.hash && x?.type === y?.type) {
        decisions.push({
          name,
          type: x?.type || "blob",
          hashA: x?.hash || null,
          hashB: y?.hash || null,
          decision: "SKIPPED_REUSED",
          reason: `Trùng hash (${x?.hash.slice(0, 8)}...) -> Tái sử dụng 100%, bỏ qua không duyệt`,
        });
      } else if (x && y && x.type !== y.type) {
        decisions.push({
          name,
          type: `${x.type} -> ${y.type}`,
          hashA: x.hash,
          hashB: y.hash,
          decision: "TYPE_CHANGED",
          reason: `Đổi kiểu từ ${x.type} sang ${y.type}`,
        });
      } else if (x?.type === "tree" || y?.type === "tree") {
        decisions.push({
          name,
          type: "tree",
          hashA: x?.hash || null,
          hashB: y?.hash || null,
          decision: "TRAVERSE_DEEPER",
          reason: `Khác tree hash -> Cần đi sâu đệ quy xuống kiểm tra các con`,
        });
        subtreesToTraverse.push({ name, hashA: x?.hash || null, hashB: y?.hash || null });
      } else {
        if (!x) {
          decisions.push({
            name,
            type: "blob",
            hashA: null,
            hashB: y!.hash,
            decision: "ADDED",
            reason: `Chỉ xuất hiện ở commit mới -> Đánh dấu ADDED`,
          });
        } else if (!y) {
          decisions.push({
            name,
            type: "blob",
            hashA: x.hash,
            hashB: null,
            decision: "DELETED",
            reason: `Chỉ có ở commit cũ -> Đánh dấu DELETED`,
          });
        } else {
          decisions.push({
            name,
            type: "blob",
            hashA: x.hash,
            hashB: y.hash,
            decision: "MODIFIED",
            reason: `Blob hash khác nhau (${x.hash.slice(0, 8)}... != ${y.hash.slice(0, 8)}...) -> Đánh dấu MODIFIED`,
          });
        }
      }
    }

    steps.push({
      step: stepCounter++,
      scope: path,
      hashA: a,
      hashB: b,
      decisions,
    });

    for (const sub of subtreesToTraverse) {
      const nextPath = path === "/" ? sub.name : `${path}/${sub.name}`;
      await walk(sub.hashA, sub.hashB, nextPath);
    }
  }

  await walk(rootA, rootB, "/");
  return steps;
}

/** Finds a blob hash at path by walking trees. */
export async function findBlobHash(
  treeHash: string | null,
  path: string,
  load: TreeLoader
): Promise<string | null> {
  if (!treeHash) return null;
  const parts = path.split("/");
  let curHash = treeHash;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const isLeaf = i === parts.length - 1;
    const entries = await load(curHash);
    const entry = entries.find((e) => e.name === part);
    if (!entry) return null;
    if (isLeaf) return entry.type === "blob" ? entry.hash : null;
    if (entry.type !== "tree") return null;
    curHash = entry.hash;
  }
  return null;
}

/** Simple LCS line-by-line diff for file comparison. */
export function computeLineDiff(oldText: string, newText: string): LineDiff[] {
  const oldLines = oldText ? oldText.split("\n") : [];
  const newLines = newText ? newText.split("\n") : [];

  if (!oldLines.length) return newLines.map((text) => ({ type: "add", text }));
  if (!newLines.length) return oldLines.map((text) => ({ type: "del", text }));

  const n = oldLines.length;
  const m = newLines.length;

  if (n * m > 250000) {
    return [
      ...oldLines.map((text) => ({ type: "del" as const, text })),
      ...newLines.map((text) => ({ type: "add" as const, text })),
    ];
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i]![j] = dp[i - 1]![j - 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
  }

  const result: LineDiff[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.unshift({ type: "same", text: oldLines[i - 1]! });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      result.unshift({ type: "add", text: newLines[j - 1]! });
      j--;
    } else if (i > 0) {
      result.unshift({ type: "del", text: oldLines[i - 1]! });
      i--;
    }
  }
  return result;
}

/** Recursive Merkle diff. null means "no tree" (e.g. no commits yet). Equal hashes exit early. */
export async function diffTrees(
  a: string | null,
  b: string | null,
  load: TreeLoader,
  prefix = "",
): Promise<Change[]> {
  if (a === b) return [];
  const ma = new Map((a ? await load(a) : []).map((e) => [e.name, e]));
  const mb = new Map((b ? await load(b) : []).map((e) => [e.name, e]));
  const names = [...new Set([...ma.keys(), ...mb.keys()])].sort();
  const out: Change[] = [];

  for (const name of names) {
    const x = ma.get(name);
    const y = mb.get(name);
    const path = prefix + name;
    if (x?.hash === y?.hash && x?.type === y?.type) continue;
    if (x && y && x.type !== y.type) out.push({ path, status: "TYPE_CHANGED" });
    else if (x?.type === "tree" || y?.type === "tree")
      out.push(...(await diffTrees(x?.hash ?? null, y?.hash ?? null, load, `${path}/`)));
    else out.push({ path, status: !x ? "ADDED" : !y ? "DELETED" : "MODIFIED" });
  }
  return out;
}
