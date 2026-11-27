#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { diffTrees, type Change } from "../core/diff.ts";
import type { Entry } from "../core/merkle.ts";
import { readCommit } from "../storage/objects.ts";
import { Repository } from "../storage/repository.ts";

const USAGE = `usage: ovc <command>

  init                     create an empty repository in the current directory
  add <file...>            add file contents to the staging index
  status                   show staged, unstaged, and untracked changes
  commit -m <message>      snapshot the staged tree
  log                      show commit history
  diff [<a> [<b>]]         changes HEAD..working tree, <a>..working tree, or <a>..<b>
  tree [<rev>]             visualize the Merkle tree of working directory or a commit
  branch [<name>]          list branches or create a new branch
  checkout [-b] <target>   switch to a branch or restore a commit
  serve [<port>]           launch local web server & GUI dashboard
  remote add <name> <url>  add a remote repository server
  push [<remote>] [<branch>] push commits and Merkle objects to remote`;

const MARK = { ADDED: "A", DELETED: "D", MODIFIED: "M", TYPE_CHANGED: "T" } as const;
const print = (changes: Change[]) => {
  for (const c of changes) console.log(`${MARK[c.status]}  ${c.path}`);
};

export async function main(argv: string[], cwd = process.cwd()): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "init": {
      const repo = await Repository.init(cwd);
      console.log(`Initialized empty ovc repository in ${repo.ovc}`);
      return 0;
    }
    case "add": {
      if (!rest.length) {
        console.error("fatal: nothing specified, nothing added.\nMaybe you wanted to say 'ovc add .'?");
        return 1;
      }
      const repo = await Repository.find(cwd);
      await repo.add(rest, cwd);
      return 0;
    }
    case "status": {
      const repo = await Repository.find(cwd);
      const detailed = await repo.statusDetailed();

      const hasStaged = detailed.staged.length > 0;
      const hasUnstaged = detailed.unstaged.length > 0;
      const hasUntracked = detailed.untracked.length > 0;

      if (!hasStaged && !hasUnstaged && !hasUntracked) {
        console.log("nothing to commit, working tree clean");
        return 0;
      }

      const branch = await repo.currentBranch();
      console.log(`On branch ${branch ?? "HEAD (detached)"}\n`);

      if (hasStaged) {
        console.log("Changes to be committed:");
        console.log('  (use "ovc commit -m <msg>" to commit)');
        for (const c of detailed.staged) {
          console.log(`\x1b[32m\t${c.status.toLowerCase()}:   ${c.path}\x1b[0m`);
        }
        console.log();
      }

      if (hasUnstaged) {
        console.log("Changes not staged for commit:");
        console.log('  (use "ovc add <file>..." to update what will be committed)');
        for (const c of detailed.unstaged) {
          console.log(`\x1b[31m\t${c.status.toLowerCase()}:   ${c.path}\x1b[0m`);
        }
        console.log();
      }

      if (hasUntracked) {
        console.log("Untracked files:");
        console.log('  (use "ovc add <file>..." to include in what will be committed)');
        for (const p of detailed.untracked) {
          console.log(`\x1b[31m\t${p}\x1b[0m`);
        }
        console.log();
      }

      return 0;
    }
    case "commit": {
      const { values } = parseArgs({ args: rest, options: { message: { type: "string", short: "m" } } });
      if (!values.message?.trim()) throw new Error("commit message required: ovc commit -m <message>");
      const repo = await Repository.find(cwd);
      const hash = await repo.commit(values.message);
      console.log(hash ? `[${hash.slice(0, 7)}] ${values.message}` : "nothing to commit, working tree clean");
      return 0;
    }
    case "log": {
      const repo = await Repository.find(cwd);
      let any = false;
      for await (const [hash, c] of repo.log()) {
        any = true;
        console.log(`commit ${hash}\nAuthor: ${c.author}\nDate:   ${new Date(c.timestamp).toISOString()}\n\n    ${c.message}\n`);
      }
      if (!any) console.log("no commits yet");
      return 0;
    }
    case "diff": {
      const repo = await Repository.find(cwd);
      const { positionals } = parseArgs({ args: rest, allowPositionals: true });
      if (positionals.length > 2) throw new Error("usage: ovc diff [<a> [<b>]]");
      const treeOf = async (rev: string) =>
        (await readCommit(repo.ovc, await repo.resolve(rev))).treeHash;
      const [a, b] = positionals;
      if (b) {
        print(await diffTrees(await treeOf(a!), await treeOf(b), repo.loader()));
      } else {
        const work = await repo.workingTree();
        const base = a ? await treeOf(a) : await repo.headTree();
        print(await diffTrees(base, work.hash, repo.loader(work.trees)));
      }
      return 0;
    }
    case "tree": {
      const repo = await Repository.find(cwd);
      const [rev] = rest;
      let rootHash: string | null = null;
      let baseTreeHash: string | null = null;
      let loader: (hash: string) => Promise<Entry[]>;

      if (rev) {
        rootHash = (await readCommit(repo.ovc, await repo.resolve(rev))).treeHash;
        loader = repo.loader();
      } else {
        const work = await repo.workingTree();
        rootHash = work.hash;
        baseTreeHash = await repo.headTree();
        loader = repo.loader(work.trees);
      }

      const isSame = baseTreeHash && baseTreeHash === rootHash;
      console.log(`\nMerkle Root: ${rootHash} ${isSame ? "\x1b[32m[CLEAN - UNCHANGED]\x1b[0m" : baseTreeHash ? "\x1b[33m[MODIFIED]\x1b[0m" : "\x1b[36m[NEW SNAPSHOT]\x1b[0m"}\n.`);

      // Build map of base tree entries by path if baseTree exists
      const baseMap = new Map<string, Entry>();
      if (baseTreeHash && !isSame) {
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

      async function printSubtree(h: string, prefix = "", currentPath = "") {
        const entries = await loader(h);
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]!;
          const isLast = i === entries.length - 1;
          const branch = isLast ? "└── " : "├── ";
          const childPrefix = prefix + (isLast ? "    " : "│   ");
          const fullPath = currentPath ? `${currentPath}/${e.name}` : e.name;

          let tag = "\x1b[32m[REUSED]\x1b[0m";
          if (!baseTreeHash) {
            tag = "";
          } else {
            const old = baseMap.get(fullPath);
            if (!old) {
              tag = "\x1b[36m[ADDED]\x1b[0m";
            } else if (old.hash !== e.hash) {
              tag = "\x1b[33m[MODIFIED]\x1b[0m";
            }
          }

          if (e.type === "tree") {
            console.log(`${prefix}${branch}📁 \x1b[1m${e.name}/\x1b[0m (${e.hash.slice(0, 7)}) ${tag}`);
            await printSubtree(e.hash, childPrefix, fullPath);
          } else {
            console.log(`${prefix}${branch}📄 ${e.name} (${e.hash.slice(0, 7)}, ${e.size}B) ${tag}`);
          }
        }
      }

      await printSubtree(rootHash);
      return 0;
    }
    case "branch": {
      const repo = await Repository.find(cwd);
      const [newBranch] = rest;
      if (newBranch) {
        const cur = await repo.headCommit();
        if (!cur) throw new Error("fatal: cannot create branch on empty repository without commits");
        const branchPath = `${repo.ovc}/refs/heads/${newBranch}`;
        if (await Bun.file(branchPath).exists()) {
          throw new Error(`fatal: a branch named '${newBranch}' already exists`);
        }
        const { mkdir } = await import("node:fs/promises");
        const { dirname } = await import("node:path");
        await mkdir(dirname(branchPath), { recursive: true });
        await Bun.write(branchPath, cur + "\n");
        console.log(`Created branch ${newBranch}`);
        return 0;
      }

      const { current, branches } = await repo.listBranches();
      for (const b of branches) {
        if (b === current) {
          console.log(`* \x1b[32m${b}\x1b[0m`);
        } else {
          console.log(`  ${b}`);
        }
      }
      return 0;
    }
    case "checkout": {
      const repo = await Repository.find(cwd);
      const { values, positionals } = parseArgs({
        args: rest,
        options: { branch: { type: "boolean", short: "b" } },
        allowPositionals: true,
      });

      const target = positionals[0];
      if (!target) throw new Error("usage: ovc checkout [-b] <target>");

      const res = await repo.checkout(target, values.branch ?? false);
      if (res.branch) {
        console.log(`Switched to branch '${res.branch}'`);
      } else {
        console.log(`Note: switching to '${res.commit.slice(0, 7)}'.\nYou are in 'detached HEAD' state.`);
      }
      return 0;
    }
    case "serve": {
      const [portArg] = rest;
      const port = portArg ? parseInt(portArg, 10) : 3000;
      const { createServer } = await import("../server/index.ts");
      const server = createServer(cwd, port);
      console.log(`\x1b[32m🚀 OVC Server running at:\x1b[0m http://localhost:${server.port}`);
      console.log(`Viewing repository at: ${cwd}\nPress Ctrl+C to stop.`);
      return new Promise(() => {});
    }
    case "remote": {
      const repo = await Repository.find(cwd);
      const [sub, name, url] = rest;
      if (sub === "add" && name && url) {
        await repo.setRemote(name, url);
        console.log(`Added remote '${name}': ${url}`);
        return 0;
      }
      throw new Error("usage: ovc remote add <name> <url>");
    }
    case "push": {
      const repo = await Repository.find(cwd);
      const [remoteName = "origin", branchName] = rest;
      const remoteUrl = await repo.getRemote(remoteName);
      if (!remoteUrl) {
        throw new Error(`fatal: '${remoteName}' does not appear to be an ovc repository (run 'ovc remote add <name> <url>')`);
      }
      const targetBranch = branchName || (await repo.currentBranch()) || "main";
      const { push } = await import("../storage/sync.ts");
      console.log(`Pushing to ${remoteUrl} (${targetBranch})...`);
      const res = await push(repo, remoteUrl, targetBranch);
      if (!res.pushed) {
        console.log(res.message);
      } else {
        console.log(`Pushed ${res.objectsCount} objects to ${remoteUrl}`);
        console.log(`To ${remoteUrl}`);
        console.log(`   ${targetBranch} -> ${targetBranch}`);
      }
      return 0;
    }
    default:
      console.log(USAGE);
      return 1;
  }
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
