CREATE TABLE "demo_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"full_name" text NOT NULL,
	"work_email" text NOT NULL,
	"company_name" text NOT NULL,
	"team_size" text,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
