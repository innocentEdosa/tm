import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { platformSettings } from "../../db/schema/platform-settings";

const DEFAULT_ALLOWANCE_KEY = "ai_usage.default_token_allowance";

export interface PlatformDefaultAllowance {
  unlimited: boolean;
  tokenAllowance: number | null;
}

/**
 * AI Usage Foundation — the platform-wide default a BRAND-NEW tenant's lazily-created
 * `tenant_ai_configs` row starts from (spec section 15's "platform-wide default allowances," the
 * first/weakest tier in that precedence list — any tenant-specific override, i.e. any existing
 * config row, always wins and is never touched by this). Reuses the existing `platform_settings`
 * key/value table (`platform-settings/theme-routes.ts`'s own `active_theme` key is the precedent)
 * rather than a new table or env var — this is genuinely the same shape of problem ("one global,
 * admin-editable platform setting"), so this is "extend what exists," not a new concept.
 *
 * Unset (no row yet) or an unparseable/non-positive value both mean "unlimited" — the same
 * fail-open-to-unlimited posture `resolveCurrentUsagePeriod`'s own hardcoded default already had,
 * so introducing this setting can't retroactively make a fresh deploy stricter by accident.
 */
export async function getPlatformDefaultAllowance(db: Db): Promise<PlatformDefaultAllowance> {
  const [row] = await db.select({ value: platformSettings.value }).from(platformSettings).where(eq(platformSettings.key, DEFAULT_ALLOWANCE_KEY));
  if (!row || row.value === "unlimited") return { unlimited: true, tokenAllowance: null };
  const parsed = Number(row.value);
  if (!Number.isFinite(parsed) || parsed <= 0) return { unlimited: true, tokenAllowance: null };
  return { unlimited: false, tokenAllowance: parsed };
}

export async function setPlatformDefaultAllowance(db: Db, superAdminId: string, value: PlatformDefaultAllowance): Promise<void> {
  const stringValue = value.unlimited ? "unlimited" : String(value.tokenAllowance);
  await db
    .insert(platformSettings)
    .values({ key: DEFAULT_ALLOWANCE_KEY, value: stringValue, updatedBySuperAdminId: superAdminId })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value: stringValue, updatedAt: new Date(), updatedBySuperAdminId: superAdminId } });
}
