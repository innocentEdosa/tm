import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { resolveTenantBySubdomain } from "../tenant-routing/resolve-tenant";
import { hashPassword } from "../platform-auth/password";
import { generateSessionToken, hashSessionToken, sessionExpiryFromNow } from "../platform-auth/session";
import { parseCookie, serializeTenantUserCookie, TENANT_USER_COOKIE_NAME } from "./cookies";
import { requireTenantUserSession } from "./require-tenant-user-session";
import { verifyTenantCredentialsBy } from "./verify-credentials";
import { getTenantAuthSettings } from "./enabled-methods";
import { maskIdentifier, normalizePhone } from "./identifier";
import { recordAuthEvent } from "./record-auth-event";
import { requestCode } from "./request-code";
import { sendPasswordResetEmail } from "./mailer";
import { resolveEffectivePermissions } from "../permissions/effective-permissions";
import { fileAttachments } from "../db/schema/file-attachments";
import * as storage from "../storage/storage";

type UserRoleRow = {
  user_role_id: string;
  role_name: string;
  permission_key: string | null;
};

const RESET_TOKEN_VALIDITY_MS = 60 * 60 * 1000; // 1 hour
const HANDOFF_TOKEN_VALIDITY_MS = 60 * 1000; // 60 seconds — minted, redirected, and redeemed in one browser round trip

const GENERIC_INVALID_CREDENTIALS = { success: false, message: "Invalid email or password" };
const OTP_EXPIRED_RESPONSE = {
  success: false,
  message: "Your one-time password has expired. Use \"Forgot password\" to set a new one, or ask your administrator to invite you again.",
};
const METHOD_NOT_ENABLED = { success: false, message: "This sign-in method isn't enabled for your organization." };
const GENERIC_INVALID_HANDOFF = { success: false, message: "This login link is invalid or has expired." };

/** Password login accepts either `phone` (E.164, validated) or `email` (the pre-existing, lenient path). A
 * malformed phone is just "no identifier" → the same generic 401 as any other failed login. */
function parseLoginIdentifier(body: { email?: string; phone?: string } | undefined) {
  if (body?.phone) {
    const value = normalizePhone(body.phone);
    return value ? { type: "phone" as const, value } : null;
  }
  const email = body?.email?.trim().toLowerCase();
  return email ? { type: "email" as const, value: email } : null;
}

/** contracts/tenant-auth-api.md. `subdomain` is always a query param, never a body field
 * (research.md §4 addendum) — every route here independently re-resolves it via Spec 4's
 * resolveTenantBySubdomain, never trusting it directly as a tenant_id. Runs its own raw
 * BEGIN/COMMIT per request rather than `request.tenantDb`, since these routes are reachable
 * before any session exists (no `request.user` yet for tenant-context.ts to act on). */
const tenantAuthRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Querystring: { subdomain?: string }; Body: { email?: string; phone?: string; password?: string } }>(
    "/tenant-auth/login",
    async (request, reply) => {
      const subdomain = request.query.subdomain;
      const identifier = parseLoginIdentifier(request.body);
      const password = request.body?.password;
      if (!subdomain || !identifier || !password) {
        return reply.code(401).send(GENERIC_INVALID_CREDENTIALS);
      }

      const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
      if (resolved.state !== "valid" || !resolved.tenantId) {
        return reply.code(401).send(GENERIC_INVALID_CREDENTIALS);
      }
      const tenantId = resolved.tenantId;

      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

        // Enforced here, not just hidden in the UI: a disabled method is rejected even when called directly.
        const settings = await getTenantAuthSettings(client, tenantId);
        const method = identifier.type === "email" ? "email_password" : "phone_password";
        if (!settings.methods.includes(method)) {
          await client.query("COMMIT");
          return reply.code(403).send(METHOD_NOT_ENABLED);
        }

        const outcome = await verifyTenantCredentialsBy(client, tenantId, identifier, password);
        if (outcome.outcome !== "success") {
          await recordAuthEvent(client, request, {
            tenantId,
            event: "login_failed",
            method,
            identifierMasked: maskIdentifier(identifier.type, identifier.value),
            detail: outcome.outcome,
          });
          await client.query("COMMIT");
          switch (outcome.outcome) {
            case "archived":
              return reply.code(401).send({ success: false, message: "This account has been archived." });
            case "otp_expired":
              return reply.code(401).send(OTP_EXPIRED_RESPONSE);
            case "locked":
              return reply.code(429).send({
                success: false,
                message: `Too many failed attempts. Try again in ${outcome.minutesRemaining} minutes.`,
              });
            default:
              return reply.code(401).send(GENERIC_INVALID_CREDENTIALS);
          }
        }

        const token = generateSessionToken();
        await client.query(
          `INSERT INTO user_sessions (tenant_id, user_id, token_hash, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [tenantId, outcome.account.id, hashSessionToken(token), sessionExpiryFromNow()],
        );
        await recordAuthEvent(client, request, {
          tenantId,
          userId: outcome.account.id,
          event: "login_success",
          method,
          identifierMasked: maskIdentifier(identifier.type, identifier.value),
        });
        await client.query("COMMIT");

        reply.header("set-cookie", serializeTenantUserCookie(token, 8 * 60 * 60));
        return reply.code(200).send({
          success: true,
          data: {
            id: outcome.account.id,
            email: outcome.account.email,
            mustChangePassword: outcome.account.mustChangePassword,
          },
        });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );

  fastify.post<{ Querystring: { subdomain?: string }; Body: { email?: string; phone?: string; password?: string } }>(
    "/tenant-auth/login-handoff",
    async (request, reply) => {
      const subdomain = request.query.subdomain;
      const identifier = parseLoginIdentifier(request.body);
      const password = request.body?.password;
      if (!subdomain || !identifier || !password) {
        return reply.code(401).send(GENERIC_INVALID_CREDENTIALS);
      }

      const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
      if (resolved.state !== "valid" || !resolved.tenantId) {
        return reply.code(401).send(GENERIC_INVALID_CREDENTIALS);
      }
      const tenantId = resolved.tenantId;

      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

        // Enforced here, not just hidden in the UI: a disabled method is rejected even when called directly.
        const settings = await getTenantAuthSettings(client, tenantId);
        const method = identifier.type === "email" ? "email_password" : "phone_password";
        if (!settings.methods.includes(method)) {
          await client.query("COMMIT");
          return reply.code(403).send(METHOD_NOT_ENABLED);
        }

        const outcome = await verifyTenantCredentialsBy(client, tenantId, identifier, password);
        if (outcome.outcome !== "success") {
          await recordAuthEvent(client, request, {
            tenantId,
            event: "login_failed",
            method,
            identifierMasked: maskIdentifier(identifier.type, identifier.value),
            detail: outcome.outcome,
          });
          await client.query("COMMIT");
          switch (outcome.outcome) {
            case "archived":
              return reply.code(401).send({ success: false, message: "This account has been archived." });
            case "otp_expired":
              return reply.code(401).send(OTP_EXPIRED_RESPONSE);
            case "locked":
              return reply.code(429).send({
                success: false,
                message: `Too many failed attempts. Try again in ${outcome.minutesRemaining} minutes.`,
              });
            default:
              return reply.code(401).send(GENERIC_INVALID_CREDENTIALS);
          }
        }

        // No cookie is ever set here — the browser is still on the root domain, and
        // tm_tenant_session is deliberately host-only (cookies.ts). This token is handed back in
        // the JSON body instead, redeemed by /login-handoff/exchange once the browser has
        // navigated to the tenant subdomain.
        const token = generateSessionToken();
        await client.query(
          `INSERT INTO login_handoff_tokens (tenant_id, user_id, token_hash, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [tenantId, outcome.account.id, hashSessionToken(token), new Date(Date.now() + HANDOFF_TOKEN_VALIDITY_MS)],
        );
        await recordAuthEvent(client, request, {
          tenantId,
          userId: outcome.account.id,
          event: "login_success",
          method,
          identifierMasked: maskIdentifier(identifier.type, identifier.value),
          detail: "handoff",
        });
        await client.query("COMMIT");
        return reply.code(200).send({ success: true, data: { token } });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );

  fastify.post<{ Querystring: { subdomain?: string }; Body: { token?: string } }>(
    "/tenant-auth/login-handoff/exchange",
    async (request, reply) => {
      const subdomain = request.query.subdomain;
      const token = request.body?.token;
      if (!subdomain || !token) {
        return reply.code(400).send({ success: false, message: "Invalid request" });
      }

      const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
      if (resolved.state !== "valid" || !resolved.tenantId) {
        return reply.code(401).send(GENERIC_INVALID_HANDOFF);
      }
      const tenantId = resolved.tenantId;

      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

        // Single atomic UPDATE...RETURNING, not a split SELECT-then-UPDATE — claims the token and
        // marks it used in one statement so two concurrent redemptions (double-submit, back
        // button) can never both succeed.
        const claimed = await client.query<{ user_id: string }>(
          `UPDATE login_handoff_tokens SET used_at = now()
           WHERE token_hash = $1 AND tenant_id = $2 AND used_at IS NULL AND expires_at > now()
           RETURNING user_id`,
          [hashSessionToken(token), tenantId],
        );
        const claim = claimed.rows[0];
        if (!claim) {
          await client.query("COMMIT");
          return reply.code(401).send(GENERIC_INVALID_HANDOFF);
        }

        const userResult = await client.query<{
          id: string;
          email: string;
          must_change_password: boolean;
          archived_at: Date | null;
        }>(
          `SELECT id, email, must_change_password, archived_at FROM users WHERE id = $1 AND tenant_id = $2`,
          [claim.user_id, tenantId],
        );
        const account = userResult.rows[0];
        if (!account || account.archived_at) {
          await client.query("COMMIT");
          return reply.code(401).send(GENERIC_INVALID_HANDOFF);
        }

        const sessionToken = generateSessionToken();
        await client.query(
          `INSERT INTO user_sessions (tenant_id, user_id, token_hash, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [tenantId, account.id, hashSessionToken(sessionToken), sessionExpiryFromNow()],
        );
        await client.query("COMMIT");

        reply.header("set-cookie", serializeTenantUserCookie(sessionToken, 8 * 60 * 60));
        return reply.code(200).send({
          success: true,
          data: { mustChangePassword: account.must_change_password },
        });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );

  fastify.get(
    "/tenant-auth/me",
    // Deliberately allowed while must_change_password is true (contracts/tenant-auth-api.md) — the
    // frontend needs this response's mustChangePassword field to know to redirect to
    // /set-password in the first place.
    { preHandler: [requireTenantUserSession({ allowMustChangePassword: true })] },
    async (request) => {
      // request.tenantDb (tenant-context.ts, unchanged) is already scoped to app.tenant_id from
      // request.user.tenantId by this point — never query fastify.pg.pool directly here, which has
      // no app.tenant_id set and would be blocked by RLS (0 rows, not an error).
      const [account] = (
        await request.tenantDb.execute<{ email: string | null; full_name: string; email_verified_at: Date | null }>(
          sql`SELECT email, full_name, email_verified_at FROM users WHERE id = ${request.user!.id}`,
        )
      ).rows;

      // Role-Based Dashboard Shell spec (contracts/tenant-auth-me-amendment.md) — additive fields.
      // One row per (user_role, permission) pair; grouped by user_role_id since a role can carry
      // multiple permissions. `roleName` is the first role by creation order — per that spec's
      // Assumptions a user holds exactly one role in practice, so this degrades gracefully rather
      // than crashing if that's ever violated.
      const roleRows = await request.tenantDb.execute<UserRoleRow>(sql`
        SELECT ur.id AS user_role_id, r.name AS role_name, p.key AS permission_key
        FROM user_roles ur
        JOIN roles r ON r.id = ur.role_id
        LEFT JOIN role_permissions rp ON rp.role_id = ur.role_id
        LEFT JOIN permissions p ON p.id = rp.permission_id
        WHERE ur.user_id = ${request.user!.id}
        ORDER BY ur.created_at ASC
      `);
      const roleMap = new Map<string, { roleName: string; permissionKeys: string[] }>();
      for (const row of roleRows.rows) {
        let entry = roleMap.get(row.user_role_id);
        if (!entry) {
          entry = { roleName: row.role_name, permissionKeys: [] };
          roleMap.set(row.user_role_id, entry);
        }
        if (row.permission_key) entry.permissionKeys.push(row.permission_key);
      }
      const roleEntries = Array.from(roleMap.values());

      // TNA sidebar/nav visibility (Training Needs Analysis feature): a participant reached by
      // department-manager/assistant-manager, role, or direct-user targeting all resolve into the
      // same `tna_assignments` row per resolve-tna-participants.ts — a single ownership check here
      // covers all three targeting mechanisms at once, no per-mechanism branching needed. This lets
      // the dashboard shell show the nav entry to an assigned participant even when they hold
      // neither `tna.manage` nor `tna.view` (no notification system exists yet to hand them a direct
      // link some other way — see tenant-tna-routes.ts's own `notifyTnaParticipants` comment).
      // Joined against tna_exercises and excludes 'draft' — assignments now exist as soon as HR sets
      // targets (syncTnaAssignments, tenant-tna-routes.ts), but a participant must not see the nav
      // entry (or anything else about the exercise) until HR has actually clicked Start.
      const [{ exists: hasTnaAssignment }] = (
        await request.tenantDb.execute<{ exists: boolean }>(
          sql`SELECT EXISTS(
            SELECT 1 FROM tna_assignments
            JOIN tna_exercises ON tna_exercises.id = tna_assignments.tna_exercise_id
            WHERE tna_assignments.user_id = ${request.user!.id} AND tna_exercises.status != 'draft'
          ) AS exists`,
        )
      ).rows;

      // Same "newest ready attachment for this entity" resolution the User Profile page's own
      // `GET /tenant/team/:userId` uses — the header shell (sidebar + topbar identity) shows
      // whatever picture the profile page itself would show, never a stale/absent one.
      const [avatarAttachment] = await request.tenantDb
        .select({ kind: fileAttachments.kind, storageKey: fileAttachments.storageKey, url: fileAttachments.url })
        .from(fileAttachments)
        .where(and(eq(fileAttachments.entityType, "user_avatar"), eq(fileAttachments.entityId, request.user!.id), eq(fileAttachments.status, "ready")))
        .orderBy(desc(fileAttachments.createdAt))
        .limit(1);
      let avatarUrl: string | null = null;
      if (avatarAttachment) {
        if (avatarAttachment.kind === "link" && avatarAttachment.url) {
          avatarUrl = avatarAttachment.url;
        } else if (avatarAttachment.kind === "file" && avatarAttachment.storageKey && storage.isStorageConfigured()) {
          avatarUrl = await storage.createPresignedDownloadUrl(avatarAttachment.storageKey);
        }
      }

      return {
        success: true,
        data: {
          id: request.user!.id,
          email: account.email,
          emailVerified: account.email !== null && account.email_verified_at !== null,
          fullName: account.full_name,
          avatarUrl,
          mustChangePassword: request.mustChangePassword,
          roleName: roleEntries[0]?.roleName ?? null,
          permissions: resolveEffectivePermissions(roleEntries),
          hasTnaAssignment,
        },
      };
    },
  );

  fastify.post(
    "/tenant-auth/logout",
    // Always allowed, even mid-must-change-password — no reason to trap a user into a session they
    // can't exit.
    { preHandler: [requireTenantUserSession({ allowMustChangePassword: true })] },
    async (request, reply) => {
      const token = parseCookie(request.headers.cookie, TENANT_USER_COOKIE_NAME);
      if (token) {
        await request.tenantDb.execute(
          sql`UPDATE user_sessions SET revoked_at = now() WHERE token_hash = ${hashSessionToken(token)}`,
        );
      }
      reply.header("set-cookie", serializeTenantUserCookie("", 0));
      return reply.code(204).send();
    },
  );

  fastify.post<{ Body: { newPassword?: string } }>(
    "/tenant-auth/set-password",
    // The one explicit exception to the must-change-password gate (FR-013a) — this IS the route
    // that clears it.
    { preHandler: [requireTenantUserSession({ allowMustChangePassword: true })] },
    async (request, reply) => {
      const newPassword = request.body?.newPassword;
      if (!newPassword) {
        return reply.code(400).send({ success: false, message: "newPassword is required" });
      }

      const passwordHash = await hashPassword(newPassword);
      await request.tenantDb.execute(
        sql`UPDATE users
            SET password_hash = ${passwordHash}, must_change_password = false, otp_expires_at = NULL,
                -- They got in with the one-time password emailed to this address, which proves they own it.
                email_verified_at = CASE WHEN email IS NOT NULL THEN COALESCE(email_verified_at, now()) ELSE email_verified_at END
            WHERE id = ${request.user!.id}`,
      );
      return reply.code(204).send();
    },
  );

  fastify.post<{ Querystring: { subdomain?: string }; Body: { email?: string; phone?: string } }>(
    "/tenant-auth/forgot-password",
    async (request, reply) => {
      // Phone accounts recover with a code sent to the verified number (no link to click on a phone);
      // finished by POST /tenant-auth/reset-password-code. Email keeps the existing link flow below.
      if (request.body?.phone) {
        return requestCode(fastify, request, reply, {
          purpose: "password_reset",
          requiredMethod: () => "phone_password",
          subdomain: request.query.subdomain,
          identifierType: "phone",
          identifier: request.body.phone,
        });
      }
      const subdomain = request.query.subdomain;
      const email = request.body?.email?.trim().toLowerCase();
      const GENERIC_OK = { success: true, message: "If that email exists, check your inbox." };
      if (!subdomain || !email) {
        return reply.code(200).send(GENERIC_OK);
      }

      const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);      
      if (resolved.state !== "valid" || !resolved.tenantId) {
        return reply.code(200).send(GENERIC_OK);
      }
      const tenantId = resolved.tenantId;

      const client = await fastify.pg.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

        const result = await client.query<{ id: string }>(
          "SELECT id FROM users WHERE tenant_id = $1 AND email = $2",
          [tenantId, email],
        );
        const account = result.rows[0];
        if (account) {
          const token = generateSessionToken();
          await client.query(
            `INSERT INTO password_reset_tokens (tenant_id, user_id, token_hash, expires_at)
             VALUES ($1, $2, $3, $4)`,
            [tenantId, account.id, hashSessionToken(token), new Date(Date.now() + RESET_TOKEN_VALIDITY_MS)],
          );
          const rootDomain = process.env.ROOT_DOMAIN ?? "tm.com";
          const resetLink = `http://${subdomain}.${rootDomain}/reset-password?token=${token}&subdomain=${subdomain}`;
          try {
            await sendPasswordResetEmail(email, resetLink);
          } catch (err) {
            request.log.error(err, "Failed to send password reset email");
          }
        }

        await client.query("COMMIT");
        return reply.code(200).send(GENERIC_OK);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );

  fastify.post<{
    Querystring: { subdomain?: string };
    Body: { token?: string; newPassword?: string };
  }>("/tenant-auth/reset-password", async (request, reply) => {
    const subdomain = request.query.subdomain;
    const token = request.body?.token;
    const newPassword = request.body?.newPassword;
    if (!subdomain || !token || !newPassword) {
      return reply.code(400).send({ success: false, message: "Invalid request" });
    }

    const resolved = await resolveTenantBySubdomain(fastify.pg.pool, subdomain);
    if (resolved.state !== "valid" || !resolved.tenantId) {
      return reply.code(401).send({ success: false, message: "Invalid or expired token" });
    }
    const tenantId = resolved.tenantId;

    const client = await fastify.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

      const tokenHash = hashSessionToken(token);
      const result = await client.query<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM password_reset_tokens
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
        [tokenHash],
      );
      const resetToken = result.rows[0];
      if (!resetToken) {
        await client.query("COMMIT");
        return reply.code(401).send({ success: false, message: "Invalid or expired token" });
      }

      const passwordHash = await hashPassword(newPassword);
      // Forgotten-password reset: deliberately does NOT touch must_change_password (FR-014), but it
      // does clear otp_expires_at — the password is no longer a one-time password, so an old, lapsed
      // OTP expiry must not lock the user out of the password they just chose.
      await client.query("UPDATE users SET password_hash = $1, otp_expires_at = NULL WHERE id = $2", [
        passwordHash,
        resetToken.user_id,
      ]);
      await client.query("UPDATE password_reset_tokens SET used_at = now() WHERE id = $1", [
        resetToken.id,
      ]);
      await client.query("COMMIT");
      return reply.code(200).send({ success: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
};

export default tenantAuthRoutes;
