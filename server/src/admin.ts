/**
 * Manages hosted users and repos. Run on the server, next to MongoDB:
 *   bun src/admin.ts user add <name>              prints the user's first token
 *   bun src/admin.ts token add <user>             prints a new token
 *   bun src/admin.ts repo add <owner> <name>      the owner becomes its admin
 *   bun src/admin.ts grant <owner>/<repo> <user> <read|write|admin>
 */
import { Store, type Role } from "./db.ts";

const uri = process.env.MONGODB_URI;
if (!uri) throw new Error("MONGODB_URI is not set");
const store = await Store.connect(uri);

async function user(name: string | undefined) {
  const u = name && (await store.findUser(name));
  if (!u) throw new Error(`no such user: ${name}`);
  return u;
}

try {
  const [a, b, c, d] = process.argv.slice(2);
  if (a === "user" && b === "add" && c) {
    const u = await store.addUser(c);
    console.log(`user ${u.name} created\ntoken (shown once): ${await store.addToken(u._id)}`);
  } else if (a === "token" && b === "add") {
    console.log(`token (shown once): ${await store.addToken((await user(c))._id)}`);
  } else if (a === "repo" && b === "add" && d) {
    const r = await store.addRepo(await user(c), d);
    console.log(`repo ${r.owner}/${r.name} created`);
  } else if (a === "grant" && b && ["read", "write", "admin"].includes(d ?? "")) {
    const [owner, name] = b.split("/");
    const repo = owner && name ? await store.findRepo(owner, name) : null;
    if (!repo) throw new Error(`no such repo: ${b}`);
    await store.grant(repo._id, (await user(c))._id, d as Role);
    console.log(`${c} has ${d} access to ${b}`);
  } else {
    console.error("usage: admin.ts user add <name> | token add <user> | repo add <owner> <name> | grant <owner>/<repo> <user> <read|write|admin>");
    process.exitCode = 1;
  }
} finally {
  await store.close();
}
