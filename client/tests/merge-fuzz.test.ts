// Random histories (edits, deletes, renames, binary files, files swapped for directories) run
// through merge, rebase and squash, checking after every step that nothing is lost or left behind.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { flattenTree } from "../src/core/merkle.ts";
import { readCommit } from "../src/storage/objects.ts";
import {
  abort, checkoutSide, continueRebase, dryRun, finishMerge, merge, readOperation, rebase, skipRebase, type OpResult,
} from "../src/storage/operation.ts";
import { Repository } from "../src/storage/repository.ts";
import { hasAncestor } from "../src/storage/sync.ts";

const SEEDS = Number(process.env.FUZZ_SEEDS ?? 40);
const FIRST = Number(process.env.FUZZ_FIRST ?? 1);
const PATHS = ["a", "b", "c", "d", "d/x", "d/y", "e/f/g", "e/h"];

function random(seed: number) {
  let s = seed * 2654435761;
  const next = (n: number) => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x6d2b79f5) >>> 0;
    return ((s ^ (s >>> 13)) >>> 0) % n; // unsigned before the modulo, or it can go negative
  };
  return { next, pick: <T>(list: T[]) => list[next(list.length)]!, chance: (percent: number) => next(100) < percent };
}
type Random = ReturnType<typeof random>;

const kindOf = (p: string) => stat(p).then((s) => (s.isDirectory() ? "dir" : "file"), () => null);

async function workingFiles(repo: Repository) {
  const out: Record<string, string> = {};
  for (const [path, f] of await repo.files()) out[path] = await Bun.file(f.path).text();
  return Object.fromEntries(Object.entries(out).sort());
}

/** Writes `path`, replacing whatever file or directory is in the way. */
async function write(repo: Repository, path: string, content: string) {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const parent = join(repo.root, ...parts.slice(0, i));
    if ((await kindOf(parent)) === "file") await rm(parent);
  }
  const full = join(repo.root, path);
  if ((await kindOf(full)) === "dir") await rm(full, { recursive: true });
  await mkdir(dirname(full), { recursive: true });
  await Bun.write(full, content);
}

function content(r: Random, previous?: string) {
  if (r.chance(10)) return `bin\0${r.next(4)}`;
  const lines = previous && !previous.includes("\0") ? previous.split("\n") : ["1", "2", "3", "4", "5", "6", "7"];
  lines[r.next(lines.length)] = `edit ${r.next(1000)}`;
  return lines.join("\n");
}

const trace = (s: string) => process.env.FUZZ_LOG && process.stderr.write(`  ${s}\n`);

async function randomCommit(repo: Repository, r: Random, message: string) {
  trace(message);
  for (let i = r.next(3) + 1; i > 0; i--) {
    const files = Object.keys(await workingFiles(repo)).filter((f) => f !== "keep");
    const what = r.next(10);
    if (what < 2 && files.length > 1) await rm(join(repo.root, r.pick(files)));
    else if (what < 4 && files.length) {
      const from = r.pick(files);
      const to = r.pick([...PATHS, "moved", "z/moved"]);
      if (to === from) continue;
      const text = await Bun.file(join(repo.root, from)).text();
      await rm(join(repo.root, from));
      await write(repo, to, text);
    } else {
      const path = what < 7 && files.length ? r.pick(files) : r.pick(PATHS);
      const old = files.includes(path) ? await Bun.file(join(repo.root, path)).text() : undefined;
      await write(repo, path, content(r, old));
    }
  }
  await repo.add(["."]);
  await repo.commit(message);
}

async function snapshot(repo: Repository) {
  return {
    head: await repo.headCommit(),
    branch: await repo.currentBranch(),
    files: await workingFiles(repo),
    index: (await repo.getIndex()).list().map((e) => `${e.path} ${e.hash} ${e.mode}`),
    operation: await readOperation(repo),
  };
}

async function expectClean(repo: Repository) {
  expect(await readOperation(repo)).toBeNull();
  expect(await repo.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });
  const tracked = [...(await flattenTree((await repo.headTree())!, repo.loader()))]
    .filter(([, e]) => e.type === "blob").map(([p]) => p).sort();
  expect(Object.keys(await workingFiles(repo)).sort()).toEqual(tracked);
}

