-- The brand wallet's own contract calls, journalled beside its transfers to
-- the nodes' wallets: the top-up of an added batch, and the deposit into an
-- added chequebook or a stage gateway's (docs/architecture/funding.md, "One
-- top-up, two routes").
--
-- A call is a row of funding_transfers, signed, journalled and relayed through
-- the manager as a transfer is, under the send lock and the nonce order of its
-- send, and held by the same 30 minutes once unknown:
-- - 'postage_approve': the xBZZ token's approve(postage contract, amount), the
--   allowance a top-up takes its cost under. to_address is the postage
--   contract, and amount the cost, amount_per_chunk_plur times 2^depth.
-- - 'postage_topup': the postage contract's topUp(batch_id,
--   amount_per_chunk_plur). to_address is the postage contract, and amount the
--   xBZZ it takes. It is relayed once the approval before it is confirmed.
-- - 'chequebook_deposit': the xBZZ token's transfer(chequebook, amount).
--   to_address is the chequebook.
--
-- node_id names what the call is for: 'added:' and the batch id or the
-- chequebook's address for an added one, or the gateway's node id, and
-- node_label its label. batch_id and amount_per_chunk_plur are set for the
-- two postage calls and only for them.
--
-- Going back to an older admin needs these rows gone first: its reads take
-- only 'xdai' and 'xbzz'.
ALTER TABLE funding_transfers DROP CONSTRAINT funding_transfers_kind_check;
ALTER TABLE funding_transfers
  ADD CONSTRAINT funding_transfers_kind_check
    CHECK (kind IN ('xdai', 'xbzz', 'postage_approve', 'postage_topup', 'chequebook_deposit'));
ALTER TABLE funding_transfers ADD COLUMN batch_id TEXT NULL CHECK (batch_id IS NULL OR batch_id ~ '^0x[0-9a-f]{64}$');
ALTER TABLE funding_transfers
  ADD COLUMN amount_per_chunk_plur NUMERIC(78, 0) NULL CHECK (amount_per_chunk_plur IS NULL OR amount_per_chunk_plur > 0);
ALTER TABLE funding_transfers
  ADD CONSTRAINT funding_transfers_postage_fields CHECK (
    (batch_id IS NULL) = (kind NOT IN ('postage_approve', 'postage_topup'))
    AND (amount_per_chunk_plur IS NULL) = (kind NOT IN ('postage_approve', 'postage_topup'))
  );
