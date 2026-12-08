-- A warning when a node's chequebook is low: the floor on the Auto top-up
-- tab's Numbers card, and the warning itself among stamp auto top-up's
-- standing warnings. docs/architecture/funding.md, "Auto top-up", is the
-- design, and web2-admin-common's autoTopUp.ts names the shapes.
--
-- The settings row saved before this migration takes the default floor,
-- 1 xBZZ, as a console that never saved its numbers does.
--
-- Before going back to an older admin, delete the `chequebook_low` warnings
-- and put back migration 034's unique index on (kind, COALESCE(batch_id, '')):
-- an older admin raises its warnings against that index, and names no node.

-- A node whose chequebook holds less xBZZ than this is warned about, in PLUR.
ALTER TABLE stamp_auto_topup_settings
  ADD COLUMN chequebook_warning_plur NUMERIC(78, 0) NOT NULL DEFAULT 10000000000000000
    CHECK (chequebook_warning_plur >= 0);

-- The node a `chequebook_low` warning is about, by the manager's node id. The
-- inventory lists a node by its id among the stages' nodes and as the
-- catalogue node, so a node listed in several places has one warning. It names
-- no marked stamp, so it does not go with a mark.
ALTER TABLE stamp_auto_topup_warnings ADD COLUMN node_id TEXT NULL;

ALTER TABLE stamp_auto_topup_warnings DROP CONSTRAINT stamp_auto_topup_warnings_kind_check;
ALTER TABLE stamp_auto_topup_warnings ADD CONSTRAINT stamp_auto_topup_warnings_kind_check
  CHECK (kind IN ('wallet_xbzz', 'wallet_xdai', 'topup_failed', 'stamp_expired', 'chequebook_low'));

-- The brand wallet's warnings name neither a stamp nor a node, a stamp's name
-- its stamp alone, and a chequebook's its node alone.
ALTER TABLE stamp_auto_topup_warnings DROP CONSTRAINT stamp_auto_topup_warnings_subject;
ALTER TABLE stamp_auto_topup_warnings ADD CONSTRAINT stamp_auto_topup_warnings_subject CHECK (
  (kind IN ('wallet_xbzz', 'wallet_xdai') AND batch_id IS NULL AND node_id IS NULL)
  OR (kind IN ('topup_failed', 'stamp_expired') AND batch_id IS NOT NULL AND node_id IS NULL)
  OR (kind = 'chequebook_low' AND node_id IS NOT NULL AND node_id <> '' AND batch_id IS NULL)
);

-- One warning of a kind for the brand wallet, one of a kind for a stamp, and
-- one for a node.
DROP INDEX stamp_auto_topup_warnings_one_idx;
CREATE UNIQUE INDEX stamp_auto_topup_warnings_one_idx
  ON stamp_auto_topup_warnings (kind, COALESCE(batch_id, ''), COALESCE(node_id, ''));
