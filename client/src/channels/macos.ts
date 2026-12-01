// macOS channel: macFUSE with its FSKit backend (macOS 15.4+, recommended 26+).
// FSKit runs in user space, so no kernel extension or Recovery Mode change is needed.
// macFUSE keeps the libfuse API, so the FUSE callbacks in fuse.ts are reused unchanged;
// only the mount options differ.
//
// One-time setup on macFUSE < 5.6 (see the macFUSE wiki, Troubleshooting): if mounts fail with
// "File system extension not enabled/not found" or mount(8) exit 69, register macfuse.app with
// LaunchServices (no sudo), then enable macFUSE under System Settings > Login Items & Extensions:
//   /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister \
//     -f /Library/Filesystems/macfuse.fs/Contents/Resources/macfuse.app
export { fuseOps as macosOps } from "./fuse.ts";

export function macosMountOptions(_mountpoint: string) {
  return {
    force: true,
    mkdir: true,
    // shortcut: fuse-native has no field for arbitrary -o options, so backend=fskit rides
    // along in fsname (options are joined with ","). Patch fuse-native if it ever escapes or validates fsname.
    fsname: "ovc,backend=fskit",
    // No displayFolder: its volname/volicon options made FSKit mounts fail (mount(8) exit 69);
    // the wiki notes most kernel-era mount options aren't implemented for FSKit yet.
  };
}
