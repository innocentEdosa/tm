-- Fixes a real bug found by the existing test suite: `ai_quota_adjustments.adjusted_by_super_admin_id`
-- was created (0211) with the default `ON DELETE no action`, which blocks deleting a `super_admins`
-- row the moment any quota adjustment references it — including the project's own
-- `scripts/seed-super-admin.ts`/its test, which wipes and re-seeds `super_admins` wholesale.
-- `platform_course_meta.created_by_super_admin_id`/`.updated_by_super_admin_id` already established
-- the right posture for exactly this situation (a Super Admin account being removed later must never
-- block, and never needs to cascade-delete, an audit row that merely references who made a past
-- change) — this migration brings `ai_quota_adjustments` in line with that precedent. The adjustment
-- row itself is never deleted; only its `adjusted_by_super_admin_id` reverts to NULL.
ALTER TABLE "ai_quota_adjustments" DROP CONSTRAINT "ai_quota_adjustments_adjusted_by_super_admin_id_super_admins_id_fk";
ALTER TABLE "ai_quota_adjustments" ADD CONSTRAINT "ai_quota_adjustments_adjusted_by_super_admin_id_super_admins_id_fk" FOREIGN KEY ("adjusted_by_super_admin_id") REFERENCES "public"."super_admins"("id") ON DELETE SET NULL ON UPDATE no action;
