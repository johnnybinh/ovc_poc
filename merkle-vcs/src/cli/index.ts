#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { diffTrees, type Change } from "../core/diff.ts";
import { flattenTree, type Entry, type TreeLoader } from "../core/merkle.ts";
import { childPath } from "../core/util.ts";
import { createServer } from "../server/index.ts";
import { readCommit } from "../storage/objects.ts";
import { Repository } from "../storage/repository.ts";
import { push } from "../storage/sync.ts";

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

type Command = (args: string[], cwd: string) => Promise<number>;

const commands: Record<string, Command> = {
  async init(_args, cwd) {
    const repo = await Repository.init(cwd);
    console.log(`Initialized empty ovc repository in ${repo.ovc}`);
    return 0;
  },

  async add(args, cwd) {
    if (!args.length) {
      console.error("fatal: nothing specified, nothing added.\nMaybe you wanted to say 'ovc add .'?");
      return 1;
    }
    await (await Repository.find(cwd)).add(args, cwd);
    return 0;
  },

  async status(_args, cwd) {
    const repo = await Repository.find(cwd);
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
    if (!values.message?.trim()) throw new Error("commit message required: ovc commit -m <message>");
    const hash = await (await Repository.find(cwd)).commit(values.message);
    console.log(hash ? `[${hash.slice(0, 7)}] ${values.message}` : "nothing to commit, working tree clean");
    return 0;
  },

  async log(_args, cwd) {
    const repo = await Repository.find(cwd);
    let any = false;
    for await (const [hash, c] of repo.log()) {
      any = true;
      console.log(`commit ${hash}\nAuthor: ${c.author}\nDate:   ${new Date(c.timestamp).toISOString()}\n\n    ${c.message}\n`);
    }
    if (!any) console.log("no commits yet");
    return 0;
  },

  async diff(args, cwd) {
    const repo = await Repository.find(cwd);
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
    const repo = await Repository.find(cwd);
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
    const repo = await Repository.find(cwd);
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
    const repo = await Repository.find(cwd);
    const { values, positionals } = parseArgs({
      args,
      options: { branch: { type: "boolean", short: "b" } },
      allowPositionals: true,
    });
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

  async serve([portArg], cwd) {
    const server = createServer(cwd, portArg ? parseInt(portArg, 10) : 3000);
    console.log(`${color.green("🚀 OVC Server running at:")} http://localhost:${server.port}`);
    console.log(`Viewing repository at: ${cwd}\nPress Ctrl+C to stop.`);
    return new Promise(() => {}); // run until killed
  },

  async remote([sub, name, url], cwd) {
    const repo = await Repository.find(cwd);
    if (sub !== "add" || !name || !url) throw new Error("usage: ovc remote add <name> <url>");
    await repo.setRemote(name, url);
    console.log(`Added remote '${name}': ${url}`);
    return 0;
  },

  async push([remoteName = "origin", branchName], cwd) {
    const repo = await Repository.find(cwd);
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

export async function main(argv: string[], cwd = process.cwd()): Promise<number> {
  const [cmd, ...rest] = argv;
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
