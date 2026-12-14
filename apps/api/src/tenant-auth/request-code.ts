import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { resolveTenantBySubdomain } from "../tenant-routing/resolve-tenant";
import { authCodeConfig } from "./auth-config";
import { clientIp } from "./client-ip";
import { getTenantAuthSettings, type AuthMethod } from "./enabled-methods";
import { maskIdentifier, normalizeIdentifier, type IdentifierType } from "./identifier";
import {
  AuthCodeConfigError,
  dummyVerify,
  identifierHash,
  issueCode,
  type CodeChannel,
  type CodePurpose,
} from "./login-code-service";
import { recordAuthEvent } from "./record-auth-event";
import { sendLoginCodeEmail } from "./mailer";
import { availableChannels, isChannelAvailable, sendAuthCode } from "../messaging/registry";
import type { MessageChannel } from "../messaging/types";
import { ThrottleUnavailableError, getThrottleStore, withinLimit } from "./throttle";

export const CODE_UNAVAILABLE = {
  success: false,
  code: "delivery_unavailable",
  message: "We can't send verification codes right now. Please sign in with your password or try again later.",
};
const INVALID_REQUEST = { success: false, message: "Invalid request" };
const METHOD_NOT_ENABLED = { success: false, message: "This sign-in method isn't enabled for your organization." };

export interface RequestCodeInput {
  purpose: Extract<CodePurpose, "login" | "password_reset">;
  /** The sign-in method that must be enabled for the tenant (`email_code`, `phone_code`, `phone_password`…). */
  requiredMethod: (type: IdentifierType) => AuthMethod;
  subdomain: string | undefined;
  identifierType: unknown;
  identifier: unknown;
}

/**
 * The single "send me a code" flow shared by passwordless sign-in and phone password-reset.
 *
 * Anti-enumeration: whether or not the account exists, a well-formed request gets the identical 200
 * response (a real or made-up challenge id, same fields), and the slow part — the provider call — runs
 * AFTER the response, in the background, so response time doesn't reveal it either. Errors that depend
 * only on the REQUEST or the TENANT (bad format, method disabled, provider down, rate limited) are
 * allowed to differ, since none of them depend on the account.
 */
