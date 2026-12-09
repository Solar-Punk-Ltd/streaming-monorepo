# Uploading a video

A brand has videos that were never broadcast: a talk recorded on a camera, an edited cut, a trailer.
The admin takes such a file from a user's browser, turns it into a recording on Swarm, and lists it in
the catalogue, where viewers play it as they play any recorded stream. It is the opposite of an
export, which turns a recording into a file. The shapes and the routes are in
`apps/web2-admin/common/src/import.ts`.

In the code the job is an import, as the opposite of an export. The console calls it an upload.

## An upload stream

An uploaded video is a stream of its own, an upload stream.

- **How it is created.** "Upload a video" on the Streams page creates it (`POST /api/streams/upload`)
  from what any stream is created from: a title, a description, tags and a date. Its media type is
  video. The row is marked `upload` when it is inserted, and nothing changes the mark.
- **No stage.** No stage broadcasts it, so it has no stage, its page shows no encoder details, and
  it is never live. The check `streams_upload_no_stage` (migration 040) holds such a row to a draft,
  a publish under way or a recording, with no stage.
- **Its life.** It is a draft from its creation. An import gives it its recording, and from then on
  it is published, edited, unpublished and deleted as any recorded stream is: a publish lists it as a
  recording, with its image, title and tags. A person publishes it on its page, unless the start
  ticked "Publish when done", which has the import publish it once it is done.
- **One video.** An upload stream takes an import while it holds no recording. Another video is
  another stream.
- **What it refuses**, each with 409 `upload_stream`: a stage, Rotate key and Finish, and a publish
  before it holds its recording.

Its page shows the upload panel where a broadcast stream shows its encoder details.

## Who writes it to Swarm

The admin writes an uploaded video itself, through the catalogue node, and signs its feeds with the
brand key, the key it signs the catalogue with.

- **The owner.** A stream with no stage has the brand key's address as its owner, and an upload
  stream is one. So the owner on its catalogue entry is the owner of the feeds the viewer plays, as
  for every stream.
- **The key that signs is the owner.** A start gives the stream the brand key's address as it is
  then, which a stream may take while it holds no recording, and the import signs as that address.
  Every playlist is written for a slot of that owner, and the writer refuses, before it posts
  anything, when its key signs as another address. So an upload stream made before the brand key
  changed gets a recording its entry can be read by.
- **One writer per feed.** The admin is the only writer of an upload stream's feeds, and writes each
  slot once. A stage's uploader is answered about the streams of its own stage alone, and an upload
  stream has none.
- **The format is the uploader's.** The segments, the playlists and the master playlist are what a
  stage's uploader leaves when a broadcast ends, so the players, the export, the archive and the
  check of recordings read an uploaded video with the code that reads a broadcast's recording.

## One place, one buffer

One job exists at a time for the whole admin: an export, an archive or an import. All three work
through the one catalogue node, and the export and the import share one buffer on the disk, the
folder `EXPORT_DIR`.

- **The place.** An import takes the lock the jobs share (`domain/jobPlace.ts`), checks that no
  export and no archive holds the place, then begins. It holds the place in every state but `done`,
  a user's pause included, because its file stays in the buffer. While it holds the place, no
  export, archive or other import starts, and each says which job is in the way.
- **The buffer holds one file.** A start deletes the kept export file, and the start's confirm says
  so when one is kept. An export starts once the import is done or cancelled, and by then the import
  has emptied the buffer.
- **The room.** The import keeps a tenth of the disk free, as the export does. The buffer holds the
  uploaded file and, beside it, the segments of one quality at a time, so a start needs twice the
  file's size above the share kept free. A larger file is refused with the largest size the server
  takes now. `IMPORT_MAX_BYTES` sets a lower limit when a host wants one.
- **The folder.** The files live in `EXPORT_DIR/<import id>/`: the file as `upload`, and a folder of
  segments per quality. No path is made from the file's own name.
