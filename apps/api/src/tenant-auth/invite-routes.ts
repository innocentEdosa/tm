import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { hashPassword } from "../platform-auth/password";
import { generateSessionToken, hashSessionToken, sessionExpiryFromNow } from "../platform-auth/session";
import { resolveTenantBySubdomain } from "../tenant-routing/resolve-tenant";
import { isChannelAvailable } from "../messaging/registry";
import { authCodeConfig } from "./auth-config";
import { serializeTenantUserCookie } from "./cookies";
import { clientIp } from "./client-ip";
import { maskPhone } from "./identifier";
import { hashInviteCode, isWellFormedInviteCode } from "./invite-links";
import { AuthCodeConfigError, issueCode, verifyCode } from "./login-code-service";
import { guardAuthedSend } from "./phone-routes";
import { recordAuthEvent } from "./record-auth-event";
import { CODE_UNAVAILABLE, deliverCode } from "./request-code";
import { ThrottleUnavailableError, withinLimit } from "./throttle";
import { pgErrorCode } from "./create-team-member";

const INVALID_LINK = { success: false, message: "This link is invalid or has expired. Ask your administrator to send a new one." };
const INVALID_CODE = { success: false, message: "That code is invalid or has expired. Request a new one and try again." };
const MIN_PASSWORD_LENGTH = 8;

interface LinkContext {
  linkId: string;
  userId: string;
  fullName: string;
  phone: string;
  phoneVerified: boolean;
  mustChangePassword: boolean;
}

/** Looks up a live link (unused, not replaced, not expired) for an active member who has a number and has
 * not activated their account yet — once they set a password by any route, the link is dead. Every
 * "no" collapses into the same `null`, so a response never says why a link didn't work. */
async function findLiveLink(client: PoolClient, tenantId: string, code: unknown): Promise<LinkContext | null> {
  if (!isWellFormedInviteCode(code)) return null;
  const { rows } = await client.query<{
    link_id: string;
    user_id: string;
    full_name: string;
    phone: string | null;
    phone_verified_at: Date | null;
    must_change_password: boolean;
  }>(
    `SELECT l.id AS link_id, u.id AS user_id, u.full_name, u.phone, u.phone_verified_at, u.must_change_password
     FROM member_invite_links l JOIN users u ON u.id = l.user_id
     WHERE l.tenant_id = $1 AND l.token_hash = $2
       AND l.used_at IS NULL AND l.invalidated_at IS NULL AND l.expires_at > now()
       AND u.archived_at IS NULL AND u.must_change_password = true`,
    [tenantId, hashInviteCode(code)],
  );
  const row = rows[0];
  if (!row || !row.phone) return null;
  return {
    linkId: row.link_id,
    userId: row.user_id,
    fullName: row.full_name,
    phone: row.phone,
    phoneVerified: row.phone_verified_at !== null,
    mustChangePassword: row.must_change_password,
  };
}

/**
 * The page behind the SMS invitation link (`/i/<code>`): verify the number with an SMS code and, for a
 * member who hasn't set one yet, choose a password — then they're signed in. Public routes, so every one
 * resolves the tenant from the subdomain first, is throttled per IP, and answers a bad link identically
 * whatever the reason. The link alone grants nothing; the code texted to the number is the proof.
 */
