import type { Entry, TreeLoader } from "./merkle.ts";

export type { TreeLoader } from "./merkle.ts";
export type Status = "ADDED" | "DELETED" | "MODIFIED" | "TYPE_CHANGED";
export type Change = { path: string; status: Status };
export type LineDiff = { type: "add" | "del" | "same"; text: string };

export type StepDecision = {
  name: string;
  type: string;
  hashA: string | null;
  hashB: string | null;
  decision: "SKIPPED_REUSED" | "TRAVERSE_DEEPER" | Status;
  reason: string;
};

export type DiffStep = {
  step: number;
  scope: string;
  hashA: string | null;
  hashB: string | null;
  decisions: StepDecision[];
};

/** How one name compares between two trees. `x` is the old entry, `y` the new one. */
type Pair = { name: string; x?: Entry; y?: Entry };
type Kind = "SAME" | "TREE" | Status;

/** Loads both trees (null = empty) and pairs their entries by name, sorted. */
async function pairEntries(a: string | null, b: string | null, load: TreeLoader): Promise<Pair[]> {
  const ma = new Map((a ? await load(a) : []).map((e) => [e.name, e]));
  const mb = new Map((b ? await load(b) : []).map((e) => [e.name, e]));
  const names = [...new Set([...ma.keys(), ...mb.keys()])].sort();
  return names.map((name) => ({ name, x: ma.get(name), y: mb.get(name) }));
}

function classify({ x, y }: Pair): Kind {
  if (x?.hash === y?.hash && x?.type === y?.type) return "SAME";
  if (x && y && x.type !== y.type) return "TYPE_CHANGED";
  if (x?.type === "tree" || y?.type === "tree") return "TREE";
  return !x ? "ADDED" : !y ? "DELETED" : "MODIFIED";
}

const short = (hash: string | undefined) => `${hash?.slice(0, 8)}...`;

function decide(pair: Pair, kind: Kind): StepDecision {
  const { name, x, y } = pair;
  const hashA = x?.hash || null;
  const hashB = y?.hash || null;
  switch (kind) {
    case "SAME":
      return { name, type: x?.type || "blob", hashA, hashB, decision: "SKIPPED_REUSED",
        reason: `Trùng hash (${short(x?.hash)}) -> Tái sử dụng 100%, bỏ qua không duyệt` };
    case "TYPE_CHANGED":
      return { name, type: `${x!.type} -> ${y!.type}`, hashA, hashB, decision: "TYPE_CHANGED",
        reason: `Đổi kiểu từ ${x!.type} sang ${y!.type}` };
    case "TREE":
      return { name, type: "tree", hashA, hashB, decision: "TRAVERSE_DEEPER",
        reason: `Khác tree hash -> Cần đi sâu đệ quy xuống kiểm tra các con` };
    case "ADDED":
      return { name, type: "blob", hashA, hashB, decision: "ADDED",
        reason: `Chỉ xuất hiện ở commit mới -> Đánh dấu ADDED` };
    case "DELETED":
      return { name, type: "blob", hashA, hashB, decision: "DELETED",
        reason: `Chỉ có ở commit cũ -> Đánh dấu DELETED` };
    case "MODIFIED":
      return { name, type: "blob", hashA, hashB, decision: "MODIFIED",
        reason: `Blob hash khác nhau (${short(x!.hash)} != ${short(y!.hash)}) -> Đánh dấu MODIFIED` };
  }
}

/** Recursive Merkle diff. null means "no tree" (e.g. no commits yet). Equal hashes exit early. */
export async function diffTrees(
  a: string | null,
  b: string | null,
  load: TreeLoader,
  prefix = "",
): Promise<Change[]> {
  if (a === b) return [];
  const out: Change[] = [];
  for (const pair of await pairEntries(a, b, load)) {
    const kind = classify(pair);
    const path = prefix + pair.name;
    if (kind === "SAME") continue;
    if (kind === "TREE") out.push(...(await diffTrees(pair.x?.hash ?? null, pair.y?.hash ?? null, load, `${path}/`)));
    else out.push({ path, status: kind });
  }
  return out;
}

/** Same walk as `diffTrees`, but records every decision so the algorithm can be visualized. */
export async function traceDiffTrees(
  rootA: string | null,
  rootB: string | null,
  load: TreeLoader,
): Promise<DiffStep[]> {
  const steps: DiffStep[] = [];

  async function walk(a: string | null, b: string | null, path: string) {
    if (a === b) {
      steps.push({
        step: steps.length + 1,
        scope: path,
        hashA: a,
        hashB: b,
        decisions: [{
          name: path,
          type: "tree",
          hashA: a,
          hashB: b,
          decision: "SKIPPED_REUSED",
          reason: "Mã băm hoàn toàn trùng khớp -> Bỏ qua toàn bộ nhánh con (O(1) exit)",
        }],
      });
      return;
    }

    const decisions: StepDecision[] = [];
    const subtrees: Pair[] = [];
    for (const pair of await pairEntries(a, b, load)) {
      const kind = classify(pair);
      decisions.push(decide(pair, kind));
      if (kind === "TREE") subtrees.push(pair);
    }
    steps.push({ step: steps.length + 1, scope: path, hashA: a, hashB: b, decisions });

    for (const { name, x, y } of subtrees) {
      await walk(x?.hash || null, y?.hash || null, path === "/" ? name : `${path}/${name}`);
    }
  }

  await walk(rootA, rootB, "/");
  return steps;
}

/** Finds a blob hash at path by walking trees. */
/** The entry at `path` in a tree, or null. */
export async function findEntry(treeHash: string | null, path: string, load: TreeLoader): Promise<Entry | null> {
  let entry: Entry | undefined;
  let cur = treeHash;
  for (const part of path.split("/")) {
    if (!cur) return null;
    entry = (await load(cur)).find((e) => e.name === part);
    if (!entry) return null;
    cur = entry.type === "tree" ? entry.hash : null;
  }
  return entry ?? null;
}

export async function findBlobHash(treeHash: string | null, path: string, load: TreeLoader): Promise<string | null> {
  const e = await findEntry(treeHash, path, load);
  return e?.type === "blob" ? e.hash : null;
}

/** Above this many cells the LCS table is too big; fall back to "delete all, add all". */
const MAX_LCS_CELLS = 250_000;

/** Simple LCS line-by-line diff for file comparison. */
export function computeLineDiff(oldText: string, newText: string): LineDiff[] {
  const oldLines = oldText ? oldText.split("\n") : [];
  const newLines = newText ? newText.split("\n") : [];
  const dels = () => oldLines.map((text): LineDiff => ({ type: "del", text }));
  const adds = () => newLines.map((text): LineDiff => ({ type: "add", text }));

  if (!oldLines.length) return adds();
  if (!newLines.length) return dels();

  const n = oldLines.length;
  const m = newLines.length;
  if (n * m > MAX_LCS_CELLS) return [...dels(), ...adds()];

  // dp[i][j] = LCS length of oldLines[0..i) and newLines[0..j)
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i]![j] = oldLines[i - 1] === newLines[j - 1]
        ? dp[i - 1]![j - 1]! + 1
        : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }

  const result: LineDiff[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push({ type: "same", text: oldLines[--i]! });
      j--;
    } else if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      result.push({ type: "add", text: newLines[--j]! });
    } else {
      result.push({ type: "del", text: oldLines[--i]! });
    }
  }
  return result.reverse();
}
