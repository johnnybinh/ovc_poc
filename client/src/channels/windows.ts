import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readdirSync,
  readSync,
  rmdirSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "fs";
import { execFileSync, spawn } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";
import { isMainThread, parentPort, Worker, workerData } from "worker_threads";
import type { Checkout, FileNode, Node } from "../core/checkout.ts";
import { BlobStore } from "../core/store.ts";
import { localBlobs } from "../storage/objects.ts";

// Windows channel: WinFsp (https://winfsp.dev) called through Koffi FFI. Translates WinFsp
// callbacks into Checkout calls, like fuse.ts does for FUSE. Also holds the rest of the
// Windows-only pieces: the daemon's pipe path and starting it at logon.
//
// Koffi runs every callback on Node's main thread while the WinFsp thread waits for the result,
// so callbacks must answer synchronously (WinFsp's STATUS_PENDING needs thread-local state that
// JS can't reach). The only async step, downloading a blob, runs on a worker thread while the
// main thread blocks on it.

export const PIPE_PATH = "\\\\.\\pipe\\ovc-daemon";

const DEFAULT_DLL = "C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll";
const FETCH_TIMEOUT_MS = 60_000;

// NTSTATUS values (ntstatus.h)
export const STATUS = {
  SUCCESS: 0,
  BUFFER_OVERFLOW: 0x80000005,
  INVALID_HANDLE: 0xc0000008,
  INVALID_PARAMETER: 0xc000000d,
  END_OF_FILE: 0xc0000011,
  ACCESS_DENIED: 0xc0000022,
  OBJECT_NAME_NOT_FOUND: 0xc0000034,
  OBJECT_NAME_COLLISION: 0xc0000035,
  OBJECT_PATH_NOT_FOUND: 0xc000003a,
  IO_TIMEOUT: 0xc00000b5,
  FILE_IS_A_DIRECTORY: 0xc00000ba,
  UNEXPECTED_IO_ERROR: 0xc00000e9,
  DIRECTORY_NOT_EMPTY: 0xc0000101,
  NOT_A_DIRECTORY: 0xc0000103,
} as const;

const ERRNO_TO_STATUS: Record<string, number> = {
  ENOENT: STATUS.OBJECT_NAME_NOT_FOUND,
  EEXIST: STATUS.OBJECT_NAME_COLLISION,
  ENOTDIR: STATUS.NOT_A_DIRECTORY,
  EISDIR: STATUS.FILE_IS_A_DIRECTORY,
  ENOTEMPTY: STATUS.DIRECTORY_NOT_EMPTY,
  EINVAL: STATUS.INVALID_PARAMETER,
  EACCES: STATUS.ACCESS_DENIED,
  EPERM: STATUS.ACCESS_DENIED,
  EBADF: STATUS.INVALID_HANDLE,
  ETIMEDOUT: STATUS.IO_TIMEOUT,
};

/** Maps FsError and Node fs error codes (e.g. "ENOENT") to an NTSTATUS. */
export function ntstatus(e: unknown): number {
  const code = (e as { code?: unknown } | null)?.code;
  return (typeof code === "string" && ERRNO_TO_STATUS[code]) || STATUS.UNEXPECTED_IO_ERROR;
}

/** "\\src\\a.ts" (WinFsp, relative to the volume root) -> "/src/a.ts" (Checkout). */
export function toCheckoutPath(winPath: string): string {
  return winPath.replace(/\\/g, "/") || "/";
}

// FILETIME: 100 ns ticks since 1601-01-01
const EPOCH_DIFF = 116444736000000000n;
export const fileTime = (d: Date): bigint => BigInt(d.getTime()) * 10000n + EPOCH_DIFF;
export const fromFileTime = (t: bigint): Date => new Date(Number((t - EPOCH_DIFF) / 10000n));

const FILE_ATTRIBUTE_READONLY = 0x1;
const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_ARCHIVE = 0x20;

export function attributes(node: Node): number {
  if (node.kind === "dir") return FILE_ATTRIBUTE_DIRECTORY;
  return FILE_ATTRIBUTE_ARCHIVE | (node.mode & 0o200 ? 0 : FILE_ATTRIBUTE_READONLY);
}

