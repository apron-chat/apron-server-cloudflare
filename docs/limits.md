# Limits for client developers

What this server refuses, closes or throttles, how each refusal looks on the
wire, and what a client usually did to cause it. It is written for people
building their own Apron client against the public demo
(`wss://server.apron.chat`), so the numbers are the demo's (the Workers Paid
budgets). The authoritative tables are in
[SPEC section 6](../SPEC.md#6-default-limits) and the
[configuration reference](configuration.md#runtime-overrides); a self-hosted
deployment may change any of them.

Limits compose: passing one never bypasses another. Per-minute limits are
token buckets, so a quiet client may spend a burst at once and then refills
gradually. Daily limits reset at 00:00 UTC.

Jump to: [How a limit reaches you](#how-a-limit-reaches-you) ·
[Connecting](#connecting-http-before-the-upgrade) ·
[Closed connections](#closed-connections) ·
[Signing in](#signing-in) ·
[Requests](#requests) ·
[Hard caps](#hard-caps) ·
[Checklist](#checklist-a-well-behaved-client)

## How a limit reaches you

A limit can reach a client in four ways:

1. **An HTTP error instead of the WebSocket upgrade.** The body is
   `{"error": "<message>"}`, and a temporary refusal carries a `Retry-After`
   header in seconds. Browsers hide a failed handshake's response from
   JavaScript, so you only see a generic error event there. To learn why, send a plain
   `GET` to the same URL with `?apron_connection_status=1`. It answers with the same
   status, body and `Retry-After`, or `{"available": true}`, without opening
   a socket. It exposes `Retry-After` through CORS, and carries
   `Apron-Connection-Status: 1`, so a reply without that header came from
   something else (an edge or a proxy). The probe counts against the
   connection attempt limits below, so use it after a failure, not before
   every connect.
2. **A JSON-RPC error on a request.** The `message` names the limit:

   | Code | Name | Meaning |
   | ---: | --- | --- |
   | -32002 | `retry_after` | Temporary. `data.retry_after` is whole seconds to wait. `data.ext.limits` (extension `ext:limits`) says what to hold back: `read` (history, room listing), `write` (posting, reactions, joins, leaves, `room_set`) or `upload`. |
   | -32001 | `denied` | Not allowed, or a hard cap is full. Retrying will not help until something changes. |
   | -32003 | `too_large` | A field or frame is over its size bound. |
   | -32602 | `invalid_params` | The request is malformed. |
   | -32600 / -32700 | `invalid_request` / `parse_error` | The frame is not a valid request. |
   | -32601 | `unsupported` | The method or scheme is not offered here. |

   Three `parse_error`, `invalid_request`, `invalid_params` or `too_large`
   errors within 60 seconds close the connection (1008, "Repeated policy
   violations"). For a guest or waiting account held to the lobby, an
   unknown room or message (every room outside the lobby reads as one)
   does not count.
3. **A WebSocket close** with a code and a reason (below).
4. **A `~private` notice**: a `message` from `~private` with no `room_id`,
   shown only to that connection. Used when something is dropped rather
   than refused (typing over its rate) and before a stale close of a
   connection that never pinged.

## Connecting (HTTP, before the upgrade)

| Status | `error` | Limit | Retry-After | Usual cause |
| ---: | --- | --- | ---: | --- |
| 429 | Connection attempts exceeded | 60 upgrade attempts a minute per address (IPv6 grouped by /56), 180 per IPv6 /48 | 60 | A reconnect loop without backoff. Probes and refused attempts count too. |
| 503 | Server is busy; try again shortly | 1,000 attempts a minute from everyone at one Cloudflare location | 60 | Other clients, or many of yours, near the same location. |
| 429 | Server capacity reached (with `Apron-Server-Full: 1`) | 500 open sockets on the server | 120 to 300, at random | The server is full. The entry Worker then refuses by itself for 30 seconds, so retries cost the server nothing; wait the `Retry-After` before retrying. |
| 429 | Server capacity reached | 32 open sockets per address; 24 per address that are not signed in to an account (guests and sockets still authenticating) | 60 | Sockets left open: extra tabs, hot reload, reconnect that never closes the old socket. |
| 429 | Connection admission limit reached | 30 admitted connections a minute per address; 300,000 a day on the server | the bucket's wait, or until UTC midnight | Reconnecting on every error or page view. A passkey sign-in on a fresh page uses up to three admissions (guest, sign-in, signed-in reconnect). |
| 429 | Daily server capacity reached / Daily frame budget exhausted | The server's daily SQL or frame budget | until the next day | The whole demo is used up for the day. |
| 503 | Server account capacity reached | The Cloudflare account's usage stop | 300 | Same; the operator's account passed its bill cap. |
| 503 | Server paused: unusual traffic; try later (with `Apron-Server-Paused`) | The attack pause | the hold left, up to 4 hours (5 minutes at most when the entry Worker answers for it) | Not your client: a flood of traffic. Open sockets close with 1013 and the same reason. |
| 503 | Server admission is closed | Operator switch | none | Maintenance or an incident. |
| 503 | Server unavailable; try again shortly | Platform failure | 60 | Not your client. |
| 403 | Origin not allowed | `ALLOWED_ORIGINS` (any by default) | none | Only on a deployment that lists its origins. |
| 400 | WebSocket upgrade required | Only `GET /` or `GET /ws` with `Upgrade: websocket`, or the probe | none | A plain HTTP request. A non-`GET` gets 405 "Method not allowed", and a handshake with a body 400 "WebSocket upgrade must not contain a body". |
| 403 | Trusted client address unavailable | The edge did not supply the client's address | none | A request that did not come through Cloudflare's edge. |

A socket whose peer vanished without a close frame (sleep, a network change)
still holds a slot until it goes stale; see
[liveness](#liveness-and-stale-connections).

## Closed connections

| Code | Reason | Cause | What to do |
| ---: | --- | --- | --- |
| 1001 | Connection idle; reconnect to recover | No ping or frame for 150 seconds after the connection had pinged, or for 15 minutes if it never pinged | Reconnect. If you see it while the tab is live, your ping is not being sent. |
| 1003 | Binary application frames are not supported | A binary frame | Send text frames only. |
| 1008 | Authentication timed out | No successful `auth` within 30 seconds of connecting | Authenticate right after the `server` frame. A sign-in on the passkey page or an `external` sign-in page can outlast it: finish that sign-in on a new connection, since its code does not need the connection that began it. |
| 1008 | Frame rate limit reached | More than 120 frames in a minute on this connection (the exact ping bytes do not count) | Batch or throttle. Typing and read cursors count as frames. |
| 1008 | Too many pending frames | More than 8 frames (or 64 KiB, two of the largest) sent and not yet processed | Wait for responses; do not pipeline bursts. |
| 1008 | Repeated policy violations | Three malformed or oversized requests within 60 seconds | Fix the request; do not retry it unchanged. |
| 1008 | Removed by an admin; Device token replaced…; Bot token replaced…; Signed out after N days without signing in or posting (`DORMANT_ACCOUNT_DAYS`, or 7) | Account changes | Do not reconnect with the same credentials in a loop. |
| 1009 | Frame exceeds the maximum size | A frame over 32,768 UTF-8 bytes | Check sizes before sending. Text counts as it is escaped in JSON: a quote, backslash or newline takes two bytes, so a 16 KiB text of mostly those can exceed the frame. |
| 1011 | Delivery failed / Delivery interrupted; reconnect to recover | The server could not deliver to the socket | Reconnect with backoff, then fetch history to catch up. |
| 1011 | Connection state too large; reconnect | This connection's state (its rooms, unwritten read cursors, waiting status changes) outgrew what a connection may hold; only this connection is closed | Reconnect with backoff, then fetch history to catch up. |
| 1013 | Frame rate limit reached | More than 480 frames a minute from your address, all connections together. Each connection reserves frames 10 at a time, so many short-lived connections spend this fast | Back off; fewer connections. |
| 1013 | Server account capacity reached; try later | The Cloudflare account's usage reached its stop line | Back off for minutes, not seconds. |
| 1013 | Server paused: unusual traffic; try later | The attack pause | Back off for ten minutes or more. |
| 4000 | Idle guest connection closed to make room; reconnect when you're back | A guest connection whose client sent `status` `idle` 10 minutes or more ago, with no frame since, closed when the full server needs its slot (never twice in 10 minutes for the same address's newcomer) | Reconnect when the user returns to the tab, not at once. |

### Liveness and stale connections

The `server` frame advertises `ping` (45 seconds). Send the text frame
`{"method":"ping"}`, byte for byte, at that interval. The runtime answers
`{"method":"pong"}` without waking the server, and these pings do not count
against any frame limit. A ping with other spacing, or with an `id`, is
answered too, but as an ordinary frame that counts.

The server cannot ping clients, so it uses your pings to find dead sockets.
A connection that has pinged is closed as stale after 150 seconds without a
ping or frame. One that never pinged gets 15 minutes, and a `~private` notice
("Did not receive `{"method":"ping"}` in 15 minutes, closing stale
connection.") just before its 1001 close. Until a vanished socket is found
stale it keeps counting against its address's connection limits. Past the
account's limit, a sign-in closes stale sockets first, then ones that
missed a ping, then the oldest.

## Signing in

| Error | Limit | Usual cause |
| --- | --- | --- |
| `denied` "Signed out here: this account signed in on a newer connection, and at most 8 may be open at once. Sign in to use it here again" (an error with no `id`, then a 1008 close) | 8 signed-in connections per account, across all devices and addresses. A sign-in past it is not refused: another of the account's connections is closed instead, one that stopped answering pings if any, else the oldest, and the new one gets a `~private` notice saying how many were open and when the closed one opened. | More tabs, devices or test instances on one account than 8, or old sockets not yet closed or stale (see above). Bots count too: 8 per bot. Don't reconnect automatically after this error, or two clients will take turns closing each other. |
| `retry_after` "Authentication attempts limited" | 64 auth attempts a minute per address, failed ones included (each connection's `auth` is one, guests too) | Retrying a failing `auth` in a loop. |
| `retry_after` "Registration limit reached for this network" / "Registration limit reached" | 20 registrations a day per address; 5,000 a day on the server. Adding a passkey and a first `/invite-bot` each count as one. | Creating test accounts from one network. |
| `unsupported` "Passkeys are not offered to origin "https://x.example"" or "… to a connection that sends no Origin"; `denied` "Origin "https://x.example" is not configured for passkeys" or "This connection sends no Origin; …" (a passkey `finish` with a credential, or a passkey session `token`) | A passkey ceremony in the client, and the session it gives, work only from the configured origin (`https://web.apron.chat` on the demo). On the demo's host, every other client gets the passkey page in a begin's `external.url`; its bearer token resumes from any origin or none. | A third-party client on another origin, or a native client, which sends no Origin, running the ceremony itself. Use the passkey page, a guest, a bot token (`/invite-bot`) or a device token (`/invite-device`), which work from any origin or none. |
| `retry_after` "Sign-in emails are limited for this network" / "… are used up for this network today" | Email sign-in, where offered: 10 emails a day per address of yours (IP), a burst of 3 and then one a minute; 30 a day per IPv6 /48 | Asking for many codes from one network. |
| `retry_after` "Sign-in emails to this address are used up for today" / "Sign-in emails are used up for today" | 5 emails a day to one email address (`+tags` ignored), whoever asks; 190 a day on the server | Asking again instead of looking in spam, or a busy day. |
| `denied` "Code or link is invalid or expired, request a new email" / "Code is not the one in the email, check it and try again" | A code or link lasts 10 minutes and works once; five failures cancel it, and a new request replaces it. A code works on the connection that asked, or with the request's `state` on any | A typo, an old email, or a code typed on another connection without `state`. |
| `denied` "Session expired; sign in again" | A session lasts 30 days, renewed on a resume once half has passed. One from a passkey ceremony in the client resumes only from the origin it was made on; one from a sign-in page's code (the passkey page or an external sign-in) or an email from any origin or none | A stale stored token, or a token from another origin. |
| `denied` "You are already signed in, reconnect to switch accounts" / "You are already signed in, sign in to another account on a new connection" | One identity per connection once signed in | Calling `auth` again on a signed-in socket. Open a new connection instead; for a code or link from an email, one that is not a guest's either. |
| `denied` "Accounts hold at most 8 passkeys and other sign-ins" | 8 passkeys and external sign-ins together; 5 device tokens per account | Registering a new passkey on every sign-in. |

Guests get a new `guest_<n>` identity on every connection, and on the demo
they can only read: writes are `denied` ("Guests can only read. Sign in or
register to post or join rooms"), and the guest's `you` carries
`ext.permissions` `{"write": false}`.

### Access modes

A server set to `ACCESS=lobby` or `ACCESS=private`
([policy](policy.md#access-modes)) refuses more. `server.auth` and
`server.signup` say what a connection may still do; check them before
offering a guest or a new account.

| Error | When |
| --- | --- |
| `unsupported` "Server is invite-only. Ask an admin for an invite link" / "The Public Lobby is closed. Ask for an invite link." (`auth` `guest`) | `private`, or a closed lobby: `guest` is not in `server.auth`. |
| `denied` "Server is invite-only. Ask an admin for an invite link" / "The Public Lobby is closed. Ask for an invite link." (a new account's passkey `begin` or `finish`, or a code from the passkey page); the passkey page answers 403 | The same: `server.signup` is `["token"]`. Join with an invite link (`/invite-code`) instead. Adding a passkey to an account still works. |
| `denied` "Your account is waiting for an admin or mod to welcome you in" (`auth` of a waiting account) | `private`: an account made in the lobby and never let in no longer signs in, until an admin or mod runs `/welcome` on it. |
| `invalid_grant` at `POST /oauth/token` | `private`, or a closed lobby: a code for a new account is not redeemed. |
| A `~private` notice "The Public Lobby is closed.", then an error with no `id`, `denied` "The Public Lobby is closed. Ask for an invite link.", then a 1008 close | A guest when an admin or mod closes the lobby. Don't reconnect as a guest: `server.auth` no longer lists `guest`. |
| `invalid_params` "Unknown room" (or "message_id refers to a message that is unknown or no longer kept", and likewise `reply_to`) | A guest or waiting account (whose `you` has the role `waiting`) naming a room other than the lobby or its threads, or a message in one: every other room is answered as one that does not exist. |
| `denied` "Messages cannot be moved into or out of the lobby"; `denied` "reply_to refers to a message outside the lobby. Replies in the lobby must be kept in the lobby" | A move across the lobby's edge, either way, or a reply in the lobby to a message elsewhere. |
| `denied` "Bots of accounts waiting in the lobby can't sign in until an admin or mod welcomes their owner in" | A bot whose owner is a waiting account, in `lobby` or `private`, signing in with its token or a webhook call's. Its webhooks are not called meanwhile. |
| `denied` "Accounts waiting in the lobby can't manage webhooks until an admin or mod welcomes them in" | `/webhook` from a waiting account, which is not offered it. |
| `invalid_params` "Role waiting is computed by the server and can't be given" (or `guest`, `welcomed`) | `/role` with a computed role. |
| `denied` "Only members can start or change rooms and threads here. An admin or mod can welcome you in" | A guest or waiting account creating or editing a room or thread, or adding someone to a room. |
| `denied` "<user> is waiting in the lobby; /welcome them first" | Adding a waiting account to a room other than the lobby or its threads. |
| `invalid_params` "Guest <user> is not connected; send them an invite link instead" | `/welcome` of a guest that is not connected now: a guest is welcomed on its connection only. |
| `denied` "Accounts waiting in the lobby can't invite bots until an admin or mod welcomes them in" | `/invite-bot` from a waiting account, which is not offered it. |
| `invalid_params` "Usage: /welcome <user_id>, or /welcome in reply to their message" | `/welcome` with no `user_id`, no single mention, and no `reply_to` naming a message the sender can see. Not a policy violation. |
| `denied` "/welcome needs one of the roles admin, mod" (or `/lobby`) | `/welcome` or `/lobby` from someone without `admin` or `mod`. |

A guest in the lobby posts under the guests' limits (above), and so does a
waiting account until it is let in. A guest's coming into the lobby when it
signs in counts as one of its posts, as its own `room_join` does: past the
guests' limits it still comes in, but the lobby's members don't see it
arrive or leave.

A `LOBBY_ROOM` the server can't use as the lobby, past the object's 4 lobby
rooms ("Lobby room limit reached: Server has had 4 lobby rooms (…); set
LOBBY_ROOM to one of them") or naming a mirror of another server's room
("LOBBY_ROOM <room> is a mirror of another server's room; …"), is logged as
an error (`lobby_room_refused`) each time the server starts, and until it is
fixed nobody new comes in: members are served as ever, while guests, new
accounts and waiting accounts are refused ("Public Lobby is unavailable
until an admin fixes the server's lobby setting; ask for an invite link"),
and the `server` frame offers no guests, as for a closed lobby. `/lobby`
says the lobby is unavailable and why, whether it is set open or closed,
and what that setting does once the server's is fixed. A former
lobby shared with other servers while the server was public is unshared
when the server starts (logged as `lobby_room_unshared`): each link leaves
it and its threads, which tells its mirror, and it is the lobby again.

## Requests

### Posting and other writes

Posting covers message creates, edits, deletes, restores and moves, reaction
changes, thread creation and edits, name changes, and room joins and leaves (a
join or leave that changes nothing is free). Refusals carry `ext.limits`
`write`, except for `me`.

| Message | Limit |
| --- | --- |
| Guest posting limit reached | Guests (when the deployment lets them post, name changes with `me` included): 5 a minute per address |
| Posting limit reached | 20 a minute per account (100 with any role); 120 a minute per address; 600 a minute on the server |
| Daily posting limit reached | 1,000 a day per account (4,000 with any role); 200 per guest address; 5,000 per address |
| Daily posting limit reached for the server | 60,000 a day on the server |

A request with an `id` that matches one accepted in the last 24 hours is
answered again without posting twice, and does not use posting quota. Retry a
mutation with the **same** `id`.

### Reading

| Message | Limit | Notes |
| --- | --- | --- |
| History request already in progress (`retry_after` 1) | 1 `history` request at a time per connection | Wait for the previous page. |
| Sign in to load older history (`denied`) | Guests get the newest page (with or without `before` the head), `after`, windows bounded by both, and `before` alone up to `guestHistoryDepth` (200) records back from a room's head, but not further | Scrolling further back is for accounts. |
| History request limit reached | 20 a minute per account (burst 60); 60 a minute per address (burst 120); a guest counts only against its address | `ext.limits` `read`. |
| Daily history limit reached / …for this network / …for the server | 3,000 a day per account; 30,000 per address; 400,000 on the server | `ext.limits` `read`. |
| Room listing limited | 6 `room_list` a minute per account | The first `filter: "joined"` listing after each sign-in is free. Keep the list current from `room_update` rather than polling. |

A history page holds at most 50 records (20 by default) and 256 KiB. History
keeps the latest 4,000 records (messages, edits, reactions and room changes) in
the server's own storage, 80,000 more in a D1 history tier, and everything
older in a cold tier in R2 (kept indefinitely by default), all read by history;
each is trimmed back to its share once past it, and a flood that fills the
server's own storage is moved down at once. Where the server has no tiers below it,
4,000 are kept and older records expire. Messages below the server's own
storage cannot be edited, reacted to or replied to.

### Server-wide spikes

"Server is busy with too many requests" (`retry_after`) means the whole server
passed 5,000 frames in a minute. The socket stays open. Notifications sent
meanwhile are dropped without a reply.

### Busy days and pauses

These keep the socket open and answer requests with `retry_after`, with
`data.reason` saying why; notifications sent meanwhile are dropped.

| `data.reason` | Means | Lasts |
| --- | --- | --- |
| `degraded` | The day's budget is 70% spent: live text, uploads and loading older history (`history` with `before`, but not the newest page) are off; chat works | Until the next UTC day |
| `frame_budget` | The day's frames are spent: requests and new connections are refused | Until the next UTC day |
| `daily_budget` | The day's storage budget is spent | Until the next UTC day |
| `operation_paused` | That one action used more storage than expected (three times in an hour, or once by far) and is paused for everyone; other actions work | An hour |

Any refusal that lasts five minutes or more (these, and daily limits such as
"Daily posting limit reached") is also explained once an hour per
connection in a `~private` message: what happened, until when, and a code
and time to quote to an admin. Show it like any other `~private` message.

### Typing, status and push

| Method | Limit | Over the limit |
| --- | --- | --- |
| `activity` typing | 10 relayed a minute per account; a `typing: 0` that ends the account's indicator still showing in that room is not counted | Dropped, with one `~private` notice per minute. Send it as a notification (no `id`), refresh it no more often than every 10 seconds or so, and let a pause run the indicator out rather than stop and restart it. |
| `activity` `read_message_id` | 10 relayed a minute per account, apart from typing's, to its other connections and, in a private room, the other members' (read receipts); registered accounts only (a guest's is dropped, without an error) | Kept but not relayed: the account's other devices, and a private room's members, get it after their next `room_list` of joined rooms. Send it as a notification, only while signed in to an account, at most one a room every few seconds. |
| `status` idle changes | 12 a minute per connection | `retry_after` "Idle changes limited". `idle: false` is never refused. |
| `status` mute and `me` status changes | 6 a minute per account, together | `retry_after` "Mute changes limited" / "Status changes limited". |
| `push_register` | 10 a minute per account, both kinds together, and an owner's `/webhook add` for their bot | `retry_after` "Push registrations limited". |
| `push_unregister` | `url`, or `kind` alone to remove all of the account's registrations of that kind (with both, `url` wins) | `invalid_params` "push_unregister needs url, or kind to remove all of that kind" with neither. An unknown `url`, or a kind the account holds none of, removes nothing and succeeds. |
| Pushes for trigger `unread` (a read cursor moved in a joined room, or the unread count zeroed) | 50 a UTC day per account, apart from its 100 message pushes, and 1,000 a day for the server (Free: 200), within its 5,000; at most one a minute per account (the first at once), each with the latest read cursor of up to 4 rooms, one push a room | The latest count and each room's latest cursor wait for the next minute (at most as many rooms as can still go today, and 32); once a daily allowance is spent, none are pushed until the next UTC day. |

### Webhooks

For bots registered with push kind `webhook` (protocol §4.9.4; where the
server offers `server.push.webhook`). Each limit is the server's policy
(`WEBHOOK_LIMITS` in `src/webhook.ts`).

| What | Limit | Past it |
| --- | --- | --- |
| Who may register | Bots only: an owner's bot, or an account with the role `bot` | `denied` "Only bots may register a webhook here". |
| `triggers` | At least one of `mentions`, `replies`, `private`, `joined`, `reactions` (`records` is not offered; `reactions` is not offered for `webpush`) | `invalid_params` "triggers does not select a trigger that this server supports for webhooks". The same holds for `webpush`: triggers with none of its own, `[]` included, are `invalid_params`. |
| `mode` | `full` (the default) or `thin` | `invalid_params` "mode must be one of full, thin". |
| `ext.push_filters` (extension `ext:push_filters`) | Only `reactions`, with `emojis` and `emojis_on_mine` (each 1 to 16 emoji, each at most 64 bytes) and `all_public_rooms` (a boolean; accounts with the role `bot` only, and only with `emojis` or `emojis_on_mine`); for `webhook` only | A key it does not apply, at either level, or any filter of a `webpush` registration: `invalid_params` "`ext.push_filters.<key> is not a filter that this server applies`". A filter of a trigger the registration lacks (default triggers included), even an empty `reactions` (`{}`), or an empty `emojis` or `emojis_on_mine`: `invalid_params`. More emoji: `denied`; a longer one: `too_large`. `all_public_rooms` for an account without the role `bot`: `denied` "ext.push_filters.reactions.all_public_rooms is for accounts with the role bot only"; without `emojis` or `emojis_on_mine`: `denied` "ext.push_filters.reactions.all_public_rooms is allowed here only with ext.push_filters.reactions.emojis or emojis_on_mine". |
| Calls | 1,000 a UTC day per bot, 5,000 for the server, verification tries included; one at a time per webhook, at most 20 messages and reaction sets and 256 KiB each (past 256 KiB, `reply_to` is sent bare, then `rooms` and `users` are left out, then the records are split over several calls, each reaction set with its message's snapshot, and only a lone reaction set that does not fit with it is sent without it) | Left out, and counted in the next call's `skipped`, which counts calls (messages past the 20 waiting count one call for each 20 or part of 20). Catch up with `history`. |
| Answer | 2xx within 30 seconds; redirects are not followed | A timeout, a failed connection, 429 or 5xx is retried after 5 and 30 seconds (a `Retry-After` of up to a minute is honoured, a longer one gives up); 3xx and other 4xx are not retried; 410 removes the registration. A call given up makes it `failing`, with why in `reason` (such as `delivery: HTTP 503 from the URL`); it is still called, and is `on` again after a success, until five are given up in a row: then it is `paused`, with that reason, until it registers again (`failing` until it is verified again) or its owner resumes it. Registering again, or a verification that passes, retries at once a call that waits for a retry. |
| Frames in an answer | Of the first 256 KiB (a line cut at 256 KiB is dropped), the first 40 frames, or two for each record that called the webhook (a message, reaction set, the bot's own membership or a link's record, not a snapshot carried to help read it) where that is more (such as a reaction and a reply), requests or notifications (such as `activity` typing), run as the bot with only the call token's powers, deduplicated by `id`, and within the bot's ordinary rate limits (posting, reactions included: 20 a minute for an owner's bot, which is never trusted, 100 for an account with the role `bot`; typing; frames), so an owner's bot that answers 20 messages with two posts each has those past its limit refused (`retry_after`) | No results are sent. Each request past the number is refused (`denied` "`<method>: past the 40 frames that a response to this call may run`"), and a line that is not a frame is skipped. An error call right after (a `webhook` call with only `server`, `you` and `errors`) carries the error reply of each request that failed or was refused, with its `id`, and of each line that is not a frame, without one: at most 100, within 256 KiB. It is not retried, and moves no `since`. |
| Call token | Signs in until `token_expires` (15 minutes); `message`, `reactions`, `activity`, `history` and `room_leave` in the bot's rooms and the rooms the call lists in `rooms` (such as a public room or thread it was mentioned in and has not joined; a thin call lists each room with new records), the room of a message a reaction or save names included (both rooms of a move), and `room_list` and `me`. The same holds for the frames in the call's answer | `denied` "`<method>: not allowed with a webhook token`" or "`<method>: a webhook token acts only in the bot's rooms and the rooms its call listed`"; a token that is not valid, "`auth: this webhook token is not valid or has expired`"; the connection is closed (1008) at its expiry, and when the bot's last webhook that is called is removed or stopped after its calls failed. |
| Verification | Answered within 30 seconds, tried again after 5 and 30 seconds, each try charged as a call; its body is a `webhook` notification with only `server` and `you` | `failing`, with why in `reason` (such as `verification: no answer within 30 seconds`, or `verification: the day's webhook calls are spent`). Registering again while `verifying` or `failing` sends a new verification; a `failing` one stays `failing` until it passes. One a restart cut short is sent again the first time the new instance reads the registrations. |
| Owner pause (`/webhook pause`) | No calls, and the call tokens stop signing in; an answer that comes back after the pause changes nothing and runs no frames | `state` is `paused`, with no `reason`, until `/webhook resume`, which verifies it again. |

### Uploads

`server.ext.media` lists the accepted types and `max_bytes`: 5 MiB for
attachments and 256 KiB for avatars and custom emoji. A write URL is valid for
10 minutes. Refusals carry `ext.limits` `upload`: "Daily upload limit reached"
(30 a day per account), "Daily upload limit reached for the server" (500 a
day), and "Upload storage is full" (retry in an hour).

### Live text

Live text (`embed:terminal` and `embed:append`, PROTOCOL.md §4.8.3) is
offered by `/embed-terminal [<title>]`, `/embed-append [<markdown>]`, and a
`message` with a new `{"kind": "terminal"}` or `{"kind": "append"}` embed.
Both ways share these limits:

| Limit | Demo value | Refusal |
| --- | ---: | --- |
| Open live texts per account, a `write_url` not used yet included | 1 | `denied` "You already have a live text open; finish it, or let its write_url expire, before you start another" |
| Live texts started per account | 3 at once, then one every 3 min 20 s; 20 a day | `retry_after` "Live text limit reached" / "Daily live text limit reached" |
| Live texts started per IP address | 6 at once, then one every 1 min 40 s | `retry_after` "Live text limit reached" |
| Live texts started on the server | 100 a day | `retry_after` "Daily live text limit reached for the server" |
| Live texts open on the server | 4 | `retry_after` "Live text is busy on this server" |
| Live texts per message | 1, and at most one `append` | `denied` |
| `write_url` lifetime | 2 minutes | the `PUT` gets 403 or 409, and a message's embed is removed |
| Streaming time, from the `PUT` | 120 s; 300 s for `admin` and `mod` | the text ends, and the `PUT` is answered |
| Bytes one `PUT` may send | 2 MB; an append, what it keeps (4,096 at most) | the text ends |
| Terminal output kept (`keep_last`) | the last 32 KB | the rest scrolls away |
| Appended text kept, after its backspace and form feed edits | 4,096 bytes at most, and what keeps `body.text` within 16,384 | the text ends with the first part |
| Readers of one text at once | 200 | `GET` 429 with `Retry-After: 10`, marked `Apron-Live-Refused: readers` (an ended text's 404, `ended`) |
| Readers from one address, every live text together, at once | 16 | `GET` 429 "Too many live text readers from your address" with `Retry-After: 10` (not marked: it is that address's own) |
| Readers of every live text together, at once | 400 | `GET` 429 "Live text has as many readers as the server allows" with `Retry-After: 10`, marked `readers` |
| Reads of live texts from one Cloudflare location | 1,000 a minute, apart from connection attempts | `GET` 503 "Server is busy; try again shortly" with `Retry-After: 60` |

Every one of these limits is server-wide policy: `retry_after` refusals carry
no `ext.limits` category, since none of them counts every request of a row.
Each command or message also counts as a post. Guests use live text only
where guests may post. A terminal or append embed in any other command is
`invalid_params`.

The `PUT` and the `GET`s are plain HTTP, counted against the same per-address
and IPv6 /48 attempt limits as WebSocket connections (60 and 180 a minute). The `PUT` also counts
against its location's connection attempts; the `GET`s have their own
location share, so a crowd reading one text never holds up connections. A
refusal marked `Apron-Live-Refused` is repeated by the entry Worker for
other readers (until its `Retry-After`, or 10 minutes for `ended`) without
reaching the server: retrying sooner gets the same answer. The `PUT` is answered
in plain text when the text has ended and its last snapshot is published:
`200` "Done: the text is posted.", "Stopped at the 120-second limit; what was
kept is posted.", "Stopped at the 2 MB limit; …", or "Stopped: the message
or its embed was removed."; a used or expired `write_url` is `409` or `403`.
A `GET` of a text that has ended, or never existed, is `404`: keep what you
show until the snapshot without the live `url` arrives. `url` is
`text/plain; charset=utf-8` with `X-Content-Type-Options: nosniff`.

### Size bounds

Oversized fields get `too_large`; a frame over the limit closes the socket
(1009).

| Bound | Limit |
| --- | ---: |
| Frame | 32,768 UTF-8 bytes |
| Message text | 16,384 UTF-8 bytes |
| Message snapshot as stored | 24,576 bytes |
| JSON depth / values | 8 levels / 2,048 values |
| Request `id` | 128 bytes |
| Name, after cleaning (controls, format and private-use characters dropped, NFKC, spaces folded and trimmed) | 80 code points and 320 bytes |
| Embeds per message | 4 |
| A room's `title`, `description` and `ext`, serialized | 8,192 bytes |
| What every room's past 1,024 bytes adds up to, serialized (a save that would grow its room's share past it; a room within 1,024 bytes is always accepted) | 262,144 bytes |

Sizes are UTF-8 bytes, not JavaScript string length.

## Hard caps

These are `denied` and do not clear by waiting; something has to be removed
first.

| Cap | Limit |
| --- | ---: |
| Threads a user has started in 30 days | 25 (no limit but the server's with any role) |
| Threads started on the server in 30 days (`thread_limit`) | 100 |
| Private rooms a user has started in 30 days / is a member of | 5 / 20 |
| Private rooms started on the server in 30 days | 100 |
| Rooms a user is a member of | 1,000 |
| Users with a reaction on one message ("This message has as many reactions as it can hold") | 32 |
| Emoji in one user's reaction set on one message | 8 |
| Room mutes per user | 100 |
| Webhooks per bot / on the server | 2 / 32 |
| Registered accounts on the server | 50,000 (an account inactive for `DORMANT_ACCOUNT_DAYS` is dormant, left out of member listings except in private rooms, and removed only with `DELETE_AFTER_DORMANT_DAYS`; device tokens do not expire) |

The thread and private-room caps count the rooms started in the last 30 days: they limit how fast rooms are started, not how many exist. A room stops counting 30 days after it was started, or as soon as everyone has left it; posting in, joining or leaving a room never needs a slot, however old. Rooms are kept as long as their history. A room list names every top-level room and the most recently active threads, twice the server's thread limit (200); an older one is still there by its `room_id`. A user may be in at most 1,000 rooms; leave one to join another.

## Checklist: a well-behaved client

**Connections**

- [ ] Open one connection per signed-in client instance, and close it
      (`socket.close()`) before opening its replacement: on reconnect, sign
      out, component unmount, hot reload, and `pagehide`.
- [ ] Keep at most 8 connections per account across all tabs and devices.
      Share one connection between views where you can, and use separate
      accounts for test instances.
- [ ] Reconnect with exponential backoff and jitter (for example 1 s doubling
      to at most 60 s, ±50%), and reset it only after a connection has stayed
      up for a while.
- [ ] Honour `Retry-After` and `data.retry_after`: never retry sooner. Treat a
      1013 close as minutes of backoff, not an immediate reconnect.
- [ ] After a failed handshake in a browser, use the
      `?apron_connection_status=1` probe once to learn why, and show the
      reason rather than looping.
- [ ] Do not reconnect automatically after a 1008 close whose reason is about
      credentials (token replaced, removed, signed out); ask the user.

**Liveness**

- [ ] Read `ping` from the `server` frame and send the exact text
      `{"method":"ping"}` at that interval, from the moment the socket opens
      (before `auth` too).
- [ ] Treat a connection that has had no `pong` or other frame for about two
      intervals as dead: close it and reconnect.

**Signing in**

- [ ] Send `auth` right after the `server` frame; the server closes
      unauthenticated sockets after 30 seconds.
- [ ] Store the `token` from a passkey sign-in and resume with
      `scheme: "token"` on later connections, rather than a new ceremony.
      Register a passkey once, not on every sign-in.
- [ ] Any web origin may connect by default. Outside the origins that run
      passkeys in the client (`AUTH_PASSKEY_RP_ORIGINS`: third-party web
      clients, native apps), sign in through the passkey page, with email,
      or with a bot or device token; bots use their token. Check
      `server.auth` for what the connection is offered.
- [ ] Switch identities by opening a new connection, not by calling `auth`
      again.
- [ ] Before showing a compose box, check `you`'s `ext.permissions`: a guest
      on the demo has `{"write": false}`.

**Requests**

- [ ] Wait for responses: keep fewer than 8 requests outstanding per
      connection, and at most one `history` at a time.
- [ ] Stay well under 120 frames a minute per connection. Throttle typing
      (it is a notification, at most 10 relayed a minute) and read cursors
      locally.
- [ ] A mirror's connection as its link (extension `ext:remote`) may send up
      to 600 frames a minute, within the server's frames a minute and its
      posting limits (60 posts a minute server-wide on Free), and make up
      to 60 new remote users a minute, 1,000 per server by default
      (`REMOTE_NEW_USERS`, `REMOTE_USERS`; remote users are no accounts).
- [ ] Send read cursors (`activity` `read_message_id`) only when signed in
      to an account, the server advertises `activity`, and
      `ext.settings.read_cursors` isn't `false`: a guest's are dropped
      without an error. Send one a room at most every few seconds, the
      latest, and any still waiting when the page is hidden.
- [ ] Check sizes before sending: frames under 32 KiB, text under 16 KiB,
      request `id`s under 128 bytes, text frames only.
- [ ] Retry only `retry_after` errors, and retry a mutation with the same
      `id` so it is deduplicated. Do not resend a request that failed with
      `invalid_params`, `too_large` or `invalid_request`: three in a minute
      close the connection.
- [ ] When an error carries `ext.limits`, pause only that category (`read`,
      `write` or `upload`) and keep the rest of the client working.
- [ ] Keep rooms and members current from `room_update` and other pushed
      frames instead of polling `room_list` or `history`.

**Testing**

- [ ] Do not load-test the public demo. Run the server locally
      (`npx wrangler dev`, see the [guide](guide.md#local-development)),
      where you can also lower limits to test your handling of them
      ([runtime overrides](configuration.md#runtime-overrides)).
