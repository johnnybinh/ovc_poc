import {
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  truncateSync,
  openSync,
  closeSync,
  readSync,
  writeSync,
  writeFileSync,
  renameSync,
  constants as fsConstants,
} from "fs";
import { dirname, join } from "path";
import Fuse from "@cocalc/fuse-native";
import { fetchBlob } from "./remote-client.ts";
import type { TreeEntry } from "./remote-client.ts";

interface FileMeta {
  size: number;
  mode: number;
  blobId: string;
}

function now() {
  return new Date();
}

function baseStat(mode: number, size: number, mtime: Date): Fuse.Stats {
  return {
    mode,
    size,
    mtime,
    ctime: mtime,
    atime: mtime,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    dev: 0,
    nlink: 1,
    ino: 0,
    rdev: 0,
    blksize: 4096,
    blocks: Math.ceil(size / 512),
  };
}

function dirStat(): Fuse.Stats {
  return baseStat(0o040755, 4096, now());
}

function fileStat(size: number, mode: number, mtime: Date = now()): Fuse.Stats {
  return baseStat(mode, size, mtime);
}

export class Vfs {
  remote: string;
  cacheDir: string;
  files: Map<string, FileMeta> = new Map();
  dirs: Set<string> = new Set(["/"]);
  fdCache: Map<number, number> = new Map();
  nextFd: number = 1000;
  ops: Fuse.OPERATIONS;

  constructor(remote: string, cacheDir: string) {
    this.remote = remote;
    this.cacheDir = cacheDir;
    this.ops = this.buildOps();
  }

  loadTree(entries: TreeEntry[]) {
    for (const e of entries) {
      this.files.set("/" + e.path, { size: e.size, mode: e.mode, blobId: e.blobId });
    }
  }

  cachePath(path: string): string {
    return join(this.cacheDir, path);
  }

  isMaterialized(path: string): boolean {
    return existsSync(this.cachePath(path));
  }

  isDir(path: string): boolean {
    if (path === "/" || this.dirs.has(path)) return true;
    const prefix = path.endsWith("/") ? path : path + "/";
    for (const p of this.files.keys()) if (p.startsWith(prefix)) return true;
    for (const d of this.dirs) if (d.startsWith(prefix)) return true;
    return false;
  }

  private ensureParentDir(path: string) {
    mkdirSync(dirname(this.cachePath(path)), { recursive: true });
  }

