const { Pool } = require("pg");
const { config } = require("./config");

const pool = new Pool({
  connectionString: config.databaseUrl || undefined,
  ssl:
    process.env.PGSSL === "true" ||
    (config.databaseUrl || "").includes("render.com") ||
    (config.databaseUrl || "").includes("neon.tech")
      ? { rejectUnauthorized: false }
      : undefined,
  max: 10,
});

async function query(text, params) {
  return pool.query(text, params);
}

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, withTransaction };