- **Two sweeps, one rule.** The export and the import each sweep `EXPORT_DIR`, and each keeps the
  folders named by the export's id and by the import's, so neither deletes the other's. Any other
  folder named by an id is deleted.
- **The widget.** Every signed-in user sees the import in the header of every page, as an export is
  seen, and every user can act on it.

## Receiving the file

The browser sends the file in parts of 4 MiB at most, each with the offset it starts at
(`PUT /api/import/:id/file?offset=`). A part is one request body, and it stays under the 6 MB body
the proxies in front of the API take.

- **A part lands at the offset the server holds, and nowhere else.** A part at any other offset is
  answered 409 with the offset the next part starts at, and the browser carries on from there.
- **It resumes.** After a reload, a lost connection or a restart of the admin, the user picks the
  file again. The console checks its name, size and last change against the import's, reads the
  offset, and sends the rest. Any signed-in user can do that.
- **A file that stopped arriving** keeps the place. The widget says how long the import has waited
  for a part, and a user carries on, picks another file with "Replace file", or cancels.
- **The file is whole** when the bytes received reach the size the start declared. The check
  follows by itself.

## Checking the file

ffprobe reads the received file, with one pass over the video's packets for its keyframes.

| Finding                                              | Outcome                                               |
| ---------------------------------------------------- | ----------------------------------------------------- |
| No readable container, no picture track or no length | the import pauses as `file`, with ffprobe's finding   |
| A video that can be cut as it is                     | the file's own quality is cut by copy                 |
| Any other video ffmpeg decodes                       | the file's own quality is re-encoded to H.264 and AAC |

A video is cut as it is when all of this holds: H.264 in 8-bit 4:2:0, in a profile browsers play;
progressive, with no rotation, since MPEG-TS carries none; AAC-LC sound of two channels at most, or
no sound; keyframes close enough that no segment comes out above 2.5 seconds; and a picture and a
bitrate inside its top rung's. The panel says why a file is re-encoded.

The type the browser names and the file's ending decide nothing. A `file` pause offers "Replace
file" and Cancel.

**An uploaded file names nothing but itself.** ffprobe and ffmpeg run with `-protocol_whitelist file`
and open a video container alone: MP4 and MOV, Matroska and WebM, AVI, MPEG-TS, FLV, MPEG-PS, ASF and
Ogg. A playlist or a list of files that poses as a video is refused as a `file` pause, so an
uploaded file makes neither tool fetch an address or read another file on the server.

## Qualities

An import cuts the file to the stack's default ladder, the one a stage encodes a broadcast to: 1080p
at 5000 kbit/s, 720p at 2800, 480p at 1200 and 360p at 700.

- **The file's own quality** is its top rung: the smallest rung whose box holds the picture. A
  larger picture, such as 4K, is scaled down into 1080p. Every import writes it.
- **Lower qualities.** A start can add any rung under the top one. No quality is scaled up, so a
  720p file has 480p and 360p to add.
- **The file's own quality is copied when it can be.** ffmpeg cuts the video and the sound into
  MPEG-TS segments as they are, which costs little processor time.
- **Every other quality is re-encoded** by the admin's ffmpeg with the stack's encoder settings:
  H.264 at the rung's bitrate, fitted inside the rung's box at the file's own aspect ratio, so a
  portrait clip keeps its shape. The sound is copied when it is AAC-LC and encoded to AAC otherwise.
- **The frame rate is the file's own.** A re-encoded quality keeps the file's frames at their own
  instants, a variable frame rate included. A rate above 30 frames a second is divided: 60 becomes
  30, 50 becomes 25, and 59.94 becomes 29.97.
- **Segments are a broadcast's.** A segment is 2 seconds, the stage's own length. A copied quality
  is cut at the file's own keyframes, the first at or after every 2 seconds, and a re-encoded one
  has a keyframe and a cut every 2 seconds.
