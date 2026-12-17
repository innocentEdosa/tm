import { eq, and } from "drizzle-orm";
import type { Db } from "../db/client";
import { courses } from "../db/schema/courses";
import { courseModules, contentItems } from "../db/schema/course-content";
import { fileAttachments } from "../db/schema/file-attachments";
import { marketplaceSelections } from "../db/schema/platform-courses";
import { resolveOrCreateCourseCategory } from "../courses/course-category-resolution";
import type { CatalogSnapshot } from "./workspace-catalog";

type AttachmentRow = typeof fileAttachments.$inferSelect;

/**
 * The only place a marketplace course is copied into a tenant's own catalog. The source is a
 * `CatalogSnapshot` — the Platform workspace's current *published* content, read through a connection
 * pinned to the workspace (workspace-catalog.ts) — and every write goes through the *tenant's* `tenantDb`.
 * The two connections never mix, so tenant isolation holds on both sides.
 *
 * Used by the free-course select path (tenant-marketplace-routes.ts) and by the paid-selection
 * resolution path (admin-marketplace-selection-routes.ts), so they can never diverge.
 *
 * - Metadata, modules and lessons are copied as rows; every cloned module/lesson records the workspace
 *   row it came from (`source_platform_course_*_id`), which is how `applyPlatformCourseUpdateToTenant`
 *   later updates it in place instead of re-inserting.
 * - Uploaded files are never re-uploaded: the tenant attachment row shares the original's `storage_key`;
 *   links copy their `url`.
 * - The clone starts `active`, with published modules/lessons: its source was already published, so a
 *   tenant selecting it expects it usable immediately.
 */

/** The marketplace course's top-level order, restricted to what is in the snapshot: its own
 * `outline_order` first, then anything that order doesn't mention (modules by position, then
 * standalone lessons by position). */
function snapshotOutline(snapshot: CatalogSnapshot): string[] {
  const standalone = snapshot.items.filter((i) => !i.moduleId);
  const present = new Set([...snapshot.modules.map((m) => m.id), ...standalone.map((i) => i.id)]);
  const ordered = snapshot.course.outlineOrder.filter((id) => present.has(id));
  const seen = new Set(ordered);
  for (const id of [...snapshot.modules.map((m) => m.id), ...standalone.map((i) => i.id)]) {
    if (!seen.has(id)) ordered.push(id);
  }
  return ordered;
}

function attachmentValues(tenantId: string, userId: string, entityType: "course" | "content_item", entityId: string, a: AttachmentRow) {
  return {
    tenantId,
    entityType,
    entityId,
    kind: a.kind,
    fileName: a.fileName,
    contentType: a.contentType,
    sizeBytes: a.sizeBytes,
    storageKey: a.storageKey,
    url: a.url,
    status: "ready",
    createdByUserId: userId,
  };
}

export async function clonePlatformCourseIntoTenant(
  tenantDb: Db,
  tenantId: string,
  snapshot: CatalogSnapshot,
  createdByUserId: string,
): Promise<string> {
  const source = snapshot.course;
  const category = await resolveOrCreateCourseCategory(tenantDb, tenantId, source.categoryName, createdByUserId);

  const [newCourse] = await tenantDb
    .insert(courses)
    .values({
      tenantId,
      title: source.title,
      description: source.description,
      categoryId: category.id,
      deliveryMode: source.deliveryMode,
      durationValue: source.durationValue,
      durationUnit: source.durationUnit,
      provider: source.provider,
      cost: source.cost,
      learningObjectives: source.learningObjectives,
      requirements: source.requirements,
      status: "active",
      createdByUserId,
    })
    .returning();

  if (snapshot.courseImage) {
    await tenantDb.insert(fileAttachments).values(attachmentValues(tenantId, createdByUserId, "course", newCourse.id, snapshot.courseImage));
  }

  const moduleIdMap = new Map<string, string>();
  for (const m of snapshot.modules) {
    const [newModule] = await tenantDb
      .insert(courseModules)
      .values({
        tenantId,
        courseId: newCourse.id,
        title: m.title,
        description: m.description,
        position: m.position,
        status: "published",
        sourcePlatformCourseModuleId: m.id,
        createdByUserId,
      })
      .returning();
    moduleIdMap.set(m.id, newModule.id);
  }

  const itemIdMap = new Map<string, string>();
  for (const item of snapshot.items) {
    const tenantModuleId = item.moduleId ? moduleIdMap.get(item.moduleId) : null;
    if (item.moduleId && !tenantModuleId) continue;
    const [newItem] = await tenantDb
      .insert(contentItems)
      .values({
        tenantId,
        courseId: newCourse.id,
        moduleId: tenantModuleId ?? null,
        type: item.type,
        title: item.title,
        description: item.description,
        payload: item.payload,
        position: item.position,
        status: "published",
        sourcePlatformCourseContentItemId: item.id,
        createdByUserId,
      })
      .returning();
    itemIdMap.set(item.id, newItem.id);
    for (const a of snapshot.attachmentsByItem.get(item.id) ?? []) {
      await tenantDb.insert(fileAttachments).values(attachmentValues(tenantId, createdByUserId, "content_item", newItem.id, a));
    }
  }

  // `courses.outlineOrder` drives what the curriculum view renders — without it a cloned course shows
  // "No modules or lessons yet" even though the rows exist.
  const outlineOrder = snapshotOutline(snapshot)
    .map((id) => moduleIdMap.get(id) ?? itemIdMap.get(id))
    .filter((id): id is string => Boolean(id));
  if (outlineOrder.length > 0) {
    await tenantDb.update(courses).set({ outlineOrder }).where(eq(courses.id, newCourse.id));
  }

  return newCourse.id;
}

