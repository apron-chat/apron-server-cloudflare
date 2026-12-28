# Developer and operator guide

How to run, extend, connect to, and deploy the Apron public demo Worker. For
the protocol contract and design, see the [implementation specification](../SPEC.md).

## Overview

A single SQLite Durable Object serves the permanent `general` room, the
top-level rooms admins and mods create, their thread rooms, and users'
private rooms over hibernating WebSockets. The backend supports guest access,
discoverable passkeys, complete-snapshot history, message
replacement/deletion/restoration/moves, emoji reactions, and a rolling
retention floor. Guests only read (set `GUEST_POSTING=true` to let them
post); signing in with a passkey lets a user post and invite a bot.

It speaks protocol 11 and advertises:

- always: `history`, `edit`, `rooms`, `reactions`, `command` (`/help`,
  `/invite-bot`, and admin commands), `ext`, and the extensions
  `ext:settings`, `ext:limits`, `ext:permissions` and `ext:command_list`
  (EXTENSIONS.md), with liveness pings (`server.ping`);
- `activity` (typing) with the Workers Paid budgets (`ACTIVITY` overrides);
- `embed:upload` and `ext:media` when uploads are configured, and
  `ext:emoji` once an admin, mod or friend adds a custom emoji with
  `/emoji add`;
- `status` and push when VAPID keys are set;
- `external` and `ext:oauth` (its token endpoint, which takes a public
  client's `client_id` in the form or with HTTP Basic and an empty password,
  and its metadata) with `AUTH_EXTERNAL`, on the passkey page's host;
  its sign-in page also offers Ethereum (`AUTH_SIWE`) and Bluesky
  (`AUTH_BLUESKY`) where those are on, and then `ext:auth_external`, which
  lists those ways so a client can offer each and open the page on it.

See [authentication and policy](policy.md) and [the implementation
specification](../SPEC.md).

## Budgets, sessions, and analytics

See the [configuration reference](configuration.md) for all policy variables
and the [local cost report](cost-report.md) for measured bounds and assumptions.

Edit resource and admission budgets in [`src/budget.ts`](../src/budget.ts), then run
`npm run budget:generate` from the repository root. It updates the native Worker rate
limiter configuration and reviewable edge-rule definitions; it does not deploy.
The entry Worker rejects excessive connection attempts before calling the DO.
See [edge admission operations](edge-admission.md) for applying WAF rules,
their Free-plan limitations, and the quota-exhaustion runbook.

Expired passkey sessions are swept by the alarm in small batches, at most
once an hour; a token resume rejects an expired session whether or not it has
been swept, and an exhausted maintenance budget leaves the rest for a later
alarm.

