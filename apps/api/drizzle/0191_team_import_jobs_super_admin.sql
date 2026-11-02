ALTER TABLE "team_import_jobs" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "team_import_jobs" ADD COLUMN "super_admin_id" uuid;--> statement-breakpoint
ALTER TABLE "team_import_jobs" ADD CONSTRAINT "team_import_jobs_super_admin_id_super_admins_id_fk" FOREIGN KEY ("super_admin_id") REFERENCES "public"."super_admins"("id") ON DELETE set null ON UPDATE no action;