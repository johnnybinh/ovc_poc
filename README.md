# ovc

Proof of concept for a version control tool that mounts a server repository as
a virtual filesystem instead of copying it. `ovc clone` downloads only commits
and trees (paths, sizes, modes). File contents are downloaded lazily, one file
at a time, the first time something opens it, then cached locally. Commits are
content-addressed Merkle trees, so `status`, `commit` and `push` never need to
read a file nobody opened.

- `client/` holds the `ovc` CLI (Bun), the background daemon (Node) that owns
  the mounts, and the version control code they share.
  - `src/core/` is platform-independent: the mount's file tree (`checkout.ts`),
    the blob cache (`store.ts`), Merkle trees and diffs.
  - `src/storage/` is the repository: objects, refs, the staging index, push
    and fetch.
  - `src/channels/` has one mount backend per OS: FUSE on Linux, macFUSE on
    macOS, and WinFsp on Windows.
- `server/` hosts repositories over HTTP and serves a dashboard. It reuses the
  client's storage code.

The daemon runs under **Node**, not Bun. Bun's libuv shim doesn't implement
`uv_sem_init`, which `@cocalc/fuse-native`'s background thread needs, so it
crashes immediately under `bun run`. The CLI never touches FUSE, so it stays on
Bun and spawns the daemon as a `node` child process.

## System packages

- `unzip` is required by the Bun installer.
- `pkg-config` is needed to build `@cocalc/fuse-native` against the system's
  libfuse.
- `libfuse-dev` provides the FUSE headers and library that `@cocalc/fuse-native`
  links against at install time.
- `fuse3` (usually preinstalled) provides `fusermount3`, used to force-unmount
  a stuck mountpoint.

## macOS (untested POC)

On macOS the daemon mounts through macFUSE's FSKit backend (macOS 15.4+,
recommended 26+), which needs no kernel extension. Install macFUSE from
https://macfuse.github.io, enable its file system extension in System
Settings > General > Login Items & Extensions, then run `bun install` in
`client/` as below. `@cocalc/fuse-native` builds against macFUSE's libfuse.
The setup steps are otherwise the same. Mount code is in
`client/src/channels/macos.ts`.

## Windows (POC)

On Windows the daemon mounts through [WinFsp](https://winfsp.dev), called from
Node through the `koffi` FFI package; no native build step. Install WinFsp,
Node and Bun (winget IDs `WinFsp.WinFsp`, `OpenJS.NodeJS.LTS`, `Oven-sh.Bun`),
then run `bun install` in `client/` and `server/`. `@cocalc/fuse-native` is an
optional dependency, so its build failing on Windows is expected. Mount points
are folders (`ovc clone <url> C:\work\repo`) or drive letters (`X:`); a folder
must be empty or absent, since WinFsp creates it. The daemon listens on the
named pipe `\\.\pipe\ovc-daemon`, and `ovc daemon install` starts it at logon
through the per-user `Run` registry key (no admin needed). Set
`OVC_WINFSP_DLL` if WinFsp isn't in its default folder, and
`OVC_WINFSP_TRACE=1` to log every file system callback. Code is in
`client/src/channels/windows.ts`.

POC limits: the first read of a file not yet cached blocks every other file
operation until its download ends; file names are case-sensitive; and a
console window appears at logon.

## Setup

1. Install the system packages above with your distro's package manager.

2. Install Bun:
   ```
   curl -fsSL https://bun.sh/install | bash
   ```
   Make sure `~/.bun/bin` is on your `PATH`.

3. Install dependencies in both packages:
   ```
   cd server && bun install
   cd ../client && bun install
   ```
   The client install builds `@cocalc/fuse-native`'s native addon via
   `node-gyp`. Bun blocks its postinstall script the first time; approve it
   with `bun pm trust @cocalc/fuse-native`.

4. (Optional) Put `ovc` on your `PATH`:
   ```
   cd client && bun link
   ```

## Running it

Create a repository and start the server on it:
```
mkdir -p /tmp/origin && cd /tmp/origin
echo hello > README.md
ovc init && ovc add . && ovc commit -m "first"
cd <this repo>/server && bun src/index.ts /tmp/origin
```
The server listens on port 3000 (set `PORT` to change it) and serves a
dashboard at http://localhost:3000.

In another shell, clone it as a mount. The daemon starts on first use:
```
ovc clone http://localhost:3000 /tmp/demo
cd /tmp/demo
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
ovc rm /tmp/demo
ovc daemon stop
```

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
  mounts need a GUI session, so a pre-login start isn't possible. The daemon
  unmounts cleanly on `SIGTERM`, so a reboot or `systemctl --user stop` doesn't
  leave stuck mountpoints. `ovc daemon uninstall` undoes it.
  Logs: `journalctl --user -u ovc-daemon -f` on Linux, `~/.ovc/daemon.log` on
  macOS. The service file hardcodes the paths of `node` and this checkout, so
  rerun `install` after moving either.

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
