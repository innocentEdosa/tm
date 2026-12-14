-- A member proving they own their email address (the "verify your email" prompt) is a new code purpose.
ALTER TABLE "login_codes" DROP CONSTRAINT "login_codes_purpose_check";--> statement-breakpoint
ALTER TABLE "login_codes" ADD CONSTRAINT "login_codes_purpose_check" CHECK ("login_codes"."purpose" IN ('login', 'phone_verify', 'phone_change', 'password_reset', 'email_verify'));
