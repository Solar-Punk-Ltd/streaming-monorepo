-- The batches and chequebooks the web2 admin added by hand, and the brand
-- wallet's contract calls that top them up. README.md, "Funding API".
--
-- An added batch is a postage batch of the brand's that no node of the
-- manager holds, such as a gateway's: the manager cannot reach its node, so
-- the brand wallet tops it up itself, by a call of the postage contract that
-- the admin signs and the manager relays. An added chequebook is one no node of
-- the manager holds: the brand wallet deposits into it with an xBZZ transfer.
--
-- batch_id is 64 hex digits in lower case with no 0x, as archive_batches
-- keeps one. address is 0x and 40 hex digits in lower case. label is the name
-- the admin gave it, 1 to 64 characters. added_by is the admin user who added
-- it, and added_at the manager's moment. A removal deletes the row; nothing
-- changes on the chain.
--
-- funding_transfers, migration 050, journals the contract calls beside the
-- transfers to node wallets: kind 'postage_approve' (the xBZZ token's approve,
-- to_address the postage contract), 'postage_topup' (the postage contract's
-- topUp, to_address the postage contract) and 'chequebook_deposit' (an xBZZ
-- transfer, to_address the chequebook). A contract call names no node, so
-- node_id is null for one and only for one. batch_id and amount_per_chunk are
-- the batch and the amount per chunk of the two postage calls, and null for
-- every other row; amount is the xBZZ the call moves or lets move.
--
-- Going back to an older manager needs no step for the two new tables, which
-- it never reads. Its funding_transfers reads take a row with a null node_id
-- as one it does not know.
CREATE TABLE funding_added_batches (
  batch_id  TEXT PRIMARY KEY CHECK (batch_id ~ '^[0-9a-f]{64}$'),
  label     TEXT NOT NULL CHECK (label <> '' AND char_length(label) <= 64),
  added_at  TIMESTAMPTZ NOT NULL,
  added_by  TEXT NOT NULL CHECK (added_by <> '')
);

CREATE INDEX funding_added_batches_added_at ON funding_added_batches (added_at, batch_id);

CREATE TABLE funding_added_chequebooks (
  address   TEXT PRIMARY KEY CHECK (address ~ '^0x[0-9a-f]{40}$'),
  label     TEXT NOT NULL CHECK (label <> '' AND char_length(label) <= 64),
  added_at  TIMESTAMPTZ NOT NULL,
  added_by  TEXT NOT NULL CHECK (added_by <> '')
);

CREATE INDEX funding_added_chequebooks_added_at ON funding_added_chequebooks (added_at, address);

ALTER TABLE funding_transfers DROP CONSTRAINT funding_transfers_kind_check;
ALTER TABLE funding_transfers
  ADD CONSTRAINT funding_transfers_kind_check
    CHECK (kind IN ('xdai', 'xbzz', 'postage_approve', 'postage_topup', 'chequebook_deposit'));
ALTER TABLE funding_transfers ALTER COLUMN node_id DROP NOT NULL;
ALTER TABLE funding_transfers ADD COLUMN batch_id TEXT CHECK (batch_id IS NULL OR batch_id ~ '^0x[0-9a-f]{64}$');
ALTER TABLE funding_transfers
  ADD COLUMN amount_per_chunk NUMERIC(78, 0) CHECK (amount_per_chunk IS NULL OR amount_per_chunk > 0);
ALTER TABLE funding_transfers
  ADD CONSTRAINT funding_transfers_call_fields CHECK (
    (node_id IS NULL) = (kind IN ('postage_approve', 'postage_topup', 'chequebook_deposit'))
    AND (batch_id IS NULL) = (kind NOT IN ('postage_approve', 'postage_topup'))
    AND (amount_per_chunk IS NULL) = (kind NOT IN ('postage_approve', 'postage_topup'))
  );
