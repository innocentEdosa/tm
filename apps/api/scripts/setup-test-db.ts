import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Pool } from "pg";

const execFileAsync = promisify(execFile);

/**
 * Creates (or re-syncs) `tm_test`, the database the integration suite runs against — see
 * tests/setup.ts and .env.test.example. Kept separate from `tm_dev` on purpose: the suite has no
 * per-test rollback (vitest.config.ts: fileParallelism false) and some tests delete real rows (e.g.
 * seed-super-admin-script.test.ts truncates `super_admins`), so running against `tm_dev` would wipe
 * real local data. Safe to re-run any time — `CREATE DATABASE`/grants are skipped if already present,
 * and `drizzle-kit migrate` only applies migrations not yet recorded against this database.
 */
const ADMIN_URL = process.env.TEST_DB_ADMIN_URL ?? "postgresql://tm:tm_password@localhost:5433/postgres";
const TEST_DB_NAME = "tm_test";
const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? `postgresql://tm:tm_password@localhost:5433/${TEST_DB_NAME}`;

async function main(): Promise<void> {
  const adminPool = new Pool({ connectionString: ADMIN_URL });
  try {
    const existing = await adminPool.query("SELECT 1 FROM pg_database WHERE datname = $1", [TEST_DB_NAME]);
    if (existing.rowCount === 0) {
      await adminPool.query(`CREATE DATABASE ${TEST_DB_NAME} OWNER tm`);
      console.log(`Created database ${TEST_DB_NAME}.`);
    } else {
      console.log(`Database ${TEST_DB_NAME} already exists.`);
    }
  } finally {
    await adminPool.end();
  }

  // Per-database grants (drizzle/init/01-app-role.sql's equivalent for tm_dev) — `tm_app` the role
  // already exists cluster-wide, but CONNECT/USAGE are granted per-database.
  const testDbPool = new Pool({ connectionString: TEST_DATABASE_URL });
  try {
    await testDbPool.query(`GRANT CONNECT ON DATABASE ${TEST_DB_NAME} TO tm_app`);
    await testDbPool.query("GRANT USAGE ON SCHEMA public TO tm_app");
  } finally {
    await testDbPool.end();
  }

  console.log(`Applying migrations to ${TEST_DB_NAME}...`);
  await execFileAsync("npx", ["drizzle-kit", "migrate"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
  });
  console.log(`${TEST_DB_NAME} is up to date.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
