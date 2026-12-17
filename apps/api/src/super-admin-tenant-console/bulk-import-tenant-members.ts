import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { tenants } from "../db/schema/tenants";
import { teamImportJobs } from "../db/schema/team-import";
import { TenantNotFoundError } from "./errors";
import type { BulkImportRowInput } from "../tenant-auth/bulk-import-job-runner";

export interface TenantBulkImportJob {
  id: string;
  status: "processing" | "completed";
  totalRows: number;
  processedRows: number;
  createdAt: Date;
}

export interface TenantBulkImportJobDetail {
  status: "processing" | "completed";
  totalRows: number;
  processedRows: number;
  results: unknown;
}

/**
 * contracts: `POST /tenants/:id/members/bulk-import` (Super Admin Tenant Console). `db` must be
 * `request.superAdminDb` — exercises `team_import_jobs`'s own `super_admin_full_access` RLS policy
 * (migration 0192), mirroring every other write in this module. Creates the job row only, mirroring
 * the tenant-side `POST /tenant-auth/team/bulk-import`'s own "insert job, reply 202, run the slow
 * part in a detached background function" split — the route handler does the reply/detach, this just
 * does the one DB write plus the tenant-name lookup the background `runBulkImportJob`
 * (tenant-auth/bulk-import-job-runner.ts) needs but can't fetch itself (it never touches
 * `request.superAdminDb`, same reasoning as the tenant-side route's own doc comment: that connection
 * is gone by the time the detached function runs).
 */
export async function createTenantBulkImportJob(
  db: Db,
  params: { tenantId: string; superAdminId: string; rows: BulkImportRowInput[] },
): Promise<{ jobId: string; tenantName: string; tenantSubdomain: string }> {
  const { tenantId, superAdminId, rows } = params;

  const [tenant] = await db.select({ name: tenants.name, subdomain: tenants.subdomain }).from(tenants).where(and(eq(tenants.id, tenantId), eq(tenants.isPlatformWorkspace, false)));
  if (!tenant) {
    throw new TenantNotFoundError(`No tenant with id ${tenantId}`);
  }

  const [job] = await db
    .insert(teamImportJobs)
    .values({ tenantId, superAdminId, status: "processing", totalRows: rows.length, processedRows: 0, results: [] })
    .returning({ id: teamImportJobs.id });

  return { jobId: job.id, tenantName: tenant.name, tenantSubdomain: tenant.subdomain };
}

/**
 * contracts: `GET /tenants/:id/members/bulk-import/jobs` — the tenant console's own "is an import
 * still running" check, same purpose as the tenant-side team list page's mount-time check, just
 * explicitly filtered by `tenantId` rather than relying on `request.tenantDb`'s ambient RLS scoping
 * (this connection has none — `request.superAdminDb` is pinned to the nil UUID, research.md §1
 * precedent throughout this module). Not scoped to the triggering Super Admin alone, for the same
 * reason the tenant-side route isn't scoped to one tenant admin: a bulk import another Super Admin
 * started against this same tenant still affects what this console shows.
 */
export async function listTenantBulkImportJobs(
  db: Db,
  params: { tenantId: string; status?: string },
): Promise<TenantBulkImportJob[]> {
  const conditions = [eq(teamImportJobs.tenantId, params.tenantId)];
  if (params.status) conditions.push(eq(teamImportJobs.status, params.status));

  const rows = await db
    .select({
      id: teamImportJobs.id,
      status: teamImportJobs.status,
      totalRows: teamImportJobs.totalRows,
      processedRows: teamImportJobs.processedRows,
      createdAt: teamImportJobs.createdAt,
    })
    .from(teamImportJobs)
    .where(and(...conditions))
    .orderBy(desc(teamImportJobs.createdAt))
    .limit(5);

  return rows as TenantBulkImportJob[];
}

/**
 * contracts: `GET /tenants/:id/members/bulk-import/jobs/:jobId` — the console's own polling target.
 * Filtered by BOTH `tenantId` and `jobId`, unlike the tenant-side equivalent (which relies on
 * `request.tenantDb`'s RLS to make a cross-tenant job id simply not exist from the caller's point of
 * view) — `request.superAdminDb` has no such ambient scoping, so a stray/guessed job id from a
 * different tenant must be rejected explicitly here instead.
 */
export async function getTenantBulkImportJob(
  db: Db,
  params: { tenantId: string; jobId: string },
): Promise<TenantBulkImportJobDetail | null> {
  const [job] = await db
    .select({
      status: teamImportJobs.status,
      totalRows: teamImportJobs.totalRows,
      processedRows: teamImportJobs.processedRows,
      results: teamImportJobs.results,
    })
    .from(teamImportJobs)
    .where(and(eq(teamImportJobs.tenantId, params.tenantId), eq(teamImportJobs.id, params.jobId)));

  return (job as TenantBulkImportJobDetail | undefined) ?? null;
}
