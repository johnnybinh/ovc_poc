// Builds the release archive for the OS and CPU this runs on. CI runs it once per runner (see
// .github/workflows/release.yml); it also works locally: bun scripts/package.ts 0.1.0
//
// Layout of dist/ovc-<os>-<arch>/:
//   ovc[.exe]                 the CLI, compiled by Bun
//   libexec/node[.exe]        the Node that runs the daemon (fuse-native crashes under Bun)
//   libexec/daemon.js         the daemon and its chunks, bundled for Node
//   libexec/node_modules/     native addons, which can't be bundled: fuse-native (Linux, macOS), koffi (Windows)
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const version = process.argv[2] ?? "dev";
const os = { linux: "linux", darwin: "darwin", win32: "windows" }[process.platform as string];
if (!os) throw new Error(`unsupported platform ${process.platform}`);
const arch = process.arch; // x64 | arm64
const exe = process.platform === "win32" ? ".exe" : "";

const root = resolve(import.meta.dir, "..");
const name = `ovc-${os}-${arch}`;
const out = join(root, "dist", name);
const libexec = join(out, "libexec");
rmSync(out, { recursive: true, force: true });
mkdirSync(libexec, { recursive: true });

// 1. CLI: one self-contained Bun executable
await $`bun build --compile --minify --define OVC_VERSION=${JSON.stringify(version)} src/cli/cli.ts --outfile ${join(out, "ovc" + exe)}`.cwd(root);

// 2. Daemon: bundled for Node. --splitting keeps the WinFsp fetch worker (windows.ts starts a Worker on its
// own module URL) in a separate file instead of re-running the whole daemon in the worker.
await $`bun build src/daemon.ts --target=node --format=esm --splitting --minify --external @cocalc/fuse-native --external koffi --outdir ${libexec}`.cwd(root);
await Bun.write(join(libexec, "package.json"), '{ "type": "module" }\n');

// 3. Node runtime for the daemon: the one running this script (CI pins its version)
const node = Bun.which("node");
if (!node) throw new Error("node not found in PATH");
cpSync(node, join(libexec, "node" + exe));

// 4. Native addons and what they require at runtime
const modules = (names: string[]) => {
  for (const m of names) {
    const src = join(root, "node_modules", m);
    if (!existsSync(src)) throw new Error(`missing node_modules/${m}; run bun install first`);
    cpSync(src, join(libexec, "node_modules", m), { recursive: true, dereference: true });
  }
};
if (process.platform === "win32") {
  modules(["koffi", `@koromix/koffi-win32-${arch}`]);
} else {
  modules(["@cocalc/fuse-native", "nanoresource", "inherits", "node-gyp-build"]);
  // keep only the compiled addon: drop sources and the object files of the build
  const fuse = join(libexec, "node_modules", "@cocalc", "fuse-native");
  for (const junk of ["build/Release/obj.target", "build/Release/.deps", "test", "fuse-native.c", "example.js"]) {
    rmSync(join(fuse, junk), { recursive: true, force: true });
  }
}

// 5. macOS: ad-hoc signatures, since Apple Silicon refuses to run unsigned arm64 code. Copying and stripping
// can invalidate a signature, so re-sign here. TODO(signing): Developer ID + hardened runtime + notarization.
if (process.platform === "darwin") {
  const addon = join(libexec, "node_modules", "@cocalc", "fuse-native", "build", "Release", "fuse.node");
  await $`codesign --force --sign - ${join(out, "ovc")} ${join(libexec, "node")} ${addon}`;
}

// 6. Archive: zip on Windows, tar.gz elsewhere
const dist = join(root, "dist");
const archive = process.platform === "win32" ? `${name}.zip` : `${name}.tar.gz`;
rmSync(join(dist, archive), { force: true });
if (process.platform === "win32") {
  await $`powershell -NoProfile -Command Compress-Archive -Path ${name} -DestinationPath ${archive}`.cwd(dist);
} else {
  await $`tar -czf ${archive} ${name}`.cwd(dist);
}
const sha = new Bun.CryptoHasher("sha256").update(await Bun.file(join(dist, archive)).arrayBuffer()).digest("hex");
await Bun.write(join(dist, `${archive}.sha256`), `${sha}  ${archive}\n`);
console.log(`${join(dist, archive)}\n${sha}`);