export interface FileInfo {
  attributes: number;
  size: number;
  time: bigint;
  index: number;
}

/** What WinFsp should report for a node: the overlay copy is authoritative once materialized (as in fuse.ts). */
export function fileInfo(co: Checkout, node: Node): FileInfo {
  let size = 0;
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
  return { attributes: attributes(node), size, time: fileTime(mtime), index: node.id };
}

/** Writes an FSP_FSCTL_FILE_INFO (72 bytes) at `off`. */
export function writeFileInfo(dv: DataView, off: number, info: FileInfo) {
  dv.setUint32(off, info.attributes, true); // FileAttributes
  dv.setUint32(off + 4, 0, true); // ReparseTag
  dv.setBigUint64(off + 8, BigInt(Math.ceil(info.size / 4096) * 4096), true); // AllocationSize
  dv.setBigUint64(off + 16, BigInt(info.size), true); // FileSize
  for (const at of [24, 32, 40, 48]) dv.setBigUint64(off + at, info.time, true); // Creation/LastAccess/LastWrite/Change
  dv.setBigUint64(off + 56, BigInt(info.index), true); // IndexNumber
  dv.setUint32(off + 64, 0, true); // HardLinks
  dv.setUint32(off + 68, 0, true); // EaSize
}

export const FILE_INFO_SIZE = 72;
const DIR_INFO_HEADER = 104; // FSP_FSCTL_DIR_INFO without its name

/** An FSP_FSCTL_DIR_INFO: Size, FileInfo at 8, 24 bytes padding, then the UTF-16 name. */
export function dirInfo(name: string, info: FileInfo): Uint8Array {
  const nameBytes = Buffer.from(name, "utf16le");
  const buf = new Uint8Array(DIR_INFO_HEADER + nameBytes.length);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, buf.length, true);
  writeFileInfo(dv, 8, info);
  buf.set(nameBytes, DIR_INFO_HEADER);
  return buf;
}

/**
 * Directory entries to return after `marker` (the last name WinFsp already got, or null).
 * Names are in code-unit order so the marker resumes in the same place. "." and ".." come first
 * except at the root, as in WinFsp's memfs.
 */
export function listAfter(names: string[], marker: string | null, isRoot: boolean): string[] {
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dots = isRoot ? [] : [".", ".."];
  if (marker === null) return [...dots, ...sorted];
  if (marker === ".") return [...dots.slice(1), ...sorted];
  if (marker === "..") return sorted;
  return sorted.filter((n) => n > marker);
}

/** FSP_FSCTL_VOLUME_PARAMS (504 bytes, version 1). */
export function volumeParams(): Uint8Array {
  const buf = new Uint8Array(504);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 504, true); // Version = sizeof
  dv.setUint16(2, 4096, true); // SectorSize
  dv.setUint16(4, 1, true); // SectorsPerAllocationUnit
  dv.setUint16(6, 255, true); // MaxComponentLength
  dv.setBigUint64(8, fileTime(new Date()), true); // VolumeCreationTime
  dv.setUint32(16, 0x0c0c0c0c, true); // VolumeSerialNumber
  dv.setUint32(32, 1000, true); // FileInfoTimeout: 1 s, like the NFS channel's actimeo=1, so pulls show up quickly
  const flags =
    (1 << 0) | // CaseSensitiveSearch: Checkout lookups match case exactly
    (1 << 1) | // CasePreservedNames
    (1 << 2) | // UnicodeOnDisk
    (1 << 3) | // PersistentAcls
    (1 << 10) | // PostCleanupWhenModifiedOnly
    (1 << 16); // UmFileContextIsUserContext2: FileContext is our per-handle id
  dv.setUint32(36, flags >>> 0, true);
  // Prefix (offset 40) stays empty: a disk file system, so folders work as mount points
  buf.set(Buffer.from("ovc", "utf16le"), 424); // FileSystemName
  return buf;
}

// ------------------------------------------------------------------ callbacks

