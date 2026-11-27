// macOS channel: macFUSE with its FSKit backend (macOS 15.4+, recommended 26+).
// FSKit runs in user space, so no kernel extension or Recovery Mode change is needed.
// macFUSE keeps the libfuse API, so the FUSE callbacks in fuse.ts are reused unchanged;
// only the mount options differ.
import { basename } from "path";
export { fuseOps as macosOps } from "./fuse.ts";

export function macosMountOptions(mountpoint: string) {
  return {
    force: true,
    mkdir: true,
    // shortcut: fuse-native has no field for arbitrary -o options, so backend=fskit rides
    // along in fsname (options are joined with ","). Patch fuse-native if it ever escapes or validates fsname.
    fsname: "ovc,backend=fskit",
    // any truthy value turns on volname/volicon; fuse-native then names the volume after the mountpoint's folder
    displayFolder: basename(mountpoint),
  };
}
