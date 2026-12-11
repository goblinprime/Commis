const fs = require("fs");
const path = require("path");
const { pool } = require("../src/db");
const { config } = require("../src/config");

async function main() {
  if (!config.databaseUrl) {
    throw new Error("DATABASE_URL is required to run migrations");
  }
  const sql = fs.readFileSync(path.join(__dirname, "..", "schema.sql"), "utf8");
  await pool.query(sql);
  console.log("schema.sql applied");
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  try {
    await pool.end();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