// Access mask bits (winnt.h)
const FILE_WRITE_DATA = 0x2;
const FILE_APPEND_DATA = 0x4;
const FILE_DIRECTORY_FILE = 0x1; // CreateOptions
const FSP_CLEANUP_DELETE = 0x1;

interface Handle {
  node: Node;
  path: string; // kept current across renames, for the Checkout calls that take a path
  fd: number | null; // opened on first read/write, so opening a file never downloads it
  writing: boolean;
}

type Ptr = bigint | null;

/** The Koffi calls the callbacks need. Injected so tests can run them on Linux without WinFsp. */
export interface Native {
  view(ptr: bigint, len: number): ArrayBuffer;
  /** FspFileSystemAddDirInfo: false once the buffer is full. `dirInfo` null writes the end marker. */
  addDirInfo(dirInfo: Uint8Array | null, buffer: bigint, length: number, pBytes: bigint): boolean;
  /** Blocks until the blob is in the cache. */
  fetchBlob(blobId: string): void;
  securityDescriptor: Uint8Array;
}

/** WinFsp callbacks over a Checkout, keyed by FSP_FILE_SYSTEM_INTERFACE member name. */
export function winfspOps(co: Checkout, native: Native) {
  const handles = new Map<number, Handle>();
  let nextHandle = 1000;
  const empty = join(tmpdir(), "ovc-empty");
  writeFileSync(empty, "");

  const bytes = (ptr: bigint, len: number) => new Uint8Array(native.view(ptr, len));
  const u32 = (ptr: Ptr, value: number) => ptr && new DataView(native.view(ptr, 4)).setUint32(0, value, true);
  const info = (ptr: Ptr, node: Node) => ptr && writeFileInfo(new DataView(native.view(ptr, FILE_INFO_SIZE)), 0, fileInfo(co, node));
  const handle = (ctx: Ptr): Handle => {
    const h = ctx === null ? undefined : handles.get(Number(ctx));
    if (!h) throw Object.assign(new Error("bad handle"), { code: "EBADF" });
    return h;
  };
  const fileOf = (h: Handle): FileNode => {
    if (h.node.kind !== "file") throw Object.assign(new Error("is a directory"), { code: "EISDIR" });
    return h.node;
  };
  const blob = (file: FileNode): string => {
    const id = file.blobId!;
    const cached = co.store.cachedPath(id);
    if (cached) return cached;
    native.fetchBlob(id);
    const fetched = co.store.cachedPath(id);
    if (!fetched) throw Object.assign(new Error(`blob ${id} missing after download`), { code: "EIO" });
    return fetched;
  };
  /** The handle's fd. Reads of an untouched file use the cached blob in place; writing copies it into the overlay. */
  const fdOf = (h: Handle): number => {
    if (h.fd !== null) return h.fd;
    const file = fileOf(h);
    if (!h.writing && !file.materialized) return (h.fd = openSync(blob(file), "r"));
    const path = file.materialized ? co.overlayPath(file) : co.materializeFrom(file, blob(file));
    return (h.fd = openSync(path, h.writing ? "r+" : "r"));
  };
  const writeSd = (sd: Ptr, pSize: Ptr): number => {
    const need = native.securityDescriptor.length;
    if (!pSize) return STATUS.SUCCESS;
    const sizeView = new DataView(native.view(pSize, 8));
    const have = Number(sizeView.getBigUint64(0, true));
    sizeView.setBigUint64(0, BigInt(need), true);
    if (!sd) return STATUS.SUCCESS;
    if (have < need) return STATUS.BUFFER_OVERFLOW;
    bytes(sd, need).set(native.securityDescriptor);
    return STATUS.SUCCESS;
  };
  const open = (node: Node, path: string, writing: boolean, pCtx: Ptr, pInfo: Ptr) => {
    const id = nextHandle++;
    handles.set(id, { node, path, fd: null, writing });
    if (node.kind === "file") co.pin(node);
    if (pCtx) new DataView(native.view(pCtx, 8)).setBigUint64(0, BigInt(id), true);
    info(pInfo, node);
    return STATUS.SUCCESS;
  };

  return {
    GetVolumeInfo(_fs: Ptr, pVolumeInfo: Ptr) {
      if (!pVolumeInfo) return STATUS.INVALID_PARAMETER;
      const dv = new DataView(native.view(pVolumeInfo, 88));
      dv.setBigUint64(0, 1n << 40n, true); // TotalSize: shortcut: a fixed 1 TiB; report the cache disk's space later
      dv.setBigUint64(8, 1n << 40n, true); // FreeSize
      dv.setUint16(16, 0, true); // no volume label
      return STATUS.SUCCESS;
    },

    GetSecurityByName(_fs: Ptr, name: string, pAttributes: Ptr, sd: Ptr, pSdSize: Ptr) {
      const node = co.lookup(toCheckoutPath(name));
      u32(pAttributes, attributes(node));
      return writeSd(sd, pSdSize);
    },

    Create(_fs: Ptr, name: string, createOptions: number, _access: number, _attrs: number, _sd: Ptr, _alloc: unknown, pCtx: Ptr, pInfo: Ptr) {
      const path = toCheckoutPath(name);
      if (createOptions & FILE_DIRECTORY_FILE) {
        co.mkdir(path, 0o755);
        return open(co.dir(path), path, false, pCtx, pInfo);
      }
      return open(co.createFile(path, 0o644), path, true, pCtx, pInfo);
    },

    Open(_fs: Ptr, name: string, _createOptions: number, grantedAccess: number, pCtx: Ptr, pInfo: Ptr) {
      const path = toCheckoutPath(name);
      return open(co.lookup(path), path, (grantedAccess & (FILE_WRITE_DATA | FILE_APPEND_DATA)) !== 0, pCtx, pInfo);
    },

    Overwrite(_fs: Ptr, ctx: Ptr, _attrs: number, _replace: number, _alloc: unknown, pInfo: Ptr) {
      const h = handle(ctx);
      const file = fileOf(h);
      // the old content is about to be discarded, so start the overlay copy empty instead of downloading it
      const path = co.materializeFrom(file, empty);
      if (h.fd !== null) ftruncateSync(h.fd, 0);
      else truncateSync(path, 0);
      co.markDirty(file);
      info(pInfo, file);
      return STATUS.SUCCESS;
    },

    Cleanup(_fs: Ptr, ctx: Ptr, _name: string | null, flags: number) {
      if (!(flags & FSP_CLEANUP_DELETE)) return;
      const h = handle(ctx);
      if (h.node.kind === "dir") co.rmdir(h.path);
      else co.unlink(h.path);
    },

    Close(_fs: Ptr, ctx: Ptr) {
      const h = handle(ctx);
      handles.delete(Number(ctx));
      if (h.fd !== null) closeSync(h.fd);
      // opened for write but never written (an editor that quit without saving): drop the copy
      if (h.node.kind === "file" && co.unpin(h.node)) co.dematerialize(h.node);
    },

    Read(_fs: Ptr, ctx: Ptr, buffer: bigint, offset: number | bigint, length: number, pBytes: Ptr) {
      const fd = fdOf(handle(ctx));
      const n = length ? readSync(fd, bytes(buffer, length), 0, length, Number(offset)) : 0;
      if (n === 0 && length > 0) return STATUS.END_OF_FILE;
      u32(pBytes, n);
      return STATUS.SUCCESS;
    },

    Write(_fs: Ptr, ctx: Ptr, buffer: bigint, offset: number | bigint, length: number, toEnd: number, constrained: number, pBytes: Ptr, pInfo: Ptr) {
      const h = handle(ctx);
      const file = fileOf(h);
      const fd = fdOf(h);
      const size = fstatSync(fd).size;
      let pos = toEnd ? size : Number(offset);
      // constrained (paging) I/O never extends the file
      if (constrained) length = Math.max(0, Math.min(length, size - pos));
      const n = length ? writeSync(fd, bytes(buffer, length), 0, length, pos) : 0;
      co.markDirty(file);
      u32(pBytes, n);
      info(pInfo, file);
      return STATUS.SUCCESS;
    },

    Flush(_fs: Ptr, ctx: Ptr, pInfo: Ptr) {
      if (ctx !== null) info(pInfo, handle(ctx).node); // null ctx: flush the whole volume; nothing to do
      return STATUS.SUCCESS;
    },

    GetFileInfo(_fs: Ptr, ctx: Ptr, pInfo: Ptr) {
      info(pInfo, handle(ctx).node);
      return STATUS.SUCCESS;
    },

    SetBasicInfo(_fs: Ptr, ctx: Ptr, _attrs: number, _c: unknown, _a: unknown, lastWrite: number | bigint, _ch: unknown, pInfo: Ptr) {
      const h = handle(ctx);
      // 0 means "leave unchanged"; attribute bits are ignored (mode lives in Checkout)
      if (BigInt(lastWrite) !== 0n) co.setMtime(h.path, fromFileTime(BigInt(lastWrite)));
      info(pInfo, h.node);
      return STATUS.SUCCESS;
    },

    SetFileSize(_fs: Ptr, ctx: Ptr, newSize: number | bigint, setAllocationSize: number, pInfo: Ptr) {
      const h = handle(ctx);
      const file = fileOf(h);
      const size = Number(newSize);
      // an allocation size only changes the length when it's below it (winfsp.h); above, it's just preallocation
      if (!setAllocationSize || size < fileInfo(co, file).size) {
        ftruncateSync(fdOf(h), size);
        co.markDirty(file); // a truncation is a write: the overlay copy must survive dematerialize()
      }
      info(pInfo, file);
      return STATUS.SUCCESS;
    },

    CanDelete(_fs: Ptr, ctx: Ptr, _name: string) {
      const { node } = handle(ctx);
      return node.kind === "dir" && node.children.size > 0 ? STATUS.DIRECTORY_NOT_EMPTY : STATUS.SUCCESS;
    },

    Rename(_fs: Ptr, ctx: Ptr, name: string, newName: string, replaceIfExists: number) {
      handle(ctx);
      const src = toCheckoutPath(name);
      const dest = toCheckoutPath(newName);
      if (!replaceIfExists) {
        let exists = true;
        try {
          co.lookup(dest);
        } catch {
          exists = false;
        }
        if (exists) return STATUS.OBJECT_NAME_COLLISION;
      }
      co.rename(src, dest);
      for (const h of handles.values()) {
        if (h.path === src || h.path.startsWith(src + "/")) h.path = dest + h.path.slice(src.length);
      }
      return STATUS.SUCCESS;
    },

    GetSecurity(_fs: Ptr, ctx: Ptr, sd: Ptr, pSdSize: Ptr) {
      handle(ctx);
      return writeSd(sd, pSdSize);
    },

    // single-user POC: every file has the same permissive descriptor, so changes are accepted and ignored
    SetSecurity: (_fs: Ptr, _ctx: Ptr, _info: number, _sd: Ptr) => STATUS.SUCCESS,

    ReadDirectory(_fs: Ptr, ctx: Ptr, _pattern: string | null, marker: string | null, buffer: bigint, length: number, pBytes: bigint) {
      const h = handle(ctx);
      if (h.node.kind !== "dir") return STATUS.NOT_A_DIRECTORY;
      const dir = h.node;
      for (const name of listAfter([...dir.children.keys()], marker, h.path === "/")) {
        // shortcut: ".." reports this directory's info rather than the parent's
        const node = name === "." || name === ".." ? dir : dir.children.get(name)!;
        if (!native.addDirInfo(dirInfo(name, fileInfo(co, node)), buffer, length, pBytes)) return STATUS.SUCCESS;
      }
      native.addDirInfo(null, buffer, length, pBytes);
      return STATUS.SUCCESS;
    },
  };
}

