import { expect, test } from "bun:test";
import { sha256 } from "../src/core/hash.ts";
import { mergeBase, merge3, mergeTrees, type CommitNode, type MergeIO } from "../src/core/merge.ts";
import { EXEC_MODE, FILE_MODE, flattenTree, treeFromPaths, type Entry } from "../src/core/merkle.ts";

// ---------------------------------------------------------------- mergeBase

/** Builds commits from `{ child: [parents...] }`; timestamps follow insertion order. */
function graph(edges: Record<string, string[]>) {
  const nodes = new Map<string, CommitNode>();
  Object.entries(edges).forEach(([h, ps], i) =>
    nodes.set(h, { parent: ps[0] ?? null, parents: ps.length > 1 ? ps : undefined, timestamp: i }),
  );
  return async (h: string) => nodes.get(h)!;
}

test("mergeBase: straight line, fork, unrelated", async () => {
  const load = graph({ A: [], B: ["A"], C: ["B"], D: ["B"], X: [] });
  expect(await mergeBase("C", "D", load)).toBe("B");
  expect(await mergeBase("C", "B", load)).toBe("B");
  expect(await mergeBase("C", "X", load)).toBeNull();
});

test("mergeBase: after a merge, the base is the tip merged last time", async () => {
  // main: A-B-M-E, feature: A-C-F, M merged C into main
  const load = graph({ A: [], B: ["A"], C: ["A"], M: ["B", "C"], E: ["M"], F: ["C"] });
  expect(await mergeBase("E", "F", load)).toBe("C");
});

test("mergeBase: criss-cross picks one valid base", async () => {
  const load = graph({ A: [], B: ["A"], C: ["A"], M1: ["B", "C"], M2: ["C", "B"] });
  expect(["B", "C"]).toContain((await mergeBase("M1", "M2", load))!);
});

// ---------------------------------------------------------------- merge3

const L = { ours: "main", theirs: "feature" };