const inviteRoutes: FastifyPluginAsync = async (fastify) => {
  async function open(
    request: FastifyRequest<{ Querystring: { subdomain?: string }; Params: { code: string } }>,
    reply: FastifyReply,
  ): Promise<{ client: PoolClient; tenantId: string; tenantName: string } | null> {
    const { subdomain } = request.query;
    if (!subdomain) {
      void reply.code(404).send(INVALID_LINK);
      return null;
    }
    const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
    if (resolved.state !== "valid" || !resolved.tenantId) {
      void reply.code(404).send(INVALID_LINK);
      return null;
    }
    const ip = clientIp(request);
    try {
      if (ip && !(await withinLimit(`invite:ip:${resolved.tenantId}:${ip}`, authCodeConfig.verifyPerIpPerHour(), 3600))) {
        void reply.code(429).send({ success: false, message: "Too many attempts. Please try again later." });
        return null;
      }
    } catch (err) {
      if (err instanceof ThrottleUnavailableError) {
        void reply.code(503).send(CODE_UNAVAILABLE);
        return null;
      }
      throw err;
    }
    const client = await fastify.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [resolved.tenantId]);
    } catch (err) {
      client.release();
      throw err;
    }
    return { client, tenantId: resolved.tenantId, tenantName: resolved.tenantName ?? subdomain };
  }

  // What the page shows before anything is sent.
  fastify.get<{ Querystring: { subdomain?: string }; Params: { code: string } }>("/tenant-auth/invite/:code", async (request, reply) => {
    const ctx = await open(request, reply);
    if (!ctx) return reply;
    try {
      const link = await findLiveLink(ctx.client, ctx.tenantId, request.params.code);
      await ctx.client.query("COMMIT");
      if (!link) return reply.code(404).send(INVALID_LINK);
      return reply.code(200).send({
        success: true,
        data: {
          companyName: ctx.tenantName,
          firstName: link.fullName.split(" ")[0] ?? link.fullName,
          maskedPhone: maskPhone(link.phone),
          needsPassword: link.mustChangePassword,
        },
      });
    } catch (err) {
      await ctx.client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      ctx.client.release();
    }
  });

  // "Send code" — only ever on the member's own tap, never on page load.
  fastify.post<{ Querystring: { subdomain?: string }; Params: { code: string } }>("/tenant-auth/invite/:code/send-code", async (request, reply) => {
    if (!authCodeConfig.hmacSecret()) return reply.code(503).send(CODE_UNAVAILABLE);
    const ctx = await open(request, reply);
    if (!ctx) return reply;
    try {
      const link = await findLiveLink(ctx.client, ctx.tenantId, request.params.code);
      if (!link) {
        await ctx.client.query("COMMIT");
        return reply.code(404).send(INVALID_LINK);
      }
      if (!isChannelAvailable("sms")) {
        await ctx.client.query("COMMIT");
        return reply.code(503).send(CODE_UNAVAILABLE);
      }
      const blocked = await guardAuthedSend(ctx.tenantId, link.userId, "phone_verify");
      if (blocked) {
        await ctx.client.query("COMMIT");
        return reply.code(blocked.status).send(blocked.body);
      }
      const issued = await issueCode(ctx.client, {
        tenantId: ctx.tenantId,
        userId: link.userId,
        purpose: "phone_verify",
        channel: "sms",
        identifier: link.phone,
        target: link.phone,
      });
      await recordAuthEvent(ctx.client, request, {
        tenantId: ctx.tenantId,
        userId: link.userId,
        event: "code_sent",
        channel: "sms",
        identifierMasked: maskPhone(link.phone),
        detail: "invite_phone_verify",
      });
      await ctx.client.query("COMMIT");
      void deliverCode(fastify, request, {
        tenantId: ctx.tenantId,
        userId: link.userId,
        purpose: "phone_verify",
        channel: "sms",
        to: link.phone,
        code: issued.code,
        ttlMinutes: Math.max(1, Math.round(authCodeConfig.ttlSeconds() / 60)),
        masked: maskPhone(link.phone),
      });
      return reply.code(200).send({
        success: true,
        data: {
          challengeId: issued.challengeId,
          destination: maskPhone(link.phone),
          expiresInSeconds: authCodeConfig.ttlSeconds(),
          resendAfterSeconds: authCodeConfig.resendCooldownSeconds(),
        },
      });
    } catch (err) {
      await ctx.client.query("ROLLBACK").catch(() => {});
      if (err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
      throw err;
    } finally {
      ctx.client.release();
    }
  });

  // Verify the number, set the password if the member still needs one, and sign them in.
  fastify.post<{
    Querystring: { subdomain?: string };
    Params: { code: string };
    Body: { challengeId?: string; code?: string; newPassword?: string };
  }>("/tenant-auth/invite/:code/complete", async (request, reply) => {
    const { challengeId, code, newPassword } = request.body ?? {};
    if (typeof challengeId !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code)) {
      return reply.code(401).send(INVALID_CODE);
    }
    const ctx = await open(request, reply);
    if (!ctx) return reply;
    try {
      const link = await findLiveLink(ctx.client, ctx.tenantId, request.params.code);
      if (!link) {
        await ctx.client.query("COMMIT");
        return reply.code(404).send(INVALID_LINK);
      }
      // Checked before the code is consumed, so a too-short password never burns a good code.
      if (link.mustChangePassword && (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH)) {
        await ctx.client.query("COMMIT");
        return reply.code(422).send({ success: false, message: `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.` });
      }

      const outcome = await verifyCode(ctx.client, { tenantId: ctx.tenantId, challengeId, purpose: "phone_verify", code });
      if (!outcome.ok || outcome.userId !== link.userId || outcome.target !== link.phone) {
        await ctx.client.query("COMMIT"); // keep the consumed attempt
        return reply.code(401).send(INVALID_CODE);
      }

      try {
        await ctx.client.query("SAVEPOINT verify_phone");
        await ctx.client.query(`UPDATE users SET phone_verified_at = COALESCE(phone_verified_at, now()), updated_at = now() WHERE id = $1`, [link.userId]);
        await ctx.client.query("RELEASE SAVEPOINT verify_phone");
      } catch (err) {
        // Another member of this workspace already verified this exact number (partial unique index).
        if (pgErrorCode(err) === "23505" || (err as { code?: string }).code === "23505") {
          await ctx.client.query("ROLLBACK").catch(() => {});
          return reply.code(409).send({ success: false, message: "This phone number is already verified on another account in this workspace. Ask your administrator for help." });
        }
        throw err;
      }

      if (link.mustChangePassword && typeof newPassword === "string") {
        await ctx.client.query(
          `UPDATE users SET password_hash = $1, must_change_password = false, otp_expires_at = NULL, failed_login_count = 0, locked_until = NULL WHERE id = $2`,
          [await hashPassword(newPassword), link.userId],
        );
      }
      await ctx.client.query(`UPDATE member_invite_links SET used_at = now() WHERE id = $1`, [link.linkId]);

      const token = generateSessionToken();
      await ctx.client.query(`INSERT INTO user_sessions (tenant_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)`, [
        ctx.tenantId,
        link.userId,
        hashSessionToken(token),
        sessionExpiryFromNow(),
      ]);
      await recordAuthEvent(ctx.client, request, {
        tenantId: ctx.tenantId,
        userId: link.userId,
        event: "phone_verified",
        channel: "sms",
        identifierMasked: maskPhone(link.phone),
        detail: link.mustChangePassword ? "invite_set_password" : "invite",
      });
      await ctx.client.query("COMMIT");
      reply.header("set-cookie", serializeTenantUserCookie(token, 8 * 60 * 60));
      return reply.code(200).send({ success: true });
    } catch (err) {
      await ctx.client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      ctx.client.release();
    }
  });
};

export default inviteRoutes;
