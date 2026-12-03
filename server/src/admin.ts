/**
 * Admin tasks against the cloud database, for when sign-up is closed. Run inside an api pod:
 *
 *   kubectl -n <ns> exec -it deploy/ovc-api -- bun server/src/admin.ts create-user <username> <email>
 *
 * The password is read from stdin (a prompt when interactive), never from the command line.
 */
import { MongoClient } from "mongodb";
import { Auth } from "./auth/service.ts";

const [cmd, username, email] = process.argv.slice(2);
if (cmd !== "create-user" || !username || !email) {
  console.error("usage: bun server/src/admin.ts create-user <username> <email>   (password on stdin)");
  process.exit(2);
}
const url = process.env.MONGO_URL;
if (!url) {
  console.error("MONGO_URL is not set");
  process.exit(2);
}

if (process.stdin.isTTY) process.stdout.write("password: ");
let password = "";
for await (const line of console) {
  password = line;
  break;
}

const mongo = await new MongoClient(url).connect();
try {
  const auth = await Auth.create(mongo.db(process.env.MONGO_DB || "ovc"));
  const user = await auth.createUser({ username, email, password });
  console.log(`created user ${user.username}`);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await mongo.close();
}
