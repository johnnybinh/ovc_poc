#!/usr/bin/env bun
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { cp, mkdir, rename, rm, truncate } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { daemonCommand, install, uninstall } from "./boot.ts";
import { diffTrees, type Change } from "../core/diff.ts";
import type { Conflict } from "../core/merge.ts";
import { ignoredPath } from "../core/ignore.ts";
import { FROM_SOURCE, OVC_DIR, overlayDir, RELEASE_DIR, repoDir, send, SOCK_PATH, type Response } from "../core/ipc.ts";
import { fileMode, flattenTree, type Entry, type TreeLoader, type WorkFile } from "../core/merkle.ts";
import type { TreeEntry } from "../core/remote-client.ts";
import { removeToken, saveToken, serverKey, tokensPath } from "../core/auth-token.ts";
import { childPath } from "../core/util.ts";
import { formatPerson, readCommit, writeAtomic } from "../storage/objects.ts";
import {
  abort,
  checkoutSide,
  continueRebase,
  dryRun,
  finishMerge,
  isPending,
  merge,
  NEEDS_ADD,
  readOperation,
  rebase,
  skipRebase,
  type DryRun,
  type OpResult,
} from "../storage/operation.ts";
import { Repository } from "../storage/repository.ts";
import { fetchBlobs, fetchHistory, push } from "../storage/sync.ts";

const USAGE = `usage: ovc <command>

accounts (create the token on the server's web page, Settings -> Access tokens):
  login <server-url>       save an access token for a server (pasted, or from OVC_TOKEN)
  logout <server-url>      forget the saved token

mounts (a lazily downloaded working copy of a server repository):
  clone <url> [<mountpoint>] mount the server's main branch (default ./<repo>); files
                           download when first opened
  rm <mountpoint>          unmount; local edits and history stay for the next clone
  daemon [status|stop|restart|install|uninstall]
                           control the background daemon that serves the mounts;
                           install makes it start at login/boot

version control (inside a mount, or in a plain folder after ovc init):
  init                     create an empty repository in the current directory
  add <file...>            add file contents to the staging index
  status                   show staged, unstaged, and untracked changes
  commit -m <message>      snapshot the staged tree
  log                      show commit history
  diff [<a> [<b>]]         changes HEAD..working tree, <a>..working tree, or <a>..<b>
  tree [<rev>]             visualize the Merkle tree of working directory or a commit
  branch [<name>]          list branches or create a new branch
  checkout [-b] <target>   switch to a branch or restore a commit (plain folders only)
  config <key> [<value>]   read or set user.name / user.email (author of new commits)
  remote add <name> <url>  add a remote repository server
  push [<remote>] [<branch>] push commits and Merkle objects to remote
  pull [--rebase] [<remote>] [<branch>]
                           fetch new commits; when both sides have new commits, merge them
                           (or replay yours on top with --rebase)
  merge [--dry-run] <branch|commit>
                           join another history into this branch with a two-parent commit
  merge --abort            undo a merge stopped at a conflict
  rebase [--dry-run] <upstream>
                           replay this branch's commits on top of <upstream>
  rebase --squash [-m <message>] [--dry-run] <upstream>
                           combine this branch's commits into one on top of <upstream>
                           (git calls this 'merge --squash')
  rebase --continue|--skip|--abort
                           go on after fixing a conflict, drop the conflicted commit,
                           or undo the whole rebase
  checkout --ours|--theirs <path>...
                           take one side of a conflicted file (then commit or --continue)

during a rebase, "ours" (the first side of a conflict) is <upstream> and "theirs" is your commit`;

const color = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

const MARK = { ADDED: "A", DELETED: "D", MODIFIED: "M", TYPE_CHANGED: "T" } as const;
const printChanges = (changes: Change[]) => {
  for (const c of changes) console.log(`${MARK[c.status]}  ${c.path}`);
};

/** Prints one `ovc status` section; skipped when `lines` is empty. */
function printSection(title: string, hint: string, lines: string[], paint: (s: string) => string) {
  if (!lines.length) return;
  console.log(title);
  console.log(`  (${hint})`);
  for (const line of lines) console.log(paint(`\t${line}`));
  console.log();
}

