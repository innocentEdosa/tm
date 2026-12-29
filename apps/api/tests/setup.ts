import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * No dotenv dependency (Principle XII) — a `.env.test` file (gitignored, like all `.env*` files)
 * overrides these hardcoded defaults, which already match `docker-compose.yml`'s local Postgres
 * container so `pnpm --filter api test` works out of the box against `docker compose up postgres`.
 */
const defaults: Record<string, string> = {
  // tm_test, never tm_dev — the suite has no per-test rollback and commits real rows (e.g.
  // seed-super-admin-script.test.ts deletes every row in super_admins), so defaulting here to the
  // same database real local dev uses would let a test run destroy real local data.
  DATABASE_URL: "postgresql://tm:tm_password@localhost:5433/tm_test",
  APP_DATABASE_URL: "postgresql://tm_app:tm_app_password@localhost:5433/tm_test",
  // Verification-code login (tenant-auth/login-code-*): a test-only HMAC key, the docker-compose Redis,
  // and the mock SMS provider — the only place ALLOW_MOCK_MESSAGING is ever switched on.
  AUTH_CODE_HMAC_SECRET: "test-only-auth-code-hmac-secret",
  REDIS_URL: "redis://localhost:6380",
  SMS_PROVIDER: "mock",
  ALLOW_MOCK_MESSAGING: "true",
};

const envTestPath = join(__dirname, "..", ".env.test");
const overrides: Record<string, string> = {};
if (existsSync(envTestPath)) {
  for (const line of readFileSync(envTestPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx === -1) continue;
    overrides[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
}

for (const [key, value] of Object.entries({ ...defaults, ...overrides })) {
  if (!process.env[key]) {
    process.env[key] = value;
  }
}
