# Configuration reference

## Plans

Each Cloudflare Workers plan has its own policy file: its application
defaults, admission rates, feature-switch defaults, and the included usage
the account-usage stop compares against. `PLAN` in `src/budget.ts` selects
one, and must match the account's plan.

| File | Plan | Features on by default |
| --- | --- | --- |
| [`src/plans/paid.ts`](../src/plans/paid.ts) (selected) | Workers Paid, $5/month | `activity` (typing), presence (user status, with push), live text (with `PUBLIC_ORIGIN` and `UPLOAD_SIGNING_KEY`), email sign-in (with `AUTH_EMAIL_FROM`) |
| [`src/plans/free.ts`](../src/plans/free.ts) | Workers Free | presence (user status, with push) |

The paid plan starts from the free one and raises only what Paid's included
usage pays for, sized against its monthly allowances divided by 31 days with
headroom. Paid includes 16 times the SQL rows written and 160 times the rows
read, so the SQL ceilings rise tenfold, and posts, registrations, admissions,
history pages, and member listings with them. History keeps the latest
4,000 records in SQLite and 80,000 more in the D1 history tier where it is bound
(80% of limits of 5,000 and 100,000),
instead of 24 hours (see [History retention](#history-retention)),
with daily cleanup, and uploaded files are kept 120 days to match; the database
watermarks rise to 768 MiB (1 GiB hard), a fifth of the 5 GB-month included.

Paid includes only a third of Free's Durable Object requests (1 million a
month against 100,000 a day), so frame budgets move less: the daily frame
budget rises by half and the server-wide frame minute doubles. The total
connection limits stay; guest connections and admissions per address rise so
that two browsers on one address can each sign in. The header of
`src/plans/paid.ts` gives the worst case of each allowance.

To switch plans, import the other plan in `src/budget.ts`, then run the
commands below. The generated rate-limiter blocks and edge rules follow the
plan's admission rates. The calibrated ceilings that reference defaults (open
sockets, identities, limiter records, processed frames, global posts,
registrations, SQL ceilings, database watermarks) follow the selected plan too.

## Editing the deployment budget

`src/budget.ts` and the plan files are the source of truth for application
defaults, resource ceilings, maintenance reserves, and admission rates. The
Worker, standalone store, and protocol parser all consume the selected plan's
defaults. Resource ceilings reference those defaults rather than repeating
numeric allocations. Separate calibrated parser, payload, and memory bounds
remain in `src/budget.ts`; increasing them requires reviewing their consumers
and repeating cost calibration.

After changing the policy, run from the repository root:

```sh
npm run budget:generate
npm run typecheck
npm test
```

Commit the policy and generated changes together. Generation updates the marked
rate-limiter binding blocks in both Wrangler files and the edge-rule definitions
in `docs/edge-rules.generated.json`. It does not contact Cloudflare. Tests,
typechecking, and both supported deployment commands reject stale generated
configuration. Application defaults are imported directly and need no generated
copy. Use Node.js 24 (`.node-version`).

`ADMISSION_BUDGET.requestsPerIpMinute` defaults to 20 attempted handshakes per
minute (10 with the Free budgets), before calling the DO. This leaves retry
headroom over the 12 accepted connections per IP per minute (5), since a refused
upgrade is followed by a status probe. `/` and `/ws` share a bucket. IPv4-mapped addresses
share their IPv4 bucket; native IPv6 shares a /56. Missing or failed limiter
bindings reject admission with 503. Exhaustion returns 429 and `Retry-After`.
The binding is approximate and local to each Cloudflare location, not a global
daily counter. NAT users share this limit. Development, production and
production's [Previews](guide.md#previews) (`[[previews.ratelimits]]`) use
distinct limiter namespaces; additional deployments must use distinct namespace
IDs too (`npm run budget:check` refuses a shared one).

Two more limits, counted only for attempts their address's own limit let
through, stop the per-address limit from being multiplied:

- `requestsPerIpv6PrefixMinute` (180; Free: 30) is shared by a native IPv6 /48 at one
  location, across all its /56s. One host can hold a whole /48, which would
  otherwise give it 256 address limits. Past it, attempts get 429.
- `objectRequestsPerLocationMinute` (1,000; Free: 200) is shared by every
  address at one location: at most that many attempts a minute pass from
  there to the Durable Object. Each costs a Durable Object request, while a
  rejection before it costs only a Worker request. It is twice a reconnect of
  every open connection, so a deploy or a wake does not reach it. Past it,
  attempts there get 503 with `Retry-After: 60`, while other locations go on.
- `liveReadsPerLocationMinute` (1,000; Free: 200) is the same for reads of
  live text `url`s, kept apart (the `LIVE_READS` binding), so a crowd reading
  one text never spends the connection attempts at its location.

Generation refuses a per-address limit below `connectionAdmissionsPerIpMinute`,
a /48 limit below the per-address one, and a location limit below the /48's
or `openConnections`.

`ACCOUNT_USAGE_POLICY` in `src/budget.ts` defines the lightweight account-usage
stop. The Durable Object refreshes after about 1,000 incoming events, no more
often than once per minute, and treats a snapshot older than five minutes as
stale. Set `ACCOUNT_ID` and the read-only `ACCOUNT_ANALYTICS_TOKEN` secret on a
deployment to enable it. Without both values, local application limits remain
active and no analytics request is attempted. Refresh failures retain the last
successful snapshot and retry with backoff; they do not pause the service.
Set the token with `npx wrangler secret put ACCOUNT_ANALYTICS_TOKEN --config
wrangler.production.toml`; never put the token in Wrangler vars or source code.

The snapshot is account-wide and delayed. Each plan file's `account` sets the
daily allowances: Free's own daily ones, or Paid's monthly included usage
divided by 31 days, so stopping inside each day's share keeps the month inside
what the plan includes. Incoming WebSocket messages, which analytics report as
`hibernation` invocations, count as a twentieth of a request on Paid, as it
bills them, and as a whole one on Free. On Paid it also reads usage since the
start of the calendar month against the plan's `monthly` allowances.

On a plan that fails closed (Free), the stop is at 90% of any daily
allowance or of stored bytes. On a plan that bills past its inclusions
(Paid), the stop is in dollars: `src/pricing.ts` prices the month's usage
past each inclusion at Cloudflare's list prices (rounded up to whole billing
units, as Cloudflare does), and the server stops when the overage added
today passes `BILL_CAP_DAY` (default $5) or the month's passes
`BILL_CAP_MONTH` (default $25), on top of the $5 plan. Today's share is
prorated, so a day that only crosses into a billing unit (a whole $4.50 of
R2 Class A, as Cloudflare rounds it) counts what it used of it. A day well past its
31st share of the month costs nothing while the month stays inside its
inclusions, so a busy day no longer stops the server. Set either variable
in `wrangler.production.toml` as a dollar amount (`"0"` stops at the first
billed unit); a value that is not one fails startup.

