import { createHash, randomBytes } from "node:crypto";
import { MongoClient, MongoServerError, ObjectId, type Db } from "mongodb";

/** What a member may do in a repo. Each role includes the ones before it. */
export type Role = "read" | "write" | "admin";
const RANK: Record<Role, number> = { read: 1, write: 2, admin: 3 };
export const allows = (role: Role, need: Role) => RANK[role] >= RANK[need];

export type User = { _id: ObjectId; name: string; createdAt: Date };
export type Repo = { _id: ObjectId; owner: string; name: string; createdAt: Date };
type Token = { _id: ObjectId; userId: ObjectId; hash: string; createdAt: Date; lastUsedAt?: Date };
type Member = { repoId: ObjectId; userId: ObjectId; role: Role };
type Ref = { repoId: ObjectId; branch: string; commit: string; updatedBy: ObjectId; updatedAt: Date };
type PushLog = { repoId: ObjectId; branch: string; from: string | null; to: string; userId: ObjectId; at: Date };

// only the hash is stored, so a leaked database doesn't leak working tokens
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const checkName = (kind: string, s: string) => {
  if (!NAME.test(s)) throw new Error(`invalid ${kind} name: ${s}`);
};

export class Store {
  private constructor(
    readonly client: MongoClient,
    private readonly db: Db,
  ) {}

  static async connect(uri: string): Promise<Store> {
    const client = await new MongoClient(uri).connect();
    const store = new Store(client, client.db());
    await store.ensureIndexes();
    return store;
  }

  private get users() { return this.db.collection<User>("users"); }
  private get tokens() { return this.db.collection<Token>("tokens"); }
  private get repos() { return this.db.collection<Repo>("repos"); }
  private get members() { return this.db.collection<Member>("repo_members"); }
  private get refs() { return this.db.collection<Ref>("refs"); }
  private get pushes() { return this.db.collection<PushLog>("push_log"); }

  private async ensureIndexes() {
    await this.users.createIndex({ name: 1 }, { unique: true });
    await this.tokens.createIndex({ hash: 1 }, { unique: true });
    await this.repos.createIndex({ owner: 1, name: 1 }, { unique: true });
    await this.members.createIndex({ repoId: 1, userId: 1 }, { unique: true });
    await this.refs.createIndex({ repoId: 1, branch: 1 }, { unique: true });
    await this.pushes.createIndex({ repoId: 1, at: -1 });
  }

  /** Throws when MongoDB doesn't answer. */
  async ping() {
    await this.db.command({ ping: 1 });
  }

  close() {
    return this.client.close();
  }

  // ---------------------------------------------------------------- users and tokens

  async addUser(name: string): Promise<User> {
    checkName("user", name);
    const user = { _id: new ObjectId(), name, createdAt: new Date() };
    await this.users.insertOne(user);
    return user;
  }

  async findUser(name: string): Promise<User | null> {
    return this.users.findOne({ name });
  }

  /** Creates a token for `userId` and returns it. It's shown once; only its hash is kept. */
  async addToken(userId: ObjectId): Promise<string> {
    const token = `ovc_${randomBytes(32).toString("hex")}`;
    await this.tokens.insertOne({ _id: new ObjectId(), userId, hash: hashToken(token), createdAt: new Date() });
    return token;
  }

  async userForToken(token: string): Promise<User | null> {
    const t = await this.tokens.findOneAndUpdate({ hash: hashToken(token) }, { $set: { lastUsedAt: new Date() } });
    return t ? this.users.findOne({ _id: t.userId }) : null;
  }

  // ---------------------------------------------------------------- repos and access

  /** Creates `owner/name`, with the owner as its admin. */
  async addRepo(owner: User, name: string): Promise<Repo> {
    checkName("repo", name);
    const repo = { _id: new ObjectId(), owner: owner.name, name, createdAt: new Date() };
    await this.repos.insertOne(repo);
    await this.grant(repo._id, owner._id, "admin");
    return repo;
  }

  async findRepo(owner: string, name: string): Promise<Repo | null> {
    return this.repos.findOne({ owner, name });
  }

  async grant(repoId: ObjectId, userId: ObjectId, role: Role) {
    await this.members.updateOne({ repoId, userId }, { $set: { role } }, { upsert: true });
  }

  /** The repo and `userId`'s role in it, or null when it doesn't exist or they aren't a member. */
  async access(owner: string, name: string, userId: ObjectId): Promise<{ repo: Repo; role: Role } | null> {
    const repo = await this.findRepo(owner, name);
    if (!repo) return null;
    const m = await this.members.findOne({ repoId: repo._id, userId });
    return m ? { repo, role: m.role } : null;
  }

  // ---------------------------------------------------------------- refs

  async getRef(repoId: ObjectId, branch: string): Promise<string | null> {
    return (await this.refs.findOne({ repoId, branch }))?.commit ?? null;
  }

  /**
   * Moves `branch` from `expected` to `commit` in one atomic step, so two pushes at the same
   * instant can't both win. Returns false when the branch no longer points at `expected`.
   */
  async casRef(repoId: ObjectId, branch: string, expected: string | null, commit: string, userId: ObjectId) {
    const set = { $set: { commit, updatedBy: userId, updatedAt: new Date() } };
    try {
      // expected null: the branch must not exist yet; the unique index turns a lost race into an error
      const res = expected === null
        ? await this.refs.updateOne({ repoId, branch, commit: { $exists: false } }, set, { upsert: true })
        : await this.refs.updateOne({ repoId, branch, commit: expected }, set);
      if (res.matchedCount + res.upsertedCount === 0) return false;
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000) return false;
      throw e;
    }
    await this.pushes.insertOne({ repoId, branch, from: expected, to: commit, userId, at: new Date() });
    return true;
  }
}
