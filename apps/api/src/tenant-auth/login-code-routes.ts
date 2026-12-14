import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { resolveTenantBySubdomain } from "../tenant-routing/resolve-tenant";
import { generateSessionToken, hashSessionToken, sessionExpiryFromNow } from "../platform-auth/session";
import { authCodeConfig } from "./auth-config";
import { clientIp } from "./client-ip";
import { serializeTenantUserCookie } from "./cookies";
import { getTenantAuthSettings } from "./enabled-methods";
import { AuthCodeConfigError, verifyCode } from "./login-code-service";
import { recordAuthEvent } from "./record-auth-event";
import { CODE_UNAVAILABLE, requestCode } from "./request-code";
import { ThrottleUnavailableError, withinLimit } from "./throttle";
import { isChannelAvailable } from "../messaging/registry";
import type { MessageChannel } from "../messaging/types";

const HANDOFF_TOKEN_VALIDITY_MS = 60 * 1000;
const INVALID_CODE = { success: false, message: "That code is invalid or has expired. Request a new one and try again." };
const METHOD_NOT_ENABLED = { success: false, message: "This sign-in method isn't enabled for your organization." };

interface SendBody {
  identifierType?: string;
  identifier?: string;
}
interface VerifyBody {
  challengeId?: string;
  code?: string;
}

/** Passwordless sign-in (email / SMS / WhatsApp code). Reuses the existing session cookie and
 * login-handoff machinery — only the credential check differs from `tenant-auth-routes.ts`. */
const tenantLoginCodeRoutes: FastifyPluginAsync = async (fastify) => {
  // Public, unauthenticated: which sign-in methods a workspace offers, for the ROOT-domain form (which only
  // learns the workspace once the user types it). Exposes exactly what `/tenant-routing/resolve` already does
  // — method names and whether codes can really be delivered — never anything account-specific.
  fastify.get<{ Querystring: { subdomain?: string } }>("/tenant-auth/login-options", async (request, reply) => {
    const subdomain = request.query.subdomain?.trim().toLowerCase();
    if (!subdomain || subdomain.includes(".")) return reply.code(404).send({ success: false, message: "Not found" });
    const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
    if (resolved.state !== "valid") return reply.code(404).send({ success: false, message: "Not found" });
    return {
      success: true,
      data: {
        enabledAuthMethods: resolved.enabledAuthMethods ?? [],
        phoneCodeChannel:
          resolved.phoneCodeChannel && isChannelAvailable(resolved.phoneCodeChannel as MessageChannel) ? resolved.phoneCodeChannel : null,
        codeLoginAvailable: authCodeConfig.hmacSecret() !== null,
      },
    };
  });

  fastify.post<{ Querystring: { subdomain?: string }; Body: SendBody }>("/tenant-auth/login-code/send", async (request, reply) =>
    requestCode(fastify, request, reply, {
      purpose: "login",
      requiredMethod: (type) => (type === "email" ? "email_code" : "phone_code"),
      subdomain: request.query.subdomain,
      identifierType: request.body?.identifierType,
      identifier: request.body?.identifier,
    }),
  );

  async function verify(
    request: FastifyRequest<{ Querystring: { subdomain?: string }; Body: VerifyBody }>,
    reply: FastifyReply,
    mode: "session" | "handoff",
  ) {
    const subdomain = request.query.subdomain;
    const challengeId = request.body?.challengeId;
    const code = request.body?.code;
    if (!subdomain || typeof challengeId !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code)) {
      return reply.code(401).send(INVALID_CODE);
    }

    const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
    if (resolved.state !== "valid" || !resolved.tenantId) return reply.code(401).send(INVALID_CODE);
    const tenantId = resolved.tenantId;

    const ip = clientIp(request);
    if (ip) {
      try {
        if (!(await withinLimit(`authcode:verify:ip:${tenantId}:${ip}`, authCodeConfig.verifyPerIpPerHour(), 3600))) {
          return reply.code(429).send({ success: false, message: "Too many attempts. Please try again later." });
        }
      } catch (err) {
        if (err instanceof ThrottleUnavailableError) return reply.code(503).send(CODE_UNAVAILABLE);
        throw err;
      }
    }

    const client = await fastify.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

      const outcome = await verifyCode(client, { tenantId, challengeId, purpose: "login", code });
      if (!outcome.ok) {
        await recordAuthEvent(client, request, { tenantId, event: "code_failed", detail: "login" });
        await client.query("COMMIT"); // the consumed attempt must persist
        return reply.code(401).send(INVALID_CODE);
      }

      // The method must STILL be enabled now — an admin may have turned it off since the code was sent.
      const settings = await getTenantAuthSettings(client, tenantId);
      const method = outcome.channel === "email" ? "email_code" : "phone_code";
      if (!settings.methods.includes(method)) {
        await client.query("ROLLBACK"); // un-consume: nothing was granted
        return reply.code(403).send(METHOD_NOT_ENABLED);
      }

      const userResult = await client.query<{ id: string; email: string; must_change_password: boolean; archived_at: Date | null }>(
        "SELECT id, email, must_change_password, archived_at FROM users WHERE id = $1 AND tenant_id = $2",
        [outcome.userId, tenantId],
      );
      const account = userResult.rows[0];
      if (!account || account.archived_at) {
        await client.query("COMMIT");
        return reply.code(401).send(INVALID_CODE);
      }

      // A code-signed-in user hasn't necessarily got a password. Only force the "choose a password" step when
      // the tenant actually offers password sign-in; for code-only tenants it would be a dead end.
      let mustChangePassword = account.must_change_password;
      const passwordOffered = settings.methods.includes("email_password") || settings.methods.includes("phone_password");
      if (mustChangePassword && !passwordOffered) {
        await client.query("UPDATE users SET must_change_password = false, otp_expires_at = NULL WHERE id = $1", [account.id]);
        mustChangePassword = false;
      }

      await recordAuthEvent(client, request, {
        tenantId,
        userId: account.id,
        event: "login_success",
        method,
        channel: outcome.channel,
        detail: mode === "handoff" ? "handoff" : null,
      });

      if (mode === "handoff") {
        const token = generateSessionToken();
        await client.query(
          `INSERT INTO login_handoff_tokens (tenant_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)`,
          [tenantId, account.id, hashSessionToken(token), new Date(Date.now() + HANDOFF_TOKEN_VALIDITY_MS)],
        );
        await client.query("COMMIT");
        return reply.code(200).send({ success: true, data: { token } });
      }

      const sessionToken = generateSessionToken();
      await client.query(`INSERT INTO user_sessions (tenant_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)`, [
        tenantId,
        account.id,
        hashSessionToken(sessionToken),
        sessionExpiryFromNow(),
      ]);
      await client.query("COMMIT");
      reply.header("set-cookie", serializeTenantUserCookie(sessionToken, 8 * 60 * 60));
      return reply.code(200).send({ success: true, data: { id: account.id, email: account.email, mustChangePassword } });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
      throw err;
    } finally {
      client.release();
    }
  }

  fastify.post<{ Querystring: { subdomain?: string }; Body: VerifyBody }>("/tenant-auth/login-code/verify", (request, reply) =>
    verify(request, reply, "session"),
  );
  fastify.post<{ Querystring: { subdomain?: string }; Body: VerifyBody }>("/tenant-auth/login-code/verify-handoff", (request, reply) =>
    verify(request, reply, "handoff"),
  );
};

export default tenantLoginCodeRoutes;
