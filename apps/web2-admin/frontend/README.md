# @streaming-monorepo/web2-admin-frontend

The console of the admin: the web app a brand's operators sign in to. This page says how to run
and develop it, what each of its pages does, and how its looks are built. It is a React 19, MUI 9
and Vite single-page app. It talks to [the backend](../backend/README.md) over `/api` and takes its
types from [`../common`](../common/).

## Run it

```bash
pnpm install                                               # anywhere in the repository, once for the whole workspace
pnpm --filter @streaming-monorepo/web2-admin-frontend dev  # http://localhost:5081
```

The dev server proxies `/api` to `VITE_WEB2_ADMIN_URL`, which defaults to `http://localhost:9877`,
the backend's port. To point it elsewhere:

```bash
VITE_WEB2_ADMIN_URL=http://127.0.0.1:9877 \
  pnpm --filter @streaming-monorepo/web2-admin-frontend dev
```

### Without the backend: the mock API

`scripts/mock-api.mjs` stands in for the backend with no dependencies, keeping everything in
memory. It is for working on the console only: it does not validate the way the backend does, and
it is not the contract. Use it to click through the console without Postgres or a Bee node:

```bash
node frontend/scripts/mock-api.mjs                         # from apps/web2-admin, listens on 127.0.0.1:9877
pnpm --filter @streaming-monorepo/web2-admin-frontend dev
```

From this package, `pnpm mock-api` does the same. Sign in as `admin` with the password
`admin1234`. Nothing deployed the mock, so its build line reads `Version development build`.

| Variable               | Default                  | What it does                                                                                                                                         |
| ---------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MOCK_API_PORT`        | `9877`                   | the port it listens on                                                                                                                               |
| `SEED_ADMIN_USERNAME`  | `admin`                  | the user it starts with                                                                                                                              |
| `SEED_ADMIN_PASSWORD`  | `admin1234`              | that user's password, which the console can change                                                                                                   |
| `MOCK_NO_USERS`        | unset                    | `true` starts with no users, the only way to see the console's "no users yet" screen                                                                 |
| `MOCK_NO_STAGES`       | unset                    | `true` starts with no stages: the Stages page's empty state, and a stage picker with nothing to pick                                                 |
| `MOCK_RECORDING`       | unset                    | `true` adds one more recording, which ended on 2026-09-11 and is finalized at start, beside the [seeded streams](#the-mock-streams)                  |
| `MOCK_FUNDING`         | unset                    | `off` shows the Funding page's "not set up" state. `refuse` and `lost` play the two failures, as [below](#the-mock-funding)                          |
| `MOCK_ARCHIVE`         | `off`                    | the archive seeded at start, as [below](#the-mock-archive): `off`, or a job state such as `copying` or `paused_batch`                                |
| `MOCK_EXPORT`          | `running`                | the export seeded at start, as [below](#the-mock-export): `running`, `paused`, `done`, `outdated` or `off`                                           |
| `MOCK_IMPORT`          | `off`                    | the upload seeded at start, as [below](#the-mock-upload): `off`, `receiving`, `stalled`, `processing`, `paused_file`, `paused_batch` or `done`       |
| `MOCK_IMPORT_PART_MS`  | `300`                    | how long the mock takes over each part of an uploaded file, so its progress can be seen moving                                                       |
| `MOCK_ARCHIVE_STAMPS`  | `some`                   | the archive stamps, as [below](#the-mock-funding): `some`, `none`, `buying`, `left`, `unoffered` or `expired`                                        |
| `MOCK_BATCH_PURCHASES` | `fresh`                  | Buy new on the Stamps tab, as [below](#the-mock-funding): `fresh`, `stages`, `failed`, `failed_ran_out`, `catalogue`, `catalogue_off` or `unoffered` |
| `MOCK_RECORDING_CHECK` | `none`                   | the latest check of the recordings, as [below](#the-mock-recording-check): `none`, `running`, `done` or `stopped`                                    |
| `MOCK_FUNDING_RUNS`    | `none`                   | the funding runs seeded at start, as [below](#the-mock-funding-runs): `none`, a step such as `needs` or `slow`, `done`, `failed`, `ended` or `full`  |
| `MOCK_DEFAULT_THEME`   | `swarm`                  | the host's default look `GET /api/config` answers. The mock checks no name. Set `web3privacy` to see a host's default at work                        |
| `VIEWER_BASE_URL`      | `http://localhost:10074` | the "open player catalogue" link. It must be a viewer built for this catalogue                                                                       |

#### The mock streams

Every start seeds three published streams on the catalogue, on the mock stage or, with
`MOCK_NO_STAGES`, on none. They show the states the stream page tells apart once a stream has gone
live:

- "Live now", live since 12 minutes before the start.
- "Ended a few minutes ago", which ended 5 minutes before the start and can go live again until 25
  minutes after it.
- "Ended days ago", which ended 3 days before and is finalized at start with a new key.

