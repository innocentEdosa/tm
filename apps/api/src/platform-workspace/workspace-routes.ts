import type { FastifyPluginAsync } from "fastify";
import { publishPlatformCourseChanges } from "./publish-changes";
import tenantCourseRoutes from "../courses/tenant-course-routes";
import tenantCourseAuthorRoutes from "../courses/tenant-course-author-routes";
import tenantCourseContentRoutes from "../course-content/tenant-course-content-routes";
import tenantAttachmentRoutes from "../attachments/tenant-attachment-routes";
import tenantVideoUploadRoutes from "../attachments/tenant-video-upload-routes";
import tenantScormUploadRoutes from "../scorm/tenant-scorm-upload-routes";
import tenantScormRuntimeRoutes from "../scorm/tenant-scorm-runtime-routes";
import courseDraftRoutes from "../ai/course-draft/routes";
import assessmentGenerationRoutes from "../ai/assessment-generation-routes";
import videoGenerationRoutes from "../ai/video-generation-routes";
import fieldAssistRoutes from "../ai/field-assist-routes";
import { asc } from "drizzle-orm";
import { superAdmins } from "../db/schema/super-admins";

/**
 * Marketplace course authoring: the SAME tenant route plugins a tenant admin uses, mounted a second time under
 * `/platform-workspace` (e.g. `/platform-workspace/tenant/courses`). `workspace-identity.ts` turns the Super Admin
 * session into a workspace user before any of them runs, so they behave exactly as they do for a tenant — the
 * course, AI-draft, SCORM, video and file code exists once, and a new feature there reaches both sides.
 *
 * Deliberately NOT mounted: anything about learners, assignments, reviews, progress, TNA, business objectives or
 * the team — a marketplace course has none of those until a tenant clones it.
 */
const platformWorkspaceRoutes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(tenantCourseRoutes);
  await fastify.register(tenantCourseAuthorRoutes);
  await fastify.register(tenantCourseContentRoutes);
  await fastify.register(tenantAttachmentRoutes);
  await fastify.register(tenantVideoUploadRoutes);
  await fastify.register(tenantScormUploadRoutes);
  await fastify.register(tenantScormRuntimeRoutes);
  await fastify.register(courseDraftRoutes);
  await fastify.register(assessmentGenerationRoutes);
  await fastify.register(videoGenerationRoutes);
  await fastify.register(fieldAssistRoutes);

  // Who can be credited as an author besides a typed-in name: the platform's own operators.
  fastify.get("/tenant/platform-admins", async (request, reply) => {
    if (!request.superAdmin) return reply.code(401).send({ success: false, message: "Unauthorized" });
    const rows = await request.superAdminDb!.select({ id: superAdmins.id, name: superAdmins.name, email: superAdmins.email }).from(superAdmins).orderBy(asc(superAdmins.name));
    return { success: true, data: rows };
  });

  // After any successful write, publish the courses it touched (version bump + tenant notification). Runs
  // after the response is sent and the workspace transaction has committed (tenant-context.ts commits in onSend).
  fastify.addHook("onResponse", async (request, reply) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    if (reply.statusCode >= 400 || !request.superAdmin) return;
    await publishPlatformCourseChanges(fastify.pg.pool, request.superAdmin.id, request.log);
  });
};

export default platformWorkspaceRoutes;
