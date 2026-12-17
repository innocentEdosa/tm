import type { Pool } from "pg";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { courses } from "../db/schema/courses";
import { courseCategories } from "../db/schema/course-categories";
import { courseModules, contentItems } from "../db/schema/course-content";
import { fileAttachments } from "../db/schema/file-attachments";
import { platformCourseMeta } from "../db/schema/platform-courses";
import { withTenantConnection } from "../db/with-tenant-connection";
import { findPlatformWorkspaceId } from "../platform-workspace/workspace";

/**
 * Read side of the marketplace: the catalog *is* the Platform workspace's courses (see
 * platform-workspace/). Workspace rows are tenant-isolated like any other tenant's, so every read goes
 * through a connection pinned to the workspace — never through a plain pool query. Only `active`
 * courses are ever offered to tenants; within one, only `published` modules and lessons are — a lesson the
 * author left in draft is not part of what gets cloned.
 */

export interface CatalogCourse {
  id: string;
  title: string;
  description: string | null;
  categoryName: string;
  deliveryMode: string;
  durationValue: number;
  durationUnit: string;
  provider: string | null;
  cost: number | null;
  status: string;
  learningObjectives: string[];
  requirements: string[];
  outlineOrder: string[];
  version: number;
  createdAt: Date;
}

export interface CatalogSnapshot {
  course: CatalogCourse;
  modules: (typeof courseModules.$inferSelect)[];
  items: (typeof contentItems.$inferSelect)[];
  courseImage: typeof fileAttachments.$inferSelect | null;
  /** Ready attachments per workspace content-item id. */
  attachmentsByItem: Map<string, (typeof fileAttachments.$inferSelect)[]>;
}

const courseColumns = {
  id: courses.id,
  title: courses.title,
  description: courses.description,
  categoryName: courseCategories.name,
  deliveryMode: courses.deliveryMode,
  durationValue: courses.durationValue,
  durationUnit: courses.durationUnit,
  provider: courses.provider,
  cost: courses.cost,
  status: courses.status,
  learningObjectives: courses.learningObjectives,
  requirements: courses.requirements,
  outlineOrder: courses.outlineOrder,
  version: sql<number>`coalesce(${platformCourseMeta.version}, 1)`.mapWith(Number),
  createdAt: courses.createdAt,
};

function baseQuery(db: Db) {
  return db
    .select(courseColumns)
    .from(courses)
    .innerJoin(courseCategories, eq(courseCategories.id, courses.categoryId))
    .leftJoin(platformCourseMeta, eq(platformCourseMeta.courseId, courses.id));
}

/** Runs `fn` against the workspace; `fallback` if no workspace exists yet (nothing has ever been authored). */
async function inWorkspace<T>(pool: Pool, fallback: T, fn: (db: Db) => Promise<T>): Promise<T> {
  const workspaceId = await findPlatformWorkspaceId(pool);
  if (!workspaceId) return fallback;
  return withTenantConnection(pool, workspaceId, fn);
}

export interface CatalogFilters {
  search?: string;
  category?: string;
  deliveryMode?: string;
  cost?: "free" | "paid";
}

export async function listActiveCatalogCourses(
  pool: Pool,
  filters: CatalogFilters,
): Promise<{ rows: CatalogCourse[]; imageKeyByCourse: Map<string, string> }> {
  return inWorkspace(pool, { rows: [], imageKeyByCourse: new Map() }, async (db) => {
    const conditions = [eq(courses.status, "active")];
    if (filters.category) conditions.push(eq(courseCategories.name, filters.category));
    if (filters.deliveryMode) conditions.push(eq(courses.deliveryMode, filters.deliveryMode));
    if (filters.search) conditions.push(sql`${courses.title} ILIKE ${`%${filters.search}%`}`);
    if (filters.cost === "free") conditions.push(sql`(${courses.cost} is null or ${courses.cost} = 0)`);
    else if (filters.cost === "paid") conditions.push(sql`${courses.cost} > 0`);

    const rows = (await baseQuery(db).where(and(...conditions)).orderBy(desc(courses.createdAt))) as CatalogCourse[];
    const imageKeyByCourse = new Map<string, string>();
    if (rows.length > 0) {
      const images = await db
        .select({ entityId: fileAttachments.entityId, storageKey: fileAttachments.storageKey })
        .from(fileAttachments)
        .where(
          and(
            eq(fileAttachments.entityType, "course"),
            inArray(fileAttachments.entityId, rows.map((r) => r.id)),
            eq(fileAttachments.status, "ready"),
          ),
        )
        .orderBy(desc(fileAttachments.createdAt));
      for (const img of images) {
        if (img.storageKey && !imageKeyByCourse.has(img.entityId)) imageKeyByCourse.set(img.entityId, img.storageKey);
      }
    }
    return { rows, imageKeyByCourse };
  });
}

