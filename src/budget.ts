// Single source for deployment resource policy. The plan files under
// src/plans/ hold each Cloudflare plan's budgets, allowances, and feature
// defaults; PLAN below selects the one that matches the account.
import { PAID_PLAN } from "./plans/paid.ts";

export interface Limits {
	/**
	 * Message history (the server-wide log) keeps at least the latest this
	 * many records in the object's SQLite: messages, edits, reactions and
	 * room changes alike. Older ones leave it at the next cleanup (to the
	 * tiers below where bound, else they expire), and at once when the
	 * database reaches its storage watermark. 0 keeps no count, leaving
	 * `historyMaxAgeSeconds` alone to expire records.
	 */
	historyHotRecords: number;
	/**
	 * Records past the limits above that the D1 history tier (binding
	 * HISTORY_D1) keeps, newest first, before they go on to the cold tier or
	 * expire. Records there stay in history but become read-only: they leave
	 * the object's SQLite, the hot log, and history pages still serve them
	 * from D1, but their messages can no longer be edited or reacted to, as
	 * an expired one cannot. A post may still reply to one, found in D1 as a
	 * history page reads it. 0, or no binding, turns the tier off.
	 */
	historyD1Records: number;
	/**
	 * Records the cold history tier (chunks in HISTORY_BLOB) keeps, newest
	 * first, past those above; 0 keeps everything it is given.
	 */
	historyColdRecords: number;
	/**
	 * The share, in percent, of each history count limit that cleanup keeps:
	 * the limits are ceilings, and each daily cleanup trims each back to this
	 * share of it, so the rest is headroom for what a day brings before the
	 * next one.
	 */
	cleanupThresholdPercent: number;
	/**
	 * A record older than this expires whatever the count. 0 sets no age
	 * limit; at least one of it and `historyHotRecords` is set.
	 */
	historyMaxAgeSeconds: number;
	cleanupIntervalSeconds: number;
	challengeTtlSeconds: number;
	/** Lifetime of a passkey session token, renewed on every successful resume. */
	sessionTtlSeconds: number;
	/** A device token unused this long stops working and is forgotten; 0, never (as a passkey). */
	idleAccountSeconds: number;
	maxFrameBytes: number;
	maxTextBytes: number;
	maxSnapshotBytes: number;
	maxJsonDepth: number;
	maxJsonNodes: number;
	maxRequestIdBytes: number;
	maxNameCodePoints: number;
	maxNameBytes: number;
	maxEmbeds: number;
	historyPageSize: number;
	historyMaxPageSize: number;
	historyMaxResponseBytes: number;
	/**
	 * History pages are limited per user and per IP, each with a rate a minute
	 * after a burst (limiter.ts: a quiet visitor may open `historyBurstPer*`
	 * rooms at once) and a count a UTC day; and server-wide by a count a day,
	 * past which history waits for the reset but everything else goes on.
	 */
	historyRequestsPerUserMinute: number;
	historyRequestsPerIpMinute: number;
	historyBurstPerUser: number;
	historyBurstPerIp: number;
	historyRequestsPerUserDay: number;
	historyRequestsPerIpDay: number;
	historyRequestsPerDay: number;
	/**
	 * How far back from a room's head, in records, a guest may scroll with
	 * `before` alone, enough to look around every public room before signing
	 * up; older pages are for accounts. Each such page reads up to this many
	 * rows to measure it.
	 */
	guestHistoryDepth: number;
	concurrentHistoryPerConnection: number;
	guestPostsPerMinute: number;
	guestPostsPerDay: number;
	registeredPostsPerMinute: number;
	registeredPostsPerDay: number;
	/**
	 * Posts by a trusted user, registered with any role (`friend`, `admin`,
	 * `mod`, `threader`, or another an admin gave), in place of the
	 * registered limits: only an admin gives roles, and rethreading a
	 * conversation is one post per moved message. Also their IP's allowance
	 * where it is larger than the IP limits; the global limits still hold.
	 */
	trustedPostsPerMinute: number;
	trustedPostsPerDay: number;
	ipPostsPerMinute: number;
	ipPostsPerDay: number;
	globalPostsPerMinute: number;
	globalPostsPerDay: number;
	registrationsPerIpDay: number;
	registrationsPerDay: number;
	registeredAccounts: number;
	authAttemptsPerIpMinute: number;
	openConnections: number;
	guestConnectionsPerIp: number;
	registeredConnectionsPerUser: number;
	connectionsPerIp: number;
	connectionAdmissionsPerIpMinute: number;
	connectionAdmissionsPerDay: number;
	authTimeoutSeconds: number;
	pendingFramesPerConnection: number;
	pendingBytesPerConnection: number;
	framesPerConnectionMinute: number;
	framesPerIpMinute: number;
	processedFramesPerDay: number;
	policyViolationsBeforeClose: number;
	/**
	 * Frames the whole server processes in a rolling minute, counted in memory
	 * before any SQL. Past it, requests get `retry_after` and notifications are
	 * dropped; the socket stays open. Free's 300 is sized for a spike from 50
	 * connected users, 10 of them active: about 20 frames a minute per active
	 * user (posts, reactions, edits, history pages, room lookups), one per quiet
	 * user, and a reconnect wave of auth plus a history page each.
	 */
	globalFramesPerMinute: number;
	/**
	 * Per-type throttles, counted per user across their connections. Activity
	 * over its limit is dropped and the sender gets one `~private` notice per
	 * window; other requests over theirs are answered with `retry_after`.
	 */
	activityBroadcastsPerUserMinute: number;
	roomListRequestsPerUserMinute: number;
	/** The longest typing indicator a relayed `activity` may ask for, in seconds. */
	activityMaxTypingSeconds: number;
	/**
	 * Frames one connection reserves at once. Each reservation's SQL
	 * bookkeeping (about 24 reserved writes) is then shared by the block;
	 * operations that do SQL work still reserve their own cost. An unspent
	 * block is burned when the connection closes or the UTC day ends.
	 */
	frameLease: number;
	/**
	 * Registered members listed per room in `members` (`room_list` with
	 * `members: true`, and `room_update` `joined`), in `user_id` order.
	 * Connected members, guests included, are always listed besides. Each
	 * listed registered member costs two indexed reads.
	 */
	roomListMembersPerRoom: number;
	/**
	 * Seconds between client liveness pings, advertised as `server.ping`
	 * (protocol §1). The runtime answers the ping without waking the object,
	 * so it costs no frame budget.
	 */
	pingSeconds: number;
	/**
	 * A connection that has pinged is stale once this long passes with no
	 * ping or frame. It is closed before `members` are listed and before
	 * connections are counted for admission.
	 */
	pingTimeoutSeconds: number;
	/**
	 * A connection that has never pinged is stale once this long passes with
	 * no frame since it opened: a peer that vanished without a close frame is
	 * otherwise never found. It is told why before it is closed, so a client
	 * that has not implemented the ping learns it should.
	 */
	unpingedTimeoutSeconds: number;
	/**
	 * Guest numbers (`guest_<n>`) the object reserves with one durable write.
	 * It serves them from memory and reserves the next block when they run
	 * out. A wake from hibernation or eviction cannot know how far it got, so
	 * it starts a fresh block and the rest of the old one is skipped: guest
	 * numbers stay unique but have gaps of up to one block per wake. Larger
	 * blocks save writes only while the object stays awake; smaller ones keep
	 * the latest number closer to the count of guests.
	 */
	guestNumberBlock: number;
	/**
	 * User `status` shown to others (protocol §4.5): a user's announced
	 * status changes at most once in this many seconds; changes in between
	 * wait, and the latest one wins. A change that shows them more present
	 * (from `offline` to any status shown connected, or `idle` to `online`)
	 * goes out at once. Also
	 * bounds how long a member listing may be reused.
	 */
	statusCoalesceSeconds: number;
	/**
	 * How long a change caused by a closed connection (a user going offline,
	 * or idle when their attended tab closes) waits before it is announced, so
	 * a reload or a mobile reconnect within it shows nothing.
	 */
	offlineGraceSeconds: number;
	/**
	 * A registered user's waiting status change asks the object's alarm for a
	 * time rounded up to this many seconds, so changes due in one window share
	 * a wake: at most a day's seconds over this many presence wakes, each
	 * about 9 metered maintenance writes. Statuses show up to this much later.
	 */
	presenceAlarmSeconds: number;
	/**
	 * The same for a guest's change, coarser because anyone can open a guest
	 * connection. A multiple of `presenceAlarmSeconds`, so guests' wakes land
	 * on the same boundaries and the ceiling does not grow.
	 */
	guestPresenceAlarmSeconds: number;
	sqlWritesPerDay: number;
	sqlReadsPerDay: number;
	foregroundWritesPerDay: number;
	maintenanceWritesPerDay: number;
	foregroundReadsPerDay: number;
	maintenanceReadsPerDay: number;
	databaseHighWaterBytes: number;
	databaseHardTargetBytes: number;
	databaseResumeLowWaterBytes: number;
	cleanupBatch: number;
	/** The thread limit (`LIMIT_THREADS`): public rooms and threads (`general` aside) that may be started within roomCreationWindowSeconds. */
	threads: number;
	/** Threads one registered user may start within roomCreationWindowSeconds. */
	threadsPerUser: number;
	/**
	 * The window the room caps (`threads`, `threadsPerUser`,
	 * `privateRooms`, `privateRoomsPerUser`) count rooms started in, by
	 * their creation: they limit how fast rooms are started, not how many
	 * exist, so posting in, joining or leaving an older room never needs a
	 * slot, and rooms are kept for as long as their history. 0 counts every
	 * room that exists.
	 */
	roomCreationWindowSeconds: number;
	/** One room's serialized client fields (`title`, `description`, `ext`). */
	roomMetadataBytes: number;
	/**
	 * What every room may always hold of roomMetadataBytes, whatever the
	 * total: enough for a title and a thread's quoted first message. Only
	 * the bytes past it count against roomMetadataTotalBytes, so a full
	 * total never stops a room from being created or renamed.
	 */
	roomMetadataMinBytes: number;
	/**
	 * Every room's serialized client fields past roomMetadataMinBytes,
	 * together, private rooms included: the long room notes a full
	 * `room_list` or the retention `room_update` can carry. A save that would
	 * grow the total past it is refused.
	 */
	roomMetadataTotalBytes: number;
	/** Private rooms (§4.2.4) that may be started within roomCreationWindowSeconds; they do not count against `threads`. */
	privateRooms: number;
	/** Private rooms one registered user may start within roomCreationWindowSeconds. */
	privateRoomsPerUser: number;
	/** Private rooms one registered user may be a member of at once, the ones others added them to included. */
	privateMembershipsPerUser: number;
	/** Distinct users whose reaction sets one message may carry. */
	reactionUsersPerMessage: number;
	/** Distinct emoji in one user's reaction set on one message. */
	reactionEmojisPerUser: number;
	dedupTtlSeconds: number;
	limiterRecords: number;
	maxCredentialBytes: number;
	maxChallengeBytes: number;
}

