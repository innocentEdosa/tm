import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { requireTenantUserSession } from "./require-tenant-user-session";
import { requirePermission } from "../permissions/require-permission";
import { tenantAuthMethods } from "../db/schema/tenant-auth-methods";
import { ALL_METHODS, IMPLEMENTED_METHODS, type AuthMethod } from "./enabled-methods";
import { authCodeConfig } from "./auth-config";
import { availableChannels, isChannelAvailable, isChannelEnabled } from "../messaging/registry";
import type { MessageChannel } from "../messaging/types";

const CHANNELS: MessageChannel[] = ["sms", "whatsapp"];

/** What the settings page may offer. WhatsApp is omitted entirely until `WHATSAPP_ENABLED=true`. */
function channelAvailability() {
  return CHANNELS.filter(isChannelEnabled).map((channel) => ({ channel, available: isChannelAvailable(channel) }));
}

/** contracts/tenant-auth-api.md. Operates through `request.tenantDb` (RLS-scoped by the verified
 * session's tenant_id, via tenant-context.ts) — never a client-supplied tenant identifier. */
const tenantAuthSettingsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    "/tenant-auth/settings/methods",
    { preHandler: [requireTenantUserSession(), requirePermission("manage_authentication_settings")] },
    async (request) => {
      const rows = await request.tenantDb
        .select({ method: tenantAuthMethods.method, channel: tenantAuthMethods.channel })
        .from(tenantAuthMethods)
        .where(eq(tenantAuthMethods.tenantId, request.user!.tenantId));
      return {
        success: true,
        data: {
          methods: rows.map((r) => r.method),
          phoneCodeChannel: rows.find((r) => r.method === "phone_code")?.channel ?? null,
          // What this deployment can actually deliver — the page disables phone codes on a dead channel.
          codeLoginConfigured: authCodeConfig.hmacSecret() !== null,
          channels: channelAvailability(),
        },
      };
    },
  );

  fastify.put<{ Body: { methods?: string[]; phoneCodeChannel?: string | null } }>(
    "/tenant-auth/settings/methods",
    { preHandler: [requireTenantUserSession(), requirePermission("manage_authentication_settings")] },
    async (request, reply) => {
      const methods = request.body?.methods;
      if (!Array.isArray(methods) || methods.length === 0) {
        // FR-006: at least one method must remain enabled.
        return reply.code(409).send({ success: false, message: "At least one login method must be enabled" });
      }
      const invalid = methods.find((m) => !(ALL_METHODS as readonly string[]).includes(m));
      if (invalid) {
        return reply.code(400).send({ success: false, message: `Unknown method: ${invalid}` });
      }
      const unique = Array.from(new Set(methods)) as AuthMethod[];

      // A tenant must keep a way to sign in that actually works. Third-party values are storable but have
      // no login flow, so they can't be the only thing left.
      if (!unique.some((m) => IMPLEMENTED_METHODS.includes(m))) {
        return reply.code(409).send({
          success: false,
          message: "Enable at least one of email or phone sign-in (with a password or a verification code).",
        });
      }

      const wantsCodes = unique.includes("email_code") || unique.includes("phone_code");
      if (wantsCodes && authCodeConfig.hmacSecret() === null) {
        return reply.code(409).send({ success: false, message: "Verification-code sign-in isn't configured on this server yet." });
      }

      const tenantId = request.user!.tenantId;
      let channel: MessageChannel | null = null;
      if (unique.includes("phone_code")) {
        const existing = await request.tenantDb
          .select({ channel: tenantAuthMethods.channel })
          .from(tenantAuthMethods)
          .where(eq(tenantAuthMethods.tenantId, tenantId));
        const stored = existing.find((r) => r.channel)?.channel as MessageChannel | undefined;
        const requested = request.body?.phoneCodeChannel ?? undefined;
        if (requested !== undefined && !CHANNELS.includes(requested as MessageChannel)) {
          return reply.code(400).send({ success: false, message: `Unknown channel: ${requested}` });
        }
        channel = (requested as MessageChannel | undefined) ?? stored ?? availableChannels()[0] ?? null;
        if (!channel || !isChannelAvailable(channel)) {
          return reply.code(409).send({
            success: false,
            message: channel
              ? `Sign-in codes by ${channel === "sms" ? "SMS" : "WhatsApp"} can't be enabled because that delivery channel isn't set up on this server.`
              : "Phone verification codes can't be enabled because no SMS or WhatsApp delivery is set up on this server.",
          });
        }
      }

      await request.tenantDb.delete(tenantAuthMethods).where(eq(tenantAuthMethods.tenantId, tenantId));
      await request.tenantDb
        .insert(tenantAuthMethods)
        .values(unique.map((method) => ({ tenantId, method, channel: method === "phone_code" ? channel : null })));

      return reply.code(200).send({ success: true, data: { methods: unique, phoneCodeChannel: channel } });
    },
  );
};

export default tenantAuthSettingsRoutes;
