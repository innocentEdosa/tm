import type { FastifyPluginAsync } from "fastify";
import { desc, eq } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requirePermission } from "../permissions/require-permission";
import { videoGenerationJobs } from "../db/schema/video-generation";
import { isVideoAvailable, listSelectableVideoModels, listVideoStyles, pickRandomVideoLook, resolveVideoModel } from "./video/video-settings";
import { stateForRetry } from "./video/video-worker";

/**
 * AI Video-Lesson Generation — the status/polling surface for video jobs, plus retry. The rendering
 * itself is done by the video worker (`video/video-worker.ts`), which advances jobs straight from the
 * database; nothing here runs a render, so a restart can never strand one.
 */
const videoGenerationRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /tenant/ai/video-generation/status — lets the wizard hide "Video-based course" outright when
  // video can't be produced, per this feature's own "hide, don't silently substitute" requirement.
  fastify.get("/tenant/ai/video-generation/status", { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] }, async (request) => {
    const configured = isVideoAvailable() && pickRandomVideoLook() !== null;
    const model = configured ? await resolveVideoModel(request.tenantDb, request.user!.tenantId) : null;
    return {
      success: true,
      data: {
        configured,
        model: model ? { id: model.id, label: model.label } : null,
        availableModels: configured ? listSelectableVideoModels() : [],
        styles: configured ? listVideoStyles() : [],
      },
    };
  });

  // GET /tenant/ai/video-generation/jobs?contentItemId= — the course editor's "is this lesson still
  // generating, or did it fail" check, scoped to one lesson. Newest first so a retried job always wins
  // over a stale failed one for display purposes.
  fastify.get<{ Querystring: { contentItemId?: string } }>(
    "/tenant/ai/video-generation/jobs",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      if (!request.query.contentItemId?.trim()) {
        return reply.code(400).send({ success: false, message: "contentItemId is required" });
      }
      const rows = await request.tenantDb
        .select({ id: videoGenerationJobs.id, status: videoGenerationJobs.status, errorMessage: videoGenerationJobs.errorMessage, createdAt: videoGenerationJobs.createdAt })
        .from(videoGenerationJobs)
        .where(eq(videoGenerationJobs.contentItemId, request.query.contentItemId))
        .orderBy(desc(videoGenerationJobs.createdAt))
        .limit(5);
      return { success: true, data: rows };
    },
  );

  // GET /tenant/ai/video-generation/jobs/:jobId — the polling target while a specific job is in flight.
  // No explicit tenant check needed — RLS does the scoping, same as `assessment-generation-routes.ts`.
  fastify.get<{ Params: { jobId: string } }>(
    "/tenant/ai/video-generation/jobs/:jobId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const [job] = await request.tenantDb
        .select({ status: videoGenerationJobs.status, errorMessage: videoGenerationJobs.errorMessage })
        .from(videoGenerationJobs)
        .where(eq(videoGenerationJobs.id, request.params.jobId));
      if (!job) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      return { success: true, data: job };
    },
  );

  // POST /tenant/ai/video-generation/jobs/:jobId/retry — the editor's "Retry generation" on a failed
  // lesson. It RESUMES the same job: scenes that already rendered are kept, so a retry never pays twice
  // for work that already succeeded. The art style and voice stay the same, keeping the course consistent.
  fastify.post<{ Params: { jobId: string } }>(
    "/tenant/ai/video-generation/jobs/:jobId/retry",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const [job] = await request.tenantDb.select().from(videoGenerationJobs).where(eq(videoGenerationJobs.id, request.params.jobId));
      if (!job) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (job.status !== "failed") {
        return reply.code(400).send({ success: false, message: "Only a failed job can be retried." });
      }
      await request.tenantDb
        .update(videoGenerationJobs)
        .set({
          status: "pending",
          errorMessage: null,
          state: stateForRetry(job),
          attempts: job.attempts + 1,
          nextCheckAt: new Date(),
          leaseUntil: null,
          updatedAt: new Date(),
        })
        .where(eq(videoGenerationJobs.id, job.id));
      reply.code(202);
      return { success: true, data: { jobId: job.id } };
    },
  );
};

export default videoGenerationRoutes;
