// In-memory stand-in for `ovc api`, enabled with OVC_API_MOCK=1. It answers the same routes with
// the same JSON shapes and error statuses as server/src (auth/routes.ts, index.ts), so every page
// and form can be tried without the API. State lives in this Node process and resets on restart.
//
// Seed accounts: demo / demo1234 (owns demo/demo, demo/website; write on alice/shared),
//                alice / alice1234, bob / bob12345.
// With OVC_PROXY_SECRET set, sessions need the matching X-OVC-Proxy-Secret header, as in the API.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AccessToken,
  CommitsReply,
  RefsReply,
  DiffReply,
  DiffStatus,
  FileChange,
  Member,
  Perm,
  Repo,
  Role,
  TokenScope,
  TreeReply,
  User,
  WireCommit,
  WireFileDiff,
  WireTreeNode,
} from "./types";

// ------------------------------------------------------------------ state

interface MockUser extends User {
  password: string;
}
interface FileEntry {
  hash: string;
  mode: number;
}
interface MockRepo {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  createdAt: string;
  members: Map<string, { role: Role; addedAt: string }>;
  refs: Map<string, string>;
  commits: Map<string, WireCommit>;
  /** treeHash → flat map of file path → entry. */
  snapshots: Map<string, Map<string, FileEntry>>;
}
interface MockToken extends AccessToken {
  userId: string;
  secretHash: string;
}

interface State {
  users: Map<string, MockUser>; // by username
  sessions: Map<string, { userId: string; expiresAt: number }>; // by sha256(sid)
  tokens: Map<string, MockToken>; // by id
  repos: Map<string, MockRepo>; // by "owner/name" lowercased
  blobs: Map<string, string>;
}

const g = globalThis as unknown as { __ovcMock?: State };
const state = (): State => (g.__ovcMock ??= seed());

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();
const oid = () => randomBytes(12).toString("hex");
const repoKey = (owner: string, name: string) => `${owner}/${name}`.toLowerCase();

// ------------------------------------------------------------------ history

function putBlob(s: State, text: string): string {
  const h = sha("blob\0" + text);
  s.blobs.set(h, text);
  return h;
}

/** Recursive tree with content hashes, built from a flat path map. */
function buildTree(files: Map<string, FileEntry>, s: State): WireTreeNode {
  type Dir = { dirs: Map<string, Dir>; blobs: WireTreeNode[] };
  const root: Dir = { dirs: new Map(), blobs: [] };
  for (const [path, e] of files) {
    const parts = path.split("/");
    let d = root;
    for (const p of parts.slice(0, -1)) {
      if (!d.dirs.has(p)) d.dirs.set(p, { dirs: new Map(), blobs: [] });
      d = d.dirs.get(p)!;
    }
    d.blobs.push({ name: parts.at(-1)!, type: "blob", hash: e.hash, size: Buffer.byteLength(s.blobs.get(e.hash) ?? "") });
  }
  const assemble = (name: string, d: Dir): WireTreeNode => {
    const children = [...[...d.dirs].map(([n, sub]) => assemble(n, sub)), ...d.blobs].sort((a, b) => a.name.localeCompare(b.name));
    return { name, type: "tree", hash: sha(children.map((c) => `${c.type} ${c.name} ${c.hash}`).join("\n")), children };
  };
  return assemble("/", root);
}

interface CommitOpts {
  branch: string;
  author: { name: string; email: string };
  message: string;
  date: number;
  /** path → new content, or null to delete. */
  files?: Record<string, string | null>;
  /** [oldPath, newPath] pairs; content kept. */
  renames?: [string, string][];
  /** Store as an old v1 commit (fileChanges null). */
  v1?: boolean;
}

