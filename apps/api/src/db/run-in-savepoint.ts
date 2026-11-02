import { sql } from "drizzle-orm";
import type { Db } from "./client";

let savepointCounter = 0;

/**
 * Runs best-effort work (a notification insert, say) so that a database-level failure inside it can
 * never poison the request's transaction.
 *
 * Every request runs in one transaction that `plugins/tenant-context.ts` commits in `onResponse`.
 * Catching a failed statement in JavaScript is not enough there: PostgreSQL marks the whole
 * transaction aborted, every later statement fails, and the final COMMIT silently behaves as a
 * ROLLBACK — discarding the business write the caller was just told succeeded. Wrapping the risky
 * work in a savepoint rolls back only that work and leaves the transaction healthy.
 *
 * Returns the function's result, or `undefined` if it failed (the error is logged, not thrown).
 */
export async function runInSavepoint<T>(tenantDb: Db, label: string, fn: () => Promise<T>): Promise<T | undefined> {
  const name = `sp_${++savepointCounter}`;
  await tenantDb.execute(sql.raw(`SAVEPOINT ${name}`));
  try {
    const result = await fn();
    await tenantDb.execute(sql.raw(`RELEASE SAVEPOINT ${name}`));
    return result;
  } catch (err) {
    console.error(`${label}:`, err);
    await tenantDb.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${name}`));
    await tenantDb.execute(sql.raw(`RELEASE SAVEPOINT ${name}`));
    return undefined;
  }
}
