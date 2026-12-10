-- A stage that follows a rung purchase restarts only once every rung its
-- uploader pays with has a batch the uploader's start check takes, and the
-- admin can skip a restart. docs/features/postage-stamps.md, "Bought from the
-- admin".
--
-- apply gains two of the contract's FUNDING_PURCHASE_APPLY_STATES:
-- 'waiting_batches', a stage whose uploader would not start because a rung
-- has no usable batch, with the rungs named in message, which the manager
-- reads again every 30 seconds; and 'skipped', a stage whose restart the
-- admin skipped, which is settled.
ALTER TABLE funding_purchase_stages
  DROP CONSTRAINT funding_purchase_stages_apply_check,
  ADD CONSTRAINT funding_purchase_stages_apply_check CHECK (apply IN (
    'pending', 'waiting_live', 'waiting_unknown', 'waiting_settings', 'waiting_batches', 'applying',
    'applied', 'failed', 'not_following', 'stopped', 'skipped'));