interface AdmissionBudget {
	requestsPerIpMinute: number;
	/**
	 * Attempts one native IPv6 /48 may make a minute at one Cloudflare
	 * location, across all its /56s. One host can hold a whole /48, so the
	 * per-address limit (per /56) alone would let it make 256 times as many.
	 */
	requestsPerIpv6PrefixMinute: number;
	/**
	 * Attempts one Cloudflare location may pass to the Durable Object a
	 * minute, from every address together. Each one costs a Durable Object
	 * request, while a rejection before it costs only the Worker request, an
	 * allowance Paid includes ten times as many of. Past it, attempts there
	 * get 503 with a `Retry-After` of `workerWindowSeconds`.
	 */
	objectRequestsPerLocationMinute: number;
	/**
	 * Reads of live text `url`s (§4.8.3) one Cloudflare location may pass to
	 * the Durable Object a minute, apart from connection attempts, so a text
	 * read by a crowd never spends the WebSocket admissions there. Past it,
	 * reads there get 503 with a `Retry-After` of `workerWindowSeconds`.
	 */
	liveReadsPerLocationMinute: number;
	workerWindowSeconds: number;
	edgeRequestsPerIpWindow: number;
	edgeWindowSeconds: number;
	edgeBlockSeconds: number;
}

/** A plan's included usage per UTC day, which the account-usage stop compares against. */
interface AccountAllowance {
	daily: Readonly<{
		workerRequests: number;
		durableObjectRequests: number;
		durableObjectDurationGbSeconds: number;
		sqlRowsRead: number;
		sqlRowsWritten: number;
	}>;
	storedBytes: number;
	/** Incoming WebSocket messages billed as one Durable Object request. */
	webSocketMessagesPerRequest: number;
	/**
	 * Included usage per month, for a plan that bills past it. With a
	 * `billCap` the stop is in dollars of overage (src/pricing.ts); without
	 * one, usage since the start of the UTC calendar month stops at
	 * `monthlyStopRatio` of any of it.
	 */
	monthly?: Readonly<MonthlyAllowance>;
	monthlyStopRatio?: number;
	/**
	 * Dollars of overage past the monthly inclusions the server may run up
	 * before it stops: added today (`dayUsd`, lifts at midnight UTC) or this
	 * calendar month (`monthUsd`, lifts on the 1st). It replaces the daily
	 * shares and `monthlyStopRatio` as the stop. `BILL_CAP_DAY` and
	 * `BILL_CAP_MONTH` override it.
	 */
	billCap?: Readonly<{ dayUsd: number; monthUsd: number }>;
	/** How the monthly stop estimates `logBytes`, for a plan with monthly allowances. */
	logEstimate?: Readonly<LogEstimate>;
	/**
	 * R2's free tier, for a plan that stores uploads there. Each day stops at
	 * its share (a 31st) of the monthly operations, and the month at
	 * `monthlyStopRatio` of them, like the Workers allowances.
	 */
	r2?: Readonly<R2Allowance>;
}