At its stop line the object persists a stop, rejects new connections, and
closes live sockets once. A daily stop holds for that UTC day, and a monthly
one (`monthly.*` on Free, the month's bill cap on Paid) for that calendar
month, even while a refresh in the new day is pending or failing. `/status`
shows the estimated bill for the month ($5 plus the overage, by resource),
the overage added today, and both caps. This is an early-stop signal, not an exact remaining-quota meter:
analytics lag, sampling, and other account workloads can still cause an
earlier or later platform limit.

The optional Free WAF rate rule uses `edgeRequestsPerIpWindow`,
`edgeWindowSeconds`, and `edgeBlockSeconds` from the same file. Its counting and
blocking windows must both be 10 seconds on Free. It is generated disabled because
it applies across hostnames in the zone. See [edge admission operations](edge-admission.md)
before applying rules or deploying changed budgets.

Changing these files never changes the account plan, and the budgets cannot
guarantee availability under attack.

## Budget guard

Workers Free refuses work past its allowances. Workers Paid bills it instead,
and Cloudflare offers no spending cap (budget alerts only send email, a day
late). Application limits cannot bound traffic that never gets past the entry
Worker, since every request that reaches the Worker is billed, even one it
rejects. The budget guard (`src/budget-guard.ts`) is the stop for that:

- The production Worker's cron trigger runs it every minute. It reads the
  account's usage for today and for the calendar month so far, the same way
  the account-usage stop does (above).
- While the estimated overage passes the bill cap (`BILL_CAP_DAY` for the
  day, `BILL_CAP_MONTH` for the month; see the account-usage stop above), it
  turns on the zone custom rule `apron_budget_stop`, which blocks
  `server.apron.chat` (and, with uploads, `media.apron.chat`) at the edge.
  Blocked requests never invoke the Worker and are not billed. It turns the
  rule off once the overage is back under both caps: at the next UTC day for
  the day's cap, or the next month for the month's. The worst a billing
  cycle can cost is the plan plus two months' caps ($55 at the defaults),
  plus what runs up during the minute or so analytics lag behind. It touches no other rule, so
  `apron_admission_off` stays yours to use by hand.
- **Admin alert.** When the guard or the flood trip (below) turns the rule
  on or off, when the server changes tier or an action's breaker opens or
  closes (see [Server tiers](#server-tiers)), at the day's first storage
  overrun, and when the database passes half its high-water mark (384 MiB
  of 768 on Paid; the size is read from the SQL handle, no query, at most
  hourly an instance from an alarm, and the told-once flag is one `_meta` row; told
  again only after the size falls under 40%), and when long room
  descriptions fill `roomMetadataTotalBytes` (at the first save it refuses,
  naming the public rooms holding the most past the minimum; told again only
  after a later save's check sees the total under 75%), the server posts a public message in `general` as the `admin`
  user that mentions and pushes to every user with the `admin` role (up to
  `wakesPerMessage`, 10); see
  [SPEC section 10](../SPEC.md#10-degradation-and-public-demo-behavior).
  Give yourself the role (`/admin <user_id>`) and allow notifications in your
  client to get it on your phone; muting `general` or choosing `dnd`
  silences it. An alert that fails is logged (`trigger_notice_failed`) and
  never undoes what it tells of.
- The monthly allowances are Worker requests, Worker CPU, Durable Object
  requests and duration, SQL rows read and written, and Workers Logs bytes
  (estimated; below), plus R2's free tier for uploads: Class A and Class B operations (each day
  also stopping at a 31st of the month) and 10 GB stored.
  A billing cycle overlaps at most two calendar months, so stopping each month
  at one half keeps any cycle inside the included usage.
- If usage or the rule cannot be read, the rule keeps its state and the guard
  logs an error (`budget_guard_*` events). It never turns the stop off
  without a successful reading.
- **Flood trip.** Analytics arrive minutes late, so the Worker also watches
  for floods itself. On every request it picks a random number; one request
  in `floodSampleEvery` (20) is counted, after the response, against the
  `FLOOD_WATCH` rate limiter, which allows `floodRequestsPerColoMinute / floodSampleEvery`
  (60) a minute at each Cloudflare location. Past it, that Worker turns the
  rule on at once. Counting writes nothing; the one write is turning the rule
  on, and each isolate tries at most once a minute. The trip writes a hold of
  `holdSeconds` (5 minutes) into the rule's description, as the attack pause
  does (`[attack hold until …]`): the guard keeps the rule on until it passes,
  long enough for analytics to show the flood and the daily or monthly stop
  to take over, and lifts it once passed even while analytics cannot be read,
  so an outage never leaves a flood's stop on. A trip while the rule is
  already on changes nothing. A flood still going trips it again within a
  minute of the lift, so the stop lasts as long as the flood, at the cost
  of about a minute of it (12,000 requests or so) each time, while a burst
  from one address costs everyone five minutes. These settings are in the
  plan's `edgeStop`.
- **Log sampling.** Every invocation writes a Workers Logs event. From
  2026-12-01 logs bill by the GB ([Cloudflare Observability
  pricing](https://developers.cloudflare.com/observability/pricing/): 50 GB
  ingested and 10 GB-month stored a billing cycle, then $0.25 a GB and $0.10
  a GB-month); until then by the event (20 million a month, then $0.60 a
  million). Production keeps one in ten (`head_sampling_rate = 0.1`).
  Analytics do not report log bytes, so the guard estimates them from
  invocations with the plan's `logEstimate`: every entry Worker request at
  8 KiB and every Durable Object invocation at 2 KiB, above the 6.3 KB and
  1 KB measured on the demo, times the sampling rate. `npm run budget:check`
  refuses a production config that samples more than the estimate assumes.
  The request stops come long before this one; it is a backstop.
- **Metrics.** Logs are sampled, so rare events can be missed and totals are
  estimates. The production config also binds a Workers Analytics Engine
  dataset, `METRICS` (`apron_server_metrics`; a dataset belongs to the account
  and its points don't say which server wrote them, so give each server in an
  account a name of its own, in `METRICS_DATASET` too, and pass it to
  `npm run usage:report` as `--dataset`), and `src/metrics.ts` writes one
  unsampled data point per event worth counting: stale connections closed
  (`stale_close`: `pinged` or `unpinged`, and the origin), upgrades whose
  client hung up before the answer (`upgrade_abandoned`: the entry Worker
  closed the connection the object had accepted, which otherwise keeps the
  object awake for up to hours), alarms (`alarm`:
  `light` for status changes only, or `full`), pushes delivered (`push`:
  `sent`, `failed` or `gone`), storage overruns and accounting closing and
  reopening (`accounting`: `overrun` with the operation and its rows, as the
  log line `accounting_overrun` says; `uncertain` with what failed, as
  `accounting_closed` says; or `recovered`), tier changes (`tier`: the new
  tier and the one before), throttle trips (`throttle`: the trigger and the
  method refused; see Server tiers), admin alerts (`admins_notified`), the edge
  stop turning on or off (`edge_stop`: `guard` or `flood`, or `lifted`), the
  database's occupied bytes (`db_bytes`, valued by the size, from a full
  alarm at most once an hour, about daily on a quiet server, so a day may
  have none; take the max, not the sum: its trend toward the storage
  watermarks), anything that took 5 seconds or more (`slow`,
  `src/stalls.ts`: the object's own `handler` by event, the wait behind
  earlier changes `queue` and a change's own run `mutation`, `r2` by
  operation, `push`, the account usage reading `analytics`, and the storage
  flush after each alarm `storage`; summed a minute at a time like refusals,
  so `double1` is a count, `double2` the worst and `double3` the total
  milliseconds), an instance in memory 3 minutes or more without hibernating
  (`awake`, then every 15 minutes, at most four points an hour: what it had
  in flight, how many of its sockets are guests, not signed in yet or past
  their sign-in deadline, and how many it closed that the runtime still
  lists with the minutes since the oldest of those opened, its age in
  minutes, the events it handled since the last point and its open sockets;
  few events with something in flight is a stall, many is traffic), active
  users (`active`: `read` at a connection's sign-in or its first frame of a
  UTC day, `write` at its first new message of the day, at most one of each
  a connection a day, with the tier, `registered`, `guest` or `bot`, and the
  user_id, or for a guest, whose id is new at each sign-in, `g:` and an HMAC
  of its address key under a key derived from `UPLOAD_SIGNING_KEY`, stable
  across days but not traceable to an address without that secret (no guest
  is recorded without it); count distinct users for daily, weekly and monthly
  active users; the dataset is internal, read only with the account's API
  token), sign-ins by method (`sign_in`: `passkey`, `email`, `ethereum`,
  `bluesky` or `invite`, a sign-up invite; then `new` for a new account,
  `login` for one that existed or `add` for a sign-in added to an account;
  not who; an `ext:oauth` client's counts when its code buys a token; not a
  session or token that a client keeps and presents again at each connection,
  an `/invite-reset` token, nor a guest, which `active` counts), each registered
  user's logged leave of a room (`membership_left`:
  how, `self` for a `room_leave` from one of their own connections,
  `removed` for `/kick` or a `room_leave` with another user's `user_id`, or
  `bot_sweep`; the room_id; the user_id; the remover's user_id, empty
  unless `removed`; the acting connection's origin, `none` without one;
  and the membership record's log_id, so a "left" line can be traced to
  what caused it, which the record itself does not say; internal like
  `active`, never sent to clients), uploads refused with `415`
  (`upload_refused`: the declared type, `none` without one, then
  `declared` if the type is refused or `contents` if the bytes are), and refusals (`refusal`, `src/refusals.ts`): `error` for a JSON-RPC error (a
  `retry_after` by its message and `data.reason`, any other by its name
  alone, since those messages may name users) with the method when the
  server knows it, else `other`; `close` for a policy close, with its code
  and reason (a sign-in timeout on a connection that never sent a frame,
  not even a ping, is `silent`: its client may have gone during the
  upgrade); and `http` for a refusal the object answers before an upgrade,
  with its status and message and `upgrade`, `probe`, `live_write` or
  `live_read`. Refusals the entry Worker answers by itself (the attempt
  limits, a full or paused server it already knows of) are not counted. A
  refusal's first in a minute is written at once and its repeats summed
  into one point when the minute has passed, so its `double1` is a count and
  a flood of refusals writes no more than a quiet minute (64 kinds a minute
  at most, the rest summed as `overflow`). Each point
  is `blob1` the event, `blob2` onward its details and `double1` its
  value. Writing never awaits or throws, and without the binding nothing is
  written. Workers Paid includes 10 million data points a month; this server
  writes a few thousand a day, refusals at most 130 a minute, and slow waits
  at most two a minute per kind and detail even while every event is slow. `npm run usage:report -- --days 3` (with
  `CLOUDFLARE_ACCOUNT_ID` and a `CLOUDFLARE_API_TOKEN` that has Account
  Analytics Read) prints each UTC day's Durable Object awake time, billed
  duration, peak sockets and busiest hour from GraphQL analytics, and each
  hour awake for 30 minutes or more; the counters from the dataset, each
  day's largest database size, the slow waits by kind, the latest long-awake
  instances, active users who read and who wrote by tier, each day and over
  the last 7 and 30 days, sign-ins by method (new accounts, logins, and
  sign-ins added to an account), emails sent and failed by kind, and the
  refusals by kind, reason and
  method. An
  admin's `/status` also shows active users (read / wrote) today, over the
  last 7 days and over the last 30, and the day counting began while that is
  within the 30, read back with four small queries through the
  Analytics Engine SQL API (`ACCOUNT_ID`, `ACCOUNT_ANALYTICS_TOKEN`, whose
  Account Analytics Read covers it, and `METRICS_DATASET`), or why they are
  unavailable.

Set it up once per deployment:

1. Create `apron_budget_stop` (disabled) from
   [the generated definition](edge-rules.generated.json), as described in
   [edge admission operations](edge-admission.md). The guard only turns an
   existing rule on and off.
2. Create an API token with **Zone > WAF > Edit** on the `apron.chat` zone
   only, and store it with `npx wrangler secret put EDGE_STOP_TOKEN --config
   wrangler.production.toml`. `ZONE_ID` is a Wrangler var.
3. Keep `ACCOUNT_ID` and the `ACCOUNT_ANALYTICS_TOKEN` secret set.

`npm run deploy` refuses a plan with monthly allowances unless the production
config has the minute cron trigger and `ZONE_ID`. It cannot see secrets or the
live rule, and the guard only logs when it cannot work, so check after
deploying: an admin's `/status` reads the rule with the guard's own zone and
token and shows **Edge stop** as on, off, or **not working** with the reason
(a missing var or secret, a missing rule, or the API's refusal). The Worker's
logs record the same as `budget_guard_unconfigured`, `budget_guard_rule_missing`
and `budget_guard_rule_failed`, one in ten of them with log sampling.

What the guard cannot promise:

- **A few seconds of every flood are billed.** A request past the included
  usage costs about $0.49 a million from 2026-12-01 (request $0.30, about a
  millisecond of CPU $0.02, and a tenth of a 6.3 KB log event, $0.16 to
  ingest and $0.015 to keep a week); $0.38 before, when that tenth of a log
  event cost $0.06. Each calendar month stops at half
  its allowance plus whatever arrives before the stop takes effect, so a
  billing cycle that straddles two calendar months can be billed for two such
  windows. A flood is stopped within the rate limiter's detection (1,200
  requests at one location, a second or less at flood rates) plus the rule
  change reaching the edge, taken here as 30 seconds: at 100,000 requests a
  second, two windows cost about $2.95, and the cost grows with the rate.
  An attack spread thinly enough to stay under 20 requests a second at every
  location (a few thousand a second in all) is left to the minute guard and
  its analytics lag of about six minutes: about $2.30 for two windows. These
  are worst cases for sustained attacks that Cloudflare's own DDoS mitigation
  does not catch.
- **Open sockets.** The edge rule stops new requests, not WebSockets already
  open. The Durable Object's own account-usage stop closes them when it next
  refreshes, and its per-connection limits bound them until then.
- **Previews.** The server's [Previews](guide.md#previews) run no crons,
  and are counted with everything else; `apron_budget_stop` blocks their
  hosts (`*.previews.apron.chat`) with the server's. Each Preview's Durable
  Object has the plan's daily budgets of its own.
- **Other Workers.** Allowances are account-wide. The guard counts every
  Worker's usage but blocks only this server. Another Worker reachable on
  `workers.dev` or preview URLs, where zone WAF rules do not apply, can still
  run up the bill; turn those off for Workers that do not need them (this
  server's production config must, or `npm run deploy` refuses it).
- **The public bucket.** Upload views go straight to R2's public domain,
  not through the Worker, so the flood trip does not see them. A flood of
  requests for images not in Cloudflare's cache, such as made-up keys, is
  billed as R2 Class B reads ($0.36 a million) past the free 10 million a
  month, until the minute guard's analytics show it: about $2.60 at 10,000
  requests a second, or about $26 at 100,000, for two six-minute windows.
  `apron_media_invalid` blocks query strings, other methods, and paths
  outside `f/`, `a/` and `e/`, so cached images cannot be bypassed.
- **Other products** on the account (KV, Queues, and so on) are not
  measured.

## Uploads

With the Workers Paid budgets, registered users attach images, voice clips and,
where `MEDIA_NOSNIFF` is set (step 6), Markdown files to messages and set avatars (protocol §4.8, cap `embed:upload`; see
[SPEC section 4.3](../SPEC.md#43-uploads-and-avatars)). The plan's `uploads`
in `src/plans/paid.ts` sets the limits:

| Setting | Value |
| --- | ---: |
| `maxFileBytes` (an attached image, voice clip or Markdown file) | 5 MB |
| `maxAvatarBytes` | 256 KB |
| `maxEmojiBytes` (a custom emoji's image, `/emoji add`) | 256 KB |
| `maxEmoji` (custom emoji in the catalog, kept until removed) | 500 |
| `uploadsPerDay` (server-wide, avatars and custom emoji included; counted when a write is claimed) | 500 |
| `uploadsPerUserDay` (counted when an upload starts) | 30 |
| `writeWindowSeconds` | 10 minutes |
| `fileRetentionSeconds` | 120 days |
| `avatarRetentionSeconds` | 60 days |
| `avatarRefreshSeconds` | 30 days |
| `lifecycleLagSeconds` | 1 day |
| `storedBytesCap` | 5 GB |

Uploads turn on once the bucket, the signing key and the two origins (below)
are set; set up all of these first:

1. **Bucket.** Create an R2 bucket named `apron-media` (the `MEDIA` binding
   in `wrangler.production.toml`). Deploying fails while it does not exist.
2. **Lifecycle rules.** On the bucket, delete objects with prefix `f/` 120 days
   after upload and prefix `a/` 61 days after upload. They must be at least
   `fileRetentionSeconds` and `avatarRetentionSeconds` (a day more leaves
   R2's asynchronous deletes a margin); the server deletes expired objects
   itself, so a longer rule only keeps them longer. Add no rule for
   `e/`: custom emoji images (`e/<id>`), their catalogs (`e/c/<sha256>.json`)
   and the server's avatar (`e/<id>`, `/server avatar`) stay until the
   server deletes them.
3. **Public domain.** Connect the custom domain `media.apron.chat` to the
   bucket (bucket Settings, Custom Domains), and keep its `r2.dev` URL
   disabled, since WAF rules do not apply there.
4. **Cache.** Add a Cache Rule for `media.apron.chat` marking requests
   eligible for cache and respecting the origin's cache headers, and turn on
   Smart Tiered Cache. Object keys have no file extension, which Cloudflare
   does not cache by default; without the rule every view is a billed R2 read.
5. **Signing key.** `openssl rand -base64 48 | npx wrangler secret put
   UPLOAD_SIGNING_KEY --config wrangler.production.toml`. Rotating it
   invalidates `write_url`s already issued.
6. **Edge rules.** Update `apron_invalid_request` and `apron_budget_stop`,
   and create `apron_media_invalid` and `apron_media_nosniff`, from
   [the generated definitions](edge-rules.generated.json). With uploads,
   `apron_invalid_request` lets `write_url` requests (`PUT` and `OPTIONS` on
   `/w/`) through, `apron_budget_stop` blocks the media host too,
   `apron_media_invalid` allows `f/`, `a/` and `e/`, and
   `apron_media_nosniff` (a Response Header Transform Rule) sends
   `X-Content-Type-Options: nosniff` with every file the bucket serves.
   Once that rule is on, set `MEDIA_NOSNIFF = "true"` in
   `wrangler.production.toml`: only then are Markdown files kept as
   attachments, since without `nosniff` any page could load an uploaded text
   as a script from the media host.
7. **CORS.** Clients fetch the custom emoji catalog, and Markdown files to
   preview them, with `fetch()`, from their own origin, so the bucket needs a CORS policy (bucket Settings, CORS
   Policy) that allows `GET` and `HEAD` from the client origins, `*` for a
   server that admits any origin as this one does:

   ```json
   [{"AllowedOrigins": ["*"], "AllowedMethods": ["GET", "HEAD"], "MaxAgeSeconds": 86400}]
   ```

   Images and audio load without it; only `fetch()` needs it. Keep the
   methods to `GET` and `HEAD`: `apron_media_invalid` blocks the rest, a CORS
   preflight included, and a plain `GET` needs none.

An admin can turn uploads off and on again with `/toggle uploads`, without a
deploy: new connections stop being offered `embed:upload`, and new
attachments, avatars and custom emoji are refused until it is turned back on.

**Custom emoji** (extension `ext:emoji`; see
[SPEC section 4](../SPEC.md#extension-extemoji)). A registered user with the
role `admin`, `mod` or `friend` adds one with `/emoji add :name:` and one
image attached, and removes one with `/emoji remove :name:`. Each change
publishes a new catalog to the bucket at `e/c/<sha256>.json`. Emoji images
count against `uploadsPerDay`, the user's `uploadsPerUserDay`, and
`storedBytesCap`, for as long as they stay: at most 500 of 256 KB, 125 MB.
The server's avatar (`/server avatar`, below) is kept the same way, one image
of at most `maxAvatarBytes`.

`MEDIA_ORIGIN` (`https://media.apron.chat`) and `PUBLIC_ORIGIN`
(`https://server.apron.chat`, where `write_url`s point) are Wrangler vars;
`npm run deploy` refuses a plan with uploads that lacks them or the bucket
binding.

**Cost bounds.** At the caps, uploads stay within R2's free tier:

| Resource | Worst case | Free tier |
| --- | --- | --- |
| Storage | 5 GB (the byte cap, including a day of lifecycle lag) | 10 GB-month |
| Class A (writes, avatar refreshes) | about 16,000 uploads and a few thousand refreshes a month | 1 million a month |
| Class B (views that miss the cache) | about once per object per data center a week (attachments are cached 7 days and kept 120; avatars a day at the edge, a week in browsers) | 10 million a month |

Upload writes and their claims use the Worker and Durable Object allowances
above: two Durable Object requests and one Worker request each, at most
500 a day. Deletes are free.

## Live text

Live text (protocol §4.8.3, caps `embed:terminal` and `embed:append`): a
sender streams a terminal or an append with an HTTP `PUT` to a `write_url`,
and readers `GET` its `url` as it grows
([policy](policy.md), [limits](limits.md#live-text)). It needs no R2 and no
other service: the Durable Object holds each text in memory while it
streams. It is configured where the plan has a `liveText` policy and the
deployment sets `PUBLIC_ORIGIN` and the `UPLOAD_SIGNING_KEY` secret (the
same key signs upload and live `write_url`s), and on where the plan's
`features.liveText` or `LIVE_TEXT` says so; an admin's `/toggle livetext`
turns it off and on without a deploy (texts already streaming finish).

| Setting | Workers Paid | Workers Free | Ceiling |
| --- | ---: | ---: | ---: |
| On by default (`features.liveText`) | yes | no | |
| `maxSeconds` (streaming time from the `PUT`; at it the text ends) | 120 | 120 | 120 |
| `moderatorMaxSeconds` (the same for the role `admin` or `mod`) | 300 | 300 | 300 |
| `writeWindowSeconds` (an unused `write_url` expires) | 120 | 120 | 300 |
| `terminalKeepBytes` (a terminal's `output`, `keep_last`) | 32 KB | 16 KB | 32 KB |
| `maxInputBytes` (one `PUT` in all; at it the text ends) | 2 MB | 1 MB | 4 MB |
| `appendMaxBytes` (an append adds at most this, and never past `maxTextBytes`) | 4,096 | 4,096 | `maxTextBytes` |
| `startsPerUser` (a burst, then this many per `startWindowMinutes`; a guest's by IP) | 3 | 3 | `startsPerIp` |
| `startsPerIp` | 6 | 6 | |
| `startWindowMinutes` | 10 | 10 | a day |
| `startsPerUserDay` | 20 | 10 | `startsPerDay` |
| `startsPerDay` (server-wide) | 100 | 30 | 500 |
| `concurrent` (open texts server-wide, unused `write_url`s included until they expire) | 4 | 2 | 8 |
| `readersPerText` (at once) | 200 | 5 | 200 |
| `readers` (at once, every text together) | 400 | 10 | 400 |
| `readersPerAddress` (at once, every text together, from one address) | 16 | 3 | `readersPerText` |

A reader costs one billed request however long it streams, and its bytes
nothing; what bounds readers is the object's memory, so only readers at
once are limited. Reads over a text's life are not counted: the attempt
limiters bound reconnects, and a text streams 300 seconds at most. Chunks are shared by
all of a text's readers, and one more than 256 KiB behind is dropped, so
each reader holds about a copy of what its text kept when it joined and its
stream's buffers: about 100 KiB at worst, 40 MB at `readers`' ceiling,
beside the 32 MiB of socket queues in the object's 128 MB.

One user has one live text open at a time, an unused `write_url` included
until it expires (an expired one frees its slots at once, though the alarm
ends its message later),
and each start also counts as a post. The starts are `live` rows in
`principal_limits` (the user's or a guest's IP's, the IP's, and the
server's), like any other limiter; the open texts are one `_meta` row
(`live_texts`), read once a wake and kept in memory. A text whose instance
was evicted or redeployed while it streamed is ended, with its embed
removed, by the next instance's first live text work or by the alarm at its
time limit plus 30 seconds. Readers and the writer are counted against the
Worker's per-address and IPv6 /48 attempt limiters, as connections are; the
writer against the per-location one too, and readers against their own
location share (`liveReadsPerLocationMinute`, the `LIVE_READS` binding), so a
crowd reading a text cannot spend the connection attempts there. The entry
Worker repeats a read refusal the object marked (`Apron-Live-Refused`: a
text, or the server, full of readers, or a text ended) without asking it
again or spending attempts; one address's own limit is not marked.
The time limit is a one-shot timer that exists only while its `PUT` does;
nothing else of live text keeps the object awake.

Each value can be lowered for a test or an incident with a
`LIVE_TEXT_<KEY>` variable in uppercase snake case, such as
`LIVE_TEXT_MAX_SECONDS=30` or `LIVE_TEXT_CONCURRENT=1`; values past the
ceilings above fail the configuration check. The cost of the defaults is in
the [cost report](cost-report.md#live-text). In production, the edge rule
`apron_invalid_request` must let live text through, and
`apron_write_streaming` must stream its writes rather than buffer them (see
[edge admission](edge-admission.md)).

`TERMINAL_VIEWER_URL` is the page a browser goes to when it opens a
terminal's `url` as a page: `https://terminal.apron.chat/` unless set, and
none when set empty (`TERMINAL_VIEWER_URL=""`), when browsers get the plain
text too. An `https` viewer is none for an `http` `PUBLIC_ORIGIN`, such as
`wrangler dev`'s, since the viewer reads only `https`. The `url` goes in
the fragment, which never reaches the viewer's host. It must be an http(s) URL without a fragment or
user info, or the configuration check fails.

## Email sign-in

Email sign-in (protocol §4.11; [SPEC section 5](../SPEC.md#email-sign-in))
sends a six-digit code, and a link when the client's request carries
`state`, to sign in, sign up, or add the address to an account. It is on in
`wrangler.production.toml`; your own deployment has it off until you:

1. **Onboard a sending domain.** In the Cloudflare dashboard, under
   **Compute** > **Email Service** > **Email Sending**; the domain must use
   Cloudflare DNS. It adds SPF, DKIM, bounce and DMARC records, so check
   first for a DMARC record of your own. A new account starts with a small
   daily quota. Do this before the first deploy with email on: Wrangler
   doesn't check the domain, and until it is onboarded every request for an
   email fails with "Email could not be sent, try again later".
2. **Bind it**, in the Wrangler file:

   ```toml
   [[send_email]]
   name = "EMAIL"
   ```

3. **Set `AUTH_EMAIL_FROM` and `AUTH_EMAIL_SERVER`** in `[vars]`. Mail comes
   from the first, named with the server's title.

To turn it off, remove `AUTH_EMAIL_FROM`. Accounts keep their addresses and
sessions, but one whose only sign-in is an address can't sign in again until
email is back.

The limits are the plan's `email` policy (`src/plans/paid.ts`), each
replaced by its variable:

| Variable | Workers Paid | At most |
| --- | ---: | ---: |
| `AUTH_EMAIL_SENDS_PER_DAY` (the server's) | 190 | |
| `AUTH_EMAIL_SENDS_PER_IP_DAY` (after a burst of 3, one a minute) | 10 | the server's |
| `AUTH_EMAIL_SENDS_PER_PREFIX_DAY` (an IPv6 /48's, across its /56s) | 30 | |
| `AUTH_EMAIL_SENDS_PER_ADDRESS_DAY` (to one address, whoever asks, `+tags` ignored) | 5 | the server's |
| `AUTH_EMAIL_PROPOSAL_SECONDS` (how long a code and link last) | 600 | 1,800 |
| `AUTH_EMAIL_MAX_FAILURES` (which cancel a request) | 5 | 10 |
| `AUTH_EMAIL_ADDRESSES_PER_USER` | 1 | 5 |

Workers Paid includes 3,000 emails a month, then $0.35 per 1,000
([pricing](https://developers.cloudflare.com/email-service/platform/pricing/)).
190 a day is at most 5,890 in a 31-day month, about $1.05 more; 96 a day
adds nothing. Telling an address that it was replaced on its account, or
removed, is outside these limits, at most one for each email that added an
address. The bill cap's estimate does not count emails.

A send that fails is logged as `email_send_failed` and counted in the
`email_failed` metric (`npm run usage:report`), each with what the email was
for (`sign-in`, `sign-up`, `add`, `replaced` or `removed`) and Cloudflare's error
code, such as `E_DAILY_LIMIT_EXCEEDED` or `E_ACCOUNT_SUSPENDED`. After a spam
report, or a bounce from a mailbox that doesn't exist, Cloudflare stops
mailing that address until you lift it
([suppressions](https://developers.cloudflare.com/email-service/concepts/suppressions/)).

`wrangler dev` with the binding writes each message to a local file instead
of sending it. The tests stand in for the binding.

## Server title, description and avatar

The `server` frame's `title`, `description` and `avatar` (protocol §3.1) say
which server this is in a client's list of servers. Each comes from the
first of these that sets it:

1. What an admin set with `/server` (protocol §4.1, its suggested
   convention), kept in the Durable Object's `_meta` rows (`server:title`,
   `server:description`, `server:avatar`) across restarts.
2. Its variable: `SERVER_TITLE`, `SERVER_DESCRIPTION` or `SERVER_AVATAR`
   (below). An empty one counts as unset.
3. For the description only, the default room `general`'s `description`,
   trimmed, while it is at most 500 bytes; a longer one is left out, not cut,
   since cut CommonMark can end mid-markup.

Otherwise the field is left out: without a title, clients show the server's
address. `AUTH_PASSKEY_RP_NAME` names the server only to passkey prompts.

An admin's `/server` shows the three and where each comes from;
`/server title <text>`, `/server description <text>` and `/server avatar`
(with one image attached) set one, and each without its argument clears it
(see [SPEC section 5, Admins](../SPEC.md#admins)). `/server avatar` needs
uploads, and is refused while they are toggled off; its image is kept like a
custom emoji (above). Each change sends every connection a new `server`
frame, and so does a `room_set` of `general` that changes its description
while that is the server's.

## Link preview media

A link embed's `og` is built by the client that posts it; the server never
fetches a URL (protocol §4.8.1, [SPEC section 4](../SPEC.md)). It keeps the
`og` text (`title`, `description`, `site_name`) and keeps `og.image`,
`og.video` and `og.audio` only when their `url` is `https:`, has no
credentials or port, and names a host `OG_MEDIA_HOSTS` allows; other media
are dropped. Every viewer's client loads a kept URL, so a host belongs on the
list only when whoever posts a link cannot read its access logs and it does
not redirect elsewhere: a big platform's own media CDN, not its main site,
and no shared hosting where anyone can run a server.

`OG_MEDIA_HOSTS` lists them comma-separated, as exact hosts or `*.` and a
host for its subdomains only, like `PUSH_HOSTS`; a standalone `*` keeps media
from any host, and an empty value keeps none. Unset, it is the image CDNs in
`DEFAULT_OG_MEDIA_HOSTS` (`src/config.ts`) below. To add hosts without
copying that list, set `OG_MEDIA_HOSTS_EXTRA` instead, written the same way:
its hosts are added to whatever `OG_MEDIA_HOSTS` gives, the defaults or a
list of its own, and a standalone `*` there allows any host.

| Service | Hosts |
|---|---|
| YouTube thumbnails and channel avatars | `i.ytimg.com`, `img.youtube.com`, `yt3.ggpht.com`, `yt3.googleusercontent.com` |
| Vimeo | `i.vimeocdn.com` |
| GitHub | `opengraph.githubassets.com`, `repository-images.githubusercontent.com`, `avatars.githubusercontent.com` |
| X/Twitter | `pbs.twimg.com` |
| Bluesky | `cdn.bsky.app` |
| Reddit | `i.redd.it`, `preview.redd.it`, `external-preview.redd.it` |
| Wikipedia | `upload.wikimedia.org` |
| Imgur | `i.imgur.com` |
| Twitch | `static-cdn.jtvnw.net` |
| Substack | `substackcdn.com` |

None of these serves a site's player pages, so `og.video` such as YouTube's
`https://www.youtube.com/embed/…` is dropped: a link keeps its thumbnail but
no inline player. Clients still sanitize and sandbox what they render. A
malformed list fails the configuration check. This list does not apply to
the `og` media the server itself builds when one of its own uploads
completes.

## Push

Mentions, replies, and messages in their private rooms wake registered users
through Web Push (protocol §4.9, push kind `webpush`; admins and mods may also
wake for every message in rooms they joined; see
[SPEC section 4.4](../SPEC.md#44-push)). Both plans have a `push` policy, set
in `src/plans/free.ts` with Paid's daily and per-sender caps raised in
`src/plans/paid.ts`:

| Setting | Workers Paid | Workers Free |
| --- | ---: | ---: |
| `pushesPerDay` (server-wide, one per registration woken) | 5,000 | 1,000 |
| `wakesPerMessage` (users with live registrations one message may wake) | 10 | 10 |
| `pushesPerSenderDay` (pushes one sender's messages may claim, delivered or not) | 200 | 50 |
| `pushesPerRecipientDay` (pushes one user may receive) | 100 | 100 |
| `joinedPushesPerRecipientDay` (pushes one moderator may receive only for `joined`, apart from `pushesPerRecipientDay` and charged to no sender) | 20 | 20 |
| `coalesceSeconds` (a user is woken for a room at most once in this window) | 60 | 60 |
| `joinedCoalesceSeconds` (the same for a push only for `joined`) | 300 | 300 |
| `unreadPushesPerRecipientDay` (pushes one user may receive for trigger `unread` that are not a message's, a moved read cursor or the count zeroed; apart from `pushesPerRecipientDay`, charged to no sender) | 50 | 50 |
| `unreadPushesPerDay` (all users' such pushes together, at most half of `pushesPerDay`) | 1,000 | 200 |
| `unreadCoalesceSeconds` (after such a push, the user's next waits this long, with the latest count and each room's latest read cursor) | 60 | 60 |
| `delaySeconds` (how long a message's wake waits before it pushes, so a user who comes back meanwhile is not pushed; `PUSH_DELAY_SECONDS` overrides it) | 30 | 30 |
| `subscriptionsPerUser` | 5 | 5 |
| `pushExpiryDays` (a registration not renewed this long is skipped, then deleted; `DORMANT_ACCOUNT_DAYS` replaces it when set, at least 2) | 7 | 7 |
| `registersPerUserMinute` (`push_register` requests per user, across reconnects) | 10 | 10 |
| `mutesPerUserMinute` (`status` `mute` and `me` `status` changes per user, together) | 6 | 6 |
| `ttlSeconds` (how long a push service keeps an undelivered push) | 1 day | 1 day |

The configuration check fails unless:

- `wakesPerMessage` times `subscriptionsPerUser`, the pushes one message may
  send, is at most 64, and `wakesPerMessage` is at most 32, the mentioned
  users one message looks up;
- `pushesPerSenderDay`, `pushesPerRecipientDay` and
  `joinedPushesPerRecipientDay` each fit `pushesPerDay`,
  `unreadPushesPerRecipientDay` fits `unreadPushesPerDay`, and
  `unreadPushesPerDay` is at most half of `pushesPerDay`;
- `coalesceSeconds` is at most a day, and `joinedCoalesceSeconds` is
  `coalesceSeconds` to a day;
- `registersPerUserMinute` and `mutesPerUserMinute` are at most 60, the
  per-type throttle bound;
- `delaySeconds` and `unreadCoalesceSeconds` are each at most 60, since
  their waits keep the object awake;
- the plan's `pushExpiryDays` is 2 to 90 (`DORMANT_ACCOUNT_DAYS`, which replaces it when set, is bounded by its own check), and `ttlSeconds` at most four weeks.

**Allowed push services.** `PUSH_HOSTS` lists the hosts a registration's
endpoint may name, comma-separated: an exact host such as
`fcm.googleapis.com`, or `*.` and a host for its subdomains only
(`*.push.apple.com` matches `api.push.apple.com`, not `push.apple.com`). A
standalone `*` allows any public host. Unset or empty, it is the browsers'
own push services: `fcm.googleapis.com` (Chrome, Edge on Android, and other
Chromium browsers), `*.push.services.mozilla.com` (Firefox),
`web.push.apple.com` and `*.push.apple.com` (Safari), and
`*.notify.windows.com` (Edge on Windows). `PUSH_HOSTS_EXTRA`, written the
same way, adds hosts to that list, the defaults or a list of its own,
without copying it. Any other endpoint is refused with
`invalid_params` "push service not allowed here", after the checks that
refuse IP literals, internal names, credentials and ports, which apply
whatever the list says. A malformed list fails the configuration check.
The list is checked again before each push, so narrowing it stops pushes to
registrations made under the wider one.

Push is off, and `server.push` absent, until a VAPID key pair
([RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)) and contact are set:

1. **Keys.** `node scripts/vapid-keys.mjs` prints a new P-256 key pair as
   `VAPID_PUBLIC_KEY=…` and `VAPID_PRIVATE_KEY=…`, unpadded base64url.
2. **Public key and contact.** Add `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT`
   (a `mailto:` address or `https:` URL push services may use to reach the
   operator) to `[vars]` in `wrangler.production.toml`. The public key is
   advertised to every client as `server.push.webpush.vapid_key`.
3. **Private key.** `npx wrangler secret put VAPID_PRIVATE_KEY --config
   wrangler.production.toml`, pasting the private key. Never put it in
   source.

Locally, put the three in `.dev.vars`. A malformed key or subject makes every
request fail its configuration check, and so does a private key that does
not match the public one: the check signs with one and verifies with the
other.

Browsers subscribe with the public key, so replacing the pair strands every
subscription: push services refuse pushes signed with the new key (with 403),
and clients must subscribe again. An old row goes at the first push its
service refuses with 403, or when its user's newer registration replaces it
or it expires, whichever comes first. Deleting the secret turns push off;
stored subscriptions stay, unused, until it is set again.

Pushes are outbound requests from the Durable Object, which no Worker or
Durable Object allowance counts and no edge rule needs to allow. Their SQL is
in the [cost report](cost-report.md#push); `/status` shows the day's pushes.

## Webhooks

Bots can be called instead of keeping a connection open: push kind
`webhook` (protocol §4.9.4, [SPEC section 4.4](../SPEC.md#44-push),
Webhooks). It is off, and `server.push.webhook` absent, until the
`WEBHOOK_SIGNING_KEY` secret is set; it needs neither VAPID keys nor the
plan's `push` policy, though `server.push` then carries only `webhook`.

1. **Key.** `node scripts/webhook-key.mjs` prints a new Ed25519 key as
   `WEBHOOK_SIGNING_KEY=whsk_…` (Standard Webhooks' serialization: the
   32-byte seed in base64) and, as a comment, its `whpk_` public key.
2. **Secret.** `npx wrangler secret put WEBHOOK_SIGNING_KEY --config
   wrangler.production.toml`, pasting the `whsk_…` value. Never put it in
   source. Locally, put it in `.dev.vars`.

The public key is advertised to every client as
`server.push.webhook.signature_keys`; bots trust it to check every call
(`webhook-signature`, scheme `v2a`). The same key derives the HMAC key that
signs each call's short-lived `apron_webhook_` token.

**Rotating.** `WEBHOOK_SIGNING_KEY` takes up to three `whsk_` keys separated
by spaces or commas, the new one first: every call and verification is then
signed with each, `signature_keys` lists each, and tokens signed with any of
them still sign in. Give bots time to trust the new public key, then remove
the old one. Removing the secret turns webhooks off: stored registrations
stay, uncalled, until it is set again. A malformed list fails the
configuration check.

Limits (fixed in `src/webhook.ts`, `WEBHOOK_LIMITS`; [limits](limits.md#webhooks)):
2 webhooks a bot, 32 on the server, 1,000 calls a bot and 5,000 on the server
each UTC day, 20 messages and 256 KiB a call, 40 frames run from an answer
(of its first 256 KiB), or two for each record that called the webhook
(messages, reaction sets, the bot's own memberships and a link's records, not snapshots) where that is more, at most 100 errors in an error call, 30 seconds to answer, and retries
after 5 and 30 seconds.

Calls are outbound requests from the Durable Object, which no Worker or
Durable Object allowance counts; the object stays awake while one waits for
its answer or its retry, at most about two and a half minutes a call.

**Local development.** A webhook `url` must be a public `https` URL with no
port, so a bot running next to `wrangler dev` cannot register
`http://localhost:8787/…`. `WEBHOOK_DEV_URLS` lists URL prefixes, comma- or
space-separated, that a `url` may start with instead: each `http` or `https`
on `localhost`, `127.0.0.1` or `[::1]`, any port, with a path ending in `/`,
such as `http://localhost:8787/`. Anything else fails the configuration
check, so it cannot open a deployment to other hosts. It is unset by
default; leave it out of `wrangler.production.toml`. For example:
`npx wrangler dev --port 8080 --var WEBHOOK_DEV_URLS:http://localhost:8787/`
with `WEBHOOK_SIGNING_KEY` in `.dev.vars`.

## User status (presence)

With push on, the server advertises capability `status` (protocol §4.5):
users choose a `status` with `me` (`online`, `""` for none, `dnd`,
`invisible`), connections report `idle`, and users mute their pushes
everywhere or in a room and its threads. With presence on, others see each
user's `status`, and the `server` frame lists `server.status: ["dnd",
"invisible"]` (see [SPEC section 4.4](../SPEC.md#44-push), Chosen status,
Mute and User status). The plan's `features.presence` turns it on, and
`PRESENCE` overrides it:

| `PRESENCE` | What others see | Extra SQL |
| --- | --- | --- |
| `true` (both plans' default) | each user's status, from their connections, or `offline` (`""` for none) without one | a listing reads each listed member's chosen status, a read only for members who chose one or muted |
| `false` | `status` is `""` (none) for everyone in listings, and no `server.status`; the chosen status is still kept and in the user's own `you`, mutes still work, and invisible users and those who chose none are still left out of connected member listings | none |

Without push there is no `status` capability, so presence is off whatever
it says. An admin's `/toggle presence` turns it off and on again without a
deploy. A status or mute change writes about 2 rows (3 for `invisible`),
and the two share `mutesPerUserMinute`.

Two limits shape how fast changes are announced, both in seconds and at most
60 (`MAX_STATUS_DELAY_SECONDS`), so what others see is never more than about
a minute behind:

- `statusCoalesceSeconds` (60): a user's change towards `idle` or `offline`
  is announced at most once in this long after their last announcement;
  changes in between wait, and only the latest goes out. Coming back (from
  `offline`, or `idle` to `online`) is announced at once, so a user's
  connections cause at most three announcements in this long. Member
  listings are also reused for up to this long, until something they read
  is written.
- `offlineGraceSeconds` (60): a change caused by a closed connection waits
  this long, so a reload or a phone reconnecting shows nothing.
- `presenceAlarmSeconds` (15; Free: 60): a registered user's waiting change
  wakes the object at the next boundary of this many seconds, so changes due
  together share a wake and statuses show up at most this much later. It
  caps presence wakes at a day's seconds over it (5,760; Free: 1,440).
- `guestPresenceAlarmSeconds` (60): the same for a guest's change, a
  multiple of `presenceAlarmSeconds`, since anyone can open a guest
  connection.

A registered user's `seen` (when they were last shown `offline`) is written
at most once in 10 minutes (`SEEN_WRITE_GRANULARITY_MS`, fixed, not a plan
limit), so at most 144 times a day per account. A waiting change uses the
object's alarm, rounded up to `presenceAlarmSeconds` (a guest's to
`guestPresenceAlarmSeconds`), so the object hibernates while it waits: each
wake costs one alarm (a Durable Object request) and about 9 metered
maintenance writes (6 if the object was still in memory). See the
[cost report](cost-report.md#user-status).

## History retention

History (the server-wide log) leaves the object's SQLite, the hot log, from
its oldest end by three limits, and then, where the tiers below are bound,
stays in D1 and R2 by two more ([History tiers](#history-tiers)). Each is a `LIMIT_*` var (`LIMIT_HISTORY_HOT_RECORDS`
and so on), which both Wrangler configs write out:

| Limit | Workers Paid | Workers Free |
| --- | ---: | ---: |
| `historyHotRecords`: the hot log keeps at least the latest this many records | 5000 | 0 (off) |
| `historyMaxAgeSeconds`: move an older record out whatever the count | 0 (off) | 1 day |
| `historyD1Records`: the D1 tier keeps the newest this many records that left | 100000 | 0 (off) |
| `historyColdRecords`: the cold tier keeps the newest this many records past D1's | 0 (everything) | 0 (everything) |
| `cleanupThresholdPercent`: the share of each count limit cleanup keeps | 80 | 80 |

A record leaves the hot log once it is past the latest `historyHotRecords`, or
once it is older than `historyMaxAgeSeconds`. Without a tier below the hot log it
expires then. Set
`historyHotRecords` to 0 for history by age alone, as on Free, or
`historyMaxAgeSeconds` to 0 for no age limit, as on Paid; at least one must be
set. Each cleanup run reads up to `historyHotRecords` index entries to find
where the count ends, so it is at most 50,000; and the count, every record a
largest snapshot (`maxSnapshotBytes`, twice over for its indexes and state
rows), must fit under `databaseResumeLowWaterBytes`, so that cleanup at the
watermark (below) always relieves it: about 13,600 records on Paid.

**The limits are ceilings.** Each daily cleanup keeps `cleanupThresholdPercent`
of each count limit (80%: 4,000 of the hot log's 5,000 and 80,000 of the
D1 tier's 100,000, 84,000 in all): it moves what is past the hot log's share
to the D1 tier, and what is past the D1 tier's to the cold tier, or expires
it without one. The rest of each
limit is headroom for a day's records, so the hot log reaches its limit only
on a day that brings more than 1,000 records. 100 keeps each limit whole, as
a floor rather than a ceiling.

The count is of log records, not messages: edits, reactions, memberships and
room changes count too, so 84,000 records are fewer messages. At the demo's
traffic in November 2026 (about 115 records a day) they span about two
years, the hot log's 4,000 about five weeks; a busier stretch keeps less time, a quieter one
more.

**A flood starts cleanup at once.** When a write meets the database's
high-water mark (`databaseHighWaterBytes`, 768 MiB on Paid), it is refused
and cleanup starts at the next alarm, whatever the daily schedule says: it
moves what is past the count down to D1 (or, without tiers, expires it), and
posting resumes once the database is under `databaseResumeLowWaterBytes`
(640 MiB) again, minutes rather than a day later. While the database stays
over the mark and cleanup has nothing more to move (or the copy into D1 is
failing, which stalls and alerts as any failing copy does), it looks again
every five minutes, not at every alarm. The cost is that a flood can push
the last hours of real conversation into D1, where it is kept and readable
but read-only (no edits, reactions or replies); `/purge` still reaches the
flood there.

Uploaded files expire by age (`fileRetentionSeconds`, 120 days on Paid), since
the bucket's lifecycle rules can only expire by age: a message kept longer
shows without its file. A removed account's `user_id` is retired until history
has expired past the log position where it was removed (account upkeep,
below), not for a time, so it follows whichever limit moves the log. With the
cold tier keeping everything, that is never: history that names the account
(a deleted dormant account's own posts, which stay, and other people's
mentions of it) stays readable in some tier, and a new account given the same ID would
take it over. Registration picks another ID instead (registered IDs are
`<name>_<digits>` or `u_…`, or a Bluesky handle or ENS name that no
account has had), so a retired ID costs nothing but its name.

### Rooms and the caps

The thread and private-room caps (`threads`, `threadsPerUser`,
`privateRooms`, `privateRoomsPerUser`) count the rooms started within
`roomCreationWindowSeconds` (`LIMIT_ROOM_CREATION_WINDOW_SECONDS`, 30 days on
both plans), by their creation log ID: they limit how fast rooms are started,
not how many exist. Posting in, reacting in, saving, moving into or out of,
joining and leaving a room never needs a slot, however old the room. 0 counts
every room that exists instead.

Rooms are kept for as long as their history: a room is removed only when its
whole log has left every tier (with keep-everything in the cold tier, never),
or by an explicit removal (its last member leaving, `/purge`). Counting reads
an index of the rooms table by kind and creation (`rooms_kind_created_idx`),
so it follows the rooms started within the window, not how many the table
holds; listings read one by kind and head (`rooms_kind_head_idx`). Both are
additive: an object made before this version gets them from its first
cleanup after the deploy (no schema version change); until then the same
queries scan the table instead.

What grows with the rooms kept, and its bounds:

- A `room_list` names every top-level room and the threads most recently
  active, twice `threads` and at least 200 (`listedThreads` in
  `src/budget.ts`); a maintenance listing the 400 most recently
  active private rooms. An older thread is still listed by its `room_id`
  (`room_list` with `room_id`) and read by `history`, and an export names
  every room (`SqliteStore.allRooms`, read in pages).
- A registered user may be a member of at most 1,000 rooms
  (`MAX_MEMBERSHIPS_PER_USER`, in `src/budget.ts`): a join past it, or
  creating a room, which joins its creator, is `denied` ("A user may be in at
  most 1000 rooms; leave one to join another"). An import that would make
  someone a member of more of its rooms is refused at planning, and restoring
  never joins anyone past it: a join past it (a second or resumed import's,
  from records or listings) is skipped and counted as `membersSkipped`. So the reads
  of a user's own rooms stay bounded: their joined rooms are listed newest
  first, at most `MAX_USER_ROOMS` (351), read in the membership index's order
  so the read stops there, plus their top-level rooms (at most 21: `general`, up to 4 lobby rooms
  and 16 created ones) and a room just joined, however old
  (`MAX_LISTED_USER_ROOMS`, 373): a connection is
  delivered to the rooms its user's listing names, and carries them all in
  its attachment. A `/purge`, `/rename` or `/merge-accounts` of them
  reserves for at most that many memberships (a merge, both accounts').
- `/purge`, `/rename`, `/merge-accounts` and dormant-account deletes read every
  room row for its creator; their reservations count the rows the table holds.

`/status` shows the rooms started within the window against each cap, and
the older ones kept besides.

### History tiers

History is kept in a chain of tiers joined by links (`src/history/`;
[SPEC section 9](../SPEC.md#history-tiers)), newest first, in a fixed order that comes
from the bindings alone (`src/history/config.ts`): the hot log (`hot`),
then the D1 tier (`recent`, `src/history/d1.ts`) where a D1 database is
bound as `HISTORY_D1` and `historyD1Records` is above 0, then the cold tier
(`cold`, `src/history/cold/`) where an R2 bucket is bound as `HISTORY_BLOB`.
There is no tier list to configure: changing the composition is a code
change. `wrangler.toml` binds a local database and bucket; production binds
`apron-archive` (which keeps the name it was created with) and the
`apron-history` bucket, and Previews bind neither. The object creates its D1 table on first
use.

Records leaving the hot log are copied to the tier below first, and removed
from SQLite only once copied: cleanup moves the hot floor no further than the
last record copied (`history:head:through` in `_meta`). On each full alarm,
before cleanup and again after a cleanup batch that removed records, the
object runs one cycle of the chain, at most 24 steps, working from the
deepest tier up: each tier's link from above delivers it the next queued
`/purge` or `/rename`; the tier finds the floor its retention allows; its
link below copies what is below that to the next tier (100 log IDs a step,
a 10,000-record chunk into the cold tier), once the tier holds every queued
rewrite; the tier raises its floor, and deletes what is below it (500
records a step). History serves records
in the tiers below as if they had never left: a page that reaches below the
hot floor reads the rest from them, and `history_log_id` starts at the
published floor, the floor of the deepest tier history reads, which it
raises before that tier deletes anything. Rooms whose whole log is below the
published floor go then, not when their records leave the hot log. Messages
in a tier below the hot log are history only: like expired ones, they
cannot be edited, reacted to or replied to.

`/purge`, `/rename` and `/merge-accounts` reach the D1 tier too: the links deliver them down
the chain in order, on an alarm a second later, and D1 applies each in one
step; until it has, history pages that read it apply them in memory. The
cold tier does not take them: it keeps each one (`history:kept:` in
`_meta`) and applies them to everything read or exported from it, record by
record, until its floor passes what it held then. Its chunks still hold the
purged user's records until they are trimmed; exports and history leave them
out (a history page may still show a reaction set on a purged message only
the cold tier holds; exports drop those too). At most 200 of them, and 512 KiB
of them (a merge's lists rooms), wait for the links at once: past that,
`/purge`, `/rename` and `/merge-accounts` answer `retry_after` until the
links catch up.

Finding the floor the D1 tier's retention allows reads the D1 index entries
of the records it keeps (80,000 on Paid), so `historyD1Records` is at most
100,000. It is found again only once the hot log copied into D1 or let
records go since, or an hour after the last time otherwise, so in practice
once a day, after the daily cleanup: about 2.4 million D1 rows read a month,
of the 25 billion Workers Paid includes.

The link into the cold tier copies whole chunks (10,000 log IDs): it waits
while less than a chunk is due and D1 is under its limit, so D1 holds what
has yet to make one besides its 80,000, between 80,000 and 89,999 records in
steady state and never more than its limit and one chunk (110,000). Each
time it looks, it counts what is due and, when that is short of a chunk, all
D1 serves: up to about 90,000 rows read, a few times after each daily
cleanup.
Its 80,000 records stay within the included 5 GB even were each a
maximum-size snapshot. Each history page below the hot floor is a D1 query.

There is no fallback for a tier below that fails. Copying waits five minutes
between tries rather than a second, and records stay in the hot log
meanwhile, so it grows; at worst posting pauses at the database high-water
mark, and nothing is lost. `/status` shows a stalled link (`- History copy
SQLite → D1: failing since …`), and once a link has failed for 6 hours the
admins are told (`history_stall`), once a stall. A history page that needs a
tier that fails answers `retry_after`. With no tier below the hot log,
records expire as they leave it, and only 4,000 are kept on Paid; the
tiers' and links' state in `_meta` is forgotten, and turned on again, they start at
the hot floor. The D1 tier is never skipped once it holds history, from
the first copy into it on (not first at its first trim): with
`HISTORY_D1` unbound (or `historyD1Records` 0) while its state remains and
the cold tier is bound, history stops moving below SQLite rather than go to
the cold tier past what D1 holds. SQLite keeps what it holds meanwhile;
`/status` shows D1 **unbound** (or **off**, for a limit of 0, with what to
change), the Worker logs `history_tier_unbound`,
admins get `history_stall` after 6 hours, history pages below the hot floor
answer `retry_after`, and exports and imports are refused, until it is
bound again.

`/history status` (admins) shows each tier's floor, how far its link has
copied to the next and which rewrites it delivered, the published floor,
and whether the chain's invariants hold.

**The cold tier** keeps the oldest history in R2 as chunks of the whole
log, about 10,000 log IDs each (every room's records over that stretch),
under `history/<host>/`, the server's own host (`PUBLIC_ORIGIN`'s, else
`AUTH_PASSKEY_RP_ID`), so servers may share a bucket, each a complete
ARCHIVE.md v1 file, gzip-encoded through the same codec chain as backups,
with one small row a chunk in the object's SQLite (`history_chunks`: its
bounds, size, and the rooms it holds). It serves every history page,
joined rooms' too, reading only the chunks that hold one of the page's
rooms, and keeps two decoded chunks in memory. Chunks are written once and
only trimmed: it takes no `/purge` or `/rename` (above). It keeps
everything unless `historyColdRecords` is set, when it deletes whole
chunks, oldest first. The bucket must be private: no custom domain, no
r2.dev URL, no CORS, no lifecycle rules.

### Backups and imports

A backup is the whole server's history, or some rooms', as one ARCHIVE.md
v1 file in the `HISTORY_BLOB` bucket under `backups/`
(`src/history/exports.ts`; [SPEC section 9](../SPEC.md#backups-and-imports)):
every room with its current members (at most 10,000 a room: past that a
room's members are truncated, by `user_id`, its `member_count` keeping the
true count, and the notice names the room), the users those members and
the records name, and the records of every tier, as they are logged,
gzip-compressed. It is written as a stream (an R2 multipart
upload), and a failure leaves no object. **Backups are not encrypted**: the
bucket being private is what keeps them so, as it does the cold tier's
chunks (no custom domain, no r2.dev URL, no CORS, and API tokens with R2
access kept to those who may read the whole history). Plain string vars set
them, checked when the Worker starts:

| Var | Default | Production | Development |
| --- | --- | --- | --- |
| `BACKUP_EVERY`: how often the scheduled backup runs (`"6h"`, `"1d"`; empty: on demand only) | on demand | `"1d"` | `""` |
| `BACKUP_KEEP`: how many backup files of each kind are kept, newest first | `14` | `"14"` | `"14"` |
| `BACKUP_PRIVATE_ROOMS`: whether private rooms are backed up | `true` | `"true"` | `"true"` |

Each backup's key is `backups/<host>-<kind>-<date>.jsonl.gz` (`<host>` as
for the cold tier. Earlier versions used `RP_ID` (now `AUTH_PASSKEY_RP_ID`), so a server whose
`PUBLIC_ORIGIN` host differs from its RP ID stops pruning its earlier
backups, `backups/<RP_ID>-…`, once it runs this version; delete those by
hand once `BACKUP_KEEP` new ones exist), the kind
`scheduled` or `manual`, with the codecs it went through recorded in its
metadata (`codecs: gzip`); after writing one, the backups of its kind past
the newest `BACKUP_KEEP` are deleted, and nothing else under `backups/`.

- **The scheduled backup** runs on the first full alarm after
  `BACKUP_EVERY` has passed since its last run (`history:export:scheduled`
  in `_meta`, noted before it runs, so one that fails waits its interval).
  Its result is logged (`history_export`, or `history_export_failed` with
  the reason); without the bucket it is skipped, logged once a wake
  (`history_export_unbound`).
- **`/history export [<room_id>...]`** (admins) writes a `manual` one now,
  of every room or of those named, with the same settings; without the
  bucket, the command says so and writes nothing. Its notice names the
  object's key. A second backup of a kind in the same second is refused
  (keys are to the second); one export or import runs at a time, and none
  while history upkeep runs (`src/history/schedule.ts`); `/purge`,
  `/rename` and `/merge-accounts` are refused while an import runs, and an import while one of
  them does, and also while an unfinished import's journal remains (after
  a restart mid-import): finish it, or abandon it with `restart`, first.
- **`/history import <key> [dry-run] [match|new] [renumber] [restart]`** (admins) reads
  an object of the backup store (at most 250,000 records and 256 MiB,
  stored and decoded: a backup past either is warned of when written), a
  backup or any ARCHIVE.md v1 file put there, gzip-compressed (`.jsonl.gz`,
  or its metadata says so) or plain (`.jsonl`), and adds what is new, after
  planning the whole file:
  rooms that exist here are skipped whole; records already held here are
  skipped as duplicates, and others whose log ID is taken move to the next
  free millisecond; records older than history here are dropped as expired.
  `dry-run` reports what it would do, the log IDs it would add among it.
  The file may be anyone's, so records are taken only as a client could
  have sent them, by the same content policy posting uses
  (`src/content/policy.ts`: bare users, bodies and reaction sets normalized
  as posts are, room fields and snapshot sizes within a post's limits),
  others dropped and counted. Users are never matched to existing
  accounts: that takes a file verified as this server's own, and no codec
  here verifies one (`auto`, the default, makes every user new, and `match`
  is refused); a codec that authenticates, such as encryption added after
  gzip, would make this server's own backups matchable again. A new user becomes a
  placeholder account with no credential and the role `unclaimed` (their own
  roles are not imported, and `unclaimed` alone does not raise posting
  limits), renamed (`ada-2`) where the `user_id` is taken or retired, and
  `imported-<id>` where it cannot be an account here (a guest's, a bot's, a
  `~` notice's, or `admin`). An import that would make more placeholders
  than `registeredAccounts` has room for is refused, and a dry run
  shows the accounts in use. Holding a role, placeholders are never dormant (account upkeep),
  and they count toward `registeredAccounts`. Kept log IDs may be at
  most five minutes past the clock; a file with later ones is refused:
  `renumber` gives every record a new log ID
  instead. A room holding nothing past its creation (a new server's
  `general`) is filled, not skipped. Only users the import uses get an
  account: those a record names and the members a new room's listing names.
  Those members are joined, with no membership record made, so members who
  joined long ago and have not posted since are kept; one with no account
  here, or past the private-room cap, is left out and counted. An import notes its plan before it
  writes (one too large to note is refused: `renumber` it): run again after
  a failure, the same file finishes; `restart` abandons an unfinished import
  of another file, and the notice names the rooms it left part-restored.

**How an import reads a file.** It streams the file twice and never holds
it: the first pass indexes it (25 bytes a record) and plans, before
anything is written; the second reads it again and writes as it goes, 200
records a call, saving where it got to every 2,000 records
(`history:import_progress` in `_meta`). A run that fails partway (a write
refused, the day's maintenance budget spent, the object restarted) is
finished by running the same command again: it plans again, then decodes
the file from its start and discards what comes before the saved position
without parsing it, and writes on from there. Measured for a synthetic
backup of 200,000 messages (100 MiB decoded, 25 MiB gzip-compressed):

| What | Measured |
| --- | --- |
| Index and plan, memory | within a 16 MiB V8 heap and 12 MiB of typed arrays (index 31 bytes a record held, plan 24) |
| First pass (parse, content policy, index) in workerd | about 17 MiB a second: 6 seconds |
| Skipping to a saved position (gzip decode, bytes discarded) in workerd | 88 to 130 MiB a second: under 1.2 seconds for the whole file |
| A whole import into memory tiers | 6.6 seconds in one run; 26 seconds in five (four forced failures), of which skipping 1.8 seconds and planning again most of the rest |

The bounds follow: 250,000 records keeps the index and plan near 40 MB of
the object's 128 MB, and the first pass, which each run repeats, near 8
seconds of an invocation's 30 seconds of CPU; 256 MiB decoded keeps it
under about 15 seconds however large the records. Known limitations:
each run after a failure indexes and plans the whole file again; a file
whose rooms' records are not each in log order (this server always writes
them so) is sorted in memory, up to 16 MiB decoded, and refused past that;
and the tiers below the hot log are appended a checkpoint's worth at a
time, so a file not in log order across rooms (this server writes one room
after another) makes the cold tier merge into chunks it wrote already.

**Codecs.** Backups and the cold tier's chunks go through `@apron/archive`
codecs on their way to the bucket (`packages/archive/src/codec.ts`): each is
a pair of standard Streams `TransformStream`s, composed with `pipeThrough`.
Both use the history codec chain, `gzip` alone today (`HISTORY_CODECS` in
`src/history/config.ts`, the one place it is named; nothing else names a
codec). Encryption can be added later as a codec after it, with no change
to how backups are named, pruned or read: the import decodes through
whatever chain an object records.

## Upgrading and rolling back

This version moves history out of the object's SQLite into D1 and R2 by
count, where earlier versions expired it by age (30 days). Deploying it over
an older version loses nothing: the copy marker starts at 0, so nothing
leaves SQLite until the tier below has written it, and a copy that fails
stalls and alerts while SQLite holds everything (the hot log grows instead).
It needs no schema change: the schema version and tables of the older
version stay as they are, and it adds tables (`history_chunks`) and `_meta`
keys (`history:*`) that the older version ignores.

Access modes (`ACCESS`) need no schema change either: a waiting account is an identity tier value, which an older version signs in as a member (it knows no `ACCESS`, so it runs public), refusing it only an owner's extras such as adding a passkey; rolling back past them resets nothing.

**Fix forward; do not roll back** once records have moved below SQLite (after
the first daily cleanup that finds more than `historyHotRecords`' share):

- An older version knows neither the copy marker nor the tiers. It would
  finish a cleanup this version started, whose cutoff is by count and may be
  past what D1 holds yet, and apply its own age rule to SQLite: it deletes
  records that were never copied and that it would itself have kept.
- It removes thread and private rooms whose whole log is below its SQLite
  floor, with their memberships, where this version keeps them because their
  records are in D1 or R2.
- It counts every thread row against `threads`, however old, so it
  refuses new threads until its own cleanup removes old ones (threads whose
  whole log is below its SQLite floor). It ignores the rooms' kind indexes,
  which SQLite keeps up to date for it.

Records already in D1 and R2 survive a rollback, and come back into history
when this version is deployed again. If a rollback cannot wait, make it in the
first days after the deploy, before anything has moved, or deploy this
version with a higher `LIMIT_HISTORY_HOT_RECORDS` instead (up to what the
config check allows: about 13,600 on Workers Paid), which slows records
moving without losing any.

Roll back the code and its configuration together: revert the merge commit
(so `wrangler.production.toml` goes back with the code) or use a Cloudflare
version rollback. The older code refuses this version's configuration (it
reads `LIMIT_RETENTION_SECONDS` of 0 as invalid, and refuses `LIMIT_*` names
it does not know, such as the ones renamed in November 2026: Runtime
overrides), so deploying older code with this file would fail every
request. Likewise, before deploying this version, make sure no production
secret is named `LIMIT_*`: a deploy replaces vars but keeps secrets, and this
version refuses unknown `LIMIT_*` names too.

## Runtime overrides

Wrangler string variables use the exact names below. Every row of the numeric
table is set as `LIMIT_` and its key in uppercase snake case
(`maxFrameBytes` in `src/budget.ts` is `LIMIT_MAX_FRAME_BYTES`), and only so:
the bare (`MAX_FRAME_BYTES`) or camelCase name, which earlier versions also
took, is refused with the name to use, as is a `LIMIT_` name that is not a
limit. Omitted variables use the defaults.

Several limits were renamed in November 2026. A deployment that still sets
one by its old name, in any of its spellings, is refused with the new name
(`src/config.ts`, `RENAMED_LIMITS`), never silently ignored:

| Old | New |
| --- | --- |
| `LIMIT_THREAD_LIMIT` | `LIMIT_THREADS` |
| `LIMIT_PRIVATE_ROOM_LIMIT` | `LIMIT_PRIVATE_ROOMS` |
| `ROOM_METADATA_LIMIT` | `LIMIT_ROOM_METADATA_BYTES` |
| `ROOM_METADATA_MIN_LIMIT` | `LIMIT_ROOM_METADATA_MIN_BYTES` |
| `ROOM_METADATA_TOTAL_LIMIT` | `LIMIT_ROOM_METADATA_TOTAL_BYTES` |
| `LIMIT_HISTORY_DEFAULT_LIMIT` | `LIMIT_HISTORY_PAGE_SIZE` |
| `LIMIT_HISTORY_MAX_LIMIT` | `LIMIT_HISTORY_MAX_PAGE_SIZE` |
| `LIMIT_RETENTION_RECORDS` | `LIMIT_HISTORY_HOT_RECORDS` |
| `LIMIT_RETENTION_SECONDS` | `LIMIT_HISTORY_MAX_AGE_SECONDS` |
| `LIMIT_ANONYMOUS_POSTS_PER_MINUTE` | `LIMIT_GUEST_POSTS_PER_MINUTE` |
| `LIMIT_ANONYMOUS_POSTS_PER_DAY` | `LIMIT_GUEST_POSTS_PER_DAY` |
| `LIMIT_ANONYMOUS_CONNECTIONS_PER_IP` | `LIMIT_GUEST_CONNECTIONS_PER_IP` |
| `LIMIT_REGISTERED_IDENTITY_COUNT` | `LIMIT_REGISTERED_ACCOUNTS` |
| `LIMIT_LIMITER_RECORD_CAP` | `LIMIT_LIMITER_RECORDS` |
| `LIMIT_CLEANUP_SECONDS` | `LIMIT_CLEANUP_INTERVAL_SECONDS` |
| `LIMIT_UNAUTHENTICATED_TIMEOUT_SECONDS` | `LIMIT_AUTH_TIMEOUT_SECONDS` |
| `LIMIT_REPEATED_POLICY_VIOLATIONS` | `LIMIT_POLICY_VIOLATIONS_BEFORE_CLOSE` |
| `LIMIT_ROOM_LIST_MEMBERS` | `LIMIT_ROOM_LIST_MEMBERS_PER_ROOM` |
| `ADMISSION_OFF=true` | `ADMISSION=false` |

Older versions refuse the new names (an unknown `LIMIT_` name), so roll back
the code and `wrangler.production.toml` together ([Upgrading and rolling
back](#upgrading-and-rolling-back)). Each value must be a positive
JavaScript safe integer: `0`, fractions, negative values, and values above
`Number.MAX_SAFE_INTEGER` fail startup. `historyHotRecords`,
`historyMaxAgeSeconds`, `historyD1Records`, `historyColdRecords` and
`roomCreationWindowSeconds` also take `0`, which turns that bound off (for
`historyD1Records`, the D1 tier; for `historyColdRecords`, the cold tier
keeps everything; for `roomCreationWindowSeconds`, the room caps count every
room that exists).

Production should use the checked-in budget defaults; retain overrides for local
tests or deliberate temporary reductions. Overrides do not regenerate the native
limiter or edge rules. Remove temporary overrides before applying a budget increase.
All limits compose; reducing a global budget may prevent reaching a principal
allowance. Validate changes locally and rerun cost calibration before deployment.
Use small values for deterministic test exhaustion, not larger production limits
to make a test pass.

The worker validates relationships before it accepts an HTTP request or a
WebSocket. These checks are part of the deployment policy, not alternate
defaults:

- `historyPageSize` cannot exceed `historyMaxPageSize`, which is at most 50;
  one snapshot plus response overhead must fit `historyMaxResponseBytes`, which
  is at most 256 KiB.
- A user's history burst, minute and day allowances cannot exceed their IP's,
  nor an IP's daily count `historyRequestsPerDay`.
- `maxTextBytes`, credential bytes, challenge bytes, and request IDs must fit
  the frame policy. Text, names, and snapshots must fit their respective
  snapshot/frame bounds; parser depth, node, embed, and metadata caps have the
  calibrated ceilings below.
- A connection's pending frame count and bytes must hold every admitted frame.
  Across `openConnections`, the pending-byte allocation is at most 32 MiB.
  Pending frames, connection rates, and limiter records have bounded ceilings.
- Per-minute and per-day budgets cannot contradict their own windows. Trusted
  posting limits are at least the registered ones. Global posting,
  registration, identity, and processed-frame caps are fixed demo ceilings.
  Low, high, and hard storage watermarks must be strictly ordered.
- At least one of `historyHotRecords` and `historyMaxAgeSeconds` is set;
  `historyHotRecords` is at most 50,000 and `historyD1Records` at most 100,000;
  `historyMaxAgeSeconds`, when set, is at least `cleanupIntervalSeconds`;
  `historyHotRecords` largest snapshots, twice over, fit under
  `databaseResumeLowWaterBytes`. `sessionTtlSeconds` is at most 30 days;
  `idleAccountSeconds` is 0 (never, the default) or at least a day.
- `roomMetadataBytes` plus 1 KiB of envelope must fit `maxFrameBytes`;
  `roomMetadataMinBytes` is at most `roomMetadataBytes`; and
  `roomMetadataTotalBytes` is at least `roomMetadataBytes` less
  `roomMetadataMinBytes` and at most 256 KiB.
- A moved message re-logs every reaction set in one record, so
  `reactionUsersPerMessage` times the per-user bound (emoji at most 64 UTF-8
  bytes each, escaped, plus the user's name) must fit `historyMaxResponseBytes`.
- `guestNumberBlock` is at most 10,000 guest numbers.
- Foreground plus maintenance SQL budgets must fit the daily SQL ceilings.
  Each maintenance budget is at least 520 operations, covering the one-time
  512-row bootstrap reservation and eight control rows for deferred cleanup.

The calibrated hard ceilings are `maxFrameBytes` 32 KiB, `maxTextBytes` 16 KiB,
`maxSnapshotBytes` 24 KiB, JSON depth 8, JSON nodes 2,048, request IDs 128
bytes, names 80 Unicode code points/320 UTF-8 bytes, embeds 4, history limit
50, history response 256 KiB, one concurrent history request per connection,
pending work 8 frames/128 KiB, open sockets 500,
registered identities 50,000 and limiter records 500,000, processed frames
6,000,000/day, global posts 600/minute and 60,000/day, registrations 5,000/day,
connection frame rate 120/minute, server-wide frames 5,000/minute (at least one
IP's minute), per-type throttles 60/minute, frame blocks
20 frames (and one block per anonymous connection must fit the IP's frame
minute), `room_list` registered members 200 per room, guest-number blocks
10,000 numbers, SQL writes 10,500,000/day, SQL reads 120,000,000/day,
database high-water 768 MiB and hard target 1 GiB, cleanup 100 records,
the thread limit by the room listing it sizes (2 MiB at worst,
`roomListingWorstBytes`), a room's client fields 16 KiB and every room's past the
minimum together 256 KiB, private rooms 200 and 50
memberships per user, reactions 64 users per message
and 16 emoji per user, and credentials/challenges 16 KiB. The ceilings for
open sockets, identities, limiter records, processed frames, global posts,
registrations, server-wide frames, SQL and database watermarks are the selected
plan's defaults (the figures here are Workers Paid's, `src/plans/paid.ts`).
Operators may lower these values but cannot raise them without changing the
implementation and recalibrating its resource model.

| Variable | Meaning |
| --- | --- |
| `AUTH_PASSKEY` | `true` or `false`, default `true`: passkeys (`webauthn`) at all, in clients on `AUTH_PASSKEY_RP_ORIGINS`, on the passkey page and on `/oauth/authorize`. Off, `server.auth` and `signup` leave out `webauthn`, the passkey page is not served (setting `AUTH_PASSKEY_PAGE` to `true` is a configuration error), `AUTH_PASSKEY_RP_ORIGINS` is ignored, and `/oauth/authorize` (`AUTH_EXTERNAL`) signs in only with Ethereum or Bluesky. Accounts whose only sign-in is a passkey can't sign in while it is off. `AUTH_PASSKEY_RP_ID` still bounds the hosts that serve the sign-in pages |
| `AUTH_PASSKEY_RP_ID` | Explicit passkey relying-party hostname: the server's host or a domain it is under (clients check this); local default `localhost`, and required outside development (`ENVIRONMENT`, `NODE_ENV`) while `AUTH_PASSKEY` is on. With `AUTH_PASSKEY_PAGE` off, `AUTH_PASSKEY_RP_ORIGINS` must name at least one origin, or passkeys would never be offered. Prefer the server's own host, which nothing else can make passkeys for. On the host that is `AUTH_PASSKEY_RP_ID`, the Worker answers `GET /.well-known/webauthn` with `{"origins": AUTH_PASSKEY_RP_ORIGINS}` where that is not empty (else 404); with a parent-domain `AUTH_PASSKEY_RP_ID`, or a Worker not on its host, nothing serves that file, so serve it there yourself |
| `AUTH_PASSKEY_LEGACY_RP_ID` | Unset by default. A previous RP ID that `AUTH_PASSKEY_RP_ID` is under, such as `apron.chat` for `AUTH_PASSKEY_RP_ID = "server.apron.chat"`, whose passkeys keep working: the passkey page's "Continue with passkey" finds a passkey for either RP ID without asking which, and after a sign-in with an old one offers to save one for `AUTH_PASSKEY_RP_ID`, added to the account at once. Only the passkey page takes it, for sign-ins only; clients' own ceremonies and every new passkey use `AUTH_PASSKEY_RP_ID`. Needs `AUTH_PASSKEY_PAGE` ([guide](guide.md#moving-auth_passkey_rp_id)) |
| `AUTH_PASSKEY_RP_ORIGINS` | Comma-separated exact WebAuthn origins: the frontends that run passkey ceremonies in the client, and whose passkey sessions resume there; never accepts wildcards. Unset, an explicit `ALLOWED_ORIGINS` list, of which it must otherwise be a subset; with `ALLOWED_ORIGINS` `*` (the default), `http://localhost:5173` and `http://localhost:8787` in development and tests (`ENVIRONMENT`, `NODE_ENV`) and none elsewhere. So with an `ALLOWED_ORIGINS` list, set it too, to the origins that should run passkeys in the client (or empty), or every listed origin does and `/.well-known/webauthn` lists them all. Empty or none, every client signs in through the passkey page (`AUTH_PASSKEY_PAGE`), where it is served, and no client is first-party there ("Unverified app."). An origin outside `AUTH_PASSKEY_RP_ID` (such as `https://web.apron.chat` with `AUTH_PASSKEY_RP_ID=apron.shazow.net`) is a [related origin](https://www.w3.org/TR/webauthn-3/#sctn-related-origins): browsers allow it only where `https://<AUTH_PASSKEY_RP_ID>/.well-known/webauthn` lists it, which the Worker serves when it is on `AUTH_PASSKEY_RP_ID`'s host; otherwise serve that file there yourself. Startup checks only that each origin is exact and, with an `ALLOWED_ORIGINS` list, in it, not that it sits under `AUTH_PASSKEY_RP_ID`, so a mistyped origin fails only in the browser, as a refused passkey. Browsers without related origins refuse passkeys on such a frontend, whose users then sign in another way ([guide](guide.md#passkeys-on-your-own-server)) |
| `ALLOWED_ORIGINS` | Browser origins that may connect: a standalone `*`, the default, admits every origin (including opaque/missing Origin), so any Apron web client, such as `https://web.apron.chat` or a third party's, connects for guests and signed-in users alike without configuration; or a comma-separated list of exact origins, which refuses every other browser origin with 403 before the upgrade (clients without Origin still connect). Cannot mix `*` with explicit origins, or be empty. Nothing authenticates by cookie, and all clients remain subject to the per-address quotas, so `*` trusts no origin: passkeys in the client need `AUTH_PASSKEY_RP_ORIGINS` |
| `CLIENT_URL` | Where a browser opening the server's address (a `GET` or `HEAD` of `/` that is neither a WebSocket upgrade nor a status probe) is sent, with a 302, `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and `#server=wss://<host>/` (`ws://` over `http`) appended, answered without the Durable Object. Unset, `https://link.apron.chat/`, where the visitor picks an Apron app; the server serves no frontend of its own. An `https` URL (`http` only on a loopback host), without user info or a fragment; empty, `/` is a 404 like any other path. As Go's `aprond` `--client-url`. The generated `apron_browser_redirect` edge rule takes production's value ([edge admission](edge-admission.md)) |
| `AUTH_PASSKEY_RP_NAME` | Bounded display name for browser passkey prompts, default `Apron Demo`; WebAuthn only, never the `server` frame's `title` |
| `AUTH_PASSKEY_PAGE` | `true` or `false`, default `true` (`false` without `AUTH_PASSKEY`): on a host that is `AUTH_PASSKEY_RP_ID` or under it (`http` only on `localhost`), serve the passkey page (`/passkey`), and add its URL as `external` to every `webauthn` begin result, so clients that cannot use the RP ID (other domains, native apps) sign in with a passkey there and finish with a code ([policy](policy.md#passkey-page)); `webauthn` is then offered to every connection on that host. Elsewhere it does nothing |
| `AUTH_PASSKEY_SIGNAL_UNKNOWN` | `true` or `false`, default `false`: when a sign-in on the passkey page uses a passkey no account here has (and no unredeemed code is about to give one), the page says the passkey isn't for an account here and asks the browser to hide or remove it (WebAuthn `signalUnknownCredential`) ([policy](policy.md#passkey-page)). Off, such a sign-in gets the usual error, the same as a known passkey that fails, so the page does not tell anyone whether a credential ID is registered here. Leave it off until Apple fixes [WebKit bug 302624](https://bugs.webkit.org/show_bug.cgi?id=302624) and [WebKit bug 322267](https://bugs.webkit.org/show_bug.cgi?id=322267), where `signalUnknownCredential` on iOS and macOS 26 can delete other accounts' passkeys; check again on 2027-02-16. Even then, turn it on only where this server is the sole user of its `AUTH_PASSKEY_RP_ID`: not where anything else issues passkeys for it, which this server cannot see, such as other servers with their own storage (as Previews do), another service on a parent-domain `AUTH_PASSKEY_RP_ID`, or `localhost` in development (`wrangler.toml`). Turn it on only once a version that keeps new passkeys' pending records has been live for longer than a code lasts plus the grace (about 6 minutes): a code from an earlier version has none, so its passkey would be called unknown before the code is redeemed |
| `AUTH_EXTERNAL` | `true` or `false`, default `false`: also offer the `external` scheme (protocol §4.12) on a host that is `AUTH_PASSKEY_RP_ID` or under it, with `/oauth/authorize` (a passkey sign-in or a new account's passkey with the passkey page, and Ethereum or Bluesky where those are on), `POST /oauth/token`, and `/.well-known/oauth-authorization-server`, for clients that implement only `external`, and advertise `ext:oauth` for the token endpoint (a `client_id` in the form or with HTTP Basic and an empty password) and the metadata. Needs a way to sign in on its page: `AUTH_PASSKEY_PAGE`, `AUTH_SIWE` or `AUTH_BLUESKY`. With two or more, the `server` frame lists them (`ext:auth_external`); with one, it names it as `labels.external`. Off by default because the passkey page already reaches every client that implements it, and `external` changes `server.auth` |
| `AUTH_SIWE` | `true` or `false`, default `false`: with `AUTH_EXTERNAL`, `/oauth/authorize` also offers "Continue with Ethereum" (Sign-In with Ethereum, EIP-4361) with the browser's wallet, a choice of them where several announce themselves (EIP-6963), and with `AUTH_SIWE_WALLETCONNECT_PROJECT_ID`, a wallet on another device; the page's CSP then allows `data:` images, the icons wallets announce themselves with. A new account's name starts as the address's ENS name where `AUTH_SIWE_ETH_RPC_URL` can find it. Turning it on with `AUTH_EXTERNAL` off is a configuration error |
| `AUTH_SIWE_ETH_RPC_URL` | Optional `https` Ethereum mainnet JSON-RPC URL. The repository's configurations set `https://ethereum-rpc.publicnode.com`, a public endpoint without a key; a provider's own URL with its key in the path is a secret: remove the variable from the `.toml` and deploy first (`wrangler secret put` refuses a name the deployed Worker has as a variable), then set it with `wrangler secret put`. Used only for `eth_call`: a new account's ENS name (through ENS's Universal Resolver, offchain names included), and smart accounts' signatures (EIP-1271, and ERC-6492 for ones not yet deployed). The server takes its word for those: an address first linked by its key never signs in by the endpoint's word, but a smart account does, so use an endpoint you trust as much as you trust those accounts. Unset, only ordinary wallets (a key's signature) sign in, and names start empty |
| `AUTH_SIWE_WALLETCONNECT_PROJECT_ID` | Optional WalletConnect project ID (32 lowercase hex digits), from [Reown's dashboard](https://dashboard.reown.com), whose project lists this server's sign-in host among its allowed domains. Set it with `npx wrangler secret put AUTH_SIWE_WALLETCONNECT_PROJECT_ID --config wrangler.production.toml`, not in the `.toml`: it isn't secret, since the sign-in page shows it, but a project's users and requests count against its owner's plan and licence, so other deployments of the repository shouldn't pick it up. With `AUTH_SIWE`, "Continue with Ethereum" also reaches a wallet on another device, or in an app on this one, through WalletConnect: a QR code and a `wc:` link, then the same signed message. Where the browser has no wallet it goes straight there; where it has some, "WalletConnect" is one of the choices. The page loads its WalletConnect script, `/oauth/wallet-connect.js` (built from `browser/` by `scripts/wallet-connect.mjs` before `wrangler dev` and `wrangler deploy`, and served as a static asset, not a Worker request), only then, and its CSP allows WalletConnect's relay (`wss://relay.walletconnect.org`) and its Verify frame (`https://verify.walletconnect.org`), through which a wallet learns the page's real origin. No analytics are sent. Not a secret: the page sends it to the relay. WalletConnect's packages are under the WalletConnect Community License, not an open-source one: past 500 monthly active users (wallets that connect) or 2.5 million relay calls a month, Reown requires a paid commercial licence. Unset, browser wallets only. A wrong ID passes here and fails on the page ("WalletConnect couldn't start"); `node scripts/siwe-browser.mjs` checks the page with stand-in wallets |
| `AUTH_BLUESKY` | `true` or `false`, default `false`: with `AUTH_EXTERNAL`, `/oauth/authorize` also offers "Continue with Bluesky" (AT Protocol OAuth, any PDS) on an `https` host, or on `http://localhost` in development as AT Protocol's loopback client (its callback comes back through `127.0.0.1` on the same port), serving its client metadata at `/oauth-client-metadata.json` and its callback at `/oauth/bluesky/callback`; a new account's name starts as the profile's display name, else the handle, and with uploads on, a new account's avatar, or that of an account without one that adds Bluesky, is the account's Bluesky profile picture, where it has one that fits the avatar size. It reaches `cloudflare-dns.com`, `plc.directory`, `cdn.bsky.app`, and the account's handle, PDS and authorization server. Turning it on with `AUTH_EXTERNAL` off is a configuration error |
| `AUTH_EMAIL_FROM` | Unset by default. A plain sender address such as `login@server.apron.chat`, which turns [email sign-in](#email-sign-in) on; it needs Workers Paid, the `EMAIL` `send_email` binding and `AUTH_EMAIL_SERVER`, or the configuration check fails |
| `AUTH_EMAIL_SERVER` | The `wss://` (or `ws://`) address clients connect to, such as `wss://server.apron.chat/`, which emails and links name. Required, not derived: clients drop a link that names another address |
| `AUTH_EMAIL_LINK_URL` | The page emailed links open, `https` (or `http` on a loopback host). Unset, `https://link.apron.chat/`, which opens in any Apron client; most deployments keep it |
| `AUTH_EMAIL_<KEY>` | Replaces one of the plan's [email limits](#email-sign-in), such as `AUTH_EMAIL_SENDS_PER_DAY` |
| `ACTIVITY` | `true` advertises and relays typing (cap `activity`, section 4.2 of the spec); `false` turns it off. Unset, the plan decides: on for Workers Paid, off for Free. An admin's `/toggle activity` overrides it until toggled back. With it, registered users' read cursors are kept too (`ext.settings.read_cursors`) |
| `PRESENCE` | `true` or `false`: whether others see each user's `status` (protocol §4.5); needs push. The status users choose with `me` and their mutes are taken whatever it says. Unset, the plan decides: on for both. An admin's `/toggle presence` overrides it until toggled back. See [User status](#user-status-presence) |
| `LIVE_TEXT` | `true` or `false`: whether live text (`embed:terminal`, `embed:append`) is on where it is configured (`PUBLIC_ORIGIN` and `UPLOAD_SIGNING_KEY`). Unset, the plan decides: on for Workers Paid, off for Free. An admin's `/toggle livetext` overrides it until toggled back. `LIVE_TEXT_<KEY>` variables set its limits within their ceilings (see [Live text](#live-text)) |
| `GUEST_POSTING` | `true` lets guests post, react, join and leave rooms, and create threads under the guest quotas; default off in both plans, so guests only list rooms and read history until they sign in (with a passkey or an external sign-in). Announced in each guest's own `you`: `ext.permissions` is `{"write": false}` while guests only read (extension `ext:permissions`). With `ACCESS=lobby` it defaults on, whatever the plan, and is for the lobby only (guests post nowhere else); `false` makes them read the lobby only. With `ACCESS=private`, which has no guests, it means nothing |
| `ACCESS` | `public`, `lobby` or `private`, default `public`: who may come in by themselves ([policy](policy.md#access-modes)). `public`: anyone, as a guest or with a new account. `lobby`: newcomers (guests, and accounts they make themselves, which wait) see only the lobby room (`LOBBY_ROOM`) until an admin or mod lets them in with `/welcome <user_id>`; admins and mods close it to newcomers and open it again with `/lobby close` and `/lobby open`, kept in `_meta` (`toggle:lobby`). `private`: nobody gets in without an admin's token invite: no guests, no account made by a passkey, an email address, `external` or the passkey page, and nothing visible before sign-in; members join through `/invite-code` and `/invite-token`, and `/welcome` lets in a waiting account left from `lobby`. Anything else fails the configuration check. Switching needs no migration: waiting accounts are members in `public`, and refused in `private` |
| `LOBBY_ROOM` | The lobby room's `room_id` with `ACCESS=lobby`, default `lobby`: 1 to 32 lowercase letters, digits, `_` or `-`, starting with a letter, not `general` or `private…` (else the configuration check fails); read and checked only with `ACCESS=lobby`. Made on first start, titled "Public Lobby", permanent, and outside the created-room caps; a room already under the id becomes the lobby as it is. Changing it later makes a new lobby and keeps the old one outside the caps too, as an ordinary public room; an object keeps at most 4 lobby rooms this way, as each outlasts the mode outside the caps and the top-level rooms are bounded. A fifth `LOBBY_ROOM`, or one naming a mirror of another server's room (`ext:remote`), is logged as an error (`lobby_room_refused`) at each start, and while it stands the object serves its members but lets nobody new in (guests, new accounts and waiting accounts are refused, as [limits](limits.md#access-modes) says): set it back to one it had. A former lobby shared with other servers while the server was public is unshared at start (logged as `lobby_room_unshared`): its links leave it and its threads, as `/remote unshare` there does, which tells their mirrors. Ignored in other modes, where the room stays an ordinary public room |
| `SERVER_TITLE` | The `server` frame's `title` (protocol §3.1), a one-line plain name within the display-name policy (80 code points); unset or empty, left out, and clients show the server's address. The public demo sets it in `wrangler.production.toml`. An admin's `/server title` overrides it (see [Server title, description and avatar](#server-title-description-and-avatar)) |
| `SERVER_DESCRIPTION` | The `server` frame's `description`, a few words of CommonMark (at most 500 bytes) saying what the server is about; unset or empty, `general`'s description where it fits, else left out. The public demo sets it in `wrangler.production.toml`. An admin's `/server description` overrides it |
| `SERVER_AVATAR` | The `server` frame's `avatar`, the server's square icon: an `https:` URL, or a small `data:image/{png,jpeg,gif,webp};base64,` URL (at most 8 KiB); unset or empty, left out. The public demo sets it in `wrangler.production.toml`, to apron-web's icon. An admin's `/server avatar` overrides it |
| `APRON_ADMIN_TOKEN` | Optional secret, unset by default: 24 to 256 of `A-Z a-z 0-9 - _`, not starting `apron_bot_`, `apron_invite_`, `apron_join_`, `apron_device_`, `apron_session_`, or `apron_email_`. `auth` with `scheme: "token"` and this token signs in as the registered user `admin`, who is always an admin, from any origin and without a passkey ([SPEC section 5, Admins](../SPEC.md#admins)). Anyone holding it can act as the admin, so never put it in a Wrangler var or source: `npx wrangler secret put APRON_ADMIN_TOKEN --config wrangler.production.toml`. Delete the secret (`npx wrangler secret delete …`) to turn it off; the `admin` user never holds a passkey. A malformed value makes every request fail its configuration check. Locally, use `npx wrangler dev --var APRON_ADMIN_TOKEN:…` or `.dev.vars`. |
| `REMOTE_SELF` | Optional, unset by default: this server's own address as other Apron servers dial it, a `ws://` or `wss://` URI such as `wss://chat.example/ws` (scheme and host are lowercased; anything else is a configuration error). Set, it turns on extension `ext:remote` (shared rooms and their mirrors, the trusted federation recipe, [SPEC section 4](../SPEC.md#extension-extremote)): the `server` of `/remote invite`'s invites, the address a mirror checks its link is bound to, and where owners call its webhooks (`/remote/wake/<key>` on its host and port, which the generated edge rule lets through when `wrangler.production.toml` sets it, [edge admission](edge-admission.md)). An owner offers its links a webhook only with `WEBHOOK_SIGNING_KEY`; without it, a mirror of it stays connected. Unset, nothing of the extension exists. |
| `REMOTE_LINGER_MS` | Optional, 30000 by default, 0 to 600000: how long a mirror keeps its connection to an owner open with nothing to read or forward (extension `ext:remote`); the owner's webhook call opens it again. 0 stays connected, registers no webhook, and removes on each connection the webhooks an earlier start registered on the owner. |
| `REMOTE_MIRROR_MESSAGES` | Optional, 600 by default, 0 to 1000000: how many new messages a mirror of this server's rooms may post here a minute, as all its remote users together, beyond each user's own limits (extension `ext:remote`), so that a mirror that makes a new remote user for each message is held to it; past it a post is `retry_after`. 0 is no such bound. As Go's `aprond` `--remote.mirror-messages`. |
| `REMOTE_USERS` | Optional, 1000 by default, 0 to 1000000: how many remote users each server this server links to, or whose rooms it mirrors, may have here (extension `ext:remote`). Remote users are no accounts: they never count toward `registeredAccounts`, so no link can close registration here; all servers' together are at most as many as `registeredAccounts` allows, a pool of their own. Past it a link's act-as that would make a new one is `denied`, and a mirror leaves the user out (`remote_user_skipped`); none that exists is removed for it. |
| `REMOTE_NEW_USERS` | Optional, 60 by default, 0 to 1000000: how many new remote users each link may make here a minute by acting as them (extension `ext:remote`); past it such an act-as is `retry_after` "Link remote user limit reached". 0 is no such bound. A mirror's copies of an owner's users are not held to it. |
| `MEDIA_ORIGIN` | Exact https origin where the upload bucket serves objects, such as `https://media.apron.chat`; with `PUBLIC_ORIGIN`, `UPLOAD_SIGNING_KEY` and the `MEDIA` binding, turns uploads on for a plan that has them. Announced as `ext.media.origins` (extension `ext:media`) when it is not `PUBLIC_ORIGIN` |
| `MEDIA_NOSNIFF` | `true` once the media host sends `X-Content-Type-Options: nosniff` (the `apron_media_nosniff` edge rule): attachments may then be text, listed as `text/markdown` and `text/plain` in `ext.media.upload` and served as Markdown. Unset or `false`, text is refused, as nothing would stop a page loading an uploaded text as a script. Not needed where `MEDIA_ORIGIN` is `PUBLIC_ORIGIN`: the Worker serves its uploads with `nosniff` itself |
| `PUBLIC_ORIGIN` | This Worker's exact public origin, which `write_url`s and live text `url`s point at; with `UPLOAD_SIGNING_KEY`, configures live text |
| `WEBHOOK_SIGNING_KEY` | Secret: up to three `whsk_` Ed25519 keys, the current one first, that sign webhook calls and their tokens; turns push kind `webhook` on (see [Webhooks](#webhooks)). Set with `npx wrangler secret put WEBHOOK_SIGNING_KEY --config wrangler.production.toml` |
| `WEBHOOK_DEV_URLS` | Local development only, unset by default: loopback URL prefixes (`http` or `https` on `localhost`, `127.0.0.1` or `[::1]`, any port, path ending in `/`) that a webhook `url` may start with in place of a public `https` URL (see [Webhooks](#webhooks)). Any other prefix fails the configuration check |
| `UPLOAD_SIGNING_KEY` | Secret of at least 32 characters that signs `write_url`s, of uploads and of live text; set with `npx wrangler secret put UPLOAD_SIGNING_KEY --config wrangler.production.toml` |
| `VAPID_PUBLIC_KEY` | Uncompressed P-256 public key, unpadded base64url (`node scripts/vapid-keys.mjs`); with `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`, turns push on and is advertised as `server.push.webpush.vapid_key` |
| `VAPID_PRIVATE_KEY` | Secret: the matching 32-byte private key, unpadded base64url; set with `npx wrangler secret put VAPID_PRIVATE_KEY --config wrangler.production.toml` |
| `VAPID_SUBJECT` | `mailto:` address or `https:` URL sent to push services in each VAPID token as the operator's contact |
| `PUSH_HOSTS` | Comma-separated push service hosts registrations may name, `*.host` for a host's subdomains, or a standalone `*` for any public host; unset, the browsers' own services (see [Push](#push)) |
| `PUSH_HOSTS_EXTRA` | Push service hosts added to `PUSH_HOSTS` (or its defaults), written the same way; unset, none |
| `OG_MEDIA_HOSTS` | Comma-separated hosts whose `og` media (`image`, `video`, `audio`) a link embed keeps, `*.host` for a host's subdomains, a standalone `*` for any host, or empty for none; unset, big platforms' image CDNs (see [Link preview media](#link-preview-media)) |
| `OG_MEDIA_HOSTS_EXTRA` | Hosts added to `OG_MEDIA_HOSTS` (or its defaults), written the same way; unset, none |
| `PUSH_DELAY_SECONDS` | Whole seconds, 0 to 60, a message's wake waits before it pushes; unset, the plan's `push.delaySeconds`; `0` pushes at once |
| `DORMANT_ACCOUNT_DAYS` | Whole days, 0 to 3,650, without activity after which an account is dormant: left out of member listings, except in private rooms, until it signs in ([Account upkeep](#server-tiers)); push registrations last as long, at least 2 days; unset or `0`, off, and they last the plan's `pushExpiryDays` |
| `DELETE_AFTER_DORMANT_DAYS` | Whole days, 0 to 3,650, an account may stay dormant before the daily upkeep deletes it; unset or `0`, never; needs `DORMANT_ACCOUNT_DAYS` |
| `ACCOUNT_ID` | The Cloudflare account whose analytics the account-usage stop and the budget guard read; a Wrangler var (see [Editing the deployment budget](#editing-the-deployment-budget)) |
| `ACCOUNT_ANALYTICS_TOKEN` | Secret: a read-only account analytics token; with `ACCOUNT_ID`, turns the account-usage stop on, and with `METRICS_DATASET` too, `/status`'s active users |
| `METRICS_DATASET` | The Analytics Engine dataset the `METRICS` binding writes, for `/status` to read active users back (the binding does not tell the Worker its name; `npm run budget:check` holds the two equal); unset, `/status` leaves active users out |
| `ZONE_ID` | The zone holding `apron_budget_stop`; a Wrangler var (see [Budget guard](#budget-guard)) |
| `EDGE_STOP_TOKEN` | Secret: an API token with Zone WAF edit permission on `ZONE_ID`, which the budget guard and the flood trip use |
| `BACKUP_EVERY`, `BACKUP_KEEP`, `BACKUP_PRIVATE_ROOMS` | Backups of history to the `HISTORY_BLOB` bucket, gzip-compressed and not encrypted: a schedule (empty: on demand only), how many files of each kind are kept (default 14), whether private rooms are included (default `true`). See [Backups and imports](#backups-and-imports) |
| `ADMISSION` | `true` (the default) or `false`: operator admission switch; `false` rejects new sockets in the entry Worker with 503 before the limiter or DO call; existing sockets remain subject to DO budgets |
| `ENVIRONMENT` | Set to `development` to make the local web client and `wrangler dev` (`http://localhost:5173`, `http://localhost:8787`) the passkey origins when `AUTH_PASSKEY_RP_ORIGINS` is unset and `ALLOWED_ORIGINS` is `*`; any origin connects in every environment unless `ALLOWED_ORIGINS` lists them |
| `NODE_ENV` | Set to `test` for the same local passkey origins in tests; elsewhere, with `ALLOWED_ORIGINS` `*`, there are none unless `AUTH_PASSKEY_RP_ORIGINS` names them |

### Server tiers

The server refuses work in tiers, each scoped and timed by what fires it,
and each lifting by itself (`src/store/sqlite-store.ts`, `ApronDemoServer.currentTier`):

| Tier | Fires on | Does | Lifts |
| --- | --- | --- | --- |
| open | | Everything works | |
| degraded | Today's foreground SQL reads or writes, or frames, at `DEGRADE_SHARE` (70%) of their ceiling | Live text, uploads and older history (`history` with `before`, except the newest page: `before` alone within two pages of the head) get `retry_after` (`data.reason` `degraded`); chat works | UTC midnight |
| exhausted | One of those at 99% (`EXHAUSTED_SHARE`; the ledger refuses work just short of 100%) | New work is refused with `retry_after` until the reset; open connections stay; admins' frames and `/status` still answer | UTC midnight |
| account stop | The estimated overage past `BILL_CAP_DAY` ($5) today or `BILL_CAP_MONTH` ($25) this month (the account-usage stop; on Free, 90% of a daily allowance) | 503 and sockets closed once, as it starts | The day's or month's end |
| paused (attack) | The attack pause (below): traffic burning $1 an hour or more and mostly refused | Everything refused with 503, every socket closed (admins' too), and the edge stop turned on for the hold | When the hold ends: 10 minutes, doubling with each pause that UTC day, at most 4 hours; at once with `ATTACK_PAUSE=false` |

Every change of tier is announced to the admins (see the admin alert above),
going up and coming down, with why. It is evaluated at most once a minute on
frames and alarms, and at once after an overrun or a fresh usage reading, so
a change while nobody is connected is told at the next event. The edge stop
(budget guard) sits past these and is announced on and off by the guard.

**Attack pause.** The object prices recent traffic in *shadow dollars*:
each billed event at its overage rate, as if every inclusion were spent
(`src/burn.ts`). It counts its own fetches (each an entry Worker request
and an object request), WebSocket messages (a twentieth of a request),
alarms and RPCs, plus the requests the entry Worker answers without it
(refusals by the attempt limiters, media, assets), which each isolate
samples one in 100 and reports at most once a second (`noteEntrySamples`).
Each event's sampled log is priced too; SQL rows and duration are left
out, since the app's ceilings bound them. Over a rolling 10 minutes:

- $1 an hour or more over the last 2 minutes, with 80% or more of the
  requests refused, is a flood: the server pauses.
- $1 an hour or more over the 10 minutes, with half or more refused, is
  sustained abuse: the server pauses.
- $1 an hour or more mostly admitted is a busy day, not an attack: the
  admins are told (at most once an hour, `burn` metric) and the server
  stays open; the bill cap bounds what it costs.
- Breakers never pause the server, however many are open: each refuses
  only its own action, and each is announced.

For scale, a deploy's reconnect wave or a front-page peak (500 sockets,
a few thousand frames a minute) burns a few cents an hour; $1 an hour is
about 30,000 refused requests a minute. The pause closes every
connection, refuses every request with 503 and a `Retry-After` of the
hold, and turns on the edge stop with the hold written into the rule's
description (`[attack hold until …]`), which the budget guard honours
before it lifts the rule. Its 503 carries `Apron-Server-Paused` (the end,
in epoch milliseconds), so each entry Worker isolate refuses by itself for
up to 5 minutes at a time and a flood costs no object requests even if the
edge stop fails; the admins are told when it could not be turned on. The
first pause in a UTC day holds 10 minutes, and each later one twice as long
as the one before, at most 4 hours: a flood still going pauses again within
minutes of the lift and escalates, while a short burst costs everyone ten
minutes. Should analytics fail, the guard still
lifts an edge stop whose attack hold has passed. It is logged
(`attack_paused`), counted (`attack` metric) and announced as the `paused`
tier; a wake stays paused. The meter itself is in memory, so it starts
empty after a wake.

To turn it off, set `ATTACK_PAUSE = "false"` in `wrangler.production.toml`
and deploy: what would pause then only tells the admins (at most once an
hour), a pause in force ends, and the budget guard lifts the edge stop at
its next run whatever hold it carries. The bill cap still applies.

**Launch profile.** Paid's limits are sized for a front-page day (about
40,000 visitors, a tenth of them registering): 500 open connections (the
memory bound: 64 KiB of incoming frames queued per connection, 8 small or 2
of the largest, within 32 MiB; load-test the broadcast before raising it
further), 300,000 admissions, 6 million frames (5,000 a minute), 400,000
history pages, 5,000 registrations (20 per address), 50,000 accounts, 600
posts a minute and 60,000 a day, 9 million foreground rows written, and
500,000 limiter rows (a new address takes four, so about 125,000 addresses
a day). A guest visit writes about 30 rows from a new address and 15 from
a known one, so a front-page day's connections write about 2 million.
Early in a month these cost nothing; a day at every ceiling once the
month's inclusions are spent would cost about $11, and the daily bill cap
stops it at $5. Per address, for an office or campus behind one: 24 guest
connections (32 in all), 30 admissions, 60 upgrade attempts and 64 sign-in
attempts a minute, 480 frames a minute, and 30,000 history pages a day. The server-wide frame minute exempts `auth`, so a
reconnect wave signs in before its deadline. Daily refusals ask clients to
wait until UTC midnight. Pings stay at 45
seconds (150 to go stale): the runtime answers them without waking the
object, which is not billed, and a dead socket must be found quickly, since
it holds a slot, shows its user online, and keeps their mentions from
being pushed until it goes stale. Guest visits cost less: a guest scrolls back (`before`
alone) at most `guestHistoryDepth` records from a room's head, its history is charged to its address only, and a full server
closes the guest whose client said nobody attends it (`status` `idle`) for
10 minutes or more, with no frame since (close code 4000), to admit a
newcomer that passes every other check: never for a status probe, never a
guest who is reading, and never for an address whose own guest was evicted
in the last 10 minutes, so evictions cannot cascade.

**Account upkeep.** With `DORMANT_ACCOUNT_DAYS` set (whole days, 0 to
3,650; unset or 0, dormancy is off), a registered account inactive that long
is *dormant*: outside private rooms, `room_list` and `room_update` `joined`
leave it out of rooms' `members` and `users`, as a truncated listing leaves
members out (PROTOCOL.md §4.2.1), with `member_count` saying how many joined.
Nothing of it changes: it keeps its passkeys, sessions, tokens, memberships, read
cursors, status and `user_id`, and its next sign-in
wakes it at once. A listing that names a `user_id` (`room_list` `user_id`)
still finds it. A private room lists its dormant members too, as clients name
an untitled one for its members. Push registrations last as long as an account takes to go
dormant (`DORMANT_ACCOUNT_DAYS` replaces the plan's `pushExpiryDays`, at
least 2 days): clients renew them at each connection, so an account that
only receives mention pushes stays reachable by them until the day it goes
dormant and is hard to mention, and its registrations expire with it. Activity is an account's
creation, profile changes and sign-ins (a passkey, an external sign-in, a
session resume or a token, recorded at most once a day, and hourly by this
upkeep for those connected), and its last departure (`seen`); receiving
pushes alone, or its bot's activity, is not. An account with a role
(admins, mods, bots, placeholders), the admin user, a remote user (an `@` in
its id, extension `ext:remote`) and one connected now are never marked.

Dormancy is stored, so listings outside private rooms cost the same however
many accounts are dormant: `identities.dormant_ms` (when it was marked) and
`memberships.dormant`, with a partial index of the awake memberships
(`memberships_awake_idx`) that listings read. Once a UTC day the upkeep
marks (`SqliteStore.markDormant`): it reads every identity once, 2,000 a run
in `user_id` order, running again soon from where it stopped
(`dormant_mark_cursor` in `_meta`) until the pass is done, and starts no
other that day (`dormant_mark_day`); it rewrites the changed accounts'
memberships. The same scan wakes a marked account that has a role or
activity since; a sign-in wakes its own at once, rewriting its memberships,
and so do a `/rename` and a `/merge-accounts` (into the account that remains,
the memberships moved from a dormant one included).
An object from before the columns gains them, and the index, at its first
mark (charged as maintenance, reserving twice the rooms' member counts);
until then listings and sign-ins skip dormancy. A user an admin adds to a
room while dormant is listed there until they next go dormant.
`/users dormant` shows admins a room's dormant members, those included, with
how they sign in; it reads the room's memberships only when run, so dormancy
costs nothing more day to day for it.

With `DELETE_AFTER_DORMANT_DAYS` also set (whole days; unset or 0, never),
the upkeep removes accounts dormant that long and inactive since
(`SqliteStore.pruneDormantIdentities`), longest dormant first, 100 a run and at most 10 runs a UTC day, so a backlog
spreads over days. It never removes one with a role, the admin user, a
remote user, one connected now or whose bot is, one whose bot holds a role
of its own, or one with a live upload (its avatar expires first, up to 61
days after its owner's last sign-in). Its bot goes with it, and its
passkeys, memberships, read cursors, status, mutes, push subscriptions,
tokens and limiter rows. Its content stays in history, under the name it
was posted with, until it expires like anything else. Its `user_id` is
retired, as `/purge` retires one, at the log head: once history has expired
past that position (by an hour of log IDs), or the whole log has, it may be
issued again, once every token of the old account and its bot is revoked. A
move or an editor's save that logs the account's content again moves its
position to that record. Nothing logged names it any more by then, and a
session carries the user handle it was issued under, so a new account under
the id never resumes an old one's (a session from before sessions carried
handles resumes only for an account from before then). Without deletes,
`registeredAccounts` fills for good: past it, registration is refused.
`/status` counts the accounts removed (with those the idle prune of earlier
versions removed). Once a day the same upkeep clears mutes that ran out.
Device tokens never expire for going unused, as passkeys don't, unless
`idleAccountSeconds` is set: one unused that long then stops working and is
forgotten. A bot whose only role is `bot` that neither signs in nor posts for
`DORMANT_ACCOUNT_DAYS` (a week with dormancy off) is signed out. Expired attached files and avatars are deleted from R2 by the
server when cleanup forgets them, not only by the bucket's lifecycle rules,
so a dormant account's avatar goes after `avatarRetentionSeconds`.

**Storage overruns.** Every operation reserves the SQL rows it may read and
write before it runs. One that uses more is an *overrun*: a wrong estimate,
not a cost emergency. It is observed: the operation finishes, its excess is
charged to the day's budget (so the ceilings above stay true), and it is
logged (`accounting_overrun`) and counted (`accounting` metric) under the
operation's name with the user and address it acted for. The day's first
overrun is announced to the admins. Three overruns of one foreground
operation within an hour, or one past a hundredth of a day's SQL ceilings
(an estimate that wrong may be unbounded), open its *breaker*: that one
operation gets `retry_after` (`data.reason` `operation_paused`) for an hour
(`BREAKER_MS`), announced as it opens and closes; everything else works.
An operation is named by the `SqliteStore` method that made its reservation
(`src/store/sqlite-store.ts`), by its own name: `getIdentity` for the
store's `accounts.get`.
Maintenance work, operator alerts, admin commands and the operations every
request passes through (frames, admission, room lookup) are never refused
by a breaker; their overruns are still charged, logged and told. Nor are
the operations people cannot use the server without (`BREAKER_ALERT_ONLY`:
signing in and registering, the room list and members, and history): their
overruns are told to the admins at most once an hour each instead, so a
wrong estimate there is fixed rather than locking everyone out. Breakers
survive a wake, and `/status` lists them.

**Throttle trips.** A refusal that lasts five minutes or more
(`LONG_THROTTLE_SECONDS`: the tiers above, daily limits, an open breaker)
is a *trip*. The user is told once an hour per connection and trigger, in
a `~private` message saying what happened, until when, and a code and time
to report to an admin. It is then logged (`throttle_tripped`, with the
trigger, method and user), written to the `throttle` metric for later
analysis, and counted in `/status` ("Throttles tripped in the last 24
hours", by trigger). A trigger is the refusal's `data.reason`, else its
message as a slug (`daily_posting_limit_reached`). A connection refused at
admission for as long is counted once an hour per address, with no
message. Repeats within the hour are refused as usual, uncounted.

Earlier versions closed the server for good on any overrun until an operator
deployed a new `ACCOUNTING_RECOVERY`; that variable is no longer read, and a
stop such a version left is cleared on the next wake
(`accounting_unsafe_retired`). A storage failure (`Server storage is
unavailable; try again shortly`) still refuses work until storage works again
and clears itself (`accounting_uncertain_recovered`).

Numeric values are positive safe integer counts. Values named `Bytes` count
UTF-8 bytes, `CodePoints` count Unicode code points, and values named `Seconds`
are durations. `Limit`, `Embeds`, `Connections`, `Records`, and `Identities`
are item/count caps. `Bytes` on storage watermarks means effective occupied
SQLite bytes. Posting, history, authentication, frame, and admission `Minute`
limits are token buckets (`src/limiter.ts`): a principal may spend a burst at
once (a minute's worth, or `historyBurstPer*` for history) and then the rate
a minute, and a refused request learns its exact wait. `Day` limits use the
server's effective monotonic time and UTC calendar date; a backward
wall-clock jump cannot reset them. Cleanup and deduplication run in bounded
batches/records, while `foreground*` and `maintenance*` are daily SQL
operation budgets.

`threads` counts active thread rooms (rooms with a `parent_room_id`)
and the top-level rooms admins and mods create (at most 16 of them);
`threadsPerUser` (at most `threads`) caps the active threads one
registered user has created, so one account cannot take every slot; a user
holding any role (one an admin gave, as for `trustedPostsPerMinute`) is held
only to `threads`, since a moderator re-threading conversations starts
many. `threads` has no fixed ceiling: a room listing names twice as many
threads (at least 200) and is sent whole, so its worst case must stay
within 2 MiB (`roomListingWorstBytes`, `MAX_ROOM_LISTING_BYTES`): every
room it holds at `roomMetadataMinBytes` plus 256 bytes, and
`roomMetadataTotalBytes` besides. It holds the rooms it names (the caller's
private rooms, at most `privateMembershipsPerUser`, among them) and the
caller's joined rooms it does not, read by `room_id` so `joined` is
complete, at most `MAX_LISTED_USER_ROOMS` (373), and the top-level rooms
(`general`, up to 4 lobby rooms and the created ones). Lobby rooms outlast
`ACCESS=lobby` (an object keeps every one it had), so they are counted on
every deployment, which lowered the ceiling below from 513. At the default
room metadata limits that is about 1 MiB at 100 threads and allows up to 509; a
typical listing is a few KiB (a thread with a short description adds about
300 bytes). Listing and room-count reservations
scale with it; what a user's own listing and a connection's attachment carry
(`MAX_USER_ROOMS`, `MAX_LISTED_USER_ROOMS`) stays fixed, calibrated at 100
(`CALIBRATED_THREAD_LIMIT`).
`privateRooms` (at most 200) counts active private rooms apart from the
threads; `privateRoomsPerUser` caps the active private rooms one registered
user has started, and `privateMembershipsPerUser` (at most 50, and at least
`privateRoomsPerUser`) the private rooms one user is in, theirs and those
others added them to, which `ext.settings.private_rooms` advertises.
`roomMetadataBytes` (8 KiB) bounds a room's serialized client fields
(`title`, `description`, `ext`), so a description can hold room notes or
another evergreen document. Every bulk path carries every room's fields:
the joined `room_list` at every connection, a parent's thread listing, and
the retention `room_update`. So what rooms hold past `roomMetadataMinBytes`
(1 KiB) counts against `roomMetadataTotalBytes` (256 KiB), all rooms
together, private rooms and those no listing names included. A `room_set` that would grow that total
past it is `too_large`. A room within the minimum, or a save that does not
grow its room's excess, is always accepted: a full total stops only long
room notes, never a new or renamed room (a title and a thread's quoted first
message fit 1 KiB), and rooms can shrink under a lowered limit. A listing
is then at most the minimum per room plus the total. The total is one
`_meta` row (`room_fields_excess`) that SQLite keeps itself: triggers on
the rooms table add or take away a room's excess whenever a room is made,
saved or removed, whatever made the change (a save, an import, a purge,
cleanup), each one `_meta` row read and written; a rewrite that changes
only a room's `creator_id` (`/rename`, `/purge`) leaves it. The check reads that row,
and only a save that grows its excess makes it. The total is counted for
one `roomMetadataMinBytes`: after the minimum changes, or in an object made
before the count, the first cleanup counts every room again (one read of
each); until then the check counts only the rooms a listing names. The
first save it refuses tells the admins (see Admin alert under [Budget
guard](#budget-guard)), naming the public rooms holding the most past the
minimum, found by an index on the fields' size, however old, so they know
which to shorten. An admin's `/history import` restores rooms' fields as
the archive has them: they count toward the total, but the import is not
refused by it, so a listing's worst case assumes none passed it. All three are set in the `[vars]` of `wrangler.toml` and
`wrangler.production.toml` (`LIMIT_ROOM_METADATA_BYTES`, `LIMIT_ROOM_METADATA_MIN_BYTES`,
`LIMIT_ROOM_METADATA_TOTAL_BYTES`). A user's `ext` is at most 512 bytes serialized
(`MAX_USER_EXT_BYTES` in `src/content/user.ts`, not configurable: every connection
of the user carries it in its attachment). The `anonymous*` variables
configure the guest tier (the `guest` auth scheme).

Guests are numbered `guest_1`, `guest_2`, … from a server-wide counter. The
object reserves `guestNumberBlock` numbers at a time with one durable write
(about four written rows with the reservation's bookkeeping), then hands them
out from memory. A restart, eviction, or hibernation wake forgets the
in-memory block, so the unused numbers are skipped; numbers are never
reissued. The default of 10 favours a meaningful count over saved writes:
this object sleeps between quiet visits, and each visit after a sleep burns
the rest of a block whatever its size, so a block of 1,000 would number
occasional visitors 1, 1001, 2001, … while saving at most about 1,600 written
rows a day (at most 400 blocks for the 4,000 guest admissions a day, against
about 60 rows each guest connection already writes). Raise it only for a
deployment that stays awake.

The numeric rows are grouped by their unit and enforcement scope:

- History: `historyHotRecords`, `historyD1Records` and `historyColdRecords` (counts of records), and
  `cleanupThresholdPercent` (a percent, at most 100; [above](#history-retention)).
- Durations: `historyMaxAgeSeconds` ([History
  retention](#history-retention)), `roomCreationWindowSeconds` ([Rooms and
  the caps](#rooms-and-the-caps)), `cleanupIntervalSeconds`, `challengeTtlSeconds`,
  `sessionTtlSeconds` (a passkey session token's lifetime, renewed on each
  resume), `idleAccountSeconds` (unused device tokens, 0 for never, account upkeep, above), `authTimeoutSeconds`, `dedupTtlSeconds`, and
  `statusCoalesceSeconds`, `offlineGraceSeconds`, `presenceAlarmSeconds` and
  `guestPresenceAlarmSeconds` (each at most 60, the last a multiple of the one
  before; see [User status](#user-status-presence)).
- Payload/storage bytes: `maxFrameBytes`, `maxTextBytes`, `maxSnapshotBytes`,
  `maxRequestIdBytes`, `maxNameBytes`, `historyMaxResponseBytes`, `pendingBytesPerConnection`,
  `databaseHighWaterBytes`, `databaseHardTargetBytes`,
  `databaseResumeLowWaterBytes`, `roomMetadataBytes`, `roomMetadataMinBytes`,
  `roomMetadataTotalBytes`, `maxCredentialBytes`,
  `maxChallengeBytes`.
- Parser, item, and concurrency counts: `maxJsonDepth`, `maxJsonNodes`,
  `maxNameCodePoints`, `maxEmbeds`,
  `historyPageSize`, `historyMaxPageSize`, `guestHistoryDepth`, `concurrentHistoryPerConnection`,
  `registeredAccounts`, `openConnections`, `guestConnectionsPerIp`,
  `registeredConnectionsPerUser`, `connectionsPerIp`,
  `pendingFramesPerConnection`, `policyViolationsBeforeClose`, `cleanupBatch`,
  `threads`, `threadsPerUser`, `privateRooms`, `privateRoomsPerUser`,
  `privateMembershipsPerUser`, `reactionUsersPerMessage`, `reactionEmojisPerUser`,
  `limiterRecords`, `frameLease`, `roomListMembersPerRoom`, `guestNumberBlock`,
  `activityMaxTypingSeconds`, `pingSeconds` (advertised as `server.ping`), `pingTimeoutSeconds`,
  `unpingedTimeoutSeconds` (seconds; the ping timeout must be at least twice
  the interval, and the timeout for a connection that never pinged at least
  the ping timeout). `roomListMembersPerRoom`
  is how many registered members each room lists in `members`, in `user_id`
  order, besides every connected member; each costs two indexed reads per
  listed room. Every room listed with its members says how many joined in
  `member_count`, whether or not it lists them all. `guestNumberBlock` is how many guest numbers (`guest_<n>`) one
  durable write reserves; see above. `guestHistoryDepth` is how many records
  back from a room's head a guest may page with `before` alone (at most
  1,000; the newest page is always open): enough to look around every public
  room and thread before signing up, while scrolling further back is for
  accounts. Measuring a page reads up to that many rows, so a refused page is
  still charged to the guest's address like a served one. Only the object's
  SQLite is counted: a page reaching below its floor, into a tier below,
  counts as the full depth, so guests page there only through the newest
  page or `after`.
- Minute budgets: `historyRequestsPerUserMinute` and
  `historyRequestsPerIpMinute` (after bursts of `historyBurstPerUser` and
  `historyBurstPerIp`, which must drain within the hour cleanup keeps an idle
  limiter row), `guestPostsPerMinute`,
  `registeredPostsPerMinute`, `trustedPostsPerMinute`, `ipPostsPerMinute`, `globalPostsPerMinute`,
  `authAttemptsPerIpMinute`, `framesPerConnectionMinute`,
  `framesPerIpMinute`, `connectionAdmissionsPerIpMinute`,
  `globalFramesPerMinute` (server-wide, in memory),
  `roomListRequestsPerUserMinute` and `activityBroadcastsPerUserMinute` (per
  user across their connections).
- UTC-day budgets: `historyRequestsPerUserDay`, `historyRequestsPerIpDay`,
  `historyRequestsPerDay` (server-wide, on the day's budget row; past it,
  history waits for the reset and everything else goes on; a page a user's
  or IP's limits refuse is not counted), `guestPostsPerDay`, `registeredPostsPerDay`, `trustedPostsPerDay`,
  `ipPostsPerDay`, `globalPostsPerDay`, `registrationsPerIpDay`,
  `registrationsPerDay`, `connectionAdmissionsPerDay`,
  `processedFramesPerDay`, `sqlWritesPerDay`, `sqlReadsPerDay`,
  `foregroundWritesPerDay`, `maintenanceWritesPerDay`,
  `foregroundReadsPerDay`, `maintenanceReadsPerDay`.

| Variable | Workers Paid default | Workers Free, where different |
| --- | ---: | ---: |
| `historyHotRecords` | 5000 | 0 |
| `historyMaxAgeSeconds` | 0 | 86400 |
| `historyD1Records` | 100000 | 0 |
| `historyColdRecords` | 0 |  |
| `cleanupIntervalSeconds` | 86400 | 3600 |
| `challengeTtlSeconds` | 120 |  |
| `sessionTtlSeconds` | 2592000 |  |
| `idleAccountSeconds` | 0 |  |
| `maxFrameBytes` | 32768 | 16384 |
| `maxTextBytes` | 16384 | 4096 |
| `maxSnapshotBytes` | 24576 | 8192 |
| `maxJsonDepth` | 8 |  |
| `maxJsonNodes` | 2048 |  |
| `maxRequestIdBytes` | 128 |  |
| `maxNameCodePoints` | 80 |  |
| `maxNameBytes` | 320 |  |
| `maxEmbeds` | 4 |  |
| `historyPageSize` | 20 |  |
| `historyMaxPageSize` | 50 |  |
| `historyMaxResponseBytes` | 262144 |  |
| `historyRequestsPerUserMinute` | 20 | 10 |
| `historyRequestsPerIpMinute` | 60 | 30 |
| `historyBurstPerUser` | 60 | 30 |
| `historyBurstPerIp` | 120 | 60 |
| `historyRequestsPerUserDay` | 3000 | 1000 |
| `historyRequestsPerIpDay` | 30000 | 2000 |
| `historyRequestsPerDay` | 400000 | 5000 |
| `guestHistoryDepth` | 200 |  |
| `concurrentHistoryPerConnection` | 1 |  |
| `guestPostsPerMinute` | 5 |  |
| `guestPostsPerDay` | 200 | 100 |
| `registeredPostsPerMinute` | 20 |  |
| `registeredPostsPerDay` | 1000 | 500 |
| `trustedPostsPerMinute` | 100 | 50 |
| `trustedPostsPerDay` | 4000 | 2000 |
| `ipPostsPerMinute` | 120 | 30 |
| `ipPostsPerDay` | 5000 | 1000 |
| `globalPostsPerMinute` | 600 | 60 |
| `globalPostsPerDay` | 60000 | 5000 |
| `registrationsPerIpDay` | 20 | 3 |
| `registrationsPerDay` | 5000 | 100 |
| `registeredAccounts` | 50000 | 10000 |
| `authAttemptsPerIpMinute` | 64 | 10 |
| `openConnections` | 500 | 100 |
| `guestConnectionsPerIp` | 24 | 2 |
| `registeredConnectionsPerUser` | 8 | 3 |
| `connectionsPerIp` | 32 | 10 |
| `connectionAdmissionsPerIpMinute` | 30 | 5 |
| `connectionAdmissionsPerDay` | 300000 | 2000 |
| `authTimeoutSeconds` | 30 |  |
| `pendingFramesPerConnection` | 8 |  |
| `pendingBytesPerConnection` | 65536 | 131072 |
| `framesPerConnectionMinute` | 120 | 60 |
| `framesPerIpMinute` | 480 | 120 |
| `processedFramesPerDay` | 6000000 | 100000 |
| `policyViolationsBeforeClose` | 3 |  |
| `globalFramesPerMinute` | 5000 | 300 |
| `activityBroadcastsPerUserMinute` | 10 |  |
| `roomListRequestsPerUserMinute` | 6 |  |
| `activityMaxTypingSeconds` | 30 |  |
| `frameLease` | 10 |  |
| `roomListMembersPerRoom` | 200 | 100 |
| `pingSeconds` | 45 |  |
| `pingTimeoutSeconds` | 150 |  |
| `unpingedTimeoutSeconds` | 900 |  |
| `guestNumberBlock` | 10 |  |
| `statusCoalesceSeconds` | 60 |  |
| `offlineGraceSeconds` | 60 |  |
| `presenceAlarmSeconds` | 15 | 60 |
| `guestPresenceAlarmSeconds` | 60 |  |
| `sqlWritesPerDay` | 10500000 | 80000 |
| `sqlReadsPerDay` | 120000000 | 3000000 |
| `foregroundWritesPerDay` | 9000000 | 60000 |
| `maintenanceWritesPerDay` | 1500000 | 20000 |
| `foregroundReadsPerDay` | 100000000 | 2500000 |
| `maintenanceReadsPerDay` | 20000000 | 500000 |
| `databaseHighWaterBytes` | 805306368 | 100663296 |
| `databaseHardTargetBytes` | 1073741824 | 134217728 |
| `databaseResumeLowWaterBytes` | 671088640 | 83886080 |
| `cleanupBatch` | 100 |  |
| `threads` | 100 |  |
| `threadsPerUser` | 25 |  |
| `roomCreationWindowSeconds` | 2592000 |  |
| `roomMetadataBytes` | 8192 |  |
| `roomMetadataMinBytes` | 1024 |  |
| `roomMetadataTotalBytes` | 262144 |  |
| `privateRooms` | 100 |  |
| `privateRoomsPerUser` | 5 |  |
| `privateMembershipsPerUser` | 20 |  |
| `reactionUsersPerMessage` | 32 |  |
| `reactionEmojisPerUser` | 8 |  |
| `dedupTtlSeconds` | 86400 |  |
| `limiterRecords` | 500000 | 10000 |
| `maxCredentialBytes` | 16384 |  |
| `maxChallengeBytes` | 16384 |  |