function commit(s: State, repo: MockRepo, o: CommitOpts): string {
  const parentHash = repo.refs.get(o.branch) ?? null;
  const parent = parentHash ? repo.commits.get(parentHash)! : null;
  const files = new Map(parent ? repo.snapshots.get(parent.treeHash)! : []);
  const changes: FileChange[] = [];

  for (const [from, to] of o.renames ?? []) {
    const e = files.get(from)!;
    files.delete(from);
    files.set(to, e);
    changes.push({ path: to, oldPath: from, status: "R", oldHash: e.hash, newHash: e.hash, mode: e.mode });
  }
  for (const [path, text] of Object.entries(o.files ?? {})) {
    const old = files.get(path);
    if (text === null) {
      files.delete(path);
      changes.push({ path, status: "D", oldHash: old!.hash, newHash: null, mode: null });
      continue;
    }
    const hash = putBlob(s, text);
    const mode = path.endsWith(".sh") ? 0o100755 : 0o100644;
    files.set(path, { hash, mode });
    changes.push({ path, status: old ? "M" : "A", oldHash: old?.hash ?? null, newHash: hash, mode });
  }

  const treeHash = buildTree(files, s).hash;
  repo.snapshots.set(treeHash, files);
  const body: Omit<WireCommit, "hash"> = {
    type: "changeset",
    version: 2,
    treeHash,
    parents: parentHash ? [parentHash] : [],
    author: o.author,
    authorDate: o.date,
    committer: o.author,
    commitDate: o.date,
    message: o.message,
    fileChanges: o.v1 ? null : changes.sort((a, b) => a.path.localeCompare(b.path)),
  };
  const hash = sha(JSON.stringify(body));
  repo.commits.set(hash, { hash, ...body });
  repo.refs.set(o.branch, hash);
  return hash;
}

/** Line diff by longest common subsequence; fine for the small fixture files. */
function lineDiff(a: string, b: string): WireFileDiff["hunks"] {
  const lines = (t: string) => (t ? t.replace(/\n$/, "").split("\n") : []);
  const x = lines(a);
  const y = lines(b);
  const n = x.length;
  const m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: WireFileDiff["hunks"] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) (out.push({ type: "same", text: x[i] }), i++, j++);
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ type: "del", text: x[i++] });
    else out.push({ type: "add", text: y[j++] });
  }
  while (i < n) out.push({ type: "del", text: x[i++] });
  while (j < m) out.push({ type: "add", text: y[j++] });
  return out;
}

function resolveRev(repo: MockRepo, rev: string): WireCommit | null {
  const head = repo.refs.get(rev === "HEAD" ? repo.defaultBranch : rev);
  if (head) return repo.commits.get(head) ?? null;
  if (rev.length >= 4) for (const [h, c] of repo.commits) if (h.startsWith(rev)) return c;
  return null;
}

// ------------------------------------------------------------------ seed data

function newRepo(s: State, owner: string, name: string, at: string): MockRepo {
  const repo: MockRepo = {
    id: oid(),
    owner,
    name,
    defaultBranch: "main",
    createdAt: at,
    members: new Map([[owner, { role: "owner", addedAt: at }]]),
    refs: new Map(),
    commits: new Map(),
    snapshots: new Map(),
  };
  s.repos.set(repoKey(owner, name), repo);
  return repo;
}