interface R2Allowance {
	classAOperationsMonthly: number;
	classBOperationsMonthly: number;
	storedBytes: number;
}

interface MonthlyAllowance {
	workerRequests: number;
	workerCpuMs: number;
	durableObjectRequests: number;
	durableObjectDurationGbSeconds: number;
	sqlRowsRead: number;
	sqlRowsWritten: number;
	/**
	 * Bytes of logs ingested: Workers Logs bill by the GB from 2026-12-01
	 * (Cloudflare Observability pricing). Analytics do not report them, so
	 * they are estimated from invocations (LogEstimate).
	 */
	logBytes: number;
}

/**
 * Log bytes per invocation, as the account-usage stop estimates them: every
 * entry Worker request and Durable Object invocation, times the sampling
 * rate, at the most one event of each kind takes.
 */
interface LogEstimate {
	/** The production `head_sampling_rate` or above; scripts/budget.mjs refuses a config that logs more. */
	sampleRate: number;
	/** An entry Worker request's event, its request headers included. */
	workerEventBytes: number;
	/** A Durable Object invocation's event (a WebSocket message, an alarm, an RPC). */
	durableObjectEventBytes: number;
}

/** Defaults for the feature switches; `ACTIVITY`, `GUEST_POSTING` and `PRESENCE` override them. */
export interface Features {
	activity: boolean;
	guestPosting: boolean;
	/**
	 * User `status` shown to others (§4.5): connected users' from their
	 * connection attachments, and listed members' from the `status` they
	 * chose. Needs push, like capability `status`.
	 */
	presence: boolean;
	/**
	 * Live text (`embed:terminal`, `embed:append`, protocol §4.8.3), where the
	 * plan has a live text policy and the deployment sets `PUBLIC_ORIGIN` and
	 * `UPLOAD_SIGNING_KEY`. `LIVE_TEXT` overrides it.
	 */
	liveText: boolean;
}

