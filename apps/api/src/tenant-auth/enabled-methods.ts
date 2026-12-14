import type { PoolClient } from "pg";

export type AuthMethod =
  | "email_password"
  | "email_code"
  | "phone_password"
  | "phone_code"
  | "microsoft"
  | "google_workspace"
  | "zoho";

/** The methods that actually have a working sign-in flow. Third-party values are storable but have no
 * login code behind them, so they never count towards "at least one usable method". */
export const IMPLEMENTED_METHODS: readonly AuthMethod[] = ["email_password", "email_code", "phone_password", "phone_code"];

export const ALL_METHODS: readonly AuthMethod[] = [...IMPLEMENTED_METHODS, "microsoft", "google_workspace", "zoho"];

export interface TenantAuthSettings {
  methods: AuthMethod[];
  /** Channel for `phone_code`, when that method is enabled. */
  phoneCodeChannel: "sms" | "whatsapp" | null;
}

/**
 * The tenant's enabled sign-in methods. A tenant with no rows at all (only possible for tenants that
 * predate `tenant_auth_methods`, or hand-seeded ones) is treated as `email_password` — the one method
 * every tenant has always had — so nothing that worked before can silently stop working.
 * Caller owns the surrounding transaction and `app.tenant_id`.
 */
export async function getTenantAuthSettings(client: PoolClient, tenantId: string): Promise<TenantAuthSettings> {
  const result = await client.query<{ method: AuthMethod; channel: "sms" | "whatsapp" | null }>(
    "SELECT method, channel FROM tenant_auth_methods WHERE tenant_id = $1",
    [tenantId],
  );
  if (result.rows.length === 0) return { methods: ["email_password"], phoneCodeChannel: null };
  return {
    methods: result.rows.map((r) => r.method),
    phoneCodeChannel: result.rows.find((r) => r.method === "phone_code")?.channel ?? null,
  };
}
