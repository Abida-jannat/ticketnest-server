import dns from "node:dns";
import dotenv from "dotenv";
import { MongoClient } from "mongodb";
dotenv.config();

try {
  dns.setServers(["8.8.8.8", "8.8.4.4"]);
} catch {}

const [email, role] = process.argv.slice(2);
if (!email || !["admin", "vendor", "user"].includes(role)) {
  console.error("Usage: npm run set-role -- <email> <admin|vendor|user>");
  process.exit(1);
}
const client = new MongoClient(process.env.MONGODB_URI);
try {
  await client.connect();
  const res = await client
    .db(process.env.AUTH_DB_NAME)
    .collection("user")
    .updateOne({ email }, { $set: { role, updatedAt: new Date() } });
  console.log(res.matchedCount ? `✔ ${email} is now ${role}` : `✖ No user found with email ${email}`);
} finally {
  await client.close();
}
