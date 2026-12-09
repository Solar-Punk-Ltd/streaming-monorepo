-- Uploading a video: an upload stream, and the import that gives it its
-- recording. docs/architecture/vod-upload.md.
--
-- An upload stream is a stream of its own that holds an uploaded video in
-- place of a broadcast. The admin cuts the file into a recording's segments
-- and writes them to Swarm itself, signed with the brand key, so the row's
-- owner is the brand key's address, as it is on every row with no stage.
--
--   upload   true on a row created as an upload stream. The insert sets it
--            and no other statement of the admin writes it.
--
-- The check is the database's own guard that no stage broadcasts an upload
-- stream: such a row has no stage, is no test stream, and is a draft, being
-- published or recorded, never published without a recording and never live.
-- Every row there is today is no upload stream, so the check holds for all of
-- them. Before going back to an older admin, delete the upload streams: it
-- reads no such column, and offers such a row a stage.

ALTER TABLE streams ADD COLUMN upload BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE streams ADD CONSTRAINT streams_upload_no_stage CHECK (
  NOT upload
  OR (
    stage_id IS NULL
    AND NOT test
    AND status IN ('draft', 'publishing', 'vod')
  )
);

-- The import: one for the whole admin, so this table holds at most one row,
-- the import under way or the one that finished last. Starting an import
-- deletes a done row first, and is refused while the row is in any other
-- state. Cancel deletes the row. It holds the one place a job has in every
-- state but done (domain/jobPlace.ts). Its files live in EXPORT_DIR/<id>/, the
-- export's buffer, and a folder without a row is deleted.
--
--   stream_id        the upload stream it gives a recording. Deleting the
--                    stream deletes the row, and the job and the folder sweep
--                    stop and clean up.
--   file_name, size_bytes, last_modified
--                    the file as the browser described it at the start: its
--                    own name, its size, and its last change in milliseconds
--                    since 1970. The three say whether a file picked again
--                    is the same one. No path is made from the name.
--   bytes_received   how many bytes of the file the buffer holds. A part is
--                    appended at exactly this offset, in the statement that
--                    moves it on, so two senders never interleave.
--   last_part_at     when the last part arrived.
--   batch_id         the archive stamp it writes onto, 64 hex digits in lower
--                    case with no 0x, as stream_archives names one.
--   feed_owner       the owner its feeds are signed as: the brand key's
--                    address as it is at the start, which the stream takes
--                    as its owner in the statement that starts the import.
--   anchor           the instant the first segment of every quality is dated
--                    at: the stream's scheduled start, or the start of the
--                    import when it has none.
--   state            receiving, checking, preparing, writing, verifying,
--                    paused or done.
--   pause_reason     user, file, disk, batch, node, funds or problem: set
--                    while paused, and only then.
--   paused_in        the state a resume returns to: set while paused, and
--                    only then.
--   pause_message, paused_at
--                    the sentence the console shows for the pause, and when
--                    it paused: the panel comes to front once per pause, for
--                    the user who started it.
--   checked          what ffprobe read from the file, as the API's
--                    ImportFileCheck, once the check ran.
--   duration_seconds the video's length, once the check ran.
--   started_by_user_id, started_by, started_at, updated_at, finished_at
--                    who started it and when, as stream_exports has them.

CREATE TABLE stream_imports (
  id                  UUID PRIMARY KEY,
  -- At most one row, as stream_exports.slot.
  slot                BOOLEAN NOT NULL DEFAULT TRUE UNIQUE CHECK (slot),
  stream_id           UUID NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
  file_name           TEXT NOT NULL CHECK (file_name <> ''),
  size_bytes          BIGINT NOT NULL CHECK (size_bytes > 0),
  last_modified       BIGINT,
  bytes_received      BIGINT NOT NULL DEFAULT 0,
  last_part_at        TIMESTAMPTZ,
  batch_id            TEXT NOT NULL CHECK (batch_id ~ '^[0-9a-f]{64}$'),
  feed_owner          TEXT NOT NULL,
  anchor              TIMESTAMPTZ NOT NULL,
  state               TEXT NOT NULL DEFAULT 'receiving',
  pause_reason        TEXT,
  paused_in           TEXT,
  pause_message       TEXT,
  paused_at           TIMESTAMPTZ,
  checked             JSONB,
  duration_seconds    DOUBLE PRECISION,
  started_by_user_id  UUID REFERENCES users(id) ON DELETE SET NULL,
  started_by          TEXT NOT NULL,
  started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at         TIMESTAMPTZ,
  CONSTRAINT stream_imports_state
    CHECK (state IN ('receiving', 'checking', 'preparing', 'writing', 'verifying', 'paused', 'done')),
  CONSTRAINT stream_imports_pause_reason
    CHECK (pause_reason IS NULL OR pause_reason IN ('user', 'file', 'disk', 'batch', 'node', 'funds', 'problem')),
  CONSTRAINT stream_imports_paused_in
    CHECK (paused_in IS NULL OR paused_in IN ('receiving', 'checking', 'preparing', 'writing', 'verifying')),
  -- Paused, why, and where it carries on from, is one fact.
  CONSTRAINT stream_imports_paused_with_reason
    CHECK ((state = 'paused') = (pause_reason IS NOT NULL) AND (state = 'paused') = (paused_in IS NOT NULL)),
  CONSTRAINT stream_imports_received_within_size CHECK (bytes_received >= 0 AND bytes_received <= size_bytes),
  -- Past receiving, the whole file is in the buffer.
  CONSTRAINT stream_imports_whole_file_past_receiving
    CHECK (state IN ('receiving', 'paused') OR bytes_received = size_bytes),
  CONSTRAINT stream_imports_done_with_moment CHECK ((state = 'done') = (finished_at IS NOT NULL))
);