/**
 * The edge stop for a plan that bills past its included usage. The Worker
 * trips it on a flood; the budget guard holds and lifts it.
 */
interface EdgeStop {
	/** Requests one Cloudflare location may pass to the Worker in a minute before the Worker trips the stop. */
	floodRequestsPerColoMinute: number;
	/** The Worker counts one request in this many, chosen at random, against that limit. */
	floodSampleEvery: number;
	/** The budget guard keeps the stop on at least this long after it was turned on. */
	holdSeconds: number;
}

/**
 * Uploads (protocol §4.8.3, cap `embed:upload`): images, voice clips and Markdown files
 * registered users attach to messages, and images they set as avatars, stored in R2 and served from its
 * public bucket domain.
 */
export interface UploadPolicy {
	/** Largest attached file: image, audio or text. */
	maxFileBytes: number;
	/** Largest avatar image. */
	maxAvatarBytes: number;
	/** Largest custom emoji image (`/emoji add`, extension `ext:emoji`). */
	maxEmojiBytes: number;
	/** Most custom emoji the catalog holds; they never expire, so they count against storedBytesCap for good. */
	maxEmoji: number;
	/** Uploads the whole server issues a UTC day, avatars and custom emoji included. */
	uploadsPerDay: number;
	/** Uploads one user may start a UTC day. */
	uploadsPerUserDay: number;
	/** How long a `write_url` stays usable. */
	writeWindowSeconds: number;
	/** How long an attached image lives; the bucket's lifecycle rule for `f/` must match. */
	fileRetentionSeconds: number;
	/** How long an avatar lives; the bucket's lifecycle rule for `a/` must match. */
	avatarRetentionSeconds: number;
	/** A signed-in user's avatar closer than this to expiry is written again, restarting it. */
	avatarRefreshSeconds: number;
	/** How long R2 may keep an object after its lifecycle expiry; still counted as stored. */
	lifecycleLagSeconds: number;
	/** Bytes all live uploads may hold, pending writes counted at their largest. */
	storedBytesCap: number;
}

/**
 * Web Push (protocol §4.9, push kind `webpush`): a message that mentions a
 * registered user, or replies to their message, wakes them through their
 * browsers' push services when none of their connections is attended and
 * neither a mute nor a `dnd` status silences them (§4.5 `status`).
 */
export interface PushPolicy {
	/** Pushes the whole server sends a UTC day, one per subscription woken. */
	pushesPerDay: number;
	/**
	 * Users one message may wake, counting only those with live
	 * subscriptions; users past them are not pushed.
	 */
	wakesPerMessage: number;
	/**
	 * Pushes one sender's messages may get a UTC day, charged as they are
	 * claimed, delivered or not, so a failing push service cannot let a sender
	 * past it.
	 */
	pushesPerSenderDay: number;
	/** Pushes one user may receive a UTC day, from all senders together. */
	pushesPerRecipientDay: number;
	/**
	 * Pushes one moderator may receive a UTC day only for `joined` (every
	 * message in a room they joined), counted apart from
	 * `pushesPerRecipientDay`, so a busy room cannot spend the pushes their
	 * mentions and replies need. Such pushes are not charged to the sender's
	 * `pushesPerSenderDay` either: the moderator chose them. They still count
	 * against `pushesPerDay`.
	 */
	joinedPushesPerRecipientDay: number;
	/**
	 * Pushes one user may receive a UTC day for changes of their unread
	 * count that are not a message's (trigger `unread`, §4.9.2: a read
	 * cursor moved, or the count zeroed as they came back), counted apart
	 * from `pushesPerRecipientDay`, so reading all day cannot spend the
	 * pushes their mentions and replies need, and charged to no sender: the
	 * user chose them. They still count against `pushesPerDay`.
	 */
	unreadPushesPerRecipientDay: number;
	/**
	 * Such pushes the whole server sends a UTC day, all users together: a
	 * share of `pushesPerDay` (at most half), so relays reading all day can
	 * never spend the pushes everyone's mentions and replies need.
	 */
	unreadPushesPerDay: number;
	/**
	 * After such a push, the user's next one waits until this long has
	 * passed, and only the latest count goes then, with the latest read
	 * cursor of each room read meanwhile (§4.9.2: servers MAY skip changes).
	 * The wait is in memory and keeps the object awake, so it is at most
	 * MAX_STATUS_DELAY_SECONDS.
	 */
	unreadCoalesceSeconds: number;
	/**
	 * `status` `mute` and `me` `status` changes one user may make a minute,
	 * together, across their connections and reconnects; past it, a `status`
	 * request with `mute` and a `me` with a changed `status` are
	 * `retry_after`, and nothing changes.
	 */
	mutesPerUserMinute: number;
	/**
	 * After a user is woken for a room, further messages in that room wake
	 * them again only once this long has passed.
	 */
	coalesceSeconds: number;
	/**
	 * The same for a push only for `joined`: after a moderator is woken for
	 * a room, a message there wakes them for `joined` alone only once this
	 * long has passed. At least `coalesceSeconds`.
	 */
	joinedCoalesceSeconds: number;
	/**
	 * How long a message's wake waits before it pushes (§4.9's suggested
	 * convention), so a user who comes back meanwhile (`idle: false`) or
	 * posts in the room is not pushed. The wait is in memory and keeps the
	 * object awake, so it is at most MAX_STATUS_DELAY_SECONDS.
	 */
	delaySeconds: number;
	/** Subscriptions one user may hold; another replaces the least recently registered. */
	subscriptionsPerUser: number;
	/** A subscription not registered again for this long is skipped, then deleted by cleanup. */
	pushExpiryDays: number;
	/** `push_register` requests one user may send a minute, across their connections and reconnects. */
	registersPerUserMinute: number;
	/** How long a push service keeps a push for an offline browser (the `TTL` header). */
	ttlSeconds: number;
}

