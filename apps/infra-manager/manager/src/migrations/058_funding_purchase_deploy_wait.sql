-- A stage that follows a rung purchase waits, instead of failing, when a
-- deploy holds its restart. docs/features/postage-stamps.md, "Bought from the
-- admin".
--
-- apply gains one of the contract's FUNDING_PURCHASE_APPLY_STATES:
-- 'waiting_deploy', a stage whose restart was refused because an earlier
-- deploy attempt of its own, blocked or still open, or another stage's build
-- on the same host holds it, with which in message. The manager asks again
-- every 30 seconds and restarts the stage once nothing holds it.
ALTER TABLE funding_purchase_stages
  DROP CONSTRAINT funding_purchase_stages_apply_check,
  ADD CONSTRAINT funding_purchase_stages_apply_check CHECK (apply IN (
    'pending', 'waiting_live', 'waiting_unknown', 'waiting_settings', 'waiting_batches', 'waiting_deploy',
    'applying', 'applied', 'failed', 'not_following', 'stopped', 'skipped'));