export async function requestCode(
  fastify: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  input: RequestCodeInput,
): Promise<FastifyReply> {
  const identifier = normalizeIdentifier(input.identifierType, input.identifier);
  if (!input.subdomain || !identifier) {
    return reply.code(400).send({
      success: false,
      message: input.identifierType === "phone" ? "Enter a valid phone number including the country code." : "Enter a valid email address.",
    });
  }

  const resolved = await resolveTenantBySubdomain(fastify.pg.pool, input.subdomain);
  if (resolved.state !== "valid" || !resolved.tenantId) return reply.code(400).send(INVALID_REQUEST);
  const tenantId = resolved.tenantId;

  if (!authCodeConfig.hmacSecret()) return reply.code(503).send(CODE_UNAVAILABLE);

  const client = await fastify.pg.pool.connect();
  let deliver: (() => void) | null = null;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

    const settings = await getTenantAuthSettings(client, tenantId);
    if (!settings.methods.includes(input.requiredMethod(identifier.type))) {
      await client.query("COMMIT");
      return reply.code(403).send(METHOD_NOT_ENABLED);
    }

    // Channel: email → email; phone → the tenant's chosen channel (or, for password reset on a tenant
    // that only uses phone+password, the first available one).
    let channel: CodeChannel = "email";
    if (identifier.type === "phone") {
      const phoneChannel: MessageChannel | undefined = settings.phoneCodeChannel ?? availableChannels()[0];
      if (!phoneChannel || !isChannelAvailable(phoneChannel)) {
        await client.query("COMMIT");
        return reply.code(503).send(CODE_UNAVAILABLE);
      }
      channel = phoneChannel;
    }

    // ---- limits (Redis; unreachable store ⇒ fail closed with 503) ----
    const cfg = authCodeConfig;
    const idHash = identifierHash(tenantId, identifier.value);
    const ip = clientIp(request);
    const store = getThrottleStore();
    try {
      const cooldownKey = `authcode:cd:${tenantId}:${input.purpose}:${idHash}`;
      if (!(await store.setIfAbsent(cooldownKey, cfg.resendCooldownSeconds()))) {
        const wait = Math.max(1, await store.ttl(cooldownKey));
        await client.query("COMMIT");
        return reply.code(429).send({
          success: false,
          message: `Please wait ${wait} seconds before requesting another code.`,
          retryAfterSeconds: wait,
        });
      }
      const withinAll =
        (await withinLimit(`authcode:send:id:${tenantId}:${idHash}`, cfg.sendPerIdentifierPerHour(), 3600)) &&
        (await withinLimit(`authcode:send:tenant:${tenantId}`, cfg.sendPerTenantPerDay(), 86400)) &&
        (ip === null || (await withinLimit(`authcode:send:ip:${tenantId}:${ip}`, cfg.sendPerIpPerHour(), 3600)));
      if (!withinAll) {
        await client.query("COMMIT");
        return reply.code(429).send({ success: false, message: "Too many code requests. Please try again later.", retryAfterSeconds: 3600 });
      }
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof ThrottleUnavailableError) {
        request.log.error(err, "Rate-limit store unavailable — refusing to send a verification code");
        return reply.code(503).send(CODE_UNAVAILABLE);
      }
      throw err;
    }

    // ---- account lookup (never changes the response) ----
    const lookup =
      identifier.type === "email"
        ? `SELECT id, email, phone FROM users WHERE tenant_id = $1 AND email = $2 AND email_verified_at IS NOT NULL AND archived_at IS NULL`
        : `SELECT id, email, phone FROM users WHERE tenant_id = $1 AND phone = $2 AND phone_verified_at IS NOT NULL AND archived_at IS NULL`;
    const found = await client.query<{ id: string }>(lookup, [tenantId, identifier.value]);
    const account = found.rows[0];

    let challengeId: string = randomUUID(); // made up unless a real one is issued below
    const masked = maskIdentifier(identifier.type, identifier.value);

    if (account) {
      const perAccountOk = await withinLimit(`authcode:send:acct:${tenantId}:${account.id}`, cfg.sendPerAccountPerDay(), 86400).catch(
        (err) => {
          if (err instanceof ThrottleUnavailableError) return null;
          throw err;
        },
      );
      if (perAccountOk === null) {
        await client.query("ROLLBACK").catch(() => {});
        return reply.code(503).send(CODE_UNAVAILABLE);
      }
      if (perAccountOk) {
        const issued = await issueCode(client, {
          tenantId,
          userId: account.id,
          purpose: input.purpose,
          channel,
          identifier: identifier.value,
        });
        challengeId = issued.challengeId;
        const ttlMinutes = Math.max(1, Math.round(cfg.ttlSeconds() / 60));
        const userId = account.id;
        deliver = () =>
          void deliverCode(fastify, request, { tenantId, userId, purpose: input.purpose, channel, to: identifier.value, code: issued.code, ttlMinutes, masked });
      }
      await recordAuthEvent(client, request, {
        tenantId,
        userId: account.id,
        event: perAccountOk ? "code_sent" : "code_send_suppressed",
        method: `${identifier.type}_code`,
        channel,
        identifierMasked: masked,
        detail: input.purpose,
      });
    } else {
      dummyVerify(); // keep CPU work comparable to the real path
      await recordAuthEvent(client, request, {
        tenantId,
        event: "code_requested_unknown",
        method: `${identifier.type}_code`,
        channel,
        identifierMasked: masked,
        detail: input.purpose,
      });
    }

    await client.query("COMMIT");
    deliver?.();
    return reply.code(200).send({
      success: true,
      data: {
        challengeId,
        channel,
        destination: masked,
        expiresInSeconds: cfg.ttlSeconds(),
        resendAfterSeconds: cfg.resendCooldownSeconds(),
      },
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err instanceof AuthCodeConfigError) return reply.code(503).send(CODE_UNAVAILABLE);
    throw err;
  } finally {
    client.release();
  }
}

/** Delivers the plaintext code, then forgets it. Runs after the HTTP response, so a failure is logged and
 * audited but can't change what the caller already saw. The code is never logged here. */
export async function deliverCode(
  fastify: FastifyInstance,
  request: FastifyRequest,
  p: {
    tenantId: string;
    userId: string;
    purpose: CodePurpose;
    channel: CodeChannel;
    to: string;
    code: string;
    ttlMinutes: number;
    masked: string;
  },
): Promise<void> {
  let failure: string | null = null;
  try {
    if (p.channel === "email") {
      const ok = await sendLoginCodeEmail(p.to, p.code, p.ttlMinutes, p.purpose === "password_reset" || p.purpose === "email_verify" ? p.purpose : "login");
      if (!ok) failure = "email delivery failed";
    } else {
      await sendAuthCode({ channel: p.channel, to: p.to, code: p.code, ttlMinutes: p.ttlMinutes });
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : "delivery failed";
  }
  if (!failure) return;

  request.log.error({ tenantId: p.tenantId, channel: p.channel, to: p.masked, reason: failure }, "Verification code delivery failed");
  const client = await fastify.pg.pool.connect().catch(() => null);
  if (!client) return;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [p.tenantId]);
    await recordAuthEvent(client, request, {
      tenantId: p.tenantId,
      userId: p.userId,
      event: "code_delivery_failed",
      channel: p.channel,
      identifierMasked: p.masked,
      detail: failure.slice(0, 200),
    });
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK").catch(() => {});
  } finally {
    client.release();
  }
}
