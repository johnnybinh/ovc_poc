import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { OVC_DIR } from "./ipc.ts";

/**
 * Access tokens for ovc servers, one per server origin, in <state dir>/credentials.json (mode 600).
 * Plain node:fs so both the CLI (Bun) and the daemon (Node) use it; the daemon rereads the file
 * when it changes, so `ovc login` works for mounts that are already running.
 * OVC_TOKEN, when set, is used for every server instead.
 */
// A function, not a constant: ipc.ts reaches this module through an import cycle (ipc -> channels/windows ->
// storage -> here), and under Node OVC_DIR is not initialized yet while this module loads.
export const tokensPath = () => join(OVC_DIR, "credentials.json");

type Entry = { token: string; username?: string; savedAt: string };
type TokenFile = { version: 1; servers: Record<string, Entry> };

let cache: { mtimeMs: number; file: TokenFile } | undefined;

/** The key a URL's token is stored under: its origin (`https://host[:port]`). */
export const serverKey = (url: string) => new URL(url).origin;

function read(): TokenFile {
  if (!existsSync(tokensPath())) return { version: 1, servers: {} };
  const { mtimeMs } = statSync(tokensPath());
  if (cache?.mtimeMs !== mtimeMs) {
    try {
      cache = { mtimeMs, file: JSON.parse(readFileSync(tokensPath(), "utf8")) };
    } catch {
      cache = { mtimeMs, file: { version: 1, servers: {} } };
    }
  }
  return cache.file;
}

function write(file: TokenFile) {
  mkdirSync(dirname(tokensPath()), { recursive: true, mode: 0o700 });
  const tmp = `${tokensPath()}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, tokensPath());
  cache = undefined;
}

/** The account name saved by `ovc login` for `url`'s server, or null. */
export function usernameFor(url: string): string | null {
  try {
    return read().servers[serverKey(url)]?.username ?? null;
  } catch {
    return null;
  }
}

export function tokenFor(url: string): string | null {
  if (process.env.OVC_TOKEN) return process.env.OVC_TOKEN;
  try {
    return read().servers[serverKey(url)]?.token ?? null;
  } catch {
    return null;
  }
}

/** Headers that authenticate a request to `url`'s server; empty when no token is known. */
export function authHeaders(url: string): Record<string, string> {
  const token = tokenFor(url);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function saveToken(url: string, token: string, username?: string) {
  const file = read();
  file.servers[serverKey(url)] = { token, username, savedAt: new Date().toISOString() };
  write(file);
}

export function removeToken(url: string): boolean {
  const file = read();
  const key = serverKey(url);
  if (!file.servers[key]) return false;
  delete file.servers[key];
  write(file);
  return true;
}

/** Explains an HTTP failure from a server, pointing at `ovc login` when the token is the problem. */
export function httpFailure(what: string, url: string, status: number, detail?: string): Error {
  let msg = `${what}: HTTP ${status}${detail ? ` (${detail})` : ""}`;
  const login = `ovc login ${serverKey(url)}`;
  if (status === 401) {
    msg += tokenFor(url)
      ? `\nthe saved token for ${serverKey(url)} was rejected (expired or revoked); run: ${login}`
      : `\nnot logged in to ${serverKey(url)}; run: ${login}`;
  } else if (status === 404 && detail?.startsWith("repository not found")) {
    msg += "\ncheck the URL, and that your token covers this repository";
  } else if (status === 403) {
    msg += "\nyour token or role does not allow this";
  }
  return new Error(msg);
}
