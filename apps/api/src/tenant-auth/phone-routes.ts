import type { FastifyPluginAsync } from "fastify";
import { hashPassword, verifyPassword } from "../platform-auth/password";
import { resolveTenantBySubdomain } from "../tenant-routing/resolve-tenant";
import { availableChannels, isChannelAvailable } from "../messaging/registry";
import type { MessageChannel } from "../messaging/types";
import { authCodeConfig } from "./auth-config";
import { clientIp } from "./client-ip";
import { getTenantAuthSettings } from "./enabled-methods";
import { maskPhone, normalizePhone } from "./identifier";
import { AuthCodeConfigError, issueCode, verifyCode } from "./login-code-service";
import { recordAuthEvent } from "./record-auth-event";
import { CODE_UNAVAILABLE, deliverCode } from "./request-code";
import { requireTenantUserSession } from "./require-tenant-user-session";
import { ThrottleUnavailableError, getThrottleStore, withinLimit } from "./throttle";

const INVALID_CODE = { success: false, message: "That code is invalid or has expired. Request a new one and try again." };
const NUMBER_UNUSABLE = { success: false, message: "That phone number can't be used for this account." };

/** Cooldown + per-user daily cap shared by every authenticated code send. Returns a failure reply payload or null. */
export async function guardAuthedSend(tenantId: string, userId: string, purpose: string) {
  const store = getThrottleStore();
  const cooldownKey = `authcode:cd:user:${tenantId}:${userId}:${purpose}`;
  if (!(await store.setIfAbsent(cooldownKey, authCodeConfig.resendCooldownSeconds()))) {
    const wait = Math.max(1, await store.ttl(cooldownKey));
    return { status: 429, body: { success: false, message: `Please wait ${wait} seconds before requesting another code.`, retryAfterSeconds: wait } };
  }
  const ok =
    (await withinLimit(`authcode:send:acct:${tenantId}:${userId}`, authCodeConfig.sendPerAccountPerDay(), 86400)) &&
    (await withinLimit(`authcode:send:tenant:${tenantId}`, authCodeConfig.sendPerTenantPerDay(), 86400));
  return ok ? null : { status: 429, body: { success: false, message: "Too many code requests. Please try again later." } };
}