/**
 * Live text (protocol §4.8.3, caps `embed:terminal` and `embed:append`): a
 * sender streams text with an HTTP `PUT` to a `write_url`, and readers
 * `GET` its `url` as it grows. The Durable Object holds each text in memory
 * while it streams and keeps the object awake meanwhile, so every limit
 * here bounds a cost: how many texts start (requests, rows, stored bytes),
 * how long each streams (duration), how many read it (requests), and how
 * much is kept (stored bytes).
 */
export interface LiveTextPolicy {
	/** Longest an ordinary user's text streams, from its `PUT`; at the limit it ends. */
	maxSeconds: number;
	/** The same for a registered user with the role `admin` or `mod`. */
	moderatorMaxSeconds: number;
	/** How long a `write_url` waits for its `PUT`; an unused one expires. */
	writeWindowSeconds: number;
	/** A terminal keeps the last this many bytes (§4.8.6 `keep_last`), as `output` when it ends. */
	terminalKeepBytes: number;
	/** Bytes one write may send in all; past it the text ends. Bounds the object's work. */
	maxInputBytes: number;
	/**
	 * Most bytes an append adds to its message's `body.text`, which stays
	 * within `maxTextBytes` whatever the opening text (§4.8.5: the first part
	 * is kept). At most `maxTextBytes`.
	 */
	appendMaxBytes: number;
	/** Texts one user (a guest: their IP) may start: a burst, then this many per `startWindowMinutes`. */
	startsPerUser: number;
	/** Texts one IP may start, across its users, per `startWindowMinutes`. */
	startsPerIp: number;
	/** The window the two rates above refill over, in minutes. */
	startWindowMinutes: number;
	/** Texts one user may start a UTC day. */
	startsPerUserDay: number;
	/** Texts the whole server may start a UTC day. */
	startsPerDay: number;
	/** Texts open at once server-wide, pending writes included. */
	concurrent: number;
	/** Readers one text may have at once. */
	readersPerText: number;
	/**
	 * Readers one address (an IP, IPv6 by /56) may have at once, every text
	 * together: one host cannot take the server's `readers`, while an office
	 * behind one address still reads together.
	 */
	readersPerAddress: number;
	/**
	 * Readers every text together may have at once. Each holds a copy of what
	 * its text kept when it joined (up to `terminalKeepBytes`) and its stream's
	 * buffers in the object's memory; chunks are shared by all of a text's
	 * readers, and one too far behind is dropped (MAX_READER_BACKLOG_BYTES).
	 */
	readers: number;
}

/**
 * Email sign-in (protocol §4.11, scheme `email`): a proposal emails a
 * six-digit code and a sign-in link, and approving it signs in, signs up an
 * unknown address, or adds the address to the signed-in account. Every
 * email sent costs against the account's monthly allowance (3,000 on
 * Workers Paid, then $0.35 per 1,000), so the daily caps bound the bill and
 * keep the server from mailing strangers in bulk: the sender's reputation,
 * not money, is what a flood would cost.
 */
export interface EmailPolicy {
	/** Emails the whole server sends a UTC day. */
	sendsPerDay: number;
	/** Emails one IP's proposals may send a UTC day. */
	sendsPerIpDay: number;
	/** Emails one native IPv6 /48 may send a UTC day, across its /56s, each an IP to `sendsPerIpDay`: one host can hold a whole /48. */
	sendsPerPrefixDay: number;
	/** Emails one address may be sent a UTC day, whoever asks. */
	sendsPerAddressDay: number;
	/** How long a proposal, and the code and link it sends, lasts. */
	proposalSeconds: number;
	/** Failed attempts that cancel a proposal (§4.11.1). */
	maxFailures: number;
	/** Addresses one account may hold: adding one more replaces the oldest. */
	addressesPerUser: number;
}

export interface Plan {
	name: string;
	limits: Readonly<Limits>;
	admission: Readonly<AdmissionBudget>;
	account: Readonly<AccountAllowance>;
	features: Readonly<Features>;
	edgeStop?: Readonly<EdgeStop>;
	uploads?: Readonly<UploadPolicy>;
	push?: Readonly<PushPolicy>;
	liveText?: Readonly<LiveTextPolicy>;
	email?: Readonly<EmailPolicy>;
}

// Match the account's Workers plan. To switch back to Free, import FREE_PLAN
// from ./plans/free.ts here, then run npm run budget:generate.
export const PLAN: Plan = PAID_PLAN;

