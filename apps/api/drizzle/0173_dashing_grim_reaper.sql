CREATE INDEX "ai_generation_jobs_tenant_id_status_idx" ON "ai_generation_jobs" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "ai_messages_conversation_id_idx" ON "ai_messages" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "ai_tool_executions_conversation_id_idx" ON "ai_tool_executions" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "departments_manager_id_idx" ON "departments" USING btree ("manager_id");--> statement-breakpoint
CREATE INDEX "departments_assistant_manager_id_idx" ON "departments" USING btree ("assistant_manager_id");--> statement-breakpoint
CREATE INDEX "departments_parent_department_id_idx" ON "departments" USING btree ("parent_department_id");--> statement-breakpoint
CREATE INDEX "team_import_jobs_tenant_id_status_idx" ON "team_import_jobs" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "users_department_id_idx" ON "users" USING btree ("department_id");--> statement-breakpoint
CREATE INDEX "users_tenant_id_archived_at_idx" ON "users" USING btree ("tenant_id","archived_at");