function seed(): State {
  const s: State = { users: new Map(), sessions: new Map(), tokens: new Map(), repos: new Map(), blobs: new Map() };
  const at = new Date(Date.UTC(2026, 9, 20)).toISOString();
  for (const [username, password] of [
    ["demo", "demo1234"],
    ["alice", "alice1234"],
    ["bob", "bob12345"],
  ])
    s.users.set(username, { id: oid(), username, email: `${username}@example.com`, createdAt: at, password });

  const demo = { name: "Demo User", email: "demo@example.com" };
  const alice = { name: "Alice", email: "alice@example.com" };
  const day = (d: number, h = 10) => Date.UTC(2026, 10, d, h, 15);
  const isoDay = (d: number) => new Date(day(d)).toISOString();

  const r = newRepo(s, "demo", "demo", isoDay(1));
  commit(s, r, {
    branch: "main",
    author: { name: "Demo User", email: "" },
    date: day(1),
    message: "Initial import",
    v1: true,
    files: {
      "README.md": "# demo\n\nA sample ovc repository.\n\nRun `bun install` then `bun start`.\n",
      "package.json": '{\n  "name": "demo",\n  "version": "0.1.0",\n  "scripts": { "start": "bun src/index.ts" }\n}\n',
      "src/index.ts": 'import { greet } from "./greet";\n\nconsole.log(greet("world"));\n',
      "src/greet.ts": "export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n",
      "GUIDE.md": "# Guide\n\nHow to use the demo.\n",
    },
  });
  commit(s, r, {
    branch: "main",
    author: alice,
    date: day(3, 14),
    message: "Add shouting greeting and a build script\n\nThe build script bundles src/ into dist/.",
    files: {
      "src/greet.ts":
        'export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n\nexport function shout(name: string) {\n  return greet(name).toUpperCase() + "!";\n}\n',
      "src/index.ts": 'import { greet, shout } from "./greet";\n\nconsole.log(greet("world"));\nconsole.log(shout("ovc"));\n',
      "scripts/build.sh": "#!/bin/sh\nset -e\nbun build src/index.ts --outdir dist\n",
    },
  });
  commit(s, r, {
    branch: "main",
    author: demo,
    date: day(5, 9),
    message: "Move the guide into docs/ and add a logo",
    renames: [["GUIDE.md", "docs/guide.md"]],
    files: { "assets/logo.png": "\x89PNG\r\n\x1a\n\0\0\0\rIHDR binary fixture" },
  });
  commit(s, r, {
    branch: "main",
    author: demo,
    date: day(8, 16),
    message: "Drop the build script; bun runs TypeScript directly",
    files: {
      "scripts/build.sh": null,
      "README.md": "# demo\n\nA sample ovc repository.\n\nRun `bun install` then `bun start`.\nNo build step is needed.\n",
    },
  });
  r.refs.set("feature/i18n", r.refs.get("main")!);
  commit(s, r, {
    branch: "feature/i18n",
    author: alice,
    date: day(9, 11),
    message: "Greet in Vietnamese too",
    files: {
      "src/greet.ts":
        'export function greet(name: string, lang = "en") {\n  return lang === "vi" ? `Xin chào, ${name}` : `Hello, ${name}`;\n}\n\nexport function shout(name: string) {\n  return greet(name).toUpperCase() + "!";\n}\n',
    },
  });
  r.members.set("alice", { role: "write", addedAt: isoDay(2) });

  newRepo(s, "demo", "website", isoDay(10));

  const shared = newRepo(s, "alice", "shared", isoDay(4));
  commit(s, shared, { branch: "main", author: alice, date: day(4, 12), message: "Start notes", files: { "notes.md": "# Notes\n\n- try ovc\n" } });
  shared.members.set("demo", { role: "write", addedAt: isoDay(4) });
  shared.members.set("bob", { role: "read", addedAt: isoDay(6) });

  newRepo(s, "alice", "private", isoDay(4));
  return s;
}

// ------------------------------------------------------------------ helpers

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function sessionId(req: Request): string | null {
  const m = /^Session\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const secret = process.env.OVC_PROXY_SECRET;
  if (secret && !safeEqual(req.headers.get("x-ovc-proxy-secret") ?? "", secret)) return null;
  return m[1];
}

function principal(req: Request): MockUser | null {
  const sid = sessionId(req);
  const sess = sid ? state().sessions.get(sha(sid)) : undefined;
  if (!sess || sess.expiresAt < Date.now()) return null;
  return [...state().users.values()].find((u) => u.id === sess.userId) ?? null;
}

function requireUser(req: Request): MockUser {
  const u = principal(req);
  if (!u) throw new HttpError(401, "authentication required");
  return u;
}

function startSession(u: MockUser) {
  const sid = randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + 14 * 86400_000;
  state().sessions.set(sha(sid), { userId: u.id, expiresAt });
  return { sid, expiresAt: new Date(expiresAt).toISOString() };
}

const publicUser = ({ password: _p, ...u }: MockUser): User => u;

const describeRepo = (r: MockRepo) => ({
  id: r.id,
  owner: r.owner,
  name: r.name,
  fullName: `${r.owner}/${r.name}`,
  defaultBranch: r.defaultBranch,
  createdAt: r.createdAt,
});

const RANK: Record<Role, number> = { read: 1, write: 2, owner: 3 };