test("merge3: separate edits merge cleanly, adjacent edits conflict", () => {
  const base = "a\nb\nc\nd\ne\n";
  expect(merge3(base, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n", L)).toEqual({ text: "A\nb\nc\nd\nE\n", conflict: false });
  expect(merge3(base, "a\nB\nc\nd\ne\n", "a\nb\nC\nd\ne\n", L).conflict).toBe(true);
});

test("merge3: conflict markers include the base", () => {
  const r = merge3("timeout = 30\n", "timeout = 60\n", "timeout = 30000\n", L);
  expect(r.text).toBe(
    "<<<<<<< main\ntimeout = 60\n||||||| base\ntimeout = 30\n=======\ntimeout = 30000\n>>>>>>> feature\n",
  );
});

test("merge3: keeps CRLF, a missing final newline, and empty files", () => {
  expect(merge3("a\r\nb\r\nc", "A\r\nb\r\nc", "a\r\nb\r\nC", L).text).toBe("A\r\nb\r\nC");
  expect(merge3("", "", "x", L)).toEqual({ text: "x", conflict: false });
  const r = merge3("a", "b", "c", L);
  expect(r.text).toBe("<<<<<<< main\nb\n||||||| base\na\n=======\nc\n>>>>>>> feature\n");
});

// ---------------------------------------------------------------- mergeTrees

/** In-memory object store. `files` maps path to content, or [content, mode]. */
function store() {
  const blobs = new Map<string, Uint8Array>();
  const trees = new Map<string, Entry[]>();
  const loads: string[] = [];
  const io: MergeIO = {
    load: async (h) => (loads.push(h), trees.get(h)!),
    readBlob: async (h) => blobs.get(h)!,
    writeBlob: async (b) => (blobs.set(sha256(b), b), sha256(b)),
  };
  const tree = (files: Record<string, string | [string, number]>) => {
    const list = Object.entries(files).map(([path, v]) => {
      const [text, mode] = typeof v === "string" ? [v, FILE_MODE] : v;
      const bytes = new TextEncoder().encode(text);
      blobs.set(sha256(bytes), bytes);
      return { path, hash: sha256(bytes), size: bytes.length, mode };
    });
    const t = treeFromPaths(list);
    for (const [h, e] of t.trees) trees.set(h, e);
    return t.hash;
  };
  /** Path → content (or "mode:content" when executable) of a merged tree. */
  const read = async (hash: string, extra: Map<string, Entry[]>) => {
    const load = async (h: string) => extra.get(h) ?? trees.get(h)!;
    const out: Record<string, string> = {};
    for (const [p, e] of await flattenTree(hash, load)) {
      if (e.type !== "blob") continue;
      const text = new TextDecoder().decode(blobs.get(e.hash));
      out[p] = e.mode === EXEC_MODE ? `x:${text}` : text;
    }
    return out;
  };
  return { io, tree, read, loads };
}

async function merge(base: Record<string, any> | null, ours: Record<string, any>, theirs: Record<string, any>) {
  const s = store();
  const [b, o, t] = [base && s.tree(base), s.tree(ours), s.tree(theirs)];
  const r = await mergeTrees(b, o, t, s.io, L);
  return { files: await s.read(r.tree, r.trees), conflicts: r.conflicts.map((c) => [c.path, c.kind]), s, r, o };
}

test("mergeTrees: one-sided changes, both directions", async () => {
  const base = { "a.txt": "a", "b.txt": "b", "c.txt": "c" };
  for (const [ours, theirs] of [
    [{ ...base, "a.txt": "A", "new.txt": "n" }, { "a.txt": "a", "b.txt": "B" }],
    [{ "a.txt": "a", "b.txt": "B" }, { ...base, "a.txt": "A", "new.txt": "n" }],
  ]) {
    const r = await merge(base, ours!, theirs!);
    expect(r.files).toEqual({ "a.txt": "A", "b.txt": "B", "new.txt": "n" });
    expect(r.conflicts).toEqual([]);
  }
});

test("mergeTrees: both edit one file, clean and conflicting", async () => {
  const clean = await merge({ f: "1\n2\n3\n4\n" }, { f: "X\n2\n3\n4\n" }, { f: "1\n2\n3\nY\n" });
  expect(clean.files).toEqual({ f: "X\n2\n3\nY\n" });

  const r = await merge({ f: "1\n" }, { f: "2\n" }, { f: "3\n" });
  expect(r.conflicts).toEqual([["f", "content"]]);
  expect(r.files.f).toContain("||||||| base\n1\n");
});

test("mergeTrees: modify/delete keeps the edited file, both directions", async () => {
  for (const [ours, theirs] of [[{ f: "edited" }, {}], [{}, { f: "edited" }]]) {
    const r = await merge({ f: "orig", keep: "k" }, { keep: "k", ...ours }, { keep: "k", ...theirs });
    expect(r.files).toEqual({ f: "edited", keep: "k" });
    expect(r.conflicts).toEqual([["f", "modify/delete"]]);
  }
});

test("mergeTrees: add/add merges against an empty base", async () => {
  const same = await merge({}, { n: "same" }, { n: "same" });
  expect(same.conflicts).toEqual([]);
  const diff = await merge({}, { n: "ours\n" }, { n: "theirs\n" });
  expect(diff.conflicts).toEqual([["n", "add/add"]]);
});

test("mergeTrees: binary conflict keeps ours", async () => {
  const r = await merge({ bin: "a\0" }, { bin: "o\0" }, { bin: "t\0" });
  expect(r.conflicts).toEqual([["bin", "binary"]]);
  expect(r.files.bin).toBe("o\0");
});

test("mergeTrees: mode merges separately from content", async () => {
  const r = await merge({ f: "1\n2\n3\n" }, { f: ["1\n2\n3\n", EXEC_MODE] }, { f: "1\n2\nC\n" });
  expect(r.files).toEqual({ f: "x:1\n2\nC\n" });
});

test("mergeTrees: emptied directories are dropped", async () => {
  const r = await merge({ "d/f": "1", g: "g" }, { g: "g" }, { "d/f": "1", g: "G" });
  expect(r.files).toEqual({ g: "G" });
});

test("mergeTrees: file against directory keeps both, in both directions", async () => {
  const a = await merge({ x: "1" }, { x: "2" }, { "x/y": "3" });
  expect(a.files).toEqual({ "x/y": "3", "x~ours": "2" });
  expect(a.r.conflicts.map((c) => [c.path, c.kind, c.others])).toEqual([["x", "file/dir", ["x~ours"]]]);
  const b = await merge({ k: "k" }, { k: "k", "d/x/y": "3" }, { k: "k", "d/x": "2", "x~theirs": "taken" });
  expect(b.files).toEqual({ k: "k", "d/x/y": "3", "d/x~theirs": "2", "x~theirs": "taken" });
});

// ---------------------------------------------------------------- renames

test("rename on one side + edit on the other applies the edit at the new name, both directions", async () => {
  const base = { "old/f.txt": "1\n2\n3\n", keep: "k" };
  const renamed = { "new/dir/g.txt": "1\n2\n3\n", keep: "k" };
  const edited = { "old/f.txt": "1\n2\nTHREE\n", keep: "k" };
  for (const [ours, theirs] of [[renamed, edited], [edited, renamed]]) {
    const r = await merge(base, ours!, theirs!);
    expect(r.files).toEqual({ "new/dir/g.txt": "1\n2\nTHREE\n", keep: "k" });
    expect(r.conflicts).toEqual([]);
  }
  const mode = await merge(base, renamed, { "old/f.txt": ["1\n2\n3\n", EXEC_MODE], keep: "k" });
  expect(mode.files).toEqual({ "new/dir/g.txt": "x:1\n2\n3\n", keep: "k" });
});

test("rename: two different new names conflict and keep both; the same name merges cleanly", async () => {
  const r = await merge({ f: "x" }, { a: "x" }, { b: "x" });
  expect(r.files).toEqual({ a: "x", b: "x" });
  expect(r.r.conflicts.map((c) => [c.path, c.kind, c.others])).toEqual([["f", "rename", ["a", "b"]]]);
  const same = await merge({ f: "x" }, { a: "x" }, { a: "x" });
  expect([same.files, same.conflicts]).toEqual([{ a: "x" }, []]);
});

test("rename on one side, delete on the other: reported, new file kept, both directions", async () => {
  const base = { f: "x", keep: "k" };
  const renamed = { g: "x", keep: "k" };
  for (const [ours, theirs] of [[renamed, { keep: "k" }], [{ keep: "k" }, renamed]]) {
    const r = await merge(base, ours!, theirs!);
    expect(r.files).toEqual(renamed);
    expect(r.r.conflicts.map((c) => [c.path, c.kind, c.others])).toEqual([["f", "rename", ["g"]]]);
  }
});

test("rename into a name that is a directory on the other side points at where the file went", async () => {
  const r = await merge({ c: "x" }, { "d/y": "y" }, { d: "x" });
  expect(r.files).toEqual({ "d/y": "y", "d~theirs": "x" });
  const rename = r.r.conflicts.find((c) => c.kind === "rename")!;
  expect(rename.others).toContain("d~theirs");
  expect(rename.others).not.toContain("d");
});

test("rename: never guesses between identical files, and leaves a taken name to the normal merge", async () => {
  const twins = await merge({ a: "same", b: "same" }, { c: "same", d: "same" }, { a: "edited", b: "same" });
  expect(twins.conflicts).toEqual([["a", "modify/delete"]]);
  const taken = await merge({ f: "x\n" }, { g: "x\n" }, { f: "edit\n", g: "other\n" });
  expect(taken.conflicts.map((c) => c[1]).sort()).toEqual(["add/add", "modify/delete"]);
  expect(taken.files.f).toBe("edit\n"); // nothing is lost
});

test("mergeTrees: subtrees changed on one side only are never read", async () => {
  const base = { "big/a": "a", "big/deep/b": "b", "src/c": "c" };
  const s = store();
  const [b, o, t] = [s.tree(base), s.tree({ ...base, "src/c": "C" }), s.tree({ ...base, "big/a": "A" })];
  const r = await mergeTrees(b, o, t, s.io, L);
  expect(await s.read(r.tree, r.trees)).toEqual({ "big/a": "A", "big/deep/b": "b", "src/c": "C" });
  // a subtree that is the same on all three sides is never read
  const deep = (await flattenTree(b, s.io.load)).get("big/deep")!.hash;
  s.loads.length = 0;
  await mergeTrees(b, o, t, s.io, L);
  expect(s.loads).not.toContain(deep);
});
