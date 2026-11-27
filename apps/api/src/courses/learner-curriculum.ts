import { eq } from "drizzle-orm";
import { courseModules } from "../db/schema/course-content";
import { userHasAnyPermission } from "../permissions/require-permission";

import type { Db } from "../db/client";

/** True when the caller should see the curriculum the way a learner does: they asked for the learner
 * view (`?asLearner=true` — the course player, My Courses), or they hold no `course.manage` at all.
 * The authoring screens never send the flag and keep seeing drafts so they can be edited and published. */
export async function seesLearnerCurriculum(tenantDb: Db, userId: string, asLearner: boolean): Promise<boolean> {
  if (asLearner) return true;
  return !(await userHasAnyPermission(tenantDb, userId, ["course.manage"]));
}

/**
 * What a learner is allowed to see of a course's modules and lessons: only published modules, and in
 * them only published lessons. A lesson inside an unpublished module is hidden even if the lesson
 * itself is published — hiding the module hides everything under it. Module-less (standalone) lessons
 * have no module to hide behind, so their own status decides.
 */
export function filterToLearnerVisible<M extends { id: string; status: string }, I extends { moduleId: string | null; status: string }>(
  modules: M[],
  items: I[],
): { modules: M[]; items: I[] } {
  const publishedModuleIds = new Set(modules.filter((m) => m.status === "published").map((m) => m.id));
  return {
    modules: modules.filter((m) => publishedModuleIds.has(m.id)),
    items: items.filter((i) => i.status === "published" && (i.moduleId === null || publishedModuleIds.has(i.moduleId))),
  };
}

/** A lesson in a module is only reachable by learners while that module is published. Module-less
 * lessons have no module to hide behind. */
export async function isLessonModulePublished(tenantDb: Db, moduleId: string | null): Promise<boolean> {
  if (moduleId === null) return true;
  const [row] = await tenantDb.select({ status: courseModules.status }).from(courseModules).where(eq(courseModules.id, moduleId));
  return row?.status === "published";
}
