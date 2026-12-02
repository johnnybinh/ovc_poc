import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// one token per server (origin), like git's credential store. node:fs: the daemon runs under Node
const dir = () => process.env.OVC_HOME ?? join(homedir(), ".ovc");
const credentials = () => join(dir(), "credentials.json");

const read = (): Record<string, string> => (existsSync(credentials()) ? JSON.parse(readFileSync(credentials(), "utf8")) : {});

export function saveToken(serverUrl: string, token: string) {
  mkdirSync(dir(), { recursive: true });
  writeFileSync(credentials(), JSON.stringify({ ...read(), [new URL(serverUrl).origin]: token }, null, 2) + "\n", { mode: 0o600 });
}

/** Headers for a request to `url`: the bearer token saved for its server, if any. */
export function authHeaders(url: string): Record<string, string> {
  const token = read()[new URL(url).origin];
  return token ? { Authorization: `Bearer ${token}` } : {};
}
