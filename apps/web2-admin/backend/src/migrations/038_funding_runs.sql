-- Funding runs: the funding wizard as a record on the server, which every
-- signed-in user sees in the header and can open and continue.
-- docs/architecture/funding-runs.md is the design, and web2-admin-common's
-- fundingRun.ts names the shapes.
--
-- A run stores what was chosen, what its nodes need, what was done to it and
-- by whom, and whether it is open. Where it stands is worked out each time it
-- is read, from its send, the nodes' balances and its operation's record, so
-- no column holds a step.
--
-- Going back to an older admin needs no step: it reads none of these tables.

-- One run.
--
--   kind         FundingRunKind: what the run is for
--   title        the operation as its button or its dialog named it
--   choice       FundingRunChoice, what was chosen, fixed at the start
--   needs        a JSON list of FundingRunNeed: what each node needs and the
--                xBZZ it is to hold, as last fixed; '[]' with nothing to fund
--   state        'open' while it is in use; 'done' or 'failed' once it has
--                finished; 'cancelled' for one given up before anything moved,
--                which no route answers
--   slot         the place an open run holds, 1 to 5, and null once it is not
--                open; the unique index under the table keeps open runs to
--                five whatever the service does
--   failure      why a failed run failed, in a sentence
--   started_by   the operator's username at the time, and their id while the
--                user exists
--   finished_at  when it left 'open', by a finish, an end or a cancel
--   dismissed_at when a finished run was taken off the list, for everyone
CREATE TABLE funding_runs (
  id                  UUID PRIMARY KEY,
  kind                TEXT NOT NULL
    CHECK (kind IN ('stamps', 'chequebooks', 'batch_purchase', 'archive_stamp', 'archive_job')),
  title               TEXT NOT NULL CHECK (title <> '' AND char_length(title) <= 120),
  choice              JSONB NOT NULL CHECK (jsonb_typeof(choice) = 'object'),
  needs               JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(needs) = 'array'),
  state               TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'failed', 'cancelled')),
  slot                SMALLINT NULL CHECK (slot BETWEEN 1 AND 5),
  failure             TEXT NULL CHECK (failure IS NULL OR failure <> ''),
  started_by_user_id  UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  started_by          TEXT NOT NULL CHECK (started_by <> ''),
  started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at         TIMESTAMPTZ NULL,
  dismissed_at        TIMESTAMPTZ NULL,
  CONSTRAINT funding_runs_kind_is_the_choice CHECK (choice ->> 'kind' = kind),
  CONSTRAINT funding_runs_open_holds_a_slot CHECK ((state = 'open') = (slot IS NOT NULL)),
  CONSTRAINT funding_runs_open_is_unfinished CHECK ((state = 'open') = (finished_at IS NULL)),
  CONSTRAINT funding_runs_failure_of_a_failed CHECK (failure IS NULL OR state = 'failed'),
  CONSTRAINT funding_runs_dismissed_once_finished CHECK (dismissed_at IS NULL OR state IN ('done', 'failed'))
);

-- At most five open runs: an open run holds one of five slots, each once.
CREATE UNIQUE INDEX funding_runs_slot_idx ON funding_runs (slot) WHERE slot IS NOT NULL;

-- The list every console reads: the open runs and the finished ones nobody
-- dismissed.
CREATE INDEX funding_runs_listed_idx ON funding_runs (started_at)
  WHERE state = 'open' OR (state IN ('done', 'failed') AND dismissed_at IS NULL);

-- What the open runs hold, so no two act on the same thing: the primary key
-- refuses a second run the same hold. A run's rows are written with it and
-- deleted in the statement that takes it out of 'open'. A run holds what its
-- operation acts on and no node, so several runs fund one node; an archive
-- stamp bought on the Stamps tab has no row here.
--
--   kind  'batch' for a batch topped up or diluted, 'chequebook' for a
--         chequebook moved, 'row' for the row Buy new buys for, 'archive_job'
--         for the archive whose stamp is bought
--   key   `0x` and 64 hex digits in lower case for a batch, as the funding API
--         names one; the manager's node id for a chequebook and for a row; the
--         archive's id for an archive job
CREATE TABLE funding_run_holds (
  kind    TEXT NOT NULL CHECK (kind IN ('batch', 'chequebook', 'row', 'archive_job')),
  key     TEXT NOT NULL CHECK (key <> '' AND char_length(key) <= 200),
  run_id  UUID NOT NULL REFERENCES funding_runs(id) ON DELETE CASCADE,
  PRIMARY KEY (kind, key)
);

CREATE INDEX funding_run_holds_run_idx ON funding_run_holds (run_id);

-- What was done to a run, in order, and by whom.
--
--   kind       FundingRunEventKind: 'started', 'needs' when the needs were
--              fixed afresh, 'sent', 'arrived' by the read that first found
--              every node holding its target, 'asked', 'cancelled', 'ended' by
--              a user, 'finished' by the read that found the operation at its
--              end, 'dismissed'
--   record_id  for 'sent', the bulk id of the send in funding_transfers; for
--              'asked', the id of the operation's record: a bulk id in
--              funding_stamp_operations or funding_chequebook_operations, a
--              batch_purchases id, or an archive_stamp_purchases id. The run
--              writes it before it asks for the send or the operation, so a
--              record is never without its run; an id no record carries was
--              never asked for
--   by         the operator's username at the time, and null for 'arrived'
--              and 'finished', which a read records
--
-- The send a run stands on is its latest 'sent' after its latest 'started' or
-- 'needs', and its funds have arrived once an 'arrived' follows that same
-- 'started' or 'needs'. A run asks for one operation: the partial unique index
-- keeps 'asked' to one row a run.
CREATE TABLE funding_run_events (
  run_id      UUID NOT NULL REFERENCES funding_runs(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  kind        TEXT NOT NULL
    CHECK (kind IN ('started', 'needs', 'sent', 'arrived', 'asked', 'cancelled', 'ended', 'finished', 'dismissed')),
  record_id   UUID NULL,
  by_user_id  UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  by          TEXT NULL CHECK (by IS NULL OR by <> ''),
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (run_id, seq),
  CONSTRAINT funding_run_events_record_of_a_send_or_an_ask CHECK ((kind IN ('sent', 'asked')) = (record_id IS NOT NULL)),
  CONSTRAINT funding_run_events_a_read_has_no_user CHECK ((kind IN ('arrived', 'finished')) = (by IS NULL))
);

CREATE UNIQUE INDEX funding_run_events_asked_idx ON funding_run_events (run_id) WHERE kind = 'asked';

-- A send and an operation's record belong to one run.
CREATE UNIQUE INDEX funding_run_events_record_idx ON funding_run_events (record_id) WHERE record_id IS NOT NULL;
