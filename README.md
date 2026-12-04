# ovc

Proof of concept for a version control tool that mounts a server repository as
a virtual filesystem instead of copying it. `ovc clone` downloads only commits
and trees (paths, sizes, modes). File contents are downloaded lazily, one file
at a time, the first time something opens it, then cached locally. Commits are
content-addressed Merkle trees, so `status`, `commit` and `push` never need to
read a file nobody opened.

- [Installation](#installation): install a release and use `ovc`.
- [Development](#development): build and run `ovc` from this repository.

# Installation

## Install

```
curl -fsSL https://github.com/shooting-star-studio/ovc_cli/releases/latest/download/install.sh | sh    # Linux, macOS
irm https://github.com/shooting-star-studio/ovc_cli/releases/latest/download/install.ps1 | iex         # Windows
```

The scripts download the latest release, check its checksum, install the file
system driver ovc needs if it's missing, and put `ovc` on your `PATH`. Run the
same command again to upgrade; a running daemon is restarted on the new version.

| | Linux | macOS (untested) | Windows |
|---|---|---|---|
| Needs | x64 or arm64, glibc 2.28+ (Ubuntu 20.04+, Debian 10+, RHEL 8+, Fedora) | macOS 15.4+ (26+ recommended) | Windows 10/11, x64 |
| File system driver | libfuse 2 and `fusermount`; installed with apt or dnf after asking, otherwise install them yourself | [macFUSE](https://macfuse.github.io), installed with Homebrew if you have it; then enable it in System Settings > General > Login Items & Extensions | [WinFsp](https://winfsp.dev), installed with winget or its MSI (one permission prompt) |
| Installs to | `~/.local/share/ovc`, linked from `~/.local/bin/ovc` | same as Linux | `%LOCALAPPDATA%\Programs\ovc`, added to your user `PATH` |

Options:
- Linux/macOS: `... | sh -s -- --version 0.2.0` for a specific release,
  `--beta` for the newest release with pre-releases included, `--yes` to
  install packages without asking.
- Windows: set `$env:OVC_VERSION = "0.2.0"` or `$env:OVC_CHANNEL = "beta"`
  before running the command.

To uninstall, run `ovc daemon uninstall` if you used `daemon install`, then
delete the install folder (and on Windows its `PATH` entry). Your repositories
and cache are in `~/.ovc`.

## Usage

Clone a server repository as a mount. The daemon starts on first use. (The
server runs from this repository: see [Running it locally](#running-it-locally).)
```
ovc clone http://<server>:3000 ~/work/repo
cd ~/work/repo
```

Use it like any local directory. `ls`, `cat`, `$EDITOR`, `mkdir`, `mv`, `rm`
and `chmod` all work. Commit and push from inside the mount:
```
echo more >> README.md
ovc status
ovc add . && ovc commit -m "edit from the mount"
ovc push
```

When done:
```
ovc rm ~/work/repo
ovc daemon stop
```

On Windows, mount points are folders (`ovc clone <url> C:\work\repo`) or drive
letters (`X:`); a folder must be empty or absent, since WinFsp creates it.

## Commands

Mounts:
- `ovc clone <url> <mountpoint>` mounts the server's `main` branch.
- `ovc pull` fetches new commits and rewrites only the files whose hashes
  changed, by diffing the two Merkle trees.
- `ovc rm <mountpoint>` unmounts. Local edits, history and staged changes stay,
  and come back when you clone the same URL to the same mountpoint.
- `ovc daemon [status|stop|restart]` controls the daemon. `restart` remounts
  everything with local edits.
- `ovc daemon install` makes the daemon start automatically, so the mounts are
  there before you open a shell. On Linux it writes a systemd **user** service
  (`~/.config/systemd/user/ovc-daemon.service`) and enables lingering, so it
  comes up at boot and not only at login. On macOS it writes a LaunchAgent
  (`~/Library/LaunchAgents/com.ovc.daemon.plist`), which runs at login: macOS
  mounts need a GUI session, so a pre-login start isn't possible. On Windows it
  adds a per-user `Run` registry entry (no admin needed). The daemon unmounts
  cleanly on `SIGTERM`, so a reboot or `systemctl --user stop` doesn't leave
  stuck mountpoints. `ovc daemon uninstall` undoes it. Logs:
  `journalctl --user -u ovc-daemon -f` on Linux, `daemon.log` in the state
  folder on macOS.
- `ovc --version` prints the installed version.

Version control, inside a mount or in a plain folder after `ovc init`:
- `ovc add`, `status`, `commit -m`, `log`, `diff`, `tree`, `branch`, `push`,
  `pull` and `remote add` work in both.
- `ovc checkout` works only in plain folders for now.
- `ovc pull` fast-forwards when it can. When you and the server both have new
  commits it merges them (`--rebase` replays yours on top instead).
- `ovc merge <branch|commit>` makes a two-parent commit. After a conflict, fix
  the files and run `ovc commit` (no `-m` needed), or `ovc merge --abort`.
- `ovc rebase <upstream>` replays your commits one by one. After a conflict,
  fix the files and run `ovc rebase --continue`, `--skip` (drop that commit) or
  `--abort`. In a rebase "ours" (the first side of a conflict) is the upstream and
  "theirs" is your commit.
- `ovc rebase --squash [-m <message>] <upstream>` combines your commits into one
  (git calls this `merge --squash`).
- `ovc checkout --ours|--theirs <path>...` takes one side of a conflicted file.
- `--dry-run` on `merge` and `rebase` lists the conflicts without changing
  anything. A step-by-step rebase stops at the first conflicting commit.
- Renames with unchanged content are followed. When a file on one side is a
  directory on the other, the file is kept as `name~ours` or `name~theirs`;
  move or delete it before committing.
- Binary, modify/delete and rename conflicts have no markers, so `commit` and
  `--continue` wait until you run `ovc add <path>` to confirm what to keep
  (also when the answer is to delete the file).

If a mount is ever stuck (daemon killed without unmounting first), detach it
at the kernel level: `fusermount3 -u <mountpoint>` (add `-z` for a lazy
unmount if that fails).

## Where data lives

All state is in one folder: `~/.ovc` (set `OVC_HOME` to use another).

- A plain folder keeps its repository in `<folder>/.ovc`.
- A mount keeps its repository outside the mount, in `~/.ovc/repos/<hash>/`,
  so the mount shows only your files.
- Mount state is saved after every change: the file tree in
  `~/.ovc/cache/overlay/<hash>/tree.json`, opened files next to it, and active
  mounts in `~/.ovc/mounts.json`.
- Downloaded file contents are in `~/.ovc/cache/blobs/`, shared by all mounts
  of the same server.

## Known limitations (POC scope)

- `ovc checkout` doesn't work inside a mount yet. Switching commits there needs
  the daemon to swap trees and invalidate the kernel's caches.
- Clone and push always use the `main` branch.
- Merge commits store a `parents` list that older clients and servers ignore,
  so they'd fetch or push only the first side. Upgrade clients and the server together.
- On macOS (seen with macFUSE 5.5 on macOS 26.5), creating a file or directory
  inside a mount reports "Function not implemented", although the entry is
  created. macFUSE sets the creation time (`setcrtime`), which
  `@cocalc/fuse-native` can't handle. Editing, renaming and deleting work, and so
  do pull, merge and rebase.
- A file renamed and edited in the same change isn't recognized as a rename
  (the other side's edit comes back as a modify/delete conflict). With several
  merge bases (criss-cross merges) the newest is used, which can conflict more
  than git.
- Rebasing a range that contains a merge commit is refused.
- Empty directories aren't tracked, like in git. A directory with no files
  disappears from the next commit.
- A shell inside a mount has to `cd` out and back in after a daemon restart.
- The server has no authentication; it's for localhost use only.
- Windows: the first read of a file not yet cached blocks every other file
  operation until its download ends, and file names are case-sensitive.
- Release binaries aren't code-signed yet.

# Development

## Layout

- `client/` holds the `ovc` CLI (Bun), the background daemon (Node) that owns
  the mounts, and the version control code they share.
  - `src/core/` is platform-independent: the mount's file tree (`checkout.ts`),
    the blob cache (`store.ts`), Merkle trees and diffs.
  - `src/storage/` is the repository: objects, refs, the staging index, push
    and fetch.
  - `src/channels/` has one mount backend per OS: FUSE on Linux, macFUSE on
    macOS (`macos.ts`), and WinFsp on Windows (`windows.ts`).
  - `scripts/package.ts` builds a release archive; `installation/` has the
    install scripts.
- `server/` is the ovc api: it hosts repositories over HTTP and reuses the
  client's storage code. `OVC_STORE=fs` (default) serves one folder with no
  accounts; `OVC_STORE=cloud` keeps objects in S3/MinIO and refs, changesets,
  accounts, tokens and members in MongoDB (`server/src/store`, `server/src/auth`).
- `web/` is the Next.js site: sign-up, repositories, changesets, diffs, files,
  members and access tokens. It reaches the api only through its own `/api` proxy.
- `deploy/` has the Helm chart (ovc-api, web, MongoDB per namespace) and the
  MinIO setup script; `.claude/skills/vps/scripts/deploy.sh dev|prod` deploys it.

The daemon runs under **Node**, not Bun. Bun's libuv shim doesn't implement
`uv_sem_init`, which `@cocalc/fuse-native`'s background thread needs, so it
crashes immediately under `bun run`. The CLI never touches FUSE, so it stays on
Bun and spawns the daemon as a `node` child process. A release bundles its own
Node for this.

## Prerequisites

- **Linux:** `unzip` (for the Bun installer), `pkg-config` and `libfuse-dev`
  (to build `@cocalc/fuse-native` against libfuse), and `fuse3` (usually
  preinstalled; provides `fusermount3` to force-unmount a stuck mountpoint).
  Plus Node.
- **macOS (untested):** install [macFUSE](https://macfuse.github.io) and enable
  its file system extension in System Settings > General > Login Items &
  Extensions. The daemon mounts through macFUSE's FSKit backend (macOS 15.4+,
  recommended 26+), which needs no kernel extension; `@cocalc/fuse-native`
  builds against macFUSE's libfuse. Plus Node.
- **Windows:** install WinFsp, Node and Bun (winget IDs `WinFsp.WinFsp`,
  `OpenJS.NodeJS.LTS`, `Oven-sh.Bun`). The daemon calls WinFsp through the
  `koffi` FFI package, so there's no native build step; `@cocalc/fuse-native`
  is an optional dependency, so its build failing on Windows is expected. Set
  `OVC_WINFSP_DLL` if WinFsp isn't in its default folder, and
  `OVC_WINFSP_TRACE=1` to log every file system callback.

## Setup

1. Install Bun:
   ```
   curl -fsSL https://bun.sh/install | bash
   ```
   Make sure `~/.bun/bin` is on your `PATH`.

2. Install dependencies in both packages:
   ```
   cd server && bun install
   cd ../client && bun install
   ```
   The client install builds `@cocalc/fuse-native`'s native addon via
   `node-gyp`. Bun blocks its postinstall script the first time; approve it
   with `bun pm trust @cocalc/fuse-native`.

3. Put the source build on your `PATH` as `ovc-dev`:
   ```
   cd client && bun link
   ```
   (or run `bun run ovc` in `client/`). `ovc-dev` takes the same commands as
   `ovc` above.

## Running it locally

Create a repository and start the server on it:
```
mkdir -p /tmp/origin && cd /tmp/origin
echo hello > README.md
ovc-dev init && ovc-dev add . && ovc-dev commit -m "first"
cd <this repo>/server && bun src/index.ts /tmp/origin
```
The server listens on port 3000 (set `PORT` to change it). For a UI, run the
web app (`cd web && OVC_API_INTERNAL_URL=http://localhost:3000 npm run dev`)
against a cloud-mode api, or `npm run dev:mock` to try it without one.

With accounts (cloud mode), create an access token on the web page
Settings → Access tokens, then `ovc login <api-url>` (paste it) and clone
`<api-url>/<owner>/<repo>`. `OVC_TOKEN` overrides the saved token.

In another shell, clone it as a mount and use it as in [Usage](#usage):
```
ovc-dev clone http://localhost:3000 /tmp/demo
```

Tests and type checks, in `client/` or `server/`:
```
bun test
bun check
```

## ovc-dev next to an installed release

You can install a release on your dev machine. Both talk to the same servers
(clone, pull and push work from either, against the same server and
repository); only their local state is separate:

| | Release | Source checkout |
|---|---|---|
| Command | `ovc` | `ovc-dev` (`ovc-dev --version` says `dev`) |
| State folder | `~/.ovc` | `~/.ovc-dev` |
| Daemon | its own (`\\.\pipe\ovc-daemon` on Windows) | its own (`\\.\pipe\ovc-daemon-<hash>`) |
| Server | any ovc server | the same ones |

Use different mountpoints for each, since a mountpoint can only be served by
one daemon, and run commands inside a mount with the CLI that cloned it. `OVC_HOME` overrides the state folder for either. `daemon install`
uses one service name, so run it from one of them only; from a checkout, its
service file hardcodes the paths of `node` and this checkout, so rerun it after
moving either.

Mounts made from source before `ovc-dev` existed are in `~/.ovc`. To keep them
as `ovc-dev` mounts, move them once (`ovc-dev` prints this hint until you do):
```
OVC_HOME=~/.ovc ovc-dev daemon stop && mv ~/.ovc ~/.ovc-dev
```

## Releasing

1. Go to [Releases > Draft a new release](https://github.com/shooting-star-studio/ovc_cli/releases/new),
   create a tag like `v0.1.0` on `main`, write the notes.
2. Untick **Set as the latest release** (tick **Set as a pre-release** for a
   beta), then **Publish release**.
3. The `release` workflow builds Linux x64/arm64, macOS arm64/x64 and Windows
   x64, attaches the archives, `SHA256SUMS` and the install scripts, and marks
   the release latest when every build succeeds. If a build fails, the release
   stays without files and isn't latest; fix it and re-run the failed jobs.

Actions > release > **Run workflow** builds all archives without touching a
release (a dry run). To build the archive for your own machine:
`cd client && bun scripts/package.ts 0.0.0-dev` (output in `client/dist/`).
