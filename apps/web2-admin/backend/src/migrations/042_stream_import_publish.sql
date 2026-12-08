-- Publishing an uploaded video when its import is done.
-- docs/architecture/vod-upload.md, "The last step".
--
--   publish_when_done  what the start chose: true makes the import publish
--                      the stream, as a system actor, once it gives the
--                      stream its recording. False, the default and what
--                      every row there is today takes, leaves the stream a
--                      draft for Publish on its page. A publish that fails
--                      leaves the import done and the stream a draft.
--
-- An older admin reads no such column and publishes nothing by itself.

ALTER TABLE stream_imports ADD COLUMN publish_when_done BOOLEAN NOT NULL DEFAULT false;