export const DEFAULT_LIMITS: Readonly<Limits> = PLAN.limits;
export const DEFAULT_FEATURES: Readonly<Features> = PLAN.features;
export const UPLOAD_POLICY: Readonly<UploadPolicy> | undefined = PLAN.uploads;
export const PUSH_POLICY: Readonly<PushPolicy> | undefined = PLAN.push;
export const LIVE_TEXT_POLICY: Readonly<LiveTextPolicy> | undefined = PLAN.liveText;
export const EMAIL_POLICY: Readonly<EmailPolicy> | undefined = PLAN.email;

// Calibrated implementation bounds remain explicit: raising a payload or parser
// bound requires rechecking its consumers. Resource ceilings below instead use
// the selected defaults, so changing a budget does not require editing it twice.
// Rechecked for 16 KiB text, 24 KiB snapshots and 32 KiB frames (November
// 2026): parseFrame checks bytes before parsing; pendingBytesPerConnection
// must still hold two frames; a history response holds a snapshot with room
// to spare; push payloads are cut to fit; live text appends stay at
// appendMaxBytes; ensureGrowthCapacity's floor (1 MB) still exceeds 16
// snapshots; SQL accounting counts rows, not bytes; and the maximum-snapshot
// calibration (test/accounting.integration.test.ts) measures at these.
export const MAX_FRAME_BYTES = 32 * 1024;
export const MAX_TEXT_BYTES = 16 * 1024;
export const MAX_SNAPSHOT_BYTES = 24 * 1024;
export const MAX_JSON_DEPTH = 8;
export const MAX_JSON_NODES = 2_048;
export const MAX_REQUEST_ID_BYTES = 128;
export const MAX_NAME_CODE_POINTS = 80;
export const MAX_NAME_BYTES = 320;
export const MAX_EMBEDS = 4;
export const MAX_HISTORY_LIMIT = 50;
export const MAX_HISTORY_RESPONSE_BYTES = 256 * 1024;
export const MAX_PENDING_FRAMES = 8;
export const MAX_PENDING_BYTES = 128 * 1024;
export const MAX_CONCURRENT_HISTORY = 1;
export const MAX_GUEST_HISTORY_DEPTH = 1_000;
export const MAX_CREDENTIAL_BYTES = 16 * 1024;
export const MAX_CHALLENGE_BYTES = 16 * 1024;
export const MAX_OPEN_CONNECTIONS = DEFAULT_LIMITS.openConnections;
export const MAX_REGISTERED_IDENTITIES = DEFAULT_LIMITS.registeredAccounts;
export const MAX_LIMITER_RECORDS = DEFAULT_LIMITS.limiterRecords;
export const MAX_PROCESSED_FRAMES = DEFAULT_LIMITS.processedFramesPerDay;
export const MAX_GLOBAL_POSTS_PER_MINUTE = DEFAULT_LIMITS.globalPostsPerMinute;
export const MAX_GLOBAL_POSTS_PER_DAY = DEFAULT_LIMITS.globalPostsPerDay;
export const MAX_REGISTRATIONS_PER_DAY = DEFAULT_LIMITS.registrationsPerDay;
export const MAX_CLEANUP_BATCH = 100;
// Each cleanup run reads this many index entries to find where the count
// ends; past it, history would also outgrow the log scans /rename and /purge
// budget for (src/store/limits.ts, RETAINED_SCAN_CAP).
export const MAX_RETENTION_RECORDS = 50_000;
// Each history cycle reads this many D1 index entries to find where the D1
// tier's own count ends (D1HistoryTier.floorFor).
export const MAX_HISTORY_D1_RECORDS = 100_000;

/** The records a count limit keeps once cleanup trims it to its threshold (cleanupThresholdPercent); 0 for no limit. */
export function thresholdRecords(limit: number, percent: number): number {
	return limit > 0 ? Math.max(1, Math.floor((limit * percent) / 100)) : 0;
}
/**
 * The thread limit the fixed per-user sizes were calibrated at (domain.ts:
 * MAX_USER_ROOMS, what a connection's attachment carries, and
 * src/store/limits.ts: MAX_PURGE_ROOMS). A `threads` limit above it scales what scales with the
 * threads (listedThreadScale); one below it lists as this does, so lowering
 * the limit never shortens a listing.
 */
export const CALIBRATED_THREAD_LIMIT = 100;
/**
 * Most top-level rooms created besides `general`. They also count against
 * `threads`, which bounds the rooms table, and, being permanent, this
 * keeps them from taking all of its slots.
 */
export const MAX_CREATED_ROOMS = 16;
/**
 * Most lobby rooms an object ever makes or adopts (one per LOBBY_ROOM it
 * ran with, `ACCESS=lobby`): a further LOBBY_ROOM is refused
 * (ensureLobbyRoom), so the top-level rooms stay within MAX_TOP_LEVEL_ROOMS.
 */
export const MAX_LOBBY_ROOMS = 4;
/**
 * Most top-level public rooms: `general`, the lobby rooms (at most
 * MAX_LOBBY_ROOMS), and MAX_CREATED_ROOMS. What a read of every top-level
 * room is bounded by.
 */
