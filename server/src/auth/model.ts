import type { Db, ObjectId } from "mongodb";

export type Role = "read" | "write" | "owner";
export type Perm = "read" | "write";
export const ROLE_RANK: Record<Role, number> = { read: 1, write: 2, owner: 3 };
export const isRole = (x: unknown): x is Role => x === "read" || x === "write" || x === "owner";
export const isPerm = (x: unknown): x is Perm => x === "read" || x === "write";

export type UserDoc = {
  _id: ObjectId;
  /** lowercase; also the owner segment of repo URLs */
  username: string;
  email: string;
  passwordHash: string;
  createdAt: Date;
};

/** `_id` is sha256 of the session id the web keeps in its cookie; the id itself is never stored. */
export type SessionDoc = { _id: string; userId: ObjectId; expiresAt: Date; createdAt: Date };

/** `repo` is a repository id, or "*" for every repository the user can access. */
export type TokenScope = { repo: string; perm: Perm };

/** `_id` is sha256 of the token; `id` is the public handle used to list and revoke it. */
export type TokenDoc = {
  _id: string;
  id: string;
  userId: ObjectId;
  name: string;
  /** first characters of the token, shown so users can tell tokens apart */
  hint: string;
  scopes: TokenScope[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
};

export type RepoDoc = {
  _id: ObjectId;
  /** owner's username */
  owner: string;
  name: string;
  /** lowercase name, unique per owner */
  nameKey: string;
  defaultBranch: string;
  createdAt: Date;
};

export type MemberDoc = { _id: { repo: ObjectId; user: ObjectId }; role: Role; addedAt: Date };

/** Failed logins per key (`u:<username>` or `ip:<address>`), expiring at `resetAt`. */
export type AttemptDoc = { _id: string; count: number; resetAt: Date };

export const collections = (db: Db) => ({
  users: db.collection<UserDoc>("users"),
  sessions: db.collection<SessionDoc>("sessions"),
  tokens: db.collection<TokenDoc>("tokens"),
  repos: db.collection<RepoDoc>("repos"),
  members: db.collection<MemberDoc>("members"),
  attempts: db.collection<AttemptDoc>("login_attempts"),
});
export type Collections = ReturnType<typeof collections>;

export async function ensureIndexes(db: Db) {
  const c = collections(db);
  await Promise.all([
    c.users.createIndex({ username: 1 }, { unique: true }),
    c.users.createIndex({ email: 1 }, { unique: true }),
    c.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    c.tokens.createIndex({ id: 1 }, { unique: true }),
    c.tokens.createIndex({ userId: 1 }),
    c.tokens.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    c.repos.createIndex({ owner: 1, nameKey: 1 }, { unique: true }),
    c.members.createIndex({ "_id.user": 1 }),
    c.attempts.createIndex({ resetAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
}
