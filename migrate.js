import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const migration = await fs.readFile(path.join(process.cwd(), "migrations", "001_initial.sql"), "utf8");
  await client.query(migration);
  console.log("Database migration completed");
} finally {
  await client.end();
}
