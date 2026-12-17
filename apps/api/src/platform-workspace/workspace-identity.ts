import fp from "fastify-plugin";
import type { FastifyPluginAsync } from "fastify";
import { ensureWorkspaceActor } from "./workspace";

export const WORKSPACE_PREFIX = "/platform-workspace";

/**
 * The only bridge between a Super Admin session and the tenant route code. For a request under
 * `/platform-workspace`, `request.user` is set to the Super Admin's stand-in user inside the hidden Platform
 * workspace; `tenant-context.ts` then opens the workspace-scoped transaction exactly as it does for any tenant
 * user. Everything downstream (permission checks, RLS, the course/AI/SCORM code) is the unchanged tenant code.
 *
 * Fails closed: whatever `request.user` another hook set (e.g. a tenant cookie plus a `?subdomain=` param) is
 * discarded first, so a tenant user can never reach the workspace, and no Super Admin session means 401.
 * Must be registered AFTER `super-admin-context` and BEFORE `tenant-context`.
 */
const workspaceIdentityPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0];
    if (path !== WORKSPACE_PREFIX && !path.startsWith(`${WORKSPACE_PREFIX}/`)) return;

    request.user = undefined;
    request.mustChangePassword = false;
    if (!request.superAdmin) {
      return reply.code(401).send({ success: false, message: "Unauthorized" });
    }
    const actor = await ensureWorkspaceActor(fastify.pg.pool, request.superAdmin);
    request.user = { id: actor.userId, tenantId: actor.tenantId };
  });
};

export default fp(workspaceIdentityPlugin, { name: "platform-workspace-identity" });
