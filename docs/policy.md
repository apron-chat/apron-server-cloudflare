# Public demo authentication and policy

The demo speaks Apron protocol **10**. Its `server` frame advertises the
capabilities `history`, `edit`, `rooms`, `reactions`, `command`, and `ext`,
the extensions `ext:settings`, `ext:limits`, `ext:permissions`, and
`ext:command_list`, and `server.ping` (45 seconds). Others depend on the
deployment:

- `activity` (typing) is on with the Workers Paid budgets and off with the
  Free ones; `ACTIVITY` overrides either (see
  [plans](configuration.md#plans)), and admins can turn it off and on with
  `/toggle activity`.
- `embed:upload` and `ext:media` where uploads are configured (below).
- `embed:terminal` and `embed:append` (live text, below) where `PUBLIC_ORIGIN`
  and `UPLOAD_SIGNING_KEY` are set, on with the Workers Paid budgets and off
  with the Free ones; `LIVE_TEXT` overrides either, and admins can turn it off
  and on with `/toggle livetext`.
- `status` where push is configured, which also shows each user's status to
  others (presence, below; `/toggle presence`).
- `ext:emoji` once the custom emoji catalog has an emoji (below).

Server announcements are complete replacements. History availability uses
each room's `latest_log_id` and nullable `history_log_id`, without extension
negotiation. See
[history and recovery](https://github.com/shazow/apron/blob/main/PROTOCOL.md#43-history) and the
[retention implementation specification](../SPEC.md#9-rolling-history-and-base-protocol-availability).

WebAuthn uses the canonical [optional authentication scheme](https://github.com/shazow/apron/blob/main/PROTOCOL.md#410-webauthn-authentication),
advertised through `auth: ["webauthn", "token", "guest"]` on connections whose
origin is in `AUTH_PASSKEY_RP_ORIGINS`, and on every connection to a host that serves the
[passkey page](#passkey-page) (`AUTH_PASSKEY_RP_ID` or a host under it, as
server.apron.chat is its own `AUTH_PASSKEY_RP_ID`). Other connections advertise
`auth: ["token", "guest"]`, where `token` takes bot, device, and invite
tokens and sessions from the passkey page but not other passkey sessions
(below), and reject WebAuthn requests as `unsupported`. Guest user IDs are
`guest_<n>` from a server-wide counter, with the name `Guest <n>`; a
`user_id` or `name` in `auth` is ignored. Where guests post, a guest may then
set a display name with `me` `name` (`denied` while guests only read): checked
and charged as a registered user's, kept on its connection only, and
announced to those who share a room with it; `""` returns to `Guest <n>`,
and a passkey registered on that connection keeps the name. Names are not
unique: in lobby mode a guest shows the role `guest`, so one that takes a
member's name does not pass for the member; in public mode guests carry
no roles, as before there were access modes, and only the `user_id`
tells such a guest apart.

Every display name is cleaned as it comes in, by the same rules as the Go
server's: characters that show nothing or may mislead are dropped (control,
format such as bidirectional overrides, private-use, surrogate, unassigned,
and Hangul fillers and the like), but for joiners, selectors and tags where
they change how a name reads, such as in emoji, Persian and Hindi;
compatibility forms are normalized (NFKC), runs of spaces fold to one, and
the ends are trimmed; a name left empty is no name. This applies to `me`,
passkey and sign-up names, and bot names made from their owners'; names
stored before stay as they were. Numbers are never reissued, so they
have gaps (see [SPEC section 5](../SPEC.md#guest)). No user ever gets a
`user_id` starting with `~`, which the protocol reserves for system
identities such as `~private`.

The server admits connections from any frontend origin by default
(`ALLOWED_ORIGINS` `*`), guests' and signed-in users' alike, including opaque
origins and clients without Origin. This does not relax passkey verification,
IP attribution, quotas, or the shared `general` room. See the
[custom frontend example](guide.md#connecting-a-custom-frontend).

The implementation follows the current repository protocol. Local policy
within it:

- Rooms: every public room is visible to every client, and a connection
  receives deliveries only for the rooms its user has joined. A new guest or registered
  identity has joined `general`; posting to a room does not require joining it.
  Anyone may create a thread under a top-level room with `room_set`, and an
  `admin` or `mod` may also create a top-level room (others' are `denied`, as
  are nested threads); creating joins the creator. Any participant may save a
  thread's `title`, `description` (CommonMark by convention), and `ext`,
  together at most 8 KiB; what rooms hold past 1 KiB is at most 256 KiB
  together, so a long description may wait for others to shrink; an `admin` or `mod` may save a created top-level
  room's, and only an admin `general`'s. Threads and public rooms always
  carry a title (`Thread` or `Room` by default). Created top-level rooms are
  permanent like `general`; at most 16 are created, and they count against
  the 100-thread ceiling.
- `ext`: `me`, and saves of messages and rooms, merge `ext` one level deep:
  each key sent replaces its value, an empty one (`""`, `[]`, `{}`) removes
  it, and keys left out stay; the size limits apply to the merged result. A
  deleted message keeps no `ext`.
- Private rooms: a registered user may create a private room (`room_set` with
  `private: true`, no parent; its `room_id` is `private_<log id>`, and its
  record carries `private: true`): only its members see it, list it, read
  it, post in it, or add others to it, whether or not `/toggle addmember` is
  on, and nobody joins one by themselves. To anyone else every request about
  it, or one of its messages, is answered as for one that does not exist.
  Its messages are not moved in or out, nor replied to from elsewhere. It has
  no threads, and no title unless given one. It goes when its last member
  leaves or its history expires. One user may have started 5 live private
  rooms and be in 20; the server holds 100.
- Memberships: `room_join` and `room_leave` work for every room, and changes arrive as
  `room_update` before the result. With another user's `user_id`, an admin
  adds or removes anyone, and a registered user their own bot; while
  `/toggle addmember` is on (the default), any registered user but a bot may
  also add anyone, and a thread's creator may remove anyone from it. An
  `admin`, `mod` or `threader` (for an owner's bot, `threader` alone) may add
  anyone to a thread whatever the toggle says, but not to a top-level room.
  Others are `denied`. Only registered users can be added. A thread's messages go to its
  members only. A thread is removed, with its messages, when the last one in
  it leaves. Joins and leaves that change something count as posts, a
  guest's included. A guest's rooms last for its connection and are not
  logged; a registered identity keeps its rooms across connections, and each
  of its joins and leaves is a logged membership record delivered in
  `room_update` `memberships` (with the user's own `joined` or `left`) and
  kept in history. Joins and leaves are never `user` notifications.
- Listings: `room_list` takes `filter`, `parent_room_id`, `room_id`, and
  `user_id`, and with `members: true` lists each room's members (every
  connected one and at most 200 registered ones, 100 with the Free budgets,
  in `user_id` order, with `member_count`, how many joined; with
  `user_id`, only that member and no count) and their current objects in `users`, whose
  `roles` list each registered user's roles (`[]` for none), so a lost role
  clears everywhere; a guest's carry none, but in lobby mode `["guest"]`,
  so a guest that takes a member's name there does not pass for the member
  (`guest` is never given with `/role`). It ignores `latest_log_id` and always returns a full
  listing, since guest memberships are not logged. A connection quiet for
  150 seconds after its last `{"method":"ping"}`, or for 15 minutes if it
  never pinged, is closed as stale, so a peer that vanished without closing
  is not listed (see [liveness](limits.md#liveness-and-stale-connections)).
- Activity (where on): typing is relayed to the room's other
  members and never stored, at most 10 relays per user per minute; past that, updates are dropped and the
  sender gets one `~private` notice a minute saying so. A registered user's
  read cursor (`read_message_id`) is relayed to their own other connections,
  and in a private room of at most 10 members to its other members unless they chose `invisible`
  (read receipts; none in other rooms), and kept for the rooms they
  joined: written at most once a minute per connection and when it closes,
  and sent back after their next listing, so another device, or a reload,
  shows the same rooms read. A guest's is dropped. Activity has no part in
  push: attendance is the separate `status` request (below).
- Commands: `/help` replies with a `~private` notice listing the commands the
  sender may run. Registered users other than bots have `/invite-bot` (a bot
  token; `/invite-bot <bot_user_id>` for admins and mods), `/invite-device add [<id>]`, `/invite-device list` and
  `/invite-device remove <id>` (tokens for other devices), `/logins` (the
  ways they sign in; `/passkeys` before, which still works), and
  with webhooks `/webhook [pause|resume|remove]` and `/webhook add <url>
  [mentions,replies,private,joined,reactions] [full|thin]` (their bot's webhooks),
  and all registered users, bots included, have `/avatar` with uploads,
  and owners `/avatar override <bot_user_id>` for a bot they own (admins
  for anyone) (all below); anyone who may post has, with live text, `/embed-terminal
  [<title>]` and `/embed-append [<markdown>]` (below); those with the role
  `admin`, `mod`, or `friend` also have `/emoji add :<name>:` (with uploads
  on) and `/emoji remove :<name>:` (custom emoji, below). Admins have their
  own (see [SPEC section 5](../SPEC.md#admins)), among them `/server`, which
  sets the server's title, description and avatar (below),
  `/toggle activity|uploads|presence|addmember|livetext`, and
  `/invite-reset @user`, which signs a user out everywhere, removes their
  passkeys, external sign-ins and tokens, and gives the admin a one-time token for them, good
  for 7 days, which they trade for their own token when they sign in. `/help`
  lists commands alphabetically, each form on its own line (such as
  `/emoji add :<name>:` and `/emoji remove :<name>:`), and marks the admins'
  "(admin-only)"; `ext:command_list` returns the same list as data. An
  unknown command is `invalid_params`, and one the sender may not run
  `denied`.
- Uploads (cap `embed:upload`, Workers Paid budgets): registered users attach
  images, voice clips and Markdown files as `upload` embeds, written to the `write_url` in their result and
  served from the media domain once finished (see
  [SPEC section 4.3](../SPEC.md#43-uploads-and-avatars)). Only PNG, JPEG, GIF,
  and WebP images, WebM, Ogg, and MP4 audio, and UTF-8 text (kept as Markdown)
  are kept (avatars are images only), at most 5 MB each (avatars and custom emoji 256 KB), 30 a day per
  user and 500 a day in all, all kinds together. Attachments last a month, as
  their messages do; an avatar lasts while its owner keeps signing in, and
  goes 60 days after their last sign-in at most. Every embed gets an `embed_id`, and saves
  keep embeds by it. Admins can turn uploads off and on with
  `/toggle uploads`. Clients should resize images and strip their metadata
  (such as location) before uploading: the server stores the bytes as sent.
- Live text (caps `embed:terminal` and `embed:append`, PROTOCOL.md §4.8.3):
  a sender streams text with an HTTP `PUT` to a `write_url`, and everyone in
  the room watches it grow at the embed's `url`: a terminal (80×40, colors
  and cursor movement, such as a build) or text appended to the message's
  markdown body (such as an LLM's reply). It starts two ways, with the same
  limits:
  - `/embed-terminal [<title>]` or `/embed-append [<markdown>]`, sent with
    the room's `room_id` (without it, the command is refused): the result is
    `{"embeds": [{embed_id, kind, write_url}]}`, and a `~private` notice
    gives the link in copy-paste recipes, for example
    `script -qfc 'stty cols 80 rows 40; make test' /dev/null | curl -sT - '<write_url>'`.
    Nothing is posted until the `PUT` arrives; then the message is posted
    from the sender, in the command's room, replying where the command did.
    An append's opening markdown, when there is one, ends in a paragraph
    break, so the streamed text starts a new paragraph.
  - A `message` with a new `{"kind": "terminal"}` or `{"kind": "append"}`
    embed: the message is posted at once, with the embed's `url`, and the
    result lists its `write_url`.

  A text streams for at most **120 seconds** from its `PUT` (**300** for
  users with the role `admin` or `mod`), and at most 2 MB. A user has **one
  live text open at a time**, counting a `write_url` not used yet, which
  expires after **2 minutes**. Starting one is limited to 3 at once and then
  one every 3 min 20 s per user, 6 and one every 1 min 40 s per IP address,
  20 a day per user, 100 a day on the server, and 4 open at once on the
  server; a message has one at most. A text has at most 10 readers at once
  and 30 reads in all. Guests use it only where guests may post. When a
  text ends (its body ends, the writer goes, or a limit is reached), the
  message gets one more snapshot: a terminal keeps its last 32 KB as
  `output`, and an append's text joins `body.text` (its first part, so the
  body stays within 16,384 bytes), without changing mentions. In an append,
  a backspace removes the character before it and a form feed clears the
  text so far, never the message's own text. A save that
  removes the embed, or deletes the message, ends it early, publishing
  nothing more. Nothing is stored while the text streams: if the server
  restarts meanwhile (a deploy), the text ends and its embed is removed.
  Why these limits: each text keeps the one server object awake and costs a
  request for its write and for each reader, and its kept text is stored as
  long as its message is ([cost report](cost-report.md#live-text)).
- Status (cap `status`, with push): a user chooses a status with `me`
  `{"status": …}`: `online` (the default), `dnd` (busy: no pushes),
  `invisible` (appear `offline` to everyone), or `""` (none: show no
  status at all). Any other value is taken as `""`. With presence on, the
  `server` frame lists `server.status: ["dnd", "invisible"]`, so clients
  offer them; with it off the list is left out. Their own `you` shows
  the choice; it lasts until changed, on every device, and is kept while
  status is turned off too. Guests may choose one for their connection.
  A signed-in client sends the request `status` `{"idle": 300}`, the
  seconds since anyone attended it, when nobody is attending a connection
  (an unfocused tab, a backgrounded app) and `{"idle": false}` when someone
  is again; only that ends it. A connection starts attended, with nothing
  kept from earlier ones, and stays attended until it sends `idle` with
  seconds, however quiet it is: the server never guesses.
  `{"mute": 3600}` (or `true`, until changed) stops a signed-in user's
  pushes; `{"mute": false}` ends it (seconds are a positive integer, so `0`
  is `invalid_params`). With `room_id`, it mutes that
  room and its threads, mentions and replies included, at most 100 rooms a
  user. A mute is private: each change is sent to all the user's own
  connections as `status`, and `mute: false` when it ends, is cleared or
  runs out; after signing in, a connection is sent each mute in effect,
  after the `auth` result (adding a passkey to a signed-in connection, or
  a repeat `auth` as the same user, is not a sign-in, and sends none).
  `room_id` scopes only `mute`; one without `mute` is `invalid_params`.
  The server replies `{}` once it applies a `status`; on an error (an
  invalid value, an unknown room, a limit) nothing changes. A `status` before signing
  in is `denied`, and one without an `id` is ignored. A guest's `mute`
  is `denied`, since guests get no pushes; a guest's `idle` alone
  applies. Going idle, and mute and status changes, are rate limited (see
  [limits](limits.md#typing-status-and-push)); only changes that apply
  count, and `{"idle": false}` is never refused.
- User status (presence, with push): others see each user's `status` in
  room listings' `users` (every user carries one, `offline` and `""`
  included) and in `user` notifications: `online` when someone
  attends one of their connections, `idle` when connected and nobody does,
  `offline` with no connection, `dnd` while a busy user is connected,
  `offline` for an invisible user, and `""` for one who chose none,
  connected or not. After signing in, and after the `auth` result, a
  connection is told the status of each user it shares a room with, other
  than those shown `offline` or `""`. Changes towards idle or offline are
  coalesced to at most one a minute per user, the latest winning, while
  coming back (from offline, or idle to online) shows at once; a user who
  closes a connection is shown offline (or idle) only after a minute
  without them,
  so a reload or a phone reconnecting shows nothing. A peer that vanishes
  without closing (a sleeping laptop) counts as gone only once it is found
  stale (Listings, above), and then waits the same minute.
  A status a user chooses is shown at once. A user shown `offline` carries
  `seen`, when they went offline (when their last connection closed, or
  when they chose `invisible`), in the notification and in later listings;
  an invisible user's connections never move it, and their own `you` never
  carries it. It is recorded at most once in 10 minutes, so it may be up to
  10 minutes earlier than the real departure, even if others saw them
  online in between (a deviation from protocol §4.5.2; see
  [SPEC section 4.4](../SPEC.md#44-push), User status). Users with none
  recorded are shown `offline` without `seen`.
  `PRESENCE` (`true` or `false`) overrides the plan, and admins can turn it
  off and on with `/toggle presence`; turning it off tells connected
  clients to clear the statuses they were shown, and listings then show
  `""` for everyone; turning it on sends each connected client the
  statuses others see, as after signing in, and users then shown `offline`
  carry the time it came on as `seen`, unless a later one is recorded.
  Invisibility hides
  presence only: posts, reactions, typing and room joins still show.
- Push (`server.push` kind `webpush`, where VAPID keys are set): registered
  users, bots included, register a browser's push subscription with
  `push_register` `{kind: "webpush", url, subscription_keys: {p256dh,
  auth}, push_id?, triggers?}` (its `PushSubscription` JSON with `kind`, its
  `keys` as `subscription_keys`, an optional `push_id` of 1 to 64 letters,
  digits, `_` or `-`, and an optional `triggers` list), at most 5 each;
  guests cannot. The triggers are `mentions` and `replies` (the default),
  `private`, `unread` (below), and `joined`, which is kept only for an
  `admin` or `mod` (not an owner's bot) and listed in
  `server.push.webpush.triggers` only on their connections; a sign-in or
  role change that changes that sends a new `server` frame. `triggers` with
  none of these, `[]` included, is refused (`invalid_params`).
  `push_unregister` `{url}` removes that registration (any `kind` sent with
  it is ignored); `{kind}` without `url` removes all of the user's
  registrations of that kind (for a bot's `webhook`s, as removing each
  does); with neither it is refused (`invalid_params`), so a forgotten
  `url` never removes everything. Registrations are each user's own, and lapse after 7
  days without being registered again (clients register on every
  connection). Endpoints must be public `https` hosts on an allowed push
  service (the browsers' own, plus `push.stupidtech.net` on the demo), not
  IP literals or internal names.
- Wakes: a registered user's new message wakes, on the registrations whose
  `triggers` include it, the author of the message it replies to
  (`replies`), the users in its `body.mentions` (`mentions`), the members of
  its private room (`private`), and, for any message in a room (or a thread
  of one) they are a member of, an `admin` or `mod` who kept `joined` (at
  `normal` urgency, after everyone else the message wakes). Guests' messages
  wake no one, and a mute or a `dnd` status silences the user. The push
  waits 30 seconds first, and is dropped if the user comes back
  (`{"idle": false}`), posts in that room, or moves a read cursor past it
  meanwhile; a message edited or deleted during the wait is pushed as it is
  then, or not at all. A user with an attended connection is not pushed:
  the wake is held (a `joined` one is dropped), and if their last attended
  connection goes idle within 10 minutes, the newest held wake is pushed,
  one push for them all.
- Push allowances: at most 10 users a message, once a minute per user and
  room, 100 pushes a day per recipient, 200 a day per sender (delivered or
  not), and 5,000 a day in all. A push only for `joined` goes at most once
  every 5 minutes per moderator and room, at most 20 a day per moderator
  apart from their 100, and is charged to no sender (see
  [SPEC section 4.4](../SPEC.md#44-push)).
- Push payload: `{push_id, unread, message}`: the registration's `push_id`
  when it has one; `unread`, the pushes the user has been sent since they
  last came back (signed in, attended a connection, or moved a read
  cursor), left out of a push only for `joined` unless the registration has
  `unread`; and the message without `log_id`, its text cut to 200
  characters, without format or embeds, in at most 2048 bytes.
- Trigger `unread` (for an app's own relay, which takes a push without
  showing a notification): a registration with it is pushed each change of
  the user's unread count and each read cursor they move. A message that
  counts the count up is pushed to it as to the others, and without
  `message` (`{push_id, unread}`, at `normal` urgency) where none of its
  other triggers selects the message. Coming back (the count going to 0),
  and moving a read cursor on any device, are pushed as `{push_id, unread,
  read?}`, `read` being `{room_id, read_message_id}` for a cursor, whether
  or not the user is attended, muted or `dnd`, and with no wait: the first
  at once, then at most one a minute per user, with the count as it is then
  and the latest cursor of every room moved meanwhile (one push a room, up
  to four a minute, none skipped). Only rooms the user joined are pushed.
  They are charged to a daily 50 per user of their own, apart from the 100
  their messages use, and to 1,000 a day for all users together (a fifth
  of the server's 5,000, which messages keep), charged to no sender; past
  either, they stop for the day.
- Webhooks (`server.push` kind `webhook`, where `WEBHOOK_SIGNING_KEY` is
  set): only bots (an owner's bot, or an account with the role `bot`)
  register one, `push_register` `{kind: "webhook", url, triggers?, mode?}`, on
  any public `https` host, at most 2 a bot and 32 on the server. The server
  verifies the url (Standard Webhooks endpoint verification) before calling
  it, then calls it, signed with Ed25519 (`v2a`), for each new message, a
  guest's included, that mentions the bot, replies to it, or is in its
  private room (the default; `joined` adds every message in its rooms,
  and `reactions` each other user's new reaction set in its rooms: a set,
  a removal included, but not the bot's own, and not the sets a moved
  message carries to its new room),
  and when it is added to or
  removed from a room, whether or not the bot has a connection open, and
  with no wait, coalescing or mute. Each call carries the messages, every
  trigger each matches, their rooms, the complete objects of their users,
  the replied-to message, for each reaction set the reacted message as it
  is now (where this server's SQLite still holds it: one that moved down
  to the history tier below since is left out, as the protocol allows,
  rather than read from D1 for each call), and a 15-minute token that signs in as the bot
  to post, react, show typing, read history and leave in its rooms and in
  the rooms the call lists (a public room it was mentioned in but has not
  joined, say), and to list its rooms and read its profile; a `thin` call
  carries only the rooms with new records. The bot may answer with frames,
  requests or notifications, at least 40 and two for each record that
  called it (a message, a reaction set, its own membership), which
  run as it with only that token's powers and within its ordinary rate
  limits; what failed comes back in an error call. The state is
  `verifying`, `on`, `paused` (by its owner, or after five calls in a row
  failed) or `failing`, with why the latest verification or delivery failed
  in `reason` while `verifying` or `failing`, or `paused` after failed
  calls; registering again while `verifying`, `failing` or paused after
  failed calls verifies again, and retries at once a call waiting for a
  retry. Webhooks do not lapse; a bot with one that is called is not
  signed out as idle. Its owner adds, sees, pauses, resumes and removes it with `/webhook`.
  With extension `ext:push_filters`, a bot's `push_register` may add
  `ext.push_filters.reactions`: `emojis` (1 to 16), so that only a
  change that adds or removes one of them calls it, `emojis_on_mine`
  (1 to 16), the same only on the bot's own messages, and
  `all_public_rooms`, so that sets in public rooms it has not joined call
  it too. `all_public_rooms` is for accounts with the role `bot` only (an
  owner's bot holds it), and only together with `emojis` or
  `emojis_on_mine`: a bot asks for
  every public room's reactions, which costs calls from the server's daily
  5,000, so it is not for people's accounts, which hold no webhook here
  anyway, and a bot gets only the emoji it acts on. Either refusal is
  `denied`. An account that loses the role `bot` afterwards is called as
  if `all_public_rooms` were not set: only for rooms it joined. Registering again replaces
  the filters; `/webhook add` keeps them while it keeps the trigger
  `reactions`. A filter this server does not apply, an unknown one, one
  of a trigger the registration lacks (even an empty `reactions: {}`), or any filter of a web push
  registration fails the registration as `invalid_params`.
  At most 1,000 calls a bot and 5,000 in all a day, verifications
  included; see
  [SPEC section 4.4](../SPEC.md#webhooks) and [limits](limits.md#webhooks).
- Messages: a request without `room_id` is in `general`, except a command
  that requires one (`/kick`, `/users dormant` and `/users online`, `/embed-terminal`,
  `/embed-append`), which is
  refused without it. A new message with
  empty text and no embeds is not logged and returns `{}`; an empty save is
  `invalid_params` (delete instead). `body.mentions` is stored as sent, and
  text is never parsed for mentions. Each embed must be an object with a
  non-empty string `kind`; other fields are stored as sent, except `og`, which
  keeps only `title` (256 code points), `description` (512), and `site_name`
  (128) as single-line text with control and bidirectional override characters
  removed, truncated with `…`. Media (`image`, `video`, `audio`) are dropped
  because viewers would otherwise load a URL the sender chose. Other `og`
  properties are dropped, and an `og` left empty is removed. The server
  never fetches embed URLs. Author-only edit, delete, restore, and move, except
  that an `admin`, `mod` or `threader` (for an owner's bot, `threader` alone) may
  move anyone's message (into a thread or back out) with a save that changes nothing but its room. `reply_to`
  must name a retained message when set or changed; resubmitting
  an unchanged reference stays valid after its target expires, and expiration
  never invalidates an accepted snapshot. The server keeps references bare.
- Reactions: at most 8 distinct emoji (each at most 64 UTF-8 bytes, no control
  characters) per user per message and 32 reacting users per message.
  Reactions are stored fully qualified, and entries that differ only in
  U+FE0F are one entry. A custom emoji key (`:name:`) must be in the catalog
  or already in the user's set on that message, else the request is
  `invalid_params`. New reactions on a deleted message are rejected; clearing
  is allowed. An unchanged set is accepted without a new record.
- Load: the whole server processes at most 600 frames a minute (300 with the
  Free budgets). Past that, requests get `retry_after` and notifications are
  dropped; sockets stay open. Every other limit is in
  [limits](limits.md).
- `me` renames registered users, a bot only to a name with "bot" in it (any
  case); given fields replace, omitted ones stay,
  and `name: ""` removes the name (announced as `name: ""`). Registered
  users, bots included, keep an `ext` of at most 512 bytes, merged as above;
  complete user objects carry it whole, and `user` notifications only the
  keys that changed (a cleared one as `""`). A guest's `ext` is `denied`.
  With uploads, `avatar: ""` removes the avatar; other `avatar` values and
  `roles` (which only the server assigns) are ignored. A rename or an `ext`
  change sends `user` notifications to the user's other
  connections and to users who share a room with them, as does a guest's
  connection creating a new account (passkey registration, sign-up
  invite or `external`: `new` with the retired guest as `old`, to that
  connection too, after its `auth` result, so its client shows the
  guest's posts as the account's). `new` carries the account's roles, not
  `guest`: `waiting` for an account the lobby holds. In the lobby the
  account's logged joins come first, then the guest's logged leave of
  the lobby, then the rename. A sign-up invite on a guest's connection
  starts the account in the guest's rooms and `general`. A guest's
  connection that signs in to an
  existing account sends no such link: the guest simply departs (offline
  after a minute's grace, and in the lobby a logged leave), and the account
  shows only through its status, so an invisible one stays unseen. History pages
  carry no `users`: records keep the names they were logged with, and
  listings carry current ones. A `user_id` or `name` requested in `auth` is
  not honored.
- Records: message snapshots carry `prev_log_id` when the previous snapshot is
  still stored, and a move's snapshot also `prev_room_id`; reaction sets and
  memberships carry neither. Deletion does not redact earlier snapshots; they
  expire with the retention window.
- Ordering: `auth` finishes before any later frame on its connection, and the
  notifications a request causes on its connection come before its result,
  except a sign-in's: those come after the `auth` result, including a new
  account's logged joins and the statuses and mutes that follow a sign-in.

## Authentication policy

An authenticated guest may begin registration while retaining guest rights.
A guest is not an account, so its new credential creates a separate
registered identity; it does not transfer ownership of guest messages. A
registration on a connection already signed in as a registered user (one
who signed in with a passkey, an external sign-in or an invite, but not a
bot or the `admin` user) instead adds the passkey, or the external sign-in,
to that account (protocol §4.10), at most 8 per account,
each charged as a registration against the per-IP and daily caps. The
account's other connections are told, and `/logins` lists the account's
passkeys and other sign-ins and removes any but the last. A registered
identity must reconnect before signing in as another.

`server.signup` lists the schemes that create accounts: `webauthn` where
passkeys are offered, `external` where it is, and `token`, which creates one only with an admin's
sign-up invite (`/invite-code <uses>`, at most 50 sign-ups within 7 days, one
live invite at a time). Each sign-up gets its own `apron_invite_` token in
the `auth` result to sign in with afterwards. Other tokens only sign in, and
`guest` is not an account.

The canonical begin/finish exchange, JSON credential encoding, and verification
rules are defined in protocol [§4.10](https://github.com/shazow/apron/blob/main/PROTOCOL.md#410-webauthn-authentication). This demo limits challenges to 120
seconds and requires user presence and verification. A new begin replaces the
pending challenge without extending the initial 30-second authentication
deadline. A matching finish attempt consumes the challenge even on failure.
A verified login or registration returns a bearer `token` (protocol [§4.10](https://github.com/shazow/apron/blob/main/PROTOCOL.md#410-webauthn-authentication),
session resume). Presenting it with `scheme: "token"` on a later connection from
the same origin resumes the registered identity without a ceremony; once less
than half of its 30 days remain, the resume renews it for another 30. The token
itself does not change. Sessions are stored hashed. Signing out is local to
the client: it drops the stored token, and the connection returns as a fresh
guest.

### Passkey page

A client that cannot use the RP ID (a web client on another domain, a native
app, a terminal with a browser) signs in with a passkey on the server's own
page instead ([PROTOCOL.md §4.10.1](https://github.com/shazow/apron/blob/main/PROTOCOL.md#4101-passkey-page)).
Each `webauthn` begin result carries `external: {url}`, the page at
`https://<host>/passkey` with `action` (and a new account's `name`, or an
addition's opaque `request` handle) in its query. Connections that cannot
run a ceremony themselves get only `external`. The client adds an OAuth
authorization request with PKCE (`response_type=code`, `client_id`,
`redirect_uri`, `code_challenge`, `code_challenge_method=S256`, `state`,
`resource=https://<host>`), opens the page, and finishes `webauthn` with the
`code` that comes back, its `code_verifier`, `redirect_uri` and `client_id`,
on any connection.

- The page refuses a request it cannot honour on the page itself: a
  `redirect_uri` that is not `https`, a private-use scheme with a `.`, or
  loopback `http`; no PKCE `S256`; a `resource` other than this server.
- It says who is asking (the redirect's host, or "An app on this device"),
  "Unverified app." (unless its redirect is on one of
  `AUTH_PASSKEY_RP_ORIGINS`), and "Only continue if you started this sign-in.",
  all on one screen before the passkey: "Sign in to … on …?" with "Continue
  with passkey" for a login, "Create passkey" for a new account or an
  addition (which names the account). A verified passkey goes straight back
  to the client with the code; the device's passkey sheet has shown the
  account. Cancel returns `error=access_denied`.
- It cannot be framed (`frame-ancestors 'none'`, `X-Frame-Options: DENY`),
  refuses a ceremony whose client data says it ran in a frame
  (`crossOrigin` or `topOrigin`), and requires user verification.
- A code lasts 5 minutes, works once, and only for `webauthn` with its
  action, client, return address and PKCE verifier. A new account is created
  when its code is redeemed, by the usual registration limits. An addition's
  code works only on a connection signed in to the account that began it.
- The token from a code is a bearer token (`apron_session_…`), not bound to
  an origin: it resumes with `scheme: "token"` from any client.
- With `AUTH_PASSKEY_SIGNAL_UNKNOWN=true`, a sign-in with a passkey no account
  has, such as one made on the page whose code was never redeemed, says "This
  passkey isn't for an account here." and stays on the page; the page asks the
  browser to hide or remove that passkey (WebAuthn's `signalUnknownCredential`,
  where the browser has it) ([configuration](configuration.md)). A passkey
  whose code may still be redeemed (until a minute after its 5 minutes) is not
  unknown, and neither is anything the server is unsure of: a failed lookup,
  or an assertion not for this page's challenge, origin and RP ID. Those get
  the usual error. Off, an unknown passkey gets the usual error too, the same
  as a known passkey that fails, so the page tells no one which credential IDs
  are registered here. The signal is off by default, and in production and
  Previews: on iOS and macOS 26, `signalUnknownCredential` can delete other
  accounts' passkeys
  ([WebKit bug 302624](https://bugs.webkit.org/show_bug.cgi?id=302624),
  [WebKit bug 322267](https://bugs.webkit.org/show_bug.cgi?id=322267)), so it
  stays off until Apple fixes them (check again on 2027-02-16), and then only
  where this server is the sole user of its RP ID.
- `AUTH_PASSKEY_PAGE=false` turns the page off ([configuration](configuration.md)).

`AUTH_EXTERNAL=true` also offers `external` (protocol §4.12), for clients
that implement only that scheme: `/oauth/authorize` is the same one screen
as a sign-in, whose "Create an account" makes a new account's passkey from
that screen, and its codes finish only
`external`, on a connection or at `POST /oauth/token`. The metadata is at
`/.well-known/oauth-authorization-server`. The token endpoint, the metadata
and their CORS are the extension `ext:oauth` (shazow/apron's
`extensions/ext_oauth.md`), which the `server` frame then lists: a client sends its
`client_id` in the form, or with HTTP Basic and an empty password, and a
request refused before the code is redeemed, such as Basic for another client
than the form's, leaves the code usable. It is off by default: every
client that implements the passkey page reaches this server through
`webauthn`, and offering `external` changes `server.auth`. A code redeemed
on a signed-in connection answers `you` for the same account and is
`denied` for another; on a guest connection, it may only create a new
account (`external` never signs in to another account).

`AUTH_EMAIL_FROM` offers `email` (protocol [§4.11](https://github.com/shazow/apron/blob/main/PROTOCOL.md#411-email-sign-in);
[configuration](configuration.md#email-sign-in)). A request emails a six-digit
code, and a link if it carried `state`. Either signs in to the account that
holds the address, or creates one, and works once within 10 minutes; five
failures cancel it. The answer to a request never says whether an address has
an account. A guest signs in or up on a new connection, so that a link from
someone else can't move them into another account. A signed-in user's request
adds the address to their account; the demo keeps one an account, and a new
one replaces it. `/logins` lists and removes it like any sign-in. The old
address is told by email either way, in case someone else did it.
`/rename`, `/merge-accounts`, `/invite-reset` and `/purge` treat it like any
other sign-in. The server
sends 5 emails a day to one address, 10 for one IP, 30 for one IPv6 /48, and 190 in all. These
count whoever asks, so someone can use up an address's five, or with enough
networks the server's 190, and email sign-in then waits for the next UTC day;
other ways to sign in are not affected.

`AUTH_SIWE=true` and `AUTH_BLUESKY=true` add "Continue with Ethereum"
and "Continue with Bluesky" to that page. Ethereum signs a Sign-In with
Ethereum message (EIP-4361) with the browser's wallet, or a choice of them
where the browser has several; with `AUTH_SIWE_WALLETCONNECT_PROJECT_ID`, also
with a wallet on another device, or in an app, through WalletConnect (a QR
code, or a link). Without a wallet or WalletConnect, the page says so under
the button. The account is its address. Bluesky sends the person to their own account's sign-in server
(AT Protocol OAuth); the account is its DID. Someone new is asked the name
others will see, filled in with the address's ENS name (where `AUTH_SIWE_ETH_RPC_URL`
can find one) or the Bluesky profile's display name (else its handle), before
the account is made. A new Bluesky account, or one without an avatar that
adds Bluesky, also takes the public profile picture as its avatar, where
uploads are on and the picture fits the avatar size. Someone
signed in can add either to their account from the same page ("Add a
sign-in"), and an account's sign-ins count toward the 8 it may hold. The
`server` frame lists the ways (`ext:auth_external`), so a client can show a
button for each that opens the page on it. Neither
proves one human per account. See [the specification](../SPEC.md), section
5, Passkey page.

Guests only read unless the deployment sets `GUEST_POSTING=true` (a guest's
own `you` says which, with `ext.permissions` `{"write": false}`): they can list rooms, read any room's
history without joining it, and run `/help`, and stay in `general`, where
authentication put them. Posting, reacting, joining, leaving, and creating or
editing threads are writes, `denied` ("Guests can only read. Sign in or register
to post or join rooms"). Every connection gets a `~private` welcome
right after the `server` frame, before any `auth`, with no `room_id`
(protocol Appendix B): the server version, and, while guests only read, that
they do. The `server` frame's `welcome`, for the sign-in screen, is
`general`'s description; while it has none, it is a summary of how guests,
sign-ins, invites, and bot tokens fit together. `email` is offered only with
`AUTH_EMAIL_FROM`, and `external` only with `AUTH_EXTERNAL` (above).

A registered user's `/invite-bot` creates or renames their bot, `bot_<their
user_id>` named "Bot of <their name>", and returns its bearer token in a
`~private` notice to that connection only. The token signs the bot in with
`scheme: "token"` from any origin, or none; it does not expire, and the next
`/invite-bot` replaces it and closes connections that used the old one. The
first invite counts as a registration against the per-IP, daily, and identity
caps. An admin or mod may run `/invite-bot <bot_user_id>` to make or reset
another bot, any free `bot_…` ID, that they own; the server keeps each bot's
owner, and only the owner may replace its token. A purge of the owner revokes
those bots' tokens and leaves them with no owner, until an admin or mod takes
one over with `/invite-bot <bot_user_id>`. A bot posts under the registered quotas, keeps its rooms, renames itself
with `me` only to a name with "bot" in it (any case), and cannot invite bots. An account whose only role is
`bot` that neither signs in nor posts for `DORMANT_ACCOUNT_DAYS` (7 days with dormancy off) is signed out: its tokens
are revoked and it leaves its rooms, while its account and posts stay. An
admin's `/rename` of the owner renames the bot with them, and
`/merge-accounts` merges it into the other owner's bot (or renames it, when
they have none). See [SPEC section 5](../SPEC.md#bots).

A registered user's `/invite-device add [<id>]` (not a bot's or the `admin`
user's) returns a bearer token that signs in as them on another device, in a
`~private` notice to that connection only. It signs in with `scheme: "token"`
from any origin, or none, and does not expire. A user holds at most 5, each
under its own id (1 to 32 letters, digits, `_`, `.` or `-`, starting with
a letter or digit; `device_1`, `device_2`, … when none is given); the same id
again replaces its token, closes the user's other connections that used the
old one, and drops the user's push registrations. `/invite-device remove <id>`
revokes a token the same way, and `/invite-device list` shows each id with
when it was added and last used. `/rename` moves the tokens,
`/merge-accounts` adds them to the other account's (at most 5 between them,
or the merge is refused), and `/purge` revokes them. See [SPEC section 5](../SPEC.md#devices).

Guest identities last for a socket, including hibernation. Repeated guest
authentication on that socket preserves the identity. Reconnecting creates a
new guest identity, so guest ownership and deduplication cannot span reconnects.
Registered identities remain stable after verified login. Successful mutations
with IDs are deduplicated per identity for 24 hours; clients must not retry
older operations indefinitely. Matching retries do not consume posting quota,
but do consume frame and lookup resources.

Guest posting allowances (with `GUEST_POSTING=true`) are shared across a
normalized IP; native IPv6 addresses share a /56 bucket. Registered users
also share the aggregate IP limit. NAT users can therefore limit one another.
A bot on Cloudflare Workers has no address of its own, so it is keyed by the
zone that owns it ([SPEC section 5](../SPEC.md#ip-key)): every Worker on one
account's `workers.dev` shares one bucket, as users behind one NAT do.
Passkeys do not provide one-person-one-account or prevent Sybil attacks.

## Access modes

`ACCESS` ([configuration](configuration.md#runtime-overrides)) decides who
may come in by themselves. Invite links (`/invite-code`, `/invite-token`)
work in every mode, as the way in from outside.

- **`public`** (the default): everything above. Anyone may be a guest or
  make an account, and sees every room but other people's private rooms.
- **`lobby`**: newcomers see one room, the **Public Lobby** (`LOBBY_ROOM`,
  `lobby` by default), and its threads. Admins and mods let them in.
  - The lobby is made on first start, titled "Public Lobby", and is
    permanent like `general`. It does not count against the created-room
    caps. Admins and mods may change its title and description. Members are
    not joined to it, and join it like any public room.
  - Guests start in the lobby instead of `general`, and may post, edit and
    delete their own messages, react and type there and in its threads,
    under the guests' limits (unless `GUEST_POSTING=false`, which makes
    them read the lobby only). They start no threads or rooms and change
    none, and add nobody to rooms.
  - A passkey registered by a guest, or on a new connection, makes a
    **waiting account**: durable, but it sees only the lobby, posts under
    the guests' limits, wakes by push only from the lobby (its unread count
    counts only those pushes), and may not invite bots, manage a bot's
    webhooks, or be added to other rooms (`denied`). A bot it made while
    another mode ignored the mark neither signs in nor is called by its
    webhooks until it is welcomed. It may set its name,
    avatar and push registrations, and manage its sign-ins and devices.
    Others see it with the computed role `waiting`, here and in `private`
    (where it is left waiting); it is never stored or granted and selects
    no limits. Waiting accounts expire as idle accounts
    do ([configuration](configuration.md#server-tiers)).
  - Every other room is answered as one that does not exist
    (`invalid_params`), the same way private rooms are to non-members:
    listings, history, lookups, reactions, `reply_to`, moves, typing,
    joins, commands, `room_update` delivery and push wakes. A request
    without `room_id` is in the lobby. These answers are not counted
    toward the policy-violation close, for a missing room as for a hidden
    one, so a client resuming rooms it knew, or opening a link to one, is
    not disconnected.
  - `/welcome <user_id>` (admins and mods) lets someone in: the one user
    the command mentions, else the `user_id` typed after it (a leading `@`
    is allowed), else the author of the message it replies to, so
    `/welcome` sent in reply to a guest's introduction welcomes them. A
    guest that has since registered is welcomed as the account it made,
    named either way. Members who connect after a guest registered are
    told, as they list their rooms, which account it became (`user` `new`
    with `old`, where they share a room with the account), so they can
    tell who wrote what the guest posted. A connected guest becomes **welcomed**: it gets `user`
    `you` with the roles `guest` and `welcomed`, and a `~private` notice ("@<welcomer>
    welcomed you. Register to finish joining; until you do, closing this
    page ends your visit."); registering on that connection then
    makes a member, who starts in `general` and keeps the lobby. The mark
    lives on the connection only. Welcomed or not, a guest's new account is the
    guest renamed: `user` `new` with the guest as `old` goes to those who
    shared a room with it and to its own connection, with the account's
    roles (none for a member, `waiting` for a waiting account). A waiting account is let in at once: it
    gets `user` `you` without `waiting` (and those who share a room with
    it `user` `new`), a member's `server` frame, `room_update` `joined`
    for `general` with its logged membership, and a `~private` notice
    ("@<welcomer> welcomed you in."), in that order, as on the Go server;
    clients list the rooms it now sees, as on any join. Welcoming a member says so and changes nothing; an unknown or
    departed user is `invalid_params`. The welcomer gets a `~private`
    notice.
  - `/lobby` (admins and mods) says whether the lobby is open;
    `/lobby close` and `/lobby open` close it or open it again, and do
    nothing when it already is. Each run is audited. Kept in `_meta`
    across restarts; if it cannot be read, the lobby counts as closed.
    While it is closed, new connections get the `server` frame of
    `private` (below), guest sign-ins are `unsupported` and new accounts
    `denied` ("The Public Lobby is closed. Ask for an invite link.");
    connected guests, welcomed ones included, get a `~private` notice ("The
    Public Lobby is closed."), a connection error with no `id` ("The Public
    Lobby is closed. Ask for an invite link.") and close with 1008. Waiting accounts still
    sign in and see the lobby, and can still be welcomed. Every connection
    gets a new `server` frame on each change. Reopening makes everything
    the lobby kept public again, including what members posted while it
    was closed.
  - The lobby's members see guests come and go: a guest's join and leave
    of the lobby are logged membership records, kept in its history. A
    guest that makes an account leaves after the account's join is
    logged, and before the rename links the two. The join when a guest
    comes in counts as one of its posts, as its own `room_join` does; past
    the guests' posting limit it comes in unlogged, and leaves unlogged.
  - When a guest or a waiting account comes into the lobby or one of its
    threads, those already there get `user` `new` with its roles
    (`guest`, `guest` and `welcomed`, or `waiting`) right after its join,
    so they see who it is at once. The join itself, like a message's
    `from`, carries no roles: clients keep the roles from `new`, and lose
    them when a later `new` clears them.
  - Messages do not move into or out of the lobby, and a reply in the
    lobby names only the lobby's messages. A waiting account acts on no
    role and its bot stays out until it is welcomed; `waiting` and
    `welcomed` are never given with `/role`.
  - The `server` frame's `welcome` and `description` come from the lobby's
    description, not `general`'s, before sign-in and for guests and waiting
    accounts.
  - With federation (`ext:remote`), the lobby is never shared: `/remote
    invite` in it or one of its threads is `denied` ("Public Lobby can't be
    shared with other servers"), and links and remote users do not join it.
    Links and remote users are members, as in every mode, and rooms shared
    with other servers are rooms like any other: guests and waiting accounts
    do not see them. A `LOBBY_ROOM` naming a room shared with other servers
    (a former lobby shared while the server was public) is unshared when the
    server starts, and its mirrors are told it no longer mirrors; one naming
    a mirror of another server's room keeps newcomers out until it is
    changed.
- **`private`**: only members see anything, and **nobody gets in without an
  admin's token invite** (`/invite-code` or `/invite-token`). No
  self-directed scheme makes an account: there are no guests (`guest` is
  `unsupported`), `signup` is `["token"]`, and a new account's passkey is
  refused ("Server is invite-only. Ask an admin for an invite link") in the
  client, on the passkey page and `/oauth/authorize`, through `external`,
  and at `/oauth/token` (`invalid_grant`), even for a passkey or code made
  before the server became private. Members keep signing in by every
  scheme. A waiting account left from `lobby` cannot sign in (`denied`,
  "Your account is waiting for an admin or mod to welcome you in", its
  data kept) until an admin or mod runs `/welcome` on it, which makes
  it a member in `general`. The `server` frame before
  sign-in has nothing read from a room: no `description` from `general`, a
  generic `welcome`, no `ext` (so no emoji catalog) but the ways of
  `external` where it has several. A member who signs in is sent the full
  frame. Links and remote users (`ext:remote`) need no invite link: an
  admin's `/remote invite` or `/remote connect` stands for one.

Switching modes needs no migration: from `public` to `lobby` every existing
account is a member; from `lobby` to `public` a waiting account signs in as
a member (its mark is kept, and switching back restores it) and the lobby
stays as an ordinary public room; from `lobby` to `private` waiting accounts
are refused.

## Server settings and extensions

The `server` frame carries `title`, `description` and `avatar` (protocol
§3.1), so clients can show which server this is: each as an admin set it
with `/server`, else from `SERVER_TITLE`, `SERVER_DESCRIPTION` and
`SERVER_AVATAR`, else, for the description, `general`'s description where it
is at most 500 bytes, else left out (`AUTH_PASSKEY_RP_NAME` is for passkey prompts only).
Each change sends every connection a new `server` frame (see
[configuration](configuration.md#server-title-description-and-avatar)).

Every extension the frame advertises is defined in
[EXTENSIONS.md](https://github.com/shazow/apron/blob/main/EXTENSIONS.md):

- `ext:settings` carries `server.params.ext.settings`: `read_cursors`,
  whether a registered user's read cursors are kept (with activity),
  `read_receipts`, `"private"` where private rooms' members see each
  other's (with activity) and otherwise `false`, and
  `private_rooms`, the number of private rooms one user may be in.
- `ext:media`, where uploads are configured, carries
  `server.params.ext.media`: the media origin when it is not the server's,
  and each type an attachment, avatar or custom emoji upload keeps with its
  largest size; images are never scaled, so no `max_side` is sent.
- `ext:permissions` puts `ext.permissions` on the user's own `you` only, an
  object of the keys that differ from their defaults: `write: false` for a
  guest while guests only read, `add_members` for an admin, or any
  registered user but a bot while `addmember` is on, and `move_any` for a
  registered user with `admin`, `mod` or `threader`, or an owner's bot with
  `threader`, who may also add anyone to a thread. Access modes add no
  key: a guest in the lobby may write there, and a waiting account's is
  `{}`. It
  is the server's: `me` ignores an `ext.permissions` it writes.
- `ext:command_list` answers the request of its name with the commands
  `/help` lists, after auth: each form's `name`, `group` (who may use it:
  `all`, `member`, `role` for `/emoji`, or `admin`), `description`, and its
  `hint` (the text after the name), `uses` (`room_id`, `reply_to` or
  `body.embeds`) and `requires` (`room_id` for `/kick`, `/users dormant`, `/users online` and
  live text, which
  are refused without it, or `body.embeds`) where it has them.
- `ext:emoji`, once a custom emoji has been added, carries
  `server.params.ext.emoji.catalog_url`, the catalog's URL on the media
  origin. Registered users with the role `admin`, `mod` or `friend`, other
  than bots, add an emoji with `/emoji add :name:` and one attached image,
  and remove one with `/emoji remove :name:`. Custom emoji stay until
  removed, at most 500. Each change gives the catalog a new URL and sends
  every connection a new `server` frame.
- `ext:limits` is on errors (below).

## Errors

The demo's 32 KiB frame policy is an explicit exception to the base protocol's
advisory 256 KiB recommendation. Payload lengths count UTF-8 bytes. Errors use
the base protocol codes; `retry_after` includes `data.retry_after`, whole
seconds rounded up, and, when a reading, posting or upload limit refused the
request, `data.ext.limits`: `read`, `write` or `upload` (a refused `me`
names none), which tells clients what to hold back; they ignore a value
they do not know. A `retry_after` message names the limit, never its amount
or delay. Permanent identity/thread-room ceilings return `denied`, not a
fabricated replenishment time. Every count limit the server sets (embeds per
message, emoji per reaction set, reacting users per message, push `triggers`
entries, invite uses, passkeys, roles, room mutes, threads) is `denied`; a
value past its size limit is `too_large`; other rejected values are
`invalid_params`. A request method sent without an `id`, and an `id` on
`activity` or `ping`, are ignored. An `auth` scheme the server does not
offer the connection (`email` without `AUTH_EMAIL_FROM`, `external` without `AUTH_EXTERNAL`,
`webauthn` from an origin not configured for passkeys on a host without the
passkey page) is `unsupported`. Each limit, its error
text, and what a client should do about it are in [limits](limits.md).