// ------------------------------------------------------------------ daemon and mounts

/** Whether the daemon's socket is there. A named pipe (Windows) has no file to check, so ask the daemon. */
async function socketExists(): Promise<boolean> {
  if (process.platform !== "win32") return existsSync(SOCK_PATH);
  return send({ cmd: "status" }).then(
    () => true,
    () => false,
  );
}

async function ensureDaemon() {
  try {
    await send({ cmd: "status" });
    return;
  } catch {
    // not running, fall through to spawn
  }
  const proc = Bun.spawn(daemonCommand(), {
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
    windowsHide: true,
  });
  proc.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await socketExists()) {
      try {
        await send({ cmd: "status" });
        return;
      } catch {
        // socket file exists but not accepting yet
      }
    }
  }
  throw new Error("daemon did not start in time");
}

function report(res: Response): number {
  if (!res.ok) {
    console.error("error:", res.error);
    return 1;
  }
  console.log("ok");
  for (const m of res.mounts ?? []) console.log(`  ${m.mountpoint}  <-  ${m.remote}`);
  return 0;
}

/**
 * A mountpoint with symlinks in its parents resolved. A shell reports the resolved path as its
 * cwd (macOS: /tmp is /private/tmp), so mounts have to be registered under it to be recognized.
 */
function canonical(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path)); // not the mountpoint itself: it may not exist yet
  } catch {
    return path;
  }
}

/** True if `dir` holds a file at any depth. Empty folders don't count: `ovc rm` leaves its mountpoint behind. */
function hasFiles(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((e) => !e.isDirectory() || hasFiles(join(dir, e.name)));
  } catch {
    return false; // missing, or a stale mount: the daemon reports those
  }
}

/** The mount that contains `cwd`, or null when there is none or the daemon isn't running. */
async function mountOf(cwd: string): Promise<string | null> {
  const res = await send({ cmd: "status" }).catch(() => null);
  if (!res?.ok) return null;
  return res.mounts?.map((m) => m.mountpoint).find((mp) => cwd === mp || cwd.startsWith(`${mp}/`)) ?? null;
}

/** A mount's repository. Its files come from the daemon, so files nobody opened are never read. */
function mountRepo(mountpoint: string): Repository {
  return new Repository(
    mountpoint,
    repoDir(mountpoint),
    async (isIgnored) => {
      const res = await send({ cmd: "files", mountpoint });
      if (!res.ok) throw new Error(res.error);
      const files = new Map<string, WorkFile>();
      for (const f of res.files ?? []) {
        if (!ignoredPath(isIgnored, f.repoPath)) {
          files.set(f.repoPath, { path: f.path, size: f.size, mode: fileMode(f.mode), hash: f.hash });
        }
      }
      return files;
    },
    async (update) => {
      const res = await send({ cmd: "update", mountpoint, update });
      if (!res.ok) throw new Error(res.error);
      // macOS keeps the old size of a file the daemon replaced and cuts reads off there. A
      // truncate to the new size, made through the mount, is what updates the kernel.
      if (process.platform === "darwin") {
        for (const w of update.writes) await truncate(join(mountpoint, w.path), w.size).catch(() => {}); // NFS is read-only
      }
    },
  );
}

/** The repository for `cwd`: the mount it's in, otherwise the nearest plain folder with `.ovc`. */
async function openRepo(cwd: string): Promise<Repository> {
  const mountpoint = await mountOf(cwd);
  return mountpoint ? mountRepo(mountpoint) : Repository.find(cwd);
}

/**
 * Turns the plain folder `repo` into a mount of `remote` at the same path. Its `.ovc` moves to the
 * state folder, where a mount keeps its metadata, and the daemon mounts HEAD's files over the folder,
 * reading committed content from the local object store. Only a clean folder is mounted: the mount
 * hides what is on disk, so changes that aren't committed would seem to vanish. Nothing on disk is
 * deleted; `ovc rm` shows the folder's own files again.
 */
