-- Establishes tm_app's table privileges for training_need_approvers and training_need_comments,
-- mirroring 0178_lock_tna_response_approvers_comments_grants.sql.
GRANT SELECT, INSERT, UPDATE, DELETE ON training_need_approvers TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON training_need_comments TO tm_app;