/**
 * Brings an already-cloned tenant course up to date with the marketplace course's *current* content, in
 * place, without touching `learner_content_progress`.
 *
 * - The course row's metadata is updated in place; its `status` is left alone (the tenant's own workflow).
 * - Modules/lessons are matched to their source via `source_platform_course_*_id`: a match is updated in
 *   place (same row id, so learner progress keeps resolving); a source row with no match is inserted; a
 *   tenant row whose source is no longer in the snapshot is deleted (attachments first — that table has
 *   no FK). A source row that has gone unpublished or been deleted counts as "no longer in the snapshot".
 * - A tenant-authored module or lesson (no source id) is never touched.
 * - Attachments on a matched lesson are replaced wholesale. No storage object is ever deleted — every
 *   key referenced is owned by the marketplace course and shared.
 */
export async function applyPlatformCourseUpdateToTenant(
  tenantDb: Db,
  tenantId: string,
  courseId: string,
  snapshot: CatalogSnapshot,
  selectionId: string,
  userId: string,
): Promise<void> {
  const source = snapshot.course;
  const category = await resolveOrCreateCourseCategory(tenantDb, tenantId, source.categoryName, userId);

  await tenantDb
    .update(courses)
    .set({
      title: source.title,
      description: source.description,
      categoryId: category.id,
      deliveryMode: source.deliveryMode,
      durationValue: source.durationValue,
      durationUnit: source.durationUnit,
      provider: source.provider,
      cost: source.cost,
      learningObjectives: source.learningObjectives,
      requirements: source.requirements,
      updatedByUserId: userId,
      updatedAt: new Date(),
    })
    .where(eq(courses.id, courseId));

  // Course image — row swap only, never touches storage.
  const [tenantImage] = await tenantDb.select().from(fileAttachments).where(and(eq(fileAttachments.entityType, "course"), eq(fileAttachments.entityId, courseId)));
  const sourceImage = snapshot.courseImage;
  if (sourceImage?.storageKey !== tenantImage?.storageKey) {
    if (tenantImage) await tenantDb.delete(fileAttachments).where(eq(fileAttachments.id, tenantImage.id));
    if (sourceImage) await tenantDb.insert(fileAttachments).values(attachmentValues(tenantId, userId, "course", courseId, sourceImage));
  }

  const sourceModuleIds = new Set(snapshot.modules.map((m) => m.id));
  const existingTenantModules = await tenantDb.select().from(courseModules).where(eq(courseModules.courseId, courseId));
  const tenantModuleBySourceId = new Map(
    existingTenantModules.filter((m) => m.sourcePlatformCourseModuleId).map((m) => [m.sourcePlatformCourseModuleId!, m]),
  );

  // Modules that came from the marketplace but are gone from it — remove them and their lessons.
  for (const tenantModule of existingTenantModules) {
    if (!tenantModule.sourcePlatformCourseModuleId || sourceModuleIds.has(tenantModule.sourcePlatformCourseModuleId)) continue;
    const orphaned = await tenantDb.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.moduleId, tenantModule.id));
    for (const item of orphaned) {
      await tenantDb.delete(fileAttachments).where(and(eq(fileAttachments.entityType, "content_item"), eq(fileAttachments.entityId, item.id)));
    }
    await tenantDb.delete(contentItems).where(eq(contentItems.moduleId, tenantModule.id));
    await tenantDb.delete(courseModules).where(eq(courseModules.id, tenantModule.id));
  }

  const moduleIdMap = new Map<string, string>();
  for (const m of snapshot.modules) {
    const existing = tenantModuleBySourceId.get(m.id);
    if (existing) {
      await tenantDb
        .update(courseModules)
        .set({ title: m.title, description: m.description, position: m.position, updatedByUserId: userId, updatedAt: new Date() })
        .where(eq(courseModules.id, existing.id));
      moduleIdMap.set(m.id, existing.id);
    } else {
      const [created] = await tenantDb
        .insert(courseModules)
        .values({
          tenantId,
          courseId,
          title: m.title,
          description: m.description,
          position: m.position,
          status: "published",
          sourcePlatformCourseModuleId: m.id,
          createdByUserId: userId,
        })
        .returning();
      moduleIdMap.set(m.id, created.id);
    }
  }

  const sourceItemIds = new Set(snapshot.items.map((i) => i.id));
  const reconciledTenantModuleIds = new Set(moduleIdMap.values());
  const allTenantItems = await tenantDb.select().from(contentItems).where(eq(contentItems.courseId, courseId));
  // Lessons this apply is responsible for: anything that came from the marketplace, plus anything inside a
  // module it just reconciled. A tenant-authored lesson elsewhere is out of scope.
  const relevantTenantItems = allTenantItems.filter(
    (i) => i.sourcePlatformCourseContentItemId || (i.moduleId && reconciledTenantModuleIds.has(i.moduleId)),
  );
  const tenantItemBySourceId = new Map(
    relevantTenantItems.filter((i) => i.sourcePlatformCourseContentItemId).map((i) => [i.sourcePlatformCourseContentItemId!, i]),
  );

  for (const tenantItem of relevantTenantItems) {
    if (!tenantItem.sourcePlatformCourseContentItemId || sourceItemIds.has(tenantItem.sourcePlatformCourseContentItemId)) continue;
    await tenantDb.delete(fileAttachments).where(and(eq(fileAttachments.entityType, "content_item"), eq(fileAttachments.entityId, tenantItem.id)));
    await tenantDb.delete(contentItems).where(eq(contentItems.id, tenantItem.id));
  }

  const itemIdMap = new Map<string, string>();
  for (const item of snapshot.items) {
    const tenantModuleId = item.moduleId ? moduleIdMap.get(item.moduleId) : null;
    if (item.moduleId && !tenantModuleId) continue;

    const existing = tenantItemBySourceId.get(item.id);
    let tenantItemId: string;
    if (existing) {
      await tenantDb
        .update(contentItems)
        .set({
          title: item.title,
          description: item.description,
          payload: item.payload,
          position: item.position,
          moduleId: tenantModuleId ?? null,
          updatedByUserId: userId,
          updatedAt: new Date(),
        })
        .where(eq(contentItems.id, existing.id));
      tenantItemId = existing.id;
      await tenantDb.delete(fileAttachments).where(and(eq(fileAttachments.entityType, "content_item"), eq(fileAttachments.entityId, tenantItemId)));
    } else {
      const [created] = await tenantDb
        .insert(contentItems)
        .values({
          tenantId,
          courseId,
          moduleId: tenantModuleId ?? null,
          type: item.type,
          title: item.title,
          description: item.description,
          payload: item.payload,
          position: item.position,
          status: "published",
          sourcePlatformCourseContentItemId: item.id,
          createdByUserId: userId,
        })
        .returning();
      tenantItemId = created.id;
    }
    itemIdMap.set(item.id, tenantItemId);
    for (const a of snapshot.attachmentsByItem.get(item.id) ?? []) {
      await tenantDb.insert(fileAttachments).values(attachmentValues(tenantId, userId, "content_item", tenantItemId, a));
    }
  }

  // Rebuild the outline: marketplace-derived entries first (in the source's order), then the tenant's own
  // top-level entries in their prior relative order.
  const [courseRow] = await tenantDb.select({ outlineOrder: courses.outlineOrder }).from(courses).where(eq(courses.id, courseId));
  const derived = new Set([...moduleIdMap.values(), ...itemIdMap.values()]);
  const sourceDerivedBefore = new Set([
    ...existingTenantModules.filter((m) => m.sourcePlatformCourseModuleId).map((m) => m.id),
    ...allTenantItems.filter((i) => i.sourcePlatformCourseContentItemId).map((i) => i.id),
  ]);
  const tenantOnly = (courseRow?.outlineOrder ?? []).filter((id) => !derived.has(id) && !sourceDerivedBefore.has(id));
  const outlineOrder = [
    ...snapshotOutline(snapshot)
      .map((id) => moduleIdMap.get(id) ?? itemIdMap.get(id))
      .filter((id): id is string => Boolean(id)),
    ...tenantOnly,
  ];
  await tenantDb.update(courses).set({ outlineOrder }).where(eq(courses.id, courseId));

  await tenantDb
    .update(marketplaceSelections)
    .set({ appliedPlatformCourseVersion: source.version, updatedAt: new Date() })
    .where(eq(marketplaceSelections.id, selectionId));
}
