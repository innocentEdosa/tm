ALTER TABLE "content_items" DROP CONSTRAINT "content_items_type_check";--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_type_check" CHECK ("content_items"."type" IN ('video', 'article', 'live_class', 'test', 'assignment', 'external_import', 'interactive', 'scenario'));