/** Settles every conflict some way a user could: edit, take a side, delete. */
async function resolveAll(repo: Repository, r: Random) {
  const op = (await readOperation(repo))!;
  for (const c of op.conflicts) {
    if (c.kind === "file/dir") await rm(join(repo.root, c.others![0]!), { force: true });
    else if (c.kind === "rename") {
      for (const p of c.others!) if (r.chance(30)) await rm(join(repo.root, p), { force: true });
    } else if (r.chance(50)) await checkoutSide(repo, r.pick(["ours", "theirs"]), [c.path]);
    else if (r.chance(25)) await rm(join(repo.root, c.path), { force: true });
    else await write(repo, c.path, "resolved\n");
  }
  // a side taken by checkout can itself hold markers from nowhere: rewrite any that do
  for (const [path, text] of Object.entries(await workingFiles(repo))) {
    if (/^(<{7}|\|{7}|>{7}) /m.test(text)) await write(repo, path, "resolved\n");
  }
  await repo.add(["."]);
}

const summary = (r: { conflicts: { path: string; kind: string }[] }) => r.conflicts.map((c) => `${c.kind} ${c.path}`).sort();

async function scenario(seed: number) {
  const r = random(seed);
  const repo = await Repository.init(await mkdtemp(join(tmpdir(), "ovc-fuzz-")));
  try {
    for (let i = r.next(5) + 2; i > 0; i--) await write(repo, r.pick(PATHS), content(r));
    await write(repo, "keep", "never touched\n");
    await repo.add(["."]);
    await repo.commit("base");
    await repo.createBranch("feature");
    for (let i = r.next(3) + 1; i > 0; i--) await randomCommit(repo, r, `main ${i}`);
    await repo.checkout("feature");
    expect(await repo.statusDetailed()).toEqual({ staged: [], unstaged: [], untracked: [] });
    for (let i = r.next(3) + 1; i > 0; i--) await randomCommit(repo, r, `feature ${i}`);

    const mode = r.pick(["merge", "rebase", "squash"] as const);
    trace(mode);
    const kind = mode === "merge" ? "merge" : "rebase";
    const start = () => (mode === "merge" ? merge(repo, "main") : rebase(repo, "main", { squash: mode === "squash" }));

    const before = await snapshot(repo);
    const dry = await dryRun(repo, kind, "main", { squash: mode === "squash" });
    expect(await snapshot(repo)).toEqual(before);

    let res: OpResult = await start();
    if (res.status === "conflict") {
      expect(dry.status).toBe("conflict");
      if (dry.status === "conflict") expect(summary(dry)).toEqual(summary(res));
      // make a mess, then abort: everything must be exactly as before
      for (const c of res.conflicts) {
        if (r.chance(40) && c.kind !== "file/dir" && c.kind !== "rename") await write(repo, c.path, "scribble\n");
      }
      if (r.chance(30)) await resolveAll(repo, r);
      await abort(repo, kind);
      expect(await snapshot(repo)).toEqual(before);
      res = await start();
    } else expect(dry.status).not.toBe("conflict");

    for (let steps = 0; res.status === "conflict"; steps++) {
      expect(steps).toBeLessThan(10);
      if (mode === "rebase" && r.chance(20)) res = await skipRebase(repo);
      else {
        await resolveAll(repo, r);
        if (kind === "merge") {
          await finishMerge(repo, (await readOperation(repo))!);
          break;
        }
        res = await continueRebase(repo);
      }
    }

    await expectClean(repo);
    expect(await repo.currentBranch()).toBe("feature");
    const main = (await repo.readBranch("main"))!;
    const tip = (await repo.headCommit())!;
    expect(await hasAncestor(repo.ovc, tip, main)).toBe(true);
    expect(await Bun.file(join(repo.root, "keep")).text()).toBe("never touched\n");
    if (kind === "merge") expect(await hasAncestor(repo.ovc, tip, before.head)).toBe(true);
    else for (let h: string | null = tip; h && h !== main; h = (await readCommit(repo.ovc, h)).parents[0] ?? null) {
      expect((await readCommit(repo.ovc, h)).parents).toHaveLength(1); // a rebase makes no merge commits
    }
    // switching branches afterwards works, whatever changed between files and directories
    await repo.checkout("main");
    await expectClean(repo);
    await repo.checkout("feature");
    await expectClean(repo);
  } finally {
    await rm(repo.root, { recursive: true, force: true });
  }
}

test(`random histories survive merge, rebase and squash (${SEEDS} seeds)`, async () => {
  const failed: string[] = [];
  const warn = console.warn;
  console.warn = () => {};
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    if (process.env.FUZZ_LOG) process.stderr.write(`seed ${seed} ${Date.now()}\n`);
    await scenario(seed).catch((e) => failed.push(`seed ${seed}: ${String(e.message ?? e).slice(0, 600)}`));
  }
  console.warn = warn;
  expect(failed.slice(0, 5)).toEqual([]);
}, 600_000);
