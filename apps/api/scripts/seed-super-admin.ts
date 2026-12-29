import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, sql } from "drizzle-orm";
import { createInterface } from "node:readline/promises";
import { superAdmins } from "../src/db/schema/super-admins";
import { hashPassword } from "../src/platform-auth/password";

/**
 * contracts/seed-super-admin-script.md. Standalone CLI, never invoked by the running server —
 * connects via DATABASE_URL (the migration/owner role), which has INSERT on `super_admins`;
 * `tm_app` (the running server's role) deliberately does not (research.md §7).
 *
 * Note: interactive password entry below is NOT masked (no built-in-only way to hide terminal
 * input without hand-rolling raw-mode stdin handling) — the `SUPER_ADMIN_EMAIL`/
 * `SUPER_ADMIN_PASSWORD` env-var path is the expected route for anything beyond a quick local
 * convenience run.
 *
 * `ALLOW_SUPER_ADMIN_RESET=true` opts into resetting the password/name of an *existing* Super
 * Admin matched by email, instead of refusing outright — a local-dev convenience so a forgotten
 * or test-suite-wiped super admin can always be restored by re-running this script with the same
 * email. Off by default (matches `ALLOW_ADDITIONAL_SUPER_ADMIN`'s explicit-opt-in convention) so
 * production operators get the original safe-to-re-run-with-no-effect behavior unless they ask for
 * something else.
 */
async function promptForCredentials(): Promise<{ email: string; password: string; name: string }> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const email = await rl.question("Super Admin email: ");
    const name = await rl.question("Super Admin name: ");
    const password = await rl.question("Super Admin password: ");
    return { email: email.trim(), password, name: name.trim() };
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = drizzle(pool);

  try {
    const resetRequested = process.env.ALLOW_SUPER_ADMIN_RESET === "true";

    const countResult = await db.execute(sql`SELECT count(*)::int AS count FROM super_admins`);
    const existingCount = (countResult.rows[0] as { count: number }).count;

    // Preserves the original no-prompt-needed fast path: when admins already exist and neither
    // opt-in flag is set, bail out before ever touching stdin (prompting here would block forever
    // in a non-interactive context, e.g. a CI/test run with no one to answer it).
    if (existingCount > 0 && !resetRequested && process.env.ALLOW_ADDITIONAL_SUPER_ADMIN !== "true") {
      console.log(
        `${existingCount} Super Admin account(s) already exist. No changes made. ` +
          "Set ALLOW_ADDITIONAL_SUPER_ADMIN=true to add another.",
      );
      return;
    }

    let email = process.env.SUPER_ADMIN_EMAIL?.trim();
    let password = process.env.SUPER_ADMIN_PASSWORD;
    let name = process.env.SUPER_ADMIN_NAME?.trim();
    if (!email || !password || !name) {
      const prompted = await promptForCredentials();
      email = email ?? prompted.email;
      password = password ?? prompted.password;
      name = name ?? prompted.name;
    }

    if (!email || !password || !name) {
      console.error("Email, name, and password are required.");
      process.exitCode = 1;
      return;
    }

    const normalizedEmail = email.toLowerCase();

    if (resetRequested) {
      const [existingByEmail] = await db
        .select({ id: superAdmins.id })
        .from(superAdmins)
        .where(eq(superAdmins.email, normalizedEmail));
      if (existingByEmail) {
        const passwordHash = await hashPassword(password);
        await db
          .update(superAdmins)
          .set({ passwordHash, name })
          .where(eq(superAdmins.email, normalizedEmail));
        console.log(`Reset Super Admin account: ${normalizedEmail}`);
        return;
      }
    }

    if (existingCount > 0 && process.env.ALLOW_ADDITIONAL_SUPER_ADMIN !== "true") {
      console.log(
        `${existingCount} Super Admin account(s) already exist. No changes made. ` +
          "Set ALLOW_ADDITIONAL_SUPER_ADMIN=true to add another.",
      );
      return;
    }

    const passwordHash = await hashPassword(password);
    await db.insert(superAdmins).values({
      email: normalizedEmail,
      passwordHash,
      name,
    });

    console.log(`Created Super Admin account: ${normalizedEmail}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