// ------------------------------------------------------------------ FFI and mount

type Ops = ReturnType<typeof winfspOps>;

// FSP_FILE_SYSTEM_INTERFACE member order (winfsp.h); 31 reserved slots follow, 64 pointers in all.
const SLOTS = [
  "GetVolumeInfo", "SetVolumeLabel", "GetSecurityByName", "Create", "Open", "Overwrite", "Cleanup", "Close",
  "Read", "Write", "Flush", "GetFileInfo", "SetBasicInfo", "SetFileSize", "CanDelete", "Rename",
  "GetSecurity", "SetSecurity", "ReadDirectory", "ResolveReparsePoints", "GetReparsePoint", "SetReparsePoint",
  "DeleteReparsePoint", "GetStreamInfo", "GetDirInfoByName", "Control", "SetDelete", "CreateEx", "OverwriteEx",
  "GetEa", "SetEa", "Obsolete0", "DispatcherStopped",
];
export const INTERFACE_SLOTS = 64;

// C prototypes of the callbacks we implement. NTSTATUS is a 32-bit return; BOOLEAN is a byte.
const PROTOS: Record<keyof Ops, string> = {
  GetVolumeInfo: "uint32 GetVolumeInfo(void *fs, void *VolumeInfo)",
  GetSecurityByName: "uint32 GetSecurityByName(void *fs, const char16_t *FileName, void *PFileAttributes, void *SecurityDescriptor, void *PSecurityDescriptorSize)",
  Create: "uint32 Create(void *fs, const char16_t *FileName, uint32 CreateOptions, uint32 GrantedAccess, uint32 FileAttributes, void *SecurityDescriptor, uint64 AllocationSize, void *PFileContext, void *FileInfo)",
  Open: "uint32 Open(void *fs, const char16_t *FileName, uint32 CreateOptions, uint32 GrantedAccess, void *PFileContext, void *FileInfo)",
  Overwrite: "uint32 Overwrite(void *fs, void *FileContext, uint32 FileAttributes, uint8 ReplaceFileAttributes, uint64 AllocationSize, void *FileInfo)",
  Cleanup: "void Cleanup(void *fs, void *FileContext, const char16_t *FileName, uint32 Flags)",
  Close: "void Close(void *fs, void *FileContext)",
  Read: "uint32 Read(void *fs, void *FileContext, void *Buffer, uint64 Offset, uint32 Length, void *PBytesTransferred)",
  Write: "uint32 Write(void *fs, void *FileContext, void *Buffer, uint64 Offset, uint32 Length, uint8 WriteToEndOfFile, uint8 ConstrainedIo, void *PBytesTransferred, void *FileInfo)",
  Flush: "uint32 Flush(void *fs, void *FileContext, void *FileInfo)",
  GetFileInfo: "uint32 GetFileInfo(void *fs, void *FileContext, void *FileInfo)",
  SetBasicInfo: "uint32 SetBasicInfo(void *fs, void *FileContext, uint32 FileAttributes, uint64 CreationTime, uint64 LastAccessTime, uint64 LastWriteTime, uint64 ChangeTime, void *FileInfo)",
  SetFileSize: "uint32 SetFileSize(void *fs, void *FileContext, uint64 NewSize, uint8 SetAllocationSize, void *FileInfo)",
  CanDelete: "uint32 CanDelete(void *fs, void *FileContext, const char16_t *FileName)",
  Rename: "uint32 Rename(void *fs, void *FileContext, const char16_t *FileName, const char16_t *NewFileName, uint8 ReplaceIfExists)",
  GetSecurity: "uint32 GetSecurity(void *fs, void *FileContext, void *SecurityDescriptor, void *PSecurityDescriptorSize)",
  SetSecurity: "uint32 SetSecurity(void *fs, void *FileContext, uint32 SecurityInformation, void *ModificationDescriptor)",
  ReadDirectory: "uint32 ReadDirectory(void *fs, void *FileContext, const char16_t *Pattern, const char16_t *Marker, void *Buffer, uint32 Length, void *PBytesTransferred)",
};

