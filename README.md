# ovc-cli

Proof of concept for a version control tool that mounts a remote repo as a
virtual filesystem instead of cloning it. `ovc clone` fetches only the file
tree (paths, sizes, modes); actual file content is pulled lazily, one file
at a time, the first time something opens it, then cached locally.

- `vfs-mock-server/` — mock remote: serves a fixture directory over HTTP (`GET /tree`,
  `GET /blob/:id`).
- `vfs-client/` — the `ovc` CLI (Bun) and the background daemon (Node) that owns
  the FUSE mount.
- `merkle-vcs/` — content-addressed VCS core (Merkle trees, objects, commit/log/
  diff, push to a Bun server). Standalone Bun project; see
  `merkle-vcs/README.md`.

The daemon runs under **Node**, not Bun — Bun's libuv shim doesn't implement
`uv_sem_init`, which `@cocalc/fuse-native`'s background thread needs, and it
crashes immediately under `bun run`. The CLI itself never touches FUSE, so it
stays on Bun/bunli and just spawns the daemon as a `node` child process.

## System packages

- `unzip` — required by the Bun installer.
- `pkg-config` — needed to build `@cocalc/fuse-native` against the system's
  libfuse.
- `libfuse-dev` — FUSE development headers/library that `@cocalc/fuse-native`
  links against at install time.
- `fuse3` (usually preinstalled) — provides `fusermount3`, used to manually
  force-unmount a stuck mountpoint if needed.

## Setup

1. Install the system packages above (apt/dnf/pacman/etc., whatever your
   distro uses — no fixed package manager is assumed here).

2. Install Bun:
   ```
   curl -fsSL https://bun.sh/install | bash
   ```
   Make sure `~/.bun/bin` is on your `PATH` (the installer appends this to
   your shell rc file).

3. Install dependencies in both packages:
   ```
   cd vfs-mock-server && bun install
   cd ../vfs-client && bun install
   ```
   The client install builds `@cocalc/fuse-native`'s native addon via
   `node-gyp`; Bun will block its postinstall script the first time —
   approve it with:
   ```
   bun pm trust @cocalc/fuse-native
   ```

4. (Optional) Put `ovc` on your `PATH` as a real command:
   ```
   cd vfs-client && bun link
   ```

## Running it

Start the mock server:
```
cd vfs-mock-server && bun run start
```

In another shell, clone it as a mount (daemon auto-starts on first use):
```
cd vfs-client
bun run src/cli.ts clone http://localhost:8787 /tmp/demo
# or, after `bun link`: ovc clone http://localhost:8787 /tmp/demo
```

Then use it like any local directory — `ls`, `cat`, `$EDITOR`, `mkdir`,
`mv`, `rm` all work against `/tmp/demo`. File content is only fetched from
the server the first time each file is opened; check `~/.ovc/cache` to see
what's actually been pulled.

When done:
```
ovc unmount /tmp/demo
ovc daemon stop
```

## Other commands

- `ovc status` — list active mounts.
- `ovc unmount <mountpoint>` — detach a mount.
- `ovc daemon stop` — unmount everything and shut the daemon down.

If a mount is ever stuck (daemon killed without unmounting first), detach it
directly at the kernel level: `fusermount3 -u <mountpoint>` (add `-z` for a
lazy unmount if that fails).

## Known limitations (POC scope)

- Writes are local-only — nothing is ever pushed back to the server.
- Daemon state (tree index, open mounts) is in-memory only; it does not
  survive a daemon restart.
- No auth on the mock server; it's for localhost use only.
