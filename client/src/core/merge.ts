import { diff3Merge } from "node-diff3";
import { findEntry } from "./diff.ts";
import { addTree, TREE_MODE, type Entry, type TreeLoader, type Trees } from "./merkle.ts";
import { planUpdate } from "./update.ts";
import { childPath } from "./util.ts";

/** The part of a commit history walks need. `parents` is only stored for merge commits. */
export type CommitNode = { parent: string | null; parents?: string[]; timestamp: number };
export const parentsOf = (c: CommitNode): string[] => c.parents ?? (c.parent ? [c.parent] : []);

type LoadCommit = (hash: string) => Promise<CommitNode>;

/** Every commit reachable from `start`, including it. */
export async function ancestors(start: string, load: LoadCommit): Promise<Set<string>> {
  const seen = new Set<string>();
  for (const queue = [start]; queue.length; ) {
    const h = queue.pop()!;
    if (seen.has(h)) continue;
    seen.add(h);
    queue.push(...parentsOf(await load(h)));
  }
  return seen;
}

/**
 * The best common ancestor of `a` and `b`: a common ancestor that no other common ancestor
 * descends from. Null when the histories are unrelated. With several (criss-cross merges)
 * it picks the newest and warns.
 */
export async function mergeBase(a: string, b: string, load: LoadCommit): Promise<string | null> {
  const ofA = await ancestors(a, load);
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const queue = [b]; queue.length; ) {
    const h = queue.pop()!;
    if (seen.has(h)) continue;
    seen.add(h);
    if (ofA.has(h)) candidates.push(h); // don't walk past it: its ancestors are worse bases
    else queue.push(...parentsOf(await load(h)));
  }
  const best: string[] = [];
  for (const c of candidates) {
    let dominated = false;
    for (const d of candidates) if (d !== c && (await ancestors(d, load)).has(c)) dominated = true;
    if (!dominated) best.push(c);
  }
  if (best.length > 1) {
    console.warn(`warning: ${best.length} merge bases, using the newest; expect extra conflicts`);
    const times = await Promise.all(best.map(async (h) => (await load(h)).timestamp));
    return best[times.indexOf(Math.max(...times))]!;
  }
  return best[0] ?? null;
}

// ---------------------------------------------------------------- file contents

const MAX_TEXT = 10 * 1024 * 1024;

/** True for content merged as a whole file: has NUL in the first 8 KB, isn't UTF-8, or is over 10 MB. */
export function isBinary(bytes: Uint8Array): boolean {
  if (bytes.length > MAX_TEXT || bytes.subarray(0, 8192).includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

/** Lines with their own terminators, so CRLF and a missing final newline survive the merge. */
const lines = (text: string) => (text ? text.split(/(?<=\n)/) : []);

/**
 * Three-way line merge. Conflicts get diff3-style markers that always show the base. Edits on
 * adjacent lines are one conflict, like git.
 */
export function merge3(
  base: string,
  ours: string,
  theirs: string,
  labels: { ours: string; theirs: string },
): { text: string; conflict: boolean } {
  const eol = ours.includes("\r\n") ? "\r\n" : "\n";
  const block = (part: string[]) => {
    const s = part.join("");
    return s && !s.endsWith("\n") ? s + eol : s;
  };
  let text = "";
  let conflict = false;
  for (const r of diff3Merge(lines(ours), lines(base), lines(theirs), { excludeFalseConflicts: true })) {
    if (r.ok) text += r.ok.join("");
    else {
      conflict = true;
      const c = r.conflict!;
      text +=
        `<<<<<<< ${labels.ours}${eol}${block(c.a)}||||||| base${eol}${block(c.o)}` +
        `=======${eol}${block(c.b)}>>>>>>> ${labels.theirs}${eol}`;
    }
  }
  return { text, conflict };
}

// ---------------------------------------------------------------- trees

export type Side = { hash: string; mode: number } | null;
export type Conflict = {
  path: string;
  kind: "content" | "binary" | "modify/delete" | "add/add" | "file/dir" | "rename";
  /** More paths that belong to it: where the file went (file/dir), or both new names (rename). */
  others?: string[];
  /** Set by `ovc add`: the user confirmed a conflict that has no markers to remove. */
  resolved?: boolean;
  base: Side;
  ours: Side;
  theirs: Side;
};
export type MergeIO = {
  load: TreeLoader;
  readBlob: (hash: string) => Promise<Uint8Array>;
  writeBlob: (bytes: Uint8Array) => Promise<string>;
};

const same = (x?: Entry, y?: Entry) => x?.type === y?.type && x?.hash === y?.hash && x?.mode === y?.mode;
const sideOf = (e?: Entry): Side => (e ? { hash: e.hash, mode: e.mode } : null);

// ---------------------------------------------------------------- renames

/**
 * Files renamed between two trees without a content change, as old path → new path. Only a hash
 * that appears exactly once among the removed files and once among the added ones counts, so it
 * never guesses. Empty files are ignored.
 */
async function renames(from: string, to: string, load: TreeLoader): Promise<Map<string, string>> {
  const { deletes, writes } = await planUpdate(from, to, load);
  const removed = new Map<string, string[]>();
  const added = new Map<string, string[]>();
  const note = (m: Map<string, string[]>, hash: string, path: string) => m.set(hash, [...(m.get(hash) ?? []), path]);
  for (const path of deletes) {
    const e = await findEntry(from, path, load);
    if (e?.type === "blob" && e.size) note(removed, e.hash, path);
  }
  for (const w of writes) {
    if (w.size && (await findEntry(from, w.path, load))?.type !== "blob") note(added, w.hash, w.path);
  }
  const out = new Map<string, string>();
  for (const [hash, olds] of removed) {
    const news = added.get(hash);
    if (olds.length === 1 && news?.length === 1) out.set(olds[0]!, news[0]!);
  }
  return out;
}

/** A copy of a tree with `path` set to `entry` (null removes it). Returns undefined when empty. */
async function setEntry(
  root: string | null,
  path: string,
  entry: Entry | null,
  load: TreeLoader,
  trees: Trees,
): Promise<string | undefined> {
  const [name, ...rest] = path.split("/") as [string, ...string[]];
  const entries = new Map((root ? await load(root) : []).map((e) => [e.name, e]));
  if (rest.length) {
    const cur = entries.get(name);
    const sub = await setEntry(cur?.type === "tree" ? cur.hash : null, rest.join("/"), entry, load, trees);
    if (sub) entries.set(name, { name, type: "tree", hash: sub, size: 0, mode: TREE_MODE });
    else entries.delete(name);
  } else if (entry) entries.set(name, { ...entry, name });
  else entries.delete(name);
  return entries.size ? addTree(trees, [...entries.values()]) : undefined;
}

/** True when a file can be put at `path`: nothing is there and no parent of it is a file. */
async function isFree(tree: string, path: string, load: TreeLoader): Promise<boolean> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    if ((await findEntry(tree, parts.slice(0, i).join("/"), load))?.type === "blob") return false;
  }
  return !(await findEntry(tree, path, load));
}

