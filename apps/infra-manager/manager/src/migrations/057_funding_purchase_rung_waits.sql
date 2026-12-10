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

-- ready_stages is, while a rung purchase's batch waits to become usable, the
-- stages that follow the rung and whose every other rung has a batch the
-- start check takes, as the follow-up last read them: a JSON array of
-- {"stageId": instance id, "name": deployment name}, in the order the
-- follow-up takes them. Those restart once the batch is usable. It is null
-- until first read and for every purpose but 'rung', and nothing reads it
-- once the batch is set, when funding_purchase_stages holds the stages.
ALTER TABLE funding_stamp_purchases
  ADD COLUMN ready_stages JSONB CHECK (ready_stages IS NULL OR jsonb_typeof(ready_stages) = 'array');