export const MAX_TOP_LEVEL_ROOMS = MAX_CREATED_ROOMS + 1 + MAX_LOBBY_ROOMS;
/** The thread count listings and the public room scans are sized for: `threads`, at least CALIBRATED_THREAD_LIMIT. */
export function listedThreadScale(threads: number): number {
	return Math.max(threads, CALIBRATED_THREAD_LIMIT);
}
/** Threads a listing names, the most recently active (src/store, listRooms): twice the thread scale. */
export function listedThreads(threads: number): number {
	return 2 * listedThreadScale(threads);
}
/**
 * The largest a room listing (`room_list`) may be at its worst: it goes out
 * as one frame and is never cut to fit (ApronDemoServer.boundedListing), so
 * this bounds `threads` against the room metadata limits
 * (roomListingWorstBytes, checked by validateLimits). The runtime allows
 * far larger messages; this keeps a listing a modest frame for clients and
 * for the object's memory.
 *
 * FIXME: reconsider these limits (this one, roomMetadataMinBytes and
 * roomMetadataTotalBytes, and roomListingWorstBytes) once the protocol lets
 * a listing carry a room's description cut short, with the whole one read
 * on request: a listing could then hold a fixed size per room, and the
 * server-wide total could go.
 */
export const MAX_ROOM_LISTING_BYTES = 2 * 1024 * 1024;
/** A listed room's bytes besides its client fields (room_id, parent, counts, JSON), once boundedListing has dropped members. */
export const ROOM_LISTING_ENTRY_BYTES = 256;
/**
 * A room listing's worst size: every room it holds at roomMetadataMinBytes
 * each, and what every room holds past that together (roomMetadataTotalBytes,
 * checkRoomFieldsTotal). It holds the rooms it names (`general`, the lobby rooms, the created
 * rooms, listedThreads, and the caller's private rooms, at most
 * privateMembershipsPerUser) and the caller's joined rooms it does not,
 * read by room_id so `joined` is complete (§4.2.1), at most
 * MAX_LISTED_USER_ROOMS. At the defaults, about 1 MiB; with them, `threads`
 * may go up to 509. (An object made before every room was counted counts
 * only the rooms a listing names until its first cleanup: ensureRoomFieldsTotal.
 * An admin's import is counted but not refused by the total.)
 */
export function roomListingWorstBytes(limits: Pick<Limits, "threads" | "privateMembershipsPerUser" | "roomMetadataMinBytes" | "roomMetadataTotalBytes">): number {
	const rooms = MAX_TOP_LEVEL_ROOMS + listedThreads(limits.threads) + limits.privateMembershipsPerUser + MAX_LISTED_USER_ROOMS;
	return rooms * (limits.roomMetadataMinBytes + ROOM_LISTING_ENTRY_BYTES) + limits.roomMetadataTotalBytes;
}
// A room's client fields must fit one frame (validateLimits). What rooms hold
// past roomMetadataMinBytes, every room's together, is bounded by at most one
// history response, so a listing is at most the minimum per room plus that
// (roomListingWorstBytes).
export const MAX_ROOM_METADATA_LIMIT = 16 * 1024;
export const MAX_ROOM_METADATA_TOTAL_LIMIT = MAX_HISTORY_RESPONSE_BYTES;
// Private rooms share the rooms table with the threads, outside the ranges the
// public scans read (src/store/schema.ts, PUBLIC_ROOMS): the ceiling bounds the scans of
// the private range, and the per-user ceiling the rooms one user can be in.
export const MAX_PRIVATE_ROOM_LIMIT = 200;
export const MAX_PRIVATE_MEMBERSHIPS_PER_USER = 50;
/**
 * Most rooms one registered user's listing names as joined (userRooms), the
 * most recently active: the public rooms and threads a listing names at
 * CALIBRATED_THREAD_LIMIT, and their share of private ones. Fixed whatever
 * `threads` is: it is what a connection's attachment carries
 * (MAX_LISTED_USER_ROOMS), which has a fixed size, so a user in more rooms
 * is delivered to in the most recently active of them.
 */