async function mountInPlace(repo: Repository, remote: string): Promise<number> {
  const mountpoint = canonical(repo.root);
  const notMounted = (why: string) => {
    console.log(`Not mounted: ${why}`);
    return 0; // the remote was added; push and pull work in a plain folder too
  };
  if (process.platform === "win32") return notMounted("WinFsp can only mount on an empty folder; use ovc clone <url> <folder>");
  const { staged, unstaged, untracked } = await repo.statusDetailed();
  if (staged.length || unstaged.length || untracked.length) {
    return notMounted("commit or remove your changes first (see ovc status), then run ovc remote add again");
  }
  const ovc = repoDir(mountpoint);
  // a mount here that was removed (ovc rm, or a clone into this path) left its history and local
  // edits behind; this folder's own .ovc wins, and the old state is kept aside, not deleted
  const overlay = overlayDir(mountpoint);
  const stale = [ovc, overlay].filter((d) => existsSync(d));
  if (stale.length) {
    const suffix = `.replaced-${Date.now()}`;
    for (const d of stale) await rename(d, d + suffix);
    console.log(`Moved aside the state of an earlier mount at ${mountpoint}: ${stale.map((d) => d + suffix).join(", ")}`);
  }

  const entries: TreeEntry[] = [];
  const head = await repo.headTree();
  for (const [path, e] of head ? await flattenTree(head, repo.loader()) : []) {
    if (e.type === "blob") entries.push({ path, size: e.size, mode: e.mode, blobId: e.hash });
  }
  await ensureDaemon();
  await mkdir(dirname(ovc), { recursive: true });
  await moveDir(repo.ovc, ovc);
  const res = await send({ cmd: "mount", remote, mountpoint, entries }).catch((e) => ({ ok: false, error: String(e) }) as const);
  if (!res.ok) {
    await moveDir(ovc, repo.ovc); // back to a plain folder, as before
    return notMounted(res.error);
  }
  // the index held disk mtimes; a mount has none, so rebuild it from HEAD
  await mountRepo(mountpoint).resetIndexToTree(head);
  console.log(`Mounted ${remote} at ${mountpoint}`);
  console.log(`Your shell still shows the folder underneath; run: cd ${JSON.stringify(mountpoint)}`);
  return 0;
}

