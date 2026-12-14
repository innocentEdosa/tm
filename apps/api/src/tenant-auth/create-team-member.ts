import type { Db } from "../db/client";
import { users } from "../db/schema/users";
import { userRoles } from "../db/schema/roles";
import { roleExists, departmentIsActive } from "./team-write-validation";
import { getFormFields } from "../custom-fields/field-key-uniqueness";
import { validateCustomFieldValues, writeCustomFieldValues } from "../custom-fields/save-values";
import type { FieldValidationError } from "../custom-fields/field-validation";
import { generateOneTimePassword, otpExpiryFromNow } from "./otp";
import { hashPassword } from "../platform-auth/password";
import { normalizeEmail, normalizePhone } from "./identifier";

interface PgErrorCause {
  code?: string;
}

export function pgErrorCode(err: unknown): string | undefined {
  return (err as { cause?: PgErrorCause })?.cause?.code;
}

export interface CreateTeamMemberInput {
  fullName: string;
  /** Optional when a phone number is given (phone-only staff). At least one of the two is required. */
  email?: string | null;
  roleId: string;
  departmentId?: string | null;
  customFieldValues?: Record<string, unknown>;
  /** Optional sign-in phone number. Stored UNVERIFIED — it can't sign anyone in until the member proves it
   * (SMS invite link, or tenant-auth/phone-routes.ts); never auto-linked from an admin-typed value. */
  phone?: string | null;
}

export type CreateTeamMemberResult =
  | { ok: true; id: string; email: string | null; phone: string | null; oneTimePassword: string }
  | { ok: false; reason: "contact_required"; message: string }
  | { ok: false; reason: "email_invalid"; message: string }
  | { ok: false; reason: "role_not_found"; message: string }
  | { ok: false; reason: "department_not_found"; message: string }
  | { ok: false; reason: "phone_invalid"; message: string }
  | { ok: false; reason: "custom_field_invalid"; message: string; errors: FieldValidationError[] }
  | { ok: false; reason: "duplicate_email"; message: string };

/**
 * The single per-member creation routine — extracted from `POST /tenant-auth/team`'s own handler
 * body (steps 2-7 of that route) so both the single-add route and the new CSV bulk-import route
 * (`POST /tenant-auth/team/bulk-import`) call one shared implementation instead of two copies
 * drifting apart, the same "shared, not duplicated" precedent as `packages/ui`'s `ContentTypeCard`
 * and `assessment-schema.ts`'s shared question-input schema.
 *
 * Deliberately does NOT send the invite email itself — the caller does that afterward, since a
 * single-add caller sends exactly one email while a bulk-import caller sends up to
 * `BULK_IMPORT_MAX_ROWS` of them and needs the created email/otp/tenant name to do so per row, not
 * tangled into this function's own control flow. Returns the plaintext `oneTimePassword` on success
 * for exactly that reason.
 *
 * Takes a `tenantDb` parameter rather than pulling `request.tenantDb` itself — the bulk-import route
 * calls this once per row through its own `withTenantConnection`-scoped connection (never the
 * request's single ambient transaction), so one row's duplicate-email/validation failure can never
 * poison every row after it in the same request.
 */
export async function createTeamMember(
  tenantDb: Db,
  // `invitedByUserId` is `null` for a Super Admin Tenant Console bulk import
  // (super-admin-tenant-console/bulk-import-tenant-members.ts) — a Super Admin has no tenant-scoped
  // `users.id` to attribute it to, the same gap `add-tenant-member.ts` already works around for a
  // single add (`invitedBy: null`). `users.invited_by` is itself nullable for exactly this reason.
  ctx: { tenantId: string; invitedByUserId: string | null },
  input: CreateTeamMemberInput,
): Promise<CreateTeamMemberResult> {
  // Spec 013 (Add/Edit Team Member), research.md §1 — validated before any write: a bad roleId used
  // to reach an uncaught FK violation (a raw 500) only *after* the users row below was already
  // committed, orphaning it with no role at all.
  if (!(await roleExists(tenantDb, input.roleId))) {
    return { ok: false, reason: "role_not_found", message: "Role not found" };
  }

  // User Story 4 (Department Management spec 009, FR-010) — only an Active department in the
  // caller's own tenant may be assigned.
  if (input.departmentId && !(await departmentIsActive(tenantDb, input.departmentId))) {
    return { ok: false, reason: "department_not_found", message: "Department not found or not active" };
  }

  let email: string | null = null;
  if (input.email && input.email.trim()) {
    email = normalizeEmail(input.email);
    if (!email) {
      return { ok: false, reason: "email_invalid", message: "Enter a valid email address." };
    }
  }

  let phone: string | null = null;
  if (input.phone && input.phone.trim()) {
    phone = normalizePhone(input.phone);
    if (!phone) {
      return { ok: false, reason: "phone_invalid", message: "Phone number must be a valid number including the country code, e.g. +2348012345678" };
    }
  }

  if (!email && !phone) {
    return { ok: false, reason: "contact_required", message: "Enter an email address or a phone number." };
  }

  // Spec 013 US3, research.md §5 — validated before any write, mirroring Department's own
  // established order exactly (validate everything first, write only after all checks pass).
  const fields = input.customFieldValues ? await getFormFields(tenantDb, "member") : [];
  if (input.customFieldValues) {
    const errors = validateCustomFieldValues(input.customFieldValues, fields);
    if (errors.length > 0) {
      return { ok: false, reason: "custom_field_invalid", message: errors.map((e) => e.message).join("; "), errors };
    }
  }

  const oneTimePassword = generateOneTimePassword();

  let createdUser: { id: string; email: string | null };
  try {
    [createdUser] = await tenantDb
      .insert(users)
      .values({
        tenantId: ctx.tenantId,
        fullName: input.fullName,
        email,
        // Unverified until the member proves the address: by signing in with the emailed one-time password and
        // setting a password (tenant-auth-routes.ts `set-password`), or via the "verify your email" prompt.
        emailVerifiedAt: null,
        phone,
        passwordHash: await hashPassword(oneTimePassword),
        mustChangePassword: true,
        otpExpiresAt: otpExpiryFromNow(),
        departmentId: input.departmentId ?? null,
        invitedBy: ctx.invitedByUserId,
      })
      .returning({ id: users.id, email: users.email });
  } catch (err) {
    if (pgErrorCode(err) === "23505") {
      // FR-020: rejected only at the SAME tenant — the unique constraint is (tenant_id, email), so
      // the same email at a different tenant is unaffected and would succeed there.
      return { ok: false, reason: "duplicate_email", message: "Email already in use at this tenant" };
    }
    throw err;
  }

  await tenantDb.insert(userRoles).values({ tenantId: ctx.tenantId, userId: createdUser.id, roleId: input.roleId });

  if (input.customFieldValues) {
    await writeCustomFieldValues(tenantDb, ctx.tenantId, "member", createdUser.id, input.customFieldValues, fields);
  }

  return { ok: true, id: createdUser.id, email: createdUser.email, phone, oneTimePassword };
}