export const MAX_USER_ROOMS = 3 * CALIBRATED_THREAD_LIMIT + 1 + MAX_PRIVATE_MEMBERSHIPS_PER_USER;
/** Most rooms userRooms lists: MAX_USER_ROOMS, the top-level rooms, and a room just joined. What a connection's attachment carries. */
export const MAX_LISTED_USER_ROOMS = MAX_USER_ROOMS + MAX_TOP_LEVEL_ROOMS + 1;
// The most rooms one registered user may be a member of, private ones
// included (src/store/limits.ts, MEMBERSHIP_LIMIT_MESSAGE). Rooms are kept as long as
// their history, so without it the reads of a user's own rooms (their
// listing, a purge or rename of them) would grow without bound.
export const MAX_MEMBERSHIPS_PER_USER = 1_000;
// A move re-logs every reaction set of the moved message in one record, so the
// per-message cap bounds that record, its SQL work, and its history response.
export const MAX_REACTION_USERS_PER_MESSAGE = 64;
export const MAX_REACTION_EMOJIS_PER_USER = 16;
export { MAX_EMOJI_BYTES } from "./content/emoji.ts";
export const MAX_CONNECTION_FRAME_RATE = 120;
// The server-wide frame window is one in-memory timestamp per frame.
export const MAX_GLOBAL_FRAMES_PER_MINUTE = 5_000;
// Throttle windows live in connection attachments, one timestamp per event.
export const MAX_TYPE_THROTTLE_PER_MINUTE = 60;
// A block counts against the IP's frame minute all at once.
export const MAX_FRAME_LEASE = 20;
// Every room in a listing carries its members list, so it multiplies the
// listing's reads and response by the thread ceiling (listings past the
// response cap leave members out).
export const MAX_ROOM_LIST_MEMBERS = 200;
// Status changes wait at most this long (coalescing, offline grace), so what
// others see is never more than about a minute behind.
export const MAX_STATUS_DELAY_SECONDS = 60;
// A registered user's `seen` (protocol §4.5.2, when the status others see
// of them last became `offline`) is written at most once in this long: a
// change to `offline` while the stored one is no older than this carries
// that one again, with no write. So reloads, reconnects and `invisible`
// flips cost at most one write (the identity row and the budget row; 4
// rows with the status for `invisible`) per user per 10 minutes, at most
// 144 a day (several tabs closing together are one departure), and `seen`
// is never more than this much earlier than the real change. A change
// after a longer absence, however brief the return, always writes, so a
// return after a week is never missed.
export const SEEN_WRITE_GRANULARITY_MS = 10 * 60_000;
// `status` `idle` changes one connection may make a minute (protocol §4.5
// allows rate limiting `status`); past it, `retry_after` and nothing
// changes. A client sends one when attention starts or ends, so a few a
// minute is plenty; the cap keeps a flipping client from making the object
// re-derive and announce its user's status at frame rate. Counted in memory
// by connection, with no SQL; a repeat of the current value is not a change
// and is not counted.
export const IDLE_CHANGES_PER_CONNECTION_MINUTE = 12;
// A guest-number block is one durable write, spent whether or not the object
// hands its numbers out before it sleeps; this bounds how fast numbers climb.
export const MAX_GUEST_NUMBER_BLOCK = 10_000;
// One message's wake sends a push per subscription of each user it wakes,
// each an outbound request from the one Durable Object invocation.
export const MAX_PUSHES_PER_MESSAGE = 64;
// Mentioned users one message's wake looks up subscriptions for, each one
// bounded index read, before it stops looking for users to wake.
export const MAX_PUSH_CANDIDATES = 32;
// Messages whose wakes may wait `push.delaySeconds` at once, each holding
// its snapshot in memory; past it a wake pushes without waiting. Posts are
// limited server-wide well below this in any `delaySeconds`.
export const MAX_PENDING_WAKES = 256;
// Live text (LiveTextPolicy). The owner's ceilings: 120 seconds of streaming
// for ordinary users and 300 for admins and mods. A finished terminal's
// `output` is one record, which must fit one history response however its
// control characters escape (`\u001b` is six bytes of JSON for one), and
// texts open at once and their readers are in-memory state of the one object.
export const MAX_LIVE_TEXT_SECONDS = 120;
export const MAX_LIVE_TEXT_MODERATOR_SECONDS = 300;
export const MAX_TERMINAL_KEEP_BYTES = 32 * 1024;
export const MAX_LIVE_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_LIVE_TEXTS = 8;
export const MAX_LIVE_READERS_PER_TEXT = 200;
// About 100 KiB each at worst (a kept-text copy and stream buffers): 40 MB,
// beside the 32 MiB of socket queues, in the object's 128 MB.
export const MAX_LIVE_READERS = 400;
export const MAX_LIVE_WRITE_WINDOW_SECONDS = 300;
// Each text a day costs a write and its reads in Durable Object requests.
export const MAX_LIVE_TEXTS_PER_DAY = 500;
export const MAX_SQL_WRITES = DEFAULT_LIMITS.sqlWritesPerDay;
export const MAX_SQL_READS = DEFAULT_LIMITS.sqlReadsPerDay;
export const MAX_DATABASE_HIGH_WATER_BYTES = DEFAULT_LIMITS.databaseHighWaterBytes;
export const MAX_DATABASE_HARD_TARGET_BYTES = DEFAULT_LIMITS.databaseHardTargetBytes;
// Withheld from ordinary maintenance for deferCleanup (8) and the alarm
// that resets it (24), each with headroom over what it measures (2 and 6).
export const MAINTENANCE_CONTROL_RESERVE = 32;
export const BOOTSTRAP_ROW_RESERVATION = 512;
export const MAX_SOCKET_QUEUE_ALLOCATION = 32 * 1024 * 1024;
export const ADMISSION_BUDGET: Readonly<AdmissionBudget> = PLAN.admission;

// Account analytics are a delayed safety signal, not an exact quota meter.
// Keep this policy separate from local application reservations: a refresh can
// only stop this object after Cloudflare reports that the account is nearing a
// shared allowance.
export const ACCOUNT_USAGE_POLICY = Object.freeze({
	refreshEveryEvents: 1_000,
	minimumRefreshIntervalMs: 60_000,
	staleAfterMs: 5 * 60_000,
	initialRetryMs: 60_000,
	maxRetryMs: 15 * 60_000,
	stopRatio: 0.90,
	...PLAN.account,
});

/**
 * The share of a daily ceiling (foreground SQL reads or writes, frames) at
 * which the server degrades: live text, uploads and older history are
 * refused until UTC midnight, so what is left goes to chat (assertNotDegraded).
 */
export const DEGRADE_SHARE = 0.7;
/**
 * The share at which the server counts a ceiling as spent (the exhausted
 * tier): the ledger refuses a reservation that would pass the ceiling, so a
 * share stops short of 1 while work is already refused.
 */
export const EXHAUSTED_SHARE = 0.99;
