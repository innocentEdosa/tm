import type { PoolClient } from "pg";
import type { FastifyRequest } from "fastify";
import { clientIp } from "./client-ip";

export interface AuthEventInput {
  tenantId: string;
  userId?: string | null;
  event: string;
  method?: string | null;
  channel?: string | null;
  identifierMasked?: string | null;
  detail?: string | null;
}

/** Appends to `auth_events`. Must be called inside the caller's transaction with `app.tenant_id` set.
 * Never pass a code, password, or unmasked identifier. Failures here never break the auth flow. */
export async function recordAuthEvent(client: PoolClient, request: FastifyRequest, input: AuthEventInput): Promise<void> {
  try {
    await client.query("SAVEPOINT auth_event");
    await client.query(
      `INSERT INTO auth_events (tenant_id, user_id, event, method, channel, identifier_masked, ip, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.tenantId,
        input.userId ?? null,
        input.event,
        input.method ?? null,
        input.channel ?? null,
        input.identifierMasked ?? null,
        clientIp(request),
        input.detail ?? null,
      ],
    );
    await client.query("RELEASE SAVEPOINT auth_event");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT auth_event").catch(() => {});
    request.log.error(err, "Failed to record auth event");
  }
}