  private buildOps(): Fuse.OPERATIONS {
    const self = this;
    return {
      getattr(path, cb) {
        if (self.isDir(path)) return cb(0, dirStat());
        const meta = self.files.get(path);
        if (!meta) return cb(Fuse.ENOENT);
        if (self.isMaterialized(path)) {
          const st = statSync(self.cachePath(path));
          return cb(0, fileStat(st.size, meta.mode, st.mtime));
        }
        cb(0, fileStat(meta.size, meta.mode));
      },

      readdir(path, cb) {
        if (!self.isDir(path)) return cb(Fuse.ENOENT);
        const prefix = path === "/" ? "/" : path + "/";
        const names = new Set<string>();
        for (const p of self.files.keys()) {
          if (!p.startsWith(prefix)) continue;
          names.add(p.slice(prefix.length).split("/")[0]!);
        }
        for (const d of self.dirs) {
          if (d === path || !d.startsWith(prefix)) continue;
          names.add(d.slice(prefix.length).split("/")[0]!);
        }
        cb(0, [...names]);
      },

      async open(path, flags, cb) {
        const meta = self.files.get(path);
        if (!meta && !self.isMaterialized(path)) return cb(Fuse.ENOENT);
        if (meta && !self.isMaterialized(path)) {
          try {
            const data = await fetchBlob(self.remote, meta.blobId);
            self.ensureParentDir(path);
            writeFileSync(self.cachePath(path), new Uint8Array(data));
          } catch {
            return cb(Fuse.EIO);
          }
        }
        try {
          const realFd = openSync(self.cachePath(path), flags);
          if (flags & fsConstants.O_TRUNC) {
            truncateSync(self.cachePath(path), 0);
            if (meta) meta.size = 0;
          }
          const handle = self.nextFd++;
          self.fdCache.set(handle, realFd);
          cb(0, handle);
        } catch {
          cb(Fuse.ENOENT);
        }
      },

      read(path, fd, buffer, length, position, cb) {
        const realFd = self.fdCache.get(fd);
        if (realFd === undefined) return cb(0);
        try {
          cb(readSync(realFd, buffer as unknown as NodeJS.ArrayBufferView, 0, length, position));
        } catch {
          cb(0);
        }
      },

      write(path, fd, buffer, length, position, cb) {
        const realFd = self.fdCache.get(fd);
        if (realFd === undefined) return cb(0);
        try {
          const written = writeSync(realFd, buffer as unknown as NodeJS.ArrayBufferView, 0, length, position);
          const meta = self.files.get(path);
          if (meta) meta.size = Math.max(meta.size, position + written);
          cb(written);
        } catch {
          cb(0);
        }
      },

      release(path, fd, cb) {
        const realFd = self.fdCache.get(fd);
        if (realFd !== undefined) {
          try {
            closeSync(realFd);
          } catch {
            // already closed
          }
          self.fdCache.delete(fd);
        }
        cb(0);
      },

      create(path, mode, cb) {
        try {
          self.ensureParentDir(path);
          const realFd = openSync(self.cachePath(path), "w+");
          self.files.set(path, { size: 0, mode: 0o100000 | (mode & 0o777), blobId: path });
          const handle = self.nextFd++;
          self.fdCache.set(handle, realFd);
          cb(0, handle);
        } catch {
          cb(Fuse.EIO);
        }
      },

      truncate(path, size, cb) {
        try {
          if (!self.isMaterialized(path)) {
            self.ensureParentDir(path);
            writeFileSync(self.cachePath(path), new Uint8Array(0));
          }
          truncateSync(self.cachePath(path), size);
          const meta = self.files.get(path);
          if (meta) meta.size = size;
          cb(0);
        } catch {
          cb(Fuse.EIO);
        }
      },

      unlink(path, cb) {
        try {
          if (self.isMaterialized(path)) rmSync(self.cachePath(path));
        } catch {
          // best effort
        }
        self.files.delete(path);
        cb(0);
      },

      mkdir(path, mode, cb) {
        self.dirs.add(path);
        cb(0);
      },

      rmdir(path, cb) {
        const prefix = path + "/";
        for (const p of self.files.keys()) if (p.startsWith(prefix)) return cb(Fuse.ENOTEMPTY);
        for (const d of self.dirs) if (d !== path && d.startsWith(prefix)) return cb(Fuse.ENOTEMPTY);
        if (!self.dirs.has(path)) return cb(Fuse.ENOENT);
        self.dirs.delete(path);
        cb(0);
      },

      rename(src, dest, cb) {
        try {
          if (self.files.has(src)) {
            const meta = self.files.get(src)!;
            self.files.delete(src);
            self.files.set(dest, { ...meta, blobId: dest });
            if (self.isMaterialized(src)) {
              self.ensureParentDir(dest);
              renameSync(self.cachePath(src), self.cachePath(dest));
            }
            return cb(0);
          }

          const srcPrefix = src + "/";
          let moved = false;
          for (const [p, meta] of [...self.files.entries()]) {
            if (p === src || p.startsWith(srcPrefix)) {
              const newPath = dest + p.slice(src.length);
              self.files.delete(p);
              self.files.set(newPath, { ...meta, blobId: newPath });
              moved = true;
            }
          }
          for (const d of [...self.dirs]) {
            if (d === src || d.startsWith(srcPrefix)) {
              const newPath = dest + d.slice(src.length);
              self.dirs.delete(d);
              self.dirs.add(newPath);
              moved = true;
            }
          }
          if (!moved) return cb(Fuse.ENOENT);
          if (existsSync(self.cachePath(src))) {
            self.ensureParentDir(dest);
            renameSync(self.cachePath(src), self.cachePath(dest));
          }
          cb(0);
        } catch {
          cb(Fuse.EIO);
        }
      },
    };
  }
}