/** rename, or copy then delete when `from` and `to` are on different disks. */
async function moveDir(from: string, to: string) {
  try {
    await rename(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    await cp(from, to, { recursive: true });
    await rm(from, { recursive: true, force: true });
  }
}

/** After new commits in a mount, the daemon can drop its copies of committed files. */
async function dropOverlays(repo: Repository, cwd: string) {
  const mountpoint = await mountOf(cwd);
  if (!mountpoint) return;
  const files = (await repo.getIndex()).list().map((e) => ({ repoPath: e.path, hash: e.hash }));
  await send({ cmd: "committed", mountpoint, files }).catch(() => null);
}

/** Reports how a merge or rebase ended, telling the daemon first when it made commits. */
async function finishOp(res: OpResult, kind: "merge" | "rebase", repo: Repository, cwd: string): Promise<number> {
  if (res.status === "done") await dropOverlays(repo, cwd);
  return reportOp(res, kind);
}

type Command = (args: string[], cwd: string) => Promise<number>;

const commands: Record<string, Command> = {
  async login([url]) {
    if (!url) throw new Error("usage: ovc login <server-url>   e.g. ovc login https://ovc-api.example.com");
    const origin = serverKey(url);
    let token = process.env.OVC_TOKEN?.trim();
    if (!token) {
      if (process.stdin.isTTY) process.stdout.write(`Access token for ${origin}: `);
      for await (const line of console) {
        token = line.trim();
        break;
      }
    }
    if (!token) throw new Error("no token given");
    const res = await fetch(`${origin}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) throw new Error("the server rejected this token (wrong, expired or revoked)");
    if (!res.ok) throw new Error(`${origin}/auth/me failed: HTTP ${res.status}; is this an ovc server?`);
    const me = (await res.json()) as { user: { username: string }; token?: { name: string; expiresAt: string | null } };
    saveToken(origin, token, me.user.username);
    const exp = me.token?.expiresAt ? `, expires ${new Date(me.token.expiresAt).toISOString().slice(0, 10)}` : "";
    console.log(`Logged in to ${origin} as ${me.user.username} (token "${me.token?.name ?? "?"}"${exp})`);
    console.log(`Token saved in ${tokensPath()}`);
    return 0;
  },

  async logout([url]) {
    if (!url) throw new Error("usage: ovc logout <server-url>");
    console.log(removeToken(url) ? `Removed the token for ${serverKey(url)}` : `No token saved for ${serverKey(url)}`);
    return 0;
  },

  async clone([url, target], cwd) {
    if (!url) throw new Error("usage: ovc clone <url> [<mountpoint>]");
    // like git: default to a folder named after the repository (the URL's last segment)
    target ??= decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
    if (!target || target === "." || target === "..") throw new Error("usage: ovc clone <url> <mountpoint>");
    const mountpoint = canonical(resolve(cwd, target));
    const ovc = repoDir(mountpoint);
    let repo: Repository;
    if (existsSync(join(ovc, "HEAD"))) {
      // cloned here before: keep its history, staged changes and local edits
      repo = new Repository(mountpoint, ovc);
      const origin = await repo.getRemote();
      if (origin !== url) throw new Error(`${mountpoint} was cloned from ${origin}; pick another mountpoint`);
    } else {
      // a mount would hide the files already there (git refuses this too)
      if (hasFiles(mountpoint)) throw new Error(`${mountpoint} is not empty; clone into a new or empty folder`);
      repo = await Repository.init(mountpoint, ovc);
      try {
        await repo.setRemote("origin", url);
        const commit = await fetchHistory(repo, url, "main");
        await writeAtomic(repo.branchPath("main"), commit + "\n");
        await repo.resetIndexToTree((await readCommit(ovc, commit)).treeHash);
      } catch (e) {
        await rm(ovc, { recursive: true, force: true }); // so the next clone starts over
        throw e;
      }
    }

    // the daemon uses this file list only when the mountpoint has no saved tree
    const entries: TreeEntry[] = [];
    const head = await repo.headTree();
    for (const [path, e] of head ? await flattenTree(head, repo.loader()) : []) {
      if (e.type === "blob") entries.push({ path, size: e.size, mode: e.mode, blobId: e.hash });
    }
    await ensureDaemon();
    return report(await send({ cmd: "mount", remote: url, mountpoint, entries }));
  },

  async rm([target], cwd) {
    if (!target) throw new Error("usage: ovc rm <mountpoint>");
    return report(await send({ cmd: "unmount", mountpoint: canonical(resolve(cwd, target)) }));
  },

  async daemon([sub = "status"]) {
    if (!["status", "stop", "restart", "install", "uninstall"].includes(sub)) {
      throw new Error("usage: ovc daemon [status|stop|restart|install|uninstall]");
    }
    if (sub === "install" || sub === "uninstall") {
      // the service manager owns the process from here, so stop the one we spawned and
      // wait for it to drop the socket: otherwise it unlinks the new daemon's socket
      if (await send({ cmd: "shutdown" }).catch(() => null)) {
        for (let i = 0; i < 100 && (await socketExists()); i++) await new Promise((r) => setTimeout(r, 100));
      }
      for (const line of await (sub === "install" ? install() : uninstall())) console.log(line);
      return 0;
    }
    const res = await send({ cmd: "status" }).catch(() => null);
    if (!res) {
      if (sub !== "restart") {
        console.log("daemon not running");
        return 0;
      }
      await ensureDaemon();
      console.log("ok");
      return 0;
    }
    if (sub === "status") {
      console.log("daemon running");
      return report(res);
    }
    const code = report(await send({ cmd: "shutdown" }));
    if (sub === "stop") return code;
    // the new daemon remounts what the old one had, from mounts.json in the state folder
    for (let i = 0; i < 50 && (await socketExists()); i++) await new Promise((r) => setTimeout(r, 100));
    await ensureDaemon();
    return 0;
  },

  async init(_args, cwd) {
    if (await mountOf(cwd)) throw new Error("already inside a mount, which is a repository");
    const repo = await Repository.init(cwd);
    console.log(`Initialized empty ovc repository in ${repo.ovc}`);
    return 0;
  },

  async add(args, cwd) {
    if (!args.length) {
      console.error("fatal: nothing specified, nothing added.\nMaybe you wanted to say 'ovc add .'?");
      return 1;
    }
    await (await openRepo(cwd)).add(args, cwd);
    return 0;
  },

  async status(_args, cwd) {
    const repo = await openRepo(cwd);
    const op = await readOperation(repo);
    if (op) {
      const what = op.kind === "merge"
        ? `merging ${op.theirs!.slice(0, 7)}`
        : op.squash ? `squashing onto ${op.upstream}` : `rebasing onto ${op.upstream}, stopped at ${op.current?.slice(0, 7)}`;
      console.log(color.yellow(`You are ${what}.`));
      const next = op.kind === "merge" ? "ovc commit" : "ovc rebase --continue";
      printSection("Unmerged paths:", `fix them, then run "${next}", or "ovc ${op.kind} --abort"`,
        op.conflicts.filter(isPending).map(describeConflict), color.red);
    }
    const { staged, unstaged, untracked } = await repo.statusDetailed();
    if (!staged.length && !unstaged.length && !untracked.length) {
      console.log("nothing to commit, working tree clean");
      return 0;
    }

    console.log(`On branch ${(await repo.currentBranch()) ?? "HEAD (detached)"}\n`);
    const describe = (c: Change) => `${c.status.toLowerCase()}:   ${c.path}`;
    printSection("Changes to be committed:", 'use "ovc commit -m <msg>" to commit', staged.map(describe), color.green);
    printSection(
      "Changes not staged for commit:",
      'use "ovc add <file>..." to update what will be committed',
      unstaged.map(describe),
      color.red,
    );
    printSection("Untracked files:", 'use "ovc add <file>..." to include in what will be committed', untracked, color.red);
    return 0;
  },

  async commit(args, cwd) {
    const { values } = parseArgs({ args, options: { message: { type: "string", short: "m" } } });
    const repo = await openRepo(cwd);
    const op = await readOperation(repo);
    if (op?.kind === "merge") {
      const hash = await finishMerge(repo, op, values.message);
      await dropOverlays(repo, cwd);
      console.log(`[${hash.slice(0, 7)}] ${values.message?.trim() || op.message}`);
      return 0;
    }
    if (!values.message?.trim()) throw new Error("commit message required: ovc commit -m <message>");
    const hash = await repo.commit(values.message);
    console.log(hash ? `[${hash.slice(0, 7)}] ${values.message}` : "nothing to commit, working tree clean");
    if (hash) await dropOverlays(repo, cwd);
    return 0;
  },

  async log(_args, cwd) {
    const repo = await openRepo(cwd);
    let any = false;
    for await (const [hash, c] of repo.log()) {
      any = true;
      const merge = c.parents.length > 1 ? `Merge:  ${c.parents.map((p) => p.slice(0, 7)).join(" ")}\n` : "";
      console.log(
        `commit ${hash}\n${merge}Author: ${formatPerson(c.author)}\nDate:   ${new Date(c.authorDate).toISOString()}\n\n    ${c.message}\n`,
      );
    }
    if (!any) console.log("no commits yet");
    return 0;
  },

  async diff(args, cwd) {
    const repo = await openRepo(cwd);
    const { positionals } = parseArgs({ args, allowPositionals: true });
    if (positionals.length > 2) throw new Error("usage: ovc diff [<a> [<b>]]");
    const [a, b] = positionals;
    if (b) {
      printChanges(await diffTrees(await repo.treeOf(a!), await repo.treeOf(b), repo.loader()));
    } else {
      const work = await repo.workingTree();
      const base = a ? await repo.treeOf(a) : await repo.headTree();
      printChanges(await diffTrees(base, work.hash, repo.loader(work.trees)));
    }
    return 0;
  },

  async tree([rev], cwd) {
    const repo = await openRepo(cwd);
    let rootHash: string;
    let baseTreeHash: string | null = null; // only the working tree is compared (against HEAD)
    let loader: TreeLoader;
    if (rev) {
      rootHash = (await readCommit(repo.ovc, await repo.resolve(rev))).treeHash;
      loader = repo.loader();
    } else {
      const work = await repo.workingTree();
      rootHash = work.hash;
      baseTreeHash = await repo.headTree();
      loader = repo.loader(work.trees);
    }

    const isSame = baseTreeHash !== null && baseTreeHash === rootHash;
    const rootTag = isSame
      ? color.green("[CLEAN - UNCHANGED]")
      : baseTreeHash
        ? color.yellow("[MODIFIED]")
        : color.cyan("[NEW SNAPSHOT]");
    console.log(`\nMerkle Root: ${rootHash} ${rootTag}\n.`);

    const base = baseTreeHash && !isSame ? await flattenTree(baseTreeHash, loader) : new Map<string, Entry>();
    const tagOf = (e: Entry, path: string) => {
      if (!baseTreeHash) return "";
      const old = base.get(path);
      if (!old) return color.cyan("[ADDED]");
      return old.hash !== e.hash ? color.yellow("[MODIFIED]") : color.green("[REUSED]");
    };

    async function printSubtree(hash: string, prefix: string, path: string) {
      const entries = await loader(hash);
      for (const [i, e] of entries.entries()) {
        const isLast = i === entries.length - 1;
        const branch = isLast ? "└── " : "├── ";
        const fullPath = childPath(path, e.name);
        const tag = tagOf(e, fullPath);
        if (e.type === "tree") {
          console.log(`${prefix}${branch}📁 ${color.bold(`${e.name}/`)} (${e.hash.slice(0, 7)}) ${tag}`);
          await printSubtree(e.hash, prefix + (isLast ? "    " : "│   "), fullPath);
        } else {
          console.log(`${prefix}${branch}📄 ${e.name} (${e.hash.slice(0, 7)}, ${e.size}B) ${tag}`);
        }
      }
    }

    await printSubtree(rootHash, "", "");
    return 0;
  },

  async branch([name], cwd) {
    const repo = await openRepo(cwd);
    if (name) {
      await repo.createBranch(name);
      console.log(`Created branch ${name}`);
      return 0;
    }
    const { current, branches } = await repo.listBranches();
    for (const b of branches) console.log(b === current ? `* ${color.green(b)}` : `  ${b}`);
    return 0;
  },

  async checkout(args, cwd) {
    const repo = await openRepo(cwd);
    const { values, positionals } = parseArgs({
      args,
      options: { branch: { type: "boolean", short: "b" }, ours: { type: "boolean" }, theirs: { type: "boolean" } },
      allowPositionals: true,
    });
    if (values.ours || values.theirs) {
      if ((values.ours && values.theirs) || values.branch || !positionals.length) {
        throw new Error("usage: ovc checkout --ours|--theirs <path>...");
      }
      await checkoutSide(repo, values.ours ? "ours" : "theirs", positionals, cwd);
      return 0;
    }
    const target = positionals[0];
    if (!target) throw new Error("usage: ovc checkout [-b] <target>");

    const res = await repo.checkout(target, values.branch ?? false);
    console.log(
      res.branch
        ? `Switched to branch '${res.branch}'`
        : `Note: switching to '${res.commit.slice(0, 7)}'.\nYou are in 'detached HEAD' state.`,
    );
    return 0;
  },

  async config([key, value], cwd) {
    if (key !== "user.name" && key !== "user.email") throw new Error("usage: ovc config user.name|user.email [<value>]");
    const repo = await openRepo(cwd);
    if (value === undefined) {
      const v = await repo.getConfig(key);
      if (v === null) return 1;
      console.log(v);
    } else await repo.setConfig(key, value);
    return 0;
  },

  async remote([sub, name, url], cwd) {
    if (sub !== "add" || !name || !url) throw new Error("usage: ovc remote add <name> <url>");
    const inMount = await mountOf(cwd);
    const repo = inMount ? mountRepo(inMount) : await Repository.find(cwd);
    await repo.setRemote(name, url);
    console.log(`Added remote '${name}': ${url}`);
    // a plain folder's origin turns it into a mount, as if it had been cloned there
    if (inMount || name !== "origin") return 0;
    return mountInPlace(repo, url);
  },

  async pull(args, cwd) {
    const { values, positionals } = parseArgs({ args, options: { rebase: { type: "boolean" } }, allowPositionals: true });
    const [remoteName = "origin", branchName] = positionals;
    const repo = await openRepo(cwd);
    const remoteUrl = await repo.getRemote(remoteName);
    if (!remoteUrl) throw new Error(`fatal: no remote '${remoteName}' (run 'ovc remote add <name> <url>')`);
    const branch = branchName || (await repo.currentBranch()) || "main";
    const target = await fetchHistory(repo, remoteUrl, branch);
    const res = await repo.pullTo(target, (hashes) => fetchBlobs(repo, remoteUrl, hashes));
    if (res.status === "up-to-date") console.log("Already up to date.");
    else if (res.status === "ahead") console.log("Your branch is ahead of the remote; nothing to pull.");
    if (res.status === "diverged") {
      const label = `${remoteName}/${branch}`;
      const opts = { remote: remoteName, label };
      const result = values.rebase
        ? await rebase(repo, target, opts)
        : await merge(repo, target, { ...opts, message: `Merge remote-tracking branch '${label}'` });
      return finishOp(result, values.rebase ? "rebase" : "merge", repo, cwd);
    }
    if (res.status !== "fast-forward") return 0;
    console.log(`Updating ${res.from?.slice(0, 7) ?? "(empty)"}..${res.to.slice(0, 7)}`);
    printChanges(res.changes);
    console.log(`${res.changes.length} file(s) changed`);
    return 0;
  },

  async merge(args, cwd) {
    const { values, positionals } = parseArgs({
      args,
      options: { abort: { type: "boolean" }, "dry-run": { type: "boolean" } },
      allowPositionals: true,
    });
    const repo = await openRepo(cwd);
    if (values.abort && !positionals.length && !values["dry-run"]) {
      await abort(repo, "merge");
      console.log("Merge aborted; files the merge changed are back as they were.");
      return 0;
    }
    if (values.abort || positionals.length !== 1) throw new Error("usage: ovc merge [--dry-run] <branch|commit> | ovc merge --abort");
    if (values["dry-run"]) return reportDryRun(await dryRun(repo, "merge", positionals[0]!));
    return finishOp(await merge(repo, positionals[0]!), "merge", repo, cwd);
  },

  async rebase(args, cwd) {
    const { values, positionals } = parseArgs({
      args,
      options: {
        continue: { type: "boolean" },
        skip: { type: "boolean" },
        abort: { type: "boolean" },
        squash: { type: "boolean" },
        message: { type: "string", short: "m" },
        "dry-run": { type: "boolean" },
      },
      allowPositionals: true,
    });
    const usage = "usage: ovc rebase [--squash [-m <message>]] [--dry-run] <upstream> | --continue | --skip | --abort";
    const actions = (["continue", "skip", "abort"] as const).filter((a) => values[a]);
    const startFlags = values.squash || values.message !== undefined || values["dry-run"];
    if (actions.length > 1 || (actions.length && (positionals.length || startFlags))) throw new Error(usage);
    if (!actions.length && (positionals.length !== 1 || (values.message !== undefined && !values.squash))) throw new Error(usage);
    const repo = await openRepo(cwd);
    if (values.abort) {
      await abort(repo, "rebase");
      console.log("Rebase aborted; files the rebase changed are back as they were. Files it never touched were kept.");
      return 0;
    }
    if (values.continue) return finishOp(await continueRebase(repo), "rebase", repo, cwd);
    if (values.skip) return finishOp(await skipRebase(repo), "rebase", repo, cwd);
    if (values["dry-run"]) return reportDryRun(await dryRun(repo, "rebase", positionals[0]!, { squash: values.squash }));
    const result = await rebase(repo, positionals[0]!, { squash: values.squash, message: values.message });
    return finishOp(result, "rebase", repo, cwd);
  },

  async push([remoteName = "origin", branchName], cwd) {
    const repo = await openRepo(cwd);
    const remoteUrl = await repo.getRemote(remoteName);
    if (!remoteUrl) {
      throw new Error(`fatal: '${remoteName}' does not appear to be an ovc repository (run 'ovc remote add <name> <url>')`);
    }
    const branch = branchName || (await repo.currentBranch()) || "main";
    console.log(`Pushing to ${remoteUrl} (${branch})...`);
    const res = await push(repo, remoteUrl, branch);
    if (!res.pushed) {
      console.log(res.message);
    } else {
      console.log(`Pushed ${res.objectsCount} objects to ${remoteUrl}`);
      console.log(`To ${remoteUrl}`);
      console.log(`   ${branch} -> ${branch}`);
    }
    return 0;
  },
};

// replaced at release build time: bun build --define OVC_VERSION='"1.2.0"'
declare const OVC_VERSION: string | undefined;
const VERSION = typeof OVC_VERSION === "string" ? OVC_VERSION : "dev";
const describeConflict = (c: Conflict) =>
  `${c.kind}:   ${c.path}${c.others ? ` (see ${c.others.join(", ")})` : ""}`;

/** Prints what a merge or rebase would do. Conflicts exit with 1, like the real run. */
function reportDryRun(res: DryRun): number {
  if (res.status === "conflict") {
    if (res.current) console.log(`Would stop at ${res.current.slice(0, 7)}; later commits were not checked.`);
    for (const c of res.conflicts) console.log(color.red(`CONFLICT ${describeConflict(c)}`));
    return 1;
  }
  console.log({ "up-to-date": "Already up to date.", "fast-forward": "Would fast-forward.", clean: "No conflicts." }[res.status]);
  return 0;
}

/** Prints how a merge or rebase ended. A conflict exits with 1. */
function reportOp(res: OpResult, kind: "merge" | "rebase"): number {
  if (res.status === "up-to-date") console.log("Already up to date.");
  else if (res.status === "fast-forward") console.log("Fast-forward");
  else if (res.status === "done") {
    for (const h of res.skipped ?? []) console.log(`dropped ${h.slice(0, 7)}: its changes are already upstream`);
    console.log(kind === "merge" ? `Merge made: [${res.commit.slice(0, 7)}]` : `Successfully rebased; HEAD is now ${res.commit.slice(0, 7)}`);
  } else if (res.status === "conflict") {
    if (res.current) console.log(`Could not apply ${res.current.slice(0, 7)}`);
    for (const c of res.conflicts) console.log(color.red(`CONFLICT ${describeConflict(c)}`));
    if (res.conflicts.some((c) => NEEDS_ADD.includes(c.kind))) {
      console.log('For binary, modify/delete and rename conflicts, run "ovc add <path>" once the files are how you want them.');
    }
    const next = kind === "merge" ? "ovc commit" : "ovc rebase --continue";
    console.log(`Fix the files above, then run "${next}" (or "ovc ${kind} --abort").`);
    console.log("A clean merge doesn't mean the code works: build and test before pushing.");
    return 1;
  }
  return 0;
}

export async function main(argv: string[], cwd = process.cwd()): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(`ovc ${VERSION}`);
    return 0;
  }
  // From source, state moved from ~/.ovc to ~/.ovc-dev. Say so until ~/.ovc-dev exists, but don't move anything:
  // ~/.ovc may belong to an installed release, which can't be told apart from earlier dev state.
  if (FROM_SOURCE && !process.env.OVC_HOME && !existsSync(OVC_DIR) && existsSync(RELEASE_DIR)) {
    console.error(
      `note: ovc-dev (running from source) now keeps its state in ${OVC_DIR}; ${RELEASE_DIR} is for an installed release.\n` +
        `      To keep the mounts you made from source in ${RELEASE_DIR}, move them once:\n` +
        (process.platform === "win32"
          ? `      $env:OVC_HOME="${RELEASE_DIR}"; ovc-dev daemon stop; Remove-Item Env:OVC_HOME; Move-Item "${RELEASE_DIR}" "${OVC_DIR}"`
          : `      OVC_HOME=${RELEASE_DIR} ovc-dev daemon stop && mv ${RELEASE_DIR} ${OVC_DIR}`),
    );
  }
  const run = cmd && Object.hasOwn(commands, cmd) ? commands[cmd] : undefined;
  if (!run) {
    console.log(USAGE);
    return 1;
  }
  return run(rest, cwd);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? `error: ${err.message}` : err);
      process.exit(1);
    },
  );
}