Four more recordings, which ended days or weeks before the start, carry an archive each, as
[below](#the-mock-archive).

So a default run never shows the Streams list's "No streams yet." state, and the live seed cannot
be deleted (`409 stream_live`, as the API answers).

Every stream carries `finishedAt`, null until it is finalized, and `restartUntil`, `endedAt` plus 30
minutes while it is `vod` and not finalized, and null otherwise. The window is fixed at 30 minutes,
the API's default, and the mock reads no `STREAM_RESTART_WINDOW_MINUTES`. Its sweep runs at start
and before every request under `/api/streams`. It finalizes every `vod` whose 30 minutes have
passed, or that has no `endedAt`, with a new key, and sets `publishKeyRotatedAt` and `finishedAt` to
that moment.

`POST /api/streams/:id/finish`, Finalize, does the same at once on a recording not finalized yet,
and answers `200 { stream, ingest }` with the new key. A live stream is `409 stream_live`, as on a
real host: the page keeps Finalize disabled on "Live now", and a call made anyway is refused. A
draft, published or publishing stream is `409 stream_not_started` and a finalized one
`409 stream_finished`. Each refusal is answered `{ error, id, message }` with the API's sentence.
An unknown id is `404 not_found`, the mock's own convention where the API answers
`stream_not_found`. Rotate key, Unpublish and Republish leave `finishedAt` as it is, and nothing in
the mock goes live, so nothing clears it.

#### The mock funding

Unless `MOCK_FUNDING` is `off`, the mock holds a brand wallet and the mock stage's nodes, one in
each address state. It takes the seeded password and locks it out for a minute after four wrong
ones. It answers every transfer, stamp operation and chequebook move with `settled` and `watched`
as the API works them out, names an open one in `openBulkId`, `openStampBulkId` or
`openChequebookBulkId` until it settles, and refuses another of the same kind until then.

- **Balance.** A send is confirmed in a block six seconds after it is made.
- **Stamps.** The view answers today's price of postage. The nodes hold one batch of each kind the
  tab shows: the catalogue's, an immutable one whose 30 days cost more than its node holds, one no
  dilution leaves 7 days, an expired one, and one its node could not be read about. A stamp bulk is
  checked as the API checks it, then sends its operations two seconds apart and confirms each six
  seconds after it is sent, when the batch gains its days or its depth and its node pays.
- **Archive stamps.** `MOCK_ARCHIVE_STAMPS=some`, the default, puts three on the catalogue node:
  "Talks", depth 22 with 200 days and room, "Spring", depth 20 with 120 days and nearly full, and
  "Autumn", depth 21 with 20 days, under the 30-day warning. `none` has none. `buying` adds a depth
  19 purchase, "Summer", waiting to be usable, which turns into a stamp 10 seconds after the mock
  starts. `left` adds "Old node", left on the mock stage's uploader, a node that is the catalogue
  node no longer, topped up only. `unoffered` answers every purchase as a manager that offers no
  purchases does. `expired` adds "Winter", depth 20, which ran out 3 days ago: its row has the
  trash button. The mock removes a stamp that has run out, as the manager does, and refuses one
  with time left in the manager's sentence. A purchase from the funding wizard is checked as the
  API checks it, the cost it names priced again, so a cost that differs is refused as a moved price. It is being bought for 5
  seconds, waits to be usable for 10 more, then is a stamp, its cost taken from the catalogue
  node's wallet. `MOCK_FUNDING=refuse` fails every purchase.
- **Buy new.** Every node but a gateway carries the manager's recommendation, the depth and kind of
  its batch. The 720p rung's batch has run out, and its wallet holds no xDAI, so its dialog says so
  and offers Start Wizard; a 480p rung has no batch at all. A purchase is checked as the API checks it,
  its cost priced again, and is being bought for 5 seconds, then waits for the network for 12. A
  rung's batch is then set on its node and the mock stage's uploader restarted in 4 seconds, or,
  while "Live now" is live on the stage, it waits for Restart now. A catalogue purchase moves the
  catalogue a slot a second, clears one thumbnail on the way, and releases the previous batch 3
  seconds after the move, which the Stages page shows too. `MOCK_BATCH_PURCHASES` seeds:
  - `fresh`, the default: no purchase yet.
  - `stages`: a 720p purchase restarting, with a stage line in each state: waiting for a broadcast,
    unknown, other settings waiting, applied, failed, waiting for the other rungs' batches and
    waiting for an earlier deploy (each with Try again and Skip restart), set by hand, stopped.
  - `failed`: a 720p purchase whose batch was bought and did not become usable in time.
  - `failed_ran_out`: the same purchase, its bought batch gone from the node since, so the row
    offers Buy new again and the line says why, with no Try again.
  - `catalogue`: the catalogue batch has run out, the move is on, and a purchase of its replacement
    is moving the catalogue.
  - `catalogue_off`: the catalogue batch has run out and the move is off, so its row says so.
  - `unoffered`: every purchase is refused as by an admin whose manager offers none.
- **Chequebooks.** The catalogue node's chequebook holds 1 xBZZ. Against a target of 2 xBZZ, the
  stage nodes hold a chequebook under it (whose node
  cannot pay a deposit to a target over 5.4 xBZZ), one over it, one at it (whose node holds no xDAI
  for gas), one whose node could not be read, a light gateway's shown read-only, and an ultra-light
  gateway with none. A chequebook bulk is checked as the API checks it, sends its moves two seconds
  apart, reports each `mined` two seconds after it is sent and confirms it six seconds after that.

With `MOCK_FUNDING=refuse`, every transfer fails at the relay with no block and is then mined
anyway six seconds later, and every stamp and chequebook operation is refused. With
`MOCK_FUNDING=lost`, every operation is first not known, as when the manager loses the chain's
answer, then sent three seconds later and confirmed.

#### The mock funding runs

Unless `MOCK_FUNDING` is `off`, the mock keeps the funding runs as the API does
([funding-runs.md](../../../docs/architecture/funding-runs.md)), under `/api/funding/runs`. At most
five are open, a sixth start is refused with `limit`, and a start on a batch, a chequebook, a Buy new
row or an archive that an open run holds answers `in_run` with that run's id. Each read works out
where each run stands from its send, the nodes' balances against their targets and its operation's
record. A run's send goes out as the Balance tab's does, behind the user's password, and lands on
the nodes once confirmed, six seconds later, which takes the run to Run. Its operation is asked as
its own tab asks it, with that tab's refusals, so a run and the tabs take turns at the brand wallet
and the manager. Cancel, End run and Dismiss answer the runs as they then stand.

`MOCK_FUNDING_RUNS` decides the runs seeded at start. Each but `full` is a 30-day top-up of one
batch, which another user started:

- `none`, unset: no run.
- `needs`: the immutable batch of the stage's own Bee node, whose node lacks xBZZ: at What's needed.
- `sending`: the same, its send on its way for a minute after the start.
- `arriving`: the same, its send settled and shown on the node 45 seconds after the start.
- `slow`: the same, its send settled three minutes before the start and never shown, so Send what is
  still missing is offered.
- `confirm`: the catalogue batch, whose node holds what it costs: at its confirm.
- `running`: the same, its top-up asked for and sent a minute after the start, then confirmed.
- `waiting`: the run of `needs`, while a send from the Balance tab holds the brand wallet for two
  minutes after the start.
- `done`, `failed`: the catalogue batch's run, finished, its top-up confirmed or refused by the node.
- `ended`: the run of `needs`, ended by that user after its send, which stays on the node.
- `full`: five open runs, so a start is refused: the run of `needs`; the catalogue batch's, which
  the seeded user started; chequebook moves of the 360p rung to 2 xBZZ; Buy new on the 480p rung;
  and an archive stamp.

#### The mock recording check

A check reads a recording a second and waits 5 seconds between its rounds, where the API waits ten
minutes. Of the seeded recordings, "Ended days ago" and "Last year's meetup" read as lost, the first
with an export file kept on the server as far as the check is told, and "Panel discussion" as
partly lost, its 1080p unread. Live streams and those inside their restart window are left
unjudged. A removal deletes the lost recordings, keeps the one with an export file as a draft, and
writes the feed once. `MOCK_RECORDING_CHECK` seeds the latest check: `none`, the default, none yet;
`running`, one started at start; `done`, one that has ended with that result; `stopped`, one that
stopped on the catalogue node's peers. The removal is refused while the catalogue batch has run out,
as with `MOCK_BATCH_PURCHASES=catalogue`.

#### The mock export

The mock exports as the API does, one export at a time: it reads for 45 seconds, joins for 5, and
keeps the file until the next export starts. Every quality is offered, 1080p to 360p, with sizes
estimated from the recording's length. `MOCK_EXPORT` decides the export seeded at start, of the first
seeded recording:

- `running`, unset: a 720p export another user started, so the header shows one moving at once.
- `paused`: one the seeded user started, which pauses on segments it could not read, so the panel
  comes to front. Every export started from the panel then pauses the same way part-way.
- `done`: a kept file, above the OBS panel of its stream and in the header.
- `outdated`: a kept file its stream recorded again after, which says it is out of date.
- `off`: none.

Save file answers a stand-in file under the export's name, not a video.

#### The mock archive

The mock archives as the API does, one archive at a time, sharing the place a job has with the
export: it measures for 6 seconds, copies for 60 and verifies for 8, and a new stamp is bought in 6
seconds and is usable 6 seconds later. The archive panel offers the catalogue node's archive stamps:
"Archive 2026", depth 22, with room; "Short talks", depth 20, nearly full and under the 30-day
warning; and "Old archive", expired, which is not offered. A new stamp is priced at the funding
mock's price of postage, from a catalogue node wallet of 10 xBZZ, and the funding wizard's confirm at
another cost is refused as `price_moved`, with the cost now. The panel reads the catalogue node's chequebook at 2
xBZZ, or at the archive's own reading while one exists (0.4 xBZZ with `MOCK_ARCHIVE=paused_funds`).
Its answer lists 1080p of "Ended days ago" on "Short talks" as well as on "Archive 2026", the further
copy the Archive page lists too, so the panel's copy mode shows a stream with copies on two stamps.
The mock's start still refuses a quality that is archived, so it starts no further copy.

The recordings carry an archive each, whichever `MOCK_ARCHIVE` is:

- "Ended a few minutes ago": none. The seeded archive is of this one.
- "Ended days ago": 1080p and 720p archived on "Archive 2026", with the hint that the stage batch of
  its other qualities has expired.
- "Workshop recording": 1080p archived with reduced protection, 12 parity chunks left out.
- "Panel discussion": 720p partly copied onto "Short talks".
- "Keynote, recorded twice": 1080p, outdated.
- "Last year's meetup": 1080p on "Old archive", expired.
- "Conference opening": 1080p on "Removed archive", a stamp in no listing, so not listed.

`MOCK_ARCHIVE` decides the archive seeded at start, of the first seeded recording:

- `off`, unset: none.
- `measuring`, `copying`, `verifying`: one another user started, moving.
- `awaiting_purchase`: one the seeded user started, waiting on the buy dialog, which comes to front.
- `buying`: one whose new stamp is being bought, which turns usable, then copies.
- `paused_user`, `paused_unreadable`, `paused_batch`, `paused_funds`, `paused_node`: one the seeded
  user started, paused for that reason. The panel comes to front for every reason but the first.
- `waiting`: one whose stream went live again.
- `done`, `done_reduced`: a finished one, the second with 12 parity chunks of 1080p left out.

The Archive page, the archive card and the panel show the same copies and images. "Ended days ago"
also has 1080p on "Short talks", beside its copy on "Archive 2026", and its image is archived; the
image of "Workshop recording" is not archived, and that of "Keynote, recorded twice" changed since the
archive. A stream with no copy shows nothing of its image, as the API answers `none` for it.

`GET /api/archive/streams` answers the Archive page, and the stream answers carry each stream's
`archive`. With the default `MOCK_EXPORT` an export runs at start, and a new archive is refused
until it is done, as the API keeps one job at a time: set `MOCK_EXPORT=off` to start one at once.

#### The mock upload

The mock takes an upload as the API does, one import at a time, in the place a job has, which it
shares with the export and the archive, and answers each route as the API's does: the same order of
checks, the same 400 `validation_error`, 404 `import_not_found`, 409 `import_refused` and
`import_offset`, and 413 `payload_too_large` above the contract's `IMPORT_PART_MAX_BYTES`, which it
reads from `common/src/import.ts`. Its options offer the file's own quality as Source and the rungs
under 1080p. "Upload a video" makes an upload stream. Each part of the
file waits `MOCK_IMPORT_PART_MS` and is thrown away; then the check takes 3 seconds, each quality 5
to prepare and 7 to write, and the sync 5. A file named like `broken.mp4` pauses at the check as no
video the admin can take, one named like `big.mp4` pauses as a stamp without the room, and a `.mov`
is re-encoded. `MOCK_IMPORT` decides the import seeded at start:

- `off`, unset: none.
- `receiving`: another user's upload, which grows by itself as their browser sends it.
- `stalled`: the seeded user's upload whose tab closed at 40%, so the panel comes to front and asks
  for the file again.
- `processing`: another user's upload of a `.mov`, preparing its first quality.
- `paused_file` and `paused_batch`: the seeded user's upload, paused on its file or on its stamp.
- `done`: a finished upload, in the header until it is closed.

An upload stream refuses what the API refuses, with 409 `upload_stream`: its OBS details, Rotate key
and Finish, a stage in an edit, and a publish while it holds no video.

With the default `MOCK_EXPORT` an export runs at start, and the upload panel says so and starts
nothing until it is done: set `MOCK_EXPORT=off` to start one at once.

## Pages

The router is a `HashRouter`, so every route starts with `#/`.

Every page after sign-in has the same header, and it stays at the top while the page scrolls: the
console's name, which leads to the streams, the indicators of the export, the archive and the
[funding runs](#funding-runs) on the server, the build line, and the user menu.

No page has a scrollbar of its own, in any look, so a browser that keeps scrollbars in view draws
none beside it: the wheel, the trackpad and the keys scroll the page. A frame that scrolls inside a
page, such as the History tab's table, keeps its own.

Every look declares the page's colour scheme dark, as its palette is, so the browser draws its own
controls for a dark page: a date field's calendar icon reads light on the field, and the calendar it
opens is dark.

### Sign in, `#/login`

Username, password and Log in. The API's error text shows inline. On a database with no users the
page says so and shows the command that makes the first one.

### Streams, `#/`

Every stream of the installation, whoever drafted it: thumbnail, title with up to two lines of
description (all of it on hover), stage (retired ones marked, No stage for none), media type,
status (VOD reads "Video On Demand" on hover, here and on the stream's page) with the archive badge
under it, scheduled start, and
Edit, Details and Delete. A Stage filter narrows the list to one stage
or to the streams with none. A banner says when the catalogue cannot be written, when a move of the
catalogue to another batch is waiting, and when its batch is under 48 hours from expiry or 90% full.

A test stream (`docs/architecture/test-streams.md`) carries a "Test" mark and has no Edit, as it
stays as it was created. A live one shows "Test live" with how long it has been live, read again
every 30 seconds, and "Left running" beside it once that is more than an hour
(`TEST_STREAM_LEFT_RUNNING_SECONDS`), which says on hover that a broadcast is stopped at the encoder
or from the manager. A Show filter narrows the list to the test streams or to the event streams.
Create New Stream makes a test stream too, with its Test stream box. Upload a video opens the
upload panel for a new upload stream, as [Uploading a video](#uploading-a-video) says. The list
reads itself again once the stream is made, so a draft whose upload was refused shows at once, and
its page offers Upload.

The archive badge (`components/archive/ArchiveBadge.tsx`) says the stream's archive in the words of
`ARCHIVE_BADGE_TEXT`: Archived, Archived, reduced protection, Archive stamp not listed, Archive
incomplete, Archive outdated or Archive expired, and nothing for a stream with nothing copied. On hover it names the archived
qualities, and says when the catalogue lists only those. A recording the latest check of the
recordings could not read is marked Lost on Swarm, or Partly lost, with when that check ended on
hover.

**Recordings on Swarm** (`components/recordings/RecordingCheckPanel.tsx`), above the list, is the
check of the recordings and the removal of the lost ones (`docs/architecture/web2-admin.md`, "Lost
recordings"). Check recordings starts one; a person starts it, and nothing runs it in the
background. Where the admin refuses one now, the button is disabled with the reason under it. A
running check shows its round of three and what it has read, and is read again every 15 seconds.
A stopped one says why. A finished one says "N recordings lost" and "N partly lost", each a link to
its stream, a partly lost one with the qualities that failed, and how many streams it left
unjudged. Remove lost recordings, or the reason it cannot be used now, opens a confirm with the
common `LOST_RECORDINGS_REMOVAL_CONFIRM` and every recording it removes, a stream with an export
file marked as kept as a draft; it sends that list, then says what was removed, kept as a draft or
left, and reads the list again. A refused removal closes the confirm, says why, and reads the check
again, so Remove follows what the admin says now. A read of the check that fails keeps the check
last read, and its timer, and says it could not be read again. An admin that answers no checks
shows nothing of them.

### Archive, `#/archive`

Only the streams that have an archive, newest copy first, from `GET /api/archive/streams`: the
title, linked to the stream's page, with its badge and how its image stands ("Thumbnail archived",
"Thumbnail not archived" or "The thumbnail changed since the archive", and nothing for a stream with
no published image), the date, every copy of each quality, the best first as `orderArchiveCopies`
orders them, with its state, the size archived, the stamp each copy is on, by its label or its
short id, with its time left, in amber under `ARCHIVE_TTL_WARNING_DAYS`, under a copy on a stamp the
manager no longer lists the sentence that it cannot be topped up here and stays on Swarm until the
stamp expires, and when and by whom the newest copy was completed.

The Stamp filter above the list offers every stamp that holds a copy, from the same answer, with
All stamps first. A stamp chosen lists the streams that have a copy on it, with those copies alone
and the size the archived ones hold: the stamp as a collection. It filters in the console; there is
no route for it.

Archive more qualities opens the archive panel on the stream, and Archive again opens it with the
outdated qualities ticked. Copy onto another stamp, on a stream with an archived quality, opens it
with the stream's archived qualities, for a further copy onto another stamp; the copies already made
stay on their stamps. A further copy starts from this page alone. Nothing is removed from a stamp,
so there is no un-archive.

### Create and edit, `#/create` and `#/edit/:id`

- Stream Name (up to 100 characters), Description (up to 500), Tags (Enter or Add, at most 10 of up
  to 20 characters), and a thumbnail of up to 5 MB with a preview.
- Links are the other places the stream can be watched: up to 4 rows of a label and an address that
  starts with `https://`, with shortcuts that add a row labelled "X", "YouTube" or "Twitch". The viewer sets them side by side in
  one row, so a label is best kept to the site's name. A row left blank is not
  saved. The viewer shows them under the stream, and the stream page lists them.
- Scheduled Start Time takes any day and time, past ones included. It is only shown to viewers and
  starts nothing. It is locked once the stream has gone live.
- Stage lists the stages that are not retired and are supported, and preselects the only one on a
  new stream. It is locked once the stream is published, or while it holds a recording. A stage
  whose readiness is not ready shows the manager's verdict, its reasons and when the manager last
  confirmed it, as a warning that does not block the save.
- A recorded draft with no stage is warned that its first stage is final and must be the one the
  recording was made on, and the save asks once more.
- There is no media type choice: every stream is saved as a video stream. An audio-only stream
  keeps its type once it is published or has gone live, where the API locks it.

#### The Test stream box

On Create New Stream alone, never on Edit Stream, a Test stream box sits under Stream Name,
unchecked, with a line saying a test stream goes live on its stage like any stream and stays off the
catalogue. Checked, it disables Description, Tags, Scheduled Date and Time with its shortcuts, and
the thumbnail picker, and their required checks no longer apply; Stream Name and Stage stay, and a
stage is required ("Pick the stage the test runs on."). Create Stream then sends the title, `video`
and the stage to `POST /api/streams/test`, uploads no image, and opens the test stream's page. A
refusal shows the API's sentence. Unchecked, the fields are enabled again with their values as they
were, and Create Stream makes a stream as before.

"Test this setup" on a stream's page opens `#/create?test=1&stageId=<id>`: Create New Stream with
the box checked and that stream's stage filled in, an audio-only stream's included. A `mediaType` in
the address is not read.

### Stream details, `#/streams/:id`

- The stream's name on a row of its own, whatever its length, and under it one row that wraps: its
  marks (on a test stream the "Test" mark, then the status and the archive's badge), Refresh, the
  actions the stream offers (Edit, Test this setup, Download), and Back to Streams last.
- The stream's details and its stage. Publish stays disabled on a draft with no stage, with a link
  to the form.
- Publish and Unpublish, with what the catalogue write did. Republish stays disabled while the
  catalogue already carries the latest edit and the last attempt did not fail. Unpublish asks
  first, and for a recording says the recording stays with the stream and is listed again on the
  next publish. An "Edited since it was published" notice shows while the catalogue entry lacks an
  edit.
- A link to the viewer's catalogue, the copyable route of this stream in the viewer, and the last
  publish error.
- Once the stream has gone live, a status notice under the title says where it stands, with
  Finalize beside it, outlined in the warning colour. Its tooltip, "Finalize streaming", shows
  while it is disabled too. Times read DD/MM/YYYY HH:mm.
  - Live: "Live since <time>" and "Finalize is enabled once live streaming has ended." Finalize is
    disabled, as on a live row that carries a finalized time.
  - Ended, while its restart window runs: "Ended — can go live again until <time>" and "Finalize
    will rotate the SRT key to protect this stream." Finalize is enabled.
  - Ended, once that time has passed and until the admin finalizes the stream, up to a minute
    later: "Ended — its restart window has run out", with the same line. Finalize is enabled.
  - Finalized: "Finalized — the SRT key has changed" and "The old SRT line is refused. To go live
    on purpose, copy the new one." Finalize is disabled.
  - A stream that never went live has no notice.
- Finalize asks first, under the title "Finalize this stream?": "Its key changes now, so no encoder
  can start it again on the old key. To go live on it later on purpose, copy the new SRT line." It
  then changes the key at once, the OBS panel shows the new SRT line, and a snackbar says "Stream
  finalized. Its key has changed." The API refuses it on a live stream as `stream_live`, which the
  page answers "Stop the broadcast first.", on a stream that never went live as
  `stream_not_started`, and on one already finalized as `stream_finished`. Each means the stream has
  moved on since the page read it, so the snackbar gives the sentence, the dialog closes, and the
  page reads the stream and its OBS details again. After any other failure the dialog stays open.
- On a finished recording, published or not, **Download** in the row under the title opens the
  Download panel, described below. Above the OBS panel, the file exported from this stream and kept
  on the server, with Save file and, under it, Clear, which asks first and deletes the kept file from
  the server for everyone; when its export started and finished, and how long it took, pauses
  included; or the export of it while it runs, with when it started. Both times are in UTC, to the
  second. A kept file that is out of date says so in an orange chip, as the panel and the header's
  indicator do: the stream is live again, or it recorded again after the export.
- On a finished recording, or a stream with an archive, the archive card, above the downloaded file:
  each quality with its state, "Archived", "Archived, reduced protection", "Archive stamp not
  listed", "Archive incomplete", "Archive outdated", "Archive expired" or "Not archived", and under
  it every copy, the best first as `orderArchiveCopies` orders them, as the Archive page lists
  them: its state, what it holds, on which stamp, completed when and by whom, and that stamp's time
  left; or, with no copy, its estimate. A copy on a stamp the manager no longer lists also says it
  cannot be topped up here and stays on Swarm until the stamp expires. Under the qualities, how the
  stream's image stands, in the Archive page's words, and nothing for a stream with no published
  image. Every stamp that holds a copy and runs out soon, a full one included, is named
  with its time left and where it is topped up: on the Funding page's Stamps tab, or outside the
  admin for a stamp left on a node that is the catalogue node no longer. A stamp that has run out
  is not, as its copy says it expired. "Archive this recording", "Archive more qualities" or "Archive again"
  opens the archive panel on the stream, described below. Once one quality plays from an archive
  stamp, the "List only archived qualities" switch: on, the catalogue lists only those qualities,
  and turning it on or off writes the catalogue entry again. When the stage batch of a quality with
  no archive has expired, the card says so beside the switch. While an archive of the stream runs,
  the card says where it stands, with a button that opens it.
- Above the OBS panel, while the stream's stage is not ready, the same warning the stream form shows:
  the manager's verdict with its reasons, such as a stage blocked on "Stamp expired", and when the
  manager last confirmed it. A blocked stage refuses a new broadcast. The page reads
  `GET /api/stages` for it, and a list that cannot be read leaves the warning out.
- The OBS panel, with Rotate key, described below.
- Test this setup, in the row under the title, opens Create New Stream with the Test stream box
  checked and this stream's stage.
- While a test stream is live on this stream's stage, a note names it. A stage takes several
  broadcasts at once and the two share its transcoding and upload, so the note is information and
  blocks nothing. The page reads `GET /api/streams` for it, and a list that cannot be read leaves
  the note out.

#### An upload stream's page

An upload stream (`docs/architecture/vod-upload.md`) has no stage, no key and no encoder. Its page
reads no OBS details and shows none, nor Finalize or Test this setup, and its stage reads "None: an
uploaded video". Where a broadcast stream shows its OBS details, it shows Upload while it holds no
video, and where its upload stands while one runs. Publish stays disabled until it holds its video,
with the sentence the API refuses it with; then it is published as any recording, with no stage.
Its edit form has no stage picker and no media type, and a save sends no stage. Wherever the API
refuses it with 409 `upload_stream`, in the edit form, a publish or a key action, the console says
the sentence `UPLOAD_STREAM_REFUSALS` holds for that action.

#### A test stream's page

A test stream has no catalogue entry, so its page has no Publish, no Unpublish, no image, no
archive card and no Edit. Under its title, with the "Test" mark and, while it is live, the time it
has been live and "Left running" after an hour:

- The status notice and Finalize, and Download on a finished recording, as on any stream.
- A note naming any other stream live on its stage, as information.
- The stage's readiness warning while the stage is not ready, as on any stream's page.
- The OBS panel at once, from its creation: the server line with the stream id and the key.
- Watching the test. "Deploying a viewer" gives the catalogue's owner as the Feed owner, with `0x`
  in front as the manager takes it, and the catalogue's topic as the Feed topic, from
  `GET /api/config`, to deploy a viewer with in the manager's "Watch a stream"; both are the same
  for every test stream. Viewer address gives and
  changes the deployed viewer's address, any `http://` or `https://` one (`viewerUrlProblem` is
  checked before it is sent), with `PUT /api/streams/:id/viewer-url`; Clear address clears it.
  While the stream holds none, the field starts with the admin's viewer, `viewerBaseUrl` from
  `GET /api/config` (`VIEWER_BASE_URL`), to be saved as it is. A
  refused address says why under the field. Once an address is given, Watch test stream is a plain
  link to `watchPageUrl(viewerUrl, stream)`, opened in a new tab with `rel="noopener noreferrer"`.
  The console never asks the viewer whether it answers.
- The media type, the stage, when it was created, and when it was live, ended and how long it ran.

### Stages, `#/stages`

Every stage as the manager last pushed it: name and kind, the manager's readiness with its reasons,
status and the uploader's state, the ingest host and SRT port, and whether there is an SRT
passphrase (never the passphrase). Per rung, the stamp's state, its time left (aged from the
manager's reading to the API's answer) and fill, and the chequebook's health. Which token the
stage's uploader presents: its own, or `shared` in the error colour, with the fix (rotate the
uploader's admin token in the manager and redeploy the stage). Retired stages and OvenMediaEngine
ones ("Not supported yet") are marked. Under the uploader's state, each test stream live on the
stage: "Test live" with how long it has been live, "Left running" after an hour, and its title. The
page reads `GET /api/streams` for it, and leaves it out when the list cannot be read.

A card above the table shows the catalogue stamp, or says the manager has not designated one. A
batch under 48 hours left shows in the warning colour. One that is expired or gone shows in the
error colour, as does one whose last reading's time to live has run out since, which reads "Expired
by the clock". When the catalogue's history has to move to the designated batch, the catalogue move
card offers the move and follows it, or says the move is not enabled on this installation
(`CATALOGUE_MOVE_ENABLED` in the backend's settings). A move the admin started by itself for a
catalogue batch bought on the Stamps tab says so, and that its purchase releases the previous
batch. The streams whose thumbnail a move cleared, after the batch it moved from had lapsed, are
listed with a link to each, where it takes a new one. With no stages, the page says they appear
once the manager's admin link points at this admin.

### Funding, `#/funding`

Five tabs. Each keeps what is ticked and typed in it while the page stays open, and reads the
view again when it is shown. Without the manager's funding settings, the page says funding is not
set up. What the API does behind each tab is in the backend's [Funding](../backend/README.md#funding).

Each use of the funding wizard is a funding run on the admin server, which every signed-in user
sees in the header and can continue: [Funding runs](#funding-runs).

**Balance** sends xDAI and xBZZ from the brand wallet to the nodes' wallets.

Every address, batch id, transaction hash and reference the console shows on its own, in a cell, a
line or a field, goes through one component, `components/HexValue.tsx`: in the mono font, short or
whole, the whole of it on hover, and a copy button after it that copies it whole and says so in a
snackbar. A transaction hash is a link to the block explorer as well. One inside a sentence, such
as a dialog's question, stays plain text.

- The brand wallet's address with Copy and a QR code, its balances, and a line saying to fund it
  from any wallet.
- Every node, the catalogue node on top and each stage's below, as a card
  (`components/funding/ItemCard.tsx`, which the Stamps and Chequebooks tabs and their added rows
  share) of its name, its stage and role, and its wallet address with a chip while it is new or
  changed (the old address on hover); a confirmed address shows no chip. Beside each, its xDAI and xBZZ to three decimals (the exact amount on hover), the amount
  to send, and what it will hold after.
- Typing an amount ticks the node, and clearing both unticks it. Amounts take digits and one dot.
  Clear all empties every amount. A node two stages share is listed under both and sent to once.
- Confirm addresses asks for the password and confirms every new and changed address.
- Send stays disabled while a total is over the wallet's balance, a ticked node's address is not
  confirmed, an amount cannot be read, nothing is entered, or a send is on its way. Send shows what
  goes where and asks for the password, then reads each transfer every 3 seconds, with its
  transaction on the block explorer, for ten minutes at most before it offers Check again. Send is
  free again once the API says every transfer is `settled`, and the page keeps reading while any
  is `watched`.
- Amounts are exact both ways, as wei (18 decimals) and PLUR (16).
- The funding wizard of the Stamps and Chequebooks tabs sends from the brand wallet on its own and
  leaves these amounts as they are.

**Stamps** tops up or dilutes the batches the nodes upload with. Each node pays from its own
wallet, so the operation asks no password, only a confirm step in the funding wizard.

- A row per batch, the catalogue's on top, then the archive stamps, then each stage's: a tick box,
  the batch's short id with Copy and an Immutable chip, the node's card, its depth, time left and
  fill. A node with no batch has a row only when the manager recommends one, as for Buy new, and a
  gateway has none. Only a batch read whole, usable, not expired and whose node's wallet was read
  has a tick box. The others say why.
- **Buy new** (`docs/architecture/funding.md`, "Buying a new batch") is on each row whose batch no
  longer pays, expired or gone from its node, and on a node with no batch, as the common
  `batchOffersPurchase` says. It opens a dialog (`components/funding/BatchBuyDialog.tsx`) on the
  manager's recommendation, the depth and kind of the batch it replaces and 30 days, with Use it to
  go back to it. The calculator is the tab's own days, a slider, presets and a field from 2, and the
  buy dialogs' depth rows (`DepthRows.tsx`, which the archive stamp's dialog shares), from 17, or 18
  for the catalogue, to 40, each with what it holds before its fullest bucket fills, Swarm's
  effective volume as the archive stamp's dialog shows it, with its chunks as the title, and what it
  costs. Under them the picked depth's life at today's price, the node's wallet, and what it is
  short of in xBZZ, rounded up to three decimals as the funding wizard rounds (the common
  `stampWalletProblem`).
  A rung's batch is mutable or immutable; the catalogue's is immutable. The dialog's one button,
  Start Wizard, is on while every check passes or the wallet is all that keeps the batch from being
  bought. It starts a funding run named for the dialog, which holds the row
  (`components/funding/fundingRunStart.ts`), and closes the dialog once the run's wizard is open. On
  a row an open run buys for, it opens that run's wizard instead, and a refused start, such as all
  five places being in use, is said in the dialog, which stays open. The run sends the batch's cost
  plus 10% of it, less what the wallet holds, when the node is short, and otherwise starts at Run.
  There it buys the batch as chosen (`RunOperation` in
  `components/funding/RunOperations.tsx`): a confirm step, priced again, that names the batch, the exact
  cost and what follows, with no password, since the node pays; then the purchase's lines, and Done.
  A refusal shows in the wizard, and the view is read again; the wizard's offer is built from that
  reading, so a moved price is quoted anew and a batch that changed on the row is named as it is
  now. Once the row offers no purchase, the wizard says so and buys nothing. While the dialog is
  open, a reading in which its row offers no purchase closes it, and the tab says why. The
  catalogue's row says the move is switched off instead, while it is.
- Under a node's row comes its latest purchase: what was bought, where it stands, and for a rung a
  line per stage whose uploader takes the batch, in the common `BATCH_PURCHASE_APPLY_TEXT`. Restart
  now, on a stage that waits for a broadcast, asks first with `BATCH_PURCHASE_RESTART_CONFIRM`. A
  stage that waits for its rungs' batches or for an earlier deploy, or whose restart failed, offers
  Try again and Skip restart inside its own line, Skip with no confirm; a skipped stage says the
  uploader takes the batch at its next restart. While the bought batch waits to become usable, each
  stage the manager names says it restarts once the batch is usable, its two buttons disabled. Try again takes up what stopped, and
  buys nothing; the purchase offers it only when no stage line does. A catalogue purchase shows its
  move, the slots done, and the thumbnails it cleared. While a purchase is under way, or waits for
  Try again with its bought batch still on the node, its row offers no other (the common
  `batchPurchaseHoldsNode`). Once that batch has expired or left the node, Try again goes, the line says a new one can be
  bought, and the row offers Buy new again. The purchases are read again every 10 seconds while one is under way, and
  the view once one ends.
- **Archive stamps** are the immutable batches that recordings are archived onto, from
  `GET /api/archive/stamps`. Each row shows the stamp's label in place of a node's card, the node
  that holds it, its room and the qualities on it, and a warning when its time left is under
  `ARCHIVE_TTL_WARNING_DAYS`. The holding node pays for it, the catalogue node for every stamp
  bought here, so that node's one wallet pays for its stamps and for the catalogue batch, and its
  xBZZ after counts them all. A stamp that is not written any more, such as one left on a stage's
  node that was the catalogue node, is marked Top-ups only and has no tick box on Dilute. A stamp on
  a node the Funding view lists nowhere, which is the catalogue node no longer and no stage's, has no
  tick box and no such mark: its row says that node's wallet is funded outside the admin, so the
  admin does not top it up or dilute it. One whose node the manager did not name says its node's
  wallet could not be read. With no stamp, the group says "No archive stamps yet." With no
  catalogue node designated, the group comes first.
- **The trash button** stands at the end of the row of a stamp that has run out: read expired or
  gone, or with its time left gone by since the reading. It opens a confirm, "Remove the archive
  stamp?", which says the stamp leaves the manager's list and the tab, the recordings archived only
  on it show as expired, and nothing changes on Swarm or on the chain, so adopting the batch again
  in the manager brings it back. Remove sends `DELETE /api/archive/stamps/:batchId`. Once it is
  done the confirm closes, a notice says so, and the tab reads the stamps again. Until a read lists
  the stamp no more, as the manager's record takes a moment to arrive, the tab leaves it out all
  the same. A refusal keeps the confirm open and says why in the manager's sentence
  (`components/funding/ArchiveStamps.tsx`, `useArchiveStampRemoval`).
- **Buy archive stamp**, under the group, opens the buy dialog
  (`components/archive/BuyStampDialog.tsx`, which the archive panel shares): the days on the tab's
  own picker, a slider, presets and a field, 30 by default and 2 at least, a row per depth from 17
  to 41, each with what it holds and costs for those days, an optional label, and the catalogue
  node's wallet. It and Buy new's dialog are one form, `components/funding/StampBuyForm.tsx`: the
  days, the depth rows, the paying node's wallet, why the stamp cannot be bought, and Start Wizard,
  with what differs between the two as settings. A catalogue node short of the stamp's cost is told
  in xBZZ. Start Wizard is on while every check passes or the wallet is all that keeps the stamp
  from being bought; it starts a funding run, "Buy an archive stamp", which holds nothing here, and
  closes the dialog once the run's wizard is open, or says a refused start in the dialog. The run
  sends the stamp's cost plus 10% of it, less what the wallet holds, when the node is short, and
  otherwise starts at Run. There it buys the stamp as chosen: a confirm step with the exact cost,
  priced again at the terms read then, then the purchase's line until it is usable or failed, and
  Done. The choice goes to `POST /api/archive/stamp-purchases` with its depth, days, label and that
  cost. There is no password: the node pays. A purchase still running is listed under the group as
  being bought, then waiting to be usable, read again every 10 seconds, and the batches are read
  again once it is done. When no stamp can be priced the button says why. The wizard shows the API's
  refusal, such as a manager that offers no purchases, or the new cost when the price moved. After a
  refusal the stamps are read again, so the wizard prices the stamp at the new terms, and the next
  confirm sends the new cost.
- **Auto top-up** is a switch under the batch of every row that has a tick box for Top up, and of
  every marked row, so a batch that cannot be topped up any more can be unmarked. It marks or
  unmarks that one batch at once, with no password (`components/funding/AutoTopUpMarks.tsx`). A
  marked row says when it was last topped up automatically and by how many days, about when its
  next top-up falls due and what it costs (the alert job's figure, or worked out at today's price
  with the common `autoTopUpStampPlan`), and in red what stopped its last attempt. Under the
  tables, Auto top-up on and Auto top-up off act on the ticked batches, as Select all and the group
  tick boxes tick them. Marking a batch that is already due says at once what its top-up costs,
  whether its node holds that, and when the brand wallet sends the rest. A refusal, such as the 409
  `not_markable`, shows its sentence, and nothing is marked. When the marks cannot be read, the tab
  says so with Retry and shows no switch.
- Select all, Clear, and a tick box per group. Switching between Top up and Dilute clears the ticks.
- Top up takes days on a slider from 1 to 365, presets of 7, 30 and 90, or any whole number from 1.
  Each ticked row shows its time left after, its cost in xBZZ, and its node's xBZZ after. An added
  batch has no node: its row shows what the brand wallet holds after the top-ups of every ticked
  added batch, which it pays by contract, with "Brand wallet" under it (`brandLedger` in
  `stamps.ts`). Dilute takes 1 or 2 steps, and each row shows its new depth and time left after.
- A row shows in red what its node lacks, and a dilution that would leave its batch under 7 days or
  take it past depth 40 is refused there. An added batch's row shows in red what the brand wallet
  lacks; that leaves Start Wizard on, and the run's operation refuses it before anything is signed.
  The funding wizard sends each short node the xBZZ to bring
  it to its operations' cost plus 10% of that cost (`FUND_PRICE_MARGIN_PERCENT` in
  `components/funding/balance.ts`, `stampFundNeeds` in `stamps.ts`), rounded up to three decimals,
  and 0.01 xDAI to one with none.
- The bar's line says what the ticked top-ups come to with that margin and what the margin adds,
  such as "To top up: 2 batches, 30 days more each, 7.177 xBZZ in all (with 0.654 xBZZ margin).",
  with the exact amounts on hover (`topUpWithMargin` in `stamps.ts`, `costWithMargin` in
  `balance.ts`). Each node's amount is rounded up as the wizard sends it, what it sends nodes that
  hold no xBZZ. An added batch counts at its cost, since the brand wallet tops it up by contract
  without a margin, and while no node's batch is ticked the line names no margin. The total is
  rounded up to three decimals, the most the brand wallet pays for the top-ups.
- Start Wizard, under the tables, starts a funding run for the operation, such as "Top up 3
  batches", with the ticked batches and what each node needs (`stampRunStart` in
  `components/funding/fundingRunStart.ts`, `docs/architecture/funding-runs.md`), as every funding
  operation does: Buy new and Buy an archive stamp, and the archive panel's new stamp, too. It is on
  while nothing stands in the way, or only a node short of xBZZ or holding no xDAI; any other
  problem turns it off, as does a start on its way. A bulk of its kind still on its way, which the
  tab follows above the tables, leaves it on: a run started then waits for its turn at Run. A ticked
  batch that an open run holds opens that run's wizard instead, and a refused start, such as all
  five places being in use, is said in the bar. A run that starts takes the ticks, and once it
  finishes, done or failed, the page unticks the batches it held, should any still be ticked, so a
  top-up that is done is not asked for again by mistake (`useRunFinishes` in
  `components/funding/fundingRunStart.ts`). The tab reads its view again each time a run moves on.
  The run's wizard opens over the page
  (`components/funding/FundingRunWizard.tsx`, [Funding runs](#funding-runs)).
  It draws the run as the admin reads it: what each node needs and whether the brand wallet holds
  it, Send behind the password, Arrival until the admin reads each node holding its target, and then
  the operation in the same modal (`RunOperation` in `components/funding/RunOperations.tsx`): its
  confirm step, read again at today's price, its progress (`StampProgress`), and Done with each
  transaction's link. With nothing to fund the run starts at Run, and What's needed, Send and
  Arrival read "Not needed". While another stamp operation is on its way, the run waits its turn at
  Run and says so. A node short again at that price takes the run back to What's needed with only
  the difference. While a step is under way it shows a spinner, and a line says what is happening.
  The X at the wizard's top right and Esc close it at any moment, and a click beside it leaves it
  open. Closing it stops nothing: the run stays in the header's list.
- The confirm step reads the view again and lists each batch with its days and cost, or its new
  depth. Each top-up carries the price the page quoted, and the API refuses it if postage costs more
  by then, so a top-up never costs more than the confirm step said.

**Chequebooks** brings the chequebooks of the catalogue node and the stages' nodes to a target
balance. Each node pays from its own wallet, so the moves ask no password, only a confirm step in
the funding wizard.

- A row per chequebook, the catalogue node's first, since it pays its peers for every recording it
  copies onto an archive stamp, then each stage's under its name: a tick box, the node's card, the
  chequebook's available balance, its total and its uncashed cheques, then the node's xBZZ and
  xDAI. A gateway's and an added chequebook take deposits only, which the brand wallet pays by
  contract: once ticked, their row shows what the brand wallet holds after every such deposit, with
  "Brand wallet" under it, and in red what it lacks (`brandLedger` in `chequebooks.ts`).
- The target is in xBZZ, at least 1. Each ticked row then shows its move: a deposit from the node's
  wallet when it is under the target, a withdrawal into the node's wallet when it is over, or no
  change. Start Wizard starts a funding run as on the Stamps tab (`chequebookRunStart`), which takes
  the ticks and unticks the chequebooks it held once it finishes, with the target and every ticked
  chequebook, named for the moves by their count, such as "Apply 2
  chequebook moves", a chequebook at the target not counted. The run sends exactly what a deposit
  lacks, with no margin (`fundNeeds` in `components/funding/balance.ts`), and its wizard runs the
  moves in `RunOperation`: their confirm step, then `ChequebookProgress`. While other chequebook
  moves are on their way, the run waits its turn at Run and says so.
- The confirm step lists each move with every digit, and says each move is worked out again from the
  balance read when it is sent and never moves more than listed. A busy node keeps paying its
  peers, so its balance lands near the target, not on it.
- The page follows each move through Sent, Mined and Confirmed. A move is confirmed once its block
  is final, about 3 minutes after it is mined.

**Auto top-up** holds the settings of stamp auto top-up and shows what its three jobs are doing
(`docs/architecture/funding.md`, "Auto top-up"). It reads `GET /api/funding/auto-top-up`, and each
write answers the whole view, which the tab then shows (`components/funding/AutoTopUpTab.tsx`).

- **Where things stand:** the monthly estimate for the marked stamps beside the brand wallet's xBZZ
  and xDAI, the daily ceiling in force (said to be half the estimate while the field is empty), and
  what the wallet job sent in the last 24 hours. Under them, a line per notification channel: not
  set up, or on or off with when it last took a notice, and in red why its last notice failed and
  how many notices wait for it, with a link to the [Notifications](#notifications-notifications)
  page, and a line saying the alerts and warnings show on this tab alone while no channel is on;
  the top-ups coming up, the soonest first, with when each falls due, the stamp's time left now
  (Time Left (Current): the manager's reading of the batch, which the jobs work from, in the Stamps
  tab's format), each one's cost, the cost with the margin, what the brand wallet sends its node,
  and when the alert went out and the send may go; and the warnings
  that stand, each on its lines (its subject, its numbers, what to do), with since when and when a
  notice last told of each. A warning about a node's
  chequebook names the node above its words: its label and id, or its id alone while the manager
  does not list it. A warning about a marked stamp,
  a top-up that failed or a stamp that expired, has Disable auto top-up for this stamp under its
  words, which takes the stamp's mark off (`PUT /api/funding/auto-top-up/marks`, `marked: false`)
  and the warning with it: how a stamp the Stamps tab no longer lists is switched off.
- **Jobs:** the alert, wallet and stamp jobs, each with a pause switch that is on while it runs, who
  paused it and when, and its last run with its outcome, in red when it failed. Run jobs now, under
  them where Save numbers is under the numbers, runs the jobs that are not paused at once
  (`POST /api/funding/auto-top-up/run`) and shows their runs. It is off while every job is paused,
  and says why when another backend is running them.
- **Numbers:** Top up when under, Top up to, Look ahead, Margin, the xDAI warning, the chequebook
  warning beside it (1 xBZZ: a node's chequebook that can pay out less is warned about) and, on
  the next row, the daily ceiling, which is empty while it follows half the monthly estimate.
  Every reason they cannot be
  saved, the common `autoTopUpSettingsProblems`, shows under them as they are typed, and Save
  numbers asks for the password. Undo changes goes back to the saved numbers.
- What is typed in the numbers stays while another tab is shown.
- Every amount of stamp auto top-up, on this tab and in a marked stamp's lines on the Stamps tab,
  is rounded half up to two decimals, as the notices write them (the common
  `AUTO_TOPUP_AMOUNT_PLACES`), and one above zero that rounds to nothing reads `<0.01`. The
  numbers' fields keep the exact amounts typed.

**History** lists every funding action taken through the admin, by a user or by Auto top-up
(`docs/architecture/funding-history.md`). It reads `GET /api/funding/history` a page at a time
(`components/funding/HistoryTab.tsx`), the newest first.

- A line per action, in the columns Date, Action, Target, Amount, Executing user, Result and Tx. The
  cells wrap at their spaces, while an amount, a result and an id or a hash in short stay on one
  line, so the table fits its frame with no sideways scroll on a screen 1024 px wide or wider; a
  narrower one, such as a phone's, scrolls it sideways (`overflowX: 'auto'`). The lines scroll in the table's own frame
  (`TableContainer`), as tall as the screen leaves below the page's tabs and 320 px at least, under
  the column names, which stay at its top (`stickyHeader`). The target is the node and, centred
  under it, the stamp's batch id or a send's wallet in short, with its copy button; a chequebook
  move names its node alone. Amounts are rounded
  to two decimals, `<0.01` for under a hundredth, with the exact amount on hover. The result is one
  word: Success, Pending, Failure or Unknown. A line with a transaction links to it on the block
  explorer the Balance tab links to, its hash short, with its copy button; one without shows no
  link.
- Each column but Tx sorts by its name (`sortHistoryLines` in `history.ts`). Date reads the
  history again in its order, the newest or the oldest first; another column sorts the lines read
  so far, and a line above the table says so while more are left to read.
- A line's Action name and its Result word are buttons, in the colour they had as text, with a hand
  cursor on hover, and either opens a modal (`components/ModalDialog.tsx`) with the line in full,
  why a failed one failed, and what its kind adds: a send's address, state and block; a purchase's
  terms and its steps; a top-up's days, a dilution's depths and a chequebook move's target balance;
  the numbers a settings save changed, before and after; the stamps a mark was put on or taken off;
  a job paused or resumed; how Run jobs now went; a notice's channel, title, text and tries; a test
  notice's channel. Its For debugging part holds the line's id, its node's id, its moment in UTC and
  the line whole as JSON, with Copy as JSON; it is open from the start for a line that failed or
  whose result is unknown. The addresses, batch ids, operation id and transaction hash in the modal
  have their copy buttons too.
- Filters: an icon in front of each column's name but Amount's opens its filter in a popover, and is
  filled while the filter is on. Date takes From and To as whole days in the browser's time zone;
  Action's groups, among them Chequebook deposit and Chequebook withdrawal, and Result's results are
  boxes to tick, none meaning all; Target, Executing user and Tx take a text the backend searches
  for, asked for once the typing has stopped for a second. Clear empties one column's filter. A
  change reads the first page again, with the query the common `fundingHistorySearch` writes (the
  filters are `HistoryFilters` in `history.ts`); To before From reads nothing and says so in the
  table, whose headers stay.
- Pages: the page after the last one is read with its `nextCursor` as the end of the list comes
  within 400 px of the bottom of the table's frame, watched by an `IntersectionObserver` rooted on
  the frame; a page that could not be read says so with Retry, and No more lines ends the list.
- When the history cannot be read, the tab says why with Retry.

### Notifications, `#/notifications`

The channels the admin's notices go out on: email by Brevo, Slack and Telegram, a card each
(`docs/architecture/notifications.md`). The page reads `GET /api/notifications`, and each write
answers the whole view, which the page then shows (`pages/NotificationsPage.tsx`,
`components/notifications/`).

- **How a channel stands:** not saved yet, or who saved it and when, when it last took a notice,
  why its last notice failed, how many notices wait for it, and how its last test went.
- **The ?** beside a channel's name shows and hides how to set it up: what to make at the service,
  with a link to it that opens in a new tab, and what to enter on the card
  (`components/notifications/ChannelSetup.tsx`).
- **The form:** email has the service, the sender's address and name, then its API key, then a line
  per recipient with Add recipient, up to 20, and Remove; Telegram has the bot token, then the chat
  id; Slack has nothing but its secret. Every reason the form cannot be saved shows under it as it
  is typed, in the shared package's sentences (`channelSettingsProblems` and
  `channelSecretProblem`), and a recipient line that is no address or repeats one above it is
  outlined in red.
- **The secret** is write-only: the API key, the webhook URL or the bot token. A saved one shows in
  its field as dots, never its value, under "Saved. Type a new one to replace it."; one not set
  shows "Not set.". Left as it is, a save keeps the stored one.
- **Find chat id**, beside Telegram's chat id, asks `POST /api/notifications/channels/telegram/chats`
  for the chats that wrote to the bot within the last day, with the token typed or, with none
  typed, the saved one, and lists them by name, kind and id. Picking one fills in the chat id; Save
  keeps it. It is off until a token is typed that the rules take, or one is saved, and it says when
  no chat wrote to the bot or why Telegram could not be asked
  (`components/notifications/TelegramChatField.tsx`).
- **Save** asks for the password. Undo changes goes back to the saved channel.
- **The switch**, on while the channel is on, and **Remove**, which asks first, need no password.
- **Send a test notice** shows what became of it. A second within the minute shows how long is
  left (`test_too_soon`).
- With the admin's `BRAND_WALLET_SECRET` unset the page says no channel can be saved, and Save stays
  off.

### Access, `#/access`

Who can sign in. An admin adds and removes users and signs anyone out. Everyone else sees the list.
Everyone can change their own password. `#/account` redirects here.

## How the console behaves

### Modals

Every modal is drawn by `components/ModalDialog.tsx`: an X at its top right closes it, as Esc does,
and a click beside it never does. While a modal works, buying, sending or saving, its X is off and
Esc does nothing. The X is a modal's one way out: no modal has a Close or a Cancel button, and a
question such as "Cancel the export?" shows only the button that does it. The one exception is the
Download panel of a finished export, whose Close sits after Save file. Back, in a modal with
steps, goes to the step before.

### Downloading a recording

One export runs at a time for the whole admin, and every signed-in user sees it
([Exporting a recording](../backend/README.md#exporting-a-recording)).

- **The panel.** Opened with Download on a stream's page, it shows the recording's day and length
  and each quality with its resolution and estimated size, highest first, and Start export. When
  the file kept on the server is this stream at the chosen quality, it offers Save file instead,
  and Clear, which asks first and deletes the kept file for everyone, so that quality can be
  exported again, a partial file included. When that file is out of date, its note turns orange and
  says so first. Starting another export replaces the kept file, and the
  panel says so. While an export holds the
  slot, the panel follows that export, whichever stream it is, and says one runs at a time.
  A title or file name that is one long word breaks to fit the panel, which never scrolls sideways.
- **Following an export.** Where it stands, with a progress bar, who started it and when, in UTC to
  the second, and the buttons
  for what it allows now: Pause; after a pause, Resume, or Try them again when segments could not
  be read, and Try again after another problem; Save what's read, or Save without them; Wait until
  it finishes, when the stream went live again; and Cancel export, which asks first, since
  everything read so far is deleted. Once it is done, how long it took from start to finish, pauses
  included, or "0 s from cache" under half a second, when the node had every segment already, with
  Save file and Clear, and Archive this quality, which opens the archive panel on that stream with
  the exported quality ticked: the catalogue node has just read the recording whole. Close, last,
  closes the panel and leaves the indicator.
  The panel's title links to the stream's page with ↗, which closes the panel.
- **The indicator.** From the moment an export starts, it shows in the header of every page for
  every signed-in user, before or after the archive's, the panel open or not: its stream and
  quality, where it stands, and a thin bar while it runs. Clicking it opens the panel, and so does
  its icon, a button a keyboard reaches. It turns orange and says "Paused: needs a decision" when a
  pause asks for one. A finished export turns green and says it is ready to save, with Save file
  and a close button, and each user closes it for themselves. Dismiss all, after Clear in the
  finished export's panel, closes the export's indicator and a finished archive's for this user at
  once, then the panel; a running archive stays. On a screen narrower than a tablet it
  is its icon, with an orange dot when it needs a decision and a green one when it is ready; a
  finished export keeps its close button beside the icon, and Save file is in the panel.
- **Coming to front.** When an export pauses for a decision, the panel opens by itself for the user
  who started it, if they are signed in, once per pause. Everyone else sees its indicator say so.
- **Saving.** Save file is a plain link to the file, which the browser saves under the name the API
  gives it, such as `opening-keynote-2026-11-05-1080p.mp4`. Saving reads nothing from Swarm.

The console reads the export every two seconds while one runs, and every ten seconds otherwise.

### Archiving a recording

One archive exists at a time for the whole admin, it shares the place a job has with the export,
and every signed-in user sees it
([Archiving a recording](../../../docs/architecture/web2-admin.md#archiving-a-recording)).

- **The panel.** Opened from a stream's archive card, from the Archive page, or with Archive this
  quality on a finished export, it shows the recording's day and each quality with its state and
  its estimate: the bytes, the chunks, what the copy costs the catalogue node's chequebook and how
  long it takes. The qualities it was opened with are ticked, or else the best one not archived
  yet, and an archived quality cannot be ticked. When every quality that finished recording is
  archived, nothing can be ticked, and the panel says so, and that a further copy starts from the
  Archive page. When the high end of what the ticked qualities may
  cost is above what the catalogue node's chequebook can pay now, a warning says the chequebook may
  run out and the archive would then pause for funds; Start archive stays enabled, and with no
  reading of the chequebook there is no warning. Under them, where the copy goes: an archive stamp
  with room for what is ticked, a stamp without it greyed out with why, or "Buy a new archive
  stamp", sized once the recording is measured. Start archive starts it, and the panel follows it.
  While an archive is unfinished, the panel follows that archive, whichever stream it is, and says
  one exists at a time.
- **A further copy.** The Archive page's Copy onto another stamp opens the panel in its copy mode,
  the third argument of `openPanel`; every other opener keeps the archive mode. It offers the
  stream's archived qualities alone, every one ticked, so the whole recording moves, each with the
  stamps its copies are on and what a copy holds; a quality not archived is archived first from the
  stream's card or the download panel. A stamp that holds an archived copy of a ticked quality is
  greyed out with why, and "Buy a new archive stamp" is offered as for a first archive. Before Start
  copy it says the room the copy takes on the stamp chosen, counted from what the archived copies
  hold, what its bandwidth costs the catalogue node's chequebook, as a first copy's does, and, for
  each stamp a copy is on now, that the copy there stays until that stamp runs out. The start is
  the request a first archive sends.
- **Following an archive.** Where it stands, with a bar for the whole and one for each quality as it
  copies and verifies, the rate and the time left, what it is expected to cost the chequebook and
  what the chequebook can pay, with a warning when it holds less, who started it and when, in UTC,
  and the buttons for what it allows now: Pause; Resume, or Try again and Try again after
  funding it, after the pauses that ask for them; Wait until it finishes, when
  the stream went live again; Use another stamp, which lists the other stamps that can be written,
  one that holds an archived copy of a quality the archive copies greyed out with why,
  and Buy a new archive stamp, when the stamp lacks room; and Cancel archive, which asks first,
  since what was copied stays on Swarm and its qualities show as "Archive incomplete". Once it is
  done, each quality's result, how long it took and what the chequebook went down by.
  The panel's title links to the stream's page with ↗, which closes the panel.
- **A new stamp.** Once the recording is measured, the panel shows the stamp it proposes, its depth,
  days and cost, and what the catalogue node's wallet lacks, with Choose the stamp, which opens the
  buy dialog (`ArchiveJobBuyDialog` in `components/archive/ArchiveJobBuyRun.tsx`), with the catalogue
  node read from the funding view. Its Start Wizard starts that archive's funding run, which holds
  the archive, or opens the open run that holds it, and closes the dialog once the run's wizard is
  open. The run funds a short catalogue node, and its wizard then confirms the stamp: a confirm step
  priced afresh from the archive's proposal, read again as it opens, whose confirm goes to the
  archive that dialog was opened for (`confirmPurchase`), which buys the stamp, waits until it is
  usable, then copies onto it. The wizard follows the purchase until the stamp is usable or the
  purchase failed. A cost that moved since the wizard priced the stamp is refused, and the wizard
  says the cost now. Once that archive no longer waits for a stamp, the wizard says so and confirms
  nothing.
- **The indicators.** The export's and the archive's sit side by side in the header, which stays at
  the top of every page, the one that holds the place first, so a paused archive shows after a
  running export. The archive's shows its stream, its qualities and where it stands, with a thin
  bar while it moves. It turns orange with "Paused: needs a decision" when a pause asks for one,
  and with "Confirm the new archive stamp" while a new stamp waits for its confirm. A finished
  archive turns green and stays until each user closes it for themselves. On a screen
  narrower than a tablet each is its icon, with an orange dot when it needs a decision and a
  green one when it is done, and a finished job keeps its close button beside the icon.
- **Coming to front.** When the archive pauses for a decision, or waits for a new stamp to be
  confirmed, the panel opens by itself for the user who started it, once each time, and with a new
  stamp to confirm the buy dialog opens with it. Everyone else sees its indicator say so.

The console reads the archive every two seconds while one is unfinished, and every ten seconds
otherwise.

### Uploading a video

One import runs at a time for the whole admin, in the place a job has, which it shares with the
export and the archive, and every signed-in user sees it (`docs/architecture/vod-upload.md`).

- **The panel.** Upload a video on the Streams page opens it for a new upload stream: a title and a
  description, which any stream needs, the video's date, today unless another day is picked, which
  is the catalogue's date and the one its playlists are dated from, kept as noon in UTC of that day
  so it reads the same in every time zone, then the file, the qualities and the archive stamp. On an upload stream's page, Upload opens it for that
  stream while it holds no recording. The file's own quality is always ticked; which lower ones are
  made depends on the file's picture size, as the check drops a quality above the file's. The stamp
  picker shows each writable stamp's room, and a stamp without the room the file and the qualities
  are estimated to take cannot be picked; the estimate says it is one, and the import checks the
  room again before it writes each quality. Buy an archive stamp, under the picker, opens the
  Stamps tab's buy dialog on the smallest depth that holds the estimate once a file is picked, and
  its Start Wizard starts a funding run that buys a stamp of its own. The panel reads the stamps
  again each time a run moves on, keeping the list shown meanwhile, and picks the new stamp when
  the one picked lacks the room or none is picked. With no stamp to write, the panel says so above
  the button. Publish when done, unticked by default, has the server publish the stream once the
  video is on Swarm; left unticked, the stream waits as a draft for Publish on its page. While an
  export or an archive holds the place, the panel names it, and Start upload stays disabled. When
  an exported file is kept on the server, the panel says a start deletes it, and the start asks
  first.
- **Sending the file.** The browser sends it in parts of the size the stream's options give,
  `IMPORT_PART_MAX_BYTES` until they are read, each at the offset the server holds. A part the
  server refuses for its offset goes on from the one it names, one it answers as too large is
  halved, down to 64 KiB, and one the network lost is tried again a few times. A part the server
  takes no longer, because the upload was paused, cancelled or replaced elsewhere, stops the sending
  without an error, and the panel shows the upload as the server has it. The panel shows the bytes
  received, the share, the rate and the time left. Pause stops sending and the server records it,
  so every user sees it; Resume goes on from what the server holds. Leaving the page while a file
  is on its way asks first.
- **After a reload.** The file lives in the tab that picked it. Once the tab is closed or reloaded,
  the panel comes to front for the user who started the upload and asks for the file again. A file
  with another name, size or last change is refused; the same one goes on from what the server
  holds. Any signed-in user can go on the same way, and Replace file sends another file from its
  first byte.
- **Processing.** Once the file is whole, the panel shows the check, with why the file's own
  quality is re-encoded when it is, and each quality: copied or re-encoded, and how far it is
  prepared, written and synced. A pause that needs a decision comes to front for the user who
  started it, once per pause: Replace file after a file the admin cannot take, another stamp after
  a stamp without the room, with Buy an archive stamp on the smallest depth that holds the whole
  recording, Try again after the rest. Cancel upload asks first, and says how many chunks already
  posted stay on the stamp.
- **Publish when done.** While an upload whose start ticked it runs, the panel and the indicator
  say "Published when done". Once it is done they say "Published" while the stream is on the
  catalogue, and otherwise "Not published: publish it on its page", in orange, the panel with a
  link to the stream's page (`publishLine` in `components/upload/uploadText.ts`).
- **The indicator.** It shows in the header of every page for every signed-in user, as the
  export's does: the stream and the file, the share uploaded or how far the processing is, how long
  it has waited for a part once one is late, and once done, a close button for each user.

The console reads the import every two seconds while one runs, and every ten seconds otherwise.

### Funding runs

Each use of the funding wizard is a run on the admin server, at most five open at once for the
whole admin, which every signed-in user sees and can continue
([funding-runs.md](../../../docs/architecture/funding-runs.md)). `components/funding/FundingRunsProvider.tsx`
reads the runs and offers them and their steps to every page through `useFundingRuns()`
(`components/funding/fundingRunSeams.ts`), and draws the list and the wizard of the run that is
open over whichever page is shown.

- **The indicator.** While there is a run, it shows in the header of every page for every
  signed-in user, after the export's, the archive's and the upload's: how many runs there are, and where they
  stand, one run in its own words and several by how many wait for a person, have failed, are under
  way and are done. It turns orange while a run waits for a person, at What's needed or at its
  confirm with its turn free, or at a slow arrival, and when a run has failed. It turns green when
  every run is done, and takes the look's accent otherwise. On a screen narrower than a tablet it
  is its icon with the count. Clicking it opens the list.
- **The list.** How many of the five places are in use, as "3 of 5 places in use. A finished run
  holds none.", then the open runs, oldest first, and the finished ones nobody dismissed. Each line shows the run's title, who started it and where it
  stands (`components/funding/fundingRunText.ts`): "Waits for a send to 2 nodes", "Waits for
  another send from the brand wallet", "Sending to 2 nodes", "Waits for the funds to arrive on 1
  node", "The funds are slow to arrive on 1 node", "Waits for its confirm", "Waits for another
  stamp operation" (or for other chequebook moves, or another archive stamp's purchase), "Under
  way", "Done", or "Failed" with the reason. A line opens its run's wizard in place of the list. A
  finished run's line has Dismiss, which takes it off the list for everyone. Dismiss all, on the
  line that says how many places are in use, dismisses every finished run, one after the other.
- **Starting a run.** Start Wizard starts a run with what was chosen and opens its wizard. On a
  batch, a chequebook, a Buy new row or an archive that an open run holds, it opens that run's
  wizard instead. While five runs are open it starts none and says "All five funding runs are in
  use. Wait for one to finish, then start the wizard again."
- **The wizard.** Closing it stops nothing: the run stays in the list, and anyone opens it again
  there. The arrow at its top left closes it and opens the list. A run that left the list,
  cancelled or dismissed by another user, closes its wizard. Each step goes to the admin, and the
  run as the admin answers it takes the place of the one shown. A step refused reads the runs again
  and says why; Send says a wrong password as the Balance tab does. Cancel run and End run ask
  first, "Cancel this run?" and "End this run?".

The console reads the runs every five seconds while a run's wizard is open, and every ten seconds
otherwise, in the background, so an open console still signs out when idle. A read that finds a
run at another step, or a run fewer, grows the context's `changes`, by which a tab that shows what
a run changes reads its own view again.

### The OBS panel

The panel on a stream's details page tells an operator what to type into OBS's Server and Stream
Key boxes. It is built from the stream's stage, as the manager pushed it, and offers SRT first, under
the heading SRT Connection. Its Stream Key line says to leave that box empty. On a stage that also
takes RTMP, an SRS stage, the API answers the RTMP server and stream key too, and the panel keeps them
under Other protocols, after SRT, with one sentence in its intro saying so. That section starts
folded each time the panel opens and renders nothing until it is opened, so no RTMP key is in the
page before then. Opened, it shows the RTMP section: a warning that RTMP is not encrypted, the RTMP
Server as it is, and the RTMP Stream Key. The port is the stack's, see
[RTMP](../../hls-stream/deploy/README.md#rtmp) in its deploy guide. The SRT Server line carries the
stream's `key=` and, where OBS can read it there, the SRT passphrase, and the RTMP Stream Key carries
the same `key=`, so the panel hides those values, and the SRT Password field when there is one,
until the operator reveals them. Copy always copies the real value. `navigator.clipboard` exists
only in a secure context, so on a console served over plain http Copy falls back to
`document.execCommand('copy')` and, failing that, selects the value for a manual copy. Rotate key
asks first. Without a stage the panel says to pick one.

A stage on a Mac whose public ingest address is the Mac's `<name>.local` gives an SRT Server line
that OBS cannot dial. OBS on that Mac uses `127.0.0.1` in place of the name, and another device on
the LAN uses the Mac's LAN IPv4 address.
[The manager's stages page](../../infra-manager/docs/features/stages.md#the-public-ingest-address)
says why.

Rotate key refuses the old key from the next connection on. It does not end a broadcast that is
already live on the old key. A stream takes one encoder at a time. Two encoders with the same
details push each other off every few seconds, because a stage lets an encoder with the right key
take over a live stream and OBS reconnects by itself. The stream then carries only some of its
segments and shows as Live throughout. To end such a fight, press Rotate key and put the new details
into the one encoder that should broadcast. Its next connection takes the stream over, and the
other encoder's reconnects with the old key are refused.

To go live on a finalized stream on purpose, copy the new SRT line into OBS, as after Rotate key.
Finalize itself sits in the stream's status notice, [above](#stream-details-streamsid).

### Sessions

Every fetch is relative (`/api/...`) and carries `credentials: 'same-origin'`. Any unexpected 401
clears the user, and the route guard sends the operator to `#/login`.

An idle tab finds out too. While someone is signed in, the console asks `GET /api/auth/me` again on
window focus and when the tab becomes visible, at most once every five seconds, so a session revoked
from another browser shows "Your session ended. Log in again." the next time the operator looks at
the tab. There is no timer, because every request keeps the session's idle clock running. The export
widget's look at the export is the one timer, and it sends its reads with `x-background-read: 1`,
which the API checks without moving the idle clock. Other tabs
of the same browser are told at once over a `BroadcastChannel`, and a reload after a revoke shows
the same notice. On the change-password form, a 401 `unauthenticated` signs out too, and only
`invalid_credentials` means the current password was wrong.

### The build line

Beside the signed-in account, a small muted line names the build the API runs:
`Version <label> (<short commit>)`, the label alone when it already starts with the short commit,
or `Version development build` when the API carries no version. The full commit is the line's
title. It is asked once after each sign-in, from `GET /api/version`, which answers signed-in users
only. An API that cannot say shows no line, and neither does a screen narrower than a tablet.
`versionText` in `src/format.ts` is the rule.

## Themes

The console has two looks:

- **Swarm**, the Swarm brand as the event viewer wears it: near-black, the Swarm orange, Geist.
- **Web3Privacy**, web3privacy.info's own: black, the neon green, Archivo with Domine headings.

A browser wears the first of these that applies:

1. **The user's own pick in this browser.** Anyone signed in picks one under Theme in the user
   menu, which stays open so the looks can be compared. The pick is kept in this browser under
   `web2-admin-theme`, through reloads and sign-outs, so the login page wears it too. The menu has
   no item that forgets it.
2. **This host's default.** `GET /api/config` answers it as `defaultTheme`.
3. **The host's default as this browser last heard it**, while `/api/config` has not answered yet,
   so a returning visitor sees no flash of another look. It is kept under `web2-admin-theme-host`
   and refreshed on every answer. A config that cannot be read, or one naming a look this console
   does not carry, leaves it as it is.
4. **Swarm**, `DEFAULT_ADMIN_THEME` of web2-admin-common.

The host's default is read from the admin's database and applies to every browser that opens this
host. The admin has no route or page that sets it, so it is Swarm unless an older version of the
admin stored another ([the backend's README](../backend/README.md#the-consoles-look)).

### Adding or changing a look

A look is one record in `src/theme/tokens.ts`: its colours, three typefaces, the heading weight, the
corner radius, the button lettering, whether surfaces stay flat, and the shades of each colour when
they must be written out rather than worked out by MUI. `src/theme/createAdminTheme.ts` is the one
place a record becomes a MUI theme. It also centres every chip's label on its capital letters, in
every look: CSS `text-box` trims the label's line box where the browser has it, and a 1px nudge
stands in where it does not.

- Components read only the MUI theme, such as `text.secondary` or `primary.main`, and set a
  monospace value with `sx={{ fontFamily: monoFont }}`. `src/test/theme.test.tsx` fails on a colour
  or a typeface a component writes out, and on a look whose text reads below 4.5:1 against its
  background.
- A new look is a new record and a name in `ADMIN_THEME_NAMES` of web2-admin-common, which
  `src/theme/themeNames.ts` re-exports, so the API checks and stores the host's default by the same
  names.
- The fonts are bundled from `@fontsource`, only the weights used, in `src/theme/fonts.ts`, and a
  browser downloads one only when text on the page is set in it.

## Checks

```bash
pnpm --filter @streaming-monorepo/web2-admin-frontend test       # vitest and jsdom
pnpm --filter @streaming-monorepo/web2-admin-frontend typecheck  # tsc --noEmit
pnpm --filter @streaming-monorepo/web2-admin-frontend lint       # oxlint
pnpm --filter @streaming-monorepo/web2-admin-frontend build      # builds common, typechecks, then vite build
```

`build` builds `../common` first, because its package `exports` map to the TypeScript source only
under the `development` condition, which Vite applies while serving and testing but not in a
production build.

## Production image

`Dockerfile` builds the app and serves it from nginx, with `nginx.conf` doing what the dev proxy
does (`/api` to `api:9877`). Build it from a copy of `apps/web2-admin` made outside the checkout by
`tools/app-workspace/in-copy.mjs`, which carries the admin's own lockfile, cut out of the
repository's root one:

```bash
node ../../tools/app-workspace/in-copy.mjs --app apps/web2-admin -- docker build -f frontend/Dockerfile -t web2-admin-frontend .
```

On a host, `deploy/deploy.sh` builds it for you ([the deploy guide](../deploy/README.md)).

## Layout

```
src/
  main.tsx      the providers: the theme switcher's, the date pickers', the app
  App.tsx       routes
  auth.tsx      session context, re-checks on focus, drops the user on any 401
  api.ts        one function per endpoint
  http.ts       getJson, sendJson, sendBytes, extractApiError
  errors.ts     the API's error codes as sentences
  format.ts     dates, datetime-local conversion, hex elision, the build line
  theme/        the looks as tokens, the MUI theme built from them, the switcher, its saved pick and the host's default
  components/   app shell, build line, route guard, snackbar, chips, copy button, form fields, OBS panel
  pages/        one file per page
  test/         vitest suites and their helpers
```
