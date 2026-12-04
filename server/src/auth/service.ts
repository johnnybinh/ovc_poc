import { randomBytes, timingSafeEqual } from "node:crypto";
import { MongoServerError, ObjectId, type Db } from "mongodb";
import { sha256 } from "../../../client/src/core/hash.ts";
import {
  collections,
  ensureIndexes,
  isPerm,
  isRole,
  ROLE_RANK,
  type Collections,
  type Perm,
  type RepoDoc,
  type Role,
  type TokenDoc,
  type TokenScope,
  type UserDoc,
} from "./model.ts";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const unauthorized = () => new HttpError(401, "authentication required");
/** Not a member (or a token not scoped to it) looks the same as a missing repo: no existence leak. */
const repoNotFound = (owner: string, name: string) => new HttpError(404, `repository not found: ${owner}/${name}`);

export const SESSION_DAYS = 14;
/** Failed logins before a lockout: per username, and (looser, since NAT/proxies share IPs) per IP. */
const MAX_FAILED_PER_USER = 10;
const MAX_FAILED_PER_IP = 50;
const LOCKOUT_MS = 15 * 60 * 1000;
const TOKEN_PREFIX = "ovc_pat_";

/** Usernames double as the first URL segment, so routes and web pages are reserved. */
const RESERVED = new Set([
  "api", "auth", "tokens", "repos", "healthz", "settings", "login", "logout", "signup", "new",
  "admin", "static", "_next", "favicon.ico", "robots.txt",
]);
const USERNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
export const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type Principal = {
  user: UserDoc;
  via: "session" | "token";
  /** set when `via` is "token" */
  token?: TokenDoc;
};

export type PublicUser = { id: string; username: string; email: string; createdAt: Date };
export const publicUser = (u: UserDoc): PublicUser => ({
  id: u._id.toHexString(),
  username: u.username,
  email: u.email,
  createdAt: u.createdAt,
});

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function base62(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let s = "";
  while (n > 0n) {
    s = BASE62[Number(n % 62n)] + s;
    n /= 62n;
  }
  return s.padStart(43, "0");
}

const safeEqual = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** A fixed argon2 hash, verified against when the user doesn't exist so timing doesn't reveal it. */
let dummyHash: Promise<string> | undefined;

export type AuthOptions = {
  /** "open": anyone can sign up; "closed": only accounts created by an admin (via createUser). */
  signup?: "open" | "closed";
  /**
   * When set, `Authorization: Session …` is accepted only with `X-OVC-Proxy-Secret: <this>`,
   * so a stolen cookie value is useless against the api host directly; only the web can use it.
   */
  proxySecret?: string;
};

export class Auth {
  readonly c: Collections;
  constructor(
    db: Db,
    readonly opts: AuthOptions = {},
  ) {
    this.c = collections(db);
  }

  static async create(db: Db, opts: AuthOptions = {}) {
    await ensureIndexes(db);
    return new Auth(db, opts);
  }

  // ------------------------------------------------------------ accounts