/** Wraps a callback so a JS exception becomes an NTSTATUS: Koffi would otherwise return 0, i.e. success. */
function guard(name: string, fn: (...args: any[]) => number | void) {
  const trace = process.env.OVC_WINFSP_TRACE === "1";
  return (...args: any[]) => {
    try {
      const status = fn(...args);
      if (trace) console.log(name, ...args.slice(1).map(String), "->", (Number(status ?? 0) >>> 0).toString(16));
      return status;
    } catch (e) {
      if (trace) console.log(name, ...args.slice(1).map(String), "threw", (e as Error).message);
      const status = ntstatus(e);
      if (status === STATUS.UNEXPECTED_IO_ERROR) console.error(`winfsp ${name}:`, e);
      return status;
    }
  };
}

const callbackTypes: Partial<Record<keyof Ops, import("koffi").TypeObject>> = {};

export interface WinfspMount {
  unmount(): Promise<void>;
}

/** Mounts `co` at `mountpoint` (a drive letter like "X:" or a folder) through WinFsp. */
export async function mountWinfsp(co: Checkout, mountpoint: string, ovc: string): Promise<WinfspMount> {
  const koffi = (await import("koffi")).default;
  const dll = koffi.load(process.env.OVC_WINFSP_DLL ?? DEFAULT_DLL);
  const advapi = koffi.load("advapi32.dll");
  const kernel = koffi.load("kernel32.dll");

  const fsCreate = dll.func("uint32 FspFileSystemCreate(const char16_t *DevicePath, void *VolumeParams, void *Interface, _Out_ void **PFileSystem)");
  const fsSetMountPoint = dll.func("uint32 FspFileSystemSetMountPoint(void *fs, const char16_t *MountPoint)");
  const fsStart = dll.func("uint32 FspFileSystemStartDispatcher(void *fs, uint32 ThreadCount)");
  const fsStop = dll.func("void FspFileSystemStopDispatcher(void *fs)");
  const fsDelete = dll.func("void FspFileSystemDelete(void *fs)");
  const addDirInfo = dll.func("uint8 FspFileSystemAddDirInfo(void *DirInfo, void *Buffer, uint32 Length, void *PBytesTransferred)");
  const sddlToSd = advapi.func(
    "int ConvertStringSecurityDescriptorToSecurityDescriptorW(const char16_t *s, uint32 rev, _Out_ void **sd, _Out_ uint32 *len)",
  );
  const localFree = kernel.func("void *LocalFree(void *mem)");

  // memfs's descriptor: full access for SYSTEM, Administrators and Everyone
  const sdOut: unknown[] = [null];
  const sdLen = [0];
  if (!sddlToSd("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)", 1, sdOut, sdLen)) {
    throw new Error("could not build the security descriptor");
  }
  const securityDescriptor = new Uint8Array(koffi.view(sdOut[0] as bigint, sdLen[0]!)).slice();
  localFree(sdOut[0]);

  // WinFsp creates a folder mount point itself and fails if it already exists
  if (existsSync(mountpoint) && !/^[a-z]:$/i.test(mountpoint)) {
    if (readdirSync(mountpoint).length > 0) throw new Error(`${mountpoint} is not empty`);
    rmdirSync(mountpoint);
  }

  const fetcher = startFetcher(co.store.remote, co.store.dir, ovc);
  const ops = winfspOps(co, {
    view: (ptr, len) => koffi.view(ptr, len),
    addDirInfo: (info, buffer, length, pBytes) => addDirInfo(info, buffer, length, pBytes) !== 0,
    fetchBlob: fetcher.fetch,
    securityDescriptor,
  });

  // the interface table must outlive the mount: WinFsp keeps a pointer to it
  const iface = new Uint8Array(INTERFACE_SLOTS * 8);
  const ifaceView = new DataView(iface.buffer);
  const registered: bigint[] = [];
  for (const [name, proto] of Object.entries(PROTOS) as [keyof Ops, string][]) {
    const fn = guard(name, ops[name] as (...args: any[]) => number | void);
    // Koffi names prototypes globally, so a second mount must reuse them
    const type = (callbackTypes[name] ??= koffi.pointer(koffi.proto(proto)));
    const ptr = koffi.register(fn, type);
    registered.push(ptr);
    ifaceView.setBigUint64(SLOTS.indexOf(name) * 8, ptr, true);
  }
  const params = volumeParams();

  const fsOut: unknown[] = [null];
  const fail = (what: string, status: number) => {
    for (const ptr of registered) koffi.unregister(ptr);
    fetcher.stop();
    return new Error(`${what} failed: NTSTATUS 0x${(status >>> 0).toString(16)}`);
  };
  let status = fsCreate("WinFsp.Disk", params, iface, fsOut);
  if (status !== 0) throw fail("FspFileSystemCreate (is WinFsp installed?)", status);
  const fs = fsOut[0];
  status = fsSetMountPoint(fs, mountpoint);
  if (status !== 0) {
    fsDelete(fs);
    throw fail(`mounting at ${mountpoint}`, status);
  }
  status = fsStart(fs, 0);
  if (status !== 0) {
    fsDelete(fs);
    throw fail("FspFileSystemStartDispatcher", status);
  }

  return {
    async unmount() {
      // async: stopping waits for WinFsp threads, which may be waiting on JS callbacks queued to this thread
      await promisify(fsStop.async)(fs);
      await promisify(fsDelete.async)(fs); // also removes the mount point
      for (const ptr of registered) koffi.unregister(ptr);
      fetcher.stop();
      void iface; // keep the table alive until here
    },
  };
}