/** Phone ownership proof, phone changes, and password reset by code. */
const tenantPhoneRoutes: FastifyPluginAsync = async (fastify) => {
  // ---- password reset by code (phone accounts) -------------------------------------------------
  fastify.post<{ Querystring: { subdomain?: string }; Body: { challengeId?: string; code?: string; newPassword?: string } }>(
    "/tenant-auth/reset-password-code",
    async (request, reply) => {
      const { subdomain } = request.query;
      const { challengeId, code, newPassword } = request.body ?? {};
      if (!subdomain || typeof challengeId !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code) || !newPassword) {
        return reply.code(401).send(INVALID_CODE);
      }
      const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
      if (resolved.state !== "valid" || !resolved.tenantId) return reply.code(401).send(INVALID_CODE);
      const tenantId = resolved.tenantId;

      const ip = clientIp(request);
      try {
        if (ip && !(await withinLimit(`authcode:verify:ip:${tenantId}:${ip}`, authCodeConfig.verifyPerIpPerHour(), 3600))) {
          return reply.code(429).send({ success: false, message: "Too many attempts. Please try again later." });
        }
      } catch (err) {
        if (err instanceof ThrottleUnavailableError) return reply.code(503).send(CODE_UNAVAILABLE);
        throw err;
      }

      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const outcome = await verifyCode(client, { tenantId, challengeId, purpose: "password_reset", code });
        if (!outcome.ok) {
          await client.query("COMMIT");
          return reply.code(401).send(INVALID_CODE);
        }
        if (!(await getTenantAuthSettings(client, tenantId)).methods.includes("phone_password")) {
          await client.query("ROLLBACK");
          return reply.code(403).send({ success: false, message: "This sign-in method isn't enabled for your organization." });
        }
        // Like the emailed-link reset: leaves must_change_password alone, clears any lapsed OTP expiry.
        await client.query("UPDATE users SET password_hash = $1, otp_expires_at = NULL WHERE id = $2 AND tenant_id = $3", [
          await hashPassword(newPassword),
          outcome.userId,
          tenantId,
        ]);
        await recordAuthEvent(client, request, { tenantId, userId: outcome.userId, event: "password_reset", channel: outcome.channel });
        await client.query("COMMIT");
        return reply.code(200).send({ success: true });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if (err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // ---- authenticated: prove or change the signed-in user's phone number ------------------------
  /** Channel used to prove a number: the tenant's chosen phone-code channel, else whatever is available. */
  async function verificationChannel(tenantId: string, preferred: MessageChannel | null): Promise<MessageChannel | null> {
    const channel = preferred ?? availableChannels()[0] ?? null;
    return channel && isChannelAvailable(channel) ? channel : null;
  }

  fastify.post(
    "/tenant-auth/phone/reauth-code",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { id: userId, tenantId } = request.user!;
      if (!authCodeConfig.hmacSecret()) return reply.code(503).send(CODE_UNAVAILABLE);
      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const user = (await client.query<{ phone: string | null; phone_verified_at: Date | null }>("SELECT phone, phone_verified_at FROM users WHERE id = $1", [userId])).rows[0];
        if (!user?.phone || !user.phone_verified_at) {
          await client.query("COMMIT");
          return reply.code(409).send({ success: false, message: "You don't have a verified phone number to confirm with." });
        }
        const settings = await getTenantAuthSettings(client, tenantId);
        const channel = await verificationChannel(tenantId, settings.phoneCodeChannel);
        if (!channel) {
          await client.query("COMMIT");
          return reply.code(503).send(CODE_UNAVAILABLE);
        }
        const blocked = await guardAuthedSend(tenantId, userId, "phone_change");
        if (blocked) {
          await client.query("COMMIT");
          return reply.code(blocked.status).send(blocked.body);
        }
        const issued = await issueCode(client, { tenantId, userId, purpose: "phone_change", channel, identifier: user.phone, target: null });
        await recordAuthEvent(client, request, { tenantId, userId, event: "code_sent", channel, identifierMasked: maskPhone(user.phone), detail: "phone_reauth" });
        await client.query("COMMIT");
        void deliverCode(fastify, request, {
          tenantId, userId, purpose: "phone_change", channel, to: user.phone, code: issued.code,
          ttlMinutes: Math.max(1, Math.round(authCodeConfig.ttlSeconds() / 60)), masked: maskPhone(user.phone),
        });
        return reply.code(200).send({
          success: true,
          data: { challengeId: issued.challengeId, channel, destination: maskPhone(user.phone), expiresInSeconds: authCodeConfig.ttlSeconds(), resendAfterSeconds: authCodeConfig.resendCooldownSeconds() },
        });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if (err instanceof ThrottleUnavailableError || err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
        throw err;
      } finally {
        client.release();
      }
    },
  );

  fastify.post<{
    Body: { phone?: string; password?: string; reauthChallengeId?: string; reauthCode?: string };
  }>("/tenant-auth/phone/start", { preHandler: [requireTenantUserSession()] }, async (request, reply) => {
    const { id: userId, tenantId } = request.user!;
    const phone = normalizePhone(request.body?.phone);
    if (!phone) {
      return reply.code(400).send({ success: false, message: "Enter a valid phone number including the country code." });
    }
    if (!authCodeConfig.hmacSecret()) return reply.code(503).send(CODE_UNAVAILABLE);

    const client = await fastify.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const user = (
        await client.query<{ phone: string | null; phone_verified_at: Date | null; password_hash: string | null }>(
          "SELECT phone, phone_verified_at, password_hash FROM users WHERE id = $1",
          [userId],
        )
      ).rows[0];
      if (!user) {
        await client.query("COMMIT");
        return reply.code(401).send({ success: false, message: "Not authenticated" });
      }
      if (user.phone === phone && user.phone_verified_at) {
        await client.query("COMMIT");
        return reply.code(409).send({ success: false, message: "That number is already verified on your account." });
      }

      // Changing away from a VERIFIED number needs fresh proof it's really them: their password, or a code
      // sent to the number they have now. First-time verification (no verified number yet) doesn't.
      if (user.phone_verified_at) {
        let reauthed = false;
        const password = request.body?.password;
        if (password && user.password_hash) {
          reauthed = await verifyPassword(password, user.password_hash);
        } else if (request.body?.reauthChallengeId && request.body?.reauthCode) {
          const outcome = await verifyCode(client, {
            tenantId,
            challengeId: request.body.reauthChallengeId,
            purpose: "phone_change",
            code: request.body.reauthCode,
          });
          reauthed = outcome.ok && outcome.userId === userId;
        }
        if (!reauthed) {
          await client.query("COMMIT"); // keep any consumed attempt
          return reply.code(401).send({ success: false, message: "Confirm it's you with your password or a code sent to your current number." });
        }
      }

      const settings = await getTenantAuthSettings(client, tenantId);
      const channel = await verificationChannel(tenantId, settings.phoneCodeChannel);
      if (!channel) {
        await client.query("COMMIT");
        return reply.code(503).send(CODE_UNAVAILABLE);
      }
      const blocked = await guardAuthedSend(tenantId, userId, "phone_verify");
      if (blocked) {
        await client.query("COMMIT");
        return reply.code(blocked.status).send(blocked.body);
      }

      // Nothing is written to the user row yet: the number being proven lives on the challenge (`target`) and only
      // replaces the account's current number at /phone/confirm, so abandoning a change never loses a working number.
      const issued = await issueCode(client, { tenantId, userId, purpose: "phone_verify", channel, identifier: phone, target: phone });
      await recordAuthEvent(client, request, { tenantId, userId, event: "code_sent", channel, identifierMasked: maskPhone(phone), detail: "phone_verify" });
      await client.query("COMMIT");
      void deliverCode(fastify, request, {
        tenantId, userId, purpose: "phone_verify", channel, to: phone, code: issued.code,
        ttlMinutes: Math.max(1, Math.round(authCodeConfig.ttlSeconds() / 60)), masked: maskPhone(phone),
      });
      return reply.code(200).send({
        success: true,
        data: { challengeId: issued.challengeId, channel, destination: maskPhone(phone), expiresInSeconds: authCodeConfig.ttlSeconds(), resendAfterSeconds: authCodeConfig.resendCooldownSeconds() },
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof ThrottleUnavailableError || err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
      throw err;
    } finally {
      client.release();
    }
  });

  // Re-sends the verification code for a number the caller is already mid-way through proving. The caller got past
  // any "confirm it's you" step when they started, so it isn't asked again (that proof — e.g. a one-time code —
  // can't be repeated). Only a live challenge of THEIRS can be resent, to the number recorded on it.
  fastify.post<{ Body: { challengeId?: string } }>(
    "/tenant-auth/phone/resend",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { id: userId, tenantId } = request.user!;
      const challengeId = request.body?.challengeId;
      if (typeof challengeId !== "string" || !/^[0-9a-f-]{36}$/i.test(challengeId)) {
        return reply.code(400).send({ success: false, message: "Start again to get a new code." });
      }
      if (!authCodeConfig.hmacSecret()) return reply.code(503).send(CODE_UNAVAILABLE);

      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const prior = (
          await client.query<{ target: string | null }>(
            `SELECT target FROM login_codes
             WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND purpose = 'phone_verify'
               AND used_at IS NULL AND invalidated_at IS NULL`,
            [challengeId, tenantId, userId],
          )
        ).rows[0];
        const phone = prior?.target ? normalizePhone(prior.target) : null;
        if (!phone) {
          await client.query("COMMIT");
          return reply.code(409).send({ success: false, message: "Start again to get a new code." });
        }
        const settings = await getTenantAuthSettings(client, tenantId);
        const channel = await verificationChannel(tenantId, settings.phoneCodeChannel);
        if (!channel) {
          await client.query("COMMIT");
          return reply.code(503).send(CODE_UNAVAILABLE);
        }
        const blocked = await guardAuthedSend(tenantId, userId, "phone_verify");
        if (blocked) {
          await client.query("COMMIT");
          return reply.code(blocked.status).send(blocked.body);
        }
        const issued = await issueCode(client, { tenantId, userId, purpose: "phone_verify", channel, identifier: phone, target: phone });
        await recordAuthEvent(client, request, { tenantId, userId, event: "code_sent", channel, identifierMasked: maskPhone(phone), detail: "phone_verify_resend" });
        await client.query("COMMIT");
        void deliverCode(fastify, request, {
          tenantId, userId, purpose: "phone_verify", channel, to: phone, code: issued.code,
          ttlMinutes: Math.max(1, Math.round(authCodeConfig.ttlSeconds() / 60)), masked: maskPhone(phone),
        });
        return reply.code(200).send({
          success: true,
          data: { challengeId: issued.challengeId, channel, destination: maskPhone(phone), expiresInSeconds: authCodeConfig.ttlSeconds(), resendAfterSeconds: authCodeConfig.resendCooldownSeconds() },
        });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if (err instanceof ThrottleUnavailableError || err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
        throw err;
      } finally {
        client.release();
      }
    },
  );

  fastify.post<{ Body: { challengeId?: string; code?: string } }>(
    "/tenant-auth/phone/confirm",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { id: userId, tenantId } = request.user!;
      const { challengeId, code } = request.body ?? {};
      if (typeof challengeId !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code)) {
        return reply.code(401).send(INVALID_CODE);
      }
      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const outcome = await verifyCode(client, { tenantId, challengeId, purpose: "phone_verify", code });
        // The challenge must belong to the signed-in user and carry the number it proved.
        if (!outcome.ok || outcome.userId !== userId || !outcome.target) {
          await recordAuthEvent(client, request, { tenantId, userId, event: "code_failed", detail: "phone_verify" });
          await client.query("COMMIT");
          return reply.code(401).send(INVALID_CODE);
        }
        try {
          await client.query("SAVEPOINT set_phone");
          await client.query("UPDATE users SET phone = $1, phone_verified_at = now(), updated_at = now() WHERE id = $2", [outcome.target, userId]);
          await client.query("RELEASE SAVEPOINT set_phone");
        } catch (err) {
          await client.query("ROLLBACK TO SAVEPOINT set_phone");
          if ((err as { code?: string }).code === "23505") {
            await client.query("COMMIT");
            return reply.code(409).send(NUMBER_UNUSABLE);
          }
          throw err;
        }
        await recordAuthEvent(client, request, { tenantId, userId, event: "phone_verified", identifierMasked: maskPhone(outcome.target) });
        await client.query("COMMIT");
        return reply.code(200).send({ success: true, data: { phone: maskPhone(outcome.target), verified: true } });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if (err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
        throw err;
      } finally {
        client.release();
      }
    },
  );
};

export default tenantPhoneRoutes;
