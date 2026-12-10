-- The comment of a batch or chequebook the web2 admin added by hand, migration
-- 059. README.md, "Funding API".
--
-- comment is free text the admin gave the item, 1 to 120 characters, or null
-- for none. The admin's Stamps and Chequebooks tabs show it in the item's row.
-- Setting or clearing it changes nothing on the chain.
--
-- Going back to an older manager needs no step: it never reads the column.
ALTER TABLE funding_added_batches
  ADD COLUMN comment TEXT CHECK (comment IS NULL OR (comment <> '' AND char_length(comment) <= 120));

ALTER TABLE funding_added_chequebooks
  ADD COLUMN comment TEXT CHECK (comment IS NULL OR (comment <> '' AND char_length(comment) <= 120));