For a delayed account-wide safety stop, set `ACCOUNT_ID` and the
`ACCOUNT_ANALYTICS_TOKEN` secret (see the
[configuration reference](configuration.md#editing-the-deployment-budget));
without them, local limits still apply.

The selected budgets are for **Workers Paid** ($5/month), with SQLite Durable
Objects; select the Free ones (`src/plans/free.ts`, see
[plans](configuration.md#plans)) to deploy on **Workers Free** instead. No
auxiliary service is required. Installation and tests never deploy; merging to `main`
does (see [continuous deployment](#continuous-deployment)). A paid plan's
included allowance is not a spending cap.

## Local development

Use Node.js 24 (see `.node-version`); on NixOS, use `devenv shell` as described
below. Install from the lockfile:

```sh
npm ci
```

No secret provisioning is required for local development; production secrets
are covered in the [deployment checklist](#deployment-checklist).

`npx wrangler dev --port 8080` serves the development Worker. To use it with the
web client, check out [apron-chat/apron-web](https://github.com/apron-chat/apron-web),
follow its README (`npm ci`, then `npm run dev`) in another terminal, and open
`http://localhost:5173`; its dev proxy connects `/ws` to port 8080. Use
**localhost**, matching the development passkey RP ID and origin. The Worker
serves no frontend: opening `http://localhost:8080/` sends the browser to
link.apron.chat with `ws://localhost:8080/` prefilled (`CLIENT_URL`), and any
other web client may connect, as `ALLOWED_ORIGINS` is `*` by default. Wrangler persists local SQLite state between runs. Do not
delete its state while investigating restart-safe quotas or identity recovery.

Uploads, avatars and custom emoji are off locally until the upload settings
are set. Let the Worker be its own media origin, and give it an admin token
for `/emoji add` and `/server avatar`:

```sh
npx wrangler dev --port 8080 \
  --var MEDIA_ORIGIN:http://localhost:8080 --var PUBLIC_ORIGIN:http://localhost:8080 \
  --var UPLOAD_SIGNING_KEY:dev-upload-signing-key-0123456789abcdef \
  --var APRON_ADMIN_TOKEN:dev-admin-token-0123456789abcdef
```

With `MEDIA_ORIGIN` equal to `PUBLIC_ORIGIN`, the Worker serves `GET` and
`HEAD` of uploads (`f/`, `a/`, `e/`) from the local bucket itself, readable
from any origin; in production the bucket's own domain serves them and the
Worker does not.

The same `PUBLIC_ORIGIN` and `UPLOAD_SIGNING_KEY` turn live text on
(`embed:terminal` and `embed:append`; [configuration](configuration.md#live-text)).
To try it, sign in (the admin token above is an `admin`, so its texts may
stream for 300 seconds; a user from `/invite-token <user_id>` or a passkey
gets 120, as does a guest with `--var GUEST_POSTING:true`), send
`/embed-terminal make test` or `/embed-append **Plan:**`, and run the
recipe in the `~private` notice, such as:

```sh
script -qfc 'stty cols 80 rows 40; ls --color=always -l /' /dev/null | curl -sT - '<write_url>'
for word in One two three; do printf '%s ' "$word"; sleep 1; done | curl -sT - '<write_url>'
```

Then `curl -s <url>` of the message's embed shows the text as it grows. The
`PUT` is answered when the text has ended and its last snapshot is out.
`LIVE_TEXT_MAX_SECONDS=10` and the like shorten the limits for a quick try.

```sh
npm run typecheck
npm test
```

`npm test` runs pure-policy and actual Workers runtime tests. Tests use local
resources, never production account quotas. There is no browser test against
this Worker: the browser interoperability tests, which drive the web client
with Chromium (and its virtual authenticator), run against the Go reference
server in [apron-chat/apron-server-go](https://github.com/apron-chat/apron-server-go)
(`tests/interop`). Check passkey and client changes against this Worker by
hand with the web client, as above.

On NixOS, enter `devenv shell` before running Wrangler or Workers tests. The
repository sets `MINIFLARE_WORKERD_PATH` to a launcher using Nix's ELF loader
and libraries with the npm lockfile's workerd executable. It does not patch
`node_modules` or require system-wide `nix-ld`. Re-enter the shell after changing
`devenv.nix`. Other platforms use the normal npm executable.

## Connecting a custom frontend

Point a browser WebSocket client at `wss://server.apron.chat/` (`/ws` is also
accepted). No frontend registration, access token, or origin approval is needed.
For example, run this from your localhost frontend's browser console:

```js
const socket = new WebSocket('wss://server.apron.chat/');
socket.onmessage = ({ data }) => {
  const frame = JSON.parse(data);
  console.log(frame);
  if (frame.method === 'server') {
    // `auth` finishes before the frames behind it run, so send them together.
    socket.send(JSON.stringify({ id: 'guest', method: 'auth', params: { scheme: 'guest' } }));
    socket.send(JSON.stringify({ id: 'rooms', method: 'room_list', params: { filter: 'joined', members: true } }));
    socket.send(JSON.stringify({ id: 'history', method: 'history', params: { room_id: 'general' } }));
  }
};
// Stay listed as connected: ping every `server.params.ping` seconds.
setInterval(() => socket.send('{"method":"ping"}'), 45_000);
```

A guest only reads: each connection gets a `~private` welcome saying so right
after the `server` frame, before any `auth`, and `message`, `reactions`,
`room_set`, `room_join`, and `room_leave` are `denied`; `room_list` and
`history` work for any public room without joining it. To exercise posting,
editing, deletion/restoration, moves, threads, and reactions from your own
client, sign in on the demo (with a passkey, or Ethereum or Bluesky where offered),
run `/invite-bot`, and connect with
the token it gives you (see [Bots](#bots)).

A new guest has joined `general`, and receives only the rooms it has joined
(a thread's messages go to its members only); posting to a room does not
require joining it. `room_list` lists joined rooms and rooms to join by
`filter`, with `members` and `users` on request, and `room_update` reports
changes; keep your list current from `room_update` rather than polling. A
registered user's joins and leaves are logged membership records; a guest's
are not, so `room_list` always answers with a full listing. `members` lists
every connected member and a capped page of registered members, in `user_id`
order, with `member_count`, how many joined. Registered users carry
`roles` (`admin`, `mod`, `threader`, `bot`, `friend`, labels an admin gave
with `/role`, or `[]` for none) in `users` and `you`. See
[SPEC section 4](../SPEC.md#memberships).

Rooms come in three kinds:

- **Threads.** Any signed-in user may create one with `room_set` and the
  `parent_room_id` of a public top-level room. A thread's `description`
  (CommonMark) says what it is about, and any participant may change it.
- **Top-level rooms.** Only an `admin` or `mod` may create one (`room_set`
  without `parent_room_id`, at most 16, kept for good) or edit one, and only
  an `admin` may edit `general` itself.
- **Private rooms.** A signed-in user creates one with `room_set` and
  `private: true` (no `parent_room_id`; private rooms have no threads). Only
  its members see it: to anyone else it answers as if it did not exist. Its
  members add others with `room_join` and a `user_id`. It is removed when its
  last member leaves or its history expires.
  `server.ext.settings.private_rooms` gives how many one user may be in.

System notices come from `~private`, `~room`, or `~server`; no user's
`user_id` starts with `~`.

This is a shared public server, not an isolated sandbox: test messages in
public rooms are visible to others, guest ownership lasts only for the
socket, and IP/resource quotas and retention still apply. Changing frontend
origins does not give an IP a fresh allowance. Honor `retry_after`;
[limits for client developers](limits.md) lists every limit a client can hit,
including the posting, listing and frame quotas and the thread and private
room caps, and ends with a checklist for a well-behaved client.

The `server` frame's `welcome` is CommonMark for your sign-in screen. The server
advertises `webauthn`, `token` (for bot tokens and passkey-page sessions) and
`guest` to custom frontends, `email` where the deployment sets
`AUTH_EMAIL_FROM`, and `external` where it sets `AUTH_EXTERNAL`; `signup`
names the schemes that create an account
(`webauthn`, `email` for an address no account holds, and `token` for an admin's `/invite-code`
sign-up token, whose `auth` result carries the new user's own token to save).
A user who signed up with a token can add a passkey by registering one while
signed in, or an Ethereum or Bluesky sign-in where `AUTH_EXTERNAL` and
`AUTH_SIWE` or `AUTH_BLUESKY` are on. `web.apron.chat` runs the passkey
ceremony itself; every other
frontend gets only `external` in its `webauthn` begin result: the passkey
page on `https://server.apron.chat/passkey`, which it opens with an OAuth
authorization request (PKCE, `state`, `resource=https://server.apron.chat`)
and whose code it sends back in the `webauthn` finish
([policy](policy.md#passkey-page)). The `token` from that finish resumes
from any origin; `web.apron.chat`'s own passkey sessions resume only there.
Email sign-in works in any client, on a connection that has not signed in,
not even as a guest (a guest may ask, with `state`, and use the code on a new
connection). Send `{"scheme": "email", "email": "ada@example.com",
"name": "Ada", "state": "<random>"}`, with 32 random bytes in base64url as the
`state`, and then the code the user types, `{"scheme": "email", "token":
"418092", "state": "<the same>"}`; with the `state`, any such connection will
do. The result carries `you` and a session `token` to resume with. The email
also has a link: use its token at once only when its `state` is yours and its
`server` is the one you asked, and ask the user before using any other
(§4.11.2). On a connection signed in to an account, the same two requests add
the address to it.
Inspect each connection's `server.params.auth` rather than assuming passkeys
are available everywhere.
A frontend with a Content Security Policy must permit the endpoint in
`connect-src` (for example, `connect-src wss://server.apron.chat`). Wildcard
admission cannot override the frontend's own browser policies.

## Bots

Sign in on the demo with a passkey and run `/invite-bot` in any room. You get
a `~private` notice, only on that tab, with a bearer token for your bot:
`bot_<your user_id>`, named "Bot of <your name>", and instructions you can
give an LLM to connect it: read `PROTOCOL.md`, connect to the server, sign in
with the token scheme and your token, and say hello. A bot of your own
connects without a browser and signs in with the token:

```js
const socket = new WebSocket('wss://server.apron.chat/');
socket.onmessage = ({ data }) => {
  const frame = JSON.parse(data);
  if (frame.method === 'server') {
    socket.send(JSON.stringify({ id: 'auth', method: 'auth', params: { scheme: 'token', token: process.env.APRON_BOT_TOKEN } }));
    socket.send(JSON.stringify({ id: 'hello', method: 'message', params: { room_id: 'general', body: { text: 'Hello from my bot' } } }));
  }
};
```

A bot posts, reacts, starts threads, and keeps its rooms like a registered
user, under its own posting quota; it cannot invite bots. It may rename
itself with `me`, but only to a name with "bot" in it, in any case (say
`{"name": "Threader Bot"}`), and set its avatar with `/avatar` and one image
attached, writing the image to the `write_url` it answers with.
You can add your bot to a thread, say to keep its `description` current,
with `room_join` and its `user_id`, and remove it with `room_leave` the same
way. An admin may give your bot the role `threader` (`/role bot_<your
user_id> threader`): it may then move anyone's messages into a thread or back
out, and add anyone to a thread with `room_join` and their `user_id`. The token does not expire. Running `/invite-bot` again replaces it,
signs out connections that used the old one, and renames the bot after your
current name. The first invite counts as a registration. A bot that neither
signs in nor posts for as long as an account takes to go dormant
(`DORMANT_ACCOUNT_DAYS`, or a week with dormancy off) is signed out and taken out of its rooms (what
it posted stays); run `/invite-bot` again for a new token.

An admin or mod may run more than one bot: `/invite-bot bot_publicist` makes
`bot_publicist` (any free `bot_…` ID), named after its ID and owned by them,
and running it again replaces its token, keeping the name the bot gave
itself. Only its owner may do that. See [SPEC section 5](../SPEC.md#bots).

A bot that runs only when called, such as a serverless function, can have
the server call its HTTPS URL instead of keeping a connection open (push kind
`webhook`, [recipes/bot.md](https://github.com/shazow/apron/blob/main/recipes/bot.md)).
Run `/webhook add <url>` to register one for your bot, optionally with its
triggers (`mentions,replies,private,joined,reactions`) and `thin`. The notice gives its
`endpoint_id`: give it to the bot, which answers the server's verification
with it. Until the bot has it, the verification fails, so then run
`/webhook add <url>` again: it keeps the triggers and mode you gave, and
the filters (`ext:push_filters`) the bot registered while you keep the
trigger `reactions`.
`/webhook` shows its state, and `/webhook pause`, `resume` and `remove`
control it. A bot that keeps a connection can register its own with
`push_register`.

A bot streams an LLM's reply as it generates with live text: a `message`
whose body has `{"kind": "append"}` in `embeds` gets a `write_url` in its
result, and the bot `PUT`s the text there as a streaming body; everyone sees
the message grow, and when the body ends the text joins `body.text`. A
backspace in the text removes the character before it, and a form feed
clears the text so far, so a bot can revise what it streamed. A bot
has one open at a time, for at most two minutes and the message text limit
(see [live text](limits.md#live-text)).

This repository runs one: the [Announce workflow](../.github/workflows/announce.yml)
posts each pull request merged into `main` to `general`, with a link preview
(`og` title, description, and site name) built from the pull request, using
the [apron-pr-bot](https://github.com/apron-chat/apron-pr-bot) action, and
the [Deploy workflow](../.github/workflows/deploy.yml) reacts to those posts,
as the same bot, once it has deployed them. Set the `APRON_BOT_TOKEN` secret
of the `announce` environment to a token from `/invite-bot` to turn both on;
without the secret the jobs succeed without posting. Set the environment's
`APRON_ROOM_ID` variable to post in a room other than `general`. Rerunning
the job for the same pull request within the deduplication window does not
post it twice.

## Other devices

To sign in as yourself where your passkey isn't, such as another browser, a
command-line client, or another origin, run `/invite-device add [<id>]`
(say `/invite-device add laptop`; without an id it is `device_1`,
`device_2`, and so on). The `~private` notice holds a token that signs in
as you with the token scheme, from any origin; it does not expire, so keep it
secret. You can hold 5, each under its own id. Running `/invite-device add`
again with the same id replaces that token and signs out connections that
used the old one; `/invite-device remove <id>` revokes it, and
`/invite-device list` shows your ids with when each was added and last used. See [SPEC section 5](../SPEC.md#devices).

## Sharing rooms with another server

Two Apron servers whose operators trust each other can share rooms (extension
`ext:remote`, the [trusted federation](https://github.com/shazow/apron/blob/main/recipes/trusted_federation.md)
recipe; [SPEC section 4](../SPEC.md#extension-extremote)). It is off unless
`REMOTE_SELF` is set to this server's address as others dial it, such as
`wss://chat.example/ws`. One server hosts each shared room (the owner); the
other mirrors it. On the owner, an admin runs `/remote invite` in the room (a
private one works). The `~private` notice holds an invite, `https://link.apron.chat/#server=<this server>&room=<room>&token=<token>`;
hand it privately to an admin of the mirror server, who runs
`/remote connect <invite>` there. That makes a mirror room with the owner's
title and description, and its threads, which the admin then adds people to.
(If the owner goes away part way, the notice says that members and threads are
still to come; they do once it is back. The members of a room with very many
threads can take some minutes more.) It shows what is said from then on,
not what was said before.
The mirror reads the owner's room through the link and copies it in; its
users' writes in the mirror room go to the owner, and come back as copies.
The owner's users appear on the mirror as `carol@owner.example`, with
`ext.remote` naming their server. A mirror on Workers connects when there is
something to do (a write, the owner's webhook call to `/remote/wake/<key>`,
the alarm every five minutes) and closes after `REMOTE_LINGER_MS`; an owner
offers that webhook only with `WEBHOOK_SIGNING_KEY` set. Threads of a shared
public room are mirrored too; a private room here has no threads.

The owner can open the connection instead, which suits an owner that stays
connected anyway, such as ssh-chat, or one this server cannot reach: on the
mirror, an admin runs `/remote accept` in any room, and hands the invite in
its notice, `apron:?server=<this server>&token=<token>`, to the owner's admin,
who uses it there (in ssh-chat, `--apron-link <invite>`). The owner connects
to this server's `/ws`, and each room it shares gets a mirror room, with the
admin who ran `/remote accept` in it, told of it where they ran it. A mirror
on Workers sleeps while that connection is quiet; it dials the owner only for
a write while the owner is away, and closes that connection when idle.
`/remote unshare` stops a room (on the mirror, it keeps its copies and takes no
more writes), `/remote revoke <address>` stops a server and removes its users
here from their rooms (their posts stay; a new link makes them again), and
`/remote list` shows what is shared, and which server connects. On a mirror,
`/remote connect` with a new invite of a room it mirrors already (after a revoke
on either side, say) goes on in that room from where it stopped. Remote users
are not accounts: they never count toward the server's accounts, each server
may have `REMOTE_USERS` of them, and a link makes at most `REMOTE_NEW_USERS` new
ones a minute. The owner's attachments and other embeds reach the
mirror as embeds, opening on the owner (an image there shows here when a
client loads it from the owner, else a file card); live text reaches it once
it ends. Attachments are not sent to an owner: post a link.

Locally, two instances (an owner and a mirror) run like this, each with its
own state and inspector port (without the shell's proxy variables, which
Wrangler would send their fetches to each other through):

```sh
env -u HTTPS_PROXY -u HTTP_PROXY npx wrangler dev --port 8787 --ip 127.0.0.1 --persist-to .state-a --inspector-port 9787 \
  --var APRON_ADMIN_TOKEN:dev-admin-token-0123456789abcdef --var REMOTE_SELF:ws://127.0.0.1:8787/ws --var REMOTE_LINGER_MS:2000 \
  --var WEBHOOK_SIGNING_KEY:whsk_<32 random bytes, base64>
env -u HTTPS_PROXY -u HTTP_PROXY npx wrangler dev --port 8788 --ip 127.0.0.1 --persist-to .state-b --inspector-port 9788 \
  --var APRON_ADMIN_TOKEN:dev-admin-token-0123456789abcdef --var REMOTE_SELF:ws://127.0.0.1:8788/ws --var REMOTE_LINGER_MS:2000 \
  --var WEBHOOK_SIGNING_KEY:whsk_<32 random bytes, base64>
```

A headless client signs in as the admin with `auth` `{"scheme": "token",
"token": <APRON_ADMIN_TOKEN>}`, and makes users with `/invite-token <user_id>`,
whose notice holds a token that signs in the same way.

## User-visible policies

History (messages, edits, reactions, room changes, and registered users'
memberships) is kept in tiers, all of it readable: the latest 4,000 records
in the server's own storage, 80,000 more in its D1 history tier (80% of
limits of 5,000 and 100,000, the rest headroom), and everything older in its
cold tier in R2, kept indefinitely by default. A flood that fills the
server's own storage is moved down at once, so posting pauses for minutes,
not a day. Without the tiers below it, only those
4,000 are kept and older records expire; 24 hours on Workers Free. Messages
below the server's own storage can be read in history but not edited,
reacted to or replied to. An admin's `/purge`, `/rename` or `/merge-accounts` reaches the
server's own storage and the D1 tier, and is applied to everything read or
exported from the cold tier, whose stored chunks keep the old records until
they are trimmed. Cleanup runs once a day
(hourly on Free), so up to a day's records more may show; quota exhaustion may
delay physical deletion. Uploaded files are kept 120 days, so a message older
than that shows without them. The `general` room ID, the top-level rooms admins
and mods create, and the log head never rotate. Recent edits can keep old
messages visible. Rooms keep their current record after its log entry
expires. The [caps](limits.md#hard-caps) on threads and private rooms count
the ones started in the last 30 days, so a room keeps taking posts however old
it is, and stays listed with all its history; one whose whole log has expired
everywhere is removed (its members get `room_update` `left`). A thread or
private room also goes, and frees its slot, as soon as the last one in it leaves (or is removed, or purged), and its messages go with it.
This is not secure erasure, and says nothing about provider backups or copies
on clients.

Guests are numbered in arrival order (`guest_1` named "Guest 1", then
`guest_2`), never reissued but with gaps (see
[SPEC section 5](../SPEC.md#guest)). Guest identities last only for their
socket, including hibernation, and so do the rooms a guest has joined. A
reconnect receives a new guest identity, joined to `general` only, so earlier
guest messages cannot be edited or deduplicated across that reconnect. A
passkey creates a separate, stable registered identity that keeps its rooms
across connections (starting with the guest's); it does not inherit guest
message ownership. Passkeys require authentication on each new connection and
do not prevent multiple registrations by one person.

Guests only read by default. Posting quotas are per account, per IP (native
IPv6 grouped by /56, so NAT users share allowances) and server-wide; creates,
edits, deletion, restoration, moves, reaction changes, room creation or
edits, and room joins and leaves (one that changes nothing is free) all
consume them. A retried request with an `id` accepted in the last 24 hours
does not post again. See [posting and other writes](limits.md#posting-and-other-writes)
for the numbers.

Live text (a terminal or an append, streamed with `curl -T` to a
`write_url`) streams for at most two minutes, five for admins and mods; a
user has one open at a time, a handful a day, and the server a hundred a
day. It lives only in the server's memory while it streams and is stored
once, when it ends, kept with its message for the retention window: a
deploy or an eviction mid-stream ends it without its text. See
[live text](limits.md#live-text).

Temporary limits return `retry_after`, and clients back off (see
[how a limit reaches you](limits.md#how-a-limit-reaches-you)). Daily
posting/write exhaustion makes the demo read-only while affordable reads
remain available. History exhaustion returns an error. Registration caps do
not revoke existing passkeys. Permanent identity/thread-room caps return
`denied`. Storage pressure suspends growth and retains the published history
boundary; it never shortens history to accept another post. Global frame
exhaustion closes sockets and rejects new admissions until replenishment.

## Passkeys on your own server

A self-hosted server sets `AUTH_PASSKEY_RP_ID` to its own host or a domain it is under;
Apron clients refuse any other ([PROTOCOL.md §4.10](https://github.com/shazow/apron/blob/main/PROTOCOL.md#410-webauthn-authentication)).
Any web client connects without configuration (`ALLOWED_ORIGINS` is `*` by
default), and with `AUTH_PASSKEY_RP_ID` alone every client signs in with a
passkey through the passkey page on the server's own host (below). Each
frontend that runs passkeys itself, in the client, is listed in
`AUTH_PASSKEY_RP_ORIGINS` (and in `ALLOWED_ORIGINS`, where that is a list
rather than `*`), whether it is on the RP ID's domain or not. One on the
RP ID's domain needs nothing more; one elsewhere, such as the shared client at `https://web.apron.chat`, works as a WebAuthn
[related origin](https://www.w3.org/TR/webauthn-3/#sctn-related-origins):

```toml
[vars]
AUTH_PASSKEY_RP_ID = "apron.shazow.net"
AUTH_PASSKEY_RP_ORIGINS = "https://web.apron.chat"
```

The browser on `web.apron.chat` fetches
`https://apron.shazow.net/.well-known/webauthn` and takes the RP ID only if
that lists its origin. The Worker answers it with `AUTH_PASSKEY_RP_ORIGINS`, cached for
five minutes, when it serves the RP ID's own host, as here, without waking
the Durable Object. Where it does not, as with the Worker on
`chat.example.com` and `AUTH_PASSKEY_RP_ID = "example.com"`, serve
`{"origins": [...]}` as JSON at `https://example.com/.well-known/webauthn`
yourself: nothing else does. With a parent-domain `AUTH_PASSKEY_RP_ID` such as
`example.com`, keep `AUTH_PASSKEY_SIGNAL_UNKNOWN` off (the default) unless this
server is the sole user of that RP ID: a passkey another service there issued
is unknown to this server, and the passkey page would ask the browser to drop
it ([configuration](configuration.md)). Startup does not check
`AUTH_PASSKEY_RP_ORIGINS` against `AUTH_PASSKEY_RP_ID`, so a mistyped origin fails only in the
browser, which refuses the passkey there. With edge rules, regenerate them: `apron_invalid_request`
lets the path through when the production custom domain is `AUTH_PASSKEY_RP_ID`
([edge admission](edge-admission.md)). Browsers without related origins
refuse passkeys on such a frontend; there a client that implements the
passkey page uses it instead: the Worker serves it on its own host when that
is `AUTH_PASSKEY_RP_ID` or under it (`AUTH_PASSKEY_PAGE`, on by default). Otherwise users sign
in another way, such as with a token from `/invite-device` ([other devices](#other-devices)).
Changing `AUTH_PASSKEY_RP_ID` strands the passkeys registered under the old one.

### Native passkeys or the passkey page

A client on a related origin (`web.apron.chat` for `AUTH_PASSKEY_RP_ID =
"server.apron.chat"`) can run passkeys in place only where the browser
supports related origins; elsewhere the browser refuses the RP ID with a
`SecurityError`. Every `webauthn` begin result carries the passkey page as
`external.url` besides `public_key`, so the client chooses:

```js
// Whether this browser can run the server's passkeys here, or should open external.url.
async function nativePasskeys(rpId) {
	if (!window.PublicKeyCredential || !navigator.credentials) return false;
	const host = location.hostname;
	if (host === rpId || host.endsWith(`.${rpId}`)) return true; // the RP ID's own site
	try {
		const capabilities = await PublicKeyCredential.getClientCapabilities?.();
		if (capabilities && 'relatedOrigins' in capabilities) return capabilities.relatedOrigins === true;
	} catch {}
	return undefined; // unknown: try in place, and open the page on a SecurityError
}
```

`getClientCapabilities()` (WebAuthn Level 3) reports `relatedOrigins`
where the browser knows it; where it is missing, try the ceremony in place
and fall back to `external.url` when it throws `SecurityError`. A
`NotAllowedError` is the person cancelling or having no passkey for the RP
ID, not a missing feature: offer the page then, but don't open it unasked.

### Choosing `AUTH_PASSKEY_RP_ID`

Make `AUTH_PASSKEY_RP_ID` the server's own host, such as `server.apron.chat`. A passkey
for a parent domain (`apron.chat`) can be made and used by any site under
it, so only choose one where you run every site there. Servers that share a
domain, such as tenants at `<name>.example.host`, each take their own host,
and the shared domain belongs on the Public Suffix List, so browsers keep the
servers apart. A shared web client is a related origin of each: list it in
each server's `AUTH_PASSKEY_RP_ORIGINS`.

### Moving `AUTH_PASSKEY_RP_ID`

A server can move from one RP ID to another it is under, such as from
`apron.chat` to `server.apron.chat`, without stranding its passkeys: set the
previous one as `AUTH_PASSKEY_LEGACY_RP_ID`, in the same deploy that changes `AUTH_PASSKEY_RP_ID`. The
server tells the two kinds apart by when each passkey was made: before or
after it first ran with `AUTH_PASSKEY_LEGACY_RP_ID`.

```toml
[vars]
AUTH_PASSKEY_RP_ID = "server.apron.chat"
AUTH_PASSKEY_LEGACY_RP_ID = "apron.chat"
AUTH_PASSKEY_RP_ORIGINS = "https://web.apron.chat"
```

New passkeys are made for `AUTH_PASSKEY_RP_ID`. Passkeys made for the previous one keep
working, and nobody is asked which kind they have:

- The passkey page, whose host is under both RP IDs, has one "Continue with
  passkey". It asks the device for the kind it last signed in with there,
  else the previous kind; when the device has none, the next tap asks for the
  other ("Tap Continue with passkey again…").
- A sign-in with a previous-kind passkey then offers "Save a new passkey",
  added to the account at once ("Not now" goes back without it). An account
  that already has a passkey made since the move is not asked again.
- Clients' own ceremonies use `AUTH_PASSKEY_RP_ID` only, so someone with only an old
  passkey finds none there. A client that offers the passkey page after a
  sign-in that finds nothing ([above](#native-passkeys-or-the-passkey-page))
  reaches it in one more tap.

The Worker answers `/.well-known/webauthn` on the new RP ID's host, so
regenerate the edge rules (`npm run budget:generate`), which let it through.
`AUTH_PASSKEY_SIGNAL_UNKNOWN` never signals a previous-kind passkey, which other
sites may have made. History and backups are named by the server's own host
(`PUBLIC_ORIGIN`'s, else `AUTH_PASSKEY_RP_ID`), not by the RP ID, so a move does not rename
them. A server that ran a version that named them by `AUTH_PASSKEY_RP_ID`, such as one with
the parent domain as `AUTH_PASSKEY_RP_ID`, starts new backup names once, with the version
that names them by host: once 14 new backups exist, delete the old
`backups/<old AUTH_PASSKEY_RP_ID>-*` objects, which are no longer pruned. History chunks
keep their stored keys and need nothing.

## Operations and secrets

IP rate limits key on the first 128 bits of SHA-256 of the canonical address
(IPv4-mapped IPv6 as its IPv4, native IPv6 by /56; see
[SPEC section 5](../SPEC.md#ip-key)). No IP secret or backup is needed. These
internal hashes are compact identifiers, not anonymization: candidate IPs can
be hashed to recover a match. Neither raw IPs nor these keys are sent to chat
clients. Keep the hash format stable across deployments to preserve active IP
windows.

The public Worker reaches exactly `DEMO.getByName("public-demo-v1")`. URL,
query, room, and identity input cannot select another object. Do not expose a
second entry point or bind the namespace to an unrelated public Worker.
Requests from other Workers need particular care: Cloudflare's subrequest IP
semantics differ from direct client requests. The entry point fails admission
when trusted client attribution is missing or unusable.

Maintenance uses one alarm scheduler shared with authentication deadlines.
Expiration first publishes a durable monotonic floor, then deletes bounded
batches. Budget authority, credentials, and the room head are independent of
retention. SQLite frees pages for reuse without necessarily shrinking the file.
The inspected [workerd implementation](https://github.com/cloudflare/workerd/blob/main/src/workerd/api/sql.c++)
reports occupied pages through `databaseSize`, excluding freelist pages; recheck
this on runtime upgrades. Pressure stops growth at 768 MiB and resumes only
below 640 MiB; transactions also check the 1 GiB hard target before committing
(96, 80 and 128 MiB with the Free budgets). Do not delete the database or run
unmetered VACUUM as a space-recovery measure.

## Continuous deployment

[`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) runs
`npm run typecheck` and `npm test` on every pull request and on `main`. A push
to `main` (a merged pull request), or a manual run of the workflow on `main`,
then runs `npm run deploy` in the `server.apron.chat` GitHub environment: it checks
generated-policy freshness and deploys with `wrangler.production.toml`. Deploys
never run concurrently, and a newer queued deploy replaces an older one that has
not started. Merging is deploying: review changes to bindings, migrations, the
storage schema, and the compatibility date against the checklist below before
merging them.

The deploy job needs two GitHub Actions secrets, on the repository or on the
`server.apron.chat` environment:

- `CLOUDFLARE_API_TOKEN`: an API token that can deploy Workers to the account
  and manage the `server.apron.chat` custom domain (for example, the "Edit
  Cloudflare Workers" template scoped to this account and the `apron.chat` zone).
- `CLOUDFLARE_ACCOUNT_ID`: the account ID (`ACCOUNT_ID` in
  `wrangler.production.toml`).

Add protection rules, such as required reviewers, to the `server.apron.chat`
environment to hold deploys for approval. Worker secrets such as
`ACCOUNT_ANALYTICS_TOKEN` are provisioned once with `wrangler secret put` and
persist across deploys.

## Previews

[Worker Previews](https://developers.cloudflare.com/workers/previews/) run
a branch's code as the production Worker `apron-cloudflare-demo`, apart from
production, to test against before merging. From a checkout of the branch,
with a Cloudflare API token that can deploy the Worker (as for
[continuous deployment](#continuous-deployment); `npx wrangler login` works
too):

```sh
npm run budget:check
npx wrangler preview --config wrangler.production.toml
```

This creates or updates the Preview named after the branch (`--name`
chooses another) and prints its URL, `https://<preview>.previews.apron.chat`.
Connect to `wss://<preview>.previews.apron.chat/` (or `/ws`); opening the
URL in a browser sends it to apron.chat's web client (`CLIENT_URL`) with the
Preview prefilled, as
`https://web.apron.chat/#server=wss://<preview>.previews.apron.chat/`. A Preview of apron-web takes the same `#server=` fragment. Delete a Preview
you are done with: `npx wrangler preview delete --name <preview>`.

Previews are served only on the `previews.apron.chat` custom domain
(`previews_enabled = true`, `enabled = false` in `wrangler.production.toml`):
workers.dev and preview URLs stay off, as the zone's edge rules do not reach
them. The route takes effect with the next production deploy (or when added
in the dashboard); Cloudflare creates the wildcard DNS record and
certificate with the first Preview, which can take a while. Apply the
regenerated [edge rules](edge-admission.md), which cover the Preview hosts
too, before sharing a Preview.

A Preview inherits no vars or bindings: the `previews` block repeats
production's where it can, and `npm run budget:check` checks it. A Preview
differs from production in:

- **Its own storage.** Each Preview has its own Durable Object, starting
  empty, with the same plan budgets; its own rate limiters (generated with
  production's, `npm run budget:generate`); and its own metrics dataset,
  `apron_server_metrics_preview`, shared by all Previews.
- **Passkeys.** `AUTH_PASSKEY_RP_ID` is `previews.apron.chat`, so Preview passkeys never
  mix with production's (`server.apron.chat`, and `apron.chat` before it). No client is on that RP ID, so every
  client, `web.apron.chat` included, signs in through the
  [passkey page](policy.md#passkey-page) on the Preview's host, which warns
  "Unverified app." `AUTH_EXTERNAL` is on too, so
  Previews exercise the `external` scheme, which production leaves off, with
  `AUTH_SIWE` and `AUTH_BLUESKY`: Ethereum wallets, with ENS names and
  contract wallets through the public `AUTH_SIWE_ETH_RPC_URL`, and Bluesky.
  `AUTH_PASSKEY_SIGNAL_UNKNOWN` is off, as everywhere by default (WebKit can
  delete other accounts' passkeys with it; see
  [configuration](configuration.md)), and set off explicitly: every Preview
  shares the RP ID with its own storage, so one Preview must not ask the
  browser to drop another's passkey.
- **No uploads, live text or push.** `PUBLIC_ORIGIN` is one fixed origin,
  and each Preview has its own, so it is left empty, as are `MEDIA_ORIGIN`
  and the VAPID keys; no media bucket is bound (`wrangler preview` lists
  `MEDIA` as missing, which is expected). Without push there is no
  [presence](configuration.md#user-status-presence) either.
- **No secrets.** Previews do not inherit production's secrets, and need
  none. For an admin, add a token of its own to every new Preview with
  `npx wrangler preview base-config secret put APRON_ADMIN_TOKEN --config
  wrangler.production.toml`, or to one with `npx wrangler preview secret put
  APRON_ADMIN_TOKEN --name <preview> --config wrangler.production.toml`.
- **No crons.** Cron Triggers never run a Preview, and without
  `ACCOUNT_ANALYTICS_TOKEN` and `EDGE_STOP_TOKEN` a Preview reads no account
  usage. Production's [budget guard](configuration.md#budget-guard) counts
  the whole account, Previews included, and its `apron_budget_stop` rule
  blocks the Preview hosts with production's. Each Preview's object may
  spend as much as production's in a day, so keep few Previews about.

## Deployment checklist

This checklist is for apron.chat's own reference deployment; a server of
your own follows the same steps with its own names, and skips the steps
about apron-web, which concern only apron.chat's own copy of it. Neither bundles a
frontend: any Apron web client connects (`ALLOWED_ORIGINS` is `*` by
default), and a browser opening the server's address is sent to
`CLIENT_URL`: link.apron.chat to pick one by default, and apron.chat's
own web client, `https://web.apron.chat/`, for apron.chat.

The production backend at `wss://server.apron.chat/` uses
`wrangler.production.toml`. apron.chat's web client is deployed separately at
`https://web.apron.chat` from [apron-chat/apron-web](https://github.com/apron-chat/apron-web)
using its `wrangler.toml`, a client like any other; `apron.chat` is
reserved for static documentation. The production backend's only static
assets are the sign-in page's WalletConnect script and its licences
(`/oauth/wallet-connect.js`, built by `scripts/wallet-connect.mjs` before each
`wrangler dev` and `wrangler deploy`); `npm run budget:check` refuses any
other, since a static asset answers ahead of the Worker.
WebSocket upgrades use `/` or `/ws`.
The default development Worker (`wrangler.toml`) is `apron-cloudflare-demo-dev`;
it is separate from the production Worker `apron-cloudflare-demo`. Like
production, its only static asset is that script: the frontend's development
server proxies to it. Keep bindings, migrations, and compatibility settings in sync.
The production Worker's Custom Domain configures DNS and HTTPS through
Cloudflare, and its workers.dev and preview URLs are disabled (`npm run
budget:check` refuses a production config without that); its
[Previews](#previews) are served only on `previews.apron.chat`, another custom
domain. `wrangler.toml` sets neither, so turn them off before deploying it
anywhere.

The RP ID is `server.apron.chat`, the server's own host. Passkeys made
before for `apron.chat` still sign in on the passkey page (`AUTH_PASSKEY_LEGACY_RP_ID`,
[Moving `AUTH_PASSKEY_RP_ID`](#moving-auth_passkey_rp_id)).
Connections, guests' and signed-in users' alike, accept every origin,
including localhost, LAN frontends, local files (opaque origins), and
clients without Origin. Passkey ceremonies in the client, and the sessions
they give, allow only the exact `https://web.apron.chat` origin; every other
client uses the passkey page.

Merging to `main` deploys the backend (see
[continuous deployment](#continuous-deployment)). The web client deploys from
[apron-chat/apron-web](https://github.com/apron-chat/apron-web): Cloudflare
Workers Builds deploys it on a merge to its `main`, built with
`wss://server.apron.chat/` as its default server (see its README). For manual
Wrangler commands, authenticate from `devenv shell`:

```sh
npx wrangler login
npx wrangler whoami
```

For direct Wrangler production commands, always pass
`--config wrangler.production.toml` and run `npm run budget:check` first;
`npm run deploy` does both.

1. Verify the **account's actual plan matches `PLAN`** in `src/budget.ts` and
   SQLite Durable Objects are enabled. Inventory other Workers, DO namespaces,
   and staging workloads; their usage shares the same account allowances.
2. Recheck [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
   [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
   [Observability pricing](https://developers.cloudflare.com/observability/pricing/)
   (Workers Logs from 2026-12-01) and [R2 pricing](https://developers.cloudflare.com/r2/pricing/).
   The documentation checked 2026-10-29 lists daily Free allowances of 100,000 DO
   requests, 13,000 GB-seconds, 5 million SQLite rows read, 100,000 rows written,
   5 GB account SQLite storage, and 100,000 entry Worker requests; and monthly
   Paid included usage of 1 million DO requests, 400,000 GB-seconds, 25 billion
   rows read, 50 million rows written, 5 GB-month of storage, 10 million entry
   Worker requests and 30 million CPU milliseconds, 50 GB of logs ingested and
   10 GB-month stored (20 million log events before 2026-12-01), and R2's free
   1 million Class A and 10 million Class B operations and 10 GB-month. The
   plan files (`src/plans/`) encode these; change them with the prices. Reserve headroom for all account workloads. Confirm
   the application cost tests and configured limits still fit; the daily post
   ceiling (10,000; 5,000 on Free) is a ceiling, not a promise. On Paid, set
   up the [budget guard](configuration.md#budget-guard): the
   `apron_budget_stop` rule, the `EDGE_STOP_TOKEN` secret, and
   `ACCOUNT_ID` with `ACCOUNT_ANALYTICS_TOKEN`. Keep a Cloudflare budget alert
   as a second signal. For uploads, create the bucket, its lifecycle rules,
   domain, cache rule and signing key first ([uploads](configuration.md#uploads));
   deploying fails without the bucket. For push, set the VAPID keys and
   contact ([push](configuration.md#push)); without them push stays off.
   Live text needs only `PUBLIC_ORIGIN` and `UPLOAD_SIGNING_KEY`, and the
   regenerated `apron_invalid_request` rule, which lets `/w/` writes and
   `/live/` reads through ([live text](configuration.md#live-text)); until
   the rule is updated, the edge blocks them. Add the `apron_write_streaming`
   configuration rule too, or the edge may hold a slow writer's first bytes,
   such as typed keys, until more arrive ([edge admission](edge-admission.md)).
3. Leave `ALLOWED_ORIGINS` unset (`*`, the default), so any web client
   connects. Keep the passkey RP ID (`server.apron.chat` here) and the explicit,
   exact `AUTH_PASSKEY_RP_ORIGINS` allowlist;
   wildcard admission never enables wildcard passkey verification.
   RP changes can make previously registered credentials unusable.
4. Run all checks here, and check any matching change to apron.chat's web
   client in apron-chat/apron-web (its CI runs `npm run check`, `npm test` and `npm run build`). Review the
   lockfile and compatibility date together.
5. Review `wrangler.production.toml`: fixed DO binding, `new_sqlite_classes`
   migration, no new paid-service bindings (the `MEDIA` R2 bucket is sized to
   R2's free tier). Apply the initial migration once using the normal
   Wrangler deployment workflow. Do not rename or recreate the production
   object to work around a quota or schema issue. The current schema is 11.
   Schemas 7 to 10 are upgraded in place on the object's first wake; the
   rebuild from schema 9 copies every row once, uncharged to the day's
   budget but logged as `storage_schema_upgraded`, so expect a one-off spike
   in the account's Durable Object writes. An upgrade is one-way and fails
   closed: if it cannot finish, nothing changes and the
   object throws on every wake until a fixed deploy upgrades it, and
   redeploying older-schema code afterwards resets the object, so fix
   forward instead of rolling back. Any other schema change resets the demo
   on the first wake: chat history, rooms, sessions, bot tokens, and limiter
   windows are deleted, and saved session tokens fall back to sign-in; up to
   100 of the most recently used passkeys (from schema 7 or later), the
   current day's resource reservations, and the guest-number mark are
   carried over. See [SPEC section 8](../SPEC.md#schema-versions). For apron.chat,
   deploy any matching change to its copy of apron-web together with this backend. Rolling back to a version
   from before the passkey page's pending records (`signin-pending:`) leaves
   those written since the last sign-in sweep (at most hourly, but a day
   apart on a quiet server) in storage for good: the older sweep drops their
   expiry entries but not them. They are small, and read as expired.
6. When deployment is authorized, merge to `main` (or run the Deploy workflow)
   and, for apron.chat, merge any matching change in apron-chat/apron-web, which deploys web.apron.chat.
   Verify that a browser opening `https://server.apron.chat/` lands on
   web.apron.chat (`CLIENT_URL`) with the server prefilled, guest access, passkey registration/login, edits, threads, private
   rooms, reactions, history, duplicate retries, custom-origin guest access,
   rejection of passkey requests from unapproved origins, and a short
   `/embed-terminal` and `/embed-append` stream (its readers, its time limit,
   and that the `PUT`'s answer arrives after the final snapshot through the
   edge) against the deployed endpoint.
7. Exercise idle **hibernation and wake**, then a real redeploy/reconnect. Check
   identity attachments, challenges, persistent quotas, room head/floor, alarm
   scheduling, and recovery. A local reconnect test alone does not establish
   production hibernation behavior.
8. Observe aggregate resource use and cleanup across daily rollover. Never use
   production quotas for exhaustive stress tests. Stop admission if actual
   costs exceed tested bounds; do not raise budgets to conceal a discrepancy.

On Workers Free, the plan's hard limits are the zero-overage backstop. Workers
Paid has none: traffic past the included usage is billed, and the budget
guard's edge stop is what limits it. Application quotas provide
controlled degradation for admitted work, not availability under unlimited
hostile traffic: rejected HTTP requests and incoming frames still cost platform
resources. Local calibration is not proof of production billing or availability.

Failed WebSocket handshakes can be diagnosed with an HTTP GET to the same `/`
or `/ws` URL with `?apron_connection_status=1` (see
[how a limit reaches you](limits.md#how-a-limit-reaches-you)). It checks live
connection capacity and the cached daily SQL budget without reserving SQL
work or opening a socket; it is advisory, and the real upgrade still enforces
every admission gate.

When the daily SQL guard stops work, a `daily_budget_exhausted` log records the
reserved counters and limits once per object instance/day. Each operation reserves
a conservative bound before it runs, and once it finishes the unused part, measured
from its SQL cursors, is credited back, so the counters follow the rows actually
read and written (plus one row per credit); key-value work, and work lost to a
crash, stays charged at its bound. Compare the counters with account analytics
before tuning operation costs (see [reservation accounting](cost-report.md#reservation-accounting)).
Daily reservations survive redeploys and reset at UTC midnight; resetting the
object or its counters would discard that protection.