/**
 * When one side renamed a file and the other changed it, moves the file to its new name in the
 * base and in the other side, so the ordinary three-way merge applies the change there. Both
 * sides renaming it differently, or one renaming what the other deleted, is a "rename" conflict
 * that keeps the new files.
 */
async function applyRenames(base: string, ours: string, theirs: string, load: TreeLoader, trees: Trees) {
  const conflicts: Conflict[] = [];
  const moved = { base, ours, theirs };
  const found = { ours: await renames(base, ours, load), theirs: await renames(base, theirs, load) };
  for (const [side, other] of [["ours", "theirs"], ["theirs", "ours"]] as const) {
    for (const [from, to] of found[side]) {
      const elsewhere = found[other].get(from);
      if (elsewhere !== undefined) {
        if (elsewhere !== to && side === "ours") {
          conflicts.push({
            path: from,
            kind: "rename",
            others: [to, elsewhere],
            base: sideOf((await findEntry(base, from, load))!),
            ours: sideOf((await findEntry(ours, to, load))!),
            theirs: sideOf((await findEntry(theirs, elsewhere, load))!),
          });
        }
        continue;
      }
      const was = await findEntry(moved.base, from, load);
      const now = await findEntry(moved[other], from, load);
      if (was && !now) {
        const kept = sideOf((await findEntry(side === "ours" ? ours : theirs, to, load))!);
        conflicts.push({
          path: from,
          kind: "rename",
          others: [to],
          base: sideOf(was),
          ...(side === "ours" ? { ours: kept, theirs: null } : { ours: null, theirs: kept }),
        });
        continue;
      }
      if (!was || now?.type !== "blob" || same(now, was)) continue;
      // a taken name is left alone: the ordinary merge then reports add/add and modify/delete
      if (!(await isFree(moved[other], to, load)) || !(await isFree(moved.base, to, load))) continue;
      for (const [key, entry] of [["base", was], [other, now]] as const) {
        const without = await setEntry(moved[key], from, null, load, trees);
        moved[key] = (await setEntry(without ?? null, to, entry, load, trees))!;
      }
    }
  }
  return { ...moved, conflicts };
}

/**
 * Merges the changes `base→theirs` into `ours`. Subtrees that only one side changed are taken
 * whole without being read. Conflicted files are written with markers (or as `ours` for binary
 * and modify/delete) and listed in `conflicts`. Touches no working copy, index or ref; the
 * caller stores `trees`.
 */