  /** Creates an account regardless of the signup setting (admin tools, tests). */
  async createUser(input: { username?: unknown; email?: unknown; password?: unknown }): Promise<UserDoc> {
    const username = String(input.username ?? "").trim().toLowerCase();
    const email = String(input.email ?? "").trim().toLowerCase();
    const password = String(input.password ?? "");
    if (!USERNAME_RE.test(username) || RESERVED.has(username)) {
      throw new HttpError(400, "username: 1-39 lowercase letters, digits or '-', not starting or ending with '-'");
    }
    if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, "invalid email");
    if (password.length < 8 || password.length > 256) throw new HttpError(400, "password must be 8-256 characters");
    const user: UserDoc = {
      _id: new ObjectId(),
      username,
      email,
      passwordHash: await Bun.password.hash(password, { algorithm: "argon2id" }),
      createdAt: new Date(),
    };
    try {
      await this.c.users.insertOne(user);
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000) throw new HttpError(409, "username or email already taken");
      throw e;
    }
    return user;
  }

  async signup(input: { username?: unknown; email?: unknown; password?: unknown }) {
    if (this.opts.signup !== "open") throw new HttpError(403, "sign-up is closed; ask an administrator for an account");
    return this.createUser(input);
  }

  /** Checks the password and starts a session. Locks a username or IP out after repeated failures. */
  async login(input: { username?: unknown; password?: unknown }, ip: string) {
    const login = String(input.username ?? "").trim().toLowerCase();
    const password = String(input.password ?? "");
    const keys = [`u:${login}`, `ip:${ip}`];
    const now = new Date();
    const blocked = await this.c.attempts.findOne({
      resetAt: { $gt: now },
      $or: [
        { _id: keys[0]!, count: { $gte: MAX_FAILED_PER_USER } },
        { _id: keys[1]!, count: { $gte: MAX_FAILED_PER_IP } },
      ],
    });
    if (blocked) throw new HttpError(429, "too many failed logins; try again later");

    const user = await this.c.users.findOne(login.includes("@") ? { email: login } : { username: login });
    dummyHash ??= Bun.password.hash("not-a-real-password", { algorithm: "argon2id" });
    const ok = await Bun.password.verify(password, user?.passwordHash ?? (await dummyHash));
    if (!user || !ok) {
      for (const _id of keys) {
        await this.c.attempts.updateOne(
          { _id },
          [{ $set: {
            count: { $cond: [{ $gt: ["$resetAt", now] }, { $add: ["$count", 1] }, 1] },
            resetAt: { $cond: [{ $gt: ["$resetAt", now] }, "$resetAt", new Date(now.getTime() + LOCKOUT_MS)] },
          } }],
          { upsert: true },
        );
      }
      throw new HttpError(401, "wrong username or password");
    }
    await this.c.attempts.deleteOne({ _id: `u:${login}` });
    return { user, session: await this.startSession(user) };
  }

  async startSession(user: UserDoc) {
    const sid = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000);
    await this.c.sessions.insertOne({ _id: sha256(sid), userId: user._id, expiresAt, createdAt: new Date() });
    return { sid, expiresAt };
  }

  async logout(req: Request) {
    const sid = this.sessionId(req);
    if (sid) await this.c.sessions.deleteOne({ _id: sha256(sid) });
  }

  private sessionId(req: Request): string | null {
    const m = /^Session\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
    if (!m) return null;
    if (this.opts.proxySecret && !safeEqual(req.headers.get("x-ovc-proxy-secret") ?? "", this.opts.proxySecret)) {
      return null;
    }
    return m[1]!;
  }

  /** Who sent the request: a web session (via the Next.js proxy) or a personal access token. */
  async authenticate(req: Request): Promise<Principal | null> {
    const header = req.headers.get("authorization") ?? "";
    const now = new Date();
    const sid = this.sessionId(req);
    if (sid) {
      const s = await this.c.sessions.findOne({ _id: sha256(sid), expiresAt: { $gt: now } });
      const user = s && (await this.c.users.findOne({ _id: s.userId }));
      return user ? { user, via: "session" } : null;
    }
    const m = /^(?:Bearer|token)\s+(\S+)$/i.exec(header);
    if (m && m[1]!.startsWith(TOKEN_PREFIX)) {
      const token = await this.c.tokens.findOne({ _id: sha256(m[1]!) });
      if (!token || (token.expiresAt && token.expiresAt <= now)) return null;
      const user = await this.c.users.findOne({ _id: token.userId });
      if (!user) return null;
      // at most one write a minute per token
      if (!token.lastUsedAt || now.getTime() - token.lastUsedAt.getTime() > 60_000) {
        await this.c.tokens.updateOne({ _id: token._id }, { $set: { lastUsedAt: now } });
      }
      return { user, via: "token", token };
    }
    return null;
  }

  requireSession(p: Principal | null): Principal {
    if (!p) throw unauthorized();
    if (p.via !== "session") throw new HttpError(403, "this action needs a web session, not an access token");
    return p;
  }

  // ------------------------------------------------------------ access tokens

  /** Creates a token limited to `scopes`; the token string is returned once and never stored. */
  async createToken(p: Principal, input: { name?: unknown; expiresInDays?: unknown; scopes?: unknown }) {
    this.requireSession(p);
    const name = String(input.name ?? "").trim();
    if (!name || name.length > 100) throw new HttpError(400, "name: 1-100 characters");
    const days = input.expiresInDays;
    if (days !== null && days !== undefined && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 366)) {
      throw new HttpError(400, "expiresInDays: an integer 1-366, or null for no expiry");
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0 || input.scopes.length > 100) {
      throw new HttpError(400, 'scopes: 1-100 entries of { repo: "owner/name" | "*", perm: "read" | "write" }');
    }
    const scopes: TokenScope[] = [];
    for (const s of input.scopes as { repo?: unknown; perm?: unknown }[]) {
      if (!isPerm(s?.perm)) throw new HttpError(400, `scope perm must be "read" or "write"`);
      if (s.repo === "*") {
        scopes.push({ repo: "*", perm: s.perm });
        continue;
      }
      const [owner, repoName] = String(s.repo ?? "").split("/");
      const repo = owner && repoName ? await this.findRepo(owner, repoName) : null;
      if (!repo || !(await this.roleOf(p.user._id, repo._id))) throw new HttpError(400, `no such repository: ${s.repo}`);
      scopes.push({ repo: repo._id.toHexString(), perm: s.perm });
    }
    const token = TOKEN_PREFIX + base62(randomBytes(32));
    const doc: TokenDoc = {
      _id: sha256(token),
      id: randomBytes(9).toString("base64url"),
      userId: p.user._id,
      name,
      hint: token.slice(0, TOKEN_PREFIX.length + 4),
      scopes,
      expiresAt: typeof days === "number" ? new Date(Date.now() + days * 86400_000) : null,
      lastUsedAt: null,
      createdAt: new Date(),
    };
    await this.c.tokens.insertOne(doc);
    return { token, ...(await this.describeTokens([doc]))[0]! };
  }

  async listTokens(p: Principal) {
    this.requireSession(p);
    const docs = await this.c.tokens.find({ userId: p.user._id }).sort({ createdAt: -1 }).toArray();
    return this.describeTokens(docs);
  }

  async revokeToken(p: Principal, id: string) {
    this.requireSession(p);
    const res = await this.c.tokens.deleteOne({ id, userId: p.user._id });
    if (res.deletedCount !== 1) throw new HttpError(404, "token not found");
  }

  /** Public view of tokens, with repository ids turned back into `owner/name`. */
  private async describeTokens(docs: TokenDoc[]) {
    const ids = [...new Set(docs.flatMap((d) => d.scopes.map((s) => s.repo)).filter((r) => r !== "*"))];
    const repos = await this.c.repos.find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }).toArray();
    const names = new Map(repos.map((r) => [r._id.toHexString(), `${r.owner}/${r.name}`]));
    return docs.map((d) => ({
      id: d.id,
      name: d.name,
      hint: d.hint,
      scopes: d.scopes.map((s) => ({ repo: s.repo === "*" ? "*" : (names.get(s.repo) ?? "(deleted)"), perm: s.perm })),
      expiresAt: d.expiresAt,
      lastUsedAt: d.lastUsedAt,
      createdAt: d.createdAt,
    }));
  }

  // ------------------------------------------------------------ repositories and members

  findRepo(owner: string, name: string) {
    return this.c.repos.findOne({ owner: owner.toLowerCase(), nameKey: name.toLowerCase() });
  }

  async roleOf(userId: ObjectId, repoId: ObjectId): Promise<Role | null> {
    return (await this.c.members.findOne({ _id: { repo: repoId, user: userId } }))?.role ?? null;
  }

  /**
   * What `p` may do on `repo`: the user's role, capped by the token's scope for that repository.
   * Null when the user is not a member or the token does not cover the repository.
   */
  async effectiveRole(p: Principal, repo: RepoDoc): Promise<Role | null> {
    const role = await this.roleOf(p.user._id, repo._id);
    if (!role || p.via === "session") return role;
    const id = repo._id.toHexString();
    const scope = p.token!.scopes.find((s) => s.repo === id) ?? p.token!.scopes.find((s) => s.repo === "*");
    if (!scope) return null;
    return ROLE_RANK[scope.perm] < ROLE_RANK[role] ? scope.perm : role === "owner" ? "write" : role;
  }

  /** Resolves `owner/name` for `p` needing `need`: 401 anonymous, 404 no access, 403 too little access. */
  async authorize(p: Principal | null, owner: string, name: string, need: Role) {
    if (!p) throw unauthorized();
    const repo = await this.findRepo(owner, name);
    const role = repo && (await this.effectiveRole(p, repo));
    if (!repo || !role) throw repoNotFound(owner, name);
    if (ROLE_RANK[role] < ROLE_RANK[need]) throw new HttpError(403, `${need} access required (you have ${role})`);
    return { repo, role };
  }

  async createRepo(p: Principal, input: { name?: unknown }) {
    this.requireSession(p);
    const name = String(input.name ?? "").trim();
    if (!REPO_NAME_RE.test(name) || name === "." || name === "..") {
      throw new HttpError(400, "name: up to 100 letters, digits, '.', '_' or '-', starting with a letter or digit");
    }
    const repo: RepoDoc = {
      _id: new ObjectId(),
      owner: p.user.username,
      name,
      nameKey: name.toLowerCase(),
      defaultBranch: "main",
      createdAt: new Date(),
    };
    try {
      await this.c.repos.insertOne(repo);
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000) throw new HttpError(409, `${p.user.username}/${name} already exists`);
      throw e;
    }
    await this.c.members.insertOne({ _id: { repo: repo._id, user: p.user._id }, role: "owner", addedAt: new Date() });
    return { ...this.describeRepo(repo), role: "owner" as Role };
  }

  /**
   * Deletes `owner/name` and its memberships, and drops it from token scopes. Owners only, from a
   * web session. Returns the repository id, which keys its stored objects, so the caller can purge them.
   */
  async deleteRepo(p: Principal | null, owner: string, name: string): Promise<string> {
    const { repo } = await this.authorize(p, owner, name, "owner");
    this.requireSession(p);
    const id = repo._id.toHexString();
    await this.c.repos.deleteOne({ _id: repo._id });
    await Promise.all([
      this.c.members.deleteMany({ "_id.repo": repo._id }),
      this.c.tokens.updateMany({ "scopes.repo": id }, { $pull: { scopes: { repo: id } } }),
    ]);
    return id;
  }

  describeRepo(r: RepoDoc) {
    return { id: r._id.toHexString(), owner: r.owner, name: r.name, fullName: `${r.owner}/${r.name}`, defaultBranch: r.defaultBranch, createdAt: r.createdAt };
  }

  /** Repositories `p` can see, with the effective role on each. */
  async listRepos(p: Principal | null) {
    if (!p) throw unauthorized();
    const members = await this.c.members.find({ "_id.user": p.user._id }).toArray();
    const repos = await this.c.repos.find({ _id: { $in: members.map((m) => m._id.repo) } }).sort({ owner: 1, nameKey: 1 }).toArray();
    const out = [];
    for (const r of repos) {
      const role = await this.effectiveRole(p, r);
      if (role) out.push({ ...this.describeRepo(r), role });
    }
    return out;
  }

  async listMembers(p: Principal | null, owner: string, name: string) {
    const { repo } = await this.authorize(p, owner, name, "read");
    const members = await this.c.members.find({ "_id.repo": repo._id }).toArray();
    const users = await this.c.users.find({ _id: { $in: members.map((m) => m._id.user) } }).toArray();
    const byId = new Map(users.map((u) => [u._id.toHexString(), u.username]));
    return members
      .map((m) => ({ username: byId.get(m._id.user.toHexString()) ?? "(deleted)", role: m.role, addedAt: m.addedAt }))
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  /** Adds a member or changes their role. Owners only, from a web session. */
  async setMember(p: Principal | null, owner: string, name: string, input: { username?: unknown; role?: unknown }) {
    const { repo } = await this.authorize(p, owner, name, "owner");
    this.requireSession(p);
    if (!isRole(input.role)) throw new HttpError(400, 'role must be "read", "write" or "owner"');
    const user = await this.c.users.findOne({ username: String(input.username ?? "").trim().toLowerCase() });
    if (!user) throw new HttpError(404, `no such user: ${input.username}`);
    const current = await this.roleOf(user._id, repo._id);
    if (current === "owner" && input.role !== "owner") await this.assertAnotherOwner(repo._id, user._id);
    await this.c.members.updateOne(
      { _id: { repo: repo._id, user: user._id } },
      { $set: { role: input.role }, $setOnInsert: { addedAt: new Date() } },
      { upsert: true },
    );
    return { username: user.username, role: input.role };
  }

  async removeMember(p: Principal | null, owner: string, name: string, username: string) {
    const { repo } = await this.authorize(p, owner, name, "owner");
    this.requireSession(p);
    const user = await this.c.users.findOne({ username: username.toLowerCase() });
    const role = user && (await this.roleOf(user._id, repo._id));
    if (!user || !role) throw new HttpError(404, `${username} is not a member`);
    if (role === "owner") await this.assertAnotherOwner(repo._id, user._id);
    await this.c.members.deleteOne({ _id: { repo: repo._id, user: user._id } });
  }

  private async assertAnotherOwner(repoId: ObjectId, exceptUser: ObjectId) {
    const others = await this.c.members.countDocuments({ "_id.repo": repoId, role: "owner", "_id.user": { $ne: exceptUser } });
    if (others === 0) throw new HttpError(400, "a repository needs at least one owner");
  }
}

/** Client address as Cloudflare / the ingress report it. */
export function clientIp(req: Request, server?: { requestIP(r: Request): { address: string } | null }): string {
  return (
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    server?.requestIP(req)?.address ??
    "unknown"
  );
}