/** One workspace course's current marketplace content, or null if it doesn't exist / isn't `active`. */
export async function readCatalogSnapshot(pool: Pool, courseId: string, opts: { requireActive?: boolean } = {}): Promise<CatalogSnapshot | null> {
  return inWorkspace<CatalogSnapshot | null>(pool, null, async (db) => {
    const [course] = (await baseQuery(db).where(eq(courses.id, courseId))) as CatalogCourse[];
    if (!course || (opts.requireActive !== false && course.status !== "active")) return null;

    const modules = await db
      .select()
      .from(courseModules)
      .where(and(eq(courseModules.courseId, courseId), eq(courseModules.status, "published")))
      .orderBy(asc(courseModules.position));
    const publishedModuleIds = new Set(modules.map((m) => m.id));
    const allItems = await db
      .select()
      .from(contentItems)
      .where(and(eq(contentItems.courseId, courseId), eq(contentItems.status, "published")))
      .orderBy(asc(contentItems.position));
    // A lesson inside a module that is itself unpublished is not offered either.
    const items = allItems.filter((i) => !i.moduleId || publishedModuleIds.has(i.moduleId));

    const attachments = await db
      .select()
      .from(fileAttachments)
      .where(
        and(
          eq(fileAttachments.status, "ready"),
          sql`(${fileAttachments.entityType} = 'course' and ${fileAttachments.entityId} = ${courseId})
            or (${fileAttachments.entityType} = 'content_item' and ${fileAttachments.entityId} in (select id from content_items where course_id = ${courseId}))`,
        ),
      )
      .orderBy(asc(fileAttachments.createdAt));
    const attachmentsByItem = new Map<string, (typeof fileAttachments.$inferSelect)[]>();
    let courseImage: typeof fileAttachments.$inferSelect | null = null;
    for (const a of attachments) {
      if (a.entityType === "course") courseImage = a; // latest wins (ordered ascending)
      else attachmentsByItem.set(a.entityId, [...(attachmentsByItem.get(a.entityId) ?? []), a]);
    }
    return { course, modules, items, courseImage, attachmentsByItem };
  });
}

/** Same curriculum-outline shape tenants have always seen on the marketplace detail page. */
export function toCurriculum(snapshot: CatalogSnapshot) {
  const itemsByModule = new Map<string, CatalogSnapshot["items"]>();
  for (const item of snapshot.items) {
    if (!item.moduleId) continue;
    itemsByModule.set(item.moduleId, [...(itemsByModule.get(item.moduleId) ?? []), item]);
  }
  return snapshot.modules.map((m) => ({
    id: m.id,
    title: m.title,
    description: m.description,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    contentItems: (itemsByModule.get(m.id) ?? []).map((c) => ({
      id: c.id,
      type: c.type,
      title: c.title,
      description: c.description,
      payload: c.payload,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    })),
  }));
}

/** Titles for the Super Admin queue (cross-tenant reads can't see workspace rows through RLS). */
export async function readCatalogTitles(pool: Pool, courseIds: string[]): Promise<Map<string, string>> {
  if (courseIds.length === 0) return new Map();
  return inWorkspace(pool, new Map<string, string>(), async (db) => {
    const rows = await db.select({ id: courses.id, title: courses.title }).from(courses).where(inArray(courses.id, courseIds));
    return new Map(rows.map((r) => [r.id, r.title]));
  });
}
