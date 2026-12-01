import {
  closeSync,
  constants as fsConstants,
  ftruncateSync,
  openSync,
  readSync,
  statSync,
  truncateSync,
  writeSync,
} from "fs";
import { constants } from "os";
import Fuse from "@cocalc/fuse-native";
import type { Checkout, FileNode, Node } from "../core/checkout.ts";

// FUSE channel, used on Linux and (via macos.ts) macOS: translates FUSE callbacks into Checkout calls. No filesystem
// state lives here except the table of open file handles.

/** Maps FsError and Node fs error codes (e.g. "ENOENT") to negative errnos for this OS. */
function errno(e: unknown): number {
  // not Fuse.ENOENT etc.: fuse-native hard-codes Linux numbers, and some differ on macOS
  const code = (e as { code?: unknown } | null)?.code;
  const n = typeof code === "string" ? constants.errno[code as keyof typeof constants.errno] : undefined;
  return -(n ?? constants.errno.EIO);
}

function stat(co: Checkout, node: Node): Fuse.Stats {
  let size = 4096;
  let mtime = node.mtime;
  if (node.kind === "file") {
    if (node.materialized) {
      const st = statSync(co.overlayPath(node));
      size = st.size;
      mtime = st.mtime;
    } else {
      size = node.size;
    }
  }
  return {
    mode: node.mode,
    size,
    mtime,
    ctime: mtime,
    atime: mtime,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    dev: 0,
    nlink: 1,
    ino: node.id,
    rdev: 0,
    blksize: 4096,
    blocks: Math.ceil(size / 512),
  };
}

export function fuseOps(co: Checkout): Fuse.OPERATIONS {
  const fds = new Map<number, { realFd: number; file: FileNode }>(); // FUSE handle -> open overlay or blob fd
  let nextFd = 1000;
  const track = (realFd: number, file: FileNode) => {
    const handle = nextFd++;
    fds.set(handle, { realFd, file });
    co.pin(file);
    return handle;
  };
  const done = (cb: (err: number) => void, fn: () => void) => {
    try {
      fn();
      cb(0);
    } catch (e) {
      cb(errno(e));
    }
  };

  return {
    getattr(path, cb) {
      try {
        cb(0, stat(co, co.lookup(path)));
      } catch (e) {
        cb(errno(e));
      }
    },

    readdir(path, cb) {
      try {
        cb(0, [...co.dir(path).children.keys()]);
      } catch (e) {
        cb(errno(e));
      }
    },

    async open(path, flags, cb) {
      try {
        const file = co.file(path);
        // a read-only open reads the cached blob in place; only write intent copies it
        // into the overlay, so browsing a mount costs no extra disk
        const writing = (flags & (fsConstants.O_WRONLY | fsConstants.O_RDWR)) !== 0;
        if (!writing && !file.materialized) {
          cb(0, track(openSync(await co.sourcePath(file), flags), file));
          return;
        }
        cb(0, track(openSync(await co.materialize(file), flags), file));
      } catch (e) {
        cb(errno(e));
      }
    },

    create(path, mode, cb) {
      try {
        const file = co.createFile(path, mode);
        cb(0, track(openSync(co.overlayPath(file), "w+"), file));
      } catch (e) {
        cb(errno(e));
      }
    },

    read(path, fd, buffer, length, position, cb) {
      const open = fds.get(fd);
      if (open === undefined) return cb(Fuse.EBADF);
      try {
        cb(readSync(open.realFd, buffer as unknown as NodeJS.ArrayBufferView, 0, length, position));
      } catch (e) {
        cb(errno(e));
      }
    },

    write(path, fd, buffer, length, position, cb) {
      const open = fds.get(fd);
      if (open === undefined) return cb(Fuse.EBADF);
      try {
        const n = writeSync(open.realFd, buffer as unknown as NodeJS.ArrayBufferView, 0, length, position);
        co.markDirty(open.file);
        cb(n);
      } catch (e) {
        cb(errno(e));
      }
    },

    release(path, fd, cb) {
      const open = fds.get(fd);
      fds.delete(fd);
      done(cb, () => {
        if (open === undefined) return;
        closeSync(open.realFd);
        // opened for write but never written (an editor that quit without saving): drop the copy
        if (co.unpin(open.file)) co.dematerialize(open.file);
      });
    },

    async truncate(path, size, cb) {
      try {
        const file = co.file(path);
        // truncating to the current size changes nothing, so don't download the file for it
        // (the CLI does this on macOS after a pull, to make the kernel notice the new size)
        if (!file.materialized && size === file.size) return cb(0);
        truncateSync(await co.materialize(file), size);
        co.markDirty(file);
        cb(0);
      } catch (e) {
        cb(errno(e));
      }
    },

    ftruncate(path, fd, size, cb) {
      const open = fds.get(fd);
      if (open === undefined) return cb(-constants.errno.EBADF);
      done(cb, () => {
        ftruncateSync(open.realFd, size);
        co.markDirty(open.file); // a truncation is a write: the overlay copy must survive dematerialize()
      });
    },

    // macOS (FSKit) calls these while creating or copying files; a missing op fails the syscall with ENOSYS.
    // single-user POC: every node is reported as owned by the daemon's user, so ownership changes are accepted and ignored
    chown: (path, _uid, _gid, cb) => done(cb, () => co.lookup(path)),
    // fuse-native passes milliseconds here despite its typings saying Date
    utimens: (path, _atime, mtime, cb) => done(cb, () => co.setMtime(path, new Date(mtime as unknown as number))),

    unlink: (path, cb) => done(cb, () => co.unlink(path)),
    mkdir: (path, mode, cb) => done(cb, () => co.mkdir(path, mode)),
    rmdir: (path, cb) => done(cb, () => co.rmdir(path)),
    rename: (src, dest, cb) => done(cb, () => co.rename(src, dest)),
    chmod: (path, mode, cb) => done(cb, () => co.chmod(path, mode)),
  };
}
