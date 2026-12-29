import type { FastifyPluginAsync } from "fastify";
import { and, eq } from "drizzle-orm";
import { withTenantConnection } from "../../db/with-tenant-connection";
import { videoGenerationJobs } from "../../db/schema/video-generation";
import { verifyFalWebhook } from "./fal-client";
import { runVideoWorkerTick } from "./video-worker";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /webhooks/fal/video/:tenantId/:jobId — fal calls this when any request belonging to a video job
 * finishes. The body is not trusted for anything: it only proves (by signature) that fal says
 * something finished, so the job is pulled forward and the worker re-reads the real state from fal.
 * Lives in its own plugin so the raw body (needed to check the signature) can be captured without
 * changing JSON parsing for any other route.
 */
const falWebhookRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  fastify.post<{ Params: { tenantId: string; jobId: string } }>("/webhooks/fal/video/:tenantId/:jobId", async (request, reply) => {
    const { tenantId, jobId } = request.params;
    if (!UUID.test(tenantId) || !UUID.test(jobId)) return reply.code(404).send({ success: false });
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.from("");
    if (!(await verifyFalWebhook(request.headers, rawBody))) return reply.code(401).send({ success: false, message: "Invalid signature" });

    const pool = fastify.pg.pool;
    await withTenantConnection(pool, tenantId, (db) =>
      db
        .update(videoGenerationJobs)
        .set({ nextCheckAt: new Date() })
        .where(and(eq(videoGenerationJobs.id, jobId), eq(videoGenerationJobs.status, "pending"))),
    );
    // Don't make fal wait for the step: acknowledge, then advance this tenant's due jobs.
    void runVideoWorkerTick(pool, fastify.log, { tenantIds: [tenantId] }).catch((err) => fastify.log.error({ err, jobId }, "AI video generation: webhook-triggered tick failed"));
    return { success: true };
  });
};

export default falWebhookRoutes;