-- One row per quality of the import, in the order they are made.
--
--   name             what the start named: 'source', the file's own picture
--                    size, or a rung's name such as '720p'.
--   position         its place in the order: the file's own quality is 0.
--   rendition        the recording's name for it: 'source' when the import
--                    writes one quality, the height such as '1080p' when it
--                    writes a ladder. Null until the check.
--   made_by          copy or transcode, once the check decided.
--   width, height    its picture size, once the check decided.
--   feed_topic       the feed its playlist is written to, as a UUID: the
--                    stream's own topic for a single quality, the rung's
--                    derived topic in a ladder. Null until the check.
--   state            waiting, preparing, writing, verifying or done.
--   prepared_seconds how far ffmpeg is through the file.
--   segments_total, bytes
--                    its segments in the buffer and their bytes, once
--                    prepared.
--   tag_uid          the Bee tag every post of this quality carries.
--   posts            the posts the import made under the tag, a segment or
--                    a playlist each, as it counted them: where the posting
--                    carries on.
--   chunks_posted, chunks_synced
--                    the tag's split, which counts chunks, many to a post,
--                    and its synced and seen together, as last read. The
--                    quality is on Swarm when every post is answered and the
--                    two are equal. A later split under the one saved after
--                    the last post means the node lost count.
--   bandwidth, avg_bandwidth
--                    the peak and the mean bitrate of its segments in bits a
--                    second, once prepared: what the master playlist and the
--                    catalogue entry carry.
--   manifest_index   the feed slot its playlist was written to, once done.
--   bucket_sum_before
--                    the stamps used on the batch when its writing began.

CREATE TABLE stream_import_qualities (
  import_id          UUID NOT NULL REFERENCES stream_imports(id) ON DELETE CASCADE,
  name               TEXT NOT NULL CHECK (name <> ''),
  position           INT NOT NULL CHECK (position >= 0),
  rendition          TEXT,
  made_by            TEXT CHECK (made_by IS NULL OR made_by IN ('copy', 'transcode')),
  width              INT,
  height             INT,
  feed_topic         TEXT,
  state              TEXT NOT NULL DEFAULT 'waiting',
  prepared_seconds   DOUBLE PRECISION NOT NULL DEFAULT 0,
  segments_total     INT,
  bytes              BIGINT,
  tag_uid            BIGINT,
  posts              BIGINT NOT NULL DEFAULT 0,
  chunks_posted      BIGINT NOT NULL DEFAULT 0,
  chunks_synced      BIGINT NOT NULL DEFAULT 0,
  bandwidth          BIGINT,
  avg_bandwidth      BIGINT,
  manifest_index     BIGINT CHECK (manifest_index IS NULL OR manifest_index >= 0),
  bucket_sum_before  BIGINT,
  PRIMARY KEY (import_id, name),
  UNIQUE (import_id, position),
  CONSTRAINT stream_import_qualities_state
    CHECK (state IN ('waiting', 'preparing', 'writing', 'verifying', 'done')),
  CONSTRAINT stream_import_qualities_done_with_slot CHECK (state <> 'done' OR manifest_index IS NOT NULL)
);

-- The segments posted, which is the resume ledger and what a quality's
-- playlist is built from: one row per segment the node answered a reference
-- for.
--
--   sequence          the segment's place in its quality, from 0.
--   reference         the Swarm reference the node answered, 64 hex digits.
--   bytes             the segment's size.
--   duration_seconds  the video it holds.

CREATE TABLE stream_import_segments (
  import_id         UUID NOT NULL,
  quality           TEXT NOT NULL,
  sequence          INT NOT NULL CHECK (sequence >= 0),
  reference         TEXT NOT NULL CHECK (reference ~ '^[0-9a-f]{64}$'),
  bytes             BIGINT NOT NULL CHECK (bytes > 0),
  duration_seconds  DOUBLE PRECISION NOT NULL CHECK (duration_seconds >= 0),
  PRIMARY KEY (import_id, quality, sequence),
  FOREIGN KEY (import_id, quality) REFERENCES stream_import_qualities(import_id, name) ON DELETE CASCADE
);

-- Who closed the widget of a finished import, as stream_export_dismissals.
CREATE TABLE stream_import_dismissals (
  import_id     UUID NOT NULL REFERENCES stream_imports(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dismissed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (import_id, user_id)
);
