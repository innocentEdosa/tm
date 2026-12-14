import type { FastifyPluginAsync } from "fastify";
import { authCodeConfig } from "./auth-config";
import { maskEmail, normalizeEmail } from "./identifier";
import { AuthCodeConfigError, issueCode, verifyCode } from "./login-code-service";
import { pgErrorCode } from "./create-team-member";
import { guardAuthedSend } from "./phone-routes";
import { recordAuthEvent } from "./record-auth-event";
import { CODE_UNAVAILABLE, deliverCode } from "./request-code";
import { requireTenantUserSession } from "./require-tenant-user-session";

const INVALID_CODE = { success: false, message: "That code is invalid or has expired. Request a new one and try again." };
const EMAIL_IN_USE = { success: false, message: "That email address is already in use in this workspace." };

/**
 * "Verify your email": a signed-in member proves they own an address by entering a code sent to it. Covers
 * both a member with no email yet (phone-only staff adding one) and one whose address was typed by an admin
 * and never proven. Only a VERIFIED address receives notification emails (permissions/require-permission.ts,
 * tna-assignment-mailer.ts). A verified address can't be changed here.
 */
const tenantEmailRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: { email?: string } }>("/tenant-auth/email/start", { preHandler: [requireTenantUserSession()] }, async (request, reply) => {
    const { id: userId, tenantId } = request.user!;
    if (!authCodeConfig.hmacSecret()) return reply.code(503).send(CODE_UNAVAILABLE);

    const client = await fastify.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const user = (
        await client.query<{ email: string | null; email_verified_at: Date | null }>("SELECT email, email_verified_at FROM users WHERE id = $1", [userId])
      ).rows[0];
      if (!user) {
        await client.query("COMMIT");
        return reply.code(401).send({ success: false, message: "Not authenticated" });
      }
      if (user.email && user.email_verified_at) {
        await client.query("COMMIT");
        return reply.code(409).send({ success: false, message: "Your email address is already verified." });
      }

      const target = request.body?.email !== undefined ? normalizeEmail(request.body.email) : user.email;
      if (!target) {
        await client.query("COMMIT");
        return reply.code(400).send({ success: false, message: "Enter a valid email address." });
      }
      if (target !== user.email) {
        const taken = await client.query("SELECT 1 FROM users WHERE tenant_id = $1 AND email = $2 AND id <> $3", [tenantId, target, userId]);
        if ((taken.rowCount ?? 0) > 0) {
          await client.query("COMMIT");
          return reply.code(409).send(EMAIL_IN_USE);
        }
      }

      const blocked = await guardAuthedSend(tenantId, userId, "email_verify");
      if (blocked) {
        await client.query("COMMIT");
        return reply.code(blocked.status).send(blocked.body);
      }

      // Nothing is written to the user row yet: the address lives on the challenge (`target`) and only replaces
      // the account's email once the code is confirmed, so an abandoned attempt changes nothing.
      const issued = await issueCode(client, { tenantId, userId, purpose: "email_verify", channel: "email", identifier: target, target });
      await recordAuthEvent(client, request, { tenantId, userId, event: "code_sent", channel: "email", identifierMasked: maskEmail(target), detail: "email_verify" });
      await client.query("COMMIT");
      void deliverCode(fastify, request, {
        tenantId,
        userId,
        purpose: "email_verify",
        channel: "email",
        to: target,
        code: issued.code,
        ttlMinutes: Math.max(1, Math.round(authCodeConfig.ttlSeconds() / 60)),
        masked: maskEmail(target),
      });
      return reply.code(200).send({
        success: true,
        data: {
          challengeId: issued.challengeId,
          destination: maskEmail(target),
          expiresInSeconds: authCodeConfig.ttlSeconds(),
          resendAfterSeconds: authCodeConfig.resendCooldownSeconds(),
        },
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
      throw err;
    } finally {
      client.release();
    }
  });

  fastify.post<{ Body: { challengeId?: string; code?: string } }>("/tenant-auth/email/confirm", { preHandler: [requireTenantUserSession()] }, async (request, reply) => {
    const { id: userId, tenantId } = request.user!;
    const { challengeId, code } = request.body ?? {};
    if (typeof challengeId !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code)) {
      return reply.code(401).send(INVALID_CODE);
    }

    const client = await fastify.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const outcome = await verifyCode(client, { tenantId, challengeId, purpose: "email_verify", code });
      if (!outcome.ok || outcome.userId !== userId || !outcome.target) {
        await client.query("COMMIT"); // keep the consumed attempt
        return reply.code(401).send(INVALID_CODE);
      }
      try {
        await client.query("SAVEPOINT save_email");
        await client.query("UPDATE users SET email = $1, email_verified_at = now(), updated_at = now() WHERE id = $2", [outcome.target, userId]);
        await client.query("RELEASE SAVEPOINT save_email");
      } catch (err) {
        if (pgErrorCode(err) === "23505" || (err as { code?: string }).code === "23505") {
          await client.query("ROLLBACK").catch(() => {});
          return reply.code(409).send(EMAIL_IN_USE);
        }
        throw err;
      }
      await recordAuthEvent(client, request, { tenantId, userId, event: "email_verified", channel: "email", identifierMasked: maskEmail(outcome.target) });
      await client.query("COMMIT");
      return reply.code(200).send({ success: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
      throw err;
    } finally {
      client.release();
    }
  });
};

export default tenantEmailRoutes;
