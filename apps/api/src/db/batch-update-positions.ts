import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/**
 * Builds a single `CASE WHEN id = ... THEN ... END` SQL fragment assigning each id in `orderedIds`
 * its own index as the new position. Pair with `.where(inArray(idColumn, orderedIds))` so the
 * `UPDATE` only touches those rows — one round trip regardless of how many rows are being
 * reordered, replacing what used to be a sequential "one UPDATE per row" loop
 * (`reorderModules`/`reorderLessons` in course-service.ts and their platform-admin equivalents in
 * platform-course-content-routes.ts all had this same shape — a 20-module course reorder meant 20
 * sequential round trips per drag).
 */
export function buildPositionCase(idColumn: PgColumn, orderedIds: string[]): SQL {
  const whens = orderedIds.map((id, index) => sql`WHEN ${idColumn} = ${id} THEN ${index}`);
  // Without the cast, Postgres can't infer a type for the bound `THEN` parameters (no untyped
  // literal or ELSE branch to anchor to) and defaults the whole CASE to `text`, which then fails
  // against the real `integer` position column — confirmed by running this against real tests.
  return sql`(CASE ${sql.join(whens, sql` `)} END)::integer`;
}