- **Every quality of one file has the same segments.** The file's own quality is cut first, and the
  starts of its segments are where each lower quality gets a keyframe and a cut. The playlists then
  give segment n one length and one date in every quality, the file's own quality's, so a player
  changes quality at any segment and lands on the same instant. A cut is exact where the quality
  keeps the file's frames. Where its frame rate is divided, a cut that falls between two of its
  frames lands on the nearest one, half a frame away at most, and the number of segments is the
  same.
- **The cuts go to ffmpeg in a file.** ffmpeg reads the list of instants from a file in the
  quality's folder, so a video of any length is cut. An ffmpeg before 7.0, which the admin's image
  does not carry, reads no such file: it takes the list on its command line, and a list longer than
  one argument holds is refused before ffmpeg starts.
- **One quality at a time.** A quality is cut into the buffer, posted, and its segments leave the
  buffer before the next is cut.
- **Names.** An import of one quality writes a single-quality recording, named `source` as a
  single-quality broadcast's is. An import of several writes a ladder whose qualities carry their
  rungs' names, such as `1080p` and `720p`.

## What is written

Everything is posted to the catalogue node under one archive stamp, the one the start named: an
immutable batch on that node that the brand buys and tops up
([Archive stamps](web2-admin.md#archive-stamps)).

1. **Each segment**, through `POST /bytes` with redundancy level 1, the level a stage's uploader
   posts a segment with. The node answers the segment's reference, and the import adds it to the
   quality's ledger.
2. **Each quality's playlist**, once every segment of the quality is on Swarm: one finished HLS
   media playlist in the uploader's form, with `#EXT-X-VERSION:3`, the target duration,
   `#EXT-X-PLAYLIST-TYPE:VOD`, media sequence 0, then for every segment its date-time, its length
   and its bare reference, and `#EXT-X-ENDLIST`. The dates count on from the stream's date. It is
   written into slot 0 of the quality's feed, and the feed takes no further slot: a player reads a
   slot above a recording's as the broadcast coming back.
3. **The master playlist**, for a ladder: one entry per quality, lowest first, each naming its feed
   as `swarm://<owner>/<topic>`. It is written into slot 0 of the stream's own feed.

| Recording   | The stream's own feed, slot 0 | Each quality's feed                                                                                                      |
| ----------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| One quality | the quality's playlist        | none                                                                                                                     |
| A ladder    | the master playlist           | a topic derived from the stream's topic and the quality's name, as the uploader derives a rung's; its playlist at slot 0 |

A playlist above 4096 bytes is a single-owner chunk that wraps the root of the uploaded text, as
bee-js writes a feed update, which is how a broadcast's recording is written and read. An uploaded
video has no gap entries, no seams and no time markers: those belong to a live broadcast.

**The last step is one transaction.** The stream takes the slot of its recording and its length,
a ladder's qualities become its renditions, each quality gets a complete archive row on the stamp,
and the import is done. The stream is a draft that holds a recording then, and a publish lists it.

**Publish when done.** A start that ticked it has the import publish the stream itself once it is
done, after `import.done`, as the system actor `import`, through the same publish as Publish on the
stream's page. Left unticked, the default, the stream waits as a draft. A publish that fails leaves
the import done and the stream a draft that holds its recording: nothing pauses or tries again, the
failure is logged at warn, and a person publishes it on its page. A restart between the last step
and the publish leaves the same. The panel and the widget say "Published when done" while the
import runs, and once it is done "Published", or "Not published: publish it on its page" with a
link to the page, by the stream's status, which the import's summary carries.

**An uploaded video is archived from the start.** Its qualities sit on an archive stamp, so the
stream shows "Archived", the Archive page lists it with the stamp's time left, a publish stamps its
image under that stamp, and "Copy onto another stamp" carries it to a further stamp before the first
runs out. The recording lasts while one of its stamps does.

## The job

| State       | What happens                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `receiving` | the browser sends the file into the buffer                                                                                     |
| `checking`  | ffprobe reads it, and the import decides how each quality is made and whether the stamp has the room                           |
| `preparing` | ffmpeg cuts the quality in turn into segments                                                                                  |
| `writing`   | that quality's segments are posted under its tag                                                                               |
| `verifying` | every quality is posted; the import waits for the node to report every chunk synced, writes the playlists, and waits for those |
| `paused`    | stopped, with a reason                                                                                                         |
| `done`      | the stream holds its recording, and the buffer is empty                                                                        |

`preparing` and `writing` alternate, one quality after another. It never fails, it pauses, and a
user decides. The panel comes to front once per pause for the user who started it.

| Reason    | When                                                                    | Choices                            |
| --------- | ----------------------------------------------------------------------- | ---------------------------------- |
| `user`    | a user paused it                                                        | Resume, Cancel                     |
| `file`    | the file is no video the admin can take                                 | Replace file, Cancel               |
| `disk`    | the server ran short of free disk                                       | Try again, Cancel                  |
| `batch`   | the stamp ran out, is full, lacks the room, or can be written no longer | another stamp, Try again, Cancel   |
| `node`    | the catalogue node does not answer                                      | Try again, Cancel                  |
| `funds`   | the catalogue node's chequebook is under the archive's floor            | Try again after funding it, Cancel |
| `problem` | anything else, such as ffmpeg stopping or a tag that stopped moving     | Try again, Cancel                  |

- **Tag.** Each quality gets one Bee tag, and every post of the quality carries it, the playlist
  included. One post is a whole segment, which the node splits into chunks, and the tag's `split`
  counts the chunks. A quality is on Swarm when the node has answered every post of it and the tag's
  `synced` and `seen` together equal its `split`. The import saves the `split` it reads after the
  last post. A later reading under it means the node lost count, and a tag the node no longer knows
  cannot say what reached Swarm: either way that quality alone starts over. Its tag, its counts, its
  ledger and its slot are cleared, and it is cut and posted again from its first segment under a
  new tag, which costs pushes and no room. The other qualities stay as they are. The count of posts the import keeps says where the
  posting carries on.
- **Push window.** The import stops posting while a tag's `split` is more than
  `ARCHIVE_PUSH_WINDOW_CHUNKS` ahead of what reached Swarm, so the node's push queue stays short for
  the catalogue's own writes.
- **Room.** At `checking`, once the video's length is read, the import compares the stamp's room
  with an upper bound for every quality picked, from each rung's bitrate and the length, and the
  file's own bytes for a copy. A stamp that lacks it pauses the import as `batch` before anything is
  posted. Before each quality is posted the import compares again, with the bytes of the quality's
  own segments. The panel's figure before a start is a guess from the file's size.
- **Resume.** The ledger is the list of segments posted. After a pause or a restart of the admin,
  receiving carries on at the offset held, a quality being prepared is prepared again from its
  start, and a quality being posted carries on after its last segment in the ledger. A segment
  posted twice takes no more room: the same bytes under the same stamp are the same chunks.
- **A catalogue node designated anew.** The import reads the node at every step and carries on
  through the one designated then. That node knows none of the tags, so a quality whose tag it does
  not know starts over, as above. An archive stamp sits on one node, so the import's stamp is not on
  the new one: the import pauses as `batch` before it posts there, and another stamp is the answer.
- **Another stamp.** After a `batch` pause a user picks another archive stamp. The import writes the
  whole recording there, every quality from its first segment, so the recording sits on one stamp.
  The file is still in the buffer, so the browser sends nothing again.
- **Cancel.** The import stops, its row and its buffer are deleted, and the stream stays an upload
  stream with no recording, which takes a new import. The playlists are written last, so a cancelled
  import leaves no playlist and no viewer finds its segments. The chunks already posted stay on the
  stamp for the stamp's life: nothing is taken off an immutable batch. The confirm says how many
  chunks that is.
- **Deleting the stream** while its import runs cancels the import.

## What it costs

- **Postage.** The recording takes room on the archive stamp: about a quarter more chunks than its
  segments' bytes divided by 4096, parity and the tree included. The panel shows the estimate
  against each stamp's room before a start, from the file's size and the qualities picked. "Buy an
  archive stamp", under the stamp picker and at the `batch` pause's stamp step, opens the Stamps
  tab's buy dialog, and its Start Wizard starts a funding run ([funding-runs.md](funding-runs.md))
  that buys a stamp of its own and holds nothing. The dialog starts on the smallest depth that
  holds the estimate: before a start, of the file and the qualities picked; at the pause, of the
  whole recording, since another stamp takes every quality from its first segment. The panel
  reads the stamps again each time a run moves on, and picks the new one when the stamp picked
  lacks the room or none is picked.
- **Bandwidth.** The catalogue node pays its peers from its chequebook to push, about 388,000
  accounting units a chunk, as an archive's push does. Under `ARCHIVE_CHEQUEBOOK_FLOOR_BZZ` the
  import pauses as `funds`.
- **Time.** The push to Swarm sets the pace: 0.5 to 0.8 MB/s on a light node with about 90 peers, as
  the archive measured it. An hour of 1080p, about 2.7 GB and 650,000 chunks with parity, takes 55
  to 85 minutes, and each lower quality adds its own bytes. A re-encode runs before its quality is posted,
  at the speed the host's processor gives it; `IMPORT_FFMPEG_THREADS` bounds the threads ffmpeg takes.

## How it meets the rest

- **The catalogue.** The entry of an upload stream is built from its row as any entry is: the owner,
  the topic, the slot and the length of its recording, and a ladder's renditions with their slots.
- **Players.** A viewer plays it from the slots the entry names, as it plays an archived recording.
- **Exports.** An export of an uploaded video reads it back through the catalogue node into an MP4.
- **Archives.** Further copies onto other archive stamps are made from the Archive page.
- **Lost recordings.** A check reads an uploaded video as any recording, from its archive stamp.
- **Test streams.** A test stream is broadcast on a stage, so the two marks never meet on one row.
- **The audit log.** `stream.create` carries `upload: true`, and the import records `import.start`,
  `import.pause`, `import.resume`, `import.replace_file`, `import.use_stamp`, `import.cancel` and
  `import.done`, each with the stream, the file's name and size, and the stamp. `import.start`
  carries `publishWhenDone`, and a publish when done is a `stream.publish` by the system actor
  `import`.

## What it keeps

| Table                      | Holds                                                                                                                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streams.upload`           | the mark of an upload stream                                                                                                                                                                   |
| `stream_imports`           | at most one row: the stream, the file, the bytes received, the stamp, the state, the pause, who started it, and whether it publishes the stream when done (`publish_when_done`, migration 042) |
| `stream_import_qualities`  | one per quality: how it is made, its state, its counters, its tag and its playlist's slot                                                                                                      |
| `stream_import_segments`   | the segments posted, with their references: the resume ledger and what a playlist is built from                                                                                                |
| `stream_import_dismissals` | who closed the widget of a finished import                                                                                                                                                     |

Its settings are `EXPORT_DIR`, the buffer it shares with the export, `IMPORT_MAX_BYTES`, unset
unless a host limits the file's size, and `IMPORT_FFMPEG_THREADS`. It reads the archive's
`ARCHIVE_PUSH_WINDOW_CHUNKS` and `ARCHIVE_CHEQUEBOOK_FLOOR_BZZ`.

## The API

| Route                              | What it does                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/streams/upload`         | creates an upload stream                                                                                                      |
| `GET /api/streams/:id/import`      | what the panel offers: the largest file, the qualities, why none can start                                                    |
| `POST /api/streams/:id/import`     | starts an import: the file's name, size and last change, the stamp, the qualities, and `publishWhenDone`, false when left out |
| `GET /api/import`                  | the import on the server, or none                                                                                             |
| `PUT /api/import/:id/file?offset=` | one part of the file                                                                                                          |
| `POST /api/import/:id/actions`     | pause, resume, replace the file, use another stamp, cancel, dismiss                                                           |

Every route needs a session, and every signed-in user may use each. A start or an action that cannot
be done now answers 409 `import_refused` with the problem and the sentence the console shows.
