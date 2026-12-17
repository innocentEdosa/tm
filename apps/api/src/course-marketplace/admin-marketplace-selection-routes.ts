import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { requireSuperAdminSession } from "../platform-auth/require-super-admin-session";
import { marketplaceSelections } from "../db/schema/platform-courses";
import { tenants } from "../db/schema/tenants";
import { users } from "../db/schema/users";
import { withTenantConnection } from "../db/with-tenant-connection";
import { clonePlatformCourseIntoTenant } from "./clone-platform-course";
import { readCatalogSnapshot, readCatalogTitles } from "./workspace-catalog";

interface ResolveBody {
  decision?: "paid" | "rejected";
}

/** contracts/platform-course-authoring-api.md §marketplace-selections. List reads via
 * `request.superAdminDb` (research.md §3 — `super_admin_full_access` policy, cross-tenant). Resolve
 * runs the shared clone function (research.md §5) against a `withTenantConnection`-scoped connection
 * for the `paid` decision — never `request.superAdminDb`, which is pinned to the nil UUID and cannot
 * satisfy `tenant_isolation`'s `WITH CHECK` on a real tenant's rows (research.md §4). */
const adminMarketplaceSelectionRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /admin/marketplace-selections — spec FR-011, contracts §GET. Extended (UI-reuse follow-up)
  // with an optional `platformCourseId` filter and a `status=all` escape hatch — both needed by the
  // Performance/adoption panel on a platform course's editor ("how many tenants have selected this
  // course, in what status"), which is a different read shape than the default cross-tenant pending
  // queue (defaults to `requested` only, across every platform course) but reuses the same query.
  fastify.get<{ Querystring: { status?: string; platformCourseId?: string } }>(
    "/admin/marketplace-selections",
    { preHandler: [requireSuperAdminSession] },
    async (request) => {
      const status = request.query.status ?? "requested";
      const conditions = [];
      if (status !== "all") {
        conditions.push(eq(marketplaceSelections.status, status));
      }
      if (request.query.platformCourseId) {
        conditions.push(eq(marketplaceSelections.platformCourseId, request.query.platformCourseId));
      }

      const rows = await request.superAdminDb!
        .select({
          id: marketplaceSelections.id,
          tenantId: marketplaceSelections.tenantId,
          tenantName: tenants.name,
          platformCourseId: marketplaceSelections.platformCourseId,
          status: marketplaceSelections.status,
          requestedByUserId: marketplaceSelections.requestedByUserId,
          requestedByName: users.fullName,
          requestedAt: marketplaceSelections.requestedAt,
          resolvedAt: marketplaceSelections.resolvedAt,
          clonedCourseId: marketplaceSelections.clonedCourseId,
        })
        .from(marketplaceSelections)
        .innerJoin(tenants, eq(tenants.id, marketplaceSelections.tenantId))
        .innerJoin(users, eq(users.id, marketplaceSelections.requestedByUserId))
        .where(and(...conditions))
        .orderBy(desc(marketplaceSelections.requestedAt));

      // Titles live in the Platform workspace, which a cross-tenant query can't read (row-level security).
      const titles = await readCatalogTitles(fastify.pg.pool, [...new Set(rows.map((r) => r.platformCourseId))]);
      return { success: true, data: rows.map((r) => ({ ...r, platformCourseTitle: titles.get(r.platformCourseId) ?? null })) };
    },
  );

  // POST /admin/marketplace-selections/:id/resolve — spec FR-011/FR-012, contracts §POST resolve.
  fastify.post<{ Params: { id: string }; Body: ResolveBody }>(
    "/admin/marketplace-selections/:id/resolve",
    { preHandler: [requireSuperAdminSession] },
    async (request, reply) => {
      const { id } = request.params;
      const decision = request.body?.decision;
      if (decision !== "paid" && decision !== "rejected") {
        return reply.code(400).send({ success: false, message: "decision must be 'paid' or 'rejected'" });
      }

      const [selection] = await request.superAdminDb!.select().from(marketplaceSelections).where(eq(marketplaceSelections.id, id));
      if (!selection || selection.status !== "requested") {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      if (decision === "rejected") {
        const [updated] = await request.superAdminDb!
          .update(marketplaceSelections)
          .set({ status: "rejected", resolvedBySuperAdminId: request.superAdmin!.id, resolvedAt: new Date(), updatedAt: new Date() })
          .where(eq(marketplaceSelections.id, id))
          .returning();
        return reply.code(200).send({ success: true, data: updated });
      }

      const snapshot = await readCatalogSnapshot(fastify.pg.pool, selection.platformCourseId);
      if (!snapshot) {
        return reply.code(404).send({ success: false, message: "Marketplace course not found or not active" });
      }
      const courseId = await withTenantConnection(fastify.pg.pool, selection.tenantId, (tenantDb) =>
        clonePlatformCourseIntoTenant(tenantDb, selection.tenantId, snapshot, selection.requestedByUserId),
      );

      const [updated] = await request.superAdminDb!
        .update(marketplaceSelections)
        .set({
          status: "fulfilled",
          clonedCourseId: courseId,
          resolvedBySuperAdminId: request.superAdmin!.id,
          resolvedAt: new Date(),
          updatedAt: new Date(),
          // The version at the moment of this clone, so it starts "caught up" rather than flagged for an update.
          appliedPlatformCourseVersion: snapshot.course.version,
        })
        .where(eq(marketplaceSelections.id, id))
        .returning();

      return reply.code(200).send({ success: true, data: updated });
    },
  );
};

export default adminMarketplaceSelectionRoutes;
