ALTER TABLE "course_reviews" ALTER COLUMN "course_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "course_reviews" ADD COLUMN "content_item_id" uuid;--> statement-breakpoint
ALTER TABLE "course_reviews" ADD CONSTRAINT "course_reviews_content_item_id_content_items_id_fk" FOREIGN KEY ("content_item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "course_reviews_tenant_id_content_item_id_idx" ON "course_reviews" USING btree ("tenant_id","content_item_id");--> statement-breakpoint
ALTER TABLE "course_reviews" ADD CONSTRAINT "course_reviews_target_check" CHECK (("course_reviews"."course_id" IS NOT NULL) <> ("course_reviews"."content_item_id" IS NOT NULL));