export async function mergeTrees(
  base: string | null,
  ours: string,
  theirs: string,
  io: MergeIO,
  labels: { ours: string; theirs: string },
): Promise<{ tree: string; trees: Trees; conflicts: Conflict[] }> {
  const trees: Trees = new Map();
  const conflicts: Conflict[] = [];
  const loadTree: TreeLoader = async (h) => trees.get(h) ?? io.load(h);
  const load = async (h: string | null) => new Map((h ? await loadTree(h) : []).map((e) => [e.name, e]));
  const text = async (h?: string) => (h ? new TextDecoder().decode(await io.readBlob(h)) : "");

  async function mergeFile(path: string, b?: Entry, o?: Entry, t?: Entry): Promise<Entry | undefined> {
    if (!o || !t) {
      conflicts.push({ path, kind: "modify/delete", base: sideOf(b), ours: sideOf(o), theirs: sideOf(t) });
      return o ?? t; // keep the edited version so nothing is lost
    }
    const mode = o.mode === b?.mode ? t.mode : o.mode;
    if (o.hash === t.hash || t.hash === b?.hash) return { ...o, mode };
    if (o.hash === b?.hash) return { ...t, mode };

    const conflict = (kind: Conflict["kind"]) => conflicts.push({ path, kind, base: sideOf(b), ours: sideOf(o), theirs: sideOf(t) });
    const bytes = await Promise.all([b ? io.readBlob(b.hash) : new Uint8Array(), io.readBlob(o.hash), io.readBlob(t.hash)]);
    if (bytes.some(isBinary)) {
      conflict("binary");
      return { ...o, mode };
    }
    const merged = merge3(await text(b?.hash), await text(o.hash), await text(t.hash), labels);
    if (merged.conflict) conflict(b ? "content" : "add/add");
    const out = new TextEncoder().encode(merged.text);
    return { name: o.name, type: "blob", hash: await io.writeBlob(out), size: out.length, mode };
  }

  /** Merges three directories (null = absent). Returns undefined when the result is empty. */
  async function mergeDir(prefix: string, b: string | null, o: string | null, t: string | null): Promise<string | undefined> {
    const [mb, mo, mt] = await Promise.all([load(b), load(o), load(t)]);
    const out: Entry[] = [];
    for (const name of new Set([...mb.keys(), ...mo.keys(), ...mt.keys()])) {
      const path = childPath(prefix, name);
      const [eb, eo, et] = [mb.get(name), mo.get(name), mt.get(name)];
      let result: Entry | undefined;
      if (same(eo, et) || same(et, eb)) result = eo;
      else if (same(eo, eb)) result = et;
      else if (eo?.type !== "blob" && et?.type !== "blob") {
        const dir = (e?: Entry) => (e?.type === "tree" ? e.hash : null);
        const hash = await mergeDir(path, dir(eb), dir(eo), dir(et));
        if (hash) result = { name, type: "tree", hash, size: 0, mode: (eo ?? et)!.mode };
      } else if (eo && et && (eo.type === "tree" || et.type === "tree")) {
        // the directory keeps the name; the file is kept next to it so neither side is lost
        const from = eo.type === "tree" ? "theirs" : "ours";
        let aside = `${name}~${from}`;
        while ([mb, mo, mt].some((m) => m.has(aside))) aside += "~";
        out.push({ ...(from === "theirs" ? et! : eo!), name: aside });
        conflicts.push({
          path,
          kind: "file/dir",
          others: [childPath(prefix, aside)],
          base: sideOf(eb),
          ours: sideOf(eo),
          theirs: sideOf(et),
        });
        result = from === "theirs" ? eo : et;
      } else {
        result = await mergeFile(path, eb?.type === "blob" ? eb : undefined, eo, et);
      }
      if (result) out.push(result);
    }
    return out.length ? addTree(trees, out) : undefined;
  }

  let roots: { base: string | null; ours: string; theirs: string } = { base, ours, theirs };
  if (base && base !== ours && base !== theirs) {
    const r = await applyRenames(base, ours, theirs, loadTree, trees);
    conflicts.push(...r.conflicts);
    roots = r;
  }
  const tree = (await mergeDir("", roots.base, roots.ours, roots.theirs)) ?? addTree(trees, []);
  // a renamed file that ran into a directory was set aside: point its rename conflict at where it is
  const aside = new Map(conflicts.filter((c) => c.kind === "file/dir").map((c) => [c.path, c.others![0]!]));
  for (const c of conflicts) if (c.kind === "rename") c.others = c.others!.map((p) => aside.get(p) ?? p);
  return { tree, trees, conflicts };
}
