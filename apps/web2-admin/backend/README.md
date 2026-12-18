# web2-admin backend

The admin API, the server behind the brand console. This page is its reference: how to run it,
every setting, every route and the tables behind them, with a short account of how it works
first. The console that calls it is described in [the frontend's README](../frontend/README.md),
and putting it on a host in [the deploy guide](../deploy/README.md).

## How it works

- **A stream is a row first and a catalogue entry second.** An operator drafts a stream in
  PostgreSQL. Publishing writes its entry into the stream list feed on Swarm that viewers read,
  called the catalogue. A failed write leaves the draft as it was, with the reason, and the
  operator tries again ([Publishing](#publishing)).
- **The admin is the only writer of the catalogue.** One process signs it with the brand key,
  `FEED_PRIVATE_KEY`, and takes the next index from its own record of every write, never from the
  network ([Where the next index comes from](#where-the-next-index-comes-from)).
- **The manager tells the admin what it runs.** The manager pushes a record of every stage it
  deploys, a deployment that takes broadcasts in, and of the catalogue stamp, the postage batch
  and node the catalogue is written with. The admin keeps what it was told and carries no host,
  port or batch in its own settings ([The manager's stage routes](#the-managers-stage-routes)).
- **The uploader reports, the admin writes.** Each stage's uploader asks the admin which stream an
  encoder publishes to, checks the stream's key, and reports when the broadcast goes live and when
  it ends. The admin rewrites the stream's catalogue entry for each report
  ([The internal API](#the-internal-api)).
- **Funding goes through the manager.** The admin holds one wallet, the brand wallet, and signs
  transfers from it. The manager sends them, and runs the stamp and chequebook operations each
  node pays for itself ([Funding](#funding)).

The backend is Express 5 and TypeScript on PostgreSQL 16. Request bodies are checked with yup,
using the limits from `@streaming-monorepo/web2-admin-common`. Swarm is reached through
`@ethersphere/bee-js` alone, behind the `FeedGateway` interface (`src/domain/FeedGateway.ts`).
Passwords, session tokens and the brand wallet's encryption use `node:crypto`, and the brand
wallet's key and transfers use viem.

**A stream belongs to the installation.** Every signed-in user sees and can
edit, publish, unpublish and delete every stream. `streams.user_id` records who
drafted a row and scopes no query. The audit log records who acted on it.
Removing a user keeps their streams and sets `user_id` to null, and the stream's
`stream.create` audit row still names them.

## Run it

From this folder, with the workspace installed at the repository root:

```bash
cp .env.sample .env             # then set FEED_PRIVATE_KEY
pnpm database:start             # Postgres 16 on 127.0.0.1:5433
pnpm user:add alice             # the first user: prompts twice, echoes nothing
pnpm dev                        # API on :9877
curl localhost:9877/api/health  # {"status":"ok"}
```

### The first user

There is no seeded account and no sign-up route. A fresh database has no
users: the API boots, logs a warning, serves `/api/health`, `/api/config` and
`/api/internal`, and answers every sign-in with `401 no_users` until a user is
made with the CLI. In the image that is

```bash
docker compose exec -it api node dist/cli.js user:add alice
# or piped from a password manager's command line, never landing in a file or an argv:
<command that prints the password> \
  | docker compose exec -T api node dist/cli.js user:add alice --password-stdin
```

The first user ever added can manage users whatever the flags said. Later ones
are plain unless `--admin` is given, or an admin sends `admin: true` on
`POST /api/auth/users`. On a server, `deploy/deploy.sh` prints the command
for the profile at the end of every deploy, and the console's sign-in page
shows `docker exec -it <api-container> node dist/cli.js user:add <username>`
to run on the host. How sign-in works is in
[docs/architecture/web2-admin-auth.md](../../../docs/architecture/web2-admin-auth.md).

### Scripts

| Script                                  | What                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                              | `tsx watch` against `src/index.ts`                                                                      |
| `pnpm build`                            | builds the shared packages and common, then `tsc` + copies `src/migrations` into `dist`                 |
| `pnpm start`                            | `node --conditions=compiled dist/index.js`, which loads the shared packages' built `dist`               |
| `pnpm user:add <name> [--admin]`        | add a user. `--password-stdin` reads it from a pipe. The only way to make the first one                 |
| `pnpm wallet:export --i-understand`     | print the brand wallet's private key once, for the backup handed to the brand. Refuses without the flag |
| `pnpm test`                             | unit tests (`test/unit`), no database or network                                                        |
| `pnpm test:integration`                 | starts a backend of its own and drives it over HTTP, see [test/integration](test/integration/README.md) |
| `pnpm typecheck`                        | `tsc -p tsconfig.typecheck.json`, which includes `test/`                                                |
| `pnpm lint`                             | `oxlint --type-aware .`, the repository's one lint, settings in the root `.oxlintrc.json`               |
| `pnpm database:start` / `database:stop` | the Postgres container                                                                                  |

### In Docker

The API runs in Docker too (two-stage `pnpm deploy` image, `Dockerfile`). Its
image builds from a copy of `apps/web2-admin` made outside the checkout by
`tools/app-workspace/in-copy.mjs`, which carries the admin's own lockfile, cut
out of the repository's root one when the root keeps it, and leaves every `.env`
behind. The tag is the name compose gives the `api` service, so `up` runs it
without building again:

```bash
node ../../../tools/app-workspace/in-copy.mjs --app apps/web2-admin -- docker build --file backend/Dockerfile --tag web2-admin-api .
docker compose -p web2-admin --profile full up -d
```

Deploying to a server is a different compose file and a script:
[deploy/README.md](../deploy/README.md).

## Settings

The API reads its settings from the environment, or from `.env` in this folder.
[.env.sample](.env.sample) documents each one beside its line. The summary:

| Var                                   | Default            | Meaning                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEB2_ADMIN_PORT` / `WEB2_ADMIN_HOST` | `9877` / `0.0.0.0` | where to listen (the manager API uses 9876)                                                                                                                                                                                                                                                                                                                    |
| `DATABASE_URL`                        | required           | `postgres://web2admin:web2admin@127.0.0.1:5433/web2admin`                                                                                                                                                                                                                                                                                                      |
| `FEED_GATEWAY`                        | `bee`              | `fake` swaps in an in-memory gateway (see below)                                                                                                                                                                                                                                                                                                               |
| `FEED_PRIVATE_KEY`                    | required           | 0x + 64 hex. The brand key: signs the stream list feed, and is `owner` on a stream with no stage. A stream on a stage has its stage's                                                                                                                                                                                                                          |
| `FEED_TOPIC`                          | `swarm-stream`     | raw topic of that feed                                                                                                                                                                                                                                                                                                                                         |
| `VIEWER_BASE_URL`                     | empty              | branded viewer built for this feed, for "open player catalogue" links, and the viewer address a test stream's page fills in                                                                                                                                                                                                                                    |
| `INTERNAL_API_TOKEN`                  | required           | 32+ chars. The registrar token the manager pushes stages with on `/api/internal`. No uploader is given it, and the uploader's routes refuse it                                                                                                                                                                                                                 |
| `CATALOGUE_MOVE_ENABLED`              | `true`             | lets an operator move the catalogue's history onto another batch from the Stages page. `false` or `0` turns the move off                                                                                                                                                                                                                                       |
| `STREAM_RESTART_WINDOW_MINUTES`       | `30`               | how long after a stream ends it can go live again on its key: a whole number of minutes from 0 to 10080, or the start stops. Then the admin changes the key. 0 changes it as soon as the stream ends: [Finalizing a stream](#finalizing-a-stream)                                                                                                              |
| `EXPORT_DIR`                          | a temporary folder | where exported recordings are kept, one folder per export named by its id, and where an uploaded video waits while it is cut, in a folder named by its import; only such folders are ever deleted in it. The production compose file sets it to the `exports` volume: [Exporting a recording](#exporting-a-recording), [Uploading a video](#uploading-a-video) |
| `EXPORT_PARALLEL_READS`               | `6`                | how many segments an export reads from the catalogue node at once, a whole number from 1 to 32, or the start stops                                                                                                                                                                                                                                             |
| `ARCHIVE_PARALLEL_CHUNKS`             | `16`               | chunks an archive reads and posts at once, 1 to 64: [Archiving a recording](#archiving-a-recording)                                                                                                                                                                                                                                                            |
| `ARCHIVE_PUSH_WINDOW_CHUNKS`          | `2000`             | how far a quality's posts may run ahead of what Bee has pushed, 100 to 100000                                                                                                                                                                                                                                                                                  |
| `ARCHIVE_CHEQUEBOOK_FLOOR_BZZ`        | `0.1`              | under what the catalogue node's chequebook can pay, in BZZ, an archive pauses for `funds`; `0` never pauses                                                                                                                                                                                                                                                    |
| `ARCHIVE_TTL_WARNING_DAYS`            | `30`               | under what time left an archive stamp is shown with a warning, 1 to 365 days                                                                                                                                                                                                                                                                                   |
| `ARCHIVE_BUY_DEFAULT_DAYS`            | `30`               | how long a new archive stamp lasts unless the user says otherwise, 2 to 3650 days                                                                                                                                                                                                                                                                              |
| `IMPORT_MAX_BYTES`                    | unset              | the largest file an upload takes, in bytes. Unset, the free disk alone decides: [Uploading a video](#uploading-a-video)                                                                                                                                                                                                                                        |
| `IMPORT_FFMPEG_THREADS`               | `0`                | the threads ffmpeg takes to cut and encode an uploaded video, 0 to 64; 0 leaves it to ffmpeg                                                                                                                                                                                                                                                                   |
| `BRAND_WALLET_SECRET`                 | empty              | 64 hex (32 bytes). The brand wallet's key is encrypted under it, and the notification channels' secrets under a key derived from it ([Notifications](#notifications)). The first start creates the wallet. Required with `MANAGER_API_URL`                                                                                                                     |
| `MANAGER_API_URL`                     | empty              | the manager's address for its funding API: https, or plain http to this host only. Read as `MANAGER_FUNDING_URL` when unset. Empty: funding is not set up                                                                                                                                                                                                      |
| `MANAGER_API_TOKEN`                   | with the URL       | 32+ chars, printable ASCII, no space: the manager's `MANAGER_API_TOKEN`. Read as `MANAGER_FUNDING_TOKEN` when unset. Refused without the URL. Never logged                                                                                                                                                                                                     |
| `WEB2_ADMIN_VERSION`                  | unset              | the build's label, which `deploy/deploy.sh` builds into the image. Never in the env file: [The build it runs](#the-build-it-runs)                                                                                                                                                                                                                              |
| `WEB2_ADMIN_COMMIT`                   | unset              | the build's commit, built in the same way. `GET /api/version` answers both                                                                                                                                                                                                                                                                                     |
| `POSTGRES_PASSWORD`                   | `web2admin`        | read by the compose files, not by the API: the database's password, written into the `DATABASE_URL` they set                                                                                                                                                                                                                                                   |

There is no ingest setting, no Bee node and no postage batch among these. Each
stream's OBS details come from the stage it is broadcast on, as the manager
pushed it ([A stream's stage](#a-streams-stage)), and the catalogue is written
through the catalogue node and batch the manager pushes
([Where the catalogue is written](#where-the-catalogue-is-written)). An export
reads recordings through that same node
([Exporting a recording](#exporting-a-recording)).

### Retired keys

The API ignores these keys: `INGEST_HOST`, `INGEST_SRT_PORT`,
`INGEST_RTMP_PORT`, `INGEST_RTMP_PUBLIC`, `INGEST_SRT_PASSPHRASE`,
`INGEST_KEY_VERIFIED`, `BEE_URL` and `POSTAGE_BATCH_ID`
(`RETIRED_ENV_KEYS` in `src/utils/retiredEnv.ts`). An env file that sets any of
them still starts, and the boot log names each one it sets so you can remove it.

### What the boot log shows

Startup logs the resolved configuration with the feed key and the internal API
token redacted. The brand wallet secret and the manager funding token are not
logged at all, not even in part: the log says only whether each is set. A
funding key set wrong stops the start with a sentence that names the key and
never the value.

### FEED_GATEWAY=fake

`fake` keeps feed writes and thumbnail uploads in memory: nothing reaches
Swarm, no Bee node or usable postage batch is needed, and references look like
references. It is how to work on the console, and what
`pnpm test:integration` expects. Startup warns when it is on.

It needs no catalogue stamp either: with none designated it writes with no
target, and records the write with no batch. A designation the manager does
push is followed as under `bee`, the pin, a waiting move and the refusal of an
expired or gone batch included.

It forgets every write on restart while `feed_writes`, which decides the next
index, does not, so the first write after a restart continues from whatever
the database says and the in-memory feed adopts that index. The boot check then
reports a network head of `none` behind a recorded one, which under `fake` is
normal and not a divergence.

## The console's API

Everything is under `/api` and answers JSON unless a row says otherwise. The
types are in `@streaming-monorepo/web2-admin-common`. Every route needs a
session except `GET /api/health`, `GET /api/config`, `POST /api/auth/login`,
`POST /api/auth/logout`, `GET /api/auth/session` and the whole of
`/api/internal`, which takes bearer tokens instead
([The internal API](#the-internal-api)). A request without a session is
`401 unauthenticated`. A path no route names is `404`.

Every request that is not a GET or a HEAD must carry
`x-requested-with: web2-admin` and must not look cross-site, or it is
`403 cross_site_request` before its body is read. `/api/internal` is mounted
ahead of that check, because its callers are servers with a bearer token.

| Method | Path          | Answer                                                                                                  |
| ------ | ------------- | ------------------------------------------------------------------------------------------------------- |
| GET    | `/api/health` | `{ "status": "ok" }` once the database answers                                                          |
| GET    | `/api/config` | `PublicConfig`: the catalogue's owner and topic, the viewer link (`VIEWER_BASE_URL`) and `defaultTheme` |

### Sign in and users

How sign-in works, and why, is in
[docs/architecture/web2-admin-auth.md](../../../docs/architecture/web2-admin-auth.md).

| Method | Path                         | Who                | Answer                                                                                               |
| ------ | ---------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------- |
| POST   | `/api/auth/login`            | anyone             | `MeResponse` and the cookie, or 401 `invalid_credentials`, 401 `no_users`, 429 `too_many_attempts`   |
| POST   | `/api/auth/logout`           | anyone             | 204, the cookie cleared and the session row deleted                                                  |
| GET    | `/api/auth/session`          | anyone             | `MeResponse`, or 401 `no_users` when there are no users, 401 `unauthenticated` otherwise             |
| GET    | `/api/auth/me`               | signed in          | `MeResponse`                                                                                         |
| POST   | `/api/auth/password`         | signed in          | `MeResponse`, or 401 `invalid_credentials` for a wrong current password, 400 `validation_error`, 429 |
| GET    | `/api/auth/users`            | signed in          | `UserListResponse`                                                                                   |
| POST   | `/api/auth/users`            | admin              | 201 `UserSummary`, or 409 `user_exists`, 400 `validation_error`, 403 `admin_required`                |
| DELETE | `/api/auth/users/:id`        | admin              | 204, or 409 `cannot_remove_user` (yourself, the last user, the last admin), 404 `user_not_found`     |
| POST   | `/api/auth/users/:id/revoke` | admin, or yourself | 204, or 403 `admin_required`, 404 `user_not_found`                                                   |

A weak password or a bad username is `400 validation_error` with the reason in
`errors`. In short:

- A password is hashed with scrypt (`N=2^15, r=8, p=3`) and stored as
  `scrypt$N$r$p$salt$hash`, so the cost can be raised without invalidating
  what is stored. It is 12 to 128 characters (`PASSWORD_MIN_LENGTH`,
  `PASSWORD_MAX_LENGTH` in `packages/web-auth/src/rules.ts`) and must not
  contain the username.
- A session is 32 random bytes in an httpOnly SameSite=Lax cookie with no
  expiry of its own. The database row is the clock: twelve hours of
  inactivity, fourteen days at most, `last_seen_at` written at most once a
  minute. A GET with `x-background-read: 1` is checked the same way but never
  writes `last_seen_at`: the console's export widget sends its timed reads
  that way. Only the sha256 of the cookie value is stored. `Secure` is decided
  per request from `X-Forwarded-Proto`, never from a setting.
- Four free sign-in attempts per username at one client address, and four per
  address whatever the username, then a minute that doubles up to an hour. A
  username's hundredth failure from all addresses together
  (`LOGIN_ACCOUNT_CEILING`) locks its sign-in for everyone, on the same curve,
  while sessions already signed in keep working. So five wrong passwords from
  somewhere else lock out only that address. An IPv6 address counts by its /64,
  and an IPv4 address written as IPv6 as the IPv4 address. Attempts still
  waiting on scrypt count, so a burst sent together buys no extra guesses.
- A wrong current password on a password change, a pin or a send counts
  under the account's sign-in key at the address the request came from
  (`accountAtAddressKey`, with the route's `clientIpOf(req)`), so either kind
  of guess locks both there. It also counts on the user's own confirmation
  key (`confirmationKey`), which sign-in never touches: four free failures
  from all addresses together, shared by the password change, the pin and
  the send, and the fifth locks them from every address. So a stolen session
  gets four free failures in all, however many addresses it uses, and after
  that one guess each time the lock runs out, the wait doubling up to an
  hour. A right password takes back only its own attempt from that key. A
  sign-in lockout from another address, or the one from every address
  together, does not refuse them.
- `GET /api/auth/users`, `POST /api/auth/users` (admin),
  `DELETE /api/auth/users/:id` (admin, never yourself, never the last user or
  the last admin. The user's streams stay, with `user_id` set to null) and
  `POST /api/auth/users/:id/revoke` (admin, or anyone for themselves) are the
  Access page.

**Sessions are unbounded per user.** Ended sessions are pruned on sign-in and by
a daily sweep.

### Streams

`src/api/routes/streams.ts`. A stream's id and topic are UUIDs. Bodies are
checked against `STREAM_LIMITS` of web2-admin-common: a title of 1 to 100
characters, a description of up to 500, at most 10 tags of up to 20
characters each, trimmed and deduplicated, at most 4 links, and a scheduled
start that is an ISO date or null. A link is `{ label, href }`: a label of 1
to 40 characters and an address of up to 500 that starts with `https://`,
both trimmed. Links are
the other places a stream can be watched, such as its X and YouTube pages.
A body without `links` leaves a stream's links as they are, and an empty
list clears them. The catalogue entry carries `links` only for a stream that has some, so an
entry without any is what it was before links existed, and the viewer shows
them under the stream. A body that fails is `400 validation_error` with the
reasons in `errors`.

| Method | Path                                 | Answer                                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/streams`                       | `StreamListResponse`, newest first, every stream of the installation                                                                                                                                                                                                                                                                         |
| POST   | `/api/streams`                       | `StreamInput` in, `201` with the `Stream`. The admin mints its topic, its owner ([A stream's stage](#a-streams-stage)) and its publish key, 16 random bytes in hex                                                                                                                                                                           |
| POST   | `/api/streams/test`                  | `TestStreamInput` in (title, media type, stage), `201` with the `Stream`, `test` true, an empty description, no tags and no scheduled start ([test streams](../../../docs/architecture/test-streams.md)). `409 stage_unavailable` for a stage that takes no streams                                                                          |
| GET    | `/api/streams/:id`                   | `Stream`, or `404 stream_not_found`                                                                                                                                                                                                                                                                                                          |
| PUT    | `/api/streams/:id`                   | `StreamInput` in, `Stream` out. A published stream stays published and the catalogue is not written: the operator republishes. `409 stream_busy` while a publish is in flight, and the locks in [What that changes for the console](#what-that-changes-for-the-console). `409 test_stream` for a test stream                                 |
| DELETE | `/api/streams/:id`                   | `204`. `409 stream_published` for a stream on the catalogue (unpublish first), `409 stream_live` while it is live, `409 stream_busy` while a publish is in flight. A test stream is deleted whenever it is not live                                                                                                                          |
| PUT    | `/api/streams/:id/thumbnail`         | The raw image as the body, `Content-Type` `image/png`, `image/jpeg`, `image/webp` or `image/gif`, at most 5 MiB. `Stream` out. `413` over the limit, `415 unsupported_media_type` for another type, `415 thumbnail_not_an_image` when the bytes are not one of those pictures, whatever the header said. `409 test_stream` for a test stream |
| GET    | `/api/streams/:id/thumbnail`         | The image bytes with their type, or `404 thumbnail_not_found`                                                                                                                                                                                                                                                                                |
| DELETE | `/api/streams/:id/thumbnail`         | `Stream`                                                                                                                                                                                                                                                                                                                                     |
| PUT    | `/api/streams/:id/viewer-url`        | `ViewerUrlInput` in, `Stream` out: a test stream's viewer address set, changed, or cleared by null or an empty one, in every status. `400 validation_error` with `viewerUrlProblem`'s sentence, `409 not_test_stream` for a stream that is no test stream. Audited as `stream.viewer_url.set`                                                |
| POST   | `/api/streams/:id/publish`           | `PublishResult` ([Publishing](#publishing)). `409 test_stream` for a test stream, in every status                                                                                                                                                                                                                                            |
| POST   | `/api/streams/:id/unpublish`         | `PublishResult`, the stream back in `draft`. `409 test_stream` for a test stream, in every status                                                                                                                                                                                                                                            |
| GET    | `/api/streams/:id/ingest`            | `IngestDetails`: what goes in OBS ([A stream's stage](#a-streams-stage))                                                                                                                                                                                                                                                                     |
| POST   | `/api/streams/:id/ingest/rotate-key` | `IngestDetails` with a new publish key                                                                                                                                                                                                                                                                                                       |
| GET    | `/api/streams/:id/export`            | `ExportOptionsResponse`: the qualities a recording can be exported in, highest first, with estimated sizes, why no export can start now, and the export on the server ([Exporting a recording](#exporting-a-recording))                                                                                                                      |
| POST   | `/api/streams/:id/export`            | `ExportStartRequest` in (`rendition`: a rung's name, or `source`), `201` with the `ExportSummary`. `409 export_refused` with `problem` and the sentence when it cannot start                                                                                                                                                                 |
| POST   | `/api/feed/reconcile`                | `FeedReconcileResult` ([POST /api/feed/reconcile](#post-apifeedreconcile))                                                                                                                                                                                                                                                                   |

The stage, catalogue and funding routes are listed with what they do:
[The manager's stage routes](#the-managers-stage-routes) and
[Funding](#funding).

### The build it runs

`GET /api/version` answers `VersionInfo`, `{ label, commit }`, for signed-in
users only: behind the session like every console route, and never on
`/api/config` or `/api/health`, which anyone can read. The console shows it
beside the signed-in account. It is sent `no-store`, as the manager's
`GET /version` is, because a redeploy replaces the answer and a page should
never show the build it was loaded with.

The values are `WEB2_ADMIN_VERSION` and `WEB2_ADMIN_COMMIT`, read once at
boot. `deploy/deploy.sh` names the build with `tools/release/version.mjs` and
builds both into the image's environment, so a container that was not
replaced goes on answering the build it runs ([deploy/README.md](../deploy/README.md#the-version)).
A label is the tag the build was deployed from, `<tag>+<commits past it>`, or
the short commit, with `-dirty` for changes that were not committed. A label
that is not 1 to 96 letters, digits and `. _ + / -`, or a commit that is not
40 lowercase hex characters, is answered as `null`, and so is an unset one:
an image built by hand or `pnpm dev` answers `{ "label": null, "commit": null }`,
which the console calls a development build. The boot log names the build on
its `[Boot]   version:` line.

### The console's look

`GET /api/config` answers `defaultTheme` beside the feed and the viewer link:
the look this host's console starts in for a browser whose admin picked none
of their own. It is one of the names in `ADMIN_THEME_NAMES` of
web2-admin-common, `swarm` or `web3privacy`. The route needs no session, so the
login page wears it too.

It is read from the one row of `console_settings` (migration 021), and is
`swarm` while there is no row. The admin has no route or page that writes that
row, so a host has one only if an older version of the admin stored it. The
table does not check the name: a stored look the console no longer carries, the
retired `default` among them, is answered as `swarm`. A read of it that fails is
answered as `swarm` too, with a warning in the log, so the feed and the viewer
link stay up while the database is away. How the answer meets a browser's own
pick is in [the frontend's README](../frontend/README.md#themes).

## Publishing

One writer, one feed, payload is the whole JSON array rewritten each time
(`src/domain/PublishService.ts`). A publish claims the row into `publishing`,
uploads the thumbnail if it has no reference yet, takes the current list and
index from `feed_writes`, and replaces or appends this stream's entry by
`(owner, topic)`, keeping entries written by anyone else verbatim. It writes at
the next index, logs it in `feed_writes`, and only then marks the row
`published`, or `vod` when the draft still holds the recording of an earlier
broadcast, so the row says what its entry says. Any failure puts the previous
status back with `publish_error` set and answers `502 publish_failed`. Publish
and unpublish are serialised through one in-process mutex.

A publish, or a republish by hand, whose entry names an image tells the archive
once it has its answer and the mutex is released, whether it uploaded the image
or reused it (`PublishArchiveImages`, set at boot with `stampArchiveImagesWith`).
The archive then stamps the image under the stream's archive stamps, and nothing
it does changes the publish or its answer. A state report, a reconcile and an
unpublish tell it nothing.

`POST /streams/:id/publish` and `POST /streams/:id/unpublish` answer
`PublishResult`: `{ stream, feed: { owner, topic, topicHex, index, entryCount },
written }`. `written` is whether the call wrote the catalogue, and `index` is
the index it wrote at, or, when it wrote nothing, the one the feed already
stands at.

**A republish with nothing to write writes nothing.** Every write takes a slot
on the catalogue batch and lengthens the history a viewer walks, so a publish
of a stream already on the catalogue (`published`, `live` or `vod`) whose entry
the head, the list the write would start from, already carries exactly as it
would be written, apart from its `timestamp`, spends none. The publish still
finishes: the claim is released, the row records which edit its entry carries
and keeps the image it has, a live or recorded stream stays in its state, and
the answer has `written: false` with the index the feed stands at.
`published_at` and `published_feed_index` do not move, since nothing was
published: they stay with the stream's first announcement and with the write
that last carried its entry, which the head need not be. The log line says
nothing was written, and so does the audit row. A draft's publish, a publish
after an unpublish, a changed entry and a retry after a failed attempt
(`publish_error` set, which may have left the catalogue behind the row) always
write. So does every state and rendition report. An unpublish of a stream
that was not on the feed answers `written: false` too. The console keeps
Republish disabled while the stream holds no edit its entry lacks and its last
attempt did not fail.

### A stream's stage

Every stream is broadcast on a stage, a deployment the manager runs and pushes
into the admin (`docs/architecture/stages.md` at the repository root).
`streams.stage_id` (migration 011) names it, `Stream.stageId` carries it, and
`StreamInput.stageId` sets it on `POST` and `PUT /api/streams`: a stage's id,
`null` for none, or absent to leave the stream's as it is.

- **Which stages take a stream.** One the admin holds, that the manager has not
  retired, on an engine the admin takes streams on (SRS only). Any
  other is `409 stage_unavailable` with `reason` `unknown`, `retired` or
  `unsupported`. A stream already on a stage the manager retires later keeps
  it, and a save naming the stage it has is not a change.
- **When the stage changes.** Only while the stream is a `draft`, because
  publishing fixes it: the catalogue entry and every viewer link carry the
  stage's owner. A change to a stream in any other status is
  `409 stage_locked` with `reason: 'published'`: unpublish, change it, publish
  again. A draft that holds a recording (`manifest_index` set) keeps its
  stage, `409 stage_locked` with `reason: 'recording'`, since the recording
  lives under that stage's owner. A recorded draft with no stage may be given
  its first, and only one that signs as the recording's owner, the brand key's
  address when it was made: any other is
  `409 stage_locked` with `reason: 'owner'`. The conditional `UPDATE` holds these rules
  again, and moves a stream only to a stage the `stages` table holds, not
  retired and on a supported engine, so an edit racing a publish or a
  retirement cannot move a stream where the service would not. The stage is
  read by `findSummary`, the columns a list reads, so the passphrase is never
  selected for it. A stage
  is not on the catalogue entry, so a change does not count as an edit the
  entry lacks.
- **Publishing needs one.** `POST /streams/:id/publish` on a draft with no
  stage is `409 stage_required` ("Pick the stage this stream is broadcast on
  before publishing."), and the claim refuses it too. A draft without a
  recording whose stage no longer takes streams (retired since it was picked,
  or not supported) is `409 stage_unavailable`. A draft that holds a recording
  is published as that recording whatever became of its stage. A stream already on the
  catalogue is republished as it is, so one with no stage keeps working, with
  no stage until it is unpublished.
- **The OBS details are the stage's.** `GET /streams/:id/ingest` builds the SRT
  line from the stage's public ingest address and SRT port, adds the RTMP
  server and stream key only where the stage's record says `rtmpPublic`,
  which the manager says of every SRS stage and of no OvenMediaEngine one, and
  answers
  the stage's SRT passphrase, read from the `stages` table's own column for
  this one answer. RTMP has no passphrase, so its stream key crosses the
  network as readable text, and the console's OBS panel shows SRT first and
  keeps RTMP under a folded Other protocols section. The
  answer names the stage (`stage: { stageId, name, retiredAt }`). With no
  stage, `stage`, `srt` and `rtmp` are null and only the stream id and key are
  answered. Every uploader that takes streams from this admin verifies the
  `key=` the encoder presents.
- **A stream signs as its stage.** Every stage signs with a key of its own,
  and the stage record names its address as `owner`. A stream takes its
  stage's owner, lower case and without `0x`, when it is created on a stage
  and whenever its stage is set or changed. One with no stage has the brand
  key's. The publish claim of a draft that holds no recording reads it from
  the stage again, in the same statement, since a key rotated in the manager
  is pushed as a new owner. A row that holds a recording never changes owner,
  because the recording's feeds resolve only under the key they were signed
  with, and publishing one whose stage now signs as another address is
  `409 feed_owner_mismatch` ("The recording was made under another key: …"),
  with the stream's `id` and its `stageId`. The publish claim itself refuses
  it, so a rotation that lands between the read and the claim is refused too.
  A publish of a draft whose last publish failed first takes off any entry of
  ours for its topic under another owner, which the failed write may have left
  under the owner the row had then. A stream already on the catalogue
  keeps the owner publishing fixed. The catalogue itself is still signed by
  `FEED_PRIVATE_KEY`, and `GET /api/config` still names that address, for the
  viewer build. Every entry names its own stream's owner.
- **Audited.** A change is its own `stream.stage` row, `details: { from, to }`,
  with `ownerFrom` and `ownerTo` when the stream's owner moved with it,
  beside the `stream.update` row of any field the same save changed, and the
  `stream.create` row carries the stage the stream was created on.

### Where the catalogue is written

Every write, the feed and every thumbnail it uploads, goes through the Bee API
address and the batch of the catalogue stamp the manager pushed
(`PUT /api/internal/catalogue-stamp`), read from the database on every write
(`src/domain/CatalogueBatch.ts`). Nothing about the node or the batch is in the
env file or held in memory, so a new designation or a moved node takes effect on
the next write.

The admin keeps the batch it actually writes with, since a batch stamps the
chunks it wrote and the feed's history is those chunks. Migration `013` adds
`active_batch_id`, `active_record` and `active_pinned_at` to `catalogue_stamp`:

- The first write under a designation pins its batch, and `active_record`
  keeps the last record the manager pushed for it: its node address and its
  readings, refreshed by every push for that batch. The pin takes the stored
  designated record when it is for that batch, which is never older than the
  copy the write read. The pin is audited as
  `catalogue.batch.pin`, with the writer as the actor.
- When the manager designates another batch and this feed has a write in
  `feed_writes`, the admin keeps writing with the pinned one, at its node, and
  says a move to the designated one is waiting. Moving the catalogue, stamping
  the history again under the new batch, is its own job
  ([Moving the catalogue](#moving-the-catalogue-to-another-batch)). With no write
  recorded for the feed (the feed key changed) there is nothing to move, and
  the designated batch is pinned in its place.
- The pinned batch's readings are then the ones the manager pushes of the
  batch its move is from, as the record's `previous`, while that move is
  pending in the manager: a record whose `previous.batchId` is the pinned batch
  replaces `active_record`'s node, address and readings, as of the record's
  `observedAt`, unless the reading it holds was observed later. So a top-up of
  the pinned batch reaches the admin. Without one (a manager that does not send
  the field, one that could not read the node, or a move already released) they are
  the last ones the manager pushed while it was the designated batch. They are
  kept and shown with the moment they were read, not treated as unknown: an
  expired or gone among them is still a refusal worth making, and so is a time
  to live that has run out since, and they only age.
- A feed whose earlier writes carry no batch (`feed_writes.batch_id` null) has
  history stamped by a batch the admin never recorded. The first write pins the
  designated batch, and the log says so. The rows keep their null `batch_id`,
  which is how the move finds them. While any is left, the Streams page
  says how many and that a move is waiting, pin or no pin: the batch that
  stamped them is unknown, so it cannot be told apart from the pinned one.
- A clear of the designation leaves the pin as it is: the history is still
  stamped by that batch, and a designation that comes back finds it.

A publish, an unpublish or a reconcile is refused before it claims a row or
writes anything, with `503 catalogue_stamp_unavailable`, `problem` and the
sentence in `message`, when there is nothing to write with:

| `problem` | `message`                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`    | The manager has not designated a catalogue batch yet. Nothing is written to the catalogue until it does.                                                            |
| `cleared` | The manager cleared the catalogue batch designation. Nothing is written to the catalogue until it designates one again.                                             |
| `expired` | The catalogue batch `ab12cd34…` is expired. Nothing can be written to the catalogue with it.                                                                        |
| `gone`    | The catalogue batch `ab12cd34…` is gone. Nothing can be written to the catalogue with it.                                                                           |
| `mutable` | The catalogue batch `ab12cd34…` is mutable, and a mutable batch overwrites the catalogue's oldest slots once it fills. Nothing is written to the catalogue with it. |

`expired`, `gone` and `mutable` name the batch the admin writes with, by the
last record it holds for it. A batch is also `expired` once the time to live
that record gave it has run out, `observedAt` plus `ttlSeconds` before the
admin's clock, whatever its state says: a pinned batch the manager no longer
reads keeps its last reading, and that reading only ages. A time to live counts
only when it is positive, and a clock a few seconds off cannot change an answer
measured in hours. The console is shown every batch reading aged by the same
rule (`src/domain/stampAge.ts`), so it never shows time left on a batch the
admin refuses. `mutable` holds on the admin's side the rule the manager
already keeps when it designates a batch. The uploader's state and rendition reports store their state first
and are refused the same way when their rewrite of the catalogue comes, with
the sentence recorded as the stream's `publish_error`. 503 is a 5xx, so the
uploader retries them. A reason a failed write stores or answers never
carries the catalogue node's address: bee-js and Node print it, as a URL or as
`host:port` after `ECONNREFUSED` and the like, and it is replaced with "the
catalogue node" (`src/domain/catalogueNodeText.ts`). The log keeps the error as
it was. `GET /api/catalogue-stamp` tells the console the rest:
`catalogueWrite` holds the batch the catalogue is written with, the refusal, a
waiting move and `unrecordedHistory`, the count of this feed's writes with no
batch recorded, and the Streams page shows them as a banner, with a warning under 48
hours left (`STAMP_EXPIRY_WARNING_SECONDS`), by the batch's `remainingSeconds`
aged to the request, or at 90% full (`CATALOGUE_FILL_WARNING_RATIO`).

Every write records the exact string it uploaded as the payload in
`feed_writes.payload_text`, next to `payload`, which holds it parsed, and the
batch that stamped it in `feed_writes.batch_id` (migration `013`). bee-js puts
a payload straight into the feed's chunk with no timestamp, so the same bytes at
the same index make the same chunk: these are what moving the catalogue uploads
again. A row written before migration `013` has neither. A head adopted at boot
has the text the node gave and no batch.

### Moving the catalogue to another batch

The viewer walks the catalogue feed's slots from 0 and stops at the first it
cannot read, so every slot has to stay retrievable. A top-up keeps the batch
id and needs nothing here. Another batch means stamping every slot again under
it before the old one lapses: `src/domain/CatalogueMove.ts`, with its progress
in `catalogue_moves` (migration `014`).

**On by default.** `CATALOGUE_MOVE_ENABLED=false` turns it off. While it is
off, the Stages page says the move is not yet enabled on this installation, and
a start is refused with `problem: disabled` before anything else, a move left
running included.

**When a move waits.** When the feed has history and the pinned batch is not the
designated one (another designated, `moveWaitingTo`, or a move back to one that
still holds every slot, which needs the switch alone), or some slot from 0 to the
head is not under the designated batch by the admin's record (written with
another batch, or with one the admin never recorded: `unrecordedHistory`. Rows a
move uploaded again under the pinned batch do not count there),
or the latest move to it has not finished (a failure after its last slot, at the
thumbnails, is retried). Nothing waits only when the pinned batch is the
designated one and every slot is under it. The Stages page then shows the
catalogue move card, with "Move the catalogue to batch …" and a confirmation. It
says the previous batch can be released in the manager only while the finished
move's batch is both pinned and designated.

**What the job does**, for slots 0 to the head, in order:

- Each slot's single-owner chunk is uploaded again under the new batch through
  the catalogue node, byte for byte. From `payload_text` where the row has it:
  the chunk is built as bee-js's `updateFeedWithPayload` built it, and signed
  again with the feed key, which gives the same signature (secp256k1 with RFC
  6979 nonces. `test/unit/catalogueRestamp.test.ts` holds both to it). A row
  without it, or a slot with no row at all (written before migration `003`),
  is read from the network through the catalogue node, checked against its
  address, and uploaded with the signature it carries. A payload over 4096
  bytes is a wrapped chunk: its content-addressed data is uploaded again first,
  and has to come to the root the slot wraps. A head adopted from the network at
  boot (no reference, no batch) takes the network path too: its text is what a
  node answered, not a write of this admin's.
- A slot already under the new batch by the record (written with it, uploaded
  again under it, or covered by a move to it that finished) is left as it is.
- Then every thumbnail a stream names (`streams.thumbnail_ref`, published or
  not, since a draft published again names the same reference) and every one
  the latest entry names, from `streams.thumbnail` where the row still holds
  the bytes, otherwise read from the network. One the entry names has to come
  out at that reference, and an upload that fails stops the move, to be
  retried. Each is recorded as under the new batch on its streams
  (`streams.thumbnail_batch_id`, migration `014`), and a publish uploads a
  thumbnail again whenever that batch is not the one it writes with.
- Then the admin writes with the new batch: the pin moves to it.

**Publishing goes on.** The history goes in slices of 20 slots outside the
publish mutex, with the designation checked again between slices. The last
step holds the mutex: the slots written meanwhile, the thumbnails of the entry
written last, and the switch, so no slot is ever left under the old batch alone.

**Resumable.** After every slot `catalogue_moves.next_index` moves on and the
row's `feed_writes.restamped_batch_id` and `restamped_at` are set, in one
transaction. A process that stops resumes a running move at boot. A shutdown
pauses it after the slot it is on. A failure stops with its reason in
`catalogue_moves.error`, without the catalogue node's address, and the same
start retries it from there. A move left running while
`CATALOGUE_MOVE_ENABLED` is off is failed at boot with that reason.

**Refused**, with `409 catalogue_move_refused` and `problem`: `disabled`,
`none` or `cleared` (no batch to move to), `nothing` (every slot is under it
already), `target` (the designated batch is expired, gone or mutable), `lapsed`
(the batch the catalogue is written with has lapsed and some slot has no
recorded bytes, which only the network could give), and `changed` (the page
named another batch than the designated one).

**For a catalogue batch bought on the Stamps tab.** The purchase asks the move
through `PurchasedCatalogueMove` (`src/domain/funding/batchPurchasePorts.ts`),
which `CatalogueMoveService` implements. `ensure` starts the move onto the
bought batch once the manager's catalogue stamp record designates it, as the
system, with `started_by` set to `batch purchase`
(`CATALOGUE_MOVE_STARTED_BY_PURCHASE`) and the purchase's id in the
`catalogue.move.start` audit details. It starts a failed move again only on the
purchase's Check again, and leaves a running or finished one as it is. It
answers `waiting` with the sentence until the record names the batch, while the
move is off, and while a start is refused: after a lapse, a slot with no
recorded bytes keeps `lapsed`. With nothing to move it answers `done`.

**After a lapse.** Once the batch the move goes from has lapsed, the move
clears a thumbnail the network gives no more. A lapse is read from the batch's
last reading: expired, gone, or out of time by its clock; after the switch,
from the record's `previous`. The thumbnail is cleared when no stream holds its
bytes and the catalogue node answers 404 for it (`HEAD /bzz/<reference>/`)
while it is connected to 4 peers or more (`RECORDING_CHECK_MIN_PEERS`). It is
cleared, as an edit, on every stream that names it: `streams.thumbnail_ref`,
its batch and its type are set to null. The stream is added to
`catalogue_moves.cleared_thumbnails` (migration `030`), and the move goes on.
Right after the switch, still holding the publish mutex, the move writes the
catalogue once more with those streams' entries rebuilt from their rows
(`PublishService.rewriteEntriesHeld`), so the entry written with the new batch
names no lost image. A node that answers anything but 404 stops the move as
before, and so does such a thumbnail when the batch has time left.

**Audited** as `catalogue.move.start`, `catalogue.move.done` and
`catalogue.move.failed`, with the move's id and both batches. The log lines,
`[CatalogueMove]`, shorten batch ids. Once the page says the move is done, the
previous batch is released in the manager's Catalogue node card, which is what
lets its node be removed and its batch lapse.

### Where the next index comes from

`feed_writes` is the source of truth for the next index and the base payload.
The network is a cross-check at boot. This rests on one rule: exactly one
backend process writes a given feed key.

The admin does not read the head from Bee and write at `head + 1`, because a
Bee node's feed lookup can lag an update that same node made by tens of
seconds. Two writes close together would then compute the same index, and since
a feed update's chunk address is `f(owner, topic, index)`, the later chunk
would silently replace the earlier one. A lagging head also comes with a stale
payload, so a publish would rebuild the list from a snapshot that misses the
latest unpublish, and bring a deleted stream back onto the catalogue.

So the database leads. It is written in the same step as the feed, under the
mutex, by the process holding the key. `feed_writes` carries `feed_owner`,
`feed_topic` and `reference`, with a unique index on
`(feed_owner, feed_topic, feed_index)`, so a repeat of an index fails loudly
instead of overwriting a chunk. The gateway's `readLatest()` is used for two
things only:

- **Fallback.** A feed with no recorded write (a fresh install) takes its
  first base from the network, and says so in the log. From the write after
  that, the database leads.
- **Boot check.** Startup compares the network head against the last recorded
  write. Behind is normal (the node lagging itself) and is an info line. Ahead
  is a WARN (another writer under this key, or the wrong database), and the
  network head and its payload are adopted as the base by recording them, so
  the next write goes _after_ what is out there rather than over it. Bee being
  unreachable here is a warning, not a failed boot. The head is read through
  the catalogue node. An admin that starts before the manager designated a
  batch has none, so the check is skipped with a warning and runs once, as
  soon as a push stores a designation (`src/domain/feedBootCheck.ts`).

Boot also dry-runs the reconcile diff and WARNs with the topics of any
catalogue entry that has no stream row behind it.

### POST /api/feed/reconcile

The repair path for exactly that: an entry no request can name, because
`unpublish` needs a row and topics are server-minted. Session auth, no body.
Under the publish mutex it takes the authoritative base and rewrites the list
from the database ("ours" being every entry whose owner is the brand key's,
any stage's the admin holds, retired stages included, since their streams and
old entries still name them, or any row's on the catalogue, which keeps a
stream published under a stage's earlier key). It drops entries of ours whose topic has no row in
`published`/`live`/`vod`, rebuilds entries that no longer match their row,
appends published rows that are missing, and copies everything written by
anyone else through untouched. It writes only if something changed, so running
it on a clean catalogue costs no index and no stamp. The answer is
`FeedReconcileResult`: the index written (or `null`), and the topics
`removed` / `added` / `updated`. Each stream whose entry it rewrote or added
takes that index as its `publishedFeedIndex`, which is always the index the
stream's own entry was last written at: by its publish, a republish, a state or
rendition report, or a reconcile. A write for another stream copies the entry
and leaves it, and a reconcile leaves `publishedAt` alone.

### Thumbnails on the catalogue

A stored `thumbnail_ref` is reused only when `thumbnail_batch_id` (migration
`014`) says it was uploaded under the batch the write goes with, and the
gateway still holds it. Otherwise the same bytes are uploaded again under that
batch, which comes to the same reference, and the batch is recorded. An image
only an older batch holds would lapse with it. The gateway is asked whether it
still holds that reference, and only then is it carried onto the feed. A reference the gateway does not have is re-uploaded and the new one
persisted, with a warning naming the stream and the stale reference. This is
what makes the `fake`/`bee` switch safe: `fake` mints references that exist
nowhere, and without the check a stream published under `fake` would keep
advertising one after the switch, giving every viewer a 404. The same applies
when the catalogue stamp names a node that never saw the chunks. A gateway that
cannot answer (node unreachable, timeout, an unexpected status) fails the
publish with `502 publish_failed` instead of re-uploading: "unreachable" is not
"missing", and guessing would spend a stamp on every hiccup. A check that
times out (`REFERENCE_CHECK_TIMEOUT_MS`, 30 seconds, since a missing reference
makes Bee search the network first) is treated as missing and the image is
re-uploaded, which is content-addressed and so costs no new chunks. A node that
cannot be reached at all fails the publish with `publish_failed`.

### Interrupted publishes

A restart that interrupts a publish leaves the row claimed. Boot repairs it
(`resetOrphanedPublishing`), sending a first-time publish back to `draft` and
an interrupted republish back to `published`, since that one's entry is still
on the feed and only an unpublish may remove it. Publishing also refuses with
`409 feed_owner_mismatch` a draft that holds a recording whose stage now signs
as another key, as above. Unpublishing is always allowed, by the owner stored
on the row.

**Never give `FEED_PRIVATE_KEY` to an uploader.** An uploader that holds the
catalogue's key writes the catalogue itself, from a next index it keeps in
memory, and two writers at one index fork the feed. The uploader reports into
this API instead (`POST /streams/:id/state` and `/renditions`).

## The internal API

`/api/internal` is what the stack's uploader and the manager call, and nothing
else. The paths below are relative to it. It is authenticated by `Authorization: Bearer <token>`, never by
a session cookie, and it is mounted before the console's routes on a path of
its own, so the two authentications cover disjoint surfaces. Each route names
the token it takes (`src/api/routes/internal.ts`). A wrong or missing token is
`401 unauthenticated`, the same answer the console's routes give. The manager's
four stage routes are described in
[The manager's stage routes](#the-managers-stage-routes) below, and
`GET /registrar`, the manager's proof of its token, answers `204` and nothing
else.

| Method | Path                              | Token     | Answer                                                                                                           |
| ------ | --------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------- |
| GET    | `/streams/by-ingest/:app/:stream` | uploader  | `IngestLookupResponse`: id, topic, owner, mediaType, title, status and the `publishKey` the encoder must present |
| POST   | `/streams/:id/state`              | uploader  | `StreamStateReport` in, `PublishResult` out (200)                                                                |
| POST   | `/streams/:id/renditions`         | uploader  | `RenditionReport` in, `RenditionReportResponse` out (200), one rung of an ABR ladder                             |
| GET    | `/stages/self`                    | uploader  | `stageSelfAnswerSchema`, `{ stageId, owner }`: the stage the caller's token is on, and the owner it signs as     |
| PUT    | `/stages/:stageId`                | registrar | the manager: a stage record in, `{ stored }` out                                                                 |
| DELETE | `/stages/:stageId`                | registrar | the manager: retires the stage, `{ retired }` out                                                                |
| PUT    | `/catalogue-stamp`                | registrar | the manager: the catalogue stamp record in, `{ stored }` out                                                     |
| DELETE | `/catalogue-stamp`                | registrar | the manager: clears the catalogue stamp, `{ cleared }` out                                                       |
| GET    | `/registrar`                      | registrar | the manager's Test connection on its link: `204`, no body                                                        |

**A test stream on these routes.** The lookup and both reports ask one rule, `isOpenToUploader` in
`src/domain/streamState.ts`: a stream that is published, live or recorded, and a test stream in every status it has,
a draft included. A test stream's state and rendition reports are stored in the catalogue's serialised step and write
nothing to the catalogue: their answers carry `written: false`, `feed.entryCount` 0, and as `feed.index` the stream's
order number, `report_order`, which the statement that stores each report raises by one. The uploader orders the
answers to a ladder's reports by it. Their audit rows carry `test: true` and `written: false`.

**The two tokens.** The manager's routes take the registrar token,
`INTERNAL_API_TOKEN`, and nothing else: a stage's own uploader token is `401`
there. The uploader's routes take a stage's own token alone
(`src/api/middleware/requireUploaderToken.ts`). The manager generates a token
for every deployment that runs an uploader and pushes its sha256 on the stage
record, with `adminToken.kind: 'own'`. Any token it did not generate is
`shared`. The token is 64 hex characters, and a bearer of any other shape is
`401` without a query. The admin hashes the presented token and looks it up
among the stages it holds (migration 012): the one active stage whose record
names that hash as its own is the caller. A retired stage's token is `401`, and
so is a token that is no stage's own, a hash a `shared` record carries
included. A token that is the own token of several active stages is `401` too,
since it cannot say which stage calls, with a warning in the log naming the
stages.

**The registrar token on an uploader's route** is `401 unauthenticated`, like
any other token that is not a stage's own, on the lookup, both reports and
`GET /stages/self`, and nothing is written for it. A stage whose uploader
presents it, or any other `shared` token, is refused until its token is rotated
in the manager (Rotate the uploader's admin token) and the stage redeployed,
and the Stages page says so.

Neither token nor its hash is logged at any level, audited or answered.

**A stage's token is answered only about its stage's streams.** The lookup,
the state report and the rendition report treat a stream on another stage, and
a stream with no stage, as one that does not exist:
the same `404 stream_not_found`, answered before anything is written, so no
status moves, no rung is stored, no feed is written and no audit row is added.
A stream with no stage is reached by no uploader: unpublish it, give it a
stage and publish it again before its next broadcast.

**`GET /stages/self`** answers a stage's own token with the stage's id and
the owner the manager pushed for it, which the uploader compares with the
address it signs as. Any other token is `401`.

**`GET /registrar`** answers the registrar token `204` with no body, and any
other `401`. It does nothing: the manager's Test connection on its admin link
proves its stored token with it, since the uploader's routes refuse that token.

A path or a method no route names is `401` without a token either door takes,
and `404` with one.

**The lookup** resolves the ingest stream id `<mediaType>/<topic>` to a stream.
Both halves must match, and only `published`, `live` and `vod` resolve: a
`draft` has been announced to nobody, and a `publishing` row has a feed write
in flight that may still fail back to `draft`. Every refusal is the same
`404 stream_not_found`, so a token holder probing ingest addresses learns
nothing from the difference. A malformed app or topic is `400`.

**The state report** is `{state:'live'}` or `{state:'vod', index, duration}`,
both numbers required with `vod`, refused with `live`. `live` sets `status`,
stamps `live_since` (kept as it is when the stream is already live, because the
uploader retries) and clears `ended_at`. `vod` sets `status`, `manifest_index`,
`duration_seconds` and `ended_at`. Allowed: `published → live`, `live → live`,
`live → vod`, `vod → vod`, `published → vod` for a broadcast that ended before
its `live` report ever got through, and `vod → live` for a broadcast that goes
live again within the restart window. Once the window has run out, the stream's
key has changed, so the uploader refuses the old one at its next connect and no
report comes ([Finalizing a stream](#finalizing-a-stream)). A `live` report that
starts a broadcast also clears `finished_at`, so a stream that comes back on its
new key starts a new window at its next end. Only a retried `live → live` keeps
it, and `vod` never touches it. Every feed of a declared stream outlives the sessions written to
it, so a reconnected encoder continues them above the previous head. That
`live` therefore clears `manifest_index` and `duration_seconds` on the row and
on every rung in the same statement, and the entry lists the latest recording
once the next `vod` arrives. Anything else is
`409 invalid_state_transition` with `from` and `to`. The rule is enforced twice:
once to answer the 409 and once as the `WHERE status = ANY(...)` of the UPDATE
itself, so two reports racing cannot both win.

Each accepted report then rewrites the catalogue entry through the same
single-writer publish path, with `state` set accordingly and `index` /
`duration` on a `vod` entry. The state is persisted first and the feed
written second, because a feed write can fail for reasons that have
nothing to do with this stream, and the uploader retries. A failure answers
`502 publish_failed` with `publish_error` recorded and the state intact, so the
retry has only the write left to do.

**The rendition report** is how an ABR ladder reaches the catalogue. With
`ABR_ENABLED` the uploader publishes a master playlist plus one feed per rung.
When it takes its streams from this admin the master's topic is the stream's
declared topic, and since the uploader then writes no catalogue of its own, the
ladder's merge state lives here. Each rung POSTs its own
`Rendition` (`name`, `width`, `height`, `topic`, `bandwidth`, `avgBandwidth`,
plus `index` and `duration`, both or neither, once it finalizes) and gets
back the merged ladder, ascending by height, with `ladder { finished,
flippedToFinished, duration }`.

The merge keeps one record per `(stream, name)`. The incoming report replaces
the stored one, except that a rung which already reported an `index` keeps its
`index` and `duration` when the incoming report has none and arrives on the
same `topic`, taking only geometry and bandwidths from it. A rung's topic is
derived from the stream's declared topic and the rung name, so every report for
a rung arrives on the feed that rung's recordings already sit on, and an
indexless one is that rung delivering again, recovered from a crash, or a new
session above the previous head. Either way the recording it finished last
stays addressable until that rung's next final report replaces it, which is
what keeps the master playlist a viewer seeks with on the entry. The rule is
the one the uploader's `StreamCatalog.keepingWhatFinished` keeps.
The topic test is true for every rung of a well-formed ladder, and a report
naming some other feed is taken as it arrived. Un-finishing a ladder is the
`live` state report's job, not the merge's.

**A rendition report never moves the status.** It stores the rung and rewrites
the entry, adding `renditions` and `group` (= the stream's topic) whenever the
stream has at least one rung. An entry for a single-rendition stream carries
neither. `live` and `vod` come from the state route, and `vod.index` for a ladder is the _master's_ feed index, not a
rung's. The rung indexes ride inside `renditions`. `flippedToFinished` is what
tells the uploader to send that one `vod`. The ladder, `finished` and
`flippedToFinished` in the answer are all read from the catalogue write itself,
under the publish mutex (the ladder the write put on the entry, judged against
the one the entry carried before), so two reports that overlap answer in the
order their entries landed and only one of them flips. Refused with
`409 invalid_state` for `draft` (nothing has been announced) and `publishing`
(a feed write is in flight). The row is stored before the feed is written, like
a state report, so a failed write is `502 publish_failed` and the retry has
only the write left to do, since the merge is idempotent.

Migration 004 adds `stream_renditions`, one row per `(stream_id, name)`. An
unpublish keeps a stream's rungs with the rest of its recording, and deleting
the stream takes them with it through the foreign key.

### What that changes for the console

- A stream that is `live` or `vod` is still editable (title, description, tags,
  links and thumbnail), and `GET /streams/:id/ingest` still answers, so an encoder
  that dropped can reconnect within the restart window
  ([Finalizing a stream](#finalizing-a-stream)). The media type stays refused with
  `409 media_type_locked`, and the schedule joins it with `409 stream_locked`:
  it is a promise viewers have already read off the entry.
- `POST /streams/:id/publish` on a live or recorded stream republishes it _as
  it is_ (the entry keeps its state and its index and duration) rather than
  claiming the row into `publishing` and returning it as `published`, which
  would quietly tell every viewer the broadcast had stopped. One whose entry
  the catalogue already carries writes nothing, as for a published stream
  ([Publishing](#publishing)).
- Every stream the API returns carries `hasUnpublishedEdits`, which drives the
  console's "Edited since it was published" notice. It is true while the
  console holds an edit the catalogue entry does not carry. `updatedAt` cannot
  say that, because the uploader's reports move it too. Two columns say it:
  `content_edited_at`, moved
  only by an edit that changes something the entry carries, and
  `entry_content_edited_at`, the edit the entry was last rebuilt from, written
  by a publish, a republish, a state or rendition report and a reconcile.
- `POST /streams/:id/unpublish` and `DELETE /streams/:id` on a live stream are
  `409 stream_live` ("Stop the broadcast first."): nothing here can stop the
  encoder that is still pushing to it. On a recording both work as they do on a
  published stream, and the unpublish keeps everything the uploader reported:
  where the recording is, how long it runs, when it was live and the ABR
  ladder. `POST /streams/:id/publish` on a draft that holds a recording lists
  it as that recording again (`vod`), never as a stream that has not started.

### The manager's stage routes

The manager pushes every stage it runs for the brand into the admin, and the
brand's catalogue stamp (`docs/architecture/stages.md` at the repository root
is the design, `packages/contracts/src/stage.ts` the records). It calls with
the registrar token, which is `INTERNAL_API_TOKEN`, the one the manager's admin
link stores. A stage's own uploader token is refused here. The console's Stages page lists the records, and the stream form
and the OBS panel read them ([A stream's stage](#a-streams-stage)), and the
catalogue is written through the catalogue stamp
([Where the catalogue is written](#where-the-catalogue-is-written)).

Every moment these routes order things by is the manager's: a record's
`observedAt`, and the `observedAt` a `DELETE` carries, the moment the manager
saw the deployment or the designation gone. The admin's clock only records
when something arrived, so the two hosts' clocks never need to agree.

- **`PUT /stages/:stageId`** takes a `stageRecordSchema` record and answers
  `{ stored }`. The path id must be the record's `stageId` (either case), or
  it is `400`. A record observed before the stored one is kept out and answers
  `{ stored: false }`. One observed at the same moment is a repeat and stores.
  The manager pushes every 30 seconds per stage, so this is mostly repeats.
  The last manager to push a stage wins: `managerId` is taken from each stored
  record, so a manager reinstalled with a new id takes its stages back, and
  the move is audited as a `stage.change`.
- **`DELETE /stages/:stageId`** takes `stageRetireRequestSchema`,
  `{ observedAt }` (`400` without it), retires the stage as of that moment and
  answers `{ retired }` (`stageRetireAnswerSchema`). The row is never deleted:
  streams and old catalogue entries name its owner. A later `PUT` brings the
  stage back only when its record was observed after the retirement's moment,
  and otherwise stores it and leaves the stage retired, so a push already on
  its way when the deployment was deleted does not undo the delete. The answer
  is `true` only when this call retired an active stage, and `false` when:
  - the stage was retired already (the later of the two moments is kept).
  - the admin holds a record observed after the retirement's moment, so the
    manager has seen the deployment since and the retirement is not taken.
  - the admin never stored the stage. The retirement is still kept, in
    `stage_retirements`, and a `PUT` for that id is stored only when its
    record was observed after it, so a first push that arrives late does not
    register a deployment that is gone.
- **`PUT /catalogue-stamp`** takes a `catalogueStampRecordSchema` record and
  answers `{ stored }`, with the same ordering rule. A record stored also gives
  every archived copy on each archive stamp it lists that stamp's end, in the
  same statement ([List only archived qualities](#list-only-archived-qualities)).
- **`DELETE /catalogue-stamp`** takes `catalogueStampClearRequestSchema`,
  `{ observedAt }`, and answers `{ cleared }`
  (`catalogueStampClearAnswerSchema`) under the same rules as a retirement:
  the row stays, a later `PUT` sets the stamp again only when observed after
  the clear, and a clear that arrives before any record is kept on the row, so
  a late first record does not set a stamp that is gone.

A body the contract refuses is `400 validation_error` with the reasons, never
the values it refused. The SRT passphrase and the sha256 of the uploader's
token are kept in columns of their own (migration 009) that no list selects,
and neither is logged, audited or answered to anyone. The console reads the
records back behind the session:

| Method | Path                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/stages`          | `StageListResponse`: every stage, retired ones last, with `supported` (the engine is SRS), its status, owner, ingest host and ports, `hasSrtPassphrase`, rung stamp and chequebook readings, uploader, readiness, `adminTokenKind` (`own`, `shared`, or `null` when the manager pushed no token) and when it was observed. Each rung stamp carries `remainingSeconds` and `expiredByClock`, aged at request time from the stage's `observedAt`                                                        |
| GET    | `/api/catalogue-stamp` | `CatalogueStampResponse`: `catalogueStamp`, the designated batch's node name, batch id, immutable, depth, state, time to live and fill, or null. `catalogueWrite`, the batch the catalogue is written with, the refusal and a waiting move, and `catalogueMove`, the move of the history ([Moving the catalogue](#moving-the-catalogue-to-another-batch)). Both batch readings carry `remainingSeconds` and `expiredByClock`, aged at request time from their `observedAt`. Never the Bee API address |

`POST /api/catalogue-stamp/move`, behind the session and the same-site check,
takes `{ targetBatchId }` and starts the move, or retries a failed one, and
answers `202` with the move's status. `409 catalogue_move_refused`, with
`problem` and the sentence, when it cannot start.

To register a stage by hand in local development, with `INTERNAL_API_TOKEN`
exported from your `.env` and example values:

```bash
curl -sS -X PUT http://127.0.0.1:9877/api/internal/stages/5f0c2a8e-1b2c-4d3e-8f40-0a1b2c3d4e5f \
  -H "Authorization: Bearer $INTERNAL_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "schemaVersion": 1,
    "stageId": "5f0c2a8e-1b2c-4d3e-8f40-0a1b2c3d4e5f",
    "managerId": "0d9e8f7a-6b5c-4d3e-9f21-a0b1c2d3e4f5",
    "name": "Main stage",
    "kind": "abr-uploader",
    "engine": "srs",
    "stackVersion": null,
    "status": "running",
    "observedAt": "2030-01-01T10:00:00.000Z",
    "ingest": { "host": "ingest.example.org", "srtPort": 10061, "rtmpPort": 10062, "rtmpPublic": true, "srtPassphrase": null },
    "owner": "0x3f1a9c2b4d5e6f708192a3b4c5d6e7f809a1b2c3",
    "rungs": [],
    "uploader": null,
    "readiness": { "tone": "unknown", "reasons": ["registered by hand"] },
    "adminToken": null
  }'
# {"stored":true}

curl -sS -X DELETE http://127.0.0.1:9877/api/internal/stages/5f0c2a8e-1b2c-4d3e-8f40-0a1b2c3d4e5f \
  -H "Authorization: Bearer $INTERNAL_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{ "observedAt": "2030-01-01T10:05:00.000Z" }'
# {"retired":true}
```

**A stage on a token the manager did not generate reports nothing** until its
token is rotated in the manager and the stage is redeployed. A published stream
with no stage takes no broadcast until it is unpublished, given a stage and
published again.

**Every push writes an access log line.** The `[HTTP]` line is at info for each
of the manager's pushes, every 30 seconds per stage, although the stage service
logs an unchanged push at debug.

## Finalizing a stream

The uploader accepts a stream that is already `vod`, so a broadcaster who
dropped for longer than the uploader waits can come back. That holds for the
**restart window** after a stream ends, `STREAM_RESTART_WINDOW_MINUTES`, 30
unless set. Then the admin changes the stream's key itself, so an old encoder
profile pressed later is refused at its next connect and nothing reaches
Swarm. **Finalize** does the same at once, on an operator's word. Migration 022
adds the column behind both, `streams.finished_at`, with a partial index on
`ended_at` for the streams still in their window.

**`POST /api/streams/:id/finish`**, Finalize on the stream page, is behind the
same gate as `POST /api/streams/:id/ingest/rotate-key`: whoever may rotate a
key may finalize a stream. The route, the error codes and the audit names keep
the word "finish". On a stream that has ended (`vod`) and is not finalized yet
it changes the key, stamps `publish_key_rotated_at` and `finished_at`, all in
one conditional statement, and answers `200` with
`StreamFinishAnswer { stream, ingest }`, the stream as it now stands and its
ingest details with the new key, so the page shows the new SRT line without a
second read. It closes the window early. It is never accepted on a live
stream: nothing here stops an encoder, so the broadcast is stopped first, as
for Unpublish and Delete. The refusals:

- `404 stream_not_found` for no such stream;
- `409 stream_live`, "Stop the broadcast first.", for a live stream;
- `409 stream_not_started`, "Only an ended stream can be finalized.", for a
  draft, published or publishing stream. A draft that holds a recording did go
  live once, but it was unpublished and is no longer ended;
- `409 stream_finished`, "This stream is already finalized: its key has
  changed."

They are told apart by reading the row again after the statement matched
nothing, as a state report does.

**The fields.** Every stream the API returns carries `finishedAt`, when it was
finalized, or null, and `restartUntil`: `ended_at` plus the window, only while
the stream is `vod` and not finalized, and null otherwise. A time already past
means the same as null; the next sweep finalizes the stream. The API works it
out, so the page never needs the setting.

**`finished_at`** is set by Finalize, on a `vod` stream, and by the sweep. It
is cleared by a `live` report that starts a broadcast, from `vod` or from any
other status, which on a finalized stream it can do only on the new key: a
stream that goes live again on purpose starts a new window at its next end,
and so does a finalized recording that a reset at boot put back to
`published`. Only a retried `live → live` keeps it, so a live stream an
earlier release finalized while it was live keeps its mark through the
uploader's retries, and a `vod` report never touches it.

**The sweep** finalizes every `vod` stream whose window has run out:
`ended_at` at most the window ago on the database's clock, since the database
wrote `ended_at`, and a `vod` with no `ended_at` counts as ended long ago. It
runs at boot, after the migrations and before the API listens, then every 60
seconds, and once more in the tail of every `vod` report, so a window of 0
finalizes a stream as soon as it ends. Its first run after the deploy that
brings migration 022 finalizes every older recording. Each stream is one
conditional statement, so a second admin process, a retry or a race changes
no key twice. A run that fails is logged and left to the next one: it never
stops the start, and the tail never delays or fails the uploader's answer.

**The setting.** `STREAM_RESTART_WINDOW_MINUTES` is a whole number of minutes
from 0 to 10080, a week. Unset or empty, it is 30. Anything else stops the
start with a sentence that names it. A host that wants 30 sets nothing.

**Audit and log.** Finalize writes `stream.finish`, naming the operator, and
the sweep `stream.finish.window`, with the actor `system` and the reason
`restart window`, one row per stream whose key it changed. Each also logs a
`[Finish]` line: `[Finish] alice finished "Opening keynote" (topic …): its key
changed`, or `the restart window of … ran out`, and the sweep a count of the
streams it changed. Neither key reaches a log line or an audit row.

**A broadcast that connects in the window's last seconds can lose its key.** The uploader
checks the key when an encoder connects, while the window runs on the clock. An encoder that
connects just before the window runs out goes live on the old key, and the sweep can change the
key a moment later. The broadcast carries on, since nothing here stops an encoder, but a
reconnect is refused until the operator copies the new SRT line into the encoder. This is
accepted in this version.

**Nothing polls.** A state report is the only thing that moves a stream to
`live` or `vod`. An uploader that stops without reporting leaves the stream live
on the catalogue, and the console cannot end it: unpublish and delete refuse a
live stream.

## Funding

The Funding page sends xDAI and xBZZ from the brand wallet to the wallets of
the brand's nodes, tops up and dilutes the batches the nodes upload with, and
brings the nodes' chequebooks to a target, through the infra manager's funding
API ([docs/architecture/funding.md](../../../docs/architecture/funding.md)).
The admin signs each transfer and the manager sends it, so the admin needs no
chain connection of its own and the wallet's key never leaves it. A stamp or
chequebook operation the admin signs nothing for: the manager asks the node,
which pays from its own wallet ([Stamp operations](#stamp-operations),
[Chequebook operations](#chequebook-operations)).

### The brand wallet

- **Created once.** The first start with `BRAND_WALLET_SECRET` set creates the
  wallet: a new key from viem's `generatePrivateKey`, stored in `brand_wallet`
  (migration `015`) encrypted with AES-256-GCM under the secret, with a random
  12-byte IV and GCM's 16-byte tag. The address is stored in clear, in lower
  case, for the page to show. The creation is logged, and every start logs the
  address (`[Boot] brand wallet: 0x…`).
- **Opened at every start.** A start decrypts the key once, checks it is the
  key of the stored address, drops it and keeps the address alone. A secret
  that does not open it, or a row changed outside the admin, stops the start
  with a sentence that carries neither the key nor the secret. Keep the secret
  with the env file: a wallet created under one secret opens under no other.
  The admin cannot yet change the secret of an existing wallet. To replace a
  secret that leaked, or a placeholder that a test install kept:
  1. Export the key with `wallet:export` and store it.
  2. Import the exported key into a wallet app and check that the address it
     shows is the Funding page's. Once the row is gone, that key is the only
     way to the funds.
  3. Delete the row of `brand_wallet` and start the API with the new secret,
     which makes a new wallet.
  4. Send the funds to the new wallet from the wallet app.
- **Decrypted only to sign.** `signTransaction` reads the row, decrypts the key
  for that one signature, an EIP-1559 transaction serialized as
  `eth_sendRawTransaction` takes it, and drops it when it returns. It refuses
  a transaction that is not one before it reads the key. Nothing holds the key
  between calls, and neither the key nor the secret is logged, answered or put
  in an error.
- **Without the secret** there is no wallet: nothing is created, and a wallet
  already stored is left as it is, not shown, and named in a warning at boot.
  Nor can funding be set up: the API refuses to start with
  `MANAGER_API_URL` and no secret.

`src/domain/funding/BrandWallet.ts` is the module. The funding service uses
`BrandWallet.start`, which `src/index.ts` calls right after the migrations,
and the wallet's `address()` and `signTransaction()`.

### The backup at handover

The brand's backup of the wallet is its private key. At handover it is printed
once and handed to the brand, who can then move the funds from any wallet app,
without this admin. It is also the way back to the funds should the secret be
lost, since the wallet opens under no other.

```bash
pnpm wallet:export --i-understand
docker compose exec -T api node dist/cli.js wallet:export --i-understand
```

The command refuses without `--i-understand`, since anyone who holds the key
can move everything the wallet holds. It needs `BRAND_WALLET_SECRET` and the
database, as the API does, and changes neither. The key goes to standard
output alone, one line, so it can be piped straight into a password manager,
and the warning and the wallet's address go to standard error. Nothing is logged,
and a wallet that cannot be opened prints nothing. The command for a server
deployment is in [deploy/README.md](../deploy/README.md).

### The manager's address and token

`MANAGER_API_URL` and `MANAGER_API_TOKEN` come together or not at all.
With neither, funding is not set up. With them, `BRAND_WALLET_SECRET` is
required as well, since funding signs every transfer with the brand wallet:
the API refuses to start with the address and no secret. Every request
carries the token, so the address is https, or plain http only to this
host: a loopback address (`127.0.0.0/8`, `[::1]`, `localhost`),
`host.docker.internal`, which the deploy compose file maps to the host for
the api, or a Docker service name with no dot, such as `manager`. The address
is judged by its text alone, with nothing resolved, so plain http to a name with no dot is
taken as a Docker service on this host. The container's DNS search domains
could still resolve such a name to another host, so give the https address of
any manager that is not on this host. Plain http anywhere else, a user
name or password, or a `?` or `#` part stops the
start. The token is the manager's API token, its `MANAGER_API_TOKEN`: 32
characters or more, printable ASCII with no space, since it travels in a
header. An env file that still names it `MANAGER_FUNDING_TOKEN`, its former
name, is read the same while `MANAGER_API_TOKEN` is unset
(`managerApiTokenFrom` of the contracts), a refusal names the key it was read
under, and the boot log says to rename it. The address is read the same way:
as `MANAGER_FUNDING_URL`, its former name, while `MANAGER_API_URL` is unset
(`managerApiUrlFrom`), a refusal names the key it was read under, and the boot
log says to rename it.

### The client of the manager's funding API

`src/domain/funding/ManagerFundingClient.ts` calls the manager's funding API
(`packages/contracts/src/funding.ts`), typed and parsed by the contract:
`inventory()`, `account(address)`, `relay(transfer)` and `status(requestId)`,
which the funding service uses, `stampOperation(operation)` and
`stampOperationStatus(requestId)`, which the stamp service uses
([Stamp operations](#stamp-operations)), and `chequebookOperation(operation)`
and `chequebookOperationStatus(requestId)`, which the chequebook service uses
([Chequebook operations](#chequebook-operations)). `batchPurchase(purchase)`,
`batchPurchaseStatus(requestId)`, `batchPurchaseRestart(requestId, stageId)`,
`batchPurchaseCheck(requestId)` and `batchPurchaseRelease(requestId)` are the
batch purchase routes, which the purchase service uses
([Buying a new batch](#buying-a-new-batch)), and the archive for an archive
stamp, as a purchase of purpose `archive` ([Buying a stamp](#buying-a-stamp)).
A purchase and a restart have the stamp operations' deadline.

- Every request carries `Authorization: Bearer <MANAGER_API_TOKEN>`, to the
  manager's address alone: the client holds the address to the rule above as
  well, and follows no redirect. It logs nothing, and no error carries the
  token.
- Each call has a deadline, 10 seconds by default, which covers the answer
  read whole, and reads at most 2 MiB of it. A stamp operation has a deadline
  of its own, 200 seconds by default (`MANAGER_FUNDING_STAMP_TIMEOUT_MS`): the
  manager answers it once the node has, and a node answers a top-up once its
  approval and its top-up are mined, a dilution once it is mined. The manager
  gives a node 180 seconds for such a call. A chequebook operation has a
  deadline of its own, 240 seconds by default
  (`MANAGER_FUNDING_CHEQUEBOOK_TIMEOUT_MS`), the one the manager's edge gives
  `/api/admin-funding`: the manager answers it once it has reached the node,
  prepared the move, journalled it and had the node's answer, in seconds as a
  rule and about 225 seconds at worst. Either operation's status read keeps
  the 10 seconds, over the 5 the manager waits at most on its own check of a
  chequebook operation.
- Every answer is parsed by the contract's schema, so a field the contract
  does not name is dropped, and an answer that does not parse is an error,
  never a crash. A relay sends the contract's fields of the transfer and
  nothing else, a stamp operation the contract's fields of its kind: an
  amount per chunk for a top-up, a new depth for a dilution, and a chequebook
  operation its request id, node, direction and amount, and nothing that
  could name where a withdrawal goes.
- Every failure is a `ManagerFundingError` with a `code` and a `status`. When
  the manager refused, the code is the contract's (`funding_off`,
  `unauthorized`, `unknown_node`, `bad_transaction`, `chain_unreachable`,
  `conflict`, `unknown_request`, `stamp_refused`, `node_unreachable`,
  `chequebook_refused`), with
  the status it answered and its sentence. Otherwise it is `unreachable` or
  `timeout`, with no status,
  `not_json`, or `bad_answer`: JSON that is not the route's answer, an error
  without one of the contract's codes (the manager's 503
  `chequebook_journal_unavailable` among them), an answer over the limit, or a
  redirect. After a relay, `unreachable` and `timeout` leave it unknown whether
  the manager took the transfer. Relayed again under the same request id, it
  answers its state, and the manager never sends it twice. A status read that
  answers `unknown_request` (404) says the manager journalled no transfer under
  the id: the relay never reached it, so relaying again under the same request
  id is safe, while `unknown_node` refuses the node. A stamp or chequebook
  operation's status read answers `unknown_request` in the same way, when the
  manager journalled no such operation under the id.

### Funding transfers

The funding service reads the nodes, the wallet's balances, nonce and fees and
every transfer's state from the manager through the client above, and signs
with the brand wallet. `src/index.ts` builds it with the wallet it started and
with the client, or with none while `MANAGER_API_URL` is unset.
`src/domain/funding/FundingService.ts` is the service, and
`src/api/routes/funding.ts` its routes, behind the session. The writes are
behind the same-site check as well. The answers are the types of
`web2-admin-common`'s `funding.ts`.

| Method | Path                                 | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/funding`                       | `FundingView`: `configured` (false while the manager funding settings are unset, and then the manager is not asked), the brand wallet's address and balances or null while there is none, `chainId` 100, every stage's nodes and the catalogue node, each with `pin` and `pinnedAddress` (below) and the `batch` the manager uses for its uploads as the manager read it (null for a gateway and a node with no batch, and left out altogether from a manager that reads none, so the page can say so. Every reading of it null, with `readError`, when the node could not be read about it) and its `chequebook` as the manager read it (null for a node that answered it has none, left out altogether from a manager that reads none, and every reading of it null, with `readError`, when the node could not be read about it), `postage`, what postage costs now as the manager read it from a node (the price per chunk per block in PLUR, the block time and the contract's floor in blocks, or null when no node answered), `observedAt`, and `openBulkId`, the latest send that still has an item holding up a new one (`queued`, `submitted`, or `unknown` within the manager's 30 minutes), or null, so the page resumes it after a reload or in another tab, `openStampBulkId`, the same for stamp bulks ([Stamp operations](#stamp-operations)), and `openChequebookBulkId`, the same for chequebook bulks ([Chequebook operations](#chequebook-operations)). It first refreshes the latest sends with an item still asked about, three at most ([Settling](#settling)), and the latest stamp and chequebook bulks likewise. When the manager cannot be read, `managerError` says why in a sentence of the admin's own, never the manager's address or token, and the balances, the nodes, `postage` and `observedAt` are empty |
| POST   | `/api/funding/pins`                  | `{ password, nodeIds }` in: pins the address each node answers now, read from the manager's inventory, and answers `{ pinned }`. A node the inventory does not hold is `409 funding_refused`, `problem: "node"`. A node whose address could not be read is `400 validation_error` with the sentence, since there is no address to pin. Either way nothing is pinned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/api/funding/transfers`             | `{ password, items: [{ nodeId, kind, amount }] }` in, `202` with `{ bulkId, items }` out: each item's `requestId`, `nodeId`, `kind`, `amount`, `state`, `txHash`, `blockNumber` (null until it is mined), `error`, and the flags `settled` (it no longer holds up a new send) and `watched` (it is still asked about) ([Settling](#settling)). The refusals below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| GET    | `/api/funding/transfers?bulkId=<id>` | `{ items }` of that send, as above, each refreshed from the manager first ([Settling](#settling)). `400` without a UUID, `404 bulk_not_found` for a send the admin never journalled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

A node's `pin` is `pinned` when its pin is the address it answers now, `new`
when it has none, and `changed` when it answers another. A node whose wallet
could not be read keeps the state its pin gives it, `pinned` or `new`, never
`changed`, and its `readError` says why. It takes no send until it is read.

Both writes ask for the operator's password again, checked exactly as a
password change checks the current one (`AuthService.confirmPassword`), behind
the same limiter and on the same counts, the account's sign-in count at the
request's address and the user's confirmation count from every address
(`confirmationKey`): `401 invalid_credentials` when it is wrong,
`429 too_many_attempts` with `Retry-After` and `retryAfterSeconds` once locked
out. A guess spent on a send is a guess less for the password change, wherever
it is made, and for signing in from that address. A sign-in lockout from
another address, or the one from every address together, does not refuse them.

A send's body is checked first, `400 validation_error`: at least one item and
at most 200, a node id as the contract takes it, `kind` `xdai` or `xbzz`, and
an amount that is a string of base units (wei, PLUR) above 0 and at most
2^256 - 1. Then it is refused, in this order, nothing signed:

1. a wrong password: `401` or `429`, as above.
2. a node named twice for one kind: `400 validation_error` with the sentence.
3. funding not set up (no manager settings or no brand wallet), or a manager
   on another chain than Gnosis Chain: `409 funding_refused`, `problem`
   `not_set_up` or `chain`.
4. a node not in the manager's inventory, never pinned, answering another
   address than its pin, or whose address could not be read, so it cannot be
   checked against the pin: `409 funding_refused`, `problem: "node"`, with the
   sentence.
5. an item of an earlier send still `queued` or `submitted`, or `unknown`
   within the manager's 30 minutes, after that send was refreshed
   ([Settling](#settling)), or another send being signed at that moment:
   `409 { "error": "conflict" }`.
6. a fee or gas limit over the admin's own ceilings: `409 funding_refused`,
   `problem: "fee"`, with the sentence (below).
7. a wallet that cannot pay for it: the account is read once from the manager,
   and the xDAI sent plus, for every item, its gas limit (`gasNative` for xDAI,
   `gasBzzTransfer` for xBZZ) at `maxFeePerGasWei` must fit the xDAI balance,
   and the xBZZ sent the xBZZ balance. Otherwise `409 funding_refused`,
   `problem: "insufficient_funds"`, with a sentence naming each shortfall in
   xDAI and xBZZ. 409 rather than 422: the balance is a state that changes, as
   the admin's other refusals of a state are 409.

**The admin's ceilings.** The manager suggests the fees and the gas limits,
and holds a transfer to three times its own suggestion, which guards it
against a hostile admin. Only the admin's own ceilings guard the brand wallet
against a hostile or broken manager, so nothing is signed over them
(`FundingService.ts`, `checkCeilings`):

| Ceiling                     | Constant                       | Value                    |
| --------------------------- | ------------------------------ | ------------------------ |
| fee cap, `maxFeePerGas`     | `FUNDING_MAX_FEE_PER_GAS_WEI`  | at most 100 gwei         |
| tip, `maxPriorityFeePerGas` |                                | at most the fee cap      |
| gas of an xDAI transfer     | `FUNDING_GAS_NATIVE`           | exactly 21000            |
| gas of an xBZZ transfer     | `FUNDING_MAX_GAS_BZZ_TRANSFER` | from 1 to at most 100000 |

The gas of a kind is held to its ceiling only when the send carries that kind.

A manager that cannot be read for the inventory or the account is
`502 manager_unavailable` with the admin's own sentence.

**One send at a time.** Checks 5 to 7, the signatures and the journal run
under a Postgres advisory lock taken with `pg_try_advisory_lock` on a
connection of its own and released when they are over: a second send at the
same moment, in this process or another, is refused at once with the same
`409 conflict`, and once the first is journalled its items are `queued`, so
check 5 refuses every later one until none holds it up any more. Check 5
first refreshes the latest sends with an open or watched item, three at most,
and the open ones, three at most, then looks: a send whose page was closed
never holds the wallet for good, and an `unknown` item past its 30 minutes is
asked about before a new send may reuse its nonce, since the manager answers it
`submitted` if the chain's pool holds it after all. A client of the API that
never reads the page gets the same check.

**Signed, journalled, then relayed.** The items are signed in turn, chain id
100, with consecutive nonces from the account's pending one and its fees: an
xDAI item is a plain transfer of the amount to the node's pinned wallet with
`gasNative`. An xBZZ item is a call of the BZZ token the inventory names,
`transfer(wallet, amount)` with no value and `gasBzzTransfer`. Every item is
written to `funding_transfers`, `queued`, with its request id, the send's
bulk id, the signed transaction and its hash, before any is relayed. Then they
are relayed in nonce order, and the manager's answer recorded. A relay the
manager refuses for good (`bad_transaction`, `unknown_node`, `conflict`) fails
its item with the manager's sentence, and the items after it are not relayed
and fail as well, since their nonces would wait behind one never used. Any
other failure (the manager or the chain out of reach, the funding API off, the
token refused, an answer that cannot be read) leaves the item and those after
it `queued`, as journalled: the refresh relays them.

#### Settling

`queued` and `submitted` items are open: they hold up a new send, which would
sign over their nonces, whatever their age. So does an `unknown` item for 30
minutes counted from when the manager answered the relay
(`FUNDING_UNKNOWN_SETTLES_AFTER_MS`,
which mirrors the manager's `FUNDING_UNKNOWN_AFTER_MS` in
`apps/infra-manager/manager/src/domain/funding/FundingChainService.ts` and must
stay equal to it). The manager answers `unknown` in two cases. One is when the answer
of `eth_sendRawTransaction` was lost, and the transaction may well sit in the
chain's pool at its nonce. The other is when it has no receipt and the chain has not
held the transaction for those 30 minutes. In the first case a send let
through at once would read the next pending nonce, both would be mined, and the
node would be paid twice. So a young `unknown` item counts as open until the
manager finds it (`submitted`, then `confirmed` or `failed`) or the 30 minutes
pass. The manager counts its 30 minutes from its own journal row, written when
the relay reaches it, which may be long after the admin journalled the item
(the manager was out of reach, or never received it and it was relayed again).
So the admin counts from `relayed_at`, which it writes from the service's clock
when it records the manager's first answer for an item: to a relay, whatever
the state, the relay again after `unknown_request` included, or, when the
answer of a relay was lost but the manager journalled it, to the status read
that finds it while the item is still `queued`. Written once the answer is
back, it is at or after the manager's own moment, so the admin's window never
ends before the manager's: the safe side. A `submitted` item that the
manager's 30-minute rule later turns `unknown` was answered more than 30
minutes before, so it settles at once. `relayed_at` is null while an item is
`queued`, and on one failed before the manager ever answered for it. The
service never writes an `unknown` item without it, and `created_at` stands in
only as a backstop for a row written otherwise, so that no item holds a send
for good. Every other item is settled for that gate:

- `confirmed`, and `failed` in a block (the transaction reverted): settled for
  good, never asked about again.
- `failed` with no block: the chain's node refused it when the manager sent it.
  The manager still reads such a transfer for a late receipt and for the
  chain's pool, so it is watched: asked about again, turned `submitted`, open
  again, if the chain holds it, and `confirmed` if the receipt comes. Its
  sentence says the chain's node refused it, that the row will say so if it is
  mined anyway, and to check the node's balance before sending to it again.
- `unknown` for longer than the 30 minutes: the manager has no receipt and the
  chain no longer holds it. It is watched, as a young one is. Letting a new
  send past it is safe: the chain does not hold it, so the next send reuses its
  nonce, and at most one of the two can ever be mined.
- `failed` by the admin or the manager before the chain saw it (a refusal at
  the relay, or never sent after one before it failed): settled for good.

`blockNumber` tells the page a failure in a block (final) from one with no
block (watched). Only open and watched items are written to: a late receipt
moves a watched item, and nothing moves one settled for good. The journal's
`watched` column says which items are watched. The check of an item that holds
up a send asks for `state IN ('queued', 'submitted') OR (state = 'unknown' AND
COALESCE(relayed_at, created_at) >= <now - 30 minutes>)`. A partial index cannot hold that cutoff,
since its predicate cannot call `now()`, so migration 016's
`funding_transfers_unsettled_idx` covers every `queued`, `submitted` and
`unknown` row by `COALESCE(relayed_at, created_at)`: the check's predicate
implies the index's, and the rows of those states are few, one open send and
its watched items.

Each item the API answers carries two flags, worked out in one place
(`toFundingTransferItem`) from its state, block, `watched` column and the age
of its relay's answer:

| State                                        | `settled` | `watched` |
| -------------------------------------------- | --------- | --------- |
| `queued`, `submitted`                        | false     | false     |
| `unknown`, relay answered at most 30 min ago | false     | true      |
| `unknown`, older                             | true      | true      |
| `failed` with no block, refused at the relay | true      | true      |
| `confirmed`, `failed` in a block             | true      | false     |
| `failed` before the chain saw it             | true      | false     |

`settled` false holds up a new send. `watched` true says the item is still
asked about and may still change. The page frees Send once every item is
settled, and reads a send on while any item is not settled or is watched.

**The refresh** reads, in nonce order, where each open or watched item of a
send stands on the manager, and records it. An open item the manager never
received (`unknown_request`) is relayed again: the journalled bytes, byte for
byte, under the same request id, never signed again, unless an item before it
failed or was lost, and then it fails as never sent. A watched item is only
read, never relayed again, and a failed one is never sent again: the operator
sends anew. The refresh stops at the first item the manager cannot answer for
and leaves it, and those after it, as they are. It runs:

- for `GET /api/funding/transfers?bulkId=`, on that send.
- for `GET /api/funding`, on the latest sends with an open or watched item (a
  young `unknown` one is both),
  three at most (`FUNDING_REFRESH_LIMIT`). An older watched item is refreshed
  when its send is read by its id.
- for every send, before check 5: on the latest sends with an open or watched
  item, three at most, and on the open sends, three at most.

Overlapping refreshes of one send in the process share one run (a map of the
refresh running per bulk id), so two polls at once relay nothing twice and
write no audit row twice. A `funding.transfer.confirmed` or `.failed` row is
written once, when the item first comes to that state.

The signed transaction is kept for that relay alone: no route answers it, and
nothing logs or audits it.

| Table               | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `funding_transfers` | migration 016: one row per item of a send, by `request_id`, with `bulk_id`, the node's id and label, the address, kind, amount, nonce, the signed transaction, its hash, `state`, `error`, `block_number`, `watched` (only an `unknown` item, or a `failed` one with no block), `relayed_at` (when the manager's answer to its last relay came back, by the service's clock), the operator's id and name, and when. One item of each kind per node and one per nonce in a send |
| `funding_node_pins` | migration 017: one row per pinned node, its address in lower case, when and by whom                                                                                                                                                                                                                                                                                                                                                                                            |

Without `MANAGER_API_URL` and `MANAGER_API_TOKEN` the page answers
`configured: false`, and without `BRAND_WALLET_SECRET` it shows no wallet.
Either way every send is refused as not set up, and a pin needs the manager.

### Stamp operations

The Stamps tab tops up and dilutes the batches the nodes upload with, and
the archive stamps, each named with the `nodeId` of the node that holds it as
the manager's inventory lists it in `archiveBatches`. Each node pays for its own operations from its own wallet: a top-up in xBZZ, and
the gas of either kind in xDAI. The admin signs nothing for them and nothing
leaves the brand wallet, so a stamp request takes the funding wizard's confirm
step and no password. `src/domain/funding/FundingStampService.ts` is the service,
which `src/index.ts` builds with the client of the manager's funding API and
which the funding service answers the two routes and the view's open stamp
bulk with. The arithmetic is `stampQuote.ts` of `web2-admin-common`, the one
the page shows.

| Method | Path                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/api/funding/stamp-operations`             | `{ items }` in, all of one kind, each `{ kind: "topup", nodeId, batchId, expectedDepth, days, pricePerChunkPerBlockPlur }` or `{ kind: "dilute", nodeId, batchId, expectedDepth, steps }`. `202` with `{ bulkId, items }` out, at once, every item `queued`: its `requestId`, `kind`, `nodeId`, `nodeLabel`, `batchId`, `days` or `steps`, `costPlur` (a top-up's, null for a dilution), `state`, `txHash`, `error`, `settled` and `watched` (below). The refusals below |
| GET    | `/api/funding/stamp-operations?bulkId=<id>` | `{ items }` of that stamp bulk, as above, refreshed from the manager first (below). `400` without a UUID, `404 bulk_not_found` for a bulk the admin never journalled                                                                                                                                                                                                                                                                                                     |

A request's body is checked first, `400 validation_error`: one item at least
and 200 at most, a node id as the contract takes it, a batch id of `0x` and
64 hex digits in either case, an `expectedDepth` from 0 to 255, and to 40
for a dilution, the deepest the manager dilutes a batch to (`STAMP_MAX_DEPTH`
of `web2-admin-common`), a top-up's `days` a whole number from 1 with no cap
but the journal column's (2^31 - 1), and a dilution's `steps` 1 or 2, each a
JSON number. A top-up's `pricePerChunkPerBlockPlur`, the price of postage the
page quoted it at, PLUR per chunk per block as a string of decimal digits,
more than nothing and at most 2^256 - 1, and no field of the other kind. Then
it is refused, in this order, nothing journalled:

1. a request of both kinds, or one that names a batch twice:
   `400 validation_error` with the sentence.
2. funding not set up, or a manager on another chain than Gnosis Chain:
   `409 funding_refused`, `problem` `not_set_up` or `chain`. A manager whose
   inventory cannot be read is `502 manager_unavailable`.
3. each item in turn, against the manager's inventory, read fresh:
   `409 funding_refused` with the sentence, `problem: "node"` for a node the
   manager does not hold, and for an archive stamp whose node is neither a
   stage's node nor the designated catalogue node, a former catalogue node,
   whose wallet is funded outside the admin. `problem: "batch"` for a batch
   the node neither uploads with nor holds as an archive stamp, a dilution of
   an archive stamp not `writable` any more, which takes top-ups only, one
   that could not be read, is not usable or has expired (an
   operation goes only to a batch read whole, usable and not expired,
   `operableBatch`), one no longer at the depth the page showed, or a dilution
   that would leave it under 7 days or take it past depth 40, the manager's
   ceiling. `problem: "price"` for a top-up when the
   manager read no price of postage, or one higher than the page quoted it
   at.
4. a node whose wallet could not be read (`problem: "node"`), or a wallet that
   holds no xDAI for the gas, or less xBZZ than the top-ups it pays for
   (`problem: "insufficient_funds"`, naming each shortfall). A wallet is
   counted once: a node is listed once for each batch it uploads with, as a
   stage's own node and as the catalogue node, say, and pays for both, and for
   the archive stamps it holds, from one wallet.
5. an item of an earlier stamp bulk that still holds up a new one, after the
   latest such bulks were refreshed, or another stamp request at that moment:
   `409 { "error": "conflict" }`. A send does not hold a stamp bulk up, nor a
   stamp bulk a send: each has a lock and a check of its own.

**Priced at the price of now.** A top-up adds to each of the batch's chunks
the days in blocks, rounded up so the days are never short, at the price the
manager read for this request:
`ceil(days × 86400 / blockSeconds) × pricePerChunkPerBlockPlur` PLUR, and it
costs that for each of the batch's `2^depth` chunks. That price may be lower
than the one the page quoted the top-up at, never higher: a top-up whose
price has risen since the page read it is refused, so it never costs more
than the confirm step showed. A dilution raises the depth by its steps,
`expectedDepth + steps`, for the gas alone.

**Journalled, answered, then relayed in turn.** Every item is written to
`funding_stamp_operations`, `queued`, with the fields of the manager's
request, before any is relayed, under a Postgres advisory lock of the stamps'
own, and the request answers at once. The manager answers an operation only
once the node has, and the node once the chain has mined it, so the items are
relayed in turn behind the answer, in this process, each relay with the
client's 200 seconds. A node is asked for one operation at a time: an item
waits, `queued`, while an item before it in its bulk for the same node is
still under way, or `unknown` for less than the manager's 30 minutes, and a
later refresh relays it once that one settled. A relay the manager refuses
(`stamp_refused`, `unknown_node`, `bad_transaction`, `conflict`) fails its
item with the manager's sentence, as does one whose node it could not reach
(`node_unreachable`, which the manager journals failed), and the next item is
relayed. An item the manager answers `failed`, the node having refused it,
takes the manager's sentence from a status read, since the answer carries
none. Any other failure (the manager out of reach, a timeout, the funding API
off, an answer that cannot be read) leaves the item, and the ones after it,
`queued` for a refresh. A process that stops mid-way leaves its items as
recorded, for the next refresh.

**Settling.** The manager journals an operation `unknown` before it asks the
node, answers it once the node has, and settles an `unknown` one from the
chain, calling it failed after the 30 minutes the transfers use. So a
`queued` or `submitted` item holds up a new stamp bulk, and so does an
`unknown` one for 30 minutes from when the manager answered its relay, or a
status read first found it, as for a send's item. A `confirmed` or `failed`
item is settled for good: the manager changes neither. The flags each item
answers:

| State                                        | `settled` | `watched` |
| -------------------------------------------- | --------- | --------- |
| `queued`, `submitted`                        | false     | false     |
| `unknown`, relay answered at most 30 min ago | false     | true      |
| `unknown`, older                             | true      | true      |
| `confirmed`, `failed`                        | true      | false     |

**The refresh** reads, in the bulk's order, where each `queued`, `submitted`
or `unknown` item stands on the manager, and records it, its hash once the
manager answers one. A `queued` item the manager never received
(`unknown_request`) is relayed again, the same fields under the same request
id, which the manager runs at most once. One that waits on its node is
neither read nor relayed. An item the manager answered for before is never
relayed again, whatever the manager says of it, since a second run would pay
again. The refresh stops at the first item the manager cannot answer for. It
runs for `GET /api/funding/stamp-operations?bulkId=` on that bulk, for
`GET /api/funding` on the latest stamp bulks with an item still asked about,
three at most, and for a stamp request before its check, on those and on the
open ones, three at most each. One run of relays or reads per bulk at a time
in the process, which every caller shares: a read waits on it for 2 seconds
at most (`FUNDING_STAMP_WAIT_MS`), answers the journal as it stands, and the
run goes on behind it.

Each `funding.stamp.confirmed` or `.failed` audit row is written once, when
the item first comes to that state, with its hash, which is null for an
operation the manager confirmed from the chain ([Audit log](#audit-log)).

| Table                      | What it holds                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `funding_stamp_operations` | migration 018: one row per item of a stamp bulk, by `request_id`, with `bulk_id`, its `position` in the bulk, the node's id and label, the batch, `kind`, a top-up's `days`, `amount_per_chunk_plur` and `cost_plur` or a dilution's `steps` and `new_depth`, `expected_depth`, `state`, `tx_hash`, `error`, `relayed_at`, the operator's id and name, and when. One item per batch and one per place in a bulk |

### Chequebook operations

The Chequebooks tab brings the chequebooks of the stages' nodes to a target the
operator types, in xBZZ. A ticked chequebook under the target takes a deposit
of the difference from its node's wallet, and one over it a withdrawal of the
difference into its node's wallet, the one place Bee withdraws to. One at the
target is not sent. Each node pays from its own wallet: a deposit's xBZZ, and
the gas of either way in xDAI. The admin signs nothing for them and nothing
leaves the brand wallet, so a chequebook request takes the page's confirm
dialog and no password. `src/domain/funding/FundingChequebookService.ts` is the
service, which `src/index.ts` builds with the client of the manager's funding
API and which the funding service answers the two routes and the view's open
chequebook bulk with. The arithmetic is `chequebookPlan.ts` of
`web2-admin-common`, the one the page shows.

| Method | Path                                             | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/funding/chequebook-operations`             | `{ targetPlur, items: [{ nodeId, availablePlur }] }` in: the target, and each ticked node with the available balance of its chequebook as the page showed it, PLUR as strings of digits. `202` with `{ bulkId, items }` out, at once, every item `queued`: its `requestId`, `nodeId`, `nodeLabel`, `direction` (`deposit` or `withdraw`), `amountPlur`, `targetPlur`, `state`, `txHash`, `error`, `mined`, `settled` and `watched` (below). The refusals below |
| GET    | `/api/funding/chequebook-operations?bulkId=<id>` | `{ items }` of that chequebook bulk, as above, refreshed from the manager first (below). `400` without a UUID, `404 bulk_not_found` for a bulk the admin never journalled                                                                                                                                                                                                                                                                                      |

A request's body is checked first, `400 validation_error`: a `targetPlur` of
whole PLUR as a string of decimal digits, 30 at most, and at least 1 xBZZ, the
floor (`CHEQUEBOOK_TARGET_MIN_PLUR` of `web2-admin-common`, 10^16
PLUR). One item at least and 200 at most, each a node id as the contract takes
it and an `availablePlur` of whole PLUR, 30 digits at most. Thirty digits keep
the move within what the manager's chequebook journal holds, and are far more
xBZZ than there is. Then it is refused, in this order, nothing journalled:

1. a node named twice: `400 validation_error` with the sentence.
2. funding not set up, or a manager on another chain than Gnosis Chain:
   `409 funding_refused`, `problem` `not_set_up` or `chain`. A manager whose
   inventory cannot be read is `502 manager_unavailable`.
3. each item in turn, against the manager's inventory, read fresh:
   `409 funding_refused` with the sentence. `problem: "node"` for a node that
   is neither listed by a stage nor the catalogue node, which no stage lists
   and which is moved as itself, since it pays its peers for every recording
   it archives; a gateway, whose chequebook the manager does not move; and a
   node whose wallet could not be read. `problem: "chequebook"` for a
   node that has no chequebook, one the manager did not read or could not, an
   item at the target as the page showed it, and one whose chequebook is at
   the target or past it now, which moves nothing (below: read the page
   again). A node two stages list, as a stage's own and as another's rung, is
   one node, read once, and moved once.
4. a wallet that holds no xDAI for the gas, or less xBZZ than its deposit as
   worked out now (`problem: "insufficient_funds"`, naming each shortfall).
5. an item of an earlier chequebook bulk that still holds up a new one, after
   the latest such bulks were refreshed, or another chequebook request at that
   moment: `409 { "error": "conflict" }`. A send and a stamp bulk do not hold a
   chequebook bulk up, nor a chequebook bulk either of them: each has a lock
   and a check of its own.

**The move, worked out again, never more than the confirm step showed.** The
confirm step listed `chequebookMove(target, availablePlur)`, the target less
the available balance the page showed: a deposit of the difference when the
chequebook is under the target and a withdrawal of it when the chequebook is
over. Between that reading and the request a busy node pays its peers out of
its chequebook, and another move may land in it, so each item moves
`chequebookMoveNow(target, availablePlur, available now)` of
`web2-admin-common`, worked out again against the available balance in the
inventory read for the request, and never more than the dialog listed. A
deposit is the target less the larger of the two balances: into a chequebook
that grew since, it shrinks and lands on the target. Into one its node drew on
since, it keeps the amount listed and lands a little under the target. A
withdrawal is the smaller of the two less the target: from a chequebook that
drew down since, it shrinks and lands on the target, so it never takes a
chequebook under the target, nor under the floor. From one that grew, it keeps
the amount listed and lands a little over the target. A chequebook at the
target or past it now moves nothing, and refuses the request. The node keeps
paying its peers after the move as well, so its balance lands near the target,
not on it. The journal keeps the balance each move was worked out from, the
larger of the two for a deposit and the smaller for a withdrawal, and the
request answers the amounts journalled, which the page then follows.

**Journalled, answered, then relayed in turn.** Every item is written to
`funding_chequebook_operations`, `queued`, with the fields of the manager's
request, the target and the balance the move was worked out from, before any
is relayed, under a Postgres advisory lock of the chequebooks' own, and the
request answers at once. The items are then relayed in turn behind the
answer, in this process, each relay with the client's 240 seconds: the
manager answers once the node has sent the move, `submitted` with its hash,
and the move is mined after. A request names a node once, so no item waits on
another. A relay the manager refuses (`chequebook_refused`, `unknown_node`,
`conflict`, `bad_transaction`) fails its item with the manager's sentence,
nothing having been asked of the node, and the next item is relayed. An item
the manager answers `failed`, its preflight having refused the move, takes the
manager's sentence from a status read, since the answer carries none. Any
other failure (the manager out of reach, its answer lost to the deadline, the
funding API off, an answer that cannot be read, the manager's own 5xx, its
journal's 503 among them) leaves the item, and the ones after it, `queued` for
a refresh, which asks the manager where it stands. The manager journals a move
before it asks the node, so `unknown_request` means the node was asked for
nothing, even for a request that reached the manager and was refused before
anything was journalled. A process that stops mid-way leaves its items as
recorded, for the next refresh.

**Settling.** A `queued` item holds up a new chequebook bulk whatever its age,
since the manager may not have it yet. A `submitted` or `unknown` one holds it
up for 30 minutes from when the manager answered its relay, or a status read
first found it: the manager's receipt budget (`RECEIPT_POLL_BUDGET_MS` in
`apps/infra-manager/common/src/chequebookOperations.ts`), which
`FUNDING_CHEQUEBOOK_SETTLES_AFTER_MS` mirrors and must stay equal to. The
manager reads the chain for a submitted move's receipt for those 30 minutes,
and answers `unknown` when it cannot tell whether the node made the move. Past
them it may hold the move so until an operator settles it in the manager's
console, after a crash in the middle of it, say. The next bulk goes ahead
then, which is safe: the manager refuses a second move on a node while one is
in flight there, `409 conflict` ("Another chequebook move on this node is still
under way."), and that item fails with the sentence. The older item is still
asked about. A `confirmed` or `failed` item is settled for good. The flags each
item answers:

| State                                          | `settled` | `watched` |
| ---------------------------------------------- | --------- | --------- |
| `queued`, whatever its age                     | false     | false     |
| `submitted`, relay answered at most 30 min ago | false     | false     |
| `submitted`, older                             | true      | true      |
| `unknown`, relay answered at most 30 min ago   | false     | true      |
| `unknown`, older                               | true      | true      |
| `confirmed`, `failed`                          | true      | false     |

**The refresh** reads, in the bulk's order, where each `queued`, `submitted` or
`unknown` item stands on the manager, and records it, its hash once the manager
answers one. An item the manager holds nothing under (`unknown_request`) is
relayed again, the same fields under the same request id, which the manager
runs at most once, when it is `queued`, or `submitted` with no hash: the
manager answers a move it is still preparing, before it journals anything,
`submitted` with no hash, and that preparation may end with nothing journalled,
refused, failed, or cut short by a restart. Its 30 minutes then count from the
answer to the relay again. An item with a hash or an outcome is never relayed
again, whatever the manager says of it, since a second run could move the
balance again. The refresh stops at the first item the manager cannot answer
for. It runs for `GET /api/funding/chequebook-operations?bulkId=` on that bulk,
for `GET /api/funding` on the latest chequebook bulks with an item still asked
about, three at most, and for a chequebook request before its check, on those
and on the open ones, three at most each. One run of relays or reads per bulk
at a time in the process, which every caller shares: a read waits on it for 2
seconds at most (`FUNDING_CHEQUEBOOK_WAIT_MS`), answers the journal as it
stands, and the run goes on behind it.

**Mined.** The manager confirms a chequebook move only once its block is
final on the chain, about 3 minutes after it is mined on Gnosis Chain, and
answers it `submitted` until then, with `mined` true once the move is in a
block that is not final yet. The refresh records that on the item, in
`funding_chequebook_operations.mined` (migration 020), and the item answers it
as `mined`, so the page shows the step between Sent and Confirmed. Once
recorded it stays true for as long as the item is `submitted`: a later status
read that says `false` while the move is still `submitted`, as after a failed
look at its receipt between two that found it waiting for finality, does not
clear it, so the page never steps back from Mined to Sent. It is false again
only once the item leaves `submitted`: confirmed, failed or not known. A
status read with no `mined`, from a manager that does not send it, says false, and a
relay's answer, which does not say, leaves it as it is. Nothing else reads it:
a mined item holds up a new bulk and is asked about as any submitted one is.

Each `funding.chequebook.confirmed` or `.failed` audit row is written once,
when the item first comes to that state, with its hash ([Audit log](#audit-log)).

| Table                           | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `funding_chequebook_operations` | migration 019: one row per item of a chequebook bulk, by `request_id`, with `bulk_id`, its `position` in the bulk, the node's id and label, `direction`, `amount_plur`, `target_plur`, `available_plur` (the available balance the move was worked out from: of the page's and the one read for the request, the larger for a deposit and the smaller for a withdrawal), `state`, `tx_hash`, `error`, `mined` (migration 020: whether a submitted item's move is mined and its block not final yet, false by default), `relayed_at`, the operator's id and name, and when. One item per node and one per place in a bulk. The move is the one that brings `available_plur` to `target_plur`, the target at least 1 xBZZ, and every amount 30 digits at most |

### Added batches and chequebooks

A batch or a chequebook that no node of the manager holds is added to the Stamps or Chequebooks tab,
and the brand wallet tops it up or deposits into it itself by contract, as it does a stage gateway's
chequebook (`docs/architecture/funding.md`, "One top-up, two routes"). The manager keeps the list
and reads each item from the chain; `FundingView` carries them as `addedBatches` and
`addedChequebooks`, as the manager's inventory answers them. In the admin an added item is named by
the node id `added:` and its batch id or address.

| Method | Path                                      | Answer                                                                                                                                                                                         |
| ------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/funding/added-batches`              | Takes `{ batchId, label, comment? }`, the label 1 to 64 characters and the comment at most 120, each trimmed; an empty or null comment is none. No password. `201` and the `FundingAddedBatch` |
| DELETE | `/api/funding/added-batches/:batchId`     | Takes `{ password }`. `204`                                                                                                                                                                    |
| PATCH  | `/api/funding/added-batches/:batchId`     | Takes `{ label?, comment? }`, at least one: the label as for an addition, the comment, or null or empty to clear it. What is left out stays. No password. `200` and the `FundingAddedBatch`    |
| POST   | `/api/funding/added-chequebooks`          | Takes `{ address, label, comment? }`. No password. `201` and the `FundingAddedChequebook`                                                                                                      |
| DELETE | `/api/funding/added-chequebooks/:address` | Takes `{ password }`. `204`                                                                                                                                                                    |
| PATCH  | `/api/funding/added-chequebooks/:address` | Takes `{ label?, comment? }`, as for a batch. No password. `200` and the `FundingAddedChequebook`                                                                                              |

- A removal checks the acting user's own password first, as a send does: `401 invalid_credentials`
  when it is wrong, `429 too_many_attempts` once locked out. An addition and a change of label or
  comment ask for none, behind the same session and same-site checks; a `password` sent with either
  is dropped. The manager's refusal, of an item not on the list among others, is `409 funding_refused`
  with its sentence, and a manager that cannot be reached `502 manager_unavailable`. Nothing
  changes on the chain.
- Each addition and removal gets an audit entry, `funding.added.add` or `funding.added.remove`,
  with the kind, the id and the label. A rename gets `funding.added.label` with the kind, the id,
  the new label and `previousLabel`, the label the manager had before; a change that keeps the
  label gets none. A comment change gets `funding.added.comment` with the label and the comment as
  set, null when it was cleared. A change of both gets both, the rename's first. Each shows in
  Funding History.
- A manager that answers an item without a comment is read as one with none.
- `POST /api/funding/stamp-operations` and `POST /api/funding/chequebook-operations` refuse an added
  item or a gateway's chequebook with `400 validation_error`: the brand wallet pays for them, and
  they are asked for through a funding run's operation, which takes the password.

The contract route signs from the brand wallet and journals each call as a row of
`funding_transfers` (migration 043): `postage_approve` and `postage_topup` for a top-up, with the
batch id and the amount per chunk, and `chequebook_deposit` for a deposit. The calls go through the
manager's transfer relay under the send lock and the 30 minutes an `unknown` item holds the next
back, one top-up or deposit at a time. The approval allows exactly the top-up's cost, and the
`topUp` is relayed only once the approval is confirmed, at the next refresh of its bulk. `approve`
sets the allowance: a `topUp` that fails leaves its allowance behind, and the next approval
replaces it. The gas limits are the manager's suggestion, held to the admin's ceilings: 100,000 for
an approval and a deposit, as for an xBZZ transfer, and 1,500,000 for a top-up, which can take over
600,000 gas. The audit entry is `funding.transfer.request` with every call.

### Buying a new batch

**Buy new** on the Stamps tab buys the batch that takes the place of a rung's
batch, or a single-node stage's own, or of the catalogue batch, once that one no
longer pays: it has expired, its node holds it no more, or none is set
([docs/architecture/funding.md](../../../docs/architecture/funding.md#buying-a-new-batch)).
The node pays from its own wallet, through the manager's funding API, so a
purchase takes the funding wizard's confirm step and no password.
`src/domain/funding/BatchPurchaseService.ts` is the service, which `src/index.ts`
builds with the client of the manager's funding API and the catalogue move's
port (`batchPurchasePorts.ts`), and which the funding service answers the routes
with. The arithmetic is `batchPurchase.ts` of `web2-admin-common`, the one the
dialog shows.

| Method | Path                                       | Answer                                                                                                                                                                                                                                                                                                            |
| ------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/funding/batch-purchases`             | `{ purchases }`: the purchases under way, those that started or ended in the last day, and, whatever its age, one that failed with its batch bought until a later purchase of its node is done, so its batch is never bought twice; the latest first, each a `BatchPurchase`, read from the manager first (below) |
| POST   | `/api/funding/batch-purchases`             | `{ purpose, nodeId, depth, immutable, days, costPlur, replacesBatchId }` in: `rung` or `catalogue`, the node of the row, the dialog's choice and the cost it showed, and the batch the row showed, `0x` and 64 hex digits, or null. `202` with the `BatchPurchase` out. The refusals below                        |
| GET    | `/api/funding/batch-purchases/:id`         | the `BatchPurchase`, read from the manager first. `400` for an id that is not a UUID, `404 purchase_not_found` for one never written                                                                                                                                                                              |
| POST   | `/api/funding/batch-purchases/:id/restart` | `{ stageId }` in: restarts now a stage that waits for a broadcast to end. The `BatchPurchase` out. `409 funding_refused` with `problem: "batch"` for a stage that does not wait, or the manager's refusal                                                                                                         |
| POST   | `/api/funding/batch-purchases/:id/skip`    | `{ stageId }` in: skips the restart of a stage that waits for its rungs' batches or for a deploy, or whose restart failed; the batch stays on the rung. The `BatchPurchase` out. `409 funding_refused` with `problem: "batch"` for any other stage, or the manager's refusal                                      |
| POST   | `/api/funding/batch-purchases/:id/check`   | no body: takes up again what stopped after the batch was bought. The `BatchPurchase` out. `409 funding_refused` with `problem: "batch"` when nothing stopped                                                                                                                                                      |

A start's body is checked first, `400 validation_error`. It is then refused,
in this order, `409 funding_refused` with the sentence and nothing written:

1. funding not set up, or a catalogue batch while `CATALOGUE_MOVE_ENABLED` is
   off (`BATCH_PURCHASE_MOVE_OFF`): `problem: "not_set_up"`. A manager whose
   inventory cannot be read is `502 manager_unavailable`.
2. a manager on another chain than Gnosis Chain: `problem: "chain"`.
3. against the manager's inventory, read fresh, `problem: "node"`: for a rung,
   a node no stage lists, or the catalogue node; for the catalogue, any node
   but the catalogue node; a manager that offers no purchases, whose node
   carries no `replacement` (`BATCH_PURCHASES_NOT_OFFERED`); and a gateway,
   whose `replacement` is null.
4. `problem: "batch"`: a `replacesBatchId` other than the batch set on the node
   now, and a batch that still pays (`batchOffersPurchase`: not expired, not
   gone, and not none), which is topped up or diluted instead.
5. `batchBuyProblem` of `web2-admin-common`: a depth the purpose does not take,
   17 to 40 for a rung and 18 to 40 for the catalogue, a mutable catalogue
   batch, or under 2 days (`problem: "batch"`); no price read, or a cost other
   than the one today's price gives for the depth and the days, with the new
   cost (`problem: "price"`); a wallet short of the cost, said in xBZZ rounded
   up to three decimals, or with no xDAI (`problem: "insufficient_funds"`,
   the common `stampWalletProblem`). A wallet that was not read refuses
   nothing here: the manager checks again.
6. another purchase under way on the node: `problem: "node"`. One runs on a
   node at a time, which migration 030's index holds across processes.

**Written, then sent.** The purchase is written to `batch_purchases`,
`buying`, before the manager is asked, under the id the manager's funding API
knows it by, with the amount for each chunk worked out at the price read for
the start, and marked sent before it is sent, with no label and the batch it
replaces. The start waits 2 seconds at most for the manager's answer
(`BATCH_PURCHASE_WAIT_MS`) and answers the purchase as it stands. A refusal of
the manager's (`stamp_refused`, `unknown_node`, `conflict`,
`bad_transaction`) fails it with the manager's sentence, and a manager that
answers the route 404 without a code offers no purchases of this kind. A lost
answer leaves it `buying`, and the next look reads it by its id; only when the
manager answers that it never received it (`unknown_request`) is it sent
again, the same fields under the same id, so it is never bought twice.

**Followed up.** The manager follows a purchase up by itself; the admin reads
it every 10 seconds (`BATCH_PURCHASE_POLL_MS`) from boot, and on every read
of the routes, one look at a time per purchase, and records the manager's step:

| The manager's step                 | The purchase                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `buying`, `waiting_usable`         | `buying` until the batch is known, then `waiting_usable`                                                                                                                                                                                                                                                           |
| `set`, for a rung                  | `restarting`, with the manager's stages, each `{ stageId, name, apply, message }`, kept on the row so the page has them while the manager is not reached                                                                                                                                                           |
| `done`, for a rung                 | `done`                                                                                                                                                                                                                                                                                                             |
| `set` or `done`, for the catalogue | `moving`: the admin's catalogue move runs onto the batch through the port, `ensure`, which starts it once the manager's record designates the batch and answers where it stands. Once the move is done, the admin asks the manager to release the batch moved from, when there was one, and the purchase is `done` |
| `failed`                           | `failed`, with the manager's sentence, and its batch when one was bought                                                                                                                                                                                                                                           |

A release the manager refuses (`stamp_refused`) is not asked again: the
catalogue has moved, so the purchase is `done`, its previous batch not
released, with the manager's sentence as its `error`. Any other failure of a
release is asked again at the next look.
**Restart now** goes to the manager for a stage in `waiting_live` or
`waiting_unknown`, **Skip restart** (`POST /api/funding/batch-purchases/:id/skip`
with `{ stageId }`, behind the same session, role and same-site check) for a
stage in `waiting_batches`, `waiting_deploy` or `failed`, which the manager
settles as `skipped` with the batch left on the rung, and **Check again** for a
purchase that failed with its batch bought or a stage whose restart failed or
that waits for its rungs' batches or for a deploy; the manager answers a check at once and does the
work behind its answer. For a catalogue move that failed, Check again starts
the move again from where it stopped, through the port, and asks the manager
nothing. A check that would put a purchase under
way beside another on its node is refused with `problem: "node"`. Nothing is
ever bought a second time.

**The hold.** A purchase that failed with its batch bought holds its node:
the Stamps tab offers Check again in its row, not Buy new
(`batchPurchaseHoldsNode` of `web2-admin-common`). The list, and a check of
it, read its status from the manager for `batchState`, the state of the bought
batch on its node, which each answer carries as `BatchPurchase.batchState`
and which is kept in the process as last answered. Once it reads `expired` or
`gone`, no check can put the batch to use: the purchase holds the node no
more, the list stops reading it, and a check of it is refused with
`problem: "batch"`. A batch the manager did not read keeps the hold.

Audit rows ([Audit log](#audit-log)): `funding.purchase.request` (the operator,
with the purchase's id, purpose, node, depth, kind, days, amount, cost, the
batch replaced and the price of postage it was worked out at),
`funding.purchase.bought` (once, when its batch is first known, with the hash),
`funding.purchase.restart`, `funding.purchase.skip` and `funding.purchase.check`
(the operator),
`funding.purchase.release` (the batch the catalogue moved from), and
`funding.purchase.done` and `funding.purchase.failed`, each once.

| Table             | What it holds                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `batch_purchases` | migration 030: one row per purchase, by `id`, the request id the manager knows it by, with `purpose`, the node's id and label, `depth`, `immutable`, `days`, `amount_per_chunk_plur`, `cost_plur`, `replaces_batch_id`, `state`, `batch_id`, `tx_hash`, `error`, `stages`, `released_at`, `relayed_at`, who started it, and when. One under way per node |

### Stamp auto top-up

The settings of stamp auto top-up and where it stands, under `/api/funding/auto-top-up` (`autoTopUp.ts` in common
names the paths and the shapes). Each route needs a session, and each write answers the whole view and is audited with
the user's name: `funding.auto_topup.settings`, `.mark`, `.unmark`, `.job` and `.run`. The store is
`StampAutoTopUpRepository`, migrations 034, 035 and 041. `docs/architecture/funding.md`, "Auto top-up", is the design.

| Method | Path                                 | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/funding/auto-top-up`           | `AutoTopUpView`: the settings, or `AUTO_TOPUP_DEFAULTS` while none were saved, and who saved them; the three jobs; each notification channel's status; every marked stamp with its last automatic top-up, its coming top-up and its problem; the monthly estimate and the daily ceiling in force, both null without the manager's inventory or a price of postage; what the system sent in the last 24 hours; and the warnings, each with when a notice last told of it |
| PUT    | `/api/funding/auto-top-up/settings`  | `{ password, settings }` in, behind the password as a send: `401 invalid_credentials` when it is wrong, `429 too_many_attempts` once locked out, `400 validation_error` with `autoTopUpSettingsProblems`                                                                                                                                                                                                                                                                |
| PUT    | `/api/funding/auto-top-up/marks`     | `{ marked, items: [{ nodeId, batchId }] }` in. A mark is checked against the manager's inventory read now: a batch a stage's node or the catalogue node uploads with, or an archive stamp such a node holds, read whole, usable and not expired. Any other is `409 not_markable` with a sentence each in `problems`, and nothing is marked. An unmark takes each stamp's alert and warnings with it, and asks the manager nothing                                       |
| PUT    | `/api/funding/auto-top-up/jobs/:job` | `{ paused }` in: pauses `alert`, `wallet` or `stamp`, or lets it run again; `400` for any other job                                                                                                                                                                                                                                                                                                                                                                     |
| POST   | `/api/funding/auto-top-up/run`       | No body. Run jobs now: the jobs that are not paused run at once, in order, as the next tick would run them, or right after the tick under way; the view answered shows their runs. `409 jobs_running` while another backend holds the tick lock and runs them                                                                                                                                                                                                           |

A marked stamp shows a coming top-up while its alert is recorded and the manager's inventory reads it with a price of
postage: the figures are the alert's, which the alert job records again within a tick once a top-up of the stamp is
confirmed or the numbers are saved, and when it falls due is the plan's now, as is `ttlSeconds`, the stamp's time left
in the inventory read for the view. `sendAt` is when the wallet job sends for it, while something is sent for it and
the alert was given: once it is due and the alert's wait is over, or once it has under two look-aheads left, whichever
comes first.

The settings carry two floors in base units: `xdaiWarningWei`, the brand wallet's xDAI, and `chequebookWarningPlur`,
what a node's chequebook can pay out, 1 xBZZ (`10000000000000000`) by default. The alert job raises a warning of kind
`chequebook_low` for any node the manager lists whose chequebook is under it, marked stamps or none. A warning carries
`batchId` for a stamp's, and `nodeId` with `nodeLabel` for a chequebook's: the node's label as the inventory read for
the view lists it, or null when the manager could not be read or lists the node no more. Both are null for the brand
wallet's. A warning's `message` is its subject on the first line, then its numbers and what to do, a line each,
as `docs/architecture/funding.md` lists them.

The view's `notifications` are the channels of the Notifications page, in the order of `NOTIFICATION_CHANNEL_KINDS`,
read from `NotificationRepository` (migration 035): whether each was saved and is on, when it last took a notice, why
its last notice could not be sent and when, and how many notices wait for it. A channel never saved is off. With none
on, the alerts and warnings show on the Auto top-up tab alone. `docs/architecture/notifications.md` is the design.

### Funding history

The Funding page's History tab reads one timeline of the funding actions taken through the admin (`fundingHistory.ts`
in common names the path, the query and the line). `FundingHistoryRepository` reads the send, stamp and chequebook
journals, `batch_purchases`, `archive_stamp_purchases` and the audit log; the notices come from the record of sent
notices, migration 037. Nothing is written or audited. `docs/architecture/funding-history.md` is the design.

| Method | Path                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/funding/history` | `FundingHistoryView`: one page of lines, the newest first unless `order=oldest`, and `nextCursor` for the page after it, null once a page ends the history. The query takes `group` and `result`, each joined by commas, `from` and `to` in ISO 8601, `target`, `user` and `tx`, texts of up to 100 characters found anywhere in a line's target, executing user and transaction hash in any case, `order`, `limit` (50, at most 200) and `cursor`. A value outside these, or a parameter given twice, is `400 validation_error` with a sentence each |

### Funding runs

A use of the funding wizard is a run, kept on the server and listed in the header of every page for every signed-in
user (`fundingRun.ts` in common names the paths, the shapes and the rule a run is read by). At most five runs are open
at once, and an open run holds what its operation acts on: the ticked batches, the ticked chequebooks, Buy new's row or
the archive whose stamp it buys. `FundingRunRepository` keeps the runs, their holds and what was done to each in
migration 038's `funding_runs`, `funding_run_holds` and `funding_run_events`; a start counts the open runs and takes a
free place under one lock. Where a run stands is worked out from live readings each time it is read.
`docs/architecture/funding-runs.md` is the design.

Every route is a session route, and the writes pass the same-site check. A body or an id of the wrong shape is
`400 validation_error` with a sentence each. A step that cannot be done now is `409 funding_run_refused` with its
`problem` and a sentence: `limit`, `in_run` with the `runId` of the run that holds what the start named, `unknown`,
`not_chosen`, `turn`, `not_now` or `not_set_up`. A refusal of the send's or the operation's own service is answered as
its own route answers it.

| Method | Path                              | Answer                                                                                                                                                                                                                                                                                               |
| ------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/funding/runs`               | `FundingRunsResponse`: the open runs, oldest first, then the finished ones nobody dismissed, with `Cache-Control: no-store`                                                                                                                                                                          |
| POST   | `/api/funding/runs`               | Takes `FundingRunStartRequest`: the choice, the title and what each node needs. `201` and the `FundingRun`                                                                                                                                                                                           |
| GET    | `/api/funding/runs/:id`           | The `FundingRun`; `404 funding_run_not_found` for a run never started, a cancelled one or a dismissed one                                                                                                                                                                                            |
| POST   | `/api/funding/runs/:id/needs`     | Takes `FundingRunNeedsRequest` and answers the `FundingRun`: the needs and their targets fixed afresh                                                                                                                                                                                                |
| POST   | `/api/funding/runs/:id/send`      | Takes the acting user's own password, checked as the Balance tab's send checks it: `401 invalid_credentials` when it is wrong, `429 too_many_attempts` once locked out. `202` and the `FundingRun`, its send asked of the brand wallet                                                               |
| POST   | `/api/funding/runs/:id/operation` | Takes `FundingRunOperationRequest`: the kind and the operation's own request, checked as that operation's own route checks it. It takes `password` too when the operation holds an added item or a gateway's chequebook, checked as the send's is; otherwise no password. `202` and the `FundingRun` |
| POST   | `/api/funding/runs/:id/actions`   | Takes `FundingRunActionRequest`: `cancel`, `end` or `dismiss`. Answers `FundingRunsResponse`                                                                                                                                                                                                         |

## Exporting a recording

A user exports a finished recording, published or not, from its stream's page:
one quality of it, read from Swarm and joined into an MP4 on this server, then
saved from the console. `src/domain/export/` is the code;
[the admin's architecture page](../../../docs/architecture/web2-admin.md#exporting-a-recording)
says why it is shaped this way.

- **One at a time, for the whole admin.** While an export is reading, joining,
  paused or waiting, no other can start, for any stream, by any user
  (`409 export_refused`, problem `busy`). `stream_exports` (migrations 023
  and 024) holds at most one row, and a unique column refuses a second. An
  archive takes the same place, so neither starts while the other holds it
  ([The one place](#the-one-place)).
- **The kept file.** A finished export stays on the server, for every user to
  save, until the next export starts and deletes it. Saving it reads nothing
  from Swarm. Its summary's `outdated` says when it no longer holds the
  stream's recording as it is now: `live` while the stream is live again, and
  `recorded_again` once the quality's playlist index is another than the
  export's `manifest_index`, or none.
- **Where it reads.** Through the catalogue node, the node the catalogue is
  read through (`CatalogueBatchService.forRead`). With none designated, every
  start is refused with problem `no_node`.
- **What it reads.** The recording playlist of the chosen quality, from the
  feed slot the admin recorded for it: the rung's `manifest_index` in
  `stream_renditions`, or the stream's own for a recording with one quality.
  Then every segment it names, `EXPORT_PARALLEL_READS` at a time, each retried
  a few times. Gap entries are skipped, and the segment after one starts a new
  run. Only the Swarm reference of each
  segment is read, through the node: a playlist that names any other address is
  refused, and the host an old playlist names is never called.
- **How it joins.** ffmpeg copies the segments into an MP4, with `+faststart`
  and nothing re-encoded. The segments of one session go in as they are; a seam
  between sessions, a gap entry, or a missing stretch starts a new run, and the
  runs are joined one after the other, so each of them becomes a cut. A gap
  needs it too: the uploader keeps the clock running across a hole, so copying
  over it would freeze the picture for the missing seconds. While ffmpeg runs,
  the free disk is watched: a join that the rest of the server leaves short of
  the share kept free stops and pauses as `disk`, keeping the segments. ffmpeg reads
  only local files. Without ffmpeg every start is refused with problem
  `no_ffmpeg`.
- **The name.** The stream's title in plain letters and digits, the day the
  broadcast started in UTC, and the quality: `opening-keynote-2026-11-05-1080p.mp4`.
  A single-quality recording ends in its height as ffprobe reads it, and a file
  saved from part of the recording ends in `-partial`.
- **The disk.** An export keeps 10% of the disk free. A start is refused
  (`disk`) when the room beyond that is less than twice the estimated size, for
  the segments and the MP4, and reading or joining pauses when the free disk
  falls under it.

An export never fails. Anything that stops it pauses it with a reason, and a
user decides; the console brings the panel to front for the user who started
it.

| Pause reason | When                                                                                       | What a user can do                                   |
| ------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `user`       | someone pressed Pause                                                                      | resume, save what's read, cancel                     |
| `unreadable` | segments could not be read after retries; the message says how many                        | resume (tries them again), save without them, cancel |
| `live`       | the stream went live again while the export read or joined, so its recording is changing   | save what's read, wait, cancel                       |
| `disk`       | the free disk ran short while it read or joined, or ffmpeg ran out of room                 | resume, cancel                                       |
| `problem`    | anything else, in the message: no node, a playlist that cannot be read, a join that failed | resume (tries again), save what's read, cancel       |

**Wait** leaves the export `waiting`; it carries on by itself once the stream is
a recording again, from the new playlist, which carries the earlier sessions
too. The segments are kept on disk by reference, so nothing already read is
read again, after a pause, a wait or a restart. A restart carries on with an
export left reading or joining. **Save what's read** joins what was read now,
marked partial, and finishes even while the stream is live, because it is the
answer to that pause (`save_chosen`, migration 024). A join the export starts by
itself looks at the stream before ffmpeg starts, while it runs and before the
file is kept, and pauses as `live` instead. **Cancel** deletes everything the
export read.

Each export has a folder in `EXPORT_DIR`, named by its id: `segments/`, the
playlist as read, and at the end `export.mp4` alone. At boot, and when an
export starts, folders no export names are deleted. Deleting a stream deletes
its export's row with it, so the watcher looks too: with no export on the
server, it stops any job one left running and deletes every export folder,
within ten seconds. A start counts every folder it deletes as free room.

| Method | Path                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/export`             | `ExportCurrentResponse`: the export on the server, as the user asking sees it (`startedByYou`, `dismissed`, and the `actions` it allows now), or null. Every signed-in user sees the same one                                                                                                                                                                                                               |
| POST   | `/api/export/:id/actions` | `ExportActionRequest` in: `pause`, `resume`, `wait`, `save`, `cancel`, `dismiss`, which closes a finished export's widget for the user who asks, or `clear`, which deletes a finished export's kept file for everyone. `ExportCurrentResponse` out, null after a cancel or a clear. `409 export_refused` (`not_now`) for an action the export is not in a state for, `404 export_not_found` once it is gone |
| GET    | `/api/export/:id/file`    | the finished MP4 as an attachment under its file name, with ranges, so a browser can resume a download. `X-Accel-Buffering: no` lets the console's nginx pass it on as it comes. `404 export_not_found` when there is no such file                                                                                                                                                                          |

The audit log records `export.start`, `export.pause`, `export.resume`,
`export.wait`, `export.save`, `export.cancel`, `export.clear` and `export.file`
(a save of the file from its start) by the user, and `export.paused` and
`export.done` by the system.

## Archiving a recording

A user archives a finished recording from its stream's page, the Archive page
or a finished export's panel: the qualities they pick are copied, chunk by
chunk, onto an archive stamp, an immutable batch on the catalogue node, so the
recording outlives the stage's mutable batches. `src/domain/archive/` is the
code, `apps/web2-admin/common/src/archive.ts` the shapes and the routes, and
[the admin's architecture page](../../../docs/architecture/web2-admin.md#archiving-a-recording)
the design.

- **Where it reads and writes.** Through the catalogue node, at the Bee API
  address of the catalogue stamp record (`catalogue_stamp.record`), which also
  carries the archive stamps as its `archiveBatches`. With none designated, every
  start is refused with problem `no_node`.
- **A copy for each stamp.** A quality is copied onto a stamp once: a start, and
  a job's change of stamp, are refused with problem `nothing_to_archive` and
  the sentence of `archivedOnStampAlready` onto a stamp that holds an archived
  copy of it at its current recording. Onto any other stamp, or a new one, an
  archived quality is a further copy, a row of its own in `stream_archives`, and
  its other copies stay as they are while it runs and after. A start onto a
  stamp that holds an incomplete or outdated copy writes that stamp's copy anew.
  A recording none of whose qualities has finished is refused as
  `nothing_to_archive` too.
- **What it copies.** For each quality: the playlist slot, posted with
  `POST /soc` and the signature it carries; the root a playlist above 4096 bytes
  is wrapped in, rebuilt from the slot and posted with `POST /chunks`; the tree
  under it; and every segment the playlist names, its root, intermediates, data
  and parity chunks. Every job starts with the master playlist's slot and the
  stream card's frame: the playlist slot, root and tree of the quality the master
  lists first, and its first segment that is not a gap. A chunk posted again under
  the same stamp takes no more room. The frame stays outside the quality's counts,
  and a frame that cannot be copied is logged and left out. Every post must
  answer the address the chunk was read at.
- **The stream's image.** With its first quality, on every pass, the job uploads
  the image the stream names (`streams.thumbnail_ref`) again under its stamp,
  through the catalogue move's `restampThumbnail`: from `streams.thumbnail`, or
  from the network when the row holds no bytes (`ArchiveThumbnails`). It is
  recorded in `stream_archive_thumbnails`, with who started the job, only when
  the upload answers that reference. A publish that names an image does the same
  under every archive stamp that holds a copy of the stream, can be written and
  has no record of that image, after the publish and one stamp after another,
  recording who published (`ArchiveService.imagePublished`). Either way a failure
  or another reference is logged and left out, and stops neither the copy nor
  the publish. `ArchiveService.settled()` waits for the publish's stamping.
- **Measuring.** Before any postage is spent, each segment's root is read: its
  span gives the bytes and its erasure level the chunks, by Bee's parity tables
  (`treeShape` in `chunkTree.ts`). That is an upper bound, and it finds a root no
  longer on Swarm. A playlist of encrypted references is refused.
- **Tags and the push window.** Each quality gets a Bee tag, sent as
  `swarm-tag` on every post, slots included, with no `swarm-deferred-upload`.
  Posting holds while the tag's posts run `ARCHIVE_PUSH_WINDOW_CHUNKS` ahead of
  what Bee pushed, and a tag that pushes nothing for ten minutes pauses the job.
- **Lost chunks.** A data or intermediate chunk the node answers not found for,
  after retries, is rebuilt by reading its segment whole through `/bytes`, which
  makes Bee restore it from parity. One that still cannot be read pauses the job
  as `unreadable`. A parity chunk the node answers not found for is tried once
  more before its segment goes into the ledger, then counted and left out. A read
  the node does not answer, of any chunk, pauses the job as `node` instead.
- **Complete.** A quality is complete when no data or intermediate chunk failed,
  the tag's `split` equals the posts the job made under it, and `synced` plus
  `seen` equals `split`. The posts the job made are the larger of the count it
  saved (`posts_under_tag`) and the tag's `split` when a pass starts; a `split`
  below the saved count restarts the quality under a new tag. The item keeps
  `synced` and `seen` as last read (`chunks_synced`, `chunks_seen`). A re-post Bee finds still queued from an earlier post of
  the same chunk counts as `seen`, and syncs with that one. Its row in
  `stream_archives` then turns `complete`, or completes with reduced protection
  when parity chunks were left out.
- **The ledger.** Each segment whose chunks were all posted is recorded in
  `archive_job_segments` with the quality's counters, so a pause, a restart or a
  stream that recorded again loses at most the segment in flight, which is copied
  whole again at no room. A tag the node forgot, or one that counts fewer posts
  than the job made, means a new tag and the quality copied again; a tag that
  counts more is the posts a stopped process made before saving them.
- **Room.** Room on a stamp is its capacity from the table of
  `packages/contracts/src/archiveCapacity.ts` less the sum of
  `GET /stamps/{id}/buckets`. A copy fits when that room holds what is left to
  copy with the sizing margin (`archiveStampFits`); one that does not pauses as
  `batch` before it posts. A chunk already on the stamp takes no room. Each
  stamp is shown with the node that holds it, as the manager's inventory names
  it in its `archiveBatches`.
- **Estimates.** Before any copy, each quality's chunks come from its bitrate
  and length with the parity a segment adds, the cost range from them, and the
  time from the rate the last archive measured (`archive_rate`).
- **Funds.** The catalogue node's chequebook, as the manager's inventory reads
  it, is checked before copying and every minute while it copies. Under
  `ARCHIVE_CHEQUEBOOK_FLOOR_BZZ` the job pauses as `funds`. A chequebook that
  cannot be read, or funding not set up, lets the copy go on, and the log says
  so once until the reason changes. A finished job
  records what the chequebook went down by, which the catalogue's own writes
  share.

### The one place

An export and an archive never run together. Each takes one advisory lock when
it starts, or takes the place again, and looks at the other's table under it
(`src/domain/jobPlace.ts`). An export holds the place in every state but done;
an archive in every state but done, `awaiting_purchase`, or paused by a user.
A user's pause gives the place up, so an export can run meanwhile, and Resume
takes it again once it is free (`409 archive_refused`, problem `busy`, while an
export holds it).

### States and pauses

| State               | What happens                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `measuring`         | every chosen quality's playlist and segment roots are read                                     |
| `awaiting_purchase` | a new stamp was asked for: the job waits for a user to confirm one, holding no place           |
| `buying`            | the manager was asked for the stamp                                                            |
| `waiting_usable`    | the stamp is bought, and the job waits until it is usable and the manager lists it as writable |
| `copying`           | each quality is copied in turn, under its own tag                                              |
| `verifying`         | every chunk was posted, and the job waits for Bee to push them                                 |
| `paused`            | stopped with a reason, until a user decides                                                    |
| `waiting`           | the stream went live again; the job carries on once it is a recording again                    |
| `done`              | every chosen quality is complete, or complete with reduced protection                          |

| Pause reason | When                                                                                                                                                                                                                     | What a user can do                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `user`       | someone pressed Pause                                                                                                                                                                                                    | resume, cancel                                   |
| `unreadable` | a playlist, a segment root, or a data or intermediate chunk could not be read                                                                                                                                            | resume (tries again), cancel                     |
| `live`       | the stream went live again                                                                                                                                                                                               | wait, cancel                                     |
| `batch`      | the stamp is not listed, not usable yet, expired, unread by the manager, on a node that is the catalogue node no longer, mutable, full or lacks room, or a new one is not writable thirty minutes after it was asked for | resume, use another stamp, buy a new one, cancel |
| `node`       | the catalogue node did not answer, or another node was designated                                                                                                                                                        | resume, cancel                                   |
| `funds`      | the catalogue node's chequebook is under the floor                                                                                                                                                                       | resume, cancel                                   |
| `problem`    | anything else, in the message: a tag that stopped moving, a purchase that failed                                                                                                                                         | resume, cancel                                   |

**Cancel** deletes the job; what was copied stays on Swarm, and its qualities
show as partial. **Use another stamp** starts every quality not done over on
it, and leaves what was copied on the first stamp as an incomplete copy there.
It is refused (`nothing_to_archive`) onto a stamp that holds an archived copy of
a quality the job still copies. A restart carries on with a job left
measuring, buying, copying or verifying.

### Buying a stamp

A buy choice is the depth, the days, a label and the cost the confirm step showed.
The admin prices it again at the price the manager's inventory reads now, and a
cost that differs is refused as `price_moved`, with the new cost, so what is
spent is what a user confirmed. `archiveBuyProblem` checks the rest, the
catalogue node's wallet included. The purchase is then written to
`archive_stamp_purchases`, one under way at a time, before the manager is asked,
under the id the manager knows it by, so asking again never buys twice. It is a
batch purchase of purpose `archive`, immutable and replacing no batch
(`POST /api/admin-funding/batch-purchases`). The route waits a moment for the
manager's first answer: a manager with no purchase route is answered as
`purchases_not_offered`, another operation under way on the catalogue node as
`not_now`, in the manager's own sentence when its 409 carries one, and a check
of the manager's as `purchase_refused`, each leaving the purchase failed and
nothing bought. A purchase the manager answers as failed is failed in Bee's
words, read from the status route, when it gives any. A purchase the manager takes is followed in
the background: its status is read until the batch is usable, and a status read
that answers `unknown_request` says the manager never received it, so the next
look asks again under the same id.

An archive that waits in `awaiting_purchase` proposes a stamp in its summary:
the measured chunks, the smallest depth that holds them with the margin, the
default days, the cost now and what the wallet lacks of it. A user confirms
one at `POST /api/archive/:id/confirm-purchase`, naming the archive the buy
dialog was opened for, which takes the place and asks the manager; a refusal in
that moment leaves the archive waiting for a confirm. A confirm that names
another archive than the current one, as when another user cancelled it and
started a new one meanwhile, is refused as `not_now` before anything is
recorded or asked of the manager. The job copies onto its new stamp once the stamp is usable and the
manager lists it as writable. The manager may list a new stamp while Bee still
has it pending, and then the job keeps waiting. After thirty minutes without,
it pauses as `batch`, saying why when the manager's record has a reason, such
as a stamp not usable yet.

### Removing a stamp

An archive stamp that has run out is removed from the Stamps tab with
`DELETE /api/archive/stamps/:batchId`. The admin forwards it to the manager's
funding API (`DELETE /api/admin-funding/archive-batches/:batchId`) with the
user's name. The list stays the manager's: the admin stores nothing about the
removal beyond its audit entry. The manager reads the stamp from its node now
and takes off its list only one the node reports expired or gone, or whose
deployment is gone, by the rules of the Remove on its own settings page. A stamp with time left, one whose node did not answer, a manager
older than the route and one that could not be asked are refused as
`remove_refused`, in the manager's sentence when it gives one. The manager
pushes its catalogue stamp record at once, and the stamp leaves the tab once
that record arrives. The copies on it then read as expired, as for any stamp
the record lists no more whose end has passed. Nothing changes on Swarm or on
the chain, and adopting the batch again in the manager brings it back.

### List only archived qualities

`streams.archived_only` (migration 026). On, the stream's catalogue entry lists
the qualities that play from an archive stamp alone, and every entry written
for it after keeps to that (`PublishService.listArchivedOnlyWith`). It is
offered for a recording with several qualities once one is archived. Turning it
rewrites a listed stream's entry. With no quality archived any more, the entry
lists every rung, as with the switch off, and never none. A copy on a stamp the
manager no longer lists is `unlisted` and counts as archived, until the end last
read for its stamp passes, and then it is `expired` and counts as archived no
more. That end is `stream_archives.stamp_expires_at` (migration 029): each
catalogue stamp record stored gives every copy on each archive stamp it lists
the record's `observedAt` plus the stamp's `ttlSeconds`, or its `observedAt`
for a stamp read expired or gone, so the latest reading wins, later after a
top-up and sooner after a dilution. A stamp whose time to live was not read
keeps the end it had, and a copy made again onto another stamp has none until
a record lists that stamp. A catalogue stamp record without `archiveBatches`
reads no copy as expired or unlisted.

### Routes

| Method | Path                                | Answer                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/archive`                      | `ArchiveCurrentResponse`: the archive on the server, as the user asking sees it, or null                                                                                                                                                                                                                                                                               |
| POST   | `/api/archive/:id/actions`          | `ArchiveActionRequest` in (`pause`, `resume`, `wait`, `use_stamp`, `buy_new`, `cancel`, `dismiss`), `ArchiveCurrentResponse` out; `409 archive_refused` (`not_now`, `busy`, `stamp_unusable`) when it does not apply now, 404 when gone                                                                                                                                |
| POST   | `/api/archive/:id/confirm-purchase` | `ArchiveBuyChoice` in, `ArchiveCurrentResponse` out; `409 archive_refused` (`not_now`, also when `:id` is not the current archive, `busy`, `price_moved`, `purchase_refused`, `purchases_not_offered`)                                                                                                                                                                 |
| GET    | `/api/archive/stamps`               | `ArchiveStampsResponse`: the archive stamps with their room, the purchases still under way, and what a buy needs                                                                                                                                                                                                                                                       |
| DELETE | `/api/archive/stamps/:batchId`      | 204 once the manager removed the archive stamp, one that has run out, from its list ([Removing a stamp](#removing-a-stamp)); `409 archive_refused` (`remove_refused`) with the sentence why, 400 for a path that is no batch id                                                                                                                                        |
| POST   | `/api/archive/stamp-purchases`      | `ArchiveBuyChoice` in, 202 `ArchiveStampPurchase` out; `409 archive_refused` (`not_now`, `price_moved`, `purchase_refused`, `purchases_not_offered`) when it cannot start                                                                                                                                                                                              |
| GET    | `/api/archive/stamp-purchases/:id`  | `ArchiveStampPurchase`                                                                                                                                                                                                                                                                                                                                                 |
| GET    | `/api/archive/streams`              | `ArchiveStreamsResponse`: the streams with an archive, for the Archive page                                                                                                                                                                                                                                                                                            |
| GET    | `/api/streams/:id/archive`          | `ArchiveOptionsResponse`: the qualities with their state and estimates, the stamps that fit and those holding a copy, what the catalogue chequebook can pay now (null unread), why none can start now (none for a stream whose every quality is archived, which a further copy can still start on), and the archive on the server. `409 test_stream` for a test stream |
| POST   | `/api/streams/:id/archive`          | `ArchiveStartRequest` in, 202 `{ archive }` out; `409 archive_refused` (`busy`, `not_finished`, `no_node`, `no_stamp`, `stamp_unusable`, `nothing_to_archive`, `purchase_refused`). `409 test_stream` for a test stream                                                                                                                                                |
| PUT    | `/api/streams/:id/archive/listing`  | `ArchiveListingRequest` in, `ArchiveOptionsResponse` out. `409 test_stream` for a test stream                                                                                                                                                                                                                                                                          |

A stream's options answer two lists of archive stamps from one reading:
`stamps`, those a new copy can go onto, and `holdingStamps`, every listed stamp
that holds a copy of the stream, whole or not, each once, whatever its state,
such as full, left on a node that is the catalogue node no longer, or expired.
The stream's archive card warns from the second when one runs out soon.

The stream list and a stream's own answer carry `archive`, a
`StreamArchiveSummary`, for a stream with anything copied.

The audit log records `archive.start`, `archive.pause`, `archive.resume`,
`archive.wait`, `archive.use_stamp`, `archive.buy_new`, `archive.cancel`,
`archive.purchase.request`, `archive.listing` and `archive.stamp.remove` by the user, and
`archive.paused`, `archive.quality.done`, `archive.done`,
`archive.purchase.usable` and `archive.purchase.failed` by the system.
`archive.start`, `archive.pause`, `archive.resume`, `archive.wait` and
`archive.cancel` name the job's stamp as `batchId`, null for a new one;
`archive.use_stamp` and `archive.buy_new` name the stamp chosen and the one
before as `previousBatchId`. `archive.start` lists in `furtherCopies` the
qualities it copies that are archived on another stamp already.
`archive.stamp.remove` names the stamp removed as `batchId`. The log names the
stamp the same way.

## Uploading a video

A user uploads a video file into an upload stream, a stream of its own with no
stage, and the admin turns it into a recording on Swarm that viewers play as
they play any recorded stream. The code calls it an import, as the opposite of
an export. `src/domain/import/` is the code;
[the design](../../../docs/architecture/vod-upload.md) says why it is shaped
this way.

- **One job at a time.** An import takes the place an export and an archive
  take ([The one place](#the-one-place)), from its start until it is done, a
  user's pause included, because its file waits in the buffer.
  `stream_imports` (migration 040) holds at most one row.
- **The buffer.** The file waits in `EXPORT_DIR/<import id>/upload`, with the
  segments of one quality beside it while that quality is cut and posted. An
  import keeps 10% of the disk free, as an export does. At boot, and with no
  import on the server, the folders neither the export nor the import names
  are deleted.
- **The check.** Once the file is whole, ffprobe reads it, and each quality
  picked is planned: the file's own, copied when it can be, and the lower rungs
  re-encoded. A rung that is not under the file's top rung is dropped. The
  archive stamp's room is held against all of them before anything is cut:
  the file's own bytes for a copied quality, the rung's bitrate and the sound
  over the video's length for a re-encoded one. The check, and the last step
  again, pause the import as `problem` when its stream has come to belong to
  another address than the one the import writes its feeds under.
- **One quality at a time.** A quality is cut into the buffer, the stamp's room
  is checked again with the bytes of its segments, and its segments are posted
  under a Bee tag of its own through the push window
  (`ARCHIVE_PUSH_WINDOW_CHUNKS`). They leave the buffer before the next quality
  is cut. A lower quality is cut where the file's own segments start, so every
  quality has the same segments.
- **On Swarm.** A quality is on Swarm when its tag's `synced` and `seen`
  together equal its `split`. A tag the node forgot, or a `split` under the one
  read after the last post, has the quality cut and posted again. Then each
  quality's playlist and, for a ladder, the master are written into slot 0 of
  their feeds, signed with the brand key, and the store's last step gives the
  stream its recording, its renditions and an archive row per quality on the
  stamp. The buffer is emptied.
- **Publish when done.** A start that chose it (`publish_when_done`, migration 042) has the import publish the stream once it is done, after `import.done`,
  as the system actor `import`, through the publish a person does with Publish.
  A publish that fails leaves the import done and the stream a draft that holds
  its recording, logged at warn; nothing pauses or tries again, and a person
  publishes it on its page. The panel tells the two apart by the stream's
  status, which the import's summary carries.

An import never fails. Anything that stops it pauses it with a reason, and a
user decides.

| Pause reason | When                                                                                                                        | What a user can do                |
| ------------ | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `user`       | someone pressed Pause                                                                                                       | resume, cancel                    |
| `file`       | the file is no video the admin can take, in ffprobe's words                                                                 | replace the file, cancel          |
| `disk`       | the free disk is short of a quality's segments, or ffmpeg ran out of room                                                   | resume, cancel                    |
| `batch`      | the stamp lacks the room, is full, or can be written no longer                                                              | use another stamp, resume, cancel |
| `node`       | the catalogue node does not answer, or none is designated                                                                   | resume, cancel                    |
| `funds`      | the catalogue node's chequebook is under `ARCHIVE_CHEQUEBOOK_FLOOR_BZZ`                                                     | resume once it is funded, cancel  |
| `problem`    | anything else, in the message: ffmpeg failed, a quality came out with another number of segments, a tag that stopped moving | resume, cancel                    |

**Use another stamp** writes the whole recording onto it, every quality from
its first segment, with the file still in the buffer. It starts again at the
check, which holds the new stamp's room against the whole recording before
anything is posted onto it. **Cancel** deletes the
import's row and its buffer; the chunks already posted stay on the stamp for
the stamp's life, and the stream takes a new upload. A restart carries on with
an import left working, after the last segment in its ledger.

| Method | Path                           | Answer                                                                                                                                                                                                                                                                        |
| ------ | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/streams/:id/import`      | `ImportOptionsResponse`: the largest file a start takes now, the qualities it may name, whether it deletes a kept export file, and why none can start                                                                                                                         |
| POST   | `/api/streams/:id/import`      | `ImportStartRequest` in: the file's name, size and last change, the archive stamp, the qualities, and `publishWhenDone`, a boolean, false when left out. `ImportCurrentResponse` out. `409 import_refused` with the problem when none can start                               |
| GET    | `/api/import`                  | `ImportCurrentResponse`: the import on the server, as the user asking sees it, or null                                                                                                                                                                                        |
| PUT    | `/api/import/:id/file?offset=` | one part of the file, 4 MiB at most. `ImportPartAnswer` out; a part at another offset is answered `409 import_offset` with the offset the next part starts at                                                                                                                 |
| POST   | `/api/import/:id/actions`      | `ImportActionRequest` in: `pause`, `resume`, `replace_file`, `use_stamp`, `cancel` or `dismiss`. `ImportCurrentResponse` out, null after a cancel. `409 import_refused` (`not_now`, `no_stamp`) for an action that cannot be done now, `404 import_not_found` once it is gone |

The audit log records `import.start`, `import.pause`, `import.resume`,
`import.replace_file`, `import.use_stamp`, `import.cancel` and `import.done`,
each with the stream, the file's name and size, and the stamp. `import.start`
carries `publishWhenDone`. A pause the import decided on is an `import.pause`
by the system, with its reason.

## Lost recordings

A recording lives on Swarm only while a batch that stamped it has time left.
The Streams page checks the recordings and removes the lost ones:
`src/domain/recordings/`, with each check in `recording_checks` and
`recording_check_streams` (migration `031`).
[The admin's architecture page](../../../docs/architecture/web2-admin.md#lost-recordings),
"Lost recordings", is the design.

**A check** is started by a person, and one runs at a time for the whole admin.

- **Which streams.** Every stream that holds a finished recording
  (`manifest_index` set), asked the one rule, `recordingSkipReason`. A live
  stream, one inside its restart window, one with an export or an archive under
  way, and a stream a removal kept as a draft for its export file, until it
  changes: an edit, a publish or going live, are left unjudged. The rule also
  leaves out a stream its input marks as a test, and the admin marks none.
- **What it reads**, through the catalogue node: each recording's own playlist
  (a ladder's master), and each quality's playlist and the first 64 KiB of its
  first segment. A stream with no ladder is one quality, itself.
- **Three rounds.** What failed is read again 10 minutes later, twice
  (`RECORDING_CHECK_ROUND_GAP_SECONDS`, `RECORDING_CHECK_ROUNDS`).
- **The result.** **Lost**: the master failed in every round, or every quality
  did. **Partly lost**: some quality did and another read. Each stream is asked
  the rule again before it is judged.

**A healthy node.** A round starts, and its failures count, only while the
catalogue node answers `GET /peers` with 4 peers or more
(`RECORDING_CHECK_MIN_PEERS`). Otherwise the check stops with no result and says
why. The rounds run in the process, so the next boot stops a check left
running, with "The admin restarted while the check ran."

**The mark.** A finished check sets `streams.recording_verdict` (`lost` or
`partly_lost`) and `recording_checked_at` on each stream it judged so, and
clears them on one that read. The stream list shows them as `recording` and
`recordingCheckedAt`. A `live` report clears them.

**The removal** takes the lost recordings of the latest finished check, for six
hours after it ended (`RECORDING_CHECK_VALID_SECONDS`). It takes only the
check's own list, in any order.

- Each is asked the rule again and read once more. One that may not be judged
  now, holds no finished recording now, or reads now is kept and named with the
  reason; one that reads now also loses its mark.
- The node's peers are read again after those reads and before anything is
  written; under the floor the removal refuses and nothing is removed.
- The rest leave the catalogue in one write: `PublishService.takeOffCatalogue`
  claims each as an unpublish does and leaves it a draft.
- One the server keeps a finished export file of stays, as a draft. Every other
  is deleted.
- Each removal is recorded on its row of the check.

**Routes**, behind the session:

- `GET /api/recordings/check`: the latest check, `startRefusal` and
  `removalRefusal` (`RecordingCheckResponse`). The node's peers are read at most
  every 15 seconds for it.
- `POST /api/recordings/check`: starts a check. `409 recordings_refused` with
  the sentence when one runs, or when no catalogue node is designated, the node
  does not answer, or it has too few peers.
- `POST /api/recordings/lost/removal` with `{ checkId, streamIds }`: answers
  `{ removed, unlisted, kept, feedIndex }`. `409 recordings_refused` with the
  sentence when:
  - the check is not the latest, is not done, or is too old;
  - it lists no lost recording, or another set;
  - the catalogue cannot be written (its batch has run out: buy a new catalogue
    batch first);
  - or the node is not healthy.

  A body that names no check or stream ids gets `400`.

**Audited** as `recording.check.start`, `recording.check.finish` (`done` with
the counts, or `stopped` with why), `recording.lost.delete` and
`recording.lost.unlist`. Each carries the check's id, and a removal the
catalogue's feed index.

## Notifications

The channels the admin sends its notices on, set on the Notifications page: email through Brevo, Slack and Telegram.
`notifications.ts` in common names the paths and the shapes, and
[docs/architecture/notifications.md](../../../docs/architecture/notifications.md) is the design. One set of channels
serves the whole admin, and every signed-in user sees and changes it. Each route needs a session, and each write the
same-site check as well.

A channel's secret, the email service's API key, Slack's webhook URL or Telegram's bot token, is kept in
`notification_channels` (migration 035) encrypted with AES-256-GCM under a key derived from `BRAND_WALLET_SECRET`
(`src/domain/notifications/channelSecrets.ts`). Without that secret no channel can be saved or tested. No answer, log
line or audit row holds a secret: the view says a channel is saved, and a failure's sentence has the secret cut out.

| Method | Path                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/notifications`                         | `NotificationsView`: `available`, false without `BRAND_WALLET_SECRET`, and every channel in the order email, Slack, Telegram, saved or not: whether it is saved and on, its settings, who saved it and when, when it last took a notice, why its last notice failed and when, how many notices wait for it, and when its last test went out and why it failed                                                                                                                                                                          |
| PUT    | `/api/notifications/channels/:kind`          | `{ password, settings, secret }` in, behind the password as a send: `401 invalid_credentials` when it is wrong, `429 too_many_attempts` once locked out. Then `400 validation_error` with a sentence each from `channelSettingsProblems` and `channelSecretProblem`, and `409 notifications_unavailable` without `BRAND_WALLET_SECRET`. A secret that is null, empty or left out keeps the saved one, and is refused for a channel that has none. A first save switches the channel on, and a later one keeps its switch. The view out |
| PUT    | `/api/notifications/channels/:kind/enabled`  | `{ enabled }` in, with no password: switches a saved channel on or off. Off drops the notices that wait for it. `409 channel_not_saved` for a channel never saved. The view out                                                                                                                                                                                                                                                                                                                                                        |
| POST   | `/api/notifications/channels/:kind/test`     | no body: sends a test notice that says who asked for it and when, on the saved channel, on or off, with its saved settings and secret. One a minute at most on a channel: `429 test_too_soon` with `retryAfterSeconds` and `Retry-After`. `409 channel_not_saved`, and `409 notifications_unavailable` without `BRAND_WALLET_SECRET`. `{ sent, error, view }` out. It sets the channel's `lastTestAt` and `lastTestError` alone: a test counts as no notice                                                                            |
| DELETE | `/api/notifications/channels/:kind`          | with no password: removes the channel with its secret and the notices that wait for it. The view out                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/api/notifications/channels/telegram/chats` | `{ secret }` in, with no password: Find chat id. Reads, with Telegram's `getUpdates`, the chats that wrote to the bot within the last day, with the token typed or, when `secret` is null, empty or left out, the saved one. `400 validation_error` for a typed token `channelSecretProblem` refuses; with none typed, `409 notifications_unavailable` and `409 channel_not_saved`. `{ chats, error }` out: each chat's `id`, `kind` and `name`, the latest first, or why Telegram could not be asked. Nothing is changed or audited   |

`:kind` is `email`, `slack` or `telegram`, and any other is `400`. A write is audited with the user's name:
`notification.channel.save` with the channel, the settings saved and whether its secret was `set`, `replaced` or
`kept`, `notification.channel.enabled` with the switch, `notification.channel.remove`, and `notification.channel.test`
with whether it went out and why not. A refusal is not audited, and neither is the removal of a channel never saved.

Every notice the admin tries on a channel is recorded in `notification_sends` (migration 037), through
`SentNoticeRepository`, and the Funding page's History tab reads it
([docs/architecture/funding-history.md](../../../docs/architecture/funding-history.md), "Notices"). A notice has one row
on a channel: its title and text as the channel was last handed them, what it tells of, when it was raised, `sent` once
the channel took it or `failed` with the reason of its last try, how many times the channel was tried, and the first and
the last try. The notification dispatcher records a try where it tries a channel: in `notify` for each channel that is
on, and for a waiting notice tried again, whose text starts with the line that says when it was raised. A try is found
again by what the notice tells of: the channel's latest row of the same subjects, in any order, last tried less than a
day before it. A failed try counts on that row while it failed, and a taken one turns it `sent`. Any other try makes a
row, so a notice sent again after its channel took it, as a daily repeat is, makes a new one, and so does a try a day or
more after its row's last try. A try that cannot be recorded is logged and stops no send. A test notice is in the audit
log alone.

## Migrations

The schema is the files in `src/migrations/`, named `NNN_name.sql`. They are
applied in order, each inside a transaction, at every boot before the API
listens, and recorded in `_migrations` (`src/domain/Database.ts`) by file name
alone, so a database that already applied a file never runs it again. To change
the schema, add a file. Never change an applied file's SQL. A corrected comment
is harmless. `pnpm build` copies the folder into `dist`.

| File                                    | What it holds                                                                                                                                                                                             |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `001_init.sql`                          | `users`, `sessions`, `streams` and `feed_writes`, with the reason for each table in its header                                                                                                            |
| `002_stream_state.sql`                  | what the uploader reports on `streams`: `manifest_index`, `duration_seconds`, `live_since`, `ended_at`                                                                                                    |
| `003_feed_writes_identity.sql`          | `feed_writes.feed_owner`, `feed_topic` and `reference`, and the unique index on owner, topic and index ([Where the next index comes from](#where-the-next-index-comes-from))                              |
| `004_stream_renditions.sql`             | `stream_renditions`, one row per rung of a stream's ABR ladder                                                                                                                                            |
| `005_auth_users.sql`                    | `users.is_admin` and `last_login_at`, the username rule, and the session columns of the sliding clock                                                                                                     |
| `006_stream_content_edits.sql`          | `content_edited_at` and `entry_content_edited_at`, behind `hasUnpublishedEdits`                                                                                                                           |
| `007_audit_log.sql`                     | `audit_log` ([Audit log](#audit-log))                                                                                                                                                                     |
| `008_streams_user_id_set_null.sql`      | removing a user keeps the streams they drafted, with `user_id` set to null                                                                                                                                |
| `009_stages.sql`                        | `stages`, the record without the passphrase and the token, which sit in columns of their own, and `stage_retirements`, retirements of stages never stored                                                 |
| `010_catalogue_stamp.sql`               | the single-row `catalogue_stamp`                                                                                                                                                                          |
| `011_streams_stage.sql`                 | `streams.stage_id`, the stage a stream is broadcast on                                                                                                                                                    |
| `012_stages_admin_token_index.sql`      | the index an uploader's own token is looked up by                                                                                                                                                         |
| `013_catalogue_writes.sql`              | the batch the catalogue is written with, on `catalogue_stamp`, and the exact bytes and batch of every write, on `feed_writes` ([Where the catalogue is written](#where-the-catalogue-is-written))         |
| `014_catalogue_moves.sql`               | `catalogue_moves`, and the batch each write and each thumbnail was last uploaded under ([Moving the catalogue](#moving-the-catalogue-to-another-batch))                                                   |
| `015_brand_wallet.sql`                  | the single-row `brand_wallet`: the address and the encrypted key ([The brand wallet](#the-brand-wallet))                                                                                                  |
| `016_funding_transfers.sql`             | `funding_transfers`, the journal of the sends from the brand wallet ([Funding transfers](#funding-transfers))                                                                                             |
| `017_funding_node_pins.sql`             | `funding_node_pins`, the node wallets an operator confirmed                                                                                                                                               |
| `018_funding_stamp_operations.sql`      | `funding_stamp_operations`, the journal of top-ups and dilutions ([Stamp operations](#stamp-operations))                                                                                                  |
| `019_funding_chequebook_operations.sql` | `funding_chequebook_operations`, the journal of chequebook deposits and withdrawals ([Chequebook operations](#chequebook-operations))                                                                     |
| `020_funding_chequebook_mined.sql`      | that journal's `mined`, whether a submitted move is mined and waits for its block to be final                                                                                                             |
| `021_console_settings.sql`              | the single-row `console_settings`, the look this host's console starts in ([The console's look](#the-consoles-look))                                                                                      |
| `022_streams_finished.sql`              | `streams.finished_at`, when a stream was finalized, and a partial index on `ended_at` for the streams still in their restart window ([Finalizing a stream](#finalizing-a-stream))                         |
| `023_stream_exports.sql`                | `stream_exports`, the one export on the server, and `stream_export_dismissals`, who closed a finished export's widget ([Exporting a recording](#exporting-a-recording))                                   |
| `024_stream_exports_save_chosen.sql`    | `stream_exports.save_chosen`, whether a user chose Save what's read, whose join finishes even while the stream is live ([Exporting a recording](#exporting-a-recording))                                  |
| `025_stream_archives.sql`               | `stream_archives`, one row per stream and quality: that quality's copy on an archive stamp ([Archiving a recording](#archiving-a-recording))                                                              |
| `026_streams_archived_only.sql`         | `streams.archived_only`, the "List only archived qualities" switch                                                                                                                                        |
| `027_archive_stamp_purchases.sql`       | `archive_stamp_purchases`, each archive stamp asked of the manager, written before it is asked, one under way at a time                                                                                   |
| `028_archive_jobs.sql`                  | `archive_jobs`, the one archive on the server, with `archive_job_items`, `archive_job_segments` (the resume ledger), `archive_job_dismissals` and `archive_rate`, the last rate a job measured            |
| `029_stream_archives_stamp_end.sql`     | `stream_archives.stamp_expires_at`, when a copy's stamp runs out as the latest catalogue stamp record that listed it read it ([List only archived qualities](#list-only-archived-qualities))              |
| `030_batch_purchases.sql`               | `batch_purchases`, each batch bought on the Stamps tab, written before the manager is asked, one under way per node, and `catalogue_moves.cleared_thumbnails` ([Buying a new batch](#buying-a-new-batch)) |
| `031_recording_checks.sql`              | the checks of the recordings, the streams each listed with their readings and verdicts, and `streams.recording_verdict` and `recording_checked_at` ([Lost recordings](#lost-recordings))                  |
| `039_stream_links.sql`                  | `streams.links`, the other places a stream can be watched, a JSON array of `{ label, href }` that starts empty on every row                                                                               |
| `040_stream_imports.sql`                | `streams.upload` and its check `streams_upload_no_stage`, and `stream_imports`, the one upload on the server, with its qualities, segments and dismissals ([Uploading a video](#uploading-a-video))       |
| `041_chequebook_low_warning.sql`        | `stamp_auto_topup_settings.chequebook_warning_plur`, 1 xBZZ on a saved row, and the `chequebook_low` warning, which names a node by `node_id`, one per node ([Stamp auto top-up](#stamp-auto-top-up))     |
| `042_stream_import_publish.sql`         | `stream_imports.publish_when_done`, whether an upload publishes its stream once it is done ([Uploading a video](#uploading-a-video))                                                                      |

## Audit log

Every signed-in user can act on every stream, so each mutation leaves a row in
`audit_log` (migration 007) saying who did it, and the same fact as a line in
the log, actor first (`[Publish] alice published "Opening keynote" (topic …):
draft → published at feed index 12 (3 entries)`). A state or rendition report
logs two lines, its own and the republish it caused (`[Publish] the uploader
republished …`). A rendition report whose write failed logs only the failure.
The line is at info, except a reconcile that wrote and the boot repair, which
are at warn, and failures, which are at error. Titles are written as JSON
strings, with U+2028 and U+2029, DEL and the C1 controls, and the
bidirectional controls escaped as well, all of which JSON leaves as they are
(`quoteForLog` in `src/utils/logText.ts`). A title cannot carry a line break
into the log for any reader, nor reorder what its line appears to say.

| Column                          | What it holds                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `at`                            | when the row was written, just after the mutation                                                                                                                                                                                                                                                                                              |
| `actor_kind`                    | `operator` (a signed-in user), `uploader` (the uploader's internal routes), `manager` (the manager's stage routes) or `system` (the boot repair, the CLI, a funding refresh, the restart window's sweep)                                                                                                                                       |
| `actor_user_id`, `actor_name`   | the operator's id and username at the time. The id goes null if the user is removed, the name stays. For `system`, `actor_name` is the reason (`boot`, `cli`, `funding`). For the uploader and the manager it is null                                                                                                                          |
| `action`                        | see below                                                                                                                                                                                                                                                                                                                                      |
| `stream_id`, `topic`            | the stream, with no foreign key so a deleted stream's history stays                                                                                                                                                                                                                                                                            |
| `status_before`, `status_after` | the stream's status before and after the action. Every stream action fills both, with the same status on both sides when nothing moved (an edit, a thumbnail, a key rotation, a republish, a rendition report), except that `stream.create` has no before and `stream.delete` no after. `feed.reconcile` and the `user.*` rows leave both null |
| `details`                       | JSON: changed fields, feed index and what that write published, rung, error message, target username. Never a key, hash or token                                                                                                                                                                                                               |

The actions: `stream.create`, `stream.update` (only when a field actually
changed. A save of an unchanged form is logged, not audited), `stream.stage`
(a draft moved to another stage, or on or off one, `details: { from, to }`),
`stream.delete`, `stream.thumbnail.set`, `stream.thumbnail.clear` (only when
there was an image to remove), `stream.key.rotate`, `stream.finish` and
`stream.finish.window` ([Finalizing a stream](#finalizing-a-stream)), `stream.publish`,
`stream.republish` (only a publish of a live or recorded stream. Publishing one
that is already `published` records `stream.publish` with
`published → published`), `stream.unpublish`, `stream.publish.failed`,
`stream.unpublish.failed`, `stream.state.live`, `stream.state.vod`,
`stream.rendition.report`, `feed.reconcile` (only when it wrote),
`stream.publishing.reset` (boot), `user.add`, `user.remove`,
`user.sessions.revoke`, `user.password.change`. A `stream.publish` or
`stream.republish` row carries `feedIndex`, `entryCount` and `written`, which
is false for a republish whose entry the catalogue already carried: nothing
was written, and `feedIndex` is the index the feed stood at. A state or
rendition report is one row, carrying the feed index of the republish it
caused, or the publish error when that write failed. The republish adds none
of its own. That republish reads the row and the ladder again when its turn at the
publish mutex comes, so a later report stored in the meantime is what it
publishes, as it should be. Beside `feedIndex` the row therefore says what
the write published. A state report's row has `entryStatus`, the status the
entry was written with, and `entryRecording`, the `index` and `duration` the
entry lists, null unless it is `vod`. A rendition report's row has
`entryRung`, the report's rung as the write carried it. Where these differ
from what the report itself carried (`status_after`, or `index` and
`duration`), the write published something stored after the report, with one
exception: a finished rung that reports again without an index, on the same
topic, keeps the index and duration it finished with (the merge above), so
its row shows `index` and `duration` null beside a finished `entryRung`
although nothing came after it. A rendition report never moves the status,
so its row names one status on both sides: the one its write saw, or, when
the write failed, the one the row had when the report arrived. A repeated
`live` report (the uploader retries) writes one row per report, because
each is a report the row accepted. A failed publish or unpublish carries the
error, and `feedIndex` when the gateway had already taken the write, which
means the entry is on the catalogue although the row says it is not. A failed
hand republish of a live or recorded stream is recorded as
`stream.publish.failed` with `{ error, republish: true }` and the status it
stayed in on both sides, and never carries a `feedIndex`. Refusals (404, 409)
are not recorded: nothing moved.

The manager's pushes are audited only when something that matters moved,
since one arrives every 30 seconds per stage: `stage.register` (a stage first
stored), `stage.change` (its manager, owner, ingest host, ports or RTMP flag,
SRT passphrase, uploader token or token kind changed. `details.changes` has
`{ from, to }` for each, and `"set"`, `"removed"` or `"changed"` for the
passphrase and the token, never their values), `stage.retire`,
`stage.unretire` (a retired stage pushed again after its retirement),
`catalogue.stamp.set`, `catalogue.stamp.change` (another batch, node, Bee API
address or manager, the address only as `"changed"`) and
`catalogue.stamp.clear`. Each is also a line at info (`[Stages] the manager
registered stage "Main stage" (stage 5f0c…): …`). `stage.retire` and
`catalogue.stamp.clear` carry the manager's `observedAt`. A push that changes
nothing else, a record kept out as older and a second retirement or clear log
at debug and write no row. A retirement or clear the admin does not take
because it holds a newer record, and one kept for a stage or stamp it never
stored, log at info and write no row either: nothing it held moved. The stage
is in `details.stageId`. The rows have no `stream_id`.

The Funding page's actions ([Funding transfers](#funding-transfers)):
`funding.pin` (one row per pin request, `details.pins` with each node's id,
label, the address pinned and the one it replaced), `funding.transfer.request`
(one row per send, with its `bulkId`, the wallet it is sent from and each
item's request id, node, label, kind, amount, address, nonce and hash),
`funding.transfer.sent` (an item the manager took), `funding.transfer.confirmed`
and `funding.transfer.failed`, each with the item's send, request id, node,
label, kind, amount, address, nonce, hash, state, error and block. The operator
is the actor of a pin, a request, and of whatever their send's relays learned.
`system` with the reason `funding` is the actor of what a refresh learned. No
row carries the password, a signed transaction or a key. The stamp operations
([Stamp operations](#stamp-operations)): `funding.stamp.request` (one row per
stamp bulk, with its `bulkId`, its `kind`, the price of postage a top-up was
worked out at, or null for a dilution, and each item's request id, node,
label, batch, days or steps, expected and new depth, amount per chunk and
cost), and `funding.stamp.confirmed` and `funding.stamp.failed`, each with the
item's bulk, request id, node, label, batch, kind, days, steps, depths,
amount, cost, hash (null for an operation the manager confirmed from the
chain), state and error. The operator is the actor of a request and of what
its relays learned, though they end after the request answered. `system`
with the reason `funding` of what a refresh learned. The chequebook
operations ([Chequebook operations](#chequebook-operations)), likewise:
`funding.chequebook.request` (one row per chequebook bulk, with its `bulkId`,
its `targetPlur`, and each item's request id, node, label, direction, amount
and the available balance the move was worked out from), and
`funding.chequebook.confirmed` and `funding.chequebook.failed`, each with the
item's bulk, request id, node, label, direction, amount, target, that
available balance, hash, state and error. The batch purchases
([Buying a new batch](#buying-a-new-batch)): `funding.purchase.request`,
`funding.purchase.bought`, `funding.purchase.restart`, `funding.purchase.skip`,
`funding.purchase.check`, `funding.purchase.release`, `funding.purchase.done`
and `funding.purchase.failed`, each with the purchase's id. Exporting a recording adds the
`export.*` actions ([Exporting a recording](#exporting-a-recording)), each with
the export's id and rendition, and archiving one the `archive.*` actions
([Archiving a recording](#archiving-a-recording)), each with the archive's or
the purchase's id.

The log can also hold `console.theme.set` rows, which older versions of the
admin wrote for each change of the host's default look
([The console's look](#the-consoles-look)), with `details: { from, to }`.
Nothing writes them now, and the stored ones stay in the log.

**A failed audit write never fails the operation.** The row is written after
the mutation it describes, which has already happened by then. The failure is
logged as `[Audit] could not record …` and the request answers as it would
have.

Nothing in the API reads it. With `psql`:

```sql
-- the last fifty things anyone did
SELECT at, actor_kind, actor_name, action, topic, status_before, status_after, details
  FROM audit_log ORDER BY at DESC LIMIT 50;

-- the history of one stream, deleted or not
SELECT at, actor_name, action, status_before, status_after, details
  FROM audit_log WHERE stream_id = '<stream id>' ORDER BY at;
```

`feed.reconcile` rows are not about one stream and have no `stream_id`. The
topics they removed, added and updated are in `details`. Nor are the manager's:

```sql
-- the history of one stage
SELECT at, action, details FROM audit_log
 WHERE actor_kind = 'manager' AND details ->> 'stageId' = '<stage id>' ORDER BY at;
```

**The audit log is never pruned.** Nothing deletes from `audit_log`, so it grows
for the life of the database.

**The fields an edit changed are read, not locked.** `stream.update` compares
the row read before the UPDATE with the one it returns, so two edits racing can
each be recorded against the other's starting point.
