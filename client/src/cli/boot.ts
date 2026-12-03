/** Start the daemon at boot: a systemd user service on Linux, a LaunchAgent on macOS, a logon task on Windows. */
import { mkdirSync, existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { installTask, uninstallTask } from "../channels/windows.ts";
import { OVC_DIR } from "../core/ipc.ts";

/** Argv that runs the daemon. Absolute node path: systemd and launchd start with a bare PATH. */
export function daemonCommand(): string[] {
  // A release (scripts/package.ts) ships its own Node and the bundled daemon in libexec/ next to the ovc binary.
  const libexec = join(dirname(process.execPath), "libexec");
  if (existsSync(join(libexec, "daemon.js"))) {
    return [join(libexec, process.platform === "win32" ? "node.exe" : "node"), join(libexec, "daemon.js")];
  }
  // the daemon runs under Node: fuse-native crashes under Bun (see README)
  const node = Bun.which("node");
  if (!node) throw new Error("node not found in PATH; the ovc daemon needs Node");
  return [node, join(import.meta.dir, "..", "daemon.ts")];
}

const LINUX_UNIT = join(homedir(), ".config", "systemd", "user", "ovc-daemon.service");
const MACOS_PLIST = join(homedir(), "Library", "LaunchAgents", "com.ovc.daemon.plist");
const LABEL = "com.ovc.daemon";

function servicePath(): string {
  if (process.platform === "linux") return LINUX_UNIT;
  if (process.platform === "darwin") return MACOS_PLIST;
  throw new Error(`ovc daemon install is not supported on ${process.platform}`);
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unitText(argv: string[]): string {
  if (process.platform === "darwin") {
    const args = argv.map((a) => `    <string>${xml(a)}</string>`).join("\n");
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <!-- restart on a crash, but a clean exit (ovc daemon stop) stays stopped -->
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(join(OVC_DIR, "daemon.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(OVC_DIR, "daemon.log"))}</string>
</dict>
</plist>
`;
  }
  // Type=simple: the daemon stays in the foreground. KillMode=mixed so only the main
  // process gets SIGTERM and its handler can unmount before the group is killed.
  return `[Unit]
Description=ovc daemon (serves ovc mounts)

[Service]
Type=simple
ExecStart=${argv.map((a) => JSON.stringify(a)).join(" ")}
Restart=on-failure
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
}

/** Writes the service file and enables it. Returns lines to print. */
export async function install(): Promise<string[]> {
  if (process.platform === "win32") return installTask(daemonCommand());
  const path = servicePath();
  mkdirSync(join(path, ".."), { recursive: true });
  await Bun.write(path, unitText(daemonCommand()));
  const out = [`wrote ${path}`];
  if (process.platform === "darwin") {
    mkdirSync(OVC_DIR, { recursive: true });
    await run(["launchctl", "bootout", `gui/${process.getuid!()}/${LABEL}`]); // ignore: may not be loaded
    await must(["launchctl", "bootstrap", `gui/${process.getuid!()}`, path]);
    out.push("loaded; it starts at login");
  } else {
    await must(["systemctl", "--user", "daemon-reload"]);
    await must(["systemctl", "--user", "enable", "--now", "ovc-daemon.service"]);
    out.push("enabled; it starts at login");
    // without linger the user manager only runs while someone is logged in
    const linger = await run(["loginctl", "enable-linger"]);
    out.push(linger ? "lingering enabled; it also starts at boot" : "run `loginctl enable-linger` to start it at boot without login");
  }
  return out;
}

/** Disables and removes the service file. Returns lines to print. */
export async function uninstall(): Promise<string[]> {
  if (process.platform === "win32") return uninstallTask();
  const path = servicePath();
  const out: string[] = [];
  if (process.platform === "darwin") {
    await run(["launchctl", "bootout", `gui/${process.getuid!()}/${LABEL}`]);
  } else {
    await run(["systemctl", "--user", "disable", "--now", "ovc-daemon.service"]);
    await run(["systemctl", "--user", "daemon-reload"]);
  }
  if (existsSync(path)) {
    unlinkSync(path);
    out.push(`removed ${path}`);
  } else {
    out.push("not installed");
  }
  return out;
}

async function run(argv: string[]): Promise<boolean> {
  const proc = Bun.spawn(argv, { stdio: ["ignore", "ignore", "pipe"] });
  return (await proc.exited) === 0;
}

async function must(argv: string[]): Promise<void> {
  const proc = Bun.spawn(argv, { stdio: ["ignore", "ignore", "pipe"] });
  if ((await proc.exited) !== 0) {
    throw new Error(`${argv.join(" ")} failed: ${(await new Response(proc.stderr).text()).trim()}`);
  }
}
