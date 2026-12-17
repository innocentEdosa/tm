-- A marketplace course's files now live in the Platform workspace's own `file_attachments`, and every tenant
-- clone shares their `storage_key`. Deleting an attachment therefore has to know about references in OTHER
-- tenants' rows, which row-level security hides — otherwise a tenant deleting its copy (or the Super Admin
-- deleting the original) would remove an object other tenants still use.
--
-- This adds a narrow read-only escape hatch: a session that sets `app.storage_gc = 'true'` (only the
-- "is this storage key still referenced anywhere?" check in attachments/tenant-attachment-routes.ts does, for
-- the duration of that one query) may SELECT across tenants. It grants no write access.
CREATE POLICY "storage_reference_check" ON "file_attachments" FOR SELECT
  USING (current_setting('app.storage_gc', true) = 'true');
