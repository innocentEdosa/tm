import type { Pool } from "pg";
import type { FastifyBaseLogger } from "fastify";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { platformCourseMeta } from "../db/schema/platform-courses";
import { recordPlatformCourseChange } from "../course-marketplace/record-platform-course-change";

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/**
 * Publishes every marketplace course changed since the last call: bumps its version and tells the tenants that
 * cloned it. The `platform_course_meta.dirty` flag is set by database triggers (migration 0208) on any write to a
 * workspace course, its modules, items or files — however the write got there (a route, an AI draft, a background
 * job) — so no route has to remember to call this; the workspace mount runs it after each successful write.
 * Never throws: a failed notification must not turn a saved edit into an error.
 */
export async function publishPlatformCourseChanges(pool: Pool, superAdminId: string, log: FastifyBaseLogger): Promise<void> {
  try {
    const client = await pool.connect();
    let dirtyCourseIds: string[];
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [NIL_UUID]);
      await client.query("SELECT set_config('app.is_super_admin', 'true', true)");
      const db = drizzle(client);
      dirtyCourseIds = (await db.select({ id: platformCourseMeta.courseId }).from(platformCourseMeta).where(eq(platformCourseMeta.dirty, true))).map(
        (r) => r.id,
      );
      for (const courseId of dirtyCourseIds) {
        await recordPlatformCourseChange(db, pool, courseId, superAdminId);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    log.error(err, "Failed to publish platform course changes");
  }
}
