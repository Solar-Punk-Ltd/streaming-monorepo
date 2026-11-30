-- The Funding page's History tab (docs/architecture/funding-history.md): the
-- record of every notice the admin sent, which the history reads beside the
-- journals of the sends, the stamp operations, the chequebook operations and
-- the purchases, and beside the audit log.
--
-- Going back to an older admin needs no step: it reads none of this.

-- A notice on one notification channel: one row for each notice and channel,
-- from the channel's first try of it. A channel keeps how its last notice
-- went (migration 035), and this keeps every one.
--
--   channel    which channel: 'email', 'slack' or 'telegram'. A row stays
--              when its channel is removed.
--   title      the notice's title, as the channel was handed it at its last
--   body       try, and its text.
--   subjects   what the notice tells of, in the names of whoever raised it:
--              for stamp auto top-up a warning or a coming top-up. A notice
--              tried again is found by them.
--   raised_at  when the notice was raised, at its last try.
--   state      'sent' once the channel took it, 'failed' while it has not.
--   error      why the last try failed, null once the channel took it.
--   attempts   how many times the channel was tried with it.
--   first_at   when it was tried first.
--   at         when it was tried last: the moment the history shows it at.
CREATE TABLE notification_sends (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel    TEXT NOT NULL CHECK (channel IN ('email', 'slack', 'telegram')),
  title      TEXT NOT NULL CHECK (title <> ''),
  body       TEXT NOT NULL CHECK (body <> ''),
  subjects   TEXT[] NOT NULL,
  raised_at  TIMESTAMPTZ NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('sent', 'failed')),
  error      TEXT NULL,
  attempts   INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  first_at   TIMESTAMPTZ NOT NULL,
  at         TIMESTAMPTZ NOT NULL,
  CONSTRAINT notification_sends_error_of_state CHECK ((state = 'failed') = (error IS NOT NULL AND error <> '')),
  CONSTRAINT notification_sends_last_after_first CHECK (at >= first_at)
);

-- The history reads the notices by their moment, and a try finds a channel's
-- latest row by it.
CREATE INDEX notification_sends_at_idx ON notification_sends (at DESC, id DESC);
CREATE INDEX notification_sends_channel_at_idx ON notification_sends (channel, at DESC, id DESC);

-- The history reads each journal by the moment its action was asked for.
CREATE INDEX funding_transfers_created_at_idx ON funding_transfers (created_at DESC);
CREATE INDEX funding_stamp_operations_created_at_idx ON funding_stamp_operations (created_at DESC);
CREATE INDEX funding_chequebook_operations_created_at_idx ON funding_chequebook_operations (created_at DESC);
CREATE INDEX archive_stamp_purchases_started_at_idx ON archive_stamp_purchases (started_at DESC);

-- The audit rows the history shows: stamp auto top-up's settings, marks, job
-- pauses and Run jobs now, and the test notices. The steps of a purchase are
-- read from the audit log as well, by the purchase's id in `details`.
CREATE INDEX audit_log_funding_history_idx ON audit_log (at DESC, id DESC)
  WHERE action IN (
    'funding.auto_topup.settings',
    'funding.auto_topup.mark',
    'funding.auto_topup.unmark',
    'funding.auto_topup.job',
    'funding.auto_topup.run',
    'notification.channel.test'
  );
CREATE INDEX audit_log_purchase_steps_idx ON audit_log ((details ->> 'purchaseId'), at)
  WHERE action LIKE 'funding.purchase.%' OR action LIKE 'archive.purchase.%';