// ------------------------------------------------------------------ blocking blob fetch

/**
 * A worker thread that downloads blobs while the main thread blocks on Atomics.wait.
 * shortcut: one uncached read stalls every file operation and IPC until its download ends;
 * upgrade by moving the file system into a native sidecar that can answer WinFsp asynchronously.
 */
function startFetcher(remote: string, dir: string, ovc: string) {
  const signal = new Int32Array(new SharedArrayBuffer(4)); // 0 pending, 1 done, 2 failed
  const worker = new Worker(new URL(import.meta.url), { workerData: { ovcFetcher: true, remote, dir, ovc, signal } });
  worker.unref();
  return {
    fetch(blobId: string) {
      Atomics.store(signal, 0, 0);
      worker.postMessage(blobId);
      if (Atomics.wait(signal, 0, 0, FETCH_TIMEOUT_MS) === "timed-out") {
        throw Object.assign(new Error(`download of ${blobId} timed out`), { code: "ETIMEDOUT" });
      }
      if (Atomics.load(signal, 0) !== 1) throw Object.assign(new Error(`download of ${blobId} failed`), { code: "EIO" });
    },
    stop: () => void worker.terminate(),
  };
}

if (!isMainThread && workerData?.ovcFetcher) {
  const { remote, dir, ovc, signal } = workerData as { remote: string; dir: string; ovc: string; signal: Int32Array };
  const store = new BlobStore(remote, dir, localBlobs(ovc));
  parentPort!.on("message", async (blobId: string) => {
    let result = 2;
    try {
      await store.fetch(blobId);
      result = 1;
    } catch (e) {
      console.error(`could not download ${blobId}:`, e);
    }
    Atomics.store(signal, 0, result);
    Atomics.notify(signal, 0);
  });
}

// ------------------------------------------------------------------ start at logon

// the per-user Run key: starts the daemon at logon without admin rights (a logon task in Task Scheduler needs them)
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "ovc-daemon";

/** Makes the daemon start at logon, and starts it now. */
export function installTask(argv: string[]): string[] {
  // node is a console program, so started bare it gets a console window at logon, and closing
  // that window kills the daemon. conhost --headless gives it a console with no window.
  const conhost = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
  const command = [conhost, "--headless", ...argv].map((a) => (a.includes(" ") || a.includes("\\") ? `"${a}"` : a)).join(" ");
  execFileSync("reg", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", command, "/f"], { stdio: "pipe" });
  spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore", windowsHide: true }).unref();
  return [`added ${RUN_VALUE} to ${RUN_KEY}`, "started; it starts at logon"];
}

/** Stops the daemon starting at logon. */
export function uninstallTask(): string[] {
  try {
    execFileSync("reg", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], { stdio: "pipe" });
    return [`removed ${RUN_VALUE} from ${RUN_KEY}`];
  } catch {
    return ["not installed"];
  }
}