/** 401 anonymous, 404 no access, 403 too little access: as Auth.authorize in the API. */
function authorize(user: MockUser, owner: string, name: string, need: Role) {
  const repo = state().repos.get(repoKey(owner, name));
  const m = repo?.members.get(user.username);
  if (!repo || !m) throw new HttpError(404, `repository not found: ${owner}/${name}`);
  if (RANK[m.role] < RANK[need]) throw new HttpError(403, `${need} access required (you have ${m.role})`);
  return { repo, role: m.role };
}

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    if (b && typeof b === "object" && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, "expected a JSON object body");
}

const USER_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RESERVED = new Set([
  "api", "auth", "tokens", "repos", "healthz", "settings", "login", "logout", "signup", "new",
  "admin", "static", "_next", "favicon.ico", "robots.txt",
]);

function describeToken({ userId: _u, secretHash: _h, ...t }: MockToken): AccessToken {
  return t;
}

// ------------------------------------------------------------------ routes

export async function handleMock(req: Request): Promise<Response> {
  try {
    return await route(req);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    return json({ error: (e as Error).message }, 400);
  }
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const s = state();
  const key = `${req.method} /${parts.map((p, i) => (i === 0 || (parts[0] === "auth" && i === 1) || (parts[0] === "repos" && i === 3) ? p : ":")).join("/")}`;

  switch (key) {
    case "GET /healthz":
      return json({ ok: true, apiVersion: 2, store: "mock" });

    case "POST /auth/signup": {
      if (process.env.OVC_SIGNUP === "closed") throw new HttpError(403, "sign-up is closed; ask an administrator for an account");
      const b = await body(req);
      const username = String(b.username ?? "").trim().toLowerCase();
      const email = String(b.email ?? "").trim().toLowerCase();
      const password = String(b.password ?? "");
      if (!USER_RE.test(username) || RESERVED.has(username))
        throw new HttpError(400, "username: 1-39 lowercase letters, digits or '-', not starting or ending with '-'");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "invalid email");
      if (password.length < 8 || password.length > 256) throw new HttpError(400, "password must be 8-256 characters");
      if (s.users.has(username) || [...s.users.values()].some((u) => u.email === email))
        throw new HttpError(409, "username or email already taken");
      const u: MockUser = { id: oid(), username, email, createdAt: now(), password };
      s.users.set(username, u);
      return json({ user: publicUser(u), session: startSession(u) }, 201);
    }
    case "POST /auth/login": {
      const b = await body(req);
      const login = String(b.username ?? "").trim().toLowerCase();
      const u = s.users.get(login) ?? [...s.users.values()].find((x) => x.email === login);
      if (!u || u.password !== b.password) throw new HttpError(401, "wrong username or password");
      return json({ user: publicUser(u), session: startSession(u) });
    }
    case "POST /auth/logout": {
      const sid = sessionId(req);
      if (sid) s.sessions.delete(sha(sid));
      return json({ ok: true });
    }
    case "GET /auth/me":
      return json({ user: publicUser(requireUser(req)), via: "session" });

    case "GET /tokens": {
      const u = requireUser(req);
      const tokens = [...s.tokens.values()]
        .filter((t) => t.userId === u.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(describeToken);
      return json({ tokens });
    }
    case "POST /tokens": {
      const u = requireUser(req);
      const b = await body(req);
      const name = String(b.name ?? "").trim();
      if (!name || name.length > 100) throw new HttpError(400, "name: 1-100 characters");
      const days = b.expiresInDays;
      if (days !== null && days !== undefined && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 366))
        throw new HttpError(400, "expiresInDays: an integer 1-366, or null for no expiry");
      if (!Array.isArray(b.scopes) || b.scopes.length === 0 || b.scopes.length > 100)
        throw new HttpError(400, 'scopes: 1-100 entries of { repo: "owner/name" | "*", perm: "read" | "write" }');
      const scopes: TokenScope[] = [];
      for (const sc of b.scopes as { repo?: unknown; perm?: unknown }[]) {
        if (sc?.perm !== "read" && sc?.perm !== "write") throw new HttpError(400, `scope perm must be "read" or "write"`);
        if (sc.repo === "*") {
          scopes.push({ repo: "*", perm: sc.perm as Perm });
          continue;
        }
        const repo = s.repos.get(String(sc.repo ?? "").toLowerCase());
        if (!repo?.members.has(u.username)) throw new HttpError(400, `no such repository: ${sc.repo}`);
        scopes.push({ repo: `${repo.owner}/${repo.name}`, perm: sc.perm as Perm });
      }
      const secret = "ovc_pat_" + randomBytes(32).toString("base64url").replace(/[-_]/g, "x").slice(0, 43);
      const t: MockToken = {
        id: randomBytes(9).toString("base64url"),
        userId: u.id,
        secretHash: sha(secret),
        name,
        hint: secret.slice(0, 12),
        scopes,
        expiresAt: typeof days === "number" ? new Date(Date.now() + days * 86400_000).toISOString() : null,
        lastUsedAt: null,
        createdAt: now(),
      };
      s.tokens.set(t.id, t);
      return json({ token: secret, ...describeToken(t) }, 201);
    }
    case "DELETE /tokens/:": {
      const u = requireUser(req);
      const t = s.tokens.get(parts[1]);
      if (!t || t.userId !== u.id) throw new HttpError(404, "token not found");
      s.tokens.delete(t.id);
      return json({ ok: true });
    }

    case "GET /repos": {
      const u = requireUser(req);
      const repos: Repo[] = [...s.repos.values()]
        .filter((r) => r.members.has(u.username))
        .sort((a, b) => a.owner.localeCompare(b.owner) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
        .map((r) => ({ ...describeRepo(r), role: r.members.get(u.username)!.role }));
      return json({ repos });
    }
    case "POST /repos": {
      const u = requireUser(req);
      const name = String((await body(req)).name ?? "").trim();
      if (!REPO_NAME_RE.test(name) || name === "." || name === "..")
        throw new HttpError(400, "name: up to 100 letters, digits, '.', '_' or '-', starting with a letter or digit");
      if (s.repos.has(repoKey(u.username, name))) throw new HttpError(409, `${u.username}/${name} already exists`);
      return json({ ...describeRepo(newRepo(s, u.username, name, now())), role: "owner" }, 201);
    }
    case "GET /repos/:/:": {
      const { repo, role } = authorize(requireUser(req), parts[1], parts[2], "read");
      return json({ ...describeRepo(repo), role });
    }
    case "DELETE /repos/:/:": {
      const { repo } = authorize(requireUser(req), parts[1], parts[2], "owner");
      s.repos.delete(repoKey(repo.owner, repo.name));
      for (const t of s.tokens.values()) t.scopes = t.scopes.filter((sc) => sc.repo !== `${repo.owner}/${repo.name}`);
      return json({ ok: true });
    }
    case "GET /repos/:/:/members": {
      const { repo } = authorize(requireUser(req), parts[1], parts[2], "read");
      const members: Member[] = [...repo.members]
        .map(([username, m]) => ({ username, ...m }))
        .sort((a, b) => a.username.localeCompare(b.username));
      return json({ members });
    }
    case "POST /repos/:/:/members": {
      const { repo } = authorize(requireUser(req), parts[1], parts[2], "owner");
      const b = await body(req);
      const role = b.role as Role;
      if (!(role in RANK)) throw new HttpError(400, 'role must be "read", "write" or "owner"');
      const username = String(b.username ?? "").trim().toLowerCase();
      if (!s.users.has(username)) throw new HttpError(404, `no such user: ${b.username}`);
      const prev = repo.members.get(username);
      if (prev?.role === "owner" && role !== "owner") assertAnotherOwner(repo, username);
      repo.members.set(username, { role, addedAt: prev?.addedAt ?? now() });
      return json({ username, role });
    }
    case "DELETE /repos/:/:/members/:": {
      const { repo } = authorize(requireUser(req), parts[1], parts[2], "owner");
      const username = parts[4].toLowerCase();
      const m = repo.members.get(username);
      if (!m) throw new HttpError(404, `${parts[4]} is not a member`);
      if (m.role === "owner") assertAnotherOwner(repo, username);
      repo.members.delete(username);
      return json({ ok: true });
    }
  }

  // ---- /:owner/:repo/api/*  (GET only in the web)
  if (parts[2] === "api" && req.method === "GET") {
    const { repo } = authorize(requireUser(req), parts[0], parts[1], "read");
    const q = url.searchParams;
    const endpoint = parts.slice(3).join("/");

    if (endpoint === "refs") {
      const branches = [...repo.refs].map(([name, commit]) => ({ name, commit })).sort((a, b) => a.name.localeCompare(b.name));
      return json({ defaultBranch: repo.defaultBranch, branches } satisfies RefsReply);
    }

    if (endpoint === "commits") {
      const currentBranch = q.get("branch") || repo.defaultBranch;
      const head = repo.refs.get(currentBranch) ?? null;
      const limit = Math.min(Number(q.get("limit")) || 500, 5000);
      const branchesAt = new Map<string, string[]>();
      for (const [b, h] of repo.refs) branchesAt.set(h, [...(branchesAt.get(h) ?? []), b]);
      const commits: CommitsReply["commits"] = [];
      for (let h = head; h && commits.length < limit; h = repo.commits.get(h)?.parents[0] ?? null) {
        commits.push({ ...repo.commits.get(h)!, branches: branchesAt.get(h) ?? [], isHead: h === head });
      }
      return json({ commits, currentBranch } satisfies CommitsReply);
    }

    if (endpoint === "diff") {
      const rev = q.get("commit");
      if (!rev) throw new HttpError(400, "Missing commit parameter");
      const c = resolveRev(repo, rev);
      if (!c) throw new HttpError(404, `unknown revision: ${rev}`);
      const parent = c.parents[0] ? repo.commits.get(c.parents[0])! : null;
      const before = parent ? repo.snapshots.get(parent.treeHash)! : new Map<string, FileEntry>();
      const after = repo.snapshots.get(c.treeHash)!;
      // like the API's diffTrees: path by path, so a rename is a delete plus an add
      const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
      const files: WireFileDiff[] = [];
      for (const path of paths) {
        const a = before.get(path);
        const b = after.get(path);
        if (a?.hash === b?.hash) continue;
        const status: DiffStatus = !a ? "ADDED" : !b ? "DELETED" : "MODIFIED";
        const hunks = lineDiff(a ? s.blobs.get(a.hash)! : "", b ? s.blobs.get(b.hash)! : "");
        files.push({
          path,
          status,
          oldBlobHash: a?.hash ?? null,
          newBlobHash: b?.hash ?? null,
          additions: hunks.filter((h) => h.type === "add").length,
          deletions: hunks.filter((h) => h.type === "del").length,
          hunks,
        });
      }
      const sum = (k: "additions" | "deletions") => files.reduce((n, f) => n + f[k], 0);
      const { hash: _h, ...rest } = c;
      return json({
        commit: { hash: c.hash, ...rest },
        summary: { filesCount: files.length, additions: sum("additions"), deletions: sum("deletions") },
        files,
      } satisfies DiffReply);
    }

    if (endpoint === "tree") {
      const rev = q.get("rev");
      if (!rev) throw new HttpError(400, "rev is required");
      const c = resolveRev(repo, rev);
      if (!c) throw new HttpError(404, `unknown revision: ${rev}`);
      const parent = c.parents[0] ? repo.commits.get(c.parents[0])! : null;
      const tree = buildTree(repo.snapshots.get(c.treeHash)!, s);
      return json({ rootHash: tree.hash, baseTreeHash: parent?.treeHash ?? null, tree, summary: { modified: 0, added: 0, reused: 0 } } satisfies TreeReply);
    }

    if (parts[3] === "objects" && parts[4]) {
      const text = s.blobs.get(parts[4]);
      if (text === undefined) return new Response("Not Found", { status: 404 });
      return new Response(Buffer.from(text));
    }
  }

  return new Response("Not Found", { status: 404 });
}

function assertAnotherOwner(repo: MockRepo, except: string) {
  const others = [...repo.members].filter(([u, m]) => u !== except && m.role === "owner").length;
  if (others === 0) throw new HttpError(400, "a repository needs at least one owner");
}
