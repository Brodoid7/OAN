import pg from "pg";

export function createDatabase(databaseUrl) {
  if (!databaseUrl) return null;
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000
  });
}
