import { DurableObject } from "cloudflare:workers";
import { beginUpgrade, finishUpgrade, firstKind, legacyBegin, offerUpgrade, passkeysForRpId, SINCE_KEY, skipUpgrade, type LegacyPort, type StoredUpgrade } from "./legacy-passkeys";
import { AsyncLocalStorage } from "node:async_hooks";
import { emailCode, emailInbox, emailLink, emailLinkToken, emailMessage, emailRemovedNotice, isEmailCode, normalizeEmail, parseEmailLinkToken, validEmailState, type EmailMessage, type EmailPurpose } from "./email";
import { AuthError, AuthTooLargeError, candidateUserIdFor, MEMBER_NAME, UnknownCredentialError, WebAuthnService, type ChallengeRecord, type CredentialRepository } from "./auth";
import type { LobbyRooms } from "./lobby-rooms";
import { isAllowedOrigin, loadConfig, MAX_SERVER_DESCRIPTION_BYTES, pushExpiryDays, pushHostAllowed, validServerDescription, validServerTitle, type RuntimeConfig, type ServerMetadata } from "./config";
import { ACCOUNT_USAGE_POLICY, ADMISSION_BUDGET, PLAN, MAX_REACTION_EMOJIS_PER_USER, IDLE_CHANGES_PER_CONNECTION_MINUTE, MAX_FRAME_LEASE, MAX_LOBBY_ROOMS, MAX_PENDING_WAKES, MAX_PUSH_CANDIDATES, MAX_ROOM_METADATA_TOTAL_LIMIT, MAX_STATUS_DELAY_SECONDS, MAX_TYPE_THROTTLE_PER_MINUTE, PUSH_POLICY, UPLOAD_POLICY, thresholdRecords, DEGRADE_SHARE, EXHAUSTED_SHARE } from "./budget";
import { MAX_LISTING_MEMBERS } from "@apron/archive";
import { type ImportReport, importArchive } from "./history/archive/import";
import { archiveChain, blobStoreOf, buildHistoryChain, D1_TIER, d1Off, HEAD_TIER, HISTORY_CODECS, historyLayout, layoutTiered } from "./history/config";
import { type D1Off, detailLines, statusLines } from "./history/status";
import { hasOutputRef, refsOf, terminalOutputKeys, withTerminalOutputs } from "./content/output-ref";
import { type BackupKind, BackupStore, MAX_IMPORT_BYTES, MAX_IMPORT_RECORDS, importableWarning, writeBackup } from "./history/exports";
import { type HistoryHolder, type HistoryLease, HistorySchedule, isRefusal, refusalMessage } from "./history/schedule";
import type { HistoryChain } from "./history/chain";
import { type ChatRecord, type PublicRecord, asPublic } from "./history/records";
import { keepLast, LiveBuffer, LiveReaders, liveDeadline, liveTextHeaders, terminalOutput, type LiveEnd, type LiveKind } from "./live-text";
import { isStatus, isStatusChoice, OPTIONAL_STATUS_CHOICES, shownStatus, showsMorePresent, statusChoice, type Status, type StatusChoice } from "./presence";
import { AccountUsageMonitor, snapshotBill, snapshotReasons } from "./account-usage";
import { PRICED_LABEL, PRICES, usd } from "./pricing";
import { activeUsersConfigured, activeUsersLine, fetchActiveUsers } from "./active-users";
import { EDGE_STOP_RULE_REF, readEdgeStop, runBudgetGuard, setAttackStop, watchForFlood } from "./budget-guard";
import { attackHoldMs, BURN_POLICY, BurnMeter, burnSummary, type BurnKind } from "./burn";
import { recordMetric } from "./metrics";
import { StallMeter, type AwakeSnapshot } from "./stalls";
import { RefusalMeter } from "./refusals";
import { notifyTrigger, TIER_LABEL, type NoticeChannels, type ServerTier, type TriggerNotice } from "./notify";
import { AUDIO_TYPES, sniffAudio } from "./content/media/audio";
import { IMAGE_TYPES, sniffImage } from "./content/media/image";
import { TEXT_CONTENT_TYPE, TEXT_TYPES, sniffText } from "./content/media/text";
import { emojiIdentity, isEmojiKey, MAX_EMOJI_BYTES, MAX_EMOJI_NAME_CHARS, qualifyEmoji } from "./content/emoji";
import { liveInputLimit, liveResultEmbed, uploadResultEmbed } from "./content/embeds";
import { MAX_USER_EXT_BYTES, NO_NAME, cleanName, clientUserExt, fitName, mergeExt, sameName, userExtFits, withoutRemoteExt, type CleanName } from "./content/user";
import { EMPTY_MESSAGE, limitData, unknownParentRoom, unknownRoom } from "./store-error";
import { ADMIN_USER_ID, BOT_ID_PREFIX, externalUserId, isBotId } from "./user-ids";
import { looksLikeUploadToken, signUploadToken, verifyUploadToken } from "./upload-token";
import { AUTH_SECRET_BYTES, base64UrlDecode, base64UrlEncode, sendWebPush, validP256PublicKey, type VapidKeys } from "./webpush";
import {
	describeOutcome, importWebhookSigningKey, newChallenge, newWebhookId, postWebhook, retryableOutcome, retryDelay, checkVerificationResponse,
	framesAllowed, signWebhookToken, verifyWebhookToken, webhookRoomTag, webhookTokenNamesRoom, MAX_WEBHOOK_TOKEN_ROOMS, WEBHOOK_LIMITS, WEBHOOK_TOKEN_MAX_CHARS, WEBHOOK_TOKEN_PREFIX, WEBHOOK_TOKEN_TTL_MS,
	type WebhookOutcome, type WebhookSigningKey,
} from "./webhook";
import { extractClientIp, hashIpKey, hashIpv6PrefixKey, stripForwardingHeaders } from "./ip";
import {
	apronLink,
	DEFINED_AUTH_SCHEMES,
	errorFromUnknown,
	FrameError,
	isNotification,
	jsonString,
	notificationOnly,
	REQUEST_METHODS,
	objectParam,
	optionalString,
	parseFrame,
	positiveIntParam,
	protocolError,
	protocolReply,
	requiredString,
	retryAfterSeconds,
	utf8Bytes,
	type ProtocolError,
	type RequestFrame,
} from "./protocol";
import {
	MAX_REMOVALS_RESENT,
	MAX_GUEST_LINKS_RESENT,
	MAX_RENAMES_RESENT,
	RETIRED_SWEEP_BATCH,
	openStore,
	type Accounts,
	type Lifecycle,
	type LiveText,
	type Push,
	type Uploads,
	type Webhooks,
	type Store,
	StoreError,
	UPLOAD_SWEEP_BATCH,
	UPLOAD_WRITE_GRACE_MS,
	isPendingHistory,
	type Broadcast,
	type ChangesSince,
	type UserIdChange,
	type TerminalStored,
	type ClaimedPush,
	type EmojiDraft,
	type LiveEntry,
	type MessageSnapshot,
	type PushCandidate,
	type PushSubscriptionRecord,
	type RoomRecord,
	type StatusInputRecord,
	type StoreConfig,
	type OlderReference,
	type OlderReferenceQuery,
	type StoreMutationInput,
	type StoreMutationResult,
	type UnreadPushClaim,
	type StoreHistoryResult,
	type StoredServerMetadata,
	type UploadFinish,
	type UploadWrite,
	type PushFilters,
	type WebhookMode,
	type WebhookRecord,
	type WebhookState,
	webhookAccount,
	webhookStopped,
	REACTIONS_TRIGGER,
	RECORDS_TRIGGER,
	STORAGE_UNAVAILABLE,
} from "./store";
import {
	BOT_INVITER_ROLES,
	LOBBY_ROOMS_DENIED,
	ROOM_CREATOR_ROLES,
	BOT_MODERATOR_ROLES,
	BOT_NAME_PATTERN,
	BOT_NAME_RULE,
	DEFAULT_JOINED_ROOMS,
	EMOJI_ROLES,
	isPrivateRoomId,
	isProtocolId,
	JOINED_WAKE_ROLES,
	MAX_LISTED_USER_ROOMS,
	MAX_MUTE_SECONDS,
	MAX_PASSKEYS_PER_USER,
	MAX_PUSH_URL_BYTES,
	MAX_READ_RECEIPT_MEMBERS,
	MAX_ROLES_PER_USER,
	MAX_ROOM_MUTES_PER_USER,
	MODERATOR_ROLES,
	MUTE_FOREVER,
	muteValue,
	nextRoomMuteEnd,
	PUSH_ID_PATTERN,
	ROLE_PATTERN,
	GUEST_ROLE,
	COMPUTED_ROLES,
	WAITING_TIER,
	ROOM_ID,
	seenStands,
	type StoredCredential,
	type StoredIdentity,
	MESSAGE_WAKE,
	WAKE_SCOPES,
	externalCredentialId,
	externalSubject,
	isExternalCredentialId,
	type EthereumSigner,
	type ExternalKind,
} from "./domain";
import {
	checksumAddress, ensName, ethereumClient, parseAddress, parseChainId, SIWE_TTL_MS, siweMessage, siweSigner, siweStatement, toHex,
	wellFormedSignature,
} from "./ethereum";
import {
	BLUESKY_CALLBACK_PATH, BLUESKY_CLIENT_METADATA_PATH, BLUESKY_FLOW_TTL_MS, BlueskyError, blueskyClient, blueskyClientMetadata, LOOPBACK_CALLBACK_HOST, newDpopKey, parseAccountInput,
	pushAuthorization, redeemAuthorization, resolveAccount, type Fetcher,
} from "./atproto";
import { arity, botIdArg, inviteUses, issuableUserId, oneOf, passkeyNumber, requiredArg, requiredUserId, roomIdArgs, stripMention, userIdArg, usageError, type BotIdArg, type InviteUses, type IssuableUserId, type PasskeyNumber, type RoomIdArg, type UserIdArg } from "./commands/args";
import { noAuditSink, type AuditSink } from "./commands/audit";
import { type AdminCapability, assertAdmin, assertRoles, type CommandIdentity, isAdmin, isOwner, type RoleCapability } from "./commands/capability";
import { commandList, defineCommands, dispatchCommand, helpText, type OfferedCommand } from "./commands/registry";
import { ACCEPT_TOKEN_PREFIX, Federation, WAKE_BODY_BYTES, WAKE_ROUTE, type FederationClient, type FederationHost, type MemberChange } from "./remote/federation";
import { actAsTarget, addressAuthority, isLinkUser, isRemoteForm, linkWebhookUrlError, normalizeAddress, remoteIdError, remoteOf, remoteUserIdCandidates, sameAddress, withoutRemoteName } from "./remote/address";
import {
	authorizationServerMetadata,
	AUTHORIZE_PATH,
	BLUESKY_BEGIN_PATH,
	CREATE_ACCOUNT_PATH,
	ETHEREUM_BEGIN_PATH,
	ETHEREUM_FINISH_PATH,
	NEW_ACCOUNT_TTL_MS,
	parseAuthorizePageRequest,
	clientLabel,
	CODE_TTL_MS,
	isLoopbackHost,
	METADATA_PATH,
	originOfEndpoint,
	PAGE_BEGIN_PATH,
	PAGE_FINISH_PATH,
	pageOriginServes,
	pageUrl,
	parseAuthorizationRequest,
	parsePasskeyPageRequest,
	PASSKEY_PAGE_PATH,
	pkceMatches,
	recognisedClient,
	redirectTarget,
	redirectWith,
	REQUEST_HANDLE_TTL_MS,
	TOKEN_PATH,
	type AuthorizationRequest,
	type PasskeyAction,
	type PasskeyPageRequest,
	type SignInPage,
} from "./oauth";
import { pageHeaders, renderErrorPage, renderSignInPage, type NewAccountView, type SignInPageView } from "./sign-in-page";
import { Deadline } from "./deadline";
import { AccountAdmin, type AccountAdminHost, type AdminRequest } from "./admin/accounts";
import { AUTH_RESET_KEY_PREFIX, BOT_KEY_PREFIX, BOT_TOKEN_KEY_PREFIX, BOT_TOKEN_PREFIX, CREDENTIAL_KEY_PATTERN, DEVICES_KEY_PREFIX, DEVICE_ID_PATTERN, DEVICE_TOKEN_KEY_PREFIX, DEVICE_TOKEN_PREFIX, INVITE_KEY_PREFIX, INVITE_TOKEN_KEY_PREFIX, INVITE_TOKEN_PREFIX, MAX_DEVICE_TOKENS, type TokenMoveReport, TokenStore, inviteSignsIn, storedDevices, type StoredAuthReset, type StoredBot, type StoredBotToken, type StoredDeviceToken, type StoredDevices, type StoredInvitePointer, type StoredInviteToken, bytesToBase64Url, sha256Hex } from "./tokens";
import { ipPrincipal, principalUserId, userPrincipal, type PrincipalKey } from "./principals";

const OBJECT_NAME = "public-demo-v1";
/** Characters of finished terminals' outputs the object keeps in memory (Store.finishLiveText, withOutputs): about 8 MB. */
const TERMINAL_OUTPUT_CACHE_BYTES = 8 * 1024 * 1024;
/** How long the history chain waits after a failed step (runHistory), and cleanup between copies meanwhile; a second otherwise. */
const HISTORY_RETRY_MS = 5 * 60_000;
/** Steps one history cycle takes at most (HistoryChain.cycle): each a copy, a trim or less. */
const HISTORY_CYCLE_STEPS = 24;
/** How long a copy to a tier below fails (or waits for an unbound D1 tier) before the admins are told. */
const HISTORY_STALL_ALERT_MS = 6 * 3_600_000;
/** When the scheduled backup last ran (Store.historyMetaNumber). */
const META_SCHEDULED_BACKUP = "history:export:scheduled";
/**
 * How long a user's avatar (`a/<id>`), whose image never changes under its key, is kept: by browsers a week, so
 * clients show it offline; by the edge (`s-maxage`) a day, so one removed stops being served within a day.
 */
const AVATAR_CACHE_CONTROL = "public, max-age=604800, s-maxage=86400, immutable";
const INTERNAL_IP_HEADER = "X-Apron-Trusted-IP-Key";
/** A connection's IPv6 /48 (hashIpv6PrefixKey), for the email limit it shares; absent for IPv4. */
const INTERNAL_PREFIX_HEADER = "X-Apron-Trusted-Prefix-Key";
/**
 * The paths the entry Worker forwards live text to the object on (§4.8.3):
 * a write's `PUT` and a reader's `GET`. The Worker builds these requests
 * itself; it forwards only `/` and `/ws` from clients, so none reaches them.
 */
const LIVE_WRITE_PATH = "/__live/write/";
const LIVE_READ_PATH = "/__live/read/";
/** The path the entry Worker forwards an owner's webhook call for this server's mirror on (extension `ext:remote`, WAKE_ROUTE). */
const REMOTE_WAKE_PATH = "/__remote/wake/";
/** The webhook headers a call to the wake route carries to the object (Standard Webhooks). */
const WAKE_HEADERS = ["webhook-id", "webhook-timestamp", "webhook-signature", "webhook-challenge"] as const;
/** A live text's `url` path segment: 128 random bits, base64url. */
const LIVE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const ATTACHMENT_VERSION = 1;
/** Key prefix for passkey session records in the object's key-value storage. */
const SESSION_KEY_PREFIX = "session:";
/** Ordered, advisory expiry entries. The session record remains authoritative. */
const SESSION_EXPIRY_PREFIX = "session-expiry:";
/**
 * A session token from a sign-in page's code (protocol §4.10.1, §4.12.4):
 * a bearer token bound to no origin, so it resumes from any
 * client, unlike a token from a ceremony in the client (§4.10).
 */
const SESSION_TOKEN_PREFIX = "apron_session_";
/**
 * The sign-in pages' short-lived records in key-value storage, each under the
 * SHA-256 of its secret: codes, ceremonies on the page, and additions'
 * `request` handles, with an ordered expiry index that sweepSignIn reads.
 */
const SIGN_IN_CODE_KEY_PREFIX = "signin-code:";
const PAGE_CEREMONY_KEY_PREFIX = "signin-ceremony:";
const REQUEST_HANDLE_KEY_PREFIX = "signin-request:";
/** A new passkey that a code from the passkey page holds, under the SHA-256 of its credential ID (pendingCredential). */
const PENDING_CREDENTIAL_KEY_PREFIX = "signin-pending:";
/** A page finish's answer, kept for a retry of it (`pageFinish`). */
const PAGE_FINISHED_KEY_PREFIX = "signin-finished:";
/** `/oauth/authorize`'s other sign-ins: a Sign-In with Ethereum message, under its challenge ID; a Bluesky sign-in, under its `state`; and a new account's name, under its ticket. */
const ETHEREUM_KEY_PREFIX = "signin-eth:";
const BLUESKY_KEY_PREFIX = "signin-bsky:";
const NEW_ACCOUNT_KEY_PREFIX = "signin-new:";
/** An email proposal (StoredEmailProposal), under the SHA-256 of its `state`, or of a random value without one. */
const EMAIL_PROPOSAL_KEY_PREFIX = "signin-email:";
/**
 * How long a pending passkey outlasts its code: a redemption takes the code
 * before it writes the passkey, so the passkey is never unknown in between.
 */
const PENDING_CREDENTIAL_GRACE_MS = 60_000;
const SIGN_IN_EXPIRY_PREFIX = "signin-expiry:";
/**
 * The records sweepSignIn deletes with their expiry entries. An older
 * version's sweep, without `pending`, deletes a pending record's entry but
 * keeps the record: a rollback past it leaves for good every pending record
 * whose entry is still indexed, those of the page's new passkeys since the
 * last sweep (at most hourly, SESSION_SWEEP_INTERVAL_MS, but a quiet server's
 * full alarms may be a day apart). Each is small, and any later version
 * reads one as expired. The same holds for `finished` records (a page
 * finish's sealed answer, kept for a code's lifetime) and `email` ones (a
 * pending proposal's address) past a version without them.
 */
const SIGN_IN_RECORD_KEY = /^signin-(code|ceremony|request|pending|upgrade|finished|eth|bsky|new|email):[0-9a-f]{64}$/;
/**
 * The path the entry Worker forwards the sign-in pages' requests to the
 * object on, with the route after it, and the header that carries the
 * server's origin (the host the request reached).
 */
const SIGN_IN_PATH = "/__signin/";
const SERVER_ORIGIN_HEADER = "X-Apron-Server-Origin";
const SESSION_CLEANUP_BATCH = 16;
/**
 * How often an alarm sweeps expired sessions. Every connection wakes the alarm
 * at its auth deadline, and the probe is KV work charged at its full bound, so
 * it runs at most this often; a resume rejects an expired session on its own.
 */
const SESSION_SWEEP_INTERVAL_MS = 60 * 60_000;
/**
 * An account whose only role is `bot` that neither signs in nor posts for
 * this long is signed out for good (expireBot), by a sweep run on the alarm
 * at most daily (Store.idleBots), when DORMANT_ACCOUNT_DAYS is off
 * (botIdleMs). A bot with another role is never signed out.
 */
const BOT_IDLE_MS = 7 * 24 * 60 * 60_000;

/**
 * How long a bot may go without signing in or posting before it is signed
 * out (BOT_IDLE_MS): as long as an account takes to go dormant
 * (`DORMANT_ACCOUNT_DAYS`), or BOT_IDLE_MS with dormancy off.
 */
export function botIdleMs(dormantAccountDays: number): number {
	return dormantAccountDays > 0 ? dormantAccountDays * 86_400_000 : BOT_IDLE_MS;
}
const BOT_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;
/** A bot's activity is written at most this often (noteBotActive). */
const BOT_ACTIVE_WRITE_MS = 60 * 60_000;
/** The limiter key the idle bot sweep's room leaves are charged to, as an admin's `/kick` is to the admin's IP. */
const BOT_SWEEP_KEY = "bot-sweep";
const MAX_SESSION_TOKEN_CHARS = 256;
/** Longest avatar URL a connection keeps: the media origin and an object key. */
const MAX_AVATAR_CHARS = 512;

type WebSocketConnection = WebSocket & {
	serializeAttachment?: (value: unknown) => void;
	deserializeAttachment?: () => unknown;
};

interface ConnectionAttachment {
	v: 1;
	connId: string;
	ipKey: string;
	/** The address's IPv6 /48, for the sign-in emails it shares (chargeEmailSend); none for IPv4. */
	prefixKey?: string;
	tier: "pending" | "anonymous" | "registered";
	userId?: string;
	name?: CleanName;
	/** The user's avatar (§4.8.7), for current user objects; never in `from`. */
	avatar?: string;
	/**
	 * A registered user's roles (§3.3), read with the identity at sign-in and
	 * kept current by `/role` and `/admin`: for current user objects, and for
	 * the admin and bot checks, which need no storage read.
	 */
	roles?: string[];
	/**
	 * The user's `ext` (§4.13), read with the identity at sign-in and kept
	 * equal across their connections by `me`: for complete user objects,
	 * which then need no storage read. Guests have none.
	 */
	ext?: Record<string, unknown>;
	origin?: string;
	/** The WebSocket URL this connection reached, for instructions that name the server (`/invite-bot`). */
	endpoint?: string;
	/**
	 * The `agent` of the auth request that signed the connection in (§3.2;
	 * clientString, MAX_AGENT_BYTES), and its `scheme`, for `/users online`.
	 */
	agent?: string;
	authScheme?: string;
	/**
	 * The storage key of the credential this connection signed in with (a
	 * passkey session, or a bot, invite or device token), so revoking it
	 * closes the connection (closeRevoked). None for `APRON_ADMIN_TOKEN`.
	 */
	credential?: string;
	challenge?: ChallengeRecord;
	/** The ID of the email proposal this connection made last (§4.11.1): its code works here without `state`. */
	emailProposal?: string;
	/** When the connection was accepted, which a connection that never pings is judged stale from (staleAfter). */
	openedAt?: number;
	/**
	 * Signed in with a webhook call's short-lived token (§4.9.4): until when
	 * it may send, and only WEBHOOK_TOKEN_METHODS in its rooms and
	 * `webhookRooms`. Past it the connection is closed at its next frame.
	 */
	webhookUntil?: number;
	/** With `webhookUntil`: the token's tags of the rooms its call listed in `rooms` (webhookRoomTag), which it may act in too. */
	webhookRooms?: string[];
	authDeadline: number;
	pendingFrames: number;
	pendingBytes: number;
	policyViolations: number[];
	historyInFlight: number;
	frameTimes: number[];
	/** When this connection last sent an application frame (pings aside); absent before its first. */
	lastFrameAt?: number;
	/** The UTC day this connection last counted its user active (`active` read), and last posted (`active` write). */
	activeDay?: string;
	postedDay?: string;
	/** Per-type throttle events from this connection, oldest first (budget.ts). */
	throttles?: Partial<Record<ThrottledType, number[]>>;
	/** When this connection last got a `~private` throttle notice, per type. */
	notices?: Partial<Record<ThrottledType, number>>;
	/** Frames this connection has already reserved and not yet spent, for one UTC day. */
	frameLease?: { day: string; remaining: number };
	/**
	 * The rooms this connection's user has joined (§4.2.2), which it receives
	 * deliveries for. Set at authentication and kept equal across the user's
	 * connections; a registered user's are also stored in the `memberships` table.
	 */
	rooms?: string[];
	/**
	 * Whether a `filter: "joined"` listing has been answered since
	 * authentication. The first one is not throttled: it is how a client
	 * learns its rooms.
	 */
	listedJoined?: boolean;
	/**
	 * In lobby mode, the guest this connection was before it made its
	 * account, whose change into it the connection was told live
	 * (guestLeaves): its listings don't tell it again (resendRenames), as
	 * they do the account's later connections. Cleared by the next sign-in.
	 */
	signedUpFrom?: string;
	/**
	 * The client said nobody is attending this connection (`status` `idle`,
	 * §4.5), so a mention or reply may wake its user by push (§4.9). Cleared
	 * only by `idle: false`. A connection starts attended: it is never set
	 * before sign-in (`status` then gets `denied`), and nothing carries over
	 * from an earlier connection. A connection that never sends `idle` stays
	 * attended for as long as it is open and not stale (§4.5).
	 */
	idle?: boolean;
	/**
	 * Since when nobody has attended this connection, epoch milliseconds:
	 * when `idle` was set, less the seconds it said (at most
	 * HELD_WAKE_SECONDS). Set and cleared with `idle`.
	 */
	idleAt?: number;
	/**
	 * Wakes its user was passed over for while attended (see holdWake),
	 * oldest first, at most MAX_HELD_WAKES: pushed when they go idle if they
	 * came after the user was last attended (releaseHeld).
	 */
	held?: HeldWake[];
	/**
	 * The user's `status` state (§4.5), read at sign-in and kept equal on
	 * all their connections, so deriving their status and telling them of a
	 * mute that ran out need no SQL: the status they chose with `me` (absent
	 * for `online`; a guest's lives only here), until when their unscoped
	 * mute lasts (MUTE_FOREVER for `true`), and when their next timed room
	 * mute runs out (or earlier: the sweep then reads and corrects it).
	 */
	choice?: StatusChoice;
	muteUntil?: number;
	roomMuteNext?: number;
	/**
	 * When the status others see of the user last became `offline` (§4.5.2
	 * `seen`), epoch milliseconds: for a registered user, the one stored,
	 * read at sign-in with their identity row (Store.getIdentity, no read of
	 * its own) and set on all their connections whenever a change to
	 * `offline` stores or carries one (settleSeen); for a guest, the one its
	 * change to `offline` carried. So a listing or a notification that shows
	 * them `offline` while connected (`invisible`) needs no SQL for it, and
	 * their next change to `offline` knows, without a read, whether the
	 * stored one stands (SEEN_WRITE_GRANULARITY_MS). It never runs ahead of
	 * the store; one that lags it (an attachment from code before it, or
	 * none) only makes that change ask the store, which decides from the
	 * one it holds (Store.settleSeen). Absent when none is recorded.
	 */
	seen?: number;
	/**
	 * What the user's status was last announced as (PresenceRecord), kept
	 * equal on all their connections, so a change waiting to be announced
	 * survives hibernation.
	 */
	pres?: PresenceRecord;
	/**
	 * Status changes of users who have no connection left that this
	 * connection still has to be told, once each is due: `[user_id, status
	 * last told, status now, when due, seen]` (OwedStatus). Kept here, with
	 * the connection that needs them, so they survive hibernation; at most
	 * MAX_OWED.
	 */
	owed?: OwedStatus[];
	/**
	 * A push counted up its user's `unread` (Store.claimPushes) since it was
	 * last zeroed: set on all their connections when one is claimed, so
	 * coming back on any zeroes it (clearUnread), and only then costs SQL. A
	 * connection that signs in after is zeroed by the sign-in instead. Kept
	 * in the attachment, so it survives hibernation.
	 */
	unreadOwed?: true;
	/**
	 * What its user's `unread` pushes that are not a message's
	 * (noteUnreadChange) need to remember across hibernation, the same on
	 * all their connections (setUnreadMark): no timer is left once nothing
	 * waits, so memory would forget it.
	 */
	unreadPush?: UnreadPushMark;
	/**
	 * Read cursors (§4.6) this connection sent for rooms its registered user
	 * joined and has not yet written (Store.saveReadCursors): room to
	 * `read_message_id`, at most MAX_ATTACHED_ROOMS. Kept here, so they
	 * survive hibernation, and written once READ_CURSOR_FLUSH_MS has passed
	 * since this connection last wrote (`readsAt`), by its next cursor or the
	 * next alarm, or when it closes (flushReads).
	 */
	reads?: Record<string, string>;
	readsAt?: number;
	/**
	 * The last `server` frame this connection got listed trigger `joined`
	 * in `push.webpush.triggers` (wakesJoined), so a sign-in or role change that changes
	 * it sends a new one (syncServer).
	 */
	wakeJoined?: boolean;
	/**
	 * Where the lobby (`ACCESS=lobby`) holds this connection's user:
	 * `waiting`, a waiting account (identity tier `waiting`) seeing only the
	 * lobby; `welcomed`, a guest an admin or mod welcomed with `/welcome`,
	 * whose next account on this connection is a member. Never stored: a
	 * guest's goes with it. Clients are told with `~private` notices only.
	 */
	lobby?: "waiting" | "welcomed";
	/**
	 * The lobby's rooms that log this guest as in them: each a logged join
	 * that its leave has not yet closed (guestLobbyChange), so that only a
	 * logged join gets a logged leave, once. Absent for none.
	 */
	lobbyLogged?: string[];
	/**
	 * Which `server` frame this connection was last sent (ServerView, as
	 * frameKind names it), when it is not the frame every connection opens
	 * with, so a sign-in or a welcome that changes it sends a new one.
	 */
	sv?: string;
	/**
	 * Set on a connection that an owner opened and signed in on with a token
	 * this server keeps for it (extension `ext:remote`, Federation.ownerSignIn):
	 * the owner's address. The roles swap once it sends its `server` frame
	 * (`ownerReady`): this server is the link's client on it, and each frame
	 * goes to Federation.ownerFrame. It stays `pending`, so it gets nothing
	 * a user's connection gets, and has no sign-in deadline.
	 */
	ownerLink?: string;
	ownerReady?: true;
	closing?: boolean;
}

/**
 * A user's announced `status` (§4.5): `s`, what others who share a room
 * were last told; `a`, when (coalescing); `h`, until when a change a closed
 * connection caused waits (offline grace).
 */
interface PresenceRecord {
	s: Status;
	a: number;
	h?: number;
}

/** A `status` `mute` (§4.5): `true`, `false`, or a positive integer number of seconds; undefined for anything else. */
function muteParam(value: unknown): number | boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	return undefined;
}

/** Whether a `room_id` could name a room: an ID (§2.4) of at most 64 characters. */
function validRoomId(value: unknown): value is string {
	return isProtocolId(value) && value.length <= 64;
}

/** An optional `user_id` param, which must be an ID (§2.4): not empty, with no whitespace or control characters. */
function optionalUserId(params: Record<string, unknown>): string | undefined {
	const value = optionalString(params, "user_id");
	if (value !== undefined && !isProtocolId(value)) throw { name: "invalid_params", message: "user_id must be non-empty, with no whitespace or control characters" } satisfies ProtocolError;
	return value;
}

/** A `status` notification from the server (§4.5): one of the user's mutes, unscoped when `roomId` is null. */
function statusFrame(roomId: string | null, mute: number | boolean): Record<string, unknown> {
	return { method: "status", params: { ...(roomId !== null ? { room_id: roomId } : {}), mute } };
}

/**
 * A pending status change of a user without a connection: `[user_id, status
 * last told, status now, when due]`, and for a change to `offline`, the
 * `seen` it carries (§4.5.2), when their last connection closed.
 */
type OwedStatus = [string, Status, Status, number] | [string, Status, Status, number, number];

/**
 * The stored `seen` (§4.5.2) a user's connections hold: the latest, since
 * they all get each new one (settleSeen) and can only lag the store, never
 * lead it. Undefined when none holds one.
 */
function keptSeen(states: ReadonlyArray<{ state: ConnectionAttachment }>): number | undefined {
	let kept: number | undefined;
	for (const { state } of states) if (state.seen !== undefined && state.seen > (kept ?? 0)) kept = state.seen;
	return kept;
}

/**
 * The `seen` (§4.5.2) that a user's shown status changing to `offline` at
 * `now` carries, given `known`, the one their connections hold, no
 * earlier than the floor (seenWithFloor), and whether the store has to
 * settle it. One no older
 * than SEEN_WRITE_GRANULARITY_MS stands (seenStands): it is carried again,
 * with no SQL, so it is at most that much earlier than the change.
 * Otherwise (none known, older, or after `now`) it is `now`, which the
 * store settles for a registered user (Store.settleSeen: written, unless
 * the one it holds stands after all); a guest's is never stored.
 */
function seenFor(known: number | undefined, registered: boolean, now: number): { seen: number; settle: boolean } {
	if (known !== undefined && seenStands(known, now)) return { seen: known, settle: false };
	return { seen: now, settle: registered };
}

/**
 * A user's shown `status` as a current user object carries it (§4.5.2):
 * with `seen`, in the format of a `log_id`, only when it is `offline` and
 * one is recorded.
 */
function shownFields(status: Status, seen: number | undefined): { status: Status; seen?: string } {
	return status === "offline" && seen !== undefined ? { status, seen: String(seen) } : { status };
}

/**
 * A wake held for an attended user (ConnectionAttachment.held):
 * `[message_id, room_id, wake reasons, when it came (epoch ms)]`.
 */
type HeldWake = [string, string, number, number];

/** Held wakes one connection keeps; the oldest go first. Small, so the attachment stays within its budget. */
const MAX_HELD_WAKES = 8;

/**
 * How far back a held wake may be pushed when its user goes idle: twice the
 * five minutes clients wait without input before they report it.
 */
const HELD_WAKE_SECONDS = 10 * 60;

/**
 * A held wake's reasons for `userId` as its message reads now: `mentions`
 * only while it still mentions them, since an edit may have taken the
 * mention out after it was held (a mention is what gets through a room mute).
 */
function stillMentioned(message: MessageSnapshot, userId: string, reasons: number): number {
	const mentions = Array.isArray(message.body?.mentions) ? message.body.mentions : [];
	return mentions.includes(userId) ? reasons : reasons & ~WAKE_SCOPES.mentions;
}

/** A held wake standing by in a release (PendingWake.others): its message, room, and the user's reasons for it. */
type HeldOther = [messageId: string, roomId: string, reasons: number];

/**
 * A user's pushes for changes of their unread count that are not a
 * message's (§4.9.2, trigger `unread`), coalesced (noteUnreadChange).
 */
interface UnreadPushes {
	/** Until then a change waits: the last push went less than `unreadCoalesceSeconds` before. */
	next: number;
	/** The latest read cursor (§4.6) still to push of each room, the longest waiting first: a room's latest is not skipped. */
	reads: Map<string, string>;
	/** Most rooms `reads` keeps: the whole rounds still claimable today, at most MAX_UNREAD_READS; past it, the oldest goes. */
	cap: number;
	timer?: ReturnType<typeof setTimeout>;
}
/**
 * What a user's `unread` pushes keep on each of their connections
 * (ConnectionAttachment.unreadPush), so it survives hibernation: `next`,
 * until when a change waits; `none`, they were found to hold no live
 * registration with the trigger; `day` and `left`, the store's UTC day the
 * last claim charged and the whole rounds still claimable on it (0: spent).
 */
interface UnreadPushMark {
	next?: number;
	none?: true;
	day?: string;
	left?: number;
}
/** Users whose `unread` pushes wait in memory at once (unreadPushes); past it, the oldest waiting are dropped. */
const MAX_UNREAD_USERS = 4_096;
/** Rooms' read cursors one `unread` push takes at most, one push round each; the rest go after the next wait. */
const UNREAD_READS_PER_PUSH = 4;
/** Rooms' read cursors that wait for a user at most (UnreadPushes.cap). */
const MAX_UNREAD_READS = 32;
/**
 * The `Topic` (RFC 8030 section 5.4) of a push that carries only a count
 * (no `message`, no `read`): the push service keeps one such push per
 * registration while undelivered, the newest, so counts never land out of
 * order. A push with `read` has none: each room's must arrive.
 */
const UNREAD_TOPIC = "unread";

/** A message's wake waiting `pushDelaySeconds` to push: the users still to consider, with their wake reasons. */
interface PendingWake {
	message: MessageSnapshot;
	reasons: Map<string, number>;
	timer?: ReturnType<typeof setTimeout>;
	/**
	 * For held wakes released together as one push (releaseHeld): the older
	 * messages, their rooms and the user's reasons for each, newest first, to
	 * push instead when `message` wakes no one (its room muted, or woken for
	 * already) or is read first. Each keeps its own reasons, so a reply in a
	 * muted room never borrows another message's mention to get through.
	 */
	others?: HeldOther[];
}

/** Pending status changes one connection may hold; more are delivered at once. */
const MAX_OWED = 32;

/** Message types with their own per-user rate (budget.ts). */
/** `activity` counts typing relays and `read` read cursor relays, each its own allowance, so reading never throttles typing. */
type ThrottledType = "activity" | "read" | "room_list";
const THROTTLED_TYPES: readonly ThrottledType[] = ["activity", "read", "room_list"];

/**
 * An event count per key (a user, or a connection) in a rolling minute,
 * kept on the object rather than in connection attachments, so closing and
 * reopening connections does not reset a user's. It is lost when the object
 * hibernates, which takes a quiet object; a burst that keeps it awake stays
 * counted. At most RATE_LIMIT_KEYS keys are tracked; the least recently
 * counted go first.
 */
class MinuteRateLimit {
	private readonly events = new Map<string, number[]>();

	constructor(private readonly limit: number) {}

	/** Seconds until `key` may act again, or undefined when it may now. */
	retry(key: string, now: number): number | undefined {
		const recent = (this.events.get(key) ?? []).filter((at) => at > now - THROTTLE_WINDOW_MS);
		if (recent.length < this.limit) return undefined;
		return Math.max(1, Math.ceil((recent[recent.length - this.limit] + THROTTLE_WINDOW_MS - now) / 1_000));
	}

	/** Counts one event for `key` if the limit allows it; whether it did. */
	take(key: string, now: number): boolean {
		const recent = (this.events.get(key) ?? []).filter((at) => at > now - THROTTLE_WINDOW_MS);
		if (recent.length >= this.limit) return false;
		this.events.delete(key);
		this.events.set(key, [...recent, now]);
		if (this.events.size > RATE_LIMIT_KEYS) this.events.delete(this.events.keys().next().value!);
		return true;
	}

	/** Moves `from`'s events to `to` (a renamed user), so a rename resets no limit. */
	move(from: string, to: string): void {
		const events = this.events.get(from);
		if (!events) return;
		this.events.delete(from);
		this.events.set(to, [...(this.events.get(to) ?? []), ...events].sort((a, b) => a - b));
	}
}

const RATE_LIMIT_KEYS = 10_000;
/** A user's typing indicator in a room, as `typingUntil` keys it. */
function typingKey(userId: string, roomId: string): string {
	return `${userId}\n${roomId}`;
}
const THROTTLE_WINDOW_MS = 60_000;
/**
 * The system identity for notices to one connection only, never logged
 * (Appendix A.1). System identities start with `~`; no user can hold such
 * an id (guest, passkey, bot, and admin-issued ids all start with a letter
 * or digit, and `auth` never honors a requested `user_id`).
 */
const PRIVATE_IDENTITY = { user_id: "~private", name: "System message to you" } as const;
/**
 * The liveness ping clients send every `server.ping` seconds, byte for byte,
 * and its answer (§1). The runtime answers it without waking the object.
 */
const PING_REQUEST = '{"method":"ping"}';
const PING_RESPONSE = '{"method":"pong"}';
/**
 * Joined room IDs a connection attachment may carry: every room the user's
 * listing names (MAX_LISTED_USER_ROOMS), so each is delivered to. Room IDs
 * are log IDs (16 digits at most) or private ones, so that list stays near
 * 8 KB, within ATTACHMENT_SAFETY_BYTES beside the read cursors below.
 */
const MAX_ATTACHED_ROOMS = MAX_LISTED_USER_ROOMS;
/**
 * Unwritten read cursors a connection holds before writing them: past this
 * many rooms read within READ_CURSOR_FLUSH_MS they are written at once, so
 * cursors and rooms together stay within ATTACHMENT_SAFETY_BYTES. A stored
 * attachment is still read with up to MAX_ATTACHED_ROOMS of them, so none
 * held by a connection from before is dropped.
 */
const MAX_ATTACHED_READS = 64;
/** How often one connection writes the read cursors it was sent (flushReads): a reader writes about once a minute, however often their client sends. */
const READ_CURSOR_FLUSH_MS = 60_000;
/** The close reason of a connection that did not sign in within `authTimeoutSeconds`. */
const AUTH_TIMEOUT_REASON = "Authentication timed out";
/** The close reason of a connection whose webhook call's token expired (§4.9.4). */
const WEBHOOK_TOKEN_EXPIRED_REASON = "Webhook token expired; sign in again";
/** At most how many frames a connection's sign-in holds for it (holdDeliveries). */
const MAX_HELD_FRAMES = 256;
/**
 * Sign-up invites (`/invite-code`, protocol Appendix B): one token that creates a
 * new registered user on each use, up to its count. What they look like, the
 * key of the one live invite by the token's SHA-256, and the pointer to it.
 */
const JOIN_TOKEN_PREFIX = "apron_join_";
const JOIN_TOKEN_KEY_PREFIX = "join-token:";
const JOIN_INVITE_KEY = "join-invite";
/** Sign-ups one `/invite-code` may allow, and how long it lasts. */
const MAX_JOIN_USES = 50;
/** Users `/users dormant` and `/users online` list at most, and the most UTF-8 bytes of text each of their notices holds (whole lines). */
const USERS_LIST_MAX = 500;
const USERS_NOTICE_BYTES = 16 * 1024;
/**
 * The most UTF-8 bytes a connection keeps of its auth request's `agent`
 * (`/users online`): bytes, not characters, so that they bound what it adds
 * to the attachment (ATTACHMENT_SAFETY_BYTES).
 */
const MAX_AGENT_BYTES = 128;
/**
 * A string a client chose, as a connection keeps it for `/users online`: one
 * line (control, line separator and bidirectional override characters
 * become spaces), whole code points within `maxBytes` of UTF-8, trimmed;
 * undefined for none.
 */
function clientString(value: unknown, maxBytes: number): string | undefined {
	if (typeof value !== "string") return undefined;
	let text = "";
	let bytes = 0;
	for (const char of value.slice(0, maxBytes).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")) {
		bytes += utf8Bytes(char);
		if (bytes > maxBytes) break;
		text += char;
	}
	return text.trim() || undefined;
}
/**
 * How a connection signed in, as `/users online` says it: a webhook call's
 * token, the kind of token it presented (by its credential's key), or else
 * the scheme that proved it.
 */
function signInLabel(state: ConnectionAttachment): string | undefined {
	if (state.webhookUntil !== undefined) return "webhook token";
	if (state.authScheme !== "token") return state.authScheme;
	switch (state.credential?.split(":")[0]) {
		case "session": return "session token";
		case "bot-token": return "bot token";
		case "invite-token": return "invite token";
		case "device-token": return "device token";
	}
	return state.userId === ADMIN_USER_ID ? "admin token" : "token";
}
/** A client's string as a markdown code span, so no markdown in it renders and no URL in it links: a backtick in it, which would end it, becomes `'`. */
function codeSpan(text: string): string {
	return `\`${text.replaceAll("`", "'")}\``;
}
/** The most UTF-8 bytes of a connection's `Origin` that `/users online` shows: the origin check reads only its scheme and host. */
const MAX_SHOWN_ORIGIN_BYTES = 256;
/** Keeps the `agent` and `scheme` of the auth request that signs a connection in, for `/users online`. */
function setSignInClient(attachment: ConnectionAttachment, params: Record<string, unknown>): void {
	const agent = clientString(params.agent, MAX_AGENT_BYTES);
	if (agent) attachment.agent = agent;
	else delete attachment.agent;
	if (typeof params.scheme === "string" && DEFINED_AUTH_SCHEMES.has(params.scheme)) attachment.authScheme = params.scheme;
	else delete attachment.authScheme;
}
/**
 * Text shown on one line of a markdown notice as written: control, line
 * separator and bidirectional override characters become spaces, and
 * markdown's punctuation (`&` included, so no entity decodes to a newline)
 * is escaped, so a user's name can't start a line, a markdown link or
 * emphasis. A client that links bare URLs still may.
 */
function plainMarkdown(text: string): string {
	return text.replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/[\\`*_[\]<>#~|&]/g, (char) => `\\${char}`);
}

/** Keys one key-value storage `get` takes at most. */
const KV_GET_BATCH = 128;
/** The name of a user who signs up with an invite and asks for none: not "Guest", which names guests. */
const JOIN_DEFAULT_NAME = MEMBER_NAME;
const JOIN_INVITE_TTL_MS = 7 * 86_400_000;
/**
 * The default room's `description` as the server's (§3.1), where neither
 * `/server description` nor `SERVER_DESCRIPTION` sets one: trimmed, and left
 * out, not cut, when empty or past the server description's rules (at most
 * MAX_SERVER_DESCRIPTION_BYTES), since cut CommonMark can end mid-markup.
 */
function roomServerDescription(description: string | undefined): string | undefined {
	const trimmed = description?.trim();
	return trimmed && validServerDescription(trimmed) ? trimmed : undefined;
}

/**
 * What a command's handler gets (src/commands/registry.ts): the
 * connection and request it came on, the room it was sent in, and the
 * runtime; an admin command's handler also gets its AdminCapability.
 */
interface CommandScope {
	readonly socket: WebSocketConnection;
	readonly attachment: ConnectionAttachment;
	readonly request: RequestFrame;
	readonly roomId: string;
	readonly runtime: ApronDemoServer;
}

/** A command that takes no arguments: words after its name are ignored, as they always were. */
function noArgs(): Record<string, never> {
	return {};
}

/** Whether `embeds` is exactly one `upload` embed: what `/avatar`, `/emoji add` and `/server avatar` take. */
function oneUploadEmbed(embeds: unknown): boolean {
	return Array.isArray(embeds) && embeds.length === 1 && !!embeds[0] && typeof embeds[0] === "object" && (embeds[0] as Record<string, unknown>).kind === "upload";
}

/** `/embed-terminal`'s title or `/embed-append`'s opening markdown: the command's text after its first word, newlines and all. */
function liveOpening(text: string): string {
	return text.replace(/^\s*\/\S+[ \t]*(?:\r?\n)?/, "");
}

/** `/invite-device`'s arguments: list the sender's device tokens, mint one (under `id`, or the first free one), or revoke one. */
type DeviceArgs = { action: "list" } | { action: "add"; id?: string } | { action: "remove"; id: string };

function deviceArgs(words: readonly string[], usage: string): DeviceArgs {
	const action = words[1];
	const length = action === "list" ? [2] : action === "add" ? [2, 3] : action === "remove" ? [3] : [];
	if (!length.includes(words.length)) throw usageError(`Usage: ${usage}`);
	if (action === "list") return { action };
	if (action === "add") return words.length === 3 ? { action, id: words[2] } : { action };
	return { action: "remove", id: words[2] };
}

/**
 * `/webhook`'s arguments: show the owner's bot's webhooks, pause, resume or
 * remove them, or add one. `add` takes the url, then optionally its
 * triggers, comma-separated, and its mode, in either order: `push_register`'s
 * `url`, `triggers` and `mode`.
 */
/** `/remote`'s arguments (extension `ext:remote`): its action, and the address or invite the action takes. */
type RemoteArgs =
	| { action: "connect" | "revoke"; argument: string }
	| { action: "invite"; argument?: string }
	| { action: "unshare" | "list" | "accept" };

function remoteArgs(words: readonly string[], usage: string): RemoteArgs {
	const action = words[1];
	if ((action === "invite" || action === "connect" || action === "revoke") && words.length === 3) return { action, argument: words[2] };
	if (action === "invite" && words.length === 2) return { action };
	if ((action === "unshare" || action === "list" || action === "accept") && words.length === 2) return { action };
	throw usageError(`Usage: ${usage}`);
}

type WebhookArgs =
	| { action: "show" | "pause" | "resume" | "remove" }
	| { action: "add"; url: string; triggers?: string[]; mode?: string };

function webhookArgs(words: readonly string[], usage: string): WebhookArgs {
	if (words.length === 1) return { action: "show" };
	if (words.length === 2 && (words[1] === "pause" || words[1] === "resume" || words[1] === "remove")) return { action: words[1] };
	if (words[1] === "add" && words.length >= 3 && words.length <= 5) {
		const args: WebhookArgs = { action: "add", url: words[2] };
		for (const word of words.slice(3)) {
			if ((WEBHOOK_MODES as readonly string[]).includes(word) && args.mode === undefined) args.mode = word;
			else if (args.triggers === undefined) args.triggers = word.split(",").filter((name) => name !== "");
			else throw usageError(`Usage: ${usage}`);
		}
		return args;
	}
	throw usageError(`Usage: ${usage}`);
}

/** `/logins`' arguments: list the sender's sign-ins, or remove the one numbered `remove`. `/passkeys`, deprecated, takes the same but `list`. */
type LoginsArgs = { remove?: PasskeyNumber };

function loginsArgs(words: readonly string[], usage: string, list: boolean): LoginsArgs {
	const args = words.slice(1);
	if (args.length === 0 || (list && args.length === 1 && args[0] === "list")) return {};
	if (args.length !== 2 || args[0] !== "remove") throw usageError(`Usage: ${usage}`);
	return { remove: passkeyNumber(args[1], usageError(`Usage: ${usage}`)) };
}

/** A way `/oauth/authorize` signs in, as ext:auth_external's options and the page's `provider` name it. */
type ExternalWay = "passkey" | "ethereum" | "bluesky";

/** `{provider}` for the page's view where `provider` is one of `ways`; else nothing. */
function wayChosen(ways: ReadonlyArray<{ id: ExternalWay }>, provider: string | null): { provider?: ExternalWay } {
	const found = ways.find((way) => way.id === provider);
	return found ? { provider: found.id } : {};
}

/** `value[key]` where `value` is a plain object; else undefined. */
function objectField(value: unknown, key: string): unknown {
	return value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * A sign-in as `/logins` names it: a passkey by the start of its ID, an
 * Ethereum address checksummed, a Bluesky account by its DID, an email
 * address as it is (normalizeEmail takes none with a backtick). `removed`
 * gives it an article, for "Removed … from your account's sign-ins".
 */
function signInName(credentialId: string, removed = false): string {
	const external = externalSubject(credentialId);
	if (external?.kind === "ethereum") return `${removed ? "the " : ""}Ethereum account \`${checksumAddress(external.subject)}\``;
	if (external?.kind === "bluesky") return `${removed ? "the " : ""}Bluesky account \`${external.subject}\``;
	if (external?.kind === "email") return `${removed ? "the email" : "Email"} address \`${external.subject}\``;
	return `${removed ? "the p" : "P"}asskey \`${credentialId.slice(0, 8)}…\``;
}

/** An external sign-in added to an account, as the account's other connections are told of it. */
const ADDED_SIGN_IN: Record<ExternalKind, string> = { ethereum: "An Ethereum account", bluesky: "A Bluesky account", email: "An email address" };

/** `/emoji`'s arguments: add (with its image attached) or remove the custom emoji `key`, written `:name:`. */
type EmojiArgs = { action: "add" | "remove"; key: string };

function emojiArgs(words: readonly string[], body: Readonly<Record<string, unknown>>, usage: string): EmojiArgs {
	const args = words.slice(1);
	const action = args[0];
	if (args.length !== 2 || (action !== "add" && action !== "remove")) {
		throw usageError(`Usage: ${usage}`);
	}
	const key = args[1];
	if (!isEmojiKey(key) || key.length - 2 > MAX_EMOJI_NAME_CHARS) {
		throw usageError(`Custom emoji are written :name:, with a name of 1 to ${MAX_EMOJI_NAME_CHARS} letters, digits, _, + or -`);
	}
	if (action === "add" && !oneUploadEmbed(body.embeds)) throw usageError(`Attach one image to /emoji add ${key} as an upload embed`);
	return { action, key };
}

/**
 * `/server`'s arguments: show the server's metadata; set its avatar from
 * the one image attached (`upload`) or clear it; or set the title or
 * description to `value`, or clear it (no `value`).
 */
type ServerArgs = { field: "show" } | { field: "avatar"; upload: boolean } | { field: "title" | "description"; value?: string };

function serverArgs(line: string, body: Readonly<Record<string, unknown>>, limits: RuntimeConfig["limits"], usage: string): ServerArgs {
	// The text after the field is taken as typed, line breaks included.
	const [, field = "", rest = ""] = /^\/\S+\s*(\S*)([\s\S]*)$/.exec(line) ?? [];
	const value = rest.trim();
	// A form's word is matched exactly, as a command's name is: `/server Title` is no form.
	const chosen = field;
	const embeds = Array.isArray(body.embeds) ? body.embeds : [];
	if (chosen !== "avatar" && embeds.length) throw usageError("Only /server avatar takes an attachment");
	if (!chosen) return { field: "show" };
	if (chosen === "avatar") {
		if (value) throw usageError(`Usage: ${usage}`);
		if (embeds.length && !oneUploadEmbed(embeds)) throw usageError("Attach one image to /server avatar as an upload embed");
		return { field: "avatar", upload: embeds.length > 0 };
	}
	if (chosen !== "title" && chosen !== "description") throw usageError(`Usage: ${usage}`);
	if (chosen === "title" && !validServerTitle(value, limits)) throw usageError(`Server title must be one line of at most ${limits.maxNameCodePoints} characters`);
	if (chosen === "description" && !validServerDescription(value)) throw usageError(`Server description must be CommonMark of at most ${MAX_SERVER_DESCRIPTION_BYTES} bytes`);
	return value ? { field: chosen, value } : { field: chosen };
}

/** `/history`'s arguments, one form each (historyCommand). */
type HistoryArgs =
	| { action: "status" }
	| { action: "export"; roomIds: RoomIdArg[] }
	| { action: "import"; key: string; dryRun: boolean; users?: "match" | "new"; renumber: boolean; restart: boolean };

/** What may follow `/history import <key>`. */
const HISTORY_IMPORT_FLAGS: readonly string[] = ["dry-run", "match", "new", "renumber", "restart"];

/** `/history`'s arguments; `busy` while an export or import runs, which refuses another before its arguments are read. */
/** `/history import`'s notice: what it added, or would, and what it left out. */
function importNotice(report: ImportReport): string {
	const users = Object.entries(report.users).map(([from, to]) => "matched" in to ? `${from} → ${to.matched}` : `${from} → ${to.placeholder} (unclaimed)`);
	return [
		report.abandoned ? `Abandoned an unfinished import of another archive${report.abandoned.length ? `; these rooms it began stay as far as it got: ${report.abandoned.map((id) => `\`${id}\``).join(", ")}` : ""}.` : "",
		report.resumed ? "Finished the import an earlier run began." : "",
		report.refused ? `**Would be refused:** ${report.refused}.` : "",
		`${report.dryRun ? "Would import" : "Imported"} ${report.records} records into ${report.roomsAdded.length} new rooms${report.roomsAdded.length ? ` (${report.roomsAdded.map((id) => `\`${id}\``).join(", ")})` : ""}.`,
		report.logIdRange ? `Log IDs ${report.logIdRange.first} to ${report.logIdRange.last}.` : "",
		report.roomsSkipped.length ? `Skipped ${report.roomsSkipped.length} rooms that exist here.` : "",
		report.duplicates ? `Skipped ${report.duplicates} records held here already.` : "",
		report.expired ? `Dropped ${report.expired} records older than history here.` : "",
		report.rejected ? `Dropped ${report.rejected} records no client could have sent.` : "",
		report.collisions ? `Left ${report.collisions} messages as they are here: another message holds their ID.` : "",
		Object.keys(report.remapped.logIds).length ? `Moved ${Object.keys(report.remapped.logIds).length} log IDs that other records hold.` : "",
		report.placeholders ? `${report.dryRun ? "Would make" : "Made"} ${report.placeholders} placeholder accounts${report.accounts ? ` (${report.accounts.used} of ${report.accounts.limit} accounts were in use)` : ""}.` : "",
		report.membersJoined ? `Joined ${report.membersJoined} members the rooms' listings name.` : "",
		report.membersSkipped ? `Left out ${report.membersSkipped} listed members: no account here, or past a cap.` : "",
		users.length ? `Users: ${users.join(", ")}.` : "",
	].filter(Boolean).join("\n");
}

function historyArgs(words: readonly string[], usage: string): HistoryArgs {
	const action = words[1];
	if (action === "export" || action === "import") {
		if (action === "export") return { action, roomIds: roomIdArgs(words.slice(2)) };
		const key = words[2];
		const flags = new Set(words.slice(3));
		if (!key || [...flags].some((flag) => !HISTORY_IMPORT_FLAGS.includes(flag)) || (flags.has("match") && flags.has("new"))) throw usageError(`Usage: ${usage}`);
		const users = flags.has("match") ? "match" : flags.has("new") ? "new" : undefined;
		return { action, key, dryRun: flags.has("dry-run"), ...(users ? { users } : {}), renumber: flags.has("renumber"), restart: flags.has("restart") };
	}
	if (action === "status" && words.length === 2) return { action };
	throw usageError(`Usage: ${usage}`);
}
/** Why a guest's post, reaction, join, leave, or room change is denied while guests only read. */
const GUEST_READ_ONLY = "Guests can only read. Sign in or register to post or join rooms";
/** Features an admin can turn off and on with `/toggle`. */
type ToggleFeature = "activity" | "uploads" | "presence" | "addmember" | "livetext" | "lobby";
/** The features `/toggle` turns off and on: every override in `_meta` but the lobby's, which `/lobby` sets. */
type AdminToggle = Exclude<ToggleFeature, "lobby">;

/**
 * Which `server` frame a connection gets (serverAnnouncement): `pre`
 * before it signs in, `restricted` while the lobby holds its user (a guest
 * or a waiting account, `ACCESS=lobby`), `member` otherwise.
 */
type ServerView = "pre" | "restricted" | "member";

/** `/lobby open|close`'s word as the lobby's state to set: true for open, false for close. */
function lobbyState(word: string | undefined): boolean | undefined {
	const lower = word?.toLowerCase();
	return lower === "open" ? true : lower === "close" ? false : undefined;
}

/** `/welcome`'s usage error, when nothing names its target (welcomeTarget). */
const WELCOME_USAGE = "Usage: /welcome <user_id>, or /welcome in reply to their message";

/**
 * `/welcome`'s target from its line, in the order both servers use: the
 * one distinct entry of `body.mentions`, whatever the text; else the
 * typed `user_id` when it is the one word after the command, its leading
 * `@` taken off (trailing spaces are gone with the split); else nothing
 * yet, for the reply's author (welcomeTarget). Several mentions are the
 * usage error.
 */
function welcomeArgs(words: readonly string[], body: Readonly<Record<string, unknown>>): { userId?: UserIdArg } {
	const mentions = Array.isArray(body.mentions) ? [...new Set(body.mentions.filter((entry): entry is string => typeof entry === "string" && entry.length > 0))] : [];
	if (mentions.length === 1) return { userId: mentions[0] as UserIdArg };
	if (mentions.length > 1) throw usageError(WELCOME_USAGE);
	const typed = words.length === 2 ? stripMention(words[1]) : "";
	if (typed) return { userId: typed as UserIdArg };
	return {};
}

/** The refusal of a sign-up where only invite links let people in. */
const INVITE_ONLY = "Server is invite-only. Ask an admin for an invite link";
/** The refusal of a waiting account's sign-in where only invite links let people in (`private`): `/welcome` admits it. */
const WAITING_REFUSED = "Your account is waiting for an admin or mod to welcome you in";
/** The refusal of a bot's sign-in, by its token or a webhook call's, while its owner waits to be let in (ownerWaiting). */
const OWNER_WAITING = "Bots of accounts waiting in the lobby can't sign in until an admin or mod welcomes their owner in";
/** The refusal of a guest or a sign-up while the lobby is closed (`/lobby close`), as the protocol's recipe and the Go server word it. */
const LOBBY_CLOSED = "The Public Lobby is closed. Ask for an invite link.";
/** The refusal of newcomers while a LOBBY_ROOM the store refuses stands (lobbyRefused). */
const LOBBY_UNAVAILABLE = "Public Lobby is unavailable until an admin fixes the server's lobby setting; ask for an invite link";
/** The ipKey of the server's own changes as it unshares a former lobby (unshareLobby): charged to no one. */
const LOBBY_UNSHARE_IP_KEY = "lobby-unshare";
/** The refusal of `/remote invite` in the lobby or one of its threads (ext:remote, `ACCESS=lobby`). */
const LOBBY_NOT_SHARED = "Public Lobby can't be shared with other servers";
/** Who may run `/welcome <user_id>` and `/lobby`: admins and mods. */
const LOBBY_MODERATOR_ROLES = ROOM_CREATOR_ROLES;
/**
 * The registered user `APRON_ADMIN_TOKEN` signs in as (ADMIN_USER_ID, `admin`)
 * is always an admin. Registered users are `<name>_<digits>` or `u_…`, so no
 * registered user can take its id, and it never holds a passkey.
 */
const ADMIN_USER_NAME = cleanName("Admin");
/** `Retry-After` on a 503 that names no delay of its own: a minute. */
const UNAVAILABLE_RETRY_MS = 60_000;
/** Whether a user id is a guest's (`guest_<n>`); no registered user_id may start so. */
function isGuestId(userId: string): boolean {
	return userId.startsWith("guest_");
}
/** The IP key an operator alert is charged to (notifyAdmins): no connection sends it. */
const ALERT_IP_KEY = "alert";
/** Admins one alert mentions and pushes to: as many as one message may wake, which bounds the claim's reservation. */
const MAX_ALERT_ADMINS = PUSH_POLICY?.wakesPerMessage ?? 10;
/**
 * The triggers this server supports for push kind `webhook` (§4.9.2): not
 * `records` (but for ext:remote's links). `reactions` is for webhooks only:
 * a web push carries a message, which cannot say what a reaction changed.
 */
const WEBHOOK_TRIGGERS = ["mentions", "replies", "private", "joined", "reactions"] as const;
/** The triggers of a webhook's `triggers` that are not WAKE_SCOPES: `reactions`, as its bit (REACTIONS_TRIGGER). */
const WEBHOOK_ONLY_TRIGGERS: Readonly<Record<string, number>> = { reactions: REACTIONS_TRIGGER };
/** The triggers a webhook may be registered for (WEBHOOK_TRIGGERS), as a bitmask. */
const WEBHOOK_TRIGGER_MASK = MESSAGE_WAKE | REACTIONS_TRIGGER;
/** Without `triggers`, a webhook's (§4.9.2: `mentions`, `replies`, and `private` for a webhook). */
const DEFAULT_WEBHOOK_TRIGGERS = WAKE_SCOPES.mentions | WAKE_SCOPES.replies | WAKE_SCOPES.private;
/** The modes this server offers for webhook calls (§4.9.4). */
const WEBHOOK_MODES: readonly WebhookMode[] = ["full", "thin"];
/**
 * What a connection signed in with a webhook call's token may send
 * (§4.9.4 `token`; recipes/bot.md step 13): what §4.9.4 lists and no more.
 * Post, react, show typing, read history and leave, in the account's rooms
 * and the rooms the call lists in `rooms` (WEBHOOK_TOKEN_ROOM_METHODS,
 * webhookTokenRefusal); list its rooms and read or set its profile (`me`);
 * and `ping`, and `auth`, refused as on any connection already signed in.
 */
const WEBHOOK_TOKEN_METHODS: ReadonlySet<string> = new Set(["message", "reactions", "activity", "history", "room_leave", "room_list", "me", "ping", "auth"]);
/** Those of WEBHOOK_TOKEN_METHODS that act in a room, which must be one the bot is in or the call listed. */
const WEBHOOK_TOKEN_ROOM_METHODS: ReadonlySet<string> = new Set(["message", "reactions", "activity", "history", "room_leave"]);
/**
 * A link's frames a minute (extension `ext:remote`), in place of the IP's
 * and the connection's limits: one connection carries every remote user's
 * writes. The server-wide frame limits still hold.
 */
const LINK_FRAMES_PER_MINUTE = 600;
/**
 * The `room_list` requests a minute a link may make at least (the recipe's
 * suggestion), past the plan's per-user limit: a mirror lists its link's
 * rooms on each connection. Its `history` pages are the plan's per-user ones.
 */
const LINK_LISTINGS_PER_MINUTE = 10;
/** The `data` of a link's `denied` for a room it can see but has not joined (extension `ext:remote`). */
const NOT_JOINED = { ext: { remote: "not_joined" } };
/** The live threads one link's remote users may make here, so one partner cannot take the server's thread ceiling. */
const MAX_REMOTE_THREADS = 25;
/** Key prefix of the tokens minted for each link (extension `ext:remote`), so `/remote revoke` finds them all. */
const LINK_TOKENS_KEY_PREFIX = "remote-tokens:";
/** Key prefix of an invite of `/remote invite` without an address (extension `ext:remote`), by its token's hash, until its first sign-in binds a link; and the key listing them. */
const LINK_INVITE_KEY_PREFIX = "remote-invite:";
const LINK_INVITES_KEY = "remote-invites";
/** Invites of `/remote invite` without an address kept unused at most. */
const MAX_LINK_INVITES = 16;

/** An invite of `/remote invite` without an address: its room, and the admin who made it. */
interface StoredLinkInvite {
	v: 1;
	room: string;
	by: string;
	at: number;
}
/** The tokens a link keeps: each invite mints one, and the oldest goes past this. */
const MAX_LINK_TOKENS = 16;

/**
 * Who a link's act-as request (extension `ext:remote`) runs as: the remote
 * user's identity, the link's `user_id`, and the remote user's `ext.remote`.
 */
interface ActAs {
	identity: { user_id: string; name?: CleanName; tier: "registered" };
	link: string;
	remote: Record<string, unknown>;
	/** A resend of a request the remote user made already (§1.2): the store answers it, and nothing runs before it (no join). */
	replay?: boolean;
}

/** The protocol a bot's instructions point it at (`/invite-bot`). */
const PROTOCOL_URL = "https://apron.chat/protocol";

/**
 * A bearer session minted by a verified passkey login (protocol §4.10,
 * session resume). Stored under a SHA-256 key so the plaintext token never
 * rests in storage. Kept in key-value storage rather than the SQL store: it is
 * throwaway state with its own expiry and needs no schema migration.
 */
interface StoredSession {
	v: 1;
	userId: string;
	/** The origin of the ceremony in the client (§4.10); none for a bearer session from a sign-in page's code. */
	origin?: string;
	expiresMs: number;
	/**
	 * The account's WebAuthn user handle when the session was issued: once
	 * `/invite-reset` clears it, the session no longer resumes. Sessions
	 * issued before this was stored have none.
	 */
	handle?: string;
}

/**
 * Since when every session carries its account's user handle (#60, deployed
 * 2026-10-30): a session without one is from before, so only an account from
 * before then may resume it, never one created later under a freed user_id.
 */
const SESSION_HANDLES_SINCE = Date.parse("2026-10-31T00:00:00Z");

/**
 * The live sign-up invite (`/invite-code`), stored only under its token's SHA-256:
 * how many sign-ups it has left and when it expires.
 */
interface StoredJoinInvite {
	v: 1;
	remaining: number;
	expiresMs: number;
}

interface SessionExpiryEntry {
	v: 1;
	sessionKey: string;
	expiresMs: number;
}

/** A sign-in record's entry in the expiry index (SIGN_IN_EXPIRY_PREFIX). */
interface SignInExpiryEntry {
	v: 1;
	key: string;
	expiresMs: number;
}

/**
 * A code a sign-in page issued, bound to its page, its action, and the
 * client's request (protocol §4.12.3, §4.10.1):
 * the account it signs in to, or for a new account the passkey to create it
 * with, or for an addition the passkey to add to `userId`.
 */
interface StoredSignInCode extends AuthorizationRequest {
	v: 1;
	page: SignInPage;
	action: PasskeyAction;
	userId: string;
	/** A sign-in's passkey, which must still be on the account when the code is redeemed. */
	credentialId?: string;
	register?: { name: CleanName; userHandle: string; credential: StoredCredential };
	adds?: boolean;
	/**
	 * `/oauth/authorize`'s other sign-ins: the Ethereum address or AT
	 * Protocol DID it verified, which signs in to `userId` (`login`), is
	 * added to it (`adds`), or creates it (`register`, named on the page).
	 */
	external?: ExternalSignIn;
	/** A new account whose name the person chose on the page: the redeeming `auth`'s `name` does not replace it. */
	named?: boolean;
	expiresMs: number;
}

/** An external sign-in the page verified: its kind, the address or DID, and for Ethereum what vouched for it (StoredCredential.signer). */
interface ExternalSignIn {
	kind: ExternalKind;
	subject: string;
	signer?: EthereumSigner;
}

/** What a verified external sign-in does: signs in to `userId` (`login`), or is added to it (`adds`) or creates it (`register`). */
type ExternalOutcome = Pick<StoredSignInCode, "action" | "userId" | "adds"> & { register?: { name: CleanName; userHandle: string } };

/** A pending email proposal (§4.11.1), until it is approved, fails too often, or expires. */
interface StoredEmailProposal {
	v: 1;
	/** The address it was sent to (normalizeEmail). */
	address: string;
	/** SHA-256 of the emailed code, and of the link's secret where there was a link. */
	code: string;
	link?: string;
	/** Failed attempts so far, whichever connections made them. */
	failures: number;
	/** The account it adds the address to, under the user handle it had, which `/invite-reset` clears; without it, it signs in or up. */
	adds?: { userId: string; userHandle: string };
	/** A new account's name, as the proposal asked. */
	name?: CleanName;
	expiresMs: number;
}

/** Where `/oauth/authorize` was opened, for its other sign-ins: the client's request, the page's query, and an addition's account. */
interface StoredAuthorizeContext {
	request: AuthorizationRequest;
	/** The page's query, to open it again where a sign-in comes back without one. */
	query: string;
	addsUserId?: string;
}

/** A Sign-In with Ethereum message, from the page's begin to its finish. */
interface StoredEthereumSignIn extends StoredAuthorizeContext {
	v: 1;
	/** The lowercase address the message names. */
	address: string;
	chainId: number;
	message: string;
	/** The message's nonce, which its signature must carry. */
	nonce: string;
	expiresMs: number;
}

/** A Bluesky sign-in, from the page's begin to the callback: what redeems its code at the account's server. */
interface StoredBlueskySignIn extends StoredAuthorizeContext {
	v: 1;
	did: string;
	handle?: string;
	issuer: string;
	tokenEndpoint: string;
	clientId: string;
	redirectUri: string;
	codeVerifier: string;
	/** This sign-in's DPoP key (a private JWK), used once more at the token endpoint. */
	key: JsonWebKey;
	nonce?: string;
	expiresMs: number;
}

/** An external sign-in that found no account, until the page names the new one (`POST /oauth/create`). */
interface StoredNewAccount extends StoredAuthorizeContext {
	v: 1;
	kind: ExternalKind;
	subject: string;
	signer?: EthereumSigner;
	/** The `user_id` the sign-in's own name makes (externalUserId): its Bluesky handle or ENS name. */
	userId?: string;
	expiresMs: number;
}

/** A ceremony on a sign-in page, from its begin to its finish, with the request it is for. */
interface StoredPageCeremony {
	v: 1;
	page: SignInPage;
	challenge: ChallengeRecord;
	request: AuthorizationRequest;
	/** An addition's account, from its `request` handle. */
	addsUserId?: string;
	/** An upgrade's key: an addition after a sign-in with a passkey for AUTH_PASSKEY_LEGACY_RP_ID (src/legacy-passkeys.ts). */
	upgrade?: string;
	/** `/oauth/authorize`'s new account, named on the page. */
	named?: boolean;
	expiresMs: number;
}

/**
 * A page finish's answer, under its challenge: sent again to the same finish
 * (the same credential, from the same origin), whose answer the page never
 * got. Its passkey is already made, so a second one would only be refused.
 */
interface StoredPageFinished {
	v: 1;
	origin: string;
	/** The answer, sealed under a key from the credential as sent (`sealFinishAnswer`), with a check of that credential. */
	check: string;
	iv: string;
	sealed: string;
	expiresMs: number;
}

/** A new passkey a code holds, until its code (and a grace) expires: not yet an account's, but it may become one. */
interface StoredPendingCredential {
	v: 1;
	expiresMs: number;
}

/** An addition's `request` handle: the account it adds a passkey to, under its user handle then. */
interface StoredRequestHandle {
	v: 1;
	userId: string;
	userHandle?: string;
	expiresMs: number;
}

/** What a passkey sign-in read of its account on the way, through its repository (ApronDemoServer.passkeySignIn). */
interface PasskeySignIn {
	repository: CredentialRepository;
	avatar?: string;
	roles: string[];
	ext?: Record<string, unknown>;
	seen?: number;
	handle?: string;
	/** An addition's: the sign-ins of the account that the new one takes the place of. */
	replaces?: readonly string[];
	/** The account waits in the lobby (Store identity tier `waiting`). */
	waiting?: boolean;
}

interface IdentityShape {
	user_id: string;
	name?: CleanName;
	tier?: "anonymous" | "registered";
}

function randomId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * A page finish's answer, sealed under a key only its credential gives
 * (`StoredPageFinished`): the server never keeps the credential, so its
 * storage alone opens no code or upgrade token in it.
 */
async function sealFinishAnswer(credential: string, answer: Record<string, unknown>): Promise<{ check: string; iv: string; sealed: string }> {
	const key = await finishAnswerKey(credential, "encrypt");
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(answer))));
	return { check: await sha256Hex(`apron:finish-check\u0000${credential}`), iv: bytesToBase64Url(iv), sealed: bytesToBase64Url(sealed) };
}

/** The answer `sealFinishAnswer` sealed, for the same credential; else undefined. */
async function openFinishAnswer(credential: string, stored: { check: string; iv: string; sealed: string }): Promise<Record<string, unknown> | undefined> {
	if (stored.check !== await sha256Hex(`apron:finish-check\u0000${credential}`)) return undefined;
	try {
		const key = await finishAnswerKey(credential, "decrypt");
		const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64UrlBytes(stored.iv) }, key, base64UrlBytes(stored.sealed));
		const answer: unknown = JSON.parse(new TextDecoder().decode(opened));
		return answer && typeof answer === "object" && !Array.isArray(answer) ? answer as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}

async function finishAnswerKey(credential: string, use: "encrypt" | "decrypt"): Promise<CryptoKey> {
	const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`apron:finish-key\u0000${credential}`));
	return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [use]);
}

function base64UrlBytes(text: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0));
}

/** Compares a presented token with a configured one through their digests, so the time taken says nothing of the secret. */
async function sameToken(presented: string, configured: string): Promise<boolean> {
	return await sha256Hex(presented) === await sha256Hex(configured);
}

async function sessionKey(token: string): Promise<string> {
	return SESSION_KEY_PREFIX + await sha256Hex(token);
}

/** Throws `invalid_params` for a device id that is given but not DEVICE_ID_PATTERN. */
function checkDeviceId(id: string | undefined): void {
	if (id !== undefined && !DEVICE_ID_PATTERN.test(id)) {
		throw { name: "invalid_params", message: "Device id must be 1 to 32 letters, digits, _, . or -, starting with a letter or digit" } satisfies ProtocolError;
	}
}

/** A connection's user counted active (markActive): the bucket, the tier, and who (a guest's address key, hashed before it is recorded). */
interface ActiveMark {
	bucket: "read" | "write";
	tier: "registered" | "guest" | "bot";
	who: string;
}

/** A UTC day as utcDay writes it. */
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** The UTC day of an epoch-milliseconds time, `YYYY-MM-DD`. */
function utcDay(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/** An epoch-milliseconds time to the minute, `YYYY-MM-DD HH:MM UTC`. */
function utcMinute(ms: number): string {
	return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Why the server paused (ApronDemoServer.pauseForAttack). */
type AttackTrigger = "flood" | "burn";

const ATTACK_TRIGGER_LABEL: Record<string, string> = {
	flood: "A flood of refused requests",
	burn: "Sustained costly traffic, mostly refused",
};

const ATTACK_CLOSE_REASON = "Server paused: unusual traffic; try later";

/** Marks a live text refusal for the entry Worker to repeat (rememberLiveRefusal). */
function liveRefused(response: Response, kind: LiveRefusal): Response {
	response.headers.set(LIVE_REFUSED_HEADER, kind);
	return response;
}

/** A guest connection this long without an application frame may make room on a full server (evictIdleGuest). */
const GUEST_IDLE_MS = 10 * 60_000;


/** The stored attack pause (Store.attackPause). */
interface AttackPause {
	day: string;
	/** Pauses this UTC day, this one included: each holds twice as long as the one before. */
	count: number;
	until: number;
	trigger: string;
	summary: string;
}

function parseAttackPause(raw: string): AttackPause | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as Partial<AttackPause>;
		if (typeof value.day !== "string" || typeof value.count !== "number" || typeof value.until !== "number" || typeof value.trigger !== "string") return null;
		return { day: value.day, count: value.count, until: value.until, trigger: value.trigger, summary: typeof value.summary === "string" ? value.summary : "" };
	} catch {
		return null;
	}
}

/** Longest connection endpoint an attachment keeps. */
const MAX_ENDPOINT_CHARS = 256;

/** The WebSocket URL a request reached, `ws(s)://host/path` without its query; undefined when too long. */
function endpointOf(request: Request): string | undefined {
	const url = new URL(request.url);
	const endpoint = `${url.protocol === "http:" ? "ws:" : "wss:"}//${url.host}${url.pathname}`;
	return endpoint.length <= MAX_ENDPOINT_CHARS ? endpoint : undefined;
}

/** A guest's generated name, `Guest <n>` of its `guest_<n>`, cut to the name limits. */
function guestName(userId: string, limits: { maxNameCodePoints: number; maxNameBytes: number }): CleanName {
	return cleanName(`Guest ${userId.slice("guest_".length)}`.slice(0, Math.min(limits.maxNameCodePoints, limits.maxNameBytes)));
}

/** "Bot of <owner>", cut to the name limits by whole code points. */
function botName(owner: string, limits: { maxNameCodePoints: number; maxNameBytes: number }): CleanName {
	return fitName(cleanName(`Bot of ${owner}`), limits);
}

/** `text` as a stored name: cleaned, then cut to the name limits. */
function storedName(text: string, limits: { maxNameCodePoints: number; maxNameBytes: number }): CleanName {
	return fitName(cleanName(text), limits);
}

/** Whether the host and port of a remote user's server may end its `user_id` here (extension `ext:remote`). */
function authorityFitsRemote(server: string): boolean {
	return /^[a-z0-9_.+:-]*[a-z0-9]$/.test(addressAuthority(server));
}

function sessionExpiryKey(expiresMs: number, sessionKeyValue: string): string {
	// Date.now() plus the configured lifetime is well below 16 decimal digits;
	// the fixed width keeps lexicographic KV listing ordered by expiry.
	return `${SESSION_EXPIRY_PREFIX}${Math.max(0, Math.trunc(expiresMs)).toString().padStart(16, "0")}:${sessionKeyValue.slice(SESSION_KEY_PREFIX.length)}`;
}

function signInExpiryKey(expiresMs: number, key: string): string {
	return `${SIGN_IN_EXPIRY_PREFIX}${Math.max(0, Math.trunc(expiresMs)).toString().padStart(16, "0")}:${key}`;
}

/** A sign-in page script's answer: JSON, never cached. */
function pageJson(status: number, body: Record<string, unknown>): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

/** What the token endpoint and the metadata send (RFC 6749 §5.1; open to any origin, as `ext:oauth` asks). */
function tokenHeaders(): Headers {
	return new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Pragma": "no-cache", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" });
}

/**
 * A token endpoint error (RFC 6749 §5.2). `invalid_client` for credentials
 * sent with HTTP Basic is a 401 that names the scheme, as §5.2 asks.
 */
function tokenError(status: number, error: string): Response {
	const headers = tokenHeaders();
	if (status === 401) headers.set("WWW-Authenticate", 'Basic realm="token"');
	return new Response(JSON.stringify({ error }), { status, headers });
}

/**
 * The `client_id` a token request's `Authorization` header carries, as a
 * public client sends it with HTTP Basic (RFC 6749 §2.3.1, `ext:oauth`): the
 * form-urlencoded `client_id`, a `:`, and an empty password. Undefined
 * without the header; null for any other scheme, a malformed credential, or
 * a password, since this server's clients have none.
 */
function basicClientId(header: string | null): string | null | undefined {
	if (header === null) return undefined;
	const match = /^basic +([A-Za-z0-9+/]+={0,2}) *$/i.exec(header);
	if (!match) return null;
	let credential: string;
	try {
		credential = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(match[1]!), (char) => char.charCodeAt(0)));
	} catch {
		return null;
	}
	const colon = credential.indexOf(":");
	if (colon <= 0 || colon !== credential.length - 1) return null;
	try {
		return decodeURIComponent(credential.slice(0, colon).replaceAll("+", " ")) || null;
	} catch {
		return null;
	}
}

function nowMs(): number {
	return Date.now();
}

export function asStoreConfig(config: RuntimeConfig): Partial<StoreConfig> {
	const limits = config.limits;
	return {
		retentionMs: limits.historyMaxAgeSeconds * 1_000,
		historyHotRecords: limits.historyHotRecords,
		cleanupThresholdPercent: limits.cleanupThresholdPercent,
		dormantAccountMs: config.dormantAccountDays * 86_400_000,
		deleteDormantMs: config.deleteAfterDormantDays * 86_400_000,
		dedupTtlMs: limits.dedupTtlSeconds * 1_000,
		cleanupIntervalMs: limits.cleanupIntervalSeconds * 1_000,
		cleanupBatch: limits.cleanupBatch,
		maxSnapshotBytes: limits.maxSnapshotBytes,
		maxTextBytes: limits.maxTextBytes,
		maxNameBytes: limits.maxNameBytes,
		maxNameCodePoints: limits.maxNameCodePoints,
		maxEmbeds: limits.maxEmbeds,
		maxThreads: limits.threads,
		maxThreadsPerUser: limits.threadsPerUser,
		roomCreationWindowMs: limits.roomCreationWindowSeconds * 1_000,
		roomMetadataBytes: limits.roomMetadataBytes,
		roomMetadataMinBytes: limits.roomMetadataMinBytes,
		roomMetadataTotalBytes: limits.roomMetadataTotalBytes,
		maxPrivateRooms: limits.privateRooms,
		maxPrivateRoomsPerUser: limits.privateRoomsPerUser,
		maxPrivateMembershipsPerUser: limits.privateMembershipsPerUser,
		reactionUsersPerMessage: limits.reactionUsersPerMessage,
		reactionEmojisPerUser: limits.reactionEmojisPerUser,
		maxHistoryLimit: limits.historyMaxPageSize,
		historyPageSize: limits.historyPageSize,
		maxHistoryResponseBytes: limits.historyMaxResponseBytes,
		historyRequestsPerUserMinute: limits.historyRequestsPerUserMinute,
		historyRequestsPerIpMinute: limits.historyRequestsPerIpMinute,
		historyBurstPerUser: limits.historyBurstPerUser,
		historyBurstPerIp: limits.historyBurstPerIp,
		historyRequestsPerUserDay: limits.historyRequestsPerUserDay,
		historyRequestsPerIpDay: limits.historyRequestsPerIpDay,
		historyRequestsPerDay: limits.historyRequestsPerDay,
		guestHistoryDepth: limits.guestHistoryDepth,
		guestPostsPerMinute: limits.guestPostsPerMinute,
		guestPostsPerDay: limits.guestPostsPerDay,
		registeredPostsPerMinute: limits.registeredPostsPerMinute,
		registeredPostsPerDay: limits.registeredPostsPerDay,
		trustedPostsPerMinute: limits.trustedPostsPerMinute,
		trustedPostsPerDay: limits.trustedPostsPerDay,
		ipPostsPerMinute: limits.ipPostsPerMinute,
		ipPostsPerDay: limits.ipPostsPerDay,
		globalPostsPerMinute: limits.globalPostsPerMinute,
		globalPostsPerDay: limits.globalPostsPerDay,
		registrationsPerIpDay: limits.registrationsPerIpDay,
		registrationsPerDay: limits.registrationsPerDay,
		registeredAccounts: limits.registeredAccounts,
		authAttemptsPerIpMinute: limits.authAttemptsPerIpMinute,
		principalLimitCap: limits.limiterRecords,
		sqlReadsPerDay: limits.sqlReadsPerDay,
		sqlWritesPerDay: limits.sqlWritesPerDay,
		foregroundReadsPerDay: limits.foregroundReadsPerDay,
		foregroundWritesPerDay: limits.foregroundWritesPerDay,
		maintenanceReadsPerDay: limits.maintenanceReadsPerDay,
		maintenanceWritesPerDay: limits.maintenanceWritesPerDay,
		storageHighWaterBytes: limits.databaseHighWaterBytes,
		storageHardTargetBytes: limits.databaseHardTargetBytes,
		storageLowWaterBytes: limits.databaseResumeLowWaterBytes,
		admissionEnabled: config.admission,
		ogMediaHosts: config.ogMediaHosts,
		uploads: config.uploads && UPLOAD_POLICY ? { ...UPLOAD_POLICY, mediaOrigin: config.uploads.mediaOrigin } : null,
		push: config.push && PUSH_POLICY ? { ...PUSH_POLICY, pushExpiryDays: pushExpiryDays(config.dormantAccountDays, PUSH_POLICY) } : null,
		webhooks: !!config.webhook,
		// ext:remote: on with REMOTE_SELF (src/remote/).
		remote: config.remoteSelf !== undefined,
		remoteMirrorMessagesPerMinute: config.remoteMirrorMessages,
		remoteUsersPerServer: config.remoteUsers,
		remoteNewUsersPerMinute: config.remoteNewUsers,
		liveText: config.liveText ? { ...config.liveText.policy, publicOrigin: config.liveText.publicOrigin, enabled: config.liveTextEnabled } : null,
		// A member listing is reused until anything it read is written, and
		// never longer than a status change may wait.
		memberCacheMs: limits.statusCoalesceSeconds * 1_000,
		processedFramesPerDay: limits.processedFramesPerDay,
		framesPerIpMinute: limits.framesPerIpMinute,
		connectionAdmissionsPerIpMinute: limits.connectionAdmissionsPerIpMinute,
		connectionAdmissionsPerDay: limits.connectionAdmissionsPerDay,
	};
}

function trustedIpKey(request: Request, header = INTERNAL_IP_HEADER): string | null {
	const value = request.headers.get(header);
	return value && /^[A-Za-z0-9_-]{22}$/.test(value) ? value : null;
}

function challengeFromAttachment(value: unknown, connectionId: string): ChallengeRecord | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const candidate = value as Partial<ChallengeRecord>;
	const boundedString = (input: unknown, max = 1_024): input is string => typeof input === "string" && input.length > 0 && input.length <= max;
	if (!boundedString(candidate.challengeId) || !/^[A-Za-z0-9_-]+$/.test(candidate.challengeId)) return undefined;
	if (!boundedString(candidate.challenge) || !/^[A-Za-z0-9_-]+$/.test(candidate.challenge)) return undefined;
	if (candidate.action !== "register" && candidate.action !== "login") return undefined;
	if (!boundedString(candidate.origin) || !boundedString(candidate.rpId)) return undefined;
	if (!Number.isSafeInteger(candidate.expiresAt)) return undefined;
	if (candidate.connectionId !== undefined && (!boundedString(candidate.connectionId) || candidate.connectionId !== connectionId)) return undefined;
	for (const key of ["identityUserId", "userId", "userHandle", "userName"] as const) {
		if (key === "identityUserId" && candidate[key] === null) continue;
		if (candidate[key] !== undefined && !boundedString(candidate[key])) return undefined;
	}
	if (candidate.adds !== undefined && candidate.adds !== true) return undefined;
	return candidate as ChallengeRecord;
}

function connectionAttachment(socket: WebSocketConnection): ConnectionAttachment | null {
	try {
		const value = socket.deserializeAttachment?.();
		if (!value || typeof value !== "object") return null;
		const attachment = value as Partial<ConnectionAttachment>;
		if (attachment.v !== ATTACHMENT_VERSION || typeof attachment.connId !== "string" || typeof attachment.ipKey !== "string") return null;
		const challenge = challengeFromAttachment(attachment.challenge, attachment.connId);
		return {
			v: 1,
			connId: attachment.connId,
			ipKey: attachment.ipKey,
			...(typeof attachment.prefixKey === "string" ? { prefixKey: attachment.prefixKey } : {}),
			tier: attachment.tier === "anonymous" || attachment.tier === "registered" ? attachment.tier : "pending",
			...(typeof attachment.userId === "string" ? { userId: attachment.userId } : {}),
			...(typeof attachment.name === "string" ? { name: attachment.name } : {}),
			...(typeof attachment.avatar === "string" && attachment.avatar.length <= MAX_AVATAR_CHARS ? { avatar: attachment.avatar } : {}),
			...(Array.isArray(attachment.roles) ? {
				roles: attachment.roles.filter((role): role is string => typeof role === "string" && ROLE_PATTERN.test(role)).slice(0, MAX_ROLES_PER_USER),
			} : {}),
			...(isObject(attachment.ext) && userExtFits(attachment.ext) ? { ext: attachment.ext } : {}),
			...(typeof attachment.origin === "string" ? { origin: attachment.origin } : {}),
			...(typeof attachment.endpoint === "string" && attachment.endpoint.length <= MAX_ENDPOINT_CHARS ? { endpoint: attachment.endpoint } : {}),
			...(typeof attachment.agent === "string" && attachment.agent.length <= MAX_AGENT_BYTES ? { agent: attachment.agent } : {}),
			...(typeof attachment.authScheme === "string" && DEFINED_AUTH_SCHEMES.has(attachment.authScheme) ? { authScheme: attachment.authScheme } : {}),
			...(typeof attachment.credential === "string" && CREDENTIAL_KEY_PATTERN.test(attachment.credential) ? { credential: attachment.credential } : {}),
			...(challenge ? { challenge } : {}),
			...(typeof attachment.emailProposal === "string" && /^[0-9a-f]{64}$/.test(attachment.emailProposal) ? { emailProposal: attachment.emailProposal } : {}),
			...(Number.isSafeInteger(attachment.webhookUntil) ? { webhookUntil: attachment.webhookUntil } : {}),
			...(Array.isArray(attachment.webhookRooms) ? {
				webhookRooms: attachment.webhookRooms.filter((tag): tag is string => typeof tag === "string" && /^[A-Za-z0-9_-]{8}$/.test(tag)).slice(0, WEBHOOK_LIMITS.messagesPerCall),
			} : {}),
			...(Array.isArray(attachment.rooms) ? {
				rooms: attachment.rooms.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64).slice(0, MAX_ATTACHED_ROOMS),
			} : {}),
			...(attachment.listedJoined ? { listedJoined: true } : {}),
			...(typeof attachment.signedUpFrom === "string" && isGuestId(attachment.signedUpFrom) && attachment.signedUpFrom.length <= 64 ? { signedUpFrom: attachment.signedUpFrom } : {}),
			...(attachment.idle === true ? { idle: true } : {}),
			...(attachment.idle === true && Number.isSafeInteger(attachment.idleAt) && (attachment.idleAt as number) > 0 ? { idleAt: attachment.idleAt } : {}),
			...heldState(attachment),
			...(isStatusChoice(attachment.choice) && attachment.choice !== "online" ? { choice: attachment.choice } : {}),
			...(Number.isSafeInteger(attachment.muteUntil) && (attachment.muteUntil as number) > 0 ? { muteUntil: attachment.muteUntil } : {}),
			...(Number.isSafeInteger(attachment.roomMuteNext) && (attachment.roomMuteNext as number) > 0 ? { roomMuteNext: attachment.roomMuteNext } : {}),
			...(Number.isSafeInteger(attachment.seen) && (attachment.seen as number) > 0 ? { seen: attachment.seen } : {}),
			...presenceState(attachment),
			...readState(attachment),
			...(Number.isSafeInteger(attachment.openedAt) && (attachment.openedAt as number) > 0 ? { openedAt: attachment.openedAt } : {}),
			...(Number.isSafeInteger(attachment.lastFrameAt) && (attachment.lastFrameAt as number) > 0 ? { lastFrameAt: attachment.lastFrameAt } : {}),
			...(typeof attachment.activeDay === "string" && DAY_PATTERN.test(attachment.activeDay) ? { activeDay: attachment.activeDay } : {}),
			...(typeof attachment.postedDay === "string" && DAY_PATTERN.test(attachment.postedDay) ? { postedDay: attachment.postedDay } : {}),
			authDeadline: typeof attachment.authDeadline === "number" ? attachment.authDeadline : 0,
			pendingFrames: typeof attachment.pendingFrames === "number" ? attachment.pendingFrames : 0,
			pendingBytes: typeof attachment.pendingBytes === "number" ? attachment.pendingBytes : 0,
			policyViolations: Array.isArray(attachment.policyViolations) ? attachment.policyViolations.filter((value): value is number => typeof value === "number").slice(-120) : [],
			historyInFlight: typeof attachment.historyInFlight === "number" ? attachment.historyInFlight : 0,
			frameTimes: Array.isArray(attachment.frameTimes) ? attachment.frameTimes.slice(-120) : [],
			...throttleState(attachment),
			...(attachment.wakeJoined === true ? { wakeJoined: true } : {}),
			...(attachment.lobby === "waiting" || attachment.lobby === "welcomed" ? { lobby: attachment.lobby } : {}),
			...(Array.isArray(attachment.lobbyLogged) && attachment.lobbyLogged.length ? {
				lobbyLogged: attachment.lobbyLogged.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64).slice(0, MAX_LOBBY_ROOMS),
			} : {}),
			...(typeof attachment.sv === "string" && attachment.sv.length <= 16 ? { sv: attachment.sv } : {}),
			...(typeof attachment.ownerLink === "string" && attachment.ownerLink.length <= 256 ? { ownerLink: attachment.ownerLink, ...(attachment.ownerReady === true ? { ownerReady: true as const } : {}) } : {}),
			...(attachment.unreadOwed === true ? { unreadOwed: true } : {}),
			...(unreadPushMark(attachment.unreadPush) ?? {}),
			...(attachment.closing ? { closing: true } : {}),
		};
	} catch {
		return null;
	}
}

/** The unwritten read cursors of a stored attachment (`reads`, `readsAt`), type-checked and bounded. */
function readState(attachment: Partial<ConnectionAttachment>): Pick<ConnectionAttachment, "reads" | "readsAt"> {
	const out: Pick<ConnectionAttachment, "reads" | "readsAt"> = {};
	if (Number.isSafeInteger(attachment.readsAt) && (attachment.readsAt as number) > 0) out.readsAt = attachment.readsAt;
	if (isObject(attachment.reads)) {
		const reads = Object.entries(attachment.reads).filter((entry): entry is [string, string] =>
			entry[0].length > 0 && entry[0].length <= 64 && typeof entry[1] === "string" && /^\d{1,16}$/.test(entry[1])).slice(0, MAX_ATTACHED_ROOMS);
		if (reads.length) out.reads = Object.fromEntries(reads);
	}
	return out;
}

/** The held wakes of a stored attachment, type-checked and bounded. */
function heldState(attachment: Partial<ConnectionAttachment>): Pick<ConnectionAttachment, "held"> {
	if (!Array.isArray(attachment.held)) return {};
	const held = attachment.held.filter((entry): entry is HeldWake => Array.isArray(entry) && entry.length === 4 &&
		typeof entry[0] === "string" && entry[0].length > 0 && entry[0].length <= 64 && typeof entry[1] === "string" && entry[1].length > 0 && entry[1].length <= 64 &&
		Number.isSafeInteger(entry[2]) && Number.isSafeInteger(entry[3])).slice(-MAX_HELD_WAKES);
	return held.length ? { held: held.map((entry) => [...entry] as HeldWake) } : {};
}

/** The presence fields of a stored attachment (`pres`, `owed`), type-checked and bounded. */
function presenceState(attachment: Partial<ConnectionAttachment>): Pick<ConnectionAttachment, "pres" | "owed"> {
	const out: Pick<ConnectionAttachment, "pres" | "owed"> = {};
	const pres = attachment.pres;
	if (pres && typeof pres === "object" && isStatus(pres.s) && Number.isSafeInteger(pres.a)) {
		out.pres = { s: pres.s, a: pres.a, ...(Number.isSafeInteger(pres.h) ? { h: pres.h } : {}) };
	}
	if (Array.isArray(attachment.owed)) {
		// An entry whose `seen` is malformed keeps the rest: the change it owes
		// still goes out, as one without `seen`.
		const owed: OwedStatus[] = [];
		for (const entry of attachment.owed as unknown[]) {
			if (owed.length >= MAX_OWED) break;
			if (!Array.isArray(entry) || entry.length < 4) continue;
			const [userId, told, status, due, seen] = entry as unknown[];
			if (typeof userId !== "string" || userId.length === 0 || userId.length > 128 || !isStatus(told) || !isStatus(status) || !Number.isSafeInteger(due)) continue;
			owed.push(Number.isSafeInteger(seen) && (seen as number) > 0 ? [userId, told, status, due as number, seen as number] : [userId, told, status, due as number]);
		}
		if (owed.length) out.owed = owed;
	}
	return out;
}

/**
 * What a registered user's sign-in keeps on their connection: their stored
 * `status` state (Store.statusInputs) and their `seen`, from the identity
 * row the sign-in reads anyway (Store.getIdentity); and how many pushes
 * with an `unread` the instance had claimed when it read them (afterSignIn).
 */
type SignInStatus = StatusInputRecord & { seen?: number; unreadClaims?: number };

/** Keeps a user's stored `status` state and `seen` (SignInStatus) on one of their connections. */
function applyStatusInputs(state: ConnectionAttachment, stored: SignInStatus): void {
	if (stored.choice !== "online") state.choice = stored.choice;
	else delete state.choice;
	if (stored.muteUntil !== undefined) state.muteUntil = stored.muteUntil;
	else delete state.muteUntil;
	const next = nextRoomMuteEnd(stored.roomMutes).next;
	if (next !== undefined) state.roomMuteNext = next;
	else delete state.roomMuteNext;
	if (stored.seen !== undefined) state.seen = stored.seen;
	else delete state.seen;
}

/** The throttle fields of a stored attachment, bounded and type-checked. */
function throttleState(attachment: Partial<ConnectionAttachment>): Pick<ConnectionAttachment, "throttles" | "notices" | "frameLease"> {
	const out: Pick<ConnectionAttachment, "throttles" | "notices" | "frameLease"> = {};
	const throttles: Partial<Record<ThrottledType, number[]>> = {};
	const notices: Partial<Record<ThrottledType, number>> = {};
	for (const type of THROTTLED_TYPES) {
		const events = attachment.throttles?.[type];
		if (Array.isArray(events)) throttles[type] = events.filter((value): value is number => typeof value === "number").slice(-MAX_TYPE_THROTTLE_PER_MINUTE);
		const notice = attachment.notices?.[type];
		if (typeof notice === "number") notices[type] = notice;
	}
	if (Object.keys(throttles).length) out.throttles = throttles;
	if (Object.keys(notices).length) out.notices = notices;
	const lease = attachment.frameLease;
	if (lease && typeof lease.day === "string" && Number.isSafeInteger(lease.remaining) && lease.remaining > 0) {
		out.frameLease = { day: lease.day, remaining: Math.min(lease.remaining, MAX_FRAME_LEASE) };
	}
	return out;
}

/** The most bytes a connection attachment may serialize to: below the runtime's own limit, with room to spare. */
const ATTACHMENT_SAFETY_BYTES = 12_000;
/** The close reason of a connection whose state outgrew its attachment (writeAttachment). */
const ATTACHMENT_OVERFLOW_REASON = "Connection state too large; reconnect";

/**
 * Stores a connection's state on its socket, and returns whether it did. A
 * state too large to store (ATTACHMENT_SAFETY_BYTES) is not stored: the
 * connection is closed instead, with 1011, so its client reconnects and
 * recovers, while the attachment keeps its last state, which fit, for the
 * close's own handling (webSocketClose, noteClosedSockets).
 *
 * The `closing` mark is always stored, whatever the budget: a closing
 * connection's state only ever gains that mark and a violation's time, which
 * the runtime's own limit (16 KiB) has room for over the budget, and the
 * mark is what tells every later event its close was handled. Were it lost,
 * the next event would handle the close again, and again.
 *
 * It never throws. A throw here would abort whatever loop was storing it,
 * over the user's or a room's other connections, halfway; inside a
 * mutation (runMutation) it would even read as an uncertain commit and
 * close every connection on the server. One connection's state is that
 * connection's problem alone.
 */
/** An attachment's `unreadPush` as written (setUnreadMark), or undefined where it holds none or something else. */
function unreadPushMark(value: unknown): { unreadPush: UnreadPushMark } | undefined {
	if (!value || typeof value !== "object") return undefined;
	const held = value as Record<string, unknown>;
	const mark: UnreadPushMark = {
		...(Number.isSafeInteger(held.next) ? { next: held.next as number } : {}),
		...(held.none === true ? { none: true as const } : {}),
		...(typeof held.day === "string" && DAY_PATTERN.test(held.day) && Number.isSafeInteger(held.left) ? { day: held.day, left: held.left as number } : {}),
	};
	return Object.keys(mark).length ? { unreadPush: mark } : undefined;
}

function writeAttachment(socket: WebSocketConnection, attachment: ConnectionAttachment): boolean {
	const bytes = utf8Bytes(JSON.stringify(attachment));
	if (bytes <= ATTACHMENT_SAFETY_BYTES || attachment.closing) {
		try {
			socket.serializeAttachment?.(attachment);
			return true;
		} catch (error) {
			if (bytes <= ATTACHMENT_SAFETY_BYTES) throw error;
			// Past even the runtime's limit: the close below is all that is left.
		}
	}
	console.warn(JSON.stringify({ event: "attachment_overflow", bytes }));
	try { socket.close(1011, ATTACHMENT_OVERFLOW_REASON); } catch { /* already closed */ }
	return false;
}

/** Seconds as said in a notice: whole minutes as minutes, else seconds. */
function spokenSeconds(seconds: number): string {
	if (seconds % 60 !== 0) return `${seconds} seconds`;
	const minutes = seconds / 60;
	return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

function openSocket(socket: WebSocketConnection): boolean {
	return socket.readyState === 1;
}

/** What falls due on a connection by itself, with no frame from it: see connectionDeadlines. */
type ConnectionDue = "auth" | "challenge" | "reads" | "webhook";

/**
 * When each piece of a connection's own state falls due, from its attachment
 * alone: a pending connection's sign-in deadline, its passkey challenge's
 * expiry, when its unwritten read cursors are written (flushReads), and when
 * the webhook call's token it signed in with expires (§4.9.4: closed then,
 * though it only pings, which never wakes the object). The
 * one list that schedules the alarm (rescheduleAlarm) and that the alarm
 * works through (runConnectionDeadlines), so no deadline can be acted on
 * but never scheduled, or scheduled but never acted on. A closing
 * connection has none.
 */
function connectionDeadlines(attachment: ConnectionAttachment): Array<[ConnectionDue, number]> {
	if (attachment.closing) return [];
	const due: Array<[ConnectionDue, number]> = [];
	if (attachment.tier === "pending" && attachment.ownerLink === undefined) due.push(["auth", attachment.authDeadline]);
	if (attachment.challenge) due.push(["challenge", attachment.challenge.expiresAt]);
	if (attachment.reads) due.push(["reads", (attachment.readsAt ?? 0) + READ_CURSOR_FLUSH_MS]);
	if (attachment.webhookUntil !== undefined) due.push(["webhook", attachment.webhookUntil]);
	return due;
}

/**
 * The fields a sign-in sets (ApronDemoServer.becomeRegistered): who the
 * connection now is, its rooms and credential, and the read cursors it
 * wrote for the user before.
 */
const SIGN_IN_FIELDS = ["tier", "userId", "name", "avatar", "roles", "ext", "rooms", "listedJoined", "signedUpFrom", "credential", "agent", "authScheme", "reads", "readsAt", "webhookUntil", "webhookRooms", "lobby"] as const satisfies ReadonlyArray<keyof ConnectionAttachment>;

/**
 * Writes the fields `owned` of a copy of a connection's attachment read
 * before an await (an async ceremony: a passkey's verification, a session
 * renewal) onto the attachment as it is now, and makes the copy match it.
 * Everything else comes from the attachment as stored, which other events
 * kept current meanwhile (frame counters and leases, presence, mutes, held
 * wakes, the time of the last frame, the closing mark), so no field the
 * ceremony did not set can be rolled back to what it was when it began.
 */
function writeSessionAttachment(socket: WebSocketConnection, attachment: ConnectionAttachment, owned: ReadonlyArray<keyof ConnectionAttachment> = SIGN_IN_FIELDS): void {
	const current = connectionAttachment(socket);
	if (!current) {
		writeAttachment(socket, attachment);
		return;
	}
	const merged = current as unknown as Record<string, unknown>;
	const copy = attachment as unknown as Record<string, unknown>;
	for (const key of owned) {
		if (copy[key] !== undefined) merged[key] = copy[key];
		else delete merged[key];
	}
	writeAttachment(socket, current);
	for (const key of Object.keys(copy)) if (!(key in merged)) delete copy[key];
	Object.assign(copy, merged);
}

/**
 * A refusal whose `retry_after` is at least this long does not lift by
 * itself in a moment: the user is told why in a `~private` notice and asked
 * to report it, and it is logged and counted as a trip (noteTrip). Shorter
 * ones are ordinary rate limits that clients wait out.
 */
const LONG_THROTTLE_SECONDS = 300;
/** How often an instance checks the database's size against the storage alert, and records it from a full alarm (ApronDemoServer.checkDatabaseSize). */
const DATABASE_SIZE_METRIC_MS = 60 * 60 * 1_000;
/** The share of the database high-water mark past which the admins are told (maybeAlertStorage). */
const STORAGE_ALERT_SHARE = 0.5;
/** The share under which that alert is armed again, so a size hovering at the line tells once. */
const STORAGE_REARM_SHARE = 0.4;
/** The share of roomMetadataTotalBytes under which the room notes alert is armed again (maybeAlertRoomNotes). */
const ROOM_NOTES_REARM_SHARE = 0.75;
/** A connection is told of one trigger at most this often (noteTrip). */
const TRIP_NOTICE_MS = 60 * 60 * 1000;

/** What a long refusal means for the person who met it, by `data.reason`. */
const TRIP_EXPLANATIONS: Record<string, string> = {
	degraded: "The server is busy today, so live text, uploads and older history are off until the daily reset. Chat still works.",
	operation_paused: "This action used more storage than the server expected, so it is paused for everyone for an hour while the admins look into it.",
	frame_budget: "The server has handled as many messages and requests as it allows in a day.",
	daily_budget: "The server has used its storage budget for the day.",
};

/** A refusal's name for logs, metrics and `/status`: its `data.reason`, else its message as a short slug. */
function tripTrigger(error: ProtocolError): string {
	const reason = error.data?.reason;
	if (typeof reason === "string" && /^[a-z_]{1,48}$/.test(reason)) return reason;
	return error.message.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "limit";
}

/** The `~private` notice for a long refusal: what happened, until when, and how to report it. */
function tripNotice(error: ProtocolError, trigger: string, retrySeconds: number, now: number): string {
	const until = new Date(now + retrySeconds * 1_000);
	const when = retrySeconds >= 86_400 ? "until tomorrow" : `until about ${until.toISOString().slice(11, 16)} UTC`;
	const explanation = TRIP_EXPLANATIONS[trigger] ?? "You reached a limit that does not reset right away.";
	return `**${error.message}.** ${explanation} This lasts ${when}.\n\nIf this looks wrong, please report it to an admin with the code \`${trigger}\` and the time ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC.`;
}

/** A connection closed to make room for a sign-in (ApronDemoServer.makeRoomFor): when it opened and was last heard. */
type EvictedConnection = { opened: number; heard: number; quiet: boolean };

/**
 * The `~private` notice to a connection whose sign-in closed others of the
 * account's (ApronDemoServer.makeRoomFor): how many were open, which closed,
 * and how to report it. A time on another UTC day than now carries its date.
 */
function evictionNotice(open: number, limit: number, evicted: EvictedConnection[], now: number): string {
	const day = new Date(now).toISOString().slice(0, 10);
	const at = (ms: number) => {
		const iso = new Date(ms).toISOString();
		return iso.slice(0, 10) === day ? iso.slice(11, 16) : iso.slice(0, 16).replace("T", " ");
	};
	const list = (times: string[]) => times.length <= 2 ? times.join(" and ") : `${times.slice(0, -1).join(", ")} and ${times[times.length - 1]}`;
	const opened = list(evicted.map(({ opened }) => at(opened)));
	const quiet = evicted.every(({ quiet }) => quiet);
	let headline: string;
	let which: string;
	if (evicted.length === 1) {
		const [one] = evicted;
		headline = quiet ? "Signed out a connection that stopped answering." : "Signed out your oldest connection.";
		which = quiet ? `one not heard from since ${at(one.heard)} UTC (opened ${opened} UTC) was` : `the oldest (opened ${opened} UTC) was`;
	} else {
		const oldest = evicted.every(({ quiet }) => !quiet);
		headline = quiet ? `Signed out ${evicted.length} connections that stopped answering.` : oldest ? `Signed out your ${evicted.length} oldest connections.` : `Signed out ${evicted.length} of your connections.`;
		which = quiet ? `${evicted.length} not heard from lately (opened ${opened} UTC) were` : oldest ? `the ${evicted.length} oldest (opened ${opened} UTC) were` : `those that stopped answering, then the oldest (opened ${opened} UTC), were`;
	}
	return `**${headline}** This account had ${open} connections open, more than the ${limit} this server allows at once, so ${which} closed to make room for this one.\n\nIf this doesn't sound right then it could be a bug, please report it to the server admin with the time ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC.`;
}

/**
 * Who the event running now acts for (Store.actor): a frame, close or
 * request runs inside `ACTOR.run`, so an overrun in its storage work is
 * logged with its user and address (Store.noteOverrun). The server's own
 * work (alarms, presence sweeps, admin notices)
 * runs outside it and has none. Read when asked, so a frame that signs in
 * is held to the user it signed in as.
 */
const ACTOR = new AsyncLocalStorage<() => readonly PrincipalKey[]>();

/** The principals a connection's events act for: its address, and its user once it has one. */
function connectionActor(socket: WebSocketConnection, fallback: ConnectionAttachment): () => readonly PrincipalKey[] {
	return () => attachmentPrincipals(connectionAttachment(socket) ?? fallback);
}

function attachmentPrincipals(attachment: Pick<ConnectionAttachment, "ipKey" | "userId">): PrincipalKey[] {
	return [ipPrincipal(attachment.ipKey), ...(attachment.userId ? [userPrincipal(attachment.userId)] : [])];
}

/**
 * What people are told of an internal error, by its cause where the store
 * names one (Store.assertAccounting), so a connection status probe alone
 * says why the server refuses.
 */
function internalErrorMessage(reason: unknown): string {
	if (reason === STORAGE_UNAVAILABLE) return "Server storage is unavailable; try again shortly";
	return "Server temporarily unavailable";
}

function errorToProtocol(error: unknown): ProtocolError {
	if (error instanceof AuthTooLargeError) return { name: "too_large", message: error.message };
	if (error instanceof AuthError) {
		return { name: "denied", message: error.message };
	}
	if (error instanceof StoreError) {
		if (error.code === "internal_error") return { name: "internal_error", message: internalErrorMessage(error.data?.reason) };
		return {
			name: error.code,
			message: error.message,
			...(error.unknown ? { unknown: true as const } : {}),
			...(error.retryAfterMs !== undefined
				? { data: { ...error.data, retry_after: retryAfterSeconds(error.retryAfterMs) } }
				: error.data ? { data: error.data } : {}),
		};
	}
	return errorFromUnknown(error);
}

function isUpgrade(request: Request): boolean {
	return request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

function originAllowed(config: RuntimeConfig, request: Request): boolean {
	const origin = request.headers.get("Origin");
	return isAllowedOrigin(config, origin);
}

function responseError(status: number, message: string, retryAfter?: number): Response {
	const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	if (retryAfter !== undefined) headers.set("retry-after", String(Math.max(1, Math.ceil(retryAfter / 1_000))));
	return remembered(new Response(JSON.stringify({ error: message }), { status, headers }), message);
}

/** The message of each refusal responseError and liveAnswer made, for the refusal metric (ApronDemoServer.fetch). */
const REFUSAL_MESSAGES = new WeakMap<Response, string>();

function remembered(response: Response, message: string): Response {
	REFUSAL_MESSAGES.set(response, message);
	return response;
}

function asDecimalId(value: unknown, field: string, allowZero = true): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !/^\d+$/.test(value)) throw { name: "invalid_params", message: `${field} must be a decimal string` } satisfies ProtocolError;
	const number = Number(value);
	if (!Number.isSafeInteger(number) || (!allowZero && number === 0)) throw { name: "invalid_params", message: `${field} is outside the supported range` } satisfies ProtocolError;
	return String(number);
}

/**
 * The refusal of a passkey ceremony or session in the client (protocol
 * §4.10) to a connection whose origin is not one of AUTH_PASSKEY_RP_ORIGINS. It quotes
 * the origin, or says the connection sent none, as a native app does, so a
 * client can tell the two apart. `page`: the passkey page is the way in
 * (protocol §4.10.1).
 */
function passkeyOriginRefusal(origin: string | null, page = false): ProtocolError {
	const refused = origin === null ? "This connection sends no Origin" : `Origin ${quotedOrigin(origin)} is not configured for passkeys`;
	const remedy = page ? "use a code from the passkey page in external.url" : origin === null ? "passkeys need a configured origin" : undefined;
	return { name: "denied", message: remedy ? `${refused}; ${remedy}` : refused };
}

/** A connection's Origin as a refusal quotes it, bounded as other echoed values are. */
function quotedOrigin(origin: string): string {
	return JSON.stringify(origin.slice(0, 200));
}

function passkeyCredentialParam(params: Record<string, unknown>, action: "register" | "login"): Record<string, unknown> {
	const credential = objectParam(params, "credential");
	if (!credential) throw { name: "invalid_params", message: "credential is required" } satisfies ProtocolError;
	const requiredCredentialString = (value: unknown, name: string): string => {
		if (typeof value !== "string" || value.length === 0) throw { name: "invalid_params", message: `credential.${name} must be a non-empty string` } satisfies ProtocolError;
		return value;
	};
	const id = requiredCredentialString(credential.id, "id");
	const rawId = requiredCredentialString(credential.rawId, "rawId");
	if (!/^[A-Za-z0-9_-]{1,1024}$/.test(id) || rawId !== id) throw { name: "invalid_params", message: "credential.id must be unpadded base64url" } satisfies ProtocolError;
	if (credential.type !== "public-key") throw { name: "invalid_params", message: "credential.type must be public-key" } satisfies ProtocolError;
	const response = objectParam(credential, "response");
	if (!response) throw { name: "invalid_params", message: "credential.response is required" } satisfies ProtocolError;
	requiredCredentialString(response.clientDataJSON, "response.clientDataJSON");
	if (action === "register") requiredCredentialString(response.attestationObject, "response.attestationObject");
	else {
		requiredCredentialString(response.authenticatorData, "response.authenticatorData");
		requiredCredentialString(response.signature, "response.signature");
		if (response.userHandle !== undefined) requiredCredentialString(response.userHandle, "response.userHandle");
	}
	// Required in WebAuthn JSON, but some password managers (1Password in Chrome
	// on macOS) leave it out or send null. Verification never reads it, and a
	// registration's `credProps` is optional anyway, so none counts as `{}`.
	if (credential.clientExtensionResults === undefined || credential.clientExtensionResults === null) return { ...credential, clientExtensionResults: {} };
	objectParam(credential, "clientExtensionResults");
	return credential;
}

/** The wire identity (section 3.3), as a recorded object; the internal quota tier stays private. */
function publicIdentity(attachment: ConnectionAttachment): { user_id: string; name?: CleanName } | null {
	const facts = attachmentFacts(attachment);
	return facts && userObject(facts, "recorded");
}

/**
 * How much of a user a user object carries (§3.3.1): `recorded`, the user
 * as a record keeps them (`user_id` and `name`, such as a message's
 * `from`); `current`, the user now (`avatar` too, §4.8.7, and a
 * registered user's `roles`, `[]` when none, §3.3.4), as `new` and
 * notifications carry them; `complete`, every profile field this server
 * publishes (`ext` too, §4.13), as `you` in results, room `users` and a
 * webhook call's `users` carry them.
 */
type UserDetail = "recorded" | "current" | "complete";

/** What is known of a user, from a connection or an identity row: `roles` only for a registered user (the lobby's computed ones: factsOf). */
interface UserFacts {
	user_id: string;
	name?: CleanName;
	avatar?: string;
	roles?: readonly string[];
	ext?: Record<string, unknown>;
}

/** A user object at a detail level (UserDetail), the one place that decides what each level carries. */
function userObject(facts: UserFacts, detail: UserDetail): PublicUser {
	const user: PublicUser = { user_id: facts.user_id, ...(facts.name ? { name: facts.name } : {}) };
	if (detail === "recorded") return user;
	if (facts.avatar) user.avatar = facts.avatar;
	if (facts.roles) user.roles = [...facts.roles];
	if (detail === "complete" && facts.ext && Object.keys(facts.ext).length) user.ext = facts.ext;
	return user;
}

/** A connection's user as UserFacts, from its attachment; null before it signs in. */
function attachmentFacts(attachment: ConnectionAttachment): UserFacts | null {
	const identity = identityOf(attachment);
	if (!identity) return null;
	return {
		user_id: identity.user_id, ...(identity.name ? { name: identity.name } : {}), ...(attachment.avatar ? { avatar: attachment.avatar } : {}),
		...(attachment.tier === "registered" ? { roles: attachment.roles ?? [] } : {}), ...(attachment.ext ? { ext: attachment.ext } : {}),
	};
}

/** A stored identity as UserFacts: a registered user, so with `roles`. */
function storedFacts(stored: StoredIdentity): UserFacts {
	return {
		user_id: stored.userId, ...(stored.name ? { name: stored.name } : {}), ...(stored.avatar ? { avatar: stored.avatar } : {}),
		roles: stored.roles, ...(stored.ext ? { ext: stored.ext } : {}),
	};
}

/** Whether a connection's user is registered and has a role (§3.3), from its attachment. */
function hasRole(attachment: ConnectionAttachment, role: string): boolean {
	return attachment.tier === "registered" && (attachment.roles ?? []).includes(role);
}

/**
 * Whether a connection's user may move others' messages (`move_any`), as
 * the store checks it: a moderator role (MODERATOR_ROLES), or for an
 * owner's bot only those it acts on (BOT_MODERATOR_ROLES). They may also
 * add anyone to a thread (assertMayManage).
 */
function mayMoveAny(attachment: ConnectionAttachment): boolean {
	return (isBotId(attachment.userId) ? BOT_MODERATOR_ROLES : MODERATOR_ROLES).some((role) => hasRole(attachment, role));
}

/** Keeps a live avatar on a connection's attachment, or none; the caller writes the attachment. */
function setAvatar(attachment: ConnectionAttachment, avatar: string | undefined): void {
	if (avatar) attachment.avatar = avatar;
	else delete attachment.avatar;
}

/** Keeps a user's `ext` (§4.13) on a connection's attachment, or none; the caller writes the attachment. */
function setExt(attachment: ConnectionAttachment, ext: Record<string, unknown> | undefined): void {
	if (ext && Object.keys(ext).length) attachment.ext = ext;
	else delete attachment.ext;
}

/** A stored record's JSON as an object, or undefined where it isn't one. */
function parseJsonObject(json: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(json);
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function identityOf(attachment: ConnectionAttachment): IdentityShape | null {
	if (!attachment.userId || (attachment.tier !== "anonymous" && attachment.tier !== "registered")) return null;
	return { user_id: attachment.userId, ...(attachment.name ? { name: attachment.name } : {}), tier: attachment.tier };
}

/**
 * A user object as this server sends it (§3.3): `user_id` and `name`, and in
 * current objects `avatar`, `roles`, `ext` (complete objects only) and `status`.
 */
type PublicUser = { user_id: string; name?: CleanName; avatar?: string; roles?: string[]; ext?: Record<string, unknown>; status?: Status | StatusChoice; seen?: string };

/** What a listing read of a registered member's status (Store.roomMembers): the status they chose, and their `seen`. */
type StoredStatus = { choice: StatusChoice; seen?: number };

/**
 * A room in a listing, with `members` when asked for (§4.2.1), and
 * `member_count`, how many joined, whether or not `members` leaves some out.
 */
type ListedRoom = RoomRecord & { members?: Array<{ user_id: string }>; member_count?: number };

/** A `room_list` result (§4.2.1). */
interface ListingResult {
	joined?: ListedRoom[];
	not_joined?: ListedRoom[];
	users?: PublicUser[];
}

/** User objects once each, in `user_id` order. */
function sortedUsers(users: Iterable<PublicUser>): PublicUser[] {
	return [...users].sort((a, b) => a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0);
}

/** `room_update` `left` for one room, with the logged membership that removed the user, if any (§4.2.2). */
function leftUpdate(roomId: string, membership?: Broadcast): Record<string, unknown> {
	return { method: "room_update", params: { left: [{ room_id: roomId }], ...(membership ? { memberships: [membership.params] } : {}) } };
}

/** The frame that delivers a committed record: a membership goes in `room_update` `memberships` (§4.2.3). */
function recordFrame(record: Broadcast): Record<string, unknown> {
	return record.method === "membership"
		? { method: "room_update", params: { memberships: [record.params] } }
		: { method: record.method, params: record.params };
}

/** A `room_update` notification (§4.2.3) with one field. */
function roomUpdate(field: "joined" | "updated" | "left", ...records: unknown[]): Record<string, unknown> {
	return { method: "room_update", params: { [field]: records } };
}

/** Host names that resolve only inside a network, never to a public push service. */
const INTERNAL_HOST_SUFFIXES = ["localhost", "localdomain", "local", "internal", "intranet", "lan", "home.arpa", "corp", "private"];

/**
 * Why a push endpoint is refused, or null when it is taken (§4.9: `https`
 * endpoints that resolve to non-internal addresses). The Worker cannot
 * resolve names before it fetches, so it refuses endpoints that name an
 * address or an internal network outright: IP literals, single-label hosts,
 * and internal suffixes such as `localhost`; and it refuses credentials and
 * ports other than https's own. A public name that resolves to a private
 * address is left to the platform, whose outbound fetch does not reach
 * private networks. Past those checks, the host must be one `PUSH_HOSTS`
 * allows: by default, the browsers' own push services.
 */
function pushEndpointError(value: string, hosts: RuntimeConfig["pushHosts"]): string | null {
	if (utf8Bytes(value) > MAX_PUSH_URL_BYTES) return `url is at most ${MAX_PUSH_URL_BYTES} bytes`;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return "url must be an https URL";
	}
	if (url.protocol !== "https:") return "url must be an https URL";
	if (url.username || url.password || url.port) return "url must not carry credentials or a port";
	// A trailing dot would store one endpoint under a second spelling.
	if (url.hostname.endsWith(".")) return "url must not end its host with a dot";
	const host = url.hostname.toLowerCase();
	// The URL parser has already turned every IPv4 spelling (hex, octal, a
	// bare number) into dotted decimal, and IPv6 into brackets.
	if (host.startsWith("[") || /^[0-9.]+$/.test(host) || !host.includes(".") ||
		INTERNAL_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
		return "url must name a public push service";
	}
	if (!pushHostAllowed(hosts, host)) return "push service not allowed here";
	return null;
}

/**
 * A webhook endpoint (§4.9.4): a public `https` URL with no credentials or
 * port, like a push endpoint (pushEndpointError) but on any public host,
 * since PUSH_HOSTS names push services. Endpoint verification (verifyWebhook)
 * then shows that the URL answers for the account.
 */
function webhookEndpointError(value: string, devUrls: readonly string[] = []): string | null {
	// Local development (WEBHOOK_DEV_URLS): a loopback prefix the deployment lists.
	if (devUrls.length && utf8Bytes(value) <= MAX_PUSH_URL_BYTES) {
		try {
			const href = new URL(value).href;
			if (devUrls.some((prefix) => href.startsWith(prefix))) return null;
		} catch {
			// Not a URL: the checks below say so.
		}
	}
	const problem = pushEndpointError(value, "*");
	return problem === "url must name a public push service" ? "url must name a public host" : problem;
}

/**
 * A webhook's state as the protocol reports it (§4.9.1): as stored, but
 * `paused` while it is stopped after calls given up in a row
 * (webhookStopped), as well as while its bot's owner paused it.
 */
function webhookState(hook: WebhookRecord): WebhookState {
	return webhookStopped(hook) ? "paused" : hook.state;
}

/**
 * Why a webhook's latest verification or delivery failed, where §4.9.1
 * reports it: while `verifying` or `failing`, or `paused` because its
 * calls failed (webhookStopped), never for a pause by its bot's owner.
 */
function webhookReason(hook: WebhookRecord): string | undefined {
	return hook.state === "verifying" || hook.state === "failing" ? hook.reason : undefined;
}

/**
 * A webhook registration as `push_register` answers it (§4.9.1, §4.9.4):
 * its `endpoint_id` and `state` (`verifying`, `on`, `failing`, or `paused`
 * while its bot's owner paused it or while it is stopped after calls given
 * up in a row), with `reason` (webhookReason).
 */
function webhookResult(hook: WebhookRecord): Record<string, unknown> {
	const reason = webhookReason(hook);
	return { endpoint_id: hook.endpointId, state: webhookState(hook), ...(reason ? { reason } : {}) };
}

/** The account a webhook call or verification is for, as `you` (§4.9.4): its user object with `roles`. */
function webhookYou(identity: { userId: string; name: CleanName; roles: string[]; avatar?: string }): { user_id: string; name: CleanName; roles: string[]; avatar?: string } {
	return { user_id: identity.userId, name: identity.name, roles: identity.roles, ...(identity.avatar ? { avatar: identity.avatar } : {}) };
}

/**
 * Whether a webhook is called: `on`, or `failing` from calls given up
 * (`failures`) fewer than WEBHOOK_LIMITS.failingAfter in a row. One failing
 * its verification (no failures counted) is not, nor one paused.
 */
function webhookCallable(hook: WebhookRecord): boolean {
	return hook.state === "on" || (hook.state === "failing" && hook.failures > 0 && hook.failures < WEBHOOK_LIMITS.failingAfter);
}

/**
 * The triggers of a message in `roomId` that a webhook's bot, in `rooms`,
 * may be called for (§4.9.2): none in a private room it has not joined, and
 * `joined` only where it joined the room or the thread's parent.
 * `parentOf`, the room's parent, is asked only where `joined` needs it.
 */
function webhookReasonsSeen(why: number, roomId: string, rooms: ReadonlySet<string>, parentOf: () => string | undefined): number {
	if (isPrivateRoomId(roomId) && !rooms.has(roomId)) return 0;
	if (why & WAKE_SCOPES.joined && !rooms.has(roomId)) {
		const parent = parentOf();
		if (parent === undefined || !rooms.has(parent)) why &= ~WAKE_SCOPES.joined;
	}
	return why;
}

/** The states of a webhook that a call's outcome may change: one paused or being verified keeps its state (callWebhook). */
const WEBHOOK_CALLED_STATES: readonly WebhookState[] = ["on", "failing"];

/** The scope names of a WAKE_SCOPES bitmask, in their order. */
function scopeNames(mask: number): string[] {
	return Object.entries(WAKE_SCOPES).flatMap(([name, bit]) => mask & bit ? [name] : []);
}

/** A webhook's triggers by name, in WEBHOOK_TRIGGERS' order: WAKE_SCOPES' and `reactions`. */
function webhookTriggerNames(mask: number): string[] {
	return [...scopeNames(mask), ...Object.entries(WEBHOOK_ONLY_TRIGGERS).flatMap(([name, bit]) => mask & bit ? [name] : [])];
}

/**
 * A webhook's filters in `/webhook`'s prose, after its triggers: those of
 * `reactions` while it holds that trigger (ext:push_filters), else nothing.
 */
function webhookFiltersText(hook: WebhookRecord): string {
	const reactions = hook.triggers & REACTIONS_TRIGGER ? hook.filters?.reactions : undefined;
	if (!reactions) return "";
	const parts = [
		...(reactions.emojis?.length ? [`only for ${reactions.emojis.join(" ")}`] : []),
		...(reactions.emojis_on_mine?.length ? [`for ${reactions.emojis_on_mine.join(" ")} on its own messages`] : []),
		...(reactions.all_public_rooms ? ["in every public room"] : []),
	];
	return parts.length ? ` (reactions ${parts.join(", ")})` : "";
}

/** Emoji an `ext.push_filters.reactions.emojis` or `emojis_on_mine` lists at most (extension `ext:push_filters`): as many as a reaction set holds. */
const MAX_FILTER_EMOJIS = MAX_REACTION_EMOJIS_PER_USER;

/** One `ext.push_filters` name in an error message: as sent where short and plain, else `…`. */
function filterName(name: string): string {
	return /^[A-Za-z0-9_:.-]{1,64}$/.test(name) ? name : "…";
}

/**
 * A `push_register`'s `ext.push_filters` (extension `ext:push_filters`),
 * undefined when absent: each key a trigger, whose filters apply only while
 * the registration holds it. This server applies, for `webhook` only, the
 * filters of `reactions`: `emojis` and `emojis_on_mine` (each 1 to
 * MAX_FILTER_EMOJIS entries, each as a reaction entry is kept: fully
 * qualified, duplicates that differ only in U+FE0F collapsed, §4.7; an empty
 * list is `invalid_params`) and `all_public_rooms` (a boolean). Any other key, at either level, or any
 * filter for `webpush`, is a filter it does not apply, and the registration
 * fails with `invalid_params`, as the extension asks; past the count,
 * `denied`, and an entry past its size `too_large`, as for `triggers`. A
 * filter of a trigger the registration lacks is refused by registerWebhook,
 * which knows its triggers, an empty `reactions` (`{}`) too, which is
 * returned as such (the store keeps none). Other keys of `ext` are not
 * this extension's, and an `ext` that is not an object is ignored.
 */
export function pushFiltersParam(params: Record<string, unknown>, kind: "webpush" | "webhook"): PushFilters | undefined {
	// An `ext` that is not an object holds no extension's fields: ignored, as other methods' `ext` is (objectField).
	const ext = params.ext;
	if (!isObject(ext)) return undefined;
	const value = ext.push_filters;
	if (value === undefined) return undefined;
	if (!isObject(value)) throw { name: "invalid_params", message: "ext.push_filters must be an object" } satisfies ProtocolError;
	const unapplied = (path: string) => ({ name: "invalid_params", message: `${path} is not a filter that this server applies${kind === "webpush" ? " to webpush" : ""}` }) satisfies ProtocolError;
	const filters: PushFilters = {};
	for (const [trigger, entry] of Object.entries(value)) {
		if (trigger !== "reactions" || kind !== "webhook") throw unapplied(`ext.push_filters.${filterName(trigger)}`);
		if (!isObject(entry)) throw { name: "invalid_params", message: "ext.push_filters.reactions must be an object" } satisfies ProtocolError;
		const reactions: NonNullable<PushFilters["reactions"]> = {};
		for (const [key, filter] of Object.entries(entry)) {
			if (key === "all_public_rooms") {
				if (typeof filter !== "boolean") throw { name: "invalid_params", message: "ext.push_filters.reactions.all_public_rooms must be a boolean" } satisfies ProtocolError;
				if (filter) reactions.all_public_rooms = true;
			} else if (key === "emojis" || key === "emojis_on_mine") {
				const path = `ext.push_filters.reactions.${key}`;
				if (!Array.isArray(filter) || filter.some((emoji) => typeof emoji !== "string" || emoji === "")) {
					throw { name: "invalid_params", message: `${path} must be an array of emoji` } satisfies ProtocolError;
				}
				if (!filter.length) throw { name: "invalid_params", message: `${path} must list at least one emoji` } satisfies ProtocolError;
				if (filter.length > MAX_FILTER_EMOJIS) throw { name: "denied", message: `${path} lists at most ${MAX_FILTER_EMOJIS} emoji` } satisfies ProtocolError;
				const emojis: string[] = [];
				const seen = new Set<string>();
				for (const emoji of filter as string[]) {
					if (utf8Bytes(emoji) > MAX_EMOJI_BYTES) throw { name: "too_large", message: `Emoji in ${path} are at most ${MAX_EMOJI_BYTES} bytes` } satisfies ProtocolError;
					// eslint-disable-next-line no-control-regex
					if (/[\u0000-\u001f\u007f]/.test(emoji)) throw { name: "invalid_params", message: `Emoji in ${path} must not contain control characters` } satisfies ProtocolError;
					const kept = isEmojiKey(emoji) ? emoji : qualifyEmoji(emoji);
					if (seen.has(emojiIdentity(kept))) continue;
					seen.add(emojiIdentity(kept));
					emojis.push(kept);
				}
				reactions[key] = emojis;
			} else {
				throw unapplied(`ext.push_filters.reactions.${filterName(key)}`);
			}
		}
		// Kept even with no filter in it (`{}`), so that registerWebhook refuses it without the trigger, as any other.
		filters.reactions = reactions;
	}
	return filters;
}

/**
 * Whether a reaction change (§4.7), from the user's set `before` to
 * `after`, on a message that is the registration's account's own when
 * `mine`, is one a registration's filters select (extension
 * `ext:push_filters`): one that adds or removes one of `emojis`, or, on its
 * own message, one of `emojis_on_mine`, emoji compared without U+FE0F
 * (§4.7). Without either filter, every change is.
 */
export function reactionChangeSelected(filters: PushFilters | undefined, before: readonly string[], after: readonly string[], mine: boolean): boolean {
	const { emojis, emojis_on_mine: emojisOnMine } = filters?.reactions ?? {};
	if (!emojis && !emojisOnMine) return true;
	const was = new Set(before.map(emojiIdentity));
	const now = new Set(after.map(emojiIdentity));
	const changed = [...[...was].filter((emoji) => !now.has(emoji)), ...[...now].filter((emoji) => !was.has(emoji))];
	const selected = new Set([...(emojis ?? []), ...(mine ? emojisOnMine ?? [] : [])].map(emojiIdentity));
	return changed.some((emoji) => selected.has(emoji));
}

/**
 * Whether a webhook's bot, in `rooms`, may be called for a reaction set in
 * `roomId` (§4.9.2 `reactions`): in a room it joined, or a thread whose
 * parent it joined, as `joined` counts them (webhookReasonsSeen); with the
 * filter `all_public_rooms` (ext:push_filters), in any public room too,
 * while the account still holds the role `bot` (`isBot`, asked only then):
 * the policy registerWebhook checks, checked again where it applies, so an
 * account that lost the role is called as without the filter. A private
 * room only for its members.
 */
function reactionSeen(hook: WebhookRecord, roomId: string, rooms: ReadonlySet<string>, parentOf: () => string | undefined, isBot: () => boolean): boolean {
	if (rooms.has(roomId)) return true;
	if (isPrivateRoomId(roomId)) return false;
	if (hook.filters?.reactions?.all_public_rooms && isBot()) return true;
	const parent = parentOf();
	return parent !== undefined && rooms.has(parent);
}

/**
 * One thing a webhook call carries: a new message and every trigger it may
 * match (§4.9.4 `matches`, `joined` before membership is checked as the call
 * is made), or a change to the account's rooms (§4.2.3).
 */
interface WebhookItem {
	message?: MessageSnapshot;
	reasons?: number;
	/**
	 * A room change's logged membership, the record that called the webhook
	 * (§4.9.4): a full call carries it in `memberships`, and its `log_id` is
	 * within the call's bounds, or is a thin call's `latest_log_id`.
	 */
	membership?: Record<string, unknown> & { log_id: string };
	joined?: unknown[];
	left?: unknown[];
	users?: unknown[];
	/** Any record of a room, for the trigger `records` (a link's webhook, extension `ext:remote`): its room and `log_id`. */
	record?: { room_id: string; log_id: string };
	/**
	 * Another user's new reaction set, for the trigger `reactions` (§4.9.2):
	 * a full call carries it in `reactions`, and the current snapshot of its
	 * message in `messages`, as a record that helps read the call (§4.9.4).
	 * With the set before it, so the call checks the registration's filters
	 * as they are then.
	 */
	reaction?: ReactionChange;
}

/** A reaction set's change (§4.7) as the store committed it: its record, and the user's set before it. */
type ReactionChange = NonNullable<StoreMutationResult["reactions"]>;

/**
 * One webhook's calls in memory: what waits for the next call, whether one
 * is being made, where the last call ended (`since`), and what was left out
 * for a limit since, which the next call's `skipped` counts as calls
 * (webhookSkipped).
 */
interface WebhookQueue {
	items: WebhookItem[];
	running: boolean;
	since?: string;
	/**
	 * Records that matched were not sent since the last call (a limit, a
	 * pause or a failed verification, a call that failed to be made): the
	 * next call leaves `since` out (§4.9.4).
	 */
	gap: boolean;
	/** Calls not made since the last call because a day's call allowance was spent. */
	skipped: number;
	/** Records left out since the last call because WEBHOOK_LIMITS.messagesPerCall already waited. */
	overflow: number;
}

/**
 * A call's `skipped` (§4.9.4: calls left out for a limit since the
 * previous call): those an allowance stopped, and the calls the records
 * left out past WEBHOOK_LIMITS.messagesPerCall would have taken, at most
 * that many records each.
 */
function webhookSkipped(queue: WebhookQueue): number {
	return queue.skipped + Math.ceil(queue.overflow / WEBHOOK_LIMITS.messagesPerCall);
}

/** Whether decimal log ID `a` is after `b` (log IDs are decimal strings, §2.1). */
function laterLogId(a: string, b: string | undefined): boolean {
	return b === undefined || a.length > b.length || (a.length === b.length && a > b);
}

/**
 * The connection a webhook response's frames run on (runWebhookFrames): in
 * memory only, never accepted by the runtime, so no broadcast reaches it;
 * of what it is sent it keeps the error replies (§1.1), as any connection
 * would get them, for the error call (§4.9.4). A notification that fails
 * gets none, here as anywhere.
 */
class WebhookSocket {
	readyState = 1;
	/** The error replies the frames got, in order, until the runner takes them. */
	readonly errors: Record<string, unknown>[] = [];
	private attachment: unknown;
	serializeAttachment(value: unknown): void { this.attachment = structuredClone(value); }
	deserializeAttachment(): unknown { return structuredClone(this.attachment); }
	send(data: string): void {
		if (this.errors.length >= WEBHOOK_LIMITS.errorsPerCall) return;
		let frame: unknown;
		try { frame = JSON.parse(data); } catch { return; }
		if (isObject(frame) && frame.method === undefined && isObject(frame.error)) this.errors.push(frame);
	}
	close(): void { this.readyState = 3; }
}

/** Entries a `push_register` `triggers` may list, known or not. */
const MAX_TRIGGER_ENTRIES = 16;

/**
 * A `push_register`'s `triggers` (§4.9.2) as a WAKE_SCOPES bitmask,
 * undefined when absent. Unknown triggers are ignored, as the protocol
 * asks; an array that is too long, or entries that are not short strings,
 * are refused.
 */
function triggersParam(params: Record<string, unknown>, extra: Readonly<Record<string, number>> = {}): number | undefined {
	const value = params.triggers;
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
		throw { name: "invalid_params", message: "triggers must be an array of trigger names" } satisfies ProtocolError;
	}
	// Past the server's count limit, denied; an entry past its size, too_large (§1.1).
	if (value.length > MAX_TRIGGER_ENTRIES) throw { name: "denied", message: `triggers lists at most ${MAX_TRIGGER_ENTRIES} trigger names` } satisfies ProtocolError;
	if (value.some((entry) => entry.length > 64)) throw { name: "too_large", message: "Trigger names in triggers are at most 64 characters" } satisfies ProtocolError;
	let mask = 0;
	for (const entry of value as string[]) {
		if (Object.hasOwn(WAKE_SCOPES, entry)) mask |= WAKE_SCOPES[entry as keyof typeof WAKE_SCOPES];
		else if (Object.hasOwn(extra, entry)) mask |= extra[entry];
	}
	return mask;
}

/** Longest `body.text` a push carries, in code points; longer text is cut, ending in `…`. */
const PUSH_TEXT_CODE_POINTS = 200;

/** Largest push payload, in bytes of JSON (§4.9), leaving a relay room to wrap it for APNs or FCM. */
const MAX_PUSH_PAYLOAD_BYTES = 2048;

/**
 * What a push carries (§4.9): the envelope `{push_id?, unread?, message}`,
 * with the registration's `push_id` when it has one, its user's `unread`
 * when the claim counted one (Store.claimPushes), and as `message` the
 * message without `log_id`, its text cut to PUSH_TEXT_CODE_POINTS (left
 * out when empty), and without `format`, `embeds`, `ext`, or the server's
 * `prev_*` links. Each fallback drops more
 * of `message` until the whole envelope fits MAX_PUSH_PAYLOAD_BYTES: first
 * `mentions`, then all of `from` but its `user_id` and `name`, then `body`,
 * and last everything but `message_id`, `room_id`, and `from.user_id`.
 */
export function pushPayload(message: MessageSnapshot, pushId?: string, unread?: number): string {
	const body = message.body ?? {};
	// Text a mentioned user saved (ext:editors) is theirs, not the sender's that `from` names: a push sent after such a
	// save, delayed or held, leaves it out.
	const editors = message.ext?.editors;
	const editedByOther = typeof editors === "object" && editors !== null && typeof (editors as Record<string, unknown>).edited_by === "string" && (editors as Record<string, unknown>).edited_by !== message.from.user_id;
	const points = typeof body.text === "string" && !editedByOther ? [...body.text] : [];
	const text = points.length > PUSH_TEXT_CODE_POINTS ? points.slice(0, PUSH_TEXT_CODE_POINTS - 1).join("") + "…" : points.join("");
	const tail = message.reply_to ? { reply_to: message.reply_to } : {};
	const shortFrom = { user_id: message.from.user_id, ...(typeof message.from.name === "string" ? { name: message.from.name } : {}) };
	const textField = text ? { text } : {};
	const envelope = (inner: Record<string, unknown>) => jsonString({ ...(pushId !== undefined ? { push_id: pushId } : {}), ...(unread !== undefined ? { unread } : {}), message: inner });
	const payload = (from: unknown, fields: Record<string, unknown>) =>
		envelope({ message_id: message.message_id, room_id: message.room_id, from, ...tail, ...(Object.keys(fields).length ? { body: fields } : {}) });
	const candidates = [
		...(Array.isArray(body.mentions) ? [payload(message.from, { ...textField, mentions: body.mentions })] : []),
		payload(message.from, textField),
		payload(shortFrom, textField),
		payload(shortFrom, {}),
	];
	const fitting = candidates.find((candidate) => utf8Bytes(candidate) <= MAX_PUSH_PAYLOAD_BYTES);
	if (fitting !== undefined) return fitting;
	// The last resort: only what names the message. Its ids, the `push_id`
	// and `unread` are bounded, so it always fits; the assertion keeps that true.
	const minimal = envelope({ message_id: message.message_id, room_id: message.room_id, from: { user_id: message.from.user_id } });
	if (utf8Bytes(minimal) > MAX_PUSH_PAYLOAD_BYTES) throw new Error("push payload exceeds MAX_PUSH_PAYLOAD_BYTES");
	return minimal;
}

/**
 * What a push carries that only the trigger `unread` selects (§4.9.3): the
 * envelope `{push_id?, unread, read?}`, with no `message`, and `read`, the
 * read cursor, when it is for one moved (§4.6). Its IDs are bounded, so it
 * always fits MAX_PUSH_PAYLOAD_BYTES.
 */
export function unreadPayload(pushId: string | undefined, unread: number, read?: { room_id: string; read_message_id: string }): string {
	return jsonString({ ...(pushId !== undefined ? { push_id: pushId } : {}), unread, ...(read ? { read } : {}) });
}

// Browsers hide failed WebSocket handshake responses. An explicit, read-only
// HTTP probe on the same URL exposes capacity errors without admitting a socket.
function isConnectionStatus(request: Request): boolean {
	return request.method === "GET" && new URL(request.url).searchParams.get("apron_connection_status") === "1" && !isUpgrade(request);
}

/** The admins' channel for a notice from outside the object (notifyTrigger): an RPC to it. */
function adminChannels(env: Env): NoticeChannels {
	return { admins: async (text) => {
		if (!env.DEMO) throw new Error("DEMO binding unavailable");
		await env.DEMO.getByName(OBJECT_NAME).notifyAdmins(text);
	} };
}

/**
 * A full server (every `openConnections` slot taken) asks clients to wait
 * 120 to 300 seconds, spread at random so a crowd's retries do not land
 * together, and marks the answer (FULL_HEADER) so the entry Worker can
 * refuse for it a while without asking the object again.
 */
const FULL_RETRY_MS = { min: 120_000, spread: 180_000 };
const FULL_HEADER = "Apron-Server-Full";
/** How long an isolate refuses by itself after the object said it is full. */
const FULL_MEMORY_MS = 30_000;

function fullRetryMs(random = Math.random): number {
	return FULL_RETRY_MS.min + Math.floor(random() * FULL_RETRY_MS.spread);
}

function serverFull(): Response {
	const response = responseError(429, "Server capacity reached", fullRetryMs());
	response.headers.set(FULL_HEADER, "1");
	return response;
}

/** Until when this isolate refuses connections itself (fetchConnection): the object said it was full. */
let objectFullUntil = 0;

/**
 * The attack pause's 503 carries its end (epoch ms), so each entry isolate
 * refuses by itself until then, at most PAUSE_MEMORY_MS at a time: should
 * the edge stop fail, a flood still costs no object requests.
 */
const PAUSED_HEADER = "Apron-Server-Paused";
const PAUSE_MEMORY_MS = 5 * 60_000;
let objectPausedUntil = 0;

function serverPaused(until: number): Response {
	const response = responseError(503, "Server paused: unusual traffic; try later", until - Date.now());
	response.headers.set(PAUSED_HEADER, String(until));
	return response;
}

/** Forgets that the object was full, for tests. */
export function resetObjectFull(): void {
	objectFullUntil = 0;
	objectPausedUntil = 0;
}

/** Responses the object made, which its own burn meter counted (fetchEntry leaves them out of its samples). */
const OBJECT_RESPONSES = new WeakSet<Response>();

function fromObject(response: Response): Response {
	OBJECT_RESPONSES.add(response);
	return response;
}

/**
 * The root's redirects to CLIENT_URL (rootRedirect), which sampleEntry
 * counts as refused, as it did the 404 they replace: a page, not service,
 * so a flood of them still reads as one.
 */
const ROOT_REDIRECTS = new WeakSet<Response>();

/** This isolate's sampled entry requests not yet reported to the object (sampleEntry). */
let entrySamples = { seen: 0, refused: 0, reportedAt: -Infinity };

/**
 * One request in BURN_POLICY.entrySampleEvery that the Worker answered
 * without the object (a refusal before it, or anything else it serves) is
 * counted for the object's burn meter, scaled back up, and reported over RPC
 * at most once per `entryReportMs` an isolate; a billed request itself, which
 * the sampling keeps rare. A report that fails is dropped.
 */
export function sampleEntry(env: Env, ctx: Pick<ExecutionContext, "waitUntil"> | undefined, response: Response, now = Date.now(), random = Math.random): void {
	if (!ctx || !env.DEMO || OBJECT_RESPONSES.has(response)) return;
	if (random() * BURN_POLICY.entrySampleEvery >= 1) return;
	entrySamples.seen += BURN_POLICY.entrySampleEvery;
	if (response.status >= 400 || ROOT_REDIRECTS.has(response)) entrySamples.refused += BURN_POLICY.entrySampleEvery;
	if (now - entrySamples.reportedAt < BURN_POLICY.entryReportMs) return;
	const { seen, refused } = entrySamples;
	entrySamples = { seen: 0, refused: 0, reportedAt: now };
	const demo = env.DEMO;
	ctx.waitUntil((async () => {
		try { await demo.getByName(OBJECT_NAME).noteEntrySamples(seen, refused); } catch { /* a lost sample only delays a trip */ }
	})());
}

/** Forgets this isolate's unreported samples, for tests. */
export function resetEntrySamples(): void {
	entrySamples = { seen: 0, refused: 0, reportedAt: -Infinity };
}

export async function fetchEntry(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
	// Every request the Worker sees is billed, whatever it answers.
	watchForFlood(env, ctx, Date.now(), Math.random, fetch, () => {
		recordMetric(env.METRICS, "edge_stop", ["flood"]);
		return notifyTrigger({ kind: "edge_stop", exceeded: ["flood"] }, adminChannels(env));
	});
	const response = await fetchConnection(request, env, ctx);
	sampleEntry(env, ctx, response);
	if (!isConnectionStatus(request)) return response;
	const headers = new Headers(response.headers);
	headers.set("Access-Control-Allow-Origin", "*");
	headers.set("Access-Control-Expose-Headers", "Retry-After, Apron-Connection-Status");
	headers.set("Cache-Control", "no-store");
	// Marks the probe's own answers, on the WebSocket URLs, so a client can
	// tell them from an edge's, a proxy's, or the assets' for other paths.
	const { pathname } = new URL(request.url);
	if (pathname === "/" || pathname === "/ws") headers.set("Apron-Connection-Status", "1");
	return new Response(response.body, { status: response.status, headers });
}

/**
 * The types an attachment's write keeps, and so `ext:media` lists: images,
 * audio, and text where the media origin is never sniffed (`textFiles`).
 */
export function attachmentTypes(uploads: Pick<NonNullable<RuntimeConfig["uploads"]>, "textFiles">): readonly string[] {
	return [...IMAGE_TYPES, ...AUDIO_TYPES, ...(uploads.textFiles ? TEXT_TYPES : [])];
}

/**
 * `PUT /w/<token>`: a `write_url` (§4.8.3). The token's signature is checked
 * before the body is read, the Durable Object claims the upload so a URL
 * writes once, and the bytes must be a PNG, JPEG, GIF, or WebP image, or for
 * an attachment (not an avatar or custom emoji) WebM, Ogg, or MP4 audio, or
 * UTF-8 text where the media origin is never sniffed (`textFiles`), kept as
 * Markdown, within the token's size. The object is stored in R2 with the
 * type its bytes show (what is declared as text is only ever text), then
 * the Durable Object finishes the write; one it no longer wants is deleted
 * again.
 */
async function handleUploadWrite(request: Request, env: Env, token: string): Promise<Response> {
	// Any origin may write: the token is the credential, and no cookie is sent.
	const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "PUT, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Expose-Headers": "Retry-After", "Access-Control-Max-Age": "86400" };
	const answer = (status: number, message?: string, retryAfter?: number): Response => {
		const response = message === undefined ? new Response(null, { status }) : responseError(status, message, retryAfter);
		const headers = new Headers(response.headers);
		for (const [name, value] of Object.entries(cors)) headers.set(name, value);
		return new Response(response.body, { status: response.status, headers });
	};
	if (request.method === "OPTIONS") return answer(204);
	if (request.method !== "PUT") return answer(405, "Method not allowed");
	// A token of the wrong shape, or past its expiry, is refused before the
	// configuration is read or its signature checked: the answer a bad
	// signature gets, so the refusal says nothing of why.
	if (!looksLikeUploadToken(token)) return answer(403, "This write_url is not valid or has expired");
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return answer(503, "Configuration unavailable");
	}
	// Uploads and live text sign their write_urls with the same key.
	const signingKey = config.uploads?.signingKey ?? config.liveText?.signingKey;
	if (!signingKey || !env.DEMO) return answer(404, "Not found");
	const grant = await verifyUploadToken(signingKey, token);
	if (!grant) return answer(403, "This write_url is not valid or has expired");
	if (grant.key.startsWith("l/")) return config.liveText ? handleLiveWrite(request, env, grant.key) : answer(404, "Not found");
	const uploads = config.uploads;
	const media = env.MEDIA;
	if (!uploads || !media) return answer(404, "Not found");
	// The write's declared type, where it has one, must be one the server
	// keeps (extension `ext:media`); what is kept is typed from its bytes.
	const attachment = grant.key.startsWith("f/");
	const emoji = grant.key.startsWith("e/");
	// Text only where the media origin is never sniffed (`textFiles`).
	const text = attachment && uploads.textFiles;
	const kept: readonly string[] = attachment ? attachmentTypes(uploads) : IMAGE_TYPES;
	// `e/` holds custom emoji and the server's avatar (`/server avatar`).
	const refusal = attachment ? `Only PNG, JPEG, GIF, and WebP images${text ? "," : " and"} WebM, Ogg, and MP4 audio${text ? ", and plain or Markdown text" : ""} can be uploaded` : `Only PNG, JPEG, GIF, and WebP images can be ${emoji ? "custom emoji or the server's avatar" : "avatars"}`;
	const declared = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
	// Counted, since a client's words for a 415 rarely say what it sent.
	const refuseType = (why: "declared" | "contents"): void => recordMetric(env.METRICS, "upload_refused", [declared?.slice(0, 64) || "none", why]);
	if (declared && !kept.includes(declared)) {
		refuseType("declared");
		return answer(415, refusal);
	}
	const length = Number(request.headers.get("Content-Length") ?? NaN);
	if (!Number.isSafeInteger(length) || length <= 0) return answer(411, "Content-Length is required");
	if (length > grant.maxBytes) return answer(413, `Uploads here are at most ${grant.maxBytes} bytes`);
	const stub = env.DEMO.getByName(OBJECT_NAME);
	try {
		const claimed = await stub.claimUpload(grant.key);
		if (claimed === "closed") return answer(429, "Daily upload limit reached for the server", 86_400_000 - Date.now() % 86_400_000);
		if (!claimed) return answer(409, "This write_url was already used or has expired");
	} catch {
		return answer(503, "Server capacity reached");
	}
	const fail = async (status: number, message: string): Promise<Response> => {
		await stub.finishUpload({ key: grant.key, ok: false }).catch(() => false);
		return answer(status, message);
	};
	let body: Uint8Array;
	try {
		body = new Uint8Array(await request.arrayBuffer());
	} catch {
		return fail(400, "Upload was interrupted");
	}
	if (body.byteLength !== length || body.byteLength > grant.maxBytes) return fail(400, "Body does not match its Content-Length");
	// What is declared as text is kept only as text, whatever its first bytes look like ("GIF89a is…").
	const sniffed = text && (TEXT_TYPES as readonly (string | undefined)[]).includes(declared) ? sniffText(body) : sniffImage(body) ?? (attachment ? sniffAudio(body) ?? (text ? sniffText(body) : null) : null);
	if (!sniffed) {
		refuseType("contents");
		return fail(415, refusal);
	}
	try {
		await media.put(grant.key, body, {
			httpMetadata: {
				contentType: sniffed.type === "text/markdown" ? TEXT_CONTENT_TYPE : sniffed.type,
				// Attachments, avatars, custom emoji and the server's avatar never
				// change; an avatar key is rewritten, the same bytes, when
				// refreshed. Custom emoji and the server's avatar live until removed
				// or replaced. A user's avatar is kept a week, so clients still show
				// it offline.
				cacheControl: attachment ? "public, max-age=604800, immutable" : emoji ? "public, max-age=31536000, immutable" : AVATAR_CACHE_CONTROL,
			},
		});
	} catch {
		return fail(503, "Storage is unavailable; try again");
	}
	let accepted = false;
	try {
		accepted = await stub.finishUpload({ key: grant.key, ok: true, bytes: body.byteLength, contentType: sniffed.type, ...("width" in sniffed && sniffed.width && sniffed.height ? { width: sniffed.width, height: sniffed.height } : {}) });
	} catch { /* not accepted */ }
	if (!accepted) {
		await media.delete(grant.key).catch(() => undefined);
		return answer(410, "This upload is no longer wanted: it expired, or its message or embed is gone");
	}
	return answer(204);
}

/** Whether a `message` request's body has a new `terminal` or `append` embed (§4.8.3). */
function hasLiveEmbed(params: Record<string, unknown>): boolean {
	const body = params.body;
	if (!body || typeof body !== "object") return false;
	const embeds = (body as Record<string, unknown>).embeds;
	return Array.isArray(embeds) && embeds.some((embed) => !!embed && typeof embed === "object" &&
		(embed as Record<string, unknown>).embed_id === undefined && ["terminal", "append"].includes((embed as Record<string, unknown>).kind as string));
}

/** A byte count as people read it: 4,096 bytes, 32 KB, 2 MB. */
function byteSize(bytes: number): string {
	if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MB`;
	if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KB`;
	return `${bytes.toLocaleString("en-US")} bytes`;
}

/** A duration as people read it: 2 minutes, 90 seconds. */
function duration(seconds: number): string {
	if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
	return `${seconds} seconds`;
}

/**
 * The `~private` notice that answers `/embed-terminal` and `/embed-append`
 * (Appendix A.1): the write URL in copy-paste recipes, with the limits that
 * apply to this user.
 */
export function liveCommandNotice(kind: LiveKind, writeUrl: string, entry: Pick<LiveEntry, "maxMs" | "limit">, policy: { writeWindowSeconds: number; maxInputBytes: number }): string {
	const window = duration(policy.writeWindowSeconds);
	const seconds = Math.round(entry.maxMs / 1_000);
	const url = `'${writeUrl}'`;
	if (kind === "terminal") {
		return [
			`Stream a terminal into this room within ${window} (80×40, up to ${seconds} seconds and ${byteSize(policy.maxInputBytes)}; the last ${byteSize(entry.limit)} is kept):`,
			"",
			"```sh",
			`script -qfc 'stty cols 80 rows 40; YOUR_COMMAND' /dev/null | curl -sT - ${url}`,
			"```",
			"",
			"On macOS:",
			"",
			"```sh",
			`script -q /dev/null sh -c 'stty cols 80 rows 40; YOUR_COMMAND' | curl -sT - ${url}`,
			"```",
			"",
			"The message appears when the stream starts. At a limit the stream ends, and so does the command feeding it. The link works once, and anyone with it can stream as you, so don't share it.",
		].join("\n");
	}
	return [
		`Stream text into this room within ${window} (up to ${seconds} seconds and ${byteSize(entry.limit)}; it is appended to your message as markdown, revised by backspace and form feed):`,
		"",
		"```sh",
		`your-llm-command | curl -sT - ${url}`,
		"```",
		"",
		"The message appears when the stream starts. At a limit the stream ends, and so does the command feeding it. The link works once, and anyone with it can stream as you, so don't share it.",
	].join("\n");
}

/** A plain-text answer to a live text's writer or reader, readable in a terminal, from any origin. */
function liveAnswer(status: number, message: string, retryAfterMs?: number): Response {
	const headers = new Headers({
		"Content-Type": "text/plain; charset=utf-8",
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "no-store",
		"Access-Control-Allow-Origin": "*",
		"Access-Control-Expose-Headers": "Retry-After",
	});
	if (retryAfterMs !== undefined) headers.set("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1_000))));
	return remembered(new Response(`${message}\n`, { status, headers }), message);
}

/** What a refused request to the object was, for the refusal metric: never its URL, which a client chooses. */
function refusedPath(request: Request): string {
	const path = new URL(request.url).pathname;
	if (path.startsWith(LIVE_WRITE_PATH)) return "live_write";
	if (path.startsWith(LIVE_READ_PATH)) return "live_read";
	if (path.startsWith(SIGN_IN_PATH)) return "sign_in";
	return isConnectionStatus(request) ? "probe" : "upgrade";
}

/**
 * Charges a live text request to its address's and its IPv6 /48's attempt
 * limiters, as a WebSocket upgrade is, and to its location's share: a
 * write's to the connection attempts, a read's to the live reads
 * (LIVE_READS), so a crowd reading a text leaves connections alone. All
 * before it can cost a Durable Object request. Null when it may go on.
 */
async function liveAdmission(request: Request, env: Env, read = false): Promise<{ refused: Response } | { ipKey: string }> {
	const clientIp = extractClientIp(request.headers, new URL(request.url).hostname);
	if (!clientIp) return { refused: liveAnswer(403, "Trusted client address unavailable") };
	const key = await hashIpKey(clientIp);
	try {
		// A read spends its location's live-read share, not its connection
		// attempts, so a crowd reading a text leaves WebSocket admission alone.
		const { CONNECTION_ATTEMPTS, PREFIX_ATTEMPTS } = env;
		const location = read ? env.LIVE_READS : env.LOCATION_ATTEMPTS;
		if (!CONNECTION_ATTEMPTS || !PREFIX_ATTEMPTS || !location) return { refused: liveAnswer(503, "Server admission unavailable", UNAVAILABLE_RETRY_MS) };
		const window = ADMISSION_BUDGET.workerWindowSeconds * 1_000;
		if (!(await CONNECTION_ATTEMPTS.limit({ key })).success) return { refused: liveAnswer(429, "Too many requests from your address", window) };
		// One host may hold a whole IPv6 /48, 256 addresses of the per-address limit.
		const prefixKey = await hashIpv6PrefixKey(clientIp);
		if (prefixKey && !(await PREFIX_ATTEMPTS.limit({ key: prefixKey })).success) return { refused: liveAnswer(429, "Too many requests from your network", window) };
		if (!(await location.limit({ key: "location" })).success) return { refused: liveAnswer(503, "Server is busy; try again shortly", window) };
	} catch {
		return { refused: liveAnswer(503, "Server admission unavailable", UNAVAILABLE_RETRY_MS) };
	}
	return { ipKey: key };
}

/**
 * The `PUT` of a live text's `write_url` (§4.8.3), its token already
 * checked: the body streams to the Durable Object, which posts or goes on
 * with the message, fans the text out to readers, and answers when the text
 * has ended and its last snapshot is published.
 */
async function handleLiveWrite(request: Request, env: Env, key: string): Promise<Response> {
	// Any declared type is accepted: tools label a piped body variously (curl
	// sends none, others application/x-www-form-urlencoded), and the bytes
	// are read as UTF-8 whatever it says.
	if (!request.body) return liveAnswer(400, "Send the text as the request body");
	if (Date.now() < objectPausedUntil) return serverPaused(objectPausedUntil);
	const admitted = await liveAdmission(request, env);
	if ("refused" in admitted) return admitted.refused;
	// Piped natively (an IdentityTransformStream: no JavaScript runs per
	// chunk, so the Worker's CPU does not grow with the text) through a stream
	// this request controls: the object may answer before the body ends (at a
	// time or size limit), and the pipe is then aborted here, before the
	// answer is returned, since nothing may read a request's body after its
	// response. That abort cancels the body but leaves the pipe's writable
	// side to be closed: aborting it would error the stream the object's
	// fetch still pumps, which nothing can catch (workerd logs it as an
	// uncaught AbortError). A body that fails on its own still aborts it, so
	// the object reads the writer as gone.
	const pipe = new IdentityTransformStream();
	const abort = new AbortController();
	request.body.pipeTo(pipe.writable, { signal: abort.signal, preventAbort: true })
		.catch((error: unknown) => (abort.signal.aborted ? pipe.writable.close() : pipe.writable.abort(error)).catch(() => undefined));
	const forwarded = new Request(`https://live.internal${LIVE_WRITE_PATH}${encodeURIComponent(key)}`, {
		method: "PUT",
		headers: { [INTERNAL_IP_HEADER]: admitted.ipKey },
		body: pipe.readable,
	});
	let response: Response;
	try {
		response = fromObject(await env.DEMO!.getByName(OBJECT_NAME).fetch(forwarded));
	} catch {
		response = liveAnswer(503, "Server unavailable; try again shortly", UNAVAILABLE_RETRY_MS);
	}
	abort.abort();
	return response;
}

/**
 * `GET` of a live text's `url` (§4.8.3): the kept text, then the rest as it
 * arrives, from the Durable Object's memory, as `text/plain; charset=utf-8`
 * with `nosniff`. Charged as a connection attempt first.
 */
async function handleLiveRead(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method === "OPTIONS") {
		return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Max-Age": "86400" } });
	}
	if (request.method !== "GET" && request.method !== "HEAD") return liveAnswer(405, "Method not allowed");
	// An id of the wrong shape is refused before the configuration is read.
	if (!LIVE_ID_PATTERN.test(id) || !env.DEMO) return liveAnswer(404, "Not found");
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return liveAnswer(503, "Configuration unavailable");
	}
	if (!config.liveText) return liveAnswer(404, "Not found");
	const navigate = request.headers.get("Sec-Fetch-Mode") === "navigate";
	// A refusal the object made moments ago for this text is repeated here,
	// before the attempt limiters: a crowd retrying a full or finished text
	// costs no object request and spends no attempts.
	const remembered = rememberedLiveRefusal(id, request.method === "GET" && !navigate);
	if (remembered) return remembered;
	if (Date.now() < objectPausedUntil) return serverPaused(objectPausedUntil);
	const admitted = await liveAdmission(request, env, true);
	if ("refused" in admitted) return admitted.refused;
	// A browser opening it as a page goes to the terminal viewer, if there is one (§4.8.5).
	const headers = new Headers({ [INTERNAL_IP_HEADER]: admitted.ipKey });
	if (request.headers.get("Sec-Fetch-Mode") === "navigate") headers.set("Sec-Fetch-Mode", "navigate");
	// manual: the object's redirect to the viewer is the browser's to follow, not this fetch's.
	const forwarded = new Request(`https://live.internal${LIVE_READ_PATH}${id}`, { method: request.method, headers, redirect: "manual" });
	try {
		const response = fromObject(await env.DEMO.getByName(OBJECT_NAME).fetch(forwarded));
		rememberLiveRefusal(id, response);
		return response;
	} catch {
		return liveAnswer(503, "Server unavailable; try again shortly", UNAVAILABLE_RETRY_MS);
	}
}

/**
 * A live text read the object refused, and why (`Apron-Live-Refused`):
 * `ended` (or never existed), for good, or `readers` (as many at once as it,
 * or every text together, may have), for its
 * `Retry-After`. Each entry Worker isolate repeats it for LIVE_REFUSAL_MS
 * at most (`readers`: its `Retry-After`), keeping at most LIVE_REFUSALS.
 */
const LIVE_REFUSED_HEADER = "Apron-Live-Refused";
const LIVE_REFUSAL_MS = 10 * 60_000;
const LIVE_REFUSALS = 1_024;
type LiveRefusal = "ended" | "readers";
const liveRefusals = new Map<string, { kind: LiveRefusal; until: number }>();

function liveRefusalResponse(kind: LiveRefusal, until: number): Response {
	const response = kind === "ended" ? liveAnswer(404, "This live text has ended, or never existed")
		: liveAnswer(429, "This live text has as many readers as it may have", Math.max(1_000, until - Date.now()));
	response.headers.set(LIVE_REFUSED_HEADER, kind);
	return response;
}

function rememberLiveRefusal(id: string, response: Response): void {
	const kind = response.headers.get(LIVE_REFUSED_HEADER);
	if (kind !== "ended" && kind !== "readers") return;
	const now = Date.now();
	const retry = Number(response.headers.get("Retry-After"));
	const until = now + (kind === "readers" ? Math.min(LIVE_REFUSAL_MS, (Number.isFinite(retry) && retry > 0 ? retry : 10) * 1_000) : LIVE_REFUSAL_MS);
	if (liveRefusals.size >= LIVE_REFUSALS) {
		for (const [key, entry] of liveRefusals) if (entry.until <= now) liveRefusals.delete(key);
		if (liveRefusals.size >= LIVE_REFUSALS) liveRefusals.clear();
	}
	liveRefusals.set(id, { kind, until });
}

/** The refusal to repeat for a read of `id`, if one is remembered; `readers` applies to `capped` reads only. */
function rememberedLiveRefusal(id: string, capped: boolean): Response | undefined {
	const entry = liveRefusals.get(id);
	if (!entry) return undefined;
	if (entry.until <= Date.now()) {
		liveRefusals.delete(id);
		return undefined;
	}
	if (entry.kind !== "ended" && !capped) return undefined;
	return liveRefusalResponse(entry.kind, entry.until);
}

/** Forgets remembered live text refusals, for tests. */
export function resetLiveRefusals(): void {
	liveRefusals.clear();
}

/** The object keys a media origin serves: attachments, avatars, custom emoji and their catalogs, and the server's avatar (`e/`). */
const MEDIA_KEY_PATTERN = /^(?:[fae]\/[A-Za-z0-9_-]{22}|e\/c\/[0-9a-f]{64}\.json)$/;

/**
 * `GET` or `HEAD` of an upload, where this Worker is its own media origin
 * (`MEDIA_ORIGIN` equal to `PUBLIC_ORIGIN`, as for local development):
 * the R2 object with its stored type and cache headers, readable from any
 * origin, so that clients can fetch the custom emoji catalog. Null where
 * the bucket's own domain serves uploads, as in production.
 */
async function handleMediaRead(request: Request, env: Env, key: string): Promise<Response | null> {
	if ((request.method !== "GET" && request.method !== "HEAD") || !MEDIA_KEY_PATTERN.test(key) || !env.MEDIA) return null;
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return null;
	}
	if (!config.uploads || config.uploads.mediaOrigin !== config.uploads.publicOrigin) return null;
	const object = await env.MEDIA.get(key);
	if (!object) return responseError(404, "Not found");
	const headers = new Headers({ "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" });
	object.writeHttpMetadata(headers);
	headers.set("ETag", object.httpEtag);
	return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

/** Where a browser looks for an RP ID's related origins: https://www.w3.org/TR/webauthn-3/#sctn-related-origins */
const WEBAUTHN_WELL_KNOWN_PATH = "/.well-known/webauthn";

/**
 * `GET` or `HEAD` of `/.well-known/webauthn` on the host that is `AUTH_PASSKEY_RP_ID`:
 * `AUTH_PASSKEY_RP_ORIGINS` as WebAuthn related origins, so a frontend on another site
 * may use this RP ID. Answered from configuration alone, without the
 * Durable Object or storage, like other paths the Worker answers itself.
 * Null, so the request goes on as for any other path, where `AUTH_PASSKEY_RP_ID` is
 * not set, `AUTH_PASSKEY_RP_ORIGINS` is empty, or the configuration does not
 * load, or on another host, where a browser would never look.
 */
function handleRelatedOrigins(request: Request, env: Env, url: URL): Response | null {
	if ((request.method !== "GET" && request.method !== "HEAD") || url.pathname !== WEBAUTHN_WELL_KNOWN_PATH || !env.AUTH_PASSKEY_RP_ID) return null;
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return null;
	}
	// None to publish: passkeys run only on the passkey page, under the RP ID itself.
	if (url.hostname.toLowerCase() !== config.rpId || config.rpOrigins.length === 0) return null;
	const headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" };
	return new Response(request.method === "HEAD" ? null : JSON.stringify({ origins: config.rpOrigins }), { headers });
}

/**
 * `GET` or `HEAD` of `/` that is neither a WebSocket upgrade nor a
 * connection status probe: a browser opening the server's address as a
 * page. It is sent with a 302 to CLIENT_URL (link.apron.chat by default,
 * where the visitor picks an Apron app) with this server's address in the
 * fragment: `wss://<host>/`, or `ws://` over http, as with `wrangler dev`.
 * Answered from configuration alone, without the Durable Object or an
 * attempt, like the 404 it replaces. Null, so the request goes on as for
 * any other path, where CLIENT_URL is empty or the configuration does not
 * load. The edge rule `apron_browser_redirect` (docs/edge-admission.md)
 * sends the same redirect before the Worker runs.
 */
function rootRedirect(request: Request, env: Env, url: URL): Response | null {
	if ((request.method !== "GET" && request.method !== "HEAD") || url.pathname !== "/") return null;
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return null;
	}
	if (!config.clientUrl) return null;
	// ws:// only for local development: an https client couldn't open it elsewhere.
	const server = `${url.protocol === "http:" && isLoopbackHost(url.hostname) ? "ws:" : "wss:"}//${url.host}/`;
	const response = new Response(null, { status: 302, headers: { Location: apronLink(server, {}, config.clientUrl), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
	ROOT_REDIRECTS.add(response);
	return response;
}

/** The sign-in pages' paths, and the route each takes to the object (ApronDemoServer.signInFetch). */
const SIGN_IN_ROUTES: ReadonlyMap<string, string> = new Map([
	[PASSKEY_PAGE_PATH, "passkey"],
	[PAGE_BEGIN_PATH, "begin"],
	[PAGE_FINISH_PATH, "finish"],
	[AUTHORIZE_PATH, "authorize"],
	[TOKEN_PATH, "token"],
	[ETHEREUM_BEGIN_PATH, "eth-begin"],
	[ETHEREUM_FINISH_PATH, "eth-finish"],
	[BLUESKY_BEGIN_PATH, "bsky-begin"],
	[BLUESKY_CALLBACK_PATH, "bsky-callback"],
	[BLUESKY_CLIENT_METADATA_PATH, "bsky-metadata"],
	[CREATE_ACCOUNT_PATH, "create"],
]);
/** The routes of `/oauth/authorize`'s other sign-ins, each behind its switch as well as AUTH_EXTERNAL. */
const ETHEREUM_ROUTES = new Set(["eth-begin", "eth-finish"]);
const BLUESKY_ROUTES = new Set(["bsky-begin", "bsky-callback", "bsky-metadata"]);
/** Routes that only `external` serves (AUTH_EXTERNAL). */
const EXTERNAL_ROUTES = new Set(["metadata", "authorize", "token", "create", ...ETHEREUM_ROUTES, ...BLUESKY_ROUTES]);
/** The sign-in pages' routes that a browser opens, rather than the page's script posting to. */
const PAGE_ROUTES = new Set(["passkey", "authorize", "bsky-callback"]);
/** The most a sign-in page's `POST` may carry: a passkey's answer, or a token request, is far smaller. */
const MAX_SIGN_IN_BODY_BYTES = 32 * 1024;

/**
 * The sign-in pages, on a host they serve (the passkey page is on, and the
 * host is the RP ID or under it; `external`'s also need AUTH_EXTERNAL):
 * the authorization server metadata, answered here from configuration; the
 * passkey page, `/oauth/authorize`, their ceremonies, and the token
 * endpoint, forwarded to the object after the attempt limiters, as a
 * WebSocket upgrade is charged. Null, so the request goes on as for any
 * other path, elsewhere.
 */
async function handleSignIn(request: Request, env: Env, url: URL): Promise<Response | null> {
	const route = url.pathname === METADATA_PATH ? "metadata" : SIGN_IN_ROUTES.get(url.pathname);
	if (!route) return null;
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return null;
	}
	const origin = url.origin;
	// A loopback Bluesky client's callback (`wrangler dev`) comes back on 127.0.0.1, which has no
	// pages: on to the same path on localhost, where the sign-in began.
	if (route === "bsky-callback" && url.protocol === "http:" && url.hostname === LOOPBACK_CALLBACK_HOST && config.blueskySignIn) {
		const local = `http://localhost${url.port ? `:${url.port}` : ""}`;
		if (config.externalSignIn && pageOriginServes(local, config.rpId)) {
			return new Response(null, { status: 303, headers: { Location: `${local}${url.pathname}${url.search}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
		}
	}
	if (!pageOriginServes(origin, config.rpId)) return null;
	// The passkey page's routes need it; `/oauth/authorize`'s need AUTH_EXTERNAL.
	if (EXTERNAL_ROUTES.has(route) ? !config.externalSignIn : !config.passkeyPage) return null;
	if ((ETHEREUM_ROUTES.has(route) && !config.siweSignIn) || (BLUESKY_ROUTES.has(route) && !config.blueskySignIn)) return null;
	// The Bluesky client's metadata document, which the account's sign-in server reads: from configuration, open to any origin.
	if (route === "bsky-metadata") {
		if (request.method !== "GET" && request.method !== "HEAD") return responseError(405, "Method not allowed");
		const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" });
		return new Response(request.method === "HEAD" ? null : JSON.stringify(blueskyClientMetadata(origin, config.server.title ?? config.rpName)), { headers });
	}
	// Open to any origin (`ext:oauth`): the metadata, and the token endpoint,
	// whose clients may send their `client_id` with HTTP Basic.
	if (request.method === "OPTIONS" && (route === "metadata" || route === "token")) {
		return new Response(null, { status: 204, headers: {
			"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
			"Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400",
		} });
	}
	if (route === "metadata") {
		if (request.method !== "GET" && request.method !== "HEAD") return responseError(405, "Method not allowed");
		const headers = tokenHeaders();
		headers.set("Cache-Control", "public, max-age=300");
		headers.delete("Pragma");
		return new Response(request.method === "HEAD" ? null : JSON.stringify(authorizationServerMetadata(origin)), { headers });
	}
	const method = PAGE_ROUTES.has(route) ? "GET" : "POST";
	if (request.method !== method) return responseError(405, "Method not allowed");
	let body: ArrayBuffer | undefined;
	if (method === "POST") {
		if (Number(request.headers.get("Content-Length") ?? 0) > MAX_SIGN_IN_BODY_BYTES) return responseError(413, "Request too large");
		body = await request.arrayBuffer();
		if (body.byteLength > MAX_SIGN_IN_BODY_BYTES) return responseError(413, "Request too large");
	}
	if (Date.now() < objectPausedUntil) return serverPaused(objectPausedUntil);
	const admitted = await liveAdmission(request, env);
	if ("refused" in admitted) return admitted.refused;
	if (!env.DEMO) return responseError(503, "Server unavailable");
	const headers = new Headers({ [INTERNAL_IP_HEADER]: admitted.ipKey, [SERVER_ORIGIN_HEADER]: origin });
	const requestOrigin = request.headers.get("Origin");
	if (requestOrigin) headers.set("Origin", requestOrigin);
	// A token request's client may authenticate with HTTP Basic (ApronDemoServer.tokenEndpoint).
	const authorization = route === "token" ? request.headers.get("Authorization") : null;
	if (authorization !== null) headers.set("Authorization", authorization);
	// `manual`: a page may answer with a redirect to the client (the Bluesky callback), which goes to the browser, not here.
	const forwarded = new Request(`https://signin.internal${SIGN_IN_PATH}${route}${url.search}`, { method, headers, redirect: "manual", ...(body !== undefined ? { body } : {}) });
	try {
		return fromObject(await env.DEMO.getByName(OBJECT_NAME).fetch(forwarded));
	} catch {
		return responseError(503, "Server unavailable; try again shortly", UNAVAILABLE_RETRY_MS);
	}
}

/**
 * `POST /remote/wake/<key>` (extension `ext:remote`, only with REMOTE_SELF):
 * an owner's webhook call or endpoint verification for this server's
 * mirror rooms (Federation.wake). A small body, at most WAKE_BODY_BYTES,
 * counted against the caller's connection attempts; the object checks its
 * signature, and answers 204, 200 with the verification's response, 401,
 * or 410 for a key it no longer serves.
 */
async function handleRemoteWake(request: Request, env: Env, url: URL, key: string): Promise<Response> {
	if (request.method !== "POST") return responseError(405, "Method not allowed");
	if (!/^[A-Za-z0-9_-]{8,64}$/.test(key) || !env.DEMO) return responseError(404, "Not found");
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return responseError(503, "Configuration unavailable");
	}
	if (!config.remoteSelf) return responseError(404, "Not found");
	if (Number(request.headers.get("Content-Length") ?? "0") > WAKE_BODY_BYTES) return responseError(413, "Too large");
	const clientIp = extractClientIp(request.headers, url.hostname);
	if (!clientIp) return responseError(403, "Trusted client address unavailable");
	try {
		if (!env.CONNECTION_ATTEMPTS || !(await env.CONNECTION_ATTEMPTS.limit({ key: await hashIpKey(clientIp) })).success) return responseError(429, "Too many calls", ADMISSION_BUDGET.workerWindowSeconds * 1_000);
	} catch {
		return responseError(503, "Admission unavailable", UNAVAILABLE_RETRY_MS);
	}
	const body = await request.text();
	if (utf8Bytes(body) > WAKE_BODY_BYTES) return responseError(413, "Too large");
	const headers = new Headers({ "Content-Type": "application/json" });
	for (const name of WAKE_HEADERS) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	try {
		return fromObject(await env.DEMO.getByName(OBJECT_NAME).fetch(new Request(`https://remote.internal${REMOTE_WAKE_PATH}${key}`, { method: "POST", headers, body })));
	} catch {
		return responseError(503, "Server unavailable; try again shortly", UNAVAILABLE_RETRY_MS);
	}
}

/**
 * Closes the connection the object accepted for a client that has since hung
 * up. Nobody then takes the client's end of the socket pair, so no close ever
 * reaches the object, whose own close (the sign-in timeout) waits for an
 * answer that cannot come: the runtime keeps the object in memory, awake and
 * billed, for up to hours. Taking that end here and closing it is the answer.
 * Needs `enable_request_signal` (wrangler.toml), without which the signal
 * never tells.
 */
function closeAbandoned(request: Request, response: Response, env: Env): void {
	if (!request.signal.aborted || !response.webSocket) return;
	response.webSocket.accept();
	response.webSocket.close(1001, "Client left during the upgrade");
	recordMetric(env.METRICS, "upgrade_abandoned");
}

async function fetchConnection(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname.startsWith("/w/")) return handleUploadWrite(request, env, url.pathname.slice(3));
	if (url.pathname.startsWith("/live/")) return handleLiveRead(request, env, url.pathname.slice(6));
	// ext:remote hook: an owner's webhook call for this server's mirror rooms (src/remote/).
	if (url.pathname.startsWith(WAKE_ROUTE)) return handleRemoteWake(request, env, url, url.pathname.slice(WAKE_ROUTE.length));
	const relatedOrigins = handleRelatedOrigins(request, env, url);
	if (relatedOrigins) return relatedOrigins;
	const signIn = await handleSignIn(request, env, url);
	if (signIn) return signIn;
	const media = await handleMediaRead(request, env, url.pathname.slice(1));
	if (media) return media;
	const status = isConnectionStatus(request);
	const rootUpgrade = url.pathname === "/" && (isUpgrade(request) || status);
	if (url.pathname !== "/ws" && !rootUpgrade) {
		const redirect = rootRedirect(request, env, url);
		if (redirect) return redirect;
		if (env.ASSETS) return env.ASSETS.fetch(request);
		return responseError(404, "Not found");
	}
	// What needs no configuration is checked first: a request of the wrong
	// shape, or without a trusted address, is refused at the cost of the
	// request alone. The edge rule (docs/edge-admission.md) refuses most of
	// these before the Worker runs; this is for the rest, and for development.
	if (request.method !== "GET") return responseError(405, "Method not allowed");
	if (request.body !== null || (request.headers.has("Content-Length") && request.headers.get("Content-Length") !== "0") || request.headers.has("Transfer-Encoding")) {
		return responseError(400, "WebSocket upgrade must not contain a body");
	}
	if (!isUpgrade(request) && !status) return responseError(400, "WebSocket upgrade required");
	const clientIp = extractClientIp(request.headers, url.hostname);
	if (!clientIp) return responseError(403, "Trusted client address unavailable");
	let config: RuntimeConfig;
	try {
		config = loadConfig(env);
	} catch {
		return responseError(503, "Configuration unavailable");
	}
	if (!originAllowed(config, request)) return responseError(403, "Origin not allowed");
	if (!config.admission) return responseError(503, "Server admission is closed");
	const key = await hashIpKey(clientIp);
	const prefixKey = await hashIpv6PrefixKey(clientIp);
	// The object said it was full or paused moments ago: refuse here, before
	// the attempt limiters, so a crowd's retries cost no object request and
	// spend no address's or location's attempts.
	if (Date.now() < objectFullUntil) return serverFull();
	if (Date.now() < objectPausedUntil) return serverPaused(objectPausedUntil);
	// This counts attempts, including connections subsequently rejected by the DO.
	// Fail closed if a binding is absent or unavailable; never bypass admission.
	// The address is counted first, so an address over its own limit spends
	// nothing its /48 or its location share; then the /48, then the location,
	// which bounds the Durable Object requests every address there spends.
	try {
		const { CONNECTION_ATTEMPTS, PREFIX_ATTEMPTS, LOCATION_ATTEMPTS } = env;
		if (!CONNECTION_ATTEMPTS || !PREFIX_ATTEMPTS || !LOCATION_ATTEMPTS) return responseError(503, "Server admission unavailable", UNAVAILABLE_RETRY_MS);
		const window = ADMISSION_BUDGET.workerWindowSeconds * 1_000;
		if (!(await CONNECTION_ATTEMPTS.limit({ key })).success) return responseError(429, "Connection attempts exceeded", window);
		if (prefixKey && !(await PREFIX_ATTEMPTS.limit({ key: prefixKey })).success) return responseError(429, "Connection attempts exceeded", window);
		if (!(await LOCATION_ATTEMPTS.limit({ key: "location" })).success) return responseError(503, "Server is busy; try again shortly", window);
	} catch {
		return responseError(503, "Server admission unavailable", UNAVAILABLE_RETRY_MS);
	}
	if (!env.DEMO) return responseError(503, "Server capacity unavailable");
	const headers = stripForwardingHeaders(request.headers);
	headers.set(INTERNAL_IP_HEADER, key);
	if (prefixKey) headers.set(INTERNAL_PREFIX_HEADER, prefixKey);
	headers.delete("content-length");
	const forwarded = new Request(request, { headers });
	const stub = env.DEMO.getByName(OBJECT_NAME);
	try {
		const opening = stub.fetch(forwarded);
		// A client that hangs up ends this request at once, unless it still has work to wait for.
		ctx?.waitUntil(opening.then((opened) => closeAbandoned(request, opened, env)).catch(() => undefined));
		const response = fromObject(await opening);
		if (response.status === 429 && response.headers.get(FULL_HEADER) === "1") objectFullUntil = Date.now() + FULL_MEMORY_MS;
		const paused = response.status === 503 ? Number(response.headers.get(PAUSED_HEADER)) : NaN;
		if (Number.isFinite(paused) && paused > Date.now()) objectPausedUntil = Math.min(paused, Date.now() + PAUSE_MEMORY_MS);
		return response;
	}
	// The object threw: a platform failure, not capacity.
	catch { return responseError(503, "Server unavailable; try again shortly", UNAVAILABLE_RETRY_MS); }
}

export default {
	fetch: fetchEntry,
	// The cron trigger in wrangler.production.toml runs the budget guard.
	scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
		// The stop is set first; only a stop just turned on is told, and the
		// telling never throws (notifyTrigger).
		ctx.waitUntil(runBudgetGuard(env, controller.scheduledTime).then((result) => {
			if (result.outcome !== "changed") return;
			if (!result.stop) {
				recordMetric(env.METRICS, "edge_stop", ["lifted"]);
				return notifyTrigger({ kind: "edge_stop_lifted" }, adminChannels(env));
			}
			recordMetric(env.METRICS, "edge_stop", ["guard", result.exceeded.join(",")]);
			return notifyTrigger({ kind: "edge_stop", exceeded: result.exceeded }, adminChannels(env));
		}));
	},
} satisfies ExportedHandler<Env>;

/**
 * A live text this instance holds (§4.8.3), in one of two phases:
 *
 * - `waiting`: a message announced it, and its readers wait for its write.
 *   Nothing streams, so ending it closes the readers and forgets it.
 * - `streaming`: its write was claimed (Store.claimLiveText), in the same
 *   mutation that made this session, so a queued expiry never takes it for
 *   lost. It ends exactly once, by `stop`: the first reason wins, whether it
 *   comes from the write itself, its time limit, or a save or purge that
 *   removed it, even one that arrives before the write starts reading.
 */
type LiveSession =
	| { phase: "waiting"; entry: LiveEntry; readers: LiveReaders }
	| { phase: "streaming"; entry: LiveEntry; readers: LiveReaders; buffer: LiveBuffer; stop: AbortController };

/** Why a streaming live text was stopped, if it was. */
function liveStopped(session: Extract<LiveSession, { phase: "streaming" }>): LiveEnd | undefined {
	return session.stop.signal.aborted ? session.stop.signal.reason as LiveEnd : undefined;
}

export class ApronDemoServer extends DurableObject<Env> {
	private readonly config: RuntimeConfig;
	private readonly runtimeEnv: Env;
	private readonly store: Store;
	private readonly webAuthn: WebAuthnService;
	/** Requests to other hosts for `/oauth/authorize`'s other sign-ins (an Ethereum RPC endpoint, Bluesky accounts' servers); tests stand in for it. */
	private outboundFetch: Fetcher = (input, init) => fetch(input, init);
	/** When this object woke, and LegacyPort.since once read: which passkeys are for AUTH_PASSKEY_LEGACY_RP_ID (src/legacy-passkeys.ts). */
	private readonly wokeMs = nowMs();
	private legacySince?: number;
	private mutationTail: Promise<void> = Promise.resolve();
	/** Where admin commands' `admin_action` audit events go (src/commands/audit.ts): nowhere yet, unless a test captures them. */
	private audit: AuditSink = noAuditSink;
	/** The tier and open breakers last announced (Store.announcedTier), read once per instance. */
	private announcedTier?: { tier: ServerTier; breakers: string[] };
	/** When the tier was last evaluated (maybeEvaluateTier). */
	private tierCheckedAt = 0;
	/** When each connection or address was last told of each trip trigger (claimTrip); in memory only. */
	private readonly trips = new Map<string, number>();
	/** When this instance last checked the database's size, and last recorded it (checkDatabaseSize). */
	private databaseSizeCheckedAt = -Infinity;
	private databaseSizeRecordedAt = -Infinity;
	/** Whether the storage alert stands (Store.storageAlerted), once read. */
	private storageAlerted?: boolean;
	/** Whether the room notes alert stands (Store.roomNotesAlerted), once read. */
	private roomNotesAlerted?: boolean;
	/** Refusals counted for the `refusal` metric (src/refusals.ts), written at most twice a minute per kind. */
	private readonly refusals = new RefusalMeter((kind, reason, detail, count) => recordMetric(this.runtimeEnv.METRICS, "refusal", [kind, reason, detail], count));
	/** The key that hashes a guest's address key for the `active` metric (recordActive), once made. */
	private activeGuestKey?: Promise<CryptoKey>;
	/** Slow waits and long stays awake, for the `slow` and `awake` metrics (src/stalls.ts). */
	private readonly stalls = new StallMeter((event, details, values) => recordMetric(this.runtimeEnv.METRICS, event, details, values), nowMs);
	/** Shadow dollars spent by recent traffic, for the attack pause (src/burn.ts); in memory only. */
	private readonly burn = new BurnMeter();
	/** When the burn was last weighed (maybeCheckBurn), and when a heavy admitted burn was last told. */
	private burnCheckedAt = 0;
	private burnAlertedAt = -Infinity;
	/** The latest attack pause (pauseForAttack), once read: undefined before, null with none. */
	private attackPauseRecord?: AttackPause | null;
	/** Addresses whose idle guest was evicted (closeIdleGuest), and when; in memory only. */
	private readonly evicted = new Map<string, number>();
	/** When the account upkeep may next run (upkeepAccounts): hourly, or soon while more remain. */
	private upkeepAt = 0;
	/** The UTC day this instance last finished the daily part of the account upkeep (upkeepAccounts). */
	private upkeepDay = "";
	/**
	 * When each kind of the server's own alarm work next falls due, in
	 * memory: the alarm is scheduled for the earliest of these and of every
	 * connection's own deadlines (connectionDeadlines), so none can be acted
	 * on without being scheduled.
	 *
	 * - `maintenance`: batched maintenance left work behind (a full session
	 *   sweep or prune batch) and runs again.
	 * - `uploads`: the earliest pending upload's write window closes
	 *   (§4.8.3); after a wake, read from storage once (uploadDeadlineRead).
	 * - `live`: the earliest open live text falls due (liveDeadline, §4.8.3).
	 * - `presence`: waiting status changes are to be announced (armPresence).
	 * - `remote`: the owners this server mirrors are to be read, in case a
	 *   webhook call was lost (extension `ext:remote`, Federation.onAlarm).
	 */
	private readonly deadlines = { maintenance: new Deadline(), uploads: new Deadline(), live: new Deadline(), presence: new Deadline(), remote: new Deadline() };
	/** Extension `ext:remote` (src/remote/): shared rooms and their mirrors, on with REMOTE_SELF; undefined while off. */
	private readonly remote: Federation | undefined;
	/** Bot, invite and device tokens in key-value storage (src/tokens.ts). */
	private readonly tokens: TokenStore;
	/** The admin commands on whole accounts (src/admin/accounts.ts). */
	private readonly accounts: AccountAdmin;
	private alarmTail: Promise<void> = Promise.resolve();
	private alarmFailures = 0;
	private alarmKnown = false;
	/** When the next alarm may sweep sessions; in memory, so a wake sweeps once. */
	private nextSessionSweepAt = 0;
	/** When each bot's activity was last written (noteBotActive). */
	private readonly botActiveAt = new Map<string, number>();
	/** Admins' `/toggle`s, once read: a feature absent here has not been read yet. */
	private readonly toggles = new Map<ToggleFeature, boolean | undefined>();
	/** Whether the lobby room is known to exist (applyAccess). */
	private lobbyReady = false;
	/**
	 * Why the lobby takes no newcomers now (`ACCESS=lobby`): the words of a
	 * LOBBY_ROOM the store refuses (applyAccess). Guests, sign-ups and
	 * waiting accounts are refused while it stands (selfSignUp,
	 * becomeRegistered); members are served as ever.
	 */
	private lobbyRefused: string | undefined;
	/** The links leaving the former lobbies shared while the server was public (unshareLobby), one after another; settled once they have. */
	private lobbyUnsharing: Promise<void> | undefined;
	/** The lobby rooms unshareLobby has unshared since the start, or tried to. */
	private readonly lobbyUnshared = new Set<string>();
	/**
	 * Live texts this instance holds, by the id in their `url`: in memory
	 * only, so an evicted or redeployed instance loses them, and the next one
	 * ends them (recoverLiveTexts). Bounded by the policy's `concurrent`.
	 */
	private readonly liveSessions = new Map<string, LiveSession>();
	/**
	 * Finished terminals' outputs kept in R2 (Store.finishLiveText), by key,
	 * most recently used last, up to TERMINAL_OUTPUT_CACHE_BYTES: what a
	 * broadcast or a history page puts back (withOutputs) without reading R2
	 * again for the terminals people are looking at.
	 */
	private readonly terminalOutputs = new Map<string, string>();
	/**
	 * The history tiers below this object's SQLite (src/history/config.ts:
	 * D1, then the cold tier, each where it is bound), where records past its
	 * limits go first (runHistory); none without one.
	 */
	private readonly history?: HistoryChain;
	/**
	 * History upkeep's lock and schedule (src/history/schedule.ts): what runs
	 * (a cycle, a job, rewrites), each under a lease, and whether a cycle is
	 * wanted, backing off after failures.
	 */
	private readonly historySchedule = new HistorySchedule();
	/** Whether the D1 tier has held history here (d1Missing), once read; undefined until then. */
	private d1Held: boolean | undefined;
	/** Whether this wake has warned that the scheduled backup has no store (runScheduledBackup). */
	private backupUnboundWarned = false;
	private terminalOutputCacheBytes = 0;
	/** Whether this instance has ended the live texts a lost one left open (recoverLiveTexts). */
	private liveRecovered = false;
	/**
	 * Whether this instance has read the stored deadline (alarmWorkDue): one
	 * claimed before a wake is known only from storage.
	 */
	private uploadDeadlineRead = false;
	/** The account-usage stop: the latest Cloudflare usage snapshot, and when to read the next. */
	private readonly accountUsage: AccountUsageMonitor;
	private readonly queues = new WeakMap<WebSocketConnection, Promise<void>>();
	/**
	 * Frames held for a connection while a sign-in that commits records is in
	 * flight (holdDeliveries), sent in order after its `auth` result. In
	 * memory: the object cannot hibernate while the handler awaits.
	 */
	private readonly held = new Map<WebSocketConnection, unknown[]>();
	/**
	 * Room IDs known to exist or not (false), so relaying activity needs no
	 * storage read: for one that exists, its parent (null for a top-level
	 * room) once a record showed it, else true. Lost on hibernation and
	 * refilled from listings, record broadcasts, and one lookup per unknown
	 * ID; bounded like the rooms table.
	 */
	private readonly knownRooms = new Map<string, string | null | boolean>();
	/** The top-level rooms' IDs, once read; kept current by room_set, and such rooms are never removed. */
	private topLevelRooms: string[] | undefined;
	/**
	 * When each frame the server processed in the last minute arrived, oldest
	 * first, for `globalFramesPerMinute`. In memory: a hibernating object has
	 * received nothing, so a reset window loses no spike.
	 */
	private readonly recentFrames: number[] = [];
	private sessionWorkTail: Promise<void> = Promise.resolve();
	/**
	 * Guest numbers reserved durably and not yet handed out: the next one, and
	 * one past the last. Both start at zero, so the first guest after a start
	 * or wake reserves a fresh block rather than reusing one it cannot see.
	 */
	private guestNext = 0;
	private guestLimit = 0;
	/** `push_register` requests per user (`registersPerUserMinute`), counted across reconnects. */
	private readonly pushRegisters = new MinuteRateLimit(PUSH_POLICY?.registersPerUserMinute ?? 1);
	/** `status` `mute` and `me` `status` changes per user (`mutesPerUserMinute`), counted across reconnects. */
	private readonly statusChanges = new MinuteRateLimit(PUSH_POLICY?.mutesPerUserMinute ?? 1);
	/** `status` changes to idle per connection (IDLE_CHANGES_PER_CONNECTION_MINUTE), by `connId`, in memory. */
	private readonly idleChanges = new MinuteRateLimit(IDLE_CHANGES_PER_CONNECTION_MINUTE);
	/**
	 * When each user's status was last announced, for `statusCoalesceSeconds`;
	 * at most RATE_LIMIT_KEYS, the least recently announced go first.
	 * Also kept in each connection's `pres.a`, so a wake loses only users who
	 * have no connection, whose next announcement may then come sooner.
	 */
	private readonly announcedAt = new Map<string, number>();
	/**
	 * When each relayed typing indicator runs out, by user and room
	 * (typingKey), so the stop that ends one is relayed outside the typing
	 * allowance: at most one free stop per relayed start. In memory, at most
	 * RATE_LIMIT_KEYS, the least recently started go first; a stop it no
	 * longer knows of (after a wake) counts as any typing update does.
	 */
	private readonly typingUntil = new Map<string, number>();
	/**
	 * Users whose last connection's close this object handled (touchPresence)
	 * and who have not signed in since, most recent last, at most
	 * RATE_LIMIT_KEYS. Several connections closing together (a browser
	 * quitting with several tabs) can each leave the runtime's list of
	 * sockets before the object handles any of their closes, so each is
	 * handled as the last, with its own attachment, which predates the
	 * departure: only the first counts, and the rest, finding the user here
	 * (or, after an eviction lost this, a change of theirs still owed to
	 * others), change nothing, so one departure settles one `seen` and owes
	 * one change. Cleared when they sign in (presenceSignedIn).
	 */
	private readonly departed = new Set<string>();
	/**
	 * When presence was last turned on with `/toggle` (seenFloor), read with
	 * the toggle (presenceMode), 0 for never.
	 */
	private presenceSince = 0;
	/**
	 * Wakes waiting `pushDelaySeconds` before they push (§4.9's suggested
	 * convention), in memory: a user who comes back (`idle: false`) or posts
	 * in the room meanwhile is dropped, and one attended when the wait ends
	 * is passed over. Each timer keeps the object awake until it fires; a
	 * wake lost with the instance is not pushed. At most MAX_PENDING_WAKES.
	 */
	private readonly pendingWakes = new Set<PendingWake>();
	/** Pushes claimed with an `unread` by this instance, so a sign-in can tell whether one came while it read (afterSignIn). */
	private unreadClaims = 0;
	/** Whether a key-value token move may be owed (settleTokenMovesLocked): unknown until read once after a wake. */
	private tokenMovesOwed: boolean | undefined;
	/**
	 * Each user's pushes for changes of their unread count that are not a
	 * message's (trigger `unread`, §4.9.2), waiting out
	 * `unreadCoalesceSeconds` (noteUnreadChange), in memory, only while
	 * their timer is pending (what must outlast it is on the connections,
	 * UnreadPushMark): one lost with the instance is not pushed. At most
	 * MAX_UNREAD_USERS.
	 */
	private readonly unreadPushes = new Map<string, UnreadPushes>();
	/** The wait between a user's `unread` pushes: `unreadCoalesceSeconds`, shortened by tests. */
	private unreadCoalesceMs = (PUSH_POLICY?.unreadCoalesceSeconds ?? 60) * 1_000;
	/** The earliest alarm time asked for (askPresenceAlarm), rounded, kept for a sign-in to ask again. */
	private presenceAlarmDue = Number.POSITIVE_INFINITY;
	/** While the alarm handler runs, which sets the next alarm itself when done. */
	private inAlarm = false;
	/**
	 * When the next waiting status change is due, alarm or not: with no
	 * connection that is told of changes, nothing needs it on time, so no
	 * alarm is set for it, and the next event sweeps it.
	 */
	private presenceDueAt = Number.POSITIVE_INFINITY;
	/** When attachments were last swept for status changes; 0 after a wake, so the first event sweeps. */
	private presenceSweptAt = 0;
	/** Status work runs one at a time; what a delivery failure starts meanwhile waits here. */
	private presenceBusy = false;
	private readonly presenceQueue: Array<() => void> = [];

	/** Push kind `webhook`'s signing keys (WEBHOOK_SIGNING_KEY), current first, imported as the object starts; undefined without webhooks. */
	private webhookSigning: WebhookSigningKey[] | undefined;
	/**
	 * Each webhook's calls waiting and its place (`since`), by endpoint ID, in
	 * memory (queueWebhook); a restart starts over. One goes with its webhook
	 * (pruneWebhookQueues).
	 */
	private readonly webhookQueues = new Map<string, WebhookQueue>();
	/** The newest verification of each webhook's url, by endpoint_id: a newer one replaces one still being retried (§4.9.4). */
	private readonly webhookVerifications = new Map<string, symbol>();
	/** Whether this instance has restarted the verifications a lost one left `verifying` (resumeWebhookVerifications). */
	private webhookVerificationsResumed = false;
	/** What ends the wait of each call waiting for a retry, by endpoint_id (webhookWait, retryWebhookNow). */
	private readonly webhookRetryWaits = new Map<string, Set<() => void>>();
	/** The in-memory connections that run a webhook response's frames (runWebhookFrames). */
	private readonly webhookSockets = new WeakSet<object>();
	/** The waits before each retry of a webhook call or verification (WEBHOOK_LIMITS.retryDelaysMs); tests shorten them. */
	private webhookRetryDelaysMs: readonly number[] = WEBHOOK_LIMITS.retryDelaysMs;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.runtimeEnv = env;
		this.config = loadConfig(env);
		// Records past this SQLite's limits go to the tiers below where they are
		// bound: D1 (HISTORY_D1), then the cold tier (HISTORY_BLOB).
		// The layout first: the Store is tiered exactly when the chain has tiers below it.
		const layout = historyLayout(env, this.config.limits);
		this.store = openStore(ctx, { ...asStoreConfig(this.config), tiered: layoutTiered(layout) });
		this.tokens = new TokenStore({ storage: ctx.storage, meter: this.store.meter, lock: (fn) => this.withSessionLock(fn) });
		this.accounts = new AccountAdmin(this.accountAdminHost());
		// ext:remote hook: the feature exists only with REMOTE_SELF.
		this.remote = this.config.remoteSelf ? new Federation(this.federationHost(this.config.remoteSelf)) : undefined;
		this.history = buildHistoryChain({
			layout, limits: this.config.limits, store: this.store.history, clock: { now: nowMs },
			track: (kind, method, call) => this.stalls.track(kind, method, call()),
			chunkIndex: (tier) => this.store.history.chunkIndex(tier),
			server: this.config.serverHost,
			serverUrl: this.archiveHeader().server,
		});
		// An overrun is observed, not fatal: the day's first is told, and a
		// breaker it opened is told by the tier evaluation that follows.
		this.store.ops.onOverrun = (notice) => {
			// The day's first, and an essential operation's at most once an hour (it never pauses).
			const essential = notice.essential && !notice.maintenance && this.claimTrip("server", `overrun:${notice.operation}`, nowMs());
			if (notice.firstToday || essential) {
				const users = notice.principals.map(principalUserId).filter((userId) => userId !== undefined);
				this.announce({ kind: "overrun", operation: notice.operation, message: notice.message, users, ...(notice.essential ? { essential: true } : {}) });
			}
			this.evaluateTier(nowMs());
		};
		// With what overran: the log line saying so may be sampled away.
		this.store.ops.onAccounting = (change, message) => recordMetric(this.runtimeEnv.METRICS, "accounting", message ? [change, message] : [change]);
		this.store.ops.actor = () => ACTOR.getStore()?.();
		this.accountUsage = new AccountUsageMonitor({
			env,
			persist: (snapshot, now) => this.store.ops.persistAccountUsageSnapshot(snapshot, now),
			waitUntil: (promise) => ctx.waitUntil(this.stalls.track("analytics", "", promise)),
			onStop: () => {
				for (const peer of this.ctx.getWebSockets()) {
					const state = connectionAttachment(peer);
					if (state) this.closePolicy(peer as WebSocketConnection, state, 1013, "Server account capacity reached; try later");
				}
			},
			// A fresh reading may stop the server or lift its stop: the tier says which.
			onSnapshot: () => this.evaluateTier(nowMs()),
		});
		this.webAuthn = new WebAuthnService(this.config);
		// Answered by the runtime without waking the object or reaching
		// webSocketMessage; the time of the last answer tells a live peer from
		// one that vanished without a close frame (see isStale).
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_REQUEST, PING_RESPONSE));
		// The webhook keys before any event: the server frame advertises their public halves.
		const webhookKeys = this.config.webhook?.signingKeys;
		if (webhookKeys) {
			void ctx.blockConcurrencyWhile(async () => {
				this.webhookSigning = await Promise.all(webhookKeys.map((key) => importWebhookSigningKey(key)));
			});
		}
		if (this.store.lifecycle.requiresReset()) {
			// Stored data from another schema version is wiped, not migrated. The
			// input gate holds every event until the fresh schema exists.
			void ctx.blockConcurrencyWhile(async () => {
				await this.store.lifecycle.resetStorage();
				this.accountUsage.restore(this.store.ops.accountUsageSnapshot());
				this.attackPauseRecord = null;
				console.warn(JSON.stringify({ event: "storage_schema_reset" }));
				this.applyAccess(false);
			});
		} else {
			this.store.lifecycle.initialize();
			this.accountUsage.restore(this.store.ops.accountUsageSnapshot());
			try { this.attackPauseRecord = parseAttackPause(this.store.admission.attackPause()); } catch { /* read at the first event instead */ }
			this.applyAccess(false);
			// A LOBBY_ROOM the store refuses keeps newcomers out from the first event.
			if (this.config.access === "lobby") this.checkLobbyRooms();
		}
	}

	async fetch(request: Request): Promise<Response> {
		this.stalls.event(() => this.awakeSnapshot());
		// The lobby room, once per start or wake (ACCESS=lobby), after the links
		// leave one shared while the server was public (unshareLobby).
		if (this.config.access === "lobby" && !this.lobbyReady) this.applyAccess();
		if (this.lobbyUnsharing) await this.lobbyUnsharing;
		// A live text streams for minutes by design: its requests are counted
		// in flight while the object answers them, not timed (a reader's
		// stream outlives its request: `live` in the awake snapshot counts it).
		const handler = refusedPath(request);
		const response = await this.stalls.track("handler", handler, this.fetchRequest(request), !handler.startsWith("live_"));
		// Each one an entry Worker request and an object request, billed whatever it answers.
		this.noteBurn("fetch", 1, response.status >= 400 ? 1 : 0);
		if (response.status >= 400) this.refusals.note("http", `${response.status} ${REFUSAL_MESSAGES.get(response) ?? ""}`.trim(), handler, nowMs());
		return response;
	}

	private async fetchRequest(request: Request): Promise<Response> {
		// Paused, everything is refused before any work.
		const paused = this.pausedUntil(nowMs());
		if (paused) {
			const response = responseError(503, "Server paused: unusual traffic; try later", paused - nowMs());
			response.headers.set(PAUSED_HEADER, String(paused));
			return response;
		}
		const path = new URL(request.url).pathname;
		if (path.startsWith(LIVE_WRITE_PATH) || path.startsWith(LIVE_READ_PATH)) return this.liveFetch(request, path);
		if (path.startsWith(SIGN_IN_PATH)) return this.signInFetch(request, path.slice(SIGN_IN_PATH.length));
		// ext:remote hook: an owner's webhook call for this server's mirror rooms (handleRemoteWake).
		if (path.startsWith(REMOTE_WAKE_PATH)) return this.remote ? this.remote.wake(path.slice(REMOTE_WAKE_PATH.length), request.headers, await request.text()) : responseError(404, "Not found");
		const status = isConnectionStatus(request);
		if (request.method !== "GET" || (!isUpgrade(request) && !status)) return responseError(400, "WebSocket upgrade required");
		// ext:remote hook: this instance's first connection reads each owner this server mirrors once.
		this.remote?.startup();
		const ipKey = trustedIpKey(request);
		if (!ipKey) return responseError(403, "Trusted client address unavailable");
		if (!this.config.admission) return responseError(503, "Server admission is closed");
		this.sweepPresence();
		this.accountUsage.noteActivity(nowMs());
		if (this.accountUsage.stops(nowMs())) return responseError(503, "Server account capacity reached", 300_000);
		const origin = request.headers.get("Origin");
		if (!isAllowedOrigin(this.config, origin)) return responseError(403, "Origin not allowed");
		const refused = ACTOR.run(() => [ipPrincipal(ipKey)], () => this.admit(ipKey, status));
		if (refused) return refused;
		const pair = new WebSocketPair();
		const server = pair[1] as WebSocketConnection;
		const endpoint = endpointOf(request);
		const prefixKey = this.config.email && trustedIpKey(request, INTERNAL_PREFIX_HEADER);
		const attachment: ConnectionAttachment = {
			v: 1,
			connId: randomId("c"),
			ipKey,
			...(prefixKey ? { prefixKey } : {}),
			tier: "pending",
			...(origin ? { origin } : {}),
			...(endpoint ? { endpoint } : {}),
			openedAt: nowMs(),
			// Which `server` frame it opens with, where that depends on who signs in (frameKind).
			...(this.config.access !== "public" ? { sv: this.frameKind("pre") } : {}),
			authDeadline: nowMs() + this.config.limits.authTimeoutSeconds * 1_000,
			pendingFrames: 0,
			pendingBytes: 0,
			policyViolations: [],
			historyInFlight: 0,
			frameTimes: [],
		};
		this.ctx.acceptWebSocket(server);
		writeAttachment(server, attachment);
		this.send(server, this.serverAnnouncement(origin, endpoint));
		// A welcome with the deployed version, before any auth (§3.2,
		// Appendix B): to this connection only, with no room_id, since the
		// client knows no rooms yet. A deploy closes every socket, so each
		// reconnect after one shows the new version.
		this.send(server, this.welcome());
		await this.rescheduleAlarm();
		return new Response(null, { status: 101, webSocket: pair[0] });
	}

	/**
	 * Admission's checks and its reservation, for `fetch`: a refusal, or
	 * undefined once the connection may be accepted. A connection status probe
	 * answers here. Runs as the address it admits (ACTOR).
	 */
	private admit(ipKey: string, status: boolean): Response | undefined {
		try {
			const sockets = this.ctx.getWebSockets();
			// A vanished peer's socket still takes a slot until the runtime lets go
			// of it, but it must not lock its own IP out of reconnecting.
			const now = nowMs();
			this.closeStale(now);
			const peers = sockets.filter(socket => !this.isStale(socket, now)).map(socket => connectionAttachment(socket)).filter(peer => peer?.ipKey === ipKey);
			// A full server may make room by closing an idle guest, but only for
			// an upgrade that passes every other check below (evicted last).
			const full = sockets.length >= this.config.limits.openConnections;
			// An address whose guest was just evicted does not evict another
			// (that tab coming back would turn every idle guest over in turn).
			const evictedHere = full && this.recentlyEvicted(ipKey, now);
			const idle = full && !evictedHere ? this.idlestGuest(sockets, now) : undefined;
			// That address alone is refused: without the full marker, so the entry
			// isolate does not refuse everyone else, whom an idle guest may yet admit.
			if (evictedHere) return responseError(429, "Server capacity reached", fullRetryMs());
			if (full && !idle) return serverFull();
			if (peers.length >= this.config.limits.connectionsPerIp ||
				peers.filter(peer => peer?.tier !== "registered").length >= this.config.limits.guestConnectionsPerIp) {
				return responseError(429, "Server capacity reached", 60_000);
			}
			if (status) {
				this.store.admission.checkConnectionBudget(nowMs());
				// This is advisory; the real upgrade still checks all admission gates.
				return Response.json({ available: true });
			}
			this.store.admission.reserveConnection({ ipKey, now: nowMs() });
			if (idle) this.closeIdleGuest(idle);
		} catch (error) {
			// A long refusal of a connection is a trip too; with no socket yet, it is only counted.
			const protocol = errorToProtocol(error);
			const retry = protocol.data?.retry_after;
			if (!status && protocol.name === "retry_after" && typeof retry === "number" && retry >= LONG_THROTTLE_SECONDS) {
				const trigger = tripTrigger(protocol);
				if (this.claimTrip(`ip:${ipKey}`, trigger, nowMs())) this.recordTrip(trigger, nowMs(), { method: "connect", retryAfter: retry });
			}
			return this.storeResponseError(error);
		}
		return undefined;
	}

	/**
	 * A full server makes room for a newcomer by closing the guest connection
	 * whose client said nobody attends it (`status` `idle`, §4.5) longest
	 * ago, once at least GUEST_IDLE_MS ago with no application frame since:
	 * a tab left in the background, never one being read. Closed with 4000 so
	 * a client reconnects when its user comes back, not at once. False when
	 * no guest is that idle. Registered users are never evicted.
	 */
	private evictIdleGuest(sockets: WebSocket[], now: number): boolean {
		const idle = this.idlestGuest(sockets, now);
		if (idle) this.closeIdleGuest(idle);
		return !!idle;
	}

	/** The guest connection idle longest, once past GUEST_IDLE_MS (evictIdleGuest). */
	private idlestGuest(sockets: WebSocket[], now: number): { socket: WebSocketConnection; state: ConnectionAttachment; at: number } | undefined {
		let idlest: { socket: WebSocketConnection; state: ConnectionAttachment; at: number } | undefined;
		for (const peer of sockets) {
			const state = connectionAttachment(peer);
			if (!state || state.closing || state.tier === "registered" || !state.idle) continue;
			const at = Math.max(state.idleAt ?? 0, state.lastFrameAt ?? 0);
			if (now - at >= GUEST_IDLE_MS && (!idlest || at < idlest.at)) idlest = { socket: peer as WebSocketConnection, state, at };
		}
		return idlest;
	}

	private closeIdleGuest(idle: { socket: WebSocketConnection; state: ConnectionAttachment }): void {
		const now = nowMs();
		if (this.evicted.size >= 4_096) for (const [key, at] of this.evicted) if (now - at >= GUEST_IDLE_MS) this.evicted.delete(key);
		if (this.evicted.size >= 4_096) this.evicted.clear();
		this.evicted.set(idle.state.ipKey, now);
		this.closePolicy(idle.socket, idle.state, 4000, "Idle guest connection closed to make room; reconnect when you're back");
	}

	/** Whether a guest from this address was evicted in the last GUEST_IDLE_MS (in memory). */
	private recentlyEvicted(ipKey: string, now: number): boolean {
		const at = this.evicted.get(ipKey);
		return at !== undefined && now - at < GUEST_IDLE_MS;
	}

	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		this.stalls.event(() => this.awakeSnapshot());
		let work: Promise<void>;
		try { work = this.socketMessage(ws, message); } catch (error) { work = Promise.reject(error); }
		// From arrival to done, the wait behind the socket's earlier frames included.
		return this.stalls.track("handler", "message", work);
	}

	private socketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const socket = ws as WebSocketConnection;
		this.noteBurn("message");
		if (this.pausedUntil(nowMs())) {
			const state = connectionAttachment(socket);
			if (state && !state.closing) this.closePolicy(socket, state, 1013, ATTACK_CLOSE_REASON);
			return Promise.resolve();
		}
		// Before the attachment is read: the sweep may write it. The sending
		// socket has just been heard, so the sweep never judges it stale.
		this.sweepPresence(nowMs(), socket);
		const attachment = connectionAttachment(socket);
		if (!attachment || attachment.closing) return Promise.resolve();
		// ext:remote hook: an owner's connection, on which this server is the link's client (Federation.ownerFrame).
		if (attachment.ownerLink !== undefined) return this.ownerFrame(socket, attachment, message);
		// The sign-in deadline holds whether or not the alarm that enforces it has run.
		if (attachment.tier === "pending" && attachment.authDeadline <= nowMs()) {
			this.closePolicy(socket, attachment, 1008, AUTH_TIMEOUT_REASON);
			return Promise.resolve();
		}
		this.accountUsage.noteActivity(nowMs());
		if (this.accountUsage.stops(nowMs())) {
			this.closePolicy(socket, attachment, 1013, "Server account capacity reached; try later");
			return Promise.resolve();
		}
		if (typeof message !== "string") {
			this.closePolicy(socket, attachment, 1003, "Binary application frames are not supported");
			return Promise.resolve();
		}
		if (message.length > this.config.limits.maxFrameBytes || utf8Bytes(message) > this.config.limits.maxFrameBytes) {
			this.closePolicy(socket, attachment, 1009, "Frame exceeds the maximum size");
			return Promise.resolve();
		}
		const now = nowMs();
		attachment.frameTimes = attachment.frameTimes.filter(time => time > now - 60_000);
		// A link's frames are limited by its own bucket instead (chargeFrame), and only its latest are kept (ext:remote).
		const link = this.remote !== undefined && this.isLinkConnection(attachment);
		if (!link && attachment.frameTimes.length >= this.config.limits.framesPerConnectionMinute) {
			this.closePolicy(socket, attachment, 1008, "Frame rate limit reached");
			return Promise.resolve();
		}
		attachment.frameTimes.push(now);
		if (link) attachment.frameTimes = attachment.frameTimes.slice(-this.config.limits.framesPerConnectionMinute);
		attachment.lastFrameAt = now;
		const bytes = utf8Bytes(message);
		if (attachment.pendingFrames >= this.config.limits.pendingFramesPerConnection || attachment.pendingBytes + bytes > this.config.limits.pendingBytesPerConnection) {
			this.closePolicy(socket, attachment, 1008, "Too many pending frames");
			return Promise.resolve();
		}
		attachment.pendingFrames += 1;
		attachment.pendingBytes += bytes;
		const active = this.markActive(attachment, "read", now);
		writeAttachment(socket, attachment);
		if (active) this.recordActive(active);
		const prior = this.queues.get(socket) ?? Promise.resolve();
		const actor = connectionActor(socket, attachment);
		const next = prior.catch(() => undefined).then(() => ACTOR.run(actor, () => this.processFrame(socket, message))).catch((error) => this.handleFrameFailure(socket, error)).finally(() => {
			this.maybeEvaluateTier(nowMs());
			const latest = connectionAttachment(socket);
			if (latest) {
				latest.pendingFrames = Math.max(0, latest.pendingFrames - 1);
				latest.pendingBytes = Math.max(0, latest.pendingBytes - bytes);
				writeAttachment(socket, latest);
			}
		});
		this.queues.set(socket, next);
		return next;
	}

	webSocketClose(ws: WebSocket, code = 1000): Promise<void> {
		this.stalls.event(() => this.awakeSnapshot());
		return this.stalls.track("handler", "close", this.socketClosed(ws, code));
	}

	private async socketClosed(ws: WebSocket, code: number): Promise<void> {
		const socket = ws as WebSocketConnection;
		this.sweepPresence();
		const attachment = connectionAttachment(socket);
		if (!attachment) return;
		const closed = attachment.closing === true;
		attachment.closing = true;
		writeAttachment(socket, attachment);
		try { socket.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
		if (!closed) ACTOR.run(() => attachmentPrincipals(attachment), () => this.connectionGone(attachment));
		await this.rescheduleAlarm();
	}

	webSocketError(ws: WebSocket): Promise<void> {
		this.stalls.event(() => this.awakeSnapshot());
		return this.stalls.track("handler", "error", this.socketFailed(ws));
	}

	private async socketFailed(ws: WebSocket): Promise<void> {
		const socket = ws as WebSocketConnection;
		this.sweepPresence();
		const attachment = connectionAttachment(socket);
		if (!attachment) return;
		const closed = attachment.closing === true;
		attachment.closing = true;
		writeAttachment(socket, attachment);
		try { socket.close(1011, "Connection failed"); } catch { /* already closed */ }
		if (!closed) ACTOR.run(() => attachmentPrincipals(attachment), () => this.connectionGone(attachment));
		await this.rescheduleAlarm();
	}

	alarm(): Promise<void> {
		this.stalls.event(() => this.awakeSnapshot());
		return this.stalls.track("handler", "alarm", this.alarmRun());
	}

	private async alarmRun(): Promise<void> {
		this.inAlarm = true;
		let done = false;
		try {
			await this.runAlarm();
			done = true;
		} finally {
			this.inAlarm = false;
			// A handler that threw before setting the next alarm still sets it,
			// so a presence change asked for meanwhile is not left without one.
			if (!done) await this.rescheduleAlarm();
		}
		// How long its writes take to become durable: what every reply waits
		// for before it leaves (the output gate), so a slow storage backend
		// shows here even when the handlers themselves are quick. Events are
		// delivered during this wait, so it comes after inAlarm is cleared: a
		// presence change meanwhile schedules its own alarm.
		// A failed flush is not this alarm's failure: its work is done and the next one set.
		await this.stalls.track("storage", "sync", Promise.resolve().then(() => this.ctx.storage.sync())).catch(() => undefined);
	}

	/**
	 * Marks a signed-in connection's user active today for `bucket` (`read`:
	 * a sign-in or any frame; `write`: a new message), once a day per
	 * connection, kept in its attachment so hibernation does not repeat it.
	 * Returns what to record when this is the day's first, for the caller to
	 * pass to recordActive once the attachment is written.
	 */
	private markActive(attachment: ConnectionAttachment, bucket: "read" | "write", now: number): ActiveMark | undefined {
		if (attachment.tier === "pending" || !attachment.userId || attachment.closing) return undefined;
		const day = utcDay(now);
		const field = bucket === "read" ? "activeDay" : "postedDay";
		if (attachment[field] === day) return undefined;
		attachment[field] = day;
		const tier = attachment.tier === "anonymous" ? "guest" : isBotId(attachment.userId) ? "bot" : "registered";
		return { bucket, tier, who: tier === "guest" ? attachment.ipKey : attachment.userId };
	}

	/**
	 * Records an `active` point. A user counts by user_id; a guest, whose id
	 * is new at each sign-in, by `g:` and an HMAC of its address key under a
	 * key derived from UPLOAD_SIGNING_KEY: stable across days for weekly and
	 * monthly counts, and unlike the address key itself (an unkeyed hash a
	 * candidate address can be checked against), not traceable to an address
	 * without the secret. Without that secret a guest is not recorded.
	 */
	private recordActive(mark: ActiveMark): void {
		if (mark.tier !== "guest") {
			recordMetric(this.runtimeEnv.METRICS, "active", [mark.bucket, mark.tier, mark.who]);
			return;
		}
		const secret = this.runtimeEnv.UPLOAD_SIGNING_KEY;
		if (!secret || !this.runtimeEnv.METRICS) return;
		this.activeGuestKey ??= crypto.subtle.importKey("raw", new TextEncoder().encode(`apron active guests v1\u0000${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		void this.activeGuestKey
			.then((key) => crypto.subtle.sign("HMAC", key, new TextEncoder().encode(mark.who)))
			.then((digest) => recordMetric(this.runtimeEnv.METRICS, "active", [mark.bucket, "guest", `g:${base64UrlEncode(new Uint8Array(digest).slice(0, 16))}`]))
			.catch(() => undefined);
	}

	/**
	 * What an `awake` report counts besides the waits in flight
	 * (src/stalls.ts): open sockets, and of them guests (`anonymous`) and
	 * those not signed in yet (`pending`, and `overdue` past their sign-in
	 * deadline), so an influx of visitors tells from a stall; sockets this
	 * object closed that the runtime still lists (`closing`), with the
	 * minutes since the oldest of them opened (`closing_min`): a client lost
	 * during its upgrade leaves one that may never get a close event; live
	 * texts, and pushes waiting out their delay.
	 */
	private awakeSnapshot(): AwakeSnapshot {
		const now = nowMs();
		const sockets = this.ctx.getWebSockets();
		let anonymous = 0;
		let pending = 0;
		let overdue = 0;
		let closing = 0;
		let oldestClosing = now;
		for (const socket of sockets) {
			const state = connectionAttachment(socket as WebSocketConnection);
			if (!state) continue;
			if (state.closing) {
				closing += 1;
				oldestClosing = Math.min(oldestClosing, state.openedAt ?? now);
			} else if (state.tier === "anonymous") anonymous += 1;
			else if (state.tier === "pending" && state.ownerLink === undefined) {
				pending += 1;
				if (state.authDeadline <= now) overdue += 1;
			}
		}
		return {
			sockets: sockets.length, anonymous, pending, overdue, closing,
			closing_min: closing ? Math.max(1, Math.round((now - oldestClosing) / 60_000)) : 0,
			live: this.liveSessions.size, wakes: this.pendingWakes.size,
		};
	}

	private async runAlarm(): Promise<void> {
		this.alarmKnown = false;
		// Light or full, the alarm that fired is gone once this returns.
		this.store.lifecycle.alarmFired();
		const now = nowMs();
		this.noteBurn("alarm");
		this.sweepPresence(now);
		// ext:remote hook: each owner this server mirrors is read now and then, in case a webhook call was lost.
		// A new instance knows no deadline yet: its first alarm reads them, and sets the next.
		if (this.remote && (this.deadlines.remote.at === undefined || this.deadlines.remote.passed(now))) {
			this.deadlines.remote.clear();
			await this.remote.onAlarm(now).catch(() => undefined);
		}
		// An alarm that only announced waiting status changes stops here: the
		// usage refresh, sweeps and cleanup below run on the alarms that have
		// their own work, as they did before presence used the alarm.
		const full = this.alarmWorkDue(now);
		recordMetric(this.runtimeEnv.METRICS, "alarm", [full ? "full" : "light"]);
		this.checkDatabaseSize(now, full);
		// Every alarm, light or full: what fell due on a connection needs only its attachment.
		this.runConnectionDeadlines(now);
		this.maybeEvaluateTier(now);
		if (!full) {
			await this.rescheduleAlarm();
			return;
		}
		await this.stalls.track("analytics", "", this.accountUsage.refresh(now, false));
		if (now >= this.nextSessionSweepAt) {
			try {
				// A full batch may have left more behind; sweep again on the next alarm.
				const sessions = await this.sweepSessions(now);
				const full = await this.sweepSignIn(now) || sessions;
				this.nextSessionSweepAt = full ? 0 : now + SESSION_SWEEP_INTERVAL_MS;
				// A quiet server's full alarms may be a day apart: come back soon for the rest.
				if (full) this.maintenanceSoon(now);
			} catch { /* retried on the next alarm */ }
		}
		try {
			const idleMs = botIdleMs(this.config.dormantAccountDays);
			for (const userId of this.store.accounts.idleBots({ now, before: now - idleMs, limit: 4, intervalMs: BOT_SWEEP_INTERVAL_MS, graceMs: idleMs }) ?? []) {
				// A bot its webhook calls, or will once verified, stays signed in however rarely it is called
				// (recipes/bot.md): it counts as active instead. Not one paused, stopped after its calls failed,
				// or failing its verification.
				if (this.store.webhooks?.of(userId).some((hook) => webhookCallable(hook) || hook.state === "verifying")) {
					this.store.accounts.markBotActive(userId, now);
					continue;
				}
				await this.expireBot(userId);
			}
		} catch { /* a bot not yet signed out is found again by the next sweep */ }
		if (this.deadlines.maintenance.passed(now)) this.deadlines.maintenance.clear();
		if (now >= this.upkeepAt) await this.upkeepAccounts(now);
		// Records about to leave this SQLite are copied to the tier below first.
		if (this.history) await this.runHistory(now);
		await this.runScheduledBackup(now);
		let result: ReturnType<Lifecycle["runCleanup"]> | undefined;
		try {
			result = this.store.lifecycle.runCleanup(now, { copyWaitMs: this.copyWaitMs() });
		} catch {
			// A metered maintenance failure is deferred. Do not spin an alarm loop.
			// The floor may already be durable even if a physical deletion failed,
			// so send every room's current record below.
		}
		// Committed removals need no store access; tell their members before any
		// listing that could fail on an exhausted budget.
		const uploads = this.store.uploads;
		if (uploads) {
			try {
				await this.runMutation(async () => {
					const expired = uploads.expirePending(now);
					await this.broadcastRecords(expired.broadcasts);
					this.deleteMedia(expired.deletedUploads);
					this.deadlines.uploads.set(expired.next);
					this.uploadDeadlineRead = true;
				});
				// A full batch may have left more behind: sweep again shortly rather
				// than a cleanup interval later, so released bytes do not pile up.
				const swept = uploads.cleanup(now);
				// Expired files and avatars go from R2 too, not only by its lifecycle rules.
				this.deleteMedia(swept.deleted);
				if (swept.count >= UPLOAD_SWEEP_BATCH) {
					this.deadlines.uploads.soonest(now + 1_000);
				}
			} catch { /* a metered maintenance failure is retried on the next alarm */ }
		}
		if (this.store.liveText) {
			// Recovered only once the expiry ran: a failure (the maintenance budget
			// run out) leaves the lost texts to the next alarm or live request.
			try {
				await this.expireLive(now);
				this.liveRecovered = true;
			} catch { /* a metered maintenance failure is retried on the next alarm */ }
		}
		// Records left this SQLite: the tiers below may now let theirs go.
		if (this.history && result?.deleted_records) await this.runHistory(now);
		const removed = result?.removed_rooms ?? [];
		for (const roomId of removed) this.noteRoom(roomId, false);
		if (removed.length) this.removeRooms(removed);
		if (!result || result.history_floor !== result.previous_floor) {
			try {
				// Only rooms whose history_log_id moved need a new record.
				const rooms = this.store.rooms.list(nowMs(), {
					maintenance: true,
					withPrivate: true,
					...(result ? { changedSinceFloor: Number(result.previous_floor) } : {}),
				});
				this.announceUpdated(rooms);
			} catch { /* announcement also requires capacity; clients see the floor on their next history page */ }
		}
		await this.rescheduleAlarm();
	}

	/**
	 * Acts on each connection's deadlines that have passed (connectionDeadlines):
	 * closes a connection that never signed in, or one whose webhook call's
	 * token expired, drops an expired passkey challenge, and writes read
	 * cursors held for a minute.
	 */
	private runConnectionDeadlines(now: number): void {
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			const attachment = connectionAttachment(socket);
			if (!attachment) continue;
			const due = new Set(connectionDeadlines(attachment).filter(([, at]) => at <= now).map(([kind]) => kind));
			if (due.has("auth")) {
				// One that never sent a frame, not even an answered ping, may have
				// lost its client during the upgrade (closeAbandoned should have
				// closed it first): counted apart, as `silent`.
				// frameTimes is empty until the first frame (it is pruned only as
				// new frames come), as lastFrameAt is unset.
				const silent = attachment.frameTimes.length === 0 && !this.ctx.getWebSocketAutoResponseTimestamp(socket);
				this.closePolicy(socket, attachment, 1008, AUTH_TIMEOUT_REASON, silent ? "silent" : "");
				continue;
			}
			if (due.has("webhook")) {
				// Its read cursors are written as a closing connection's are (connectionGone).
				this.closePolicy(socket, attachment, 1008, WEBHOOK_TOKEN_EXPIRED_REASON);
				continue;
			}
			if (due.has("challenge")) {
				delete attachment.challenge;
				writeAttachment(socket, attachment);
			}
			if (due.has("reads")) this.flushReads(attachment, now, socket);
		}
	}

	/**
	 * Whether an alarm has server work besides announcing status changes and
	 * its connections' own deadlines (runConnectionDeadlines, done on every
	 * alarm): an upload deadline (read from storage once after a wake, which
	 * forgets it), a live text's, maintenance, or storage cleanup
	 * (Store.cleanupDue).
	 */
	private alarmWorkDue(now: number): boolean {
		// History upkeep: a cycle that asked to go on, or a `/purge` or
		// `/rename` the tiers below have yet to apply, read once a wake.
		if (this.history && this.historySchedule.workDue(now, () => this.store.history.rewrites(now).length > 0)) return true;
		const uploads = this.store.uploads;
		if (uploads && !this.uploadDeadlineRead) {
			try {
				const stored = uploads.nextDeadline(now);
				if (stored !== undefined) this.deadlines.uploads.soonest(stored);
				this.uploadDeadlineRead = true;
			} catch {
				return true;
			}
		}
		if (this.deadlines.uploads.passed(now)) return true;
		// Live texts that a lost instance left open, read once (recoverLiveTexts), or one past its deadline.
		const liveText = this.store.liveText;
		if (liveText && !this.liveRecovered) {
			try {
				if (liveText.open(now).length > 0) return true;
				this.liveRecovered = true;
			} catch {
				return true;
			}
		}
		if (this.deadlines.live.passed(now)) return true;
		if (this.deadlines.maintenance.passed(now)) return true;
		return this.store.lifecycle.cleanupDue(now);
	}

	private storeResponseError(error: unknown): Response {
		const protocol = errorToProtocol(error);
		const status = protocol.name === "retry_after" ? 429 : protocol.name === "denied" ? 403 : 503;
		const retry = protocol.data?.retry_after;
		const message = protocol.data?.reason === "daily_budget" ? "Daily server capacity reached" : protocol.message;
		// A 503 without its own delay still asks clients to wait, so an outage
		// is not met with every client retrying at once.
		const response = responseError(status, message, typeof retry === "number" ? retry * 1_000 : status === 503 ? UNAVAILABLE_RETRY_MS : undefined);
		// The refusal metric keeps a `retry_after`'s message, which names a limit, and only the name of
		// any other: those messages may name users, ids or fields (noteRefusal).
		return protocol.name === "retry_after" ? response : remembered(response, protocol.name);
	}

	/**
	 * `server.push` (§4.9): each kind this server offers, with its public
	 * configuration and the triggers it supports (§4.9.2). `webpush` carries
	 * the VAPID key browsers subscribe with, and `joined` only for a
	 * connection whose user may push for it (wakesJoined), since a server
	 * advertises only the triggers it implements. `webhook`, where WEBHOOK_SIGNING_KEY is set,
	 * carries the `whpk_` keys that sign its calls, its triggers (`joined`
	 * for every bot, which alone may register one, and `reactions`, which
	 * web push does not offer) and its modes; and with
	 * extension `ext:remote` on, `records`, which only a link registers here
	 * (mode `thin`, handleLinkWebhook): the protocol lets a server ignore a
	 * trigger it does not support for the user (§4.9.2).
	 */
	private pushConfiguration(wakeJoined: boolean): Record<string, unknown> {
		const push: Record<string, unknown> = {};
		if (this.config.push) {
			const triggers = Object.keys(WAKE_SCOPES).filter((trigger) => wakeJoined || trigger !== "joined");
			push.webpush = { vapid_key: this.config.push.publicKey, triggers };
		}
		if (this.webhookSigning) {
			push.webhook = { signature_keys: this.webhookSigning.map((key) => key.publicText), triggers: [...WEBHOOK_TRIGGERS, ...(this.remote ? ["records"] : [])], modes: [...WEBHOOK_MODES] };
		}
		return push;
	}

	private serverAnnouncement(origin: string | null, endpoint: string | undefined, wakeJoined = false, view: ServerView = "pre"): Record<string, unknown> {
		const limits = this.config.limits;
		const presence = this.presenceMode();
		// Before sign-in where nobody comes in by themselves (`private`, or a
		// closed lobby), the frame says nothing of the rooms: no description
		// read from one, no emoji catalog, no `ext`.
		const closed = view === "pre" && !this.selfSignUp();
		const kind = this.frameKind(view);
		const emoji = closed ? undefined : this.emojiCatalogUrl();
		// A user the lobby holds, or anyone before sign-in while it is open, reads the lobby's description.
		const lobbyRoom = this.lobby()?.defaultRoom;
		const general = closed ? undefined : kind === "lobby" && lobbyRoom !== undefined ? this.roomDescription(lobbyRoom) : this.generalDescription();
		const server = originOfEndpoint(endpoint);
		const external = this.config.externalSignIn && server !== undefined && this.pageServes(server);
		const externalWays = external ? this.externalWays(server) : [];
		const passkeys = this.passkeysOfferedTo(origin, endpoint);
		const signUp = this.selfSignUp();
		// Explicitly the room description read above as the fallback: none where nothing is read from a room.
		const metadata = this.serverMetadata({ description: general });
		const lobbyIsDescription = kind === "lobby" && metadata.description !== undefined && metadata.description === roomServerDescription(general);
		// Extension `ext:auth_external`: `external`'s ways, which a begin's `prefer` opens the page on; how to sign in, so
		// sent where the frame says nothing of the rooms too.
		const authExternal = externalWays.length > 1 ? { auth_external: { options: externalWays } } : {};
		return {
			method: "server",
			params: {
				// The protocol version, the implementation string, and the
				// capabilities (§3.1).
				apron: 11,
				agent: "apron-cloudflare-demo/11",
				capabilities: [
					"history", "edit", "rooms", "reactions", "command",
					...(this.activityOn() ? ["activity"] : []),
					...(this.uploadsOn() ? ["embed:upload"] : []),
					// Live text (§4.8.3): terminals and appends, while configured and on.
					...(this.liveTextOn() ? ["embed:terminal", "embed:append"] : []),
					// The user `status` chosen with `me`, idle connections and mutes,
					// which decide pushes (§4.9, §4.5).
					...(this.config.push ? ["status"] : []),
					// The `ext` clients write on users, messages, and rooms is kept,
					// and writes merge it one level deep (§4.13).
					"ext",
					// This server's extensions: `ext.settings` below, `ext.limits`
					// on `retry_after` errors (limitData), `ext.media` below where
					// uploads are configured, and `ext.permissions` on `you`
					// (permissions).
					"ext:settings", "ext:limits",
					...(this.config.uploads ? ["ext:media"] : []),
					"ext:permissions",
					// The `command`s each user may run, as `/help` lists them (handleCommandList).
					"ext:command_list",
					// Mentioned users may save the text its sender shares (Store.commitMessage).
					"ext:editors",
					// Custom emoji (ext:emoji), once an admin has added one.
					...(emoji ? ["ext:emoji"] : []),
					// ext:remote hook: shared rooms and their mirrors (src/remote/), with REMOTE_SELF only.
					...(this.remote ? ["ext:remote"] : []),
					// Filters of a webhook's trigger `reactions` (pushFiltersParam), where webhooks are on.
					...(this.webhookSigning ? ["ext:push_filters"] : []),
					// With `external`, this server is its own authorization server
					// with the standard OAuth parts (ext:oauth): the metadata, the
					// token endpoint (tokenEndpoint), and CORS on both.
					...(external ? ["ext:oauth"] : []),
					// Its ways, where there are two or more (ext:auth_external): a passkey, Ethereum, Bluesky.
					...(externalWays.length > 1 ? ["ext:auth_external"] : []),
				],
				// Passkeys where they are offered: in the client on AUTH_PASSKEY_RP_ORIGINS, and
				// through the passkey page for every client where the host serves it;
				// tokens from anywhere (bots, invites, sessions from the page).
				// `email` only with AUTH_EMAIL_FROM; `external` only with
				// AUTH_EXTERNAL, for clients that implement nothing else.
				// No `guest` where nobody comes in by themselves (selfSignUp).
				auth: [...(passkeys ? ["webauthn"] : []), ...(this.config.email ? ["email"] : []), "token", ...(external ? ["external"] : []), ...(signUp ? ["guest"] : [])],
				// Schemes that create an account (§3.2): a passkey registration (or
				// `external`, whose page can create one), an address that no
				// account holds, and a token only as an
				// admin's sign-up invite (`/invite-code`); other tokens sign in to
				// existing users. A guest is a throwaway identity for one
				// connection, not an account, so `guest` is listed only in `auth`.
				// Where nobody comes in by themselves, only the invite link (`token`).
				signup: signUp ? [...(passkeys ? ["webauthn"] : []), ...(this.config.email ? ["email"] : []), "token", ...(external ? ["external"] : [])] : ["token"],
				// External sign-in's one way, where its page has only one (ext:auth_external): its name, as a label (§3.2).
				...(externalWays.length === 1 ? { labels: { external: externalWays[0].label } } : {}),
				// For the sign-in screen (§3.2); the `~private` welcome below goes in a room.
				// Where the lobby's description is already the frame's description,
				// no `welcome` at all: neither it again nor a generated one beside it.
				// (There is no operator-set welcome to keep: `welcome` is a room's
				// description or generated.)
				...(lobbyIsDescription ? {} : { welcome: general ?? this.signInWelcome() }),
				// What the server is, for lists of servers (§3.1): what admins set
				// with `/server`, else SERVER_TITLE, SERVER_DESCRIPTION and
				// SERVER_AVATAR (config.ts), else for the description the room
				// description read above (`general`'s, the lobby's, or none).
				...metadata,
				// Answered by the runtime without waking the object (see PING_REQUEST).
				ping: limits.pingSeconds,
				// Push (§4.9): each kind's configuration with the triggers it
				// supports (pushConfiguration).
				...(this.config.push || this.webhookSigning ? { push: this.pushConfiguration(wakeJoined) } : {}),
				// The optional `status` values `me` accepts (§3.1, §4.5), only while
				// others are shown them: with presence off a choice is still kept,
				// but nobody sees `dnd` or `invisible`, so clients offer neither.
				...(presence ? { status: [...OPTIONAL_STATUS_CHOICES] } : {}),
				// Extension `ext:settings` (EXTENSIONS.md): server-wide settings.
				// `read_cursors`: an `activity` `read_message_id` is kept; a
				// registered user's are, with `activity` (handleActivity), so
				// `false` only without it. `read_receipts`: where a member's
				// cursor is shown to the room's other members, `"private"`
				// (private rooms only) with `activity`, else `false`.
				// `private_rooms`: the most private rooms one user may be in.
				// What each user may do is in `you` (permissions).
				// Nothing of it before sign-in where nobody comes in by themselves, but for how to sign in (`auth_external`).
				...(closed ? (externalWays.length > 1 ? { ext: authExternal } : {}) : { ext: {
					settings: { read_cursors: this.activityOn(), read_receipts: this.activityOn() ? "private" : false, private_rooms: this.config.limits.privateMembershipsPerUser },
					...(this.config.uploads ? { media: this.mediaSettings(this.config.uploads) } : {}),
					// Extension `ext:emoji`: where clients fetch the catalog, which
					// changes with it (publishEmoji).
					...(emoji ? { emoji: { catalog_url: emoji } } : {}),
					...authExternal,
				} }),
			},
		};
	}

	/**
	 * The ways `/oauth/authorize` on `origin` signs in (ext:auth_external), in
	 * its order: a passkey, then Ethereum (AUTH_SIWE) and Bluesky
	 * (AUTH_BLUESKY, where this origin has a Bluesky client), each by an
	 * `id` that a begin's `prefer` and the page's `provider` name.
	 */
	private externalWays(origin: string): Array<{ id: ExternalWay; label: string }> {
		return [
			...(this.config.passkeyPage ? [{ id: "passkey" as const, label: "Passkey" }] : []),
			...(this.config.siweSignIn ? [{ id: "ethereum" as const, label: "Ethereum" }] : []),
			...(this.config.blueskySignIn && blueskyClient(origin) !== undefined ? [{ id: "bluesky" as const, label: "Bluesky" }] : []),
		];
	}

	/**
	 * Which `server` frame a view gets, by what differs between them: `full`
	 * in `public` (one frame for everyone); `closed` before sign-in where
	 * nobody comes in by themselves (`private`, a closed lobby); `lobby` for
	 * a user the lobby holds, and before sign-in while it is open (the
	 * lobby's description); `member` for anyone else (`general`'s).
	 */
	private frameKind(view: ServerView): string {
		if (this.config.access === "public") return "full";
		if (view === "member") return "member";
		if (view === "pre") return this.selfSignUp() ? (this.config.access === "lobby" ? "lobby" : "member") : "closed";
		return "lobby";
	}

	/** Which `server` frame a connection gets now (ServerView). */
	private viewOf(state: ConnectionAttachment): ServerView {
		return state.tier === "pending" ? "pre" : this.restricted(state) ? "restricted" : "member";
	}

	/**
	 * The server's `title`, `description` and `avatar` (§3.1): each as an
	 * admin set it with `/server`, else as the deployment's variable sets it,
	 * else none, but for the description, which is then the default room
	 * `general`'s (`general`, read by the caller where it has it), when that
	 * one is within the description rules. The stored ones are read once
	 * after a wake; while that read cannot be afforded, the variables apply.
	 */
	private serverMetadata(room: { description: string | undefined } | "general" = "general"): ServerMetadata {
		const metadata: ServerMetadata = { ...this.config.server, ...this.storedServerMetadata() };
		// The room whose description is the fallback: `general`'s by default,
		// else the one given, whose `undefined` means no fallback at all.
		const fallbackFrom = room === "general" ? this.generalDescription() : room.description;
		const fallback = metadata.description === undefined ? roomServerDescription(fallbackFrom) : undefined;
		return fallback ? { ...metadata, description: fallback } : metadata;
	}

	/** The server's name on its sign-in pages and in its emails: `/server title`, else SERVER_TITLE, else AUTH_PASSKEY_RP_NAME. */
	private serverTitle(): string {
		return { ...this.config.server, ...this.storedServerMetadata() }.title ?? this.config.rpName;
	}

	/** What admins set with `/server`, or nothing while it cannot be read. */
	private storedServerMetadata(): StoredServerMetadata {
		try {
			return this.store.server.metadata(nowMs());
		} catch {
			return {};
		}
	}

	/**
	 * Extension `ext:media` (EXTENSIONS.md): the origin uploads are served
	 * from, where it is not this server's own, and while uploads are on, the
	 * types a write keeps (sniffImage and, for attachments, sniffAudio and,
	 * where the media origin is never sniffed, sniffText), each
	 * with its largest size, for attachments, avatars, and this server's
	 * `emoji` (`/emoji add`). No `max_side` is sent: images are kept as
	 * written, never scaled.
	 */
	private mediaSettings(uploads: NonNullable<RuntimeConfig["uploads"]>): Record<string, unknown> {
		const sized = (types: readonly string[], maxBytes: number) => Object.fromEntries(types.map((type) => [type, { max_bytes: maxBytes }]));
		return {
			...(uploads.mediaOrigin !== uploads.publicOrigin ? { origins: [uploads.mediaOrigin] } : {}),
			...(this.uploadsOn() && UPLOAD_POLICY ? {
				upload: sized(attachmentTypes(uploads), UPLOAD_POLICY.maxFileBytes),
				avatar: sized(IMAGE_TYPES, UPLOAD_POLICY.maxAvatarBytes),
				emoji: sized(IMAGE_TYPES, UPLOAD_POLICY.maxEmojiBytes),
			} : {}),
		};
	}

	/**
	 * The custom emoji catalog's URL (extension `ext:emoji`), where uploads
	 * are configured and the catalog has an emoji; undefined too when its
	 * one read after a wake cannot be afforded.
	 */
	private emojiCatalogUrl(): string | undefined {
		if (!this.config.uploads) return undefined;
		try {
			return this.store.server.emojiCatalog(nowMs())?.url;
		} catch {
			return undefined;
		}
	}

	/** Whether this origin is offered passkeys (§4.10) and their session tokens. */
	private passkeysOffered(origin: string | null): boolean {
		return origin !== null && this.config.rpOrigins.includes(origin);
	}

	/**
	 * `general`'s description, which `server.welcome` shows when set, so the
	 * sign-in screen says what the room's members chose. Undefined when it has
	 * none or its read cannot be afforded.
	 */
	private generalDescription(): string | undefined {
		return this.roomDescription(ROOM_ID);
	}

	/** A room's description, or undefined when it has none or its read cannot be afforded. */
	private roomDescription(roomId: string): string | undefined {
		try {
			return this.store.rooms.get(roomId, nowMs())?.description;
		} catch {
			return undefined;
		}
	}

	/**
	 * `server.welcome` (§3.2) while `general` has no description: how this
	 * demo's guests, sign-ins, invites and bot tokens fit together, for the
	 * sign-in screen. The same for every connection: the ways it can sign in
	 * with are the client's to show, from `auth` and `signup`.
	 */
	private signInWelcome(): string {
		if (this.config.access !== "public" && !this.selfSignUp()) {
			return "**This server is invite-only.** Sign in, or join with an invite link from an admin; add another way to sign in once you're in, so you can sign in again without it.";
		}
		if (this.config.access === "lobby") {
			return "**Welcome to the Public Lobby.** Introduce yourself there as a guest; an admin or moderator can welcome you in. Register to keep your place, or sign in if you have an account.";
		}
		const guests = this.config.guestPosting ? "Guests can post under a new name each visit." : "Guests can read along.";
		const invites = "An admin's invite token also creates an account; add another way to sign in once you're in, so you can sign in again without it.";
		return `**Apron public demo.** ${guests} **Sign in or register** to post, react, and start threads. ${invites} Bots sign in with a token their owner gets from \`/invite-bot\`.`;
	}

	/** The `~private` welcome, after the `server` frame; where guests only read, it says so (Appendix B). */
	private welcome(): Record<string, unknown> {
		const lines = [`Welcome to Apron Chat. Server version: \`${this.serverVersion()}\``];
		if (this.config.access !== "public") {
			lines.push(!this.selfSignUp() ? "This server is invite-only: sign in, or use an invite link."
				: this.config.guestPosting ? "Guests see the Public Lobby. Introduce yourself there; an admin or moderator can welcome you in."
				: "Guests see the Public Lobby, and can read it; an admin or moderator can welcome you in.");
		} else if (!this.config.guestPosting) lines.push("Guests can read. *Sign in or register* to participate.");
		return { method: "message", params: { from: { ...PRIVATE_IDENTITY }, body: { text: lines.join("\n\n"), format: "markdown" } } };
	}

	/** The deploy's tag (`wrangler deploy --tag`), else the start of its version ID. */
	private serverVersion(): string {
		const version = this.runtimeEnv.CF_VERSION_METADATA;
		return version?.tag || version?.id?.slice(0, 8) || "unknown";
	}

	private send(socket: WebSocketConnection, value: unknown): boolean {
		if (!openSocket(socket) || connectionAttachment(socket)?.closing) return false;
		try {
			socket.send(jsonString(value));
			return true;
		} catch {
			const attachment = connectionAttachment(socket);
			if (attachment) this.closePolicy(socket, attachment, 1011, "Delivery failed; reconnect to recover");
			return false;
		}
	}

	private reply(socket: WebSocketConnection, request: RequestFrame, result: unknown): void {
		if (request.id !== undefined) this.send(socket, protocolReply(request.id, result));
	}

	private fail(socket: WebSocketConnection, request: RequestFrame | null, error: ProtocolError): void {
		this.noteRefusal(request, error);
		if (request && request.id === undefined) return;
		this.send(socket, protocolError(request?.id, error));
		const retry = error.data?.retry_after;
		if (error.name === "retry_after" && typeof retry === "number" && retry >= LONG_THROTTLE_SECONDS) this.noteTrip(socket, request, error, retry);
	}

	/**
	 * Counts a JSON-RPC error for the refusal metric: a `retry_after` by its
	 * message (which names the limit, never an amount) and `data.reason`;
	 * any other error by its name alone, since `denied` and `too_large`
	 * messages may name users, ids or fields. The method is kept only when
	 * the server knows it, so a client cannot write arbitrary text.
	 */
	private noteRefusal(request: RequestFrame | null, error: ProtocolError): void {
		const reason = error.name === "retry_after"
			? `${error.message}${typeof error.data?.reason === "string" ? ` (${error.data.reason})` : ""}`
			: error.name;
		const method = request?.method;
		const detail = method === undefined ? "" : REQUEST_METHODS.has(method) || notificationOnly(method) ? method : "other";
		this.refusals.note("error", reason, detail, nowMs());
	}

	/**
	 * A user ran into a long refusal (LONG_THROTTLE_SECONDS or more): tells
	 * them once an hour per trigger on this connection, in a `~private`
	 * notice saying what happened and how to report it, and logs and counts
	 * it then (`throttle_tripped`, the `throttle` metric, and
	 * Store.noteThrottleTrip for `/status`). Repeats within the hour are
	 * refused as usual, unannounced and uncounted, so a client retrying in a
	 * loop costs no more than one.
	 */
	private noteTrip(socket: WebSocketConnection, request: RequestFrame | null, error: ProtocolError, retrySeconds: number): void {
		const attachment = connectionAttachment(socket);
		if (!attachment) return;
		const now = nowMs();
		const trigger = tripTrigger(error);
		if (!this.claimTrip(`conn:${attachment.connId}`, trigger, now)) return;
		const roomId = typeof request?.params?.room_id === "string" && request.params.room_id ? request.params.room_id : ROOM_ID;
		this.sendNotice(socket, roomId, tripNotice(error, trigger, retrySeconds, now));
		this.recordTrip(trigger, now, { method: request?.method, user: attachment.userId, retryAfter: retrySeconds });
	}

	/** Whether `key` has not been told of `trigger` within TRIP_NOTICE_MS, claiming it if so. */
	private claimTrip(key: string, trigger: string, now: number): boolean {
		const seen = `${key} ${trigger}`;
		const last = this.trips.get(seen);
		if (last !== undefined && now - last < TRIP_NOTICE_MS) return false;
		if (this.trips.size >= 4_096) {
			for (const [entry, at] of this.trips) if (now - at >= TRIP_NOTICE_MS) this.trips.delete(entry);
			if (this.trips.size >= 4_096) this.trips.clear();
		}
		this.trips.set(seen, now);
		return true;
	}

	/** Logs and counts one trip; neither ever throws. */
	private recordTrip(trigger: string, now: number, details: { method?: string; user?: string; retryAfter: number }): void {
		console.warn(JSON.stringify({ event: "throttle_tripped", trigger, ...details }));
		recordMetric(this.runtimeEnv.METRICS, "throttle", [trigger, details.method ?? ""], 1);
		try { this.store.admission.noteThrottleTrip(trigger, now); } catch { /* the log and metric still hold it */ }
	}

	private closePolicy(socket: WebSocketConnection, attachment: ConnectionAttachment, code: number, reason: string, detail = ""): void {
		const closed = attachment.closing === true || connectionAttachment(socket)?.closing === true;
		attachment.policyViolations = [...attachment.policyViolations.filter((at) => at > nowMs() - 60_000), nowMs()];
		attachment.closing = true;
		writeAttachment(socket, attachment);
		try { socket.close(code, reason.slice(0, 120)); } catch { /* already closed */ }
		// A webhook answer's connection (WebhookSocket) was never the user's: its close changes no status.
		if (!closed && !this.webhookSockets.has(socket)) {
			this.refusals.note("close", `${code} ${reason}`, detail, nowMs());
			this.connectionGone(attachment);
		}
	}

	private handleFrameFailure(socket: WebSocketConnection, error: unknown): void {
		if (error instanceof FrameError && error.closeCode !== undefined) {
			const attachment = connectionAttachment(socket);
			if (attachment) this.closePolicy(socket, attachment, error.closeCode, error.protocol.message);
			return;
		}
		const attachment = connectionAttachment(socket);
		if (attachment) this.fail(socket, null, errorToProtocol(error));
	}

	private async processFrame(socket: WebSocketConnection, raw: string | ArrayBuffer): Promise<void> {
		const attachment = connectionAttachment(socket);
		if (!attachment || attachment.closing) return;
		// Parsing is bounded CPU work with no storage; it comes first so an
		// activity notification can draw on its block lease. Every frame,
		// malformed ones included, is still charged before any other work.
		let parsed: ReturnType<typeof parseFrame> | undefined;
		let parseFailure: unknown;
		try {
			parsed = parseFrame(raw, {
				maxFrameBytes: this.config.limits.maxFrameBytes,
				maxJsonDepth: this.config.limits.maxJsonDepth,
				maxJsonNodes: this.config.limits.maxJsonNodes,
				maxRequestIdBytes: this.config.limits.maxRequestIdBytes,
			});
		} catch (error) {
			parseFailure = error;
		}
		// A server-wide spike limit, checked before any SQL. Over it, a request
		// gets retry_after and a notification is dropped; the socket stays open.
		// `auth` is exempt: a connection that cannot sign in within its auth
		// deadline is closed and reconnects, which costs more than its frame.
		const busy = parsed?.request.method === "auth" ? undefined : this.takeServerFrame(nowMs());
		if (busy !== undefined) {
			if (parsed && !isNotification(parsed.request.method, parsed.request.id)) {
				this.fail(socket, parsed.request, { name: "retry_after", message: "Server is busy with too many requests", data: { retry_after: busy } });
			}
			return;
		}
		if (!this.chargeFrame(socket, attachment, parsed?.request)) return;
		// The charge updated the attachment; handlers must not write back the copy read before it.
		const current = connectionAttachment(socket) ?? attachment;
		if (!parsed) {
			const error = parseFailure;
			if (error instanceof FrameError) {
				const request = error.id === null ? null : { method: "", params: {}, id: error.id };
				if (!error.notification) this.fail(socket, request, error.protocol);
				this.recordViolation(socket, error.protocol);
				if (error.closeCode !== undefined) {
					const latest = connectionAttachment(socket);
					if (latest) this.closePolicy(socket, latest, error.closeCode, error.protocol.message);
				}
				return;
			}
			throw error;
		}
		// A method clients send only as a notification (§1.1) ignores an `id`,
		// and is never answered with a result or an error: this server's
		// policy (NOTIFICATION_METHODS).
		const request = notificationOnly(parsed.request.method) && parsed.request.id !== undefined
			? { ...parsed.request, id: undefined } : parsed.request;
		try {
			await this.dispatch(socket, current, request);
		} catch (error) {
			const failure = errorToProtocol(error);
			this.fail(socket, request, failure);
			this.recordViolation(socket, failure);
		}
		// A sign-in that failed after holding deliveries sends them after its error.
		this.releaseDeliveries(socket);
		// A refusal at the storage watermark starts cleanup at once: its alarm may be sooner than the one set.
		if (!this.alarmKnown || this.store.lifecycle.takeAlarmChange()) await this.rescheduleAlarm();
	}

	/** Counts one frame against the server-wide minute; the seconds to wait when it is full. */
	private takeServerFrame(now: number): number | undefined {
		const frames = this.recentFrames;
		while (frames.length > 0 && frames[0] <= now - 60_000) frames.shift();
		if (frames.length >= this.config.limits.globalFramesPerMinute) return Math.max(1, Math.ceil((frames[0] + 60_000 - now) / 1_000));
		frames.push(now);
		return undefined;
	}

	/**
	 * Charges one incoming frame to the IP and daily frame budgets. A
	 * connection reserves `frameLease` frames at once and spends them from its
	 * attachment, so each frame carries a fraction of the reservation's SQL
	 * bookkeeping (SPEC section 7, durable block reservation). A block is never
	 * granted twice: it lives only in this connection's attachment, and an
	 * unspent one is burned when the connection closes or the UTC day ends.
	 */
	private chargeFrame(socket: WebSocketConnection, attachment: ConnectionAttachment, request?: RequestFrame): boolean {
		const now = nowMs();
		try {
			const latest = connectionAttachment(socket) ?? attachment;
			const day = new Date(now).toISOString().slice(0, 10);
			const lease = latest.frameLease?.day === day ? latest.frameLease.remaining : 0;
			if (lease > 0) {
				latest.frameLease = { day, remaining: lease - 1 };
			} else {
				const count = this.config.limits.frameLease;
				// A link's frames go to its own bucket, at LINK_FRAMES_PER_MINUTE, in place of its IP's (ext:remote).
				const link = this.remote && this.isLinkConnection(latest) && latest.userId ? { id: latest.userId, perMinute: LINK_FRAMES_PER_MINUTE } : undefined;
				const reserve = () => this.store.admission.reserveFrames({ ipKey: attachment.ipKey, now, count, ...(link ? { link } : {}) });
				// An admin's frames are charged but never refused, so `/status`
				// still answers on a day whose budgets or frames are spent.
				if (latest.tier === "registered" && latest.roles?.includes("admin")) this.store.ops.alert(reserve);
				else reserve();
				latest.frameLease = { day, remaining: count - 1 };
			}
			if (latest.frameLease.remaining === 0) delete latest.frameLease;
			writeAttachment(socket, latest);
			return true;
		} catch (error) {
			const failure = errorToProtocol(error);
			// Refusals that hold for everyone (the day's frames or budget spent, a breaker)
			// refuse the frame and keep the socket, so readers stay connected and
			// nobody reconnects into the same refusal; anything else is this
			// connection's own limit and closes it.
			const reason = failure.data?.reason;
			if (failure.name === "retry_after" && (reason === "frame_budget" || reason === "operation_paused" || reason === "daily_budget")) {
				if (request && !isNotification(request.method, request.id)) this.fail(socket, request, failure);
			} else this.closePolicy(socket, connectionAttachment(socket) ?? attachment, 1013, failure.message);
			return false;
		}
	}

	private async dispatch(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		// A request method sent without an `id` is ignored, as §1.1 lets a
		// server (REQUEST_METHODS): no change, and no reply.
		if (request.id === undefined && REQUEST_METHODS.has(request.method)) return;
		// A connection signed in with a webhook call's token: closed once it expires, limited until then (§4.9.4).
		if (attachment.webhookUntil !== undefined) {
			if (nowMs() >= attachment.webhookUntil) {
				this.closePolicy(socket, attachment, 1008, WEBHOOK_TOKEN_EXPIRED_REASON);
				return;
			}
			const refusal = await this.webhookTokenRefusal(attachment, request);
			if (refusal) throw refusal;
		}
		// A frame from a connection not idle is its user attended (see attended),
		// a stale one resuming included: what was pushed is unread no longer.
		if (!attachment.idle) this.clearUnread(attachment);
		// ext:remote hook: a link's webhook and act-as requests, and a local user's write in a mirror room.
		if (this.remote && await this.remoteRequest(socket, attachment, request)) return;
		switch (request.method) {
			case "auth":
				await this.handleAuth(socket, attachment, request);
				return;
			case "history":
				await this.handleHistory(socket, attachment, request);
				return;
			case "message":
				await this.handleMessage(socket, attachment, request);
				return;
			case "room_set":
				await this.handleRoomSet(socket, attachment, request);
				return;
			case "room_join":
				await this.handleRoomJoin(socket, attachment, request);
				return;
			case "room_leave":
				await this.handleRoomLeave(socket, attachment, request);
				return;
			case "reactions":
				await this.handleReactions(socket, attachment, request);
				return;
			case "me":
				await this.handleMe(socket, attachment, request);
				return;
			case "activity":
				// Off unless the plan or `ACTIVITY` enables it: typing then gets the unsupported-method path.
				if (!this.activityOn(true)) break;
				await this.handleActivity(socket, request);
				return;
			case "status":
				if (!this.config.push) break;
				this.handleStatus(socket, request);
				return;
			case "push_register":
				if (!this.store.push && !this.store.webhooks) break;
				await this.handlePushRegister(socket, attachment, request);
				return;
			case "push_unregister":
				if (!this.store.push && !this.store.webhooks) break;
				this.handlePushUnregister(socket, attachment, request);
				return;
			case "room_list":
				await this.handleRoomList(socket, attachment, request);
				return;
			case "command":
				await this.handleCommand(socket, attachment, request);
				return;
			case "ext:command_list":
				this.handleCommandList(socket, attachment, request);
				return;
			case "ping":
				// The exact ping bytes are answered by the runtime; a ping with other
				// spacing, or with an `id` (ignored), reaches here and is answered with
				// `pong` too, before auth as well (§1).
				this.send(socket, JSON.parse(PING_RESPONSE));
				return;
		}
		if (request.id === undefined) return;
		if (!identityOf(attachment)) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		throw { name: "unsupported", message: "Unsupported method" } satisfies ProtocolError;
	}

	/**
	 * The next guest number. Numbers come from the in-memory block; an empty
	 * block (always so after a start or wake) first reserves the next
	 * `guestNumberBlock` numbers with one durable write. There is no await
	 * between reading and advancing `guestNext`, and the Store call is
	 * synchronous, so concurrent auths on other connections cannot both take
	 * a number or both reserve a block. A failed reservation (an exhausted
	 * budget) leaves the block empty and fails the auth.
	 */
	private nextGuestNumber(): number {
		if (this.guestNext >= this.guestLimit) {
			const block = this.store.admission.reserveGuestNumbers(this.config.limits.guestNumberBlock, nowMs());
			this.guestNext = block.first;
			this.guestLimit = block.limit;
		}
		return this.guestNext++;
	}

	private async handleAuth(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		// A guest auth on an authenticated connection changes nothing: answer it
		// without charging an attempt.
		if (request.params.scheme === "guest" && (attachment.tier === "anonymous" || attachment.tier === "registered")) {
			this.reply(socket, request, { you: this.you(attachment) });
			return;
		}
		// Before an attempt is charged: a scheme this server does not offer the
		// connection is `unsupported` (§3.2), even one the spec does not define
		// (such as an `ext:` name), and so are `email` (unless AUTH_EMAIL_FROM),
		// `external` (unless AUTH_EXTERNAL), and `webauthn` from an origin not configured
		// for passkeys without the passkey page.
		const offered = request.params.scheme;
		if (typeof offered === "string") {
			if (!DEFINED_AUTH_SCHEMES.has(offered)) throw { name: "unsupported", message: "Unknown authentication scheme" } satisfies ProtocolError;
			if (offered === "email" && !this.config.email) throw { name: "unsupported", message: "Email sign-in is not offered" } satisfies ProtocolError;
			if (offered === "external" && !this.externalOrigin(attachment)) throw { name: "unsupported", message: "External sign-in is not offered" } satisfies ProtocolError;
			if (offered === "webauthn") {
				const origin = this.requestOrigin(socket);
				if (!this.passkeysOfferedTo(origin, attachment.endpoint)) {
					throw { name: "unsupported", message: `Passkeys are not offered to ${origin === null ? "a connection that sends no Origin" : `origin ${quotedOrigin(origin)}`}` } satisfies ProtocolError;
				}
			}
		}
		this.store.admission.reserveAuthAttempt({ ipKey: attachment.ipKey, now: nowMs() });
		const params = request.params;
		const scheme = requiredString(params, "scheme");
		if (scheme === "guest") {
			// No guests where nobody comes in by themselves (`private`, a closed lobby, or one refused: applyAccess says).
			this.applyAccess();
			if (!this.selfSignUp()) throw { name: "unsupported", message: this.closedRefusal() } satisfies ProtocolError;
			// A requested `name` or `user_id` is not honored: guests are
			// `guest_<n>` from a server-wide counter, never reissued, with a
			// generated name they keep (§3.2 lets the server assign identity).
			const number = this.nextGuestNumber();
			if (attachment.reads) this.flushReads(attachment, nowMs());
			attachment.tier = "anonymous";
			attachment.userId = `guest_${number}`;
			setSignInClient(attachment, params);
			attachment.name = guestName(attachment.userId, this.config.limits);
			delete attachment.ext;
			// A new guest has joined the default room (§3.4): the lobby, where there is one.
			const lobbyRoom = this.lobby()?.defaultRoom;
			attachment.rooms = lobbyRoom !== undefined ? [lobbyRoom] : [...DEFAULT_JOINED_ROOMS];
			delete attachment.lobby;
			delete attachment.listedJoined;
			writeAttachment(socket, attachment);
			// A guest has no stored status or mutes: its choice lives on this connection.
			this.prepareStatus(socket);
			this.reply(socket, request, { you: this.you(connectionAttachment(socket) ?? attachment) });
			this.afterSignIn(socket);
			// The lobby's members see the guest arrive (guestLobbyChange), a join
			// charged as its own `room_join` would be.
			await this.guestLobbyChange(socket, connectionAttachment(socket) ?? attachment, this.defaultRoom(attachment), true, true);
			this.announceNewcomer(attachment.userId!, [this.defaultRoom(attachment)]);
			await this.rescheduleAlarm();
			return;
		}
		if (scheme === "email" && params.token === undefined) {
			await this.handleEmailProposal(socket, attachment, request);
			return;
		}
		if (scheme === "token" || scheme === "email") {
			const token = requiredString(params, "token");
			// An emailed code or link's token approves under either scheme (§4.11.3).
			if (scheme === "email" || (this.config.email && (isEmailCode(token) || parseEmailLinkToken(token)))) await this.handleEmailApproval(socket, attachment, request, token);
			// ext:remote hook: an owner signing in on a connection it opened, with a token this server keeps for it.
			else if (this.remote && (token.startsWith(ACCEPT_TOKEN_PREFIX) || this.remote.ownerToken(token, params))) this.handleOwnerSignIn(socket, attachment, request, token);
			else if (this.config.adminToken !== undefined && await sameToken(token, this.config.adminToken)) await this.handleAdminToken(socket, attachment, request);
			else if (token.startsWith(BOT_TOKEN_PREFIX)) await this.handleBotToken(socket, attachment, request, token);
			else if (token.startsWith(WEBHOOK_TOKEN_PREFIX)) await this.handleWebhookToken(socket, attachment, request, token);
			else if (token.startsWith(INVITE_TOKEN_PREFIX)) await this.handleInviteToken(socket, attachment, request, token);
			else if (token.startsWith(DEVICE_TOKEN_PREFIX)) await this.handleDeviceToken(socket, attachment, request, token);
			else if (token.startsWith(JOIN_TOKEN_PREFIX)) await this.handleJoinToken(socket, attachment, request, token);
			else await this.handleTokenResume(socket, attachment, request, token.startsWith(SESSION_TOKEN_PREFIX));
			return;
		}
		if (scheme === "external") {
			await this.handleExternal(socket, attachment, request);
			return;
		}
		if (scheme !== "webauthn") throw { name: "invalid_params", message: "Unknown authentication scheme" } satisfies ProtocolError;
		const action = requiredString(params, "action");
		if (action !== "register" && action !== "login") throw { name: "invalid_params", message: "Unknown passkey action" } satisfies ProtocolError;
		// A registration on a connection already signed in adds the passkey to
		// that account (§4.10); signing in as someone else takes a reconnect, and
		// a bot signs in with its token only.
		const adding = attachment.tier === "registered";
		if (adding && action !== "register") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
		if (adding && hasRole(attachment, "bot")) throw { name: "denied", message: "Bots sign in with their token and do not take a passkey" } satisfies ProtocolError;
		// A passkey would outlive the token: deleting APRON_ADMIN_TOKEN must turn `admin` off.
		if (adding && attachment.userId === ADMIN_USER_ID) {
			throw { name: "denied", message: "Admin user signs in with APRON_ADMIN_TOKEN only (use /admin to make more)" } satisfies ProtocolError;
		}
		const step = requiredString(params, "step");
		// A new account only where people come in by themselves (`private` and
		// a closed lobby take invite links); signing in, and adding a passkey,
		// still work.
		if (action === "register" && !adding && !this.selfSignUp()) throw { name: "denied", message: this.closedRefusal() } satisfies ProtocolError;
		const origin = this.requestOrigin(socket);
		// A ceremony in the client needs one of AUTH_PASSKEY_RP_ORIGINS; the passkey page
		// serves every other client, on the server's own origin (protocol §4.10.1).
		const local = origin !== null && this.config.rpOrigins.includes(origin);
		const pageOrigin = this.passkeyPageOrigin(attachment);
		if (!local && !pageOrigin) throw passkeyOriginRefusal(origin);
		if (step === "begin") {
			await this.noteLegacySince();
			const identity = action === "register" ? identityOf(attachment) : undefined;
			const name = action === "register" && !adding ? this.requestedName(params) : undefined;
			// Adding: the account's passkeys are excluded, and its user handle reused.
			const stored = adding ? this.store.accounts.get(attachment.userId!) : null;
			if (adding && !stored) throw { name: "denied", message: "Only a registered user can add a passkey" } satisfies ProtocolError;
			// Passkeys and external sign-ins share the cap.
			const held = adding ? this.store.credentials.signIns(attachment.userId!) : [];
			if (held.length >= MAX_PASSKEYS_PER_USER) throw { name: "denied", message: `Accounts hold at most ${MAX_PASSKEYS_PER_USER} passkeys and other sign-ins` } satisfies ProtocolError;
			const existing = adding && local ? await this.excludedPasskeys(attachment.userId!) : [];
			// An account without a handle yet (an invited user) gets one now, so
			// concurrent ceremonies for it share it.
			const shared = !stored ? null : stored.userHandle || this.store.credentials.ensureHandle(stored.userId, bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))), nowMs());
			const handle = shared && /^[A-Za-z0-9_-]{16,64}$/.test(shared) && shared.length % 4 !== 1 ? shared : undefined;
			const result: Record<string, unknown> = {};
			if (local) {
				const begun = await this.webAuthn.begin(action, origin, nowMs(), identity ?? undefined, existing, attachment.connId, {
					...(name !== undefined ? { name } : {}),
					userIdTaken: (userId) => this.store.accounts.idTaken(userId),
					...(adding ? { adds: handle ? { userHandle: handle } : {} } : {}),
				});
				if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
				attachment.challenge = begun.challenge;
				writeSessionAttachment(socket, attachment, ["challenge"]);
				result.challenge_id = begun.challenge.challengeId;
				result.public_key = begun.publicKey;
			}
			// The passkey page, for a client that cannot use the RP ID: its query
			// carries the action, a new account's name, or an addition's handle,
			// which the client keeps (protocol §4.10.1, §4.12.1).
			if (pageOrigin) {
				const query: Record<string, string> = { action };
				if (name !== undefined) query.name = name;
				if (adding) query.request = await this.createRequestHandle(attachment.userId!, handle, nowMs());
				if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
				result.external = { url: pageUrl(pageOrigin, PASSKEY_PAGE_PATH, query) };
			}
			this.reply(socket, request, result);
			await this.rescheduleAlarm();
			return;
		}
		if (step !== "finish") throw { name: "invalid_params", message: "Passkey step must be begin or finish" } satisfies ProtocolError;
		const signIn = this.passkeySignIn(socket, attachment);
		if (params.code !== undefined) {
			// A code from the passkey page finishes the exchange instead of a
			// credential, on any connection (protocol §4.10.1).
			if (!pageOrigin) throw { name: "denied", message: "Sign-in code is invalid or expired" } satisfies ProtocolError;
			// An addition's code works only on a connection of its account; any
			// other registration starts an account, which a signed-in connection
			// cannot switch to. Such a code is refused before it is used up, so
			// its passkey still reaches the connection that can take it; one for
			// another action is used up, as any other mismatch is.
			const code = await this.takeSignInCode(params, "passkey", pageOrigin, (record) => {
				if (record.action === action && (record.adds ? attachment.userId !== record.userId || !adding : adding)) {
					throw { name: "denied", message: record.adds ? "That passkey is for another account" : "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
				}
			});
			if (code.action !== action) throw { name: "denied", message: "Sign-in code is invalid or expired" } satisfies ProtocolError;
			this.holdDeliveries(socket);
			const finished = await this.redeemPasskeyCode(code, signIn.repository, attachment.ipKey);
			await this.completePasskeySignIn(socket, attachment, request, finished, signIn, { adds: code.adds === true, newAccount: code.action === "register" });
			return;
		}
		if (!local) throw passkeyOriginRefusal(origin, pageOrigin !== undefined);
		const challengeId = requiredString(params, "challenge_id");
		const challenge = attachment.challenge;
		// A matching finish consumes the pending ceremony before any proof work,
		// including malformed proof data or failed verification. A finish naming a
		// different challenge is denied without destroying the usable ceremony.
		const matchingChallenge = challenge?.challengeId === challengeId;
		if (matchingChallenge) {
			delete attachment.challenge;
			writeAttachment(socket, attachment);
		}
		if (!challenge || !matchingChallenge || challenge.action !== action) throw { name: "denied", message: "Passkey challenge is missing or expired" } satisfies ProtocolError;
		const credential = passkeyCredentialParam(params, action);
		// A registration's logged joins, and anything else for this connection,
		// wait for the `auth` result (§3.2). processFrame releases them if the
		// step fails.
		this.holdDeliveries(socket);
		const finished = await this.webAuthn.finish(challenge, challengeId, credential, signIn.repository, {
			now: nowMs(),
			ipKey: attachment.ipKey,
			identity: identityOf(attachment) ?? undefined,
			connectionId: attachment.connId,
		});
		await this.completePasskeySignIn(socket, attachment, request, finished, signIn, { adds: challenge.adds === true, newAccount: challenge.action === "register", origin });
	}

	/**
	 * The credential repository a passkey sign-in on `socket` writes through,
	 * and what it read of the account on the way (avatar, roles, ext, seen,
	 * user handle), for completePasskeySignIn.
	 */
	private passkeySignIn(socket: WebSocketConnection, attachment: ConnectionAttachment): PasskeySignIn {
		const signIn: PasskeySignIn = { roles: [], repository: undefined as unknown as CredentialRepository };
		signIn.repository = {
			getCredential: (credentialId) => this.store.credentials.get(credentialId),
			getIdentity: (userId) => {
				const identity = this.store.accounts.get(userId);
				signIn.avatar = identity?.avatar;
				signIn.roles = identity?.roles ?? [];
				signIn.ext = identity?.ext;
				signIn.seen = identity?.seen;
				signIn.handle = identity?.userHandle;
				signIn.waiting = identity?.waiting === true;
				return identity ? { user_id: identity.userId, name: identity.name, tier: "registered" } : null;
			},
			registerCredential: (input) => {
				if (input.adds) {
					// `/invite-reset` may have cleared the account's user handle (and
					// closed this connection) while the ceremony was verifying; the
					// handle it began under must not come back with a new passkey.
					if (connectionAttachment(socket)?.closing || !this.store.accounts.get(input.userId)?.userHandle) {
						throw { name: "denied", message: "Your account changed; reconnect and try again" } satisfies ProtocolError;
					}
					const added = this.store.credentials.add({ userId: input.userId, userHandle: input.userHandle, credential: input.credential, now: input.now, ipKey: input.ipKey, ...(signIn.replaces ? { replaces: signIn.replaces } : {}) });
					return { user_id: added.userId, name: added.name };
				}
				signIn.handle = input.userHandle;
				const place = this.newAccountPlace(connectionAttachment(socket) ?? attachment);
				signIn.waiting = place.waiting;
				const identity = this.store.accounts.register({ ...input, ...place });
				// Each starting room's logged join goes to the room's other members
				// before anything else can commit (§4.2.2), and to this connection
				// after its `auth` result (§3.2).
				for (const record of identity.broadcasts) this.broadcastHeld(socket, record);
				return { user_id: identity.userId, name: identity.name, tier: "registered" };
			},
			updateCredentialCounter: (credentialId, counter) => this.store.credentials.updateCounter(credentialId, counter),
		};
		return signIn;
	}

	/**
	 * After a verified passkey, from a ceremony in the client or a code from
	 * a sign-in page: an addition answers `you` and tells the account's other
	 * connections; anything else signs the connection in with a new session
	 * token, bound to `origin` for a ceremony in the client (§4.10) and a
	 * plain bearer token for a code (protocol §4.10.1).
	 * Deliveries are held from before the account was written.
	 */
	private async completePasskeySignIn(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame,
		finished: { identity: { user_id: string; name?: CleanName }; credential?: StoredCredential; external?: string }, signIn: PasskeySignIn,
		options: { adds: boolean; newAccount: boolean; origin?: string; added?: ExternalKind }): Promise<void> {
		const method = options.added ?? "passkey";
		if (options.adds) {
			// The account's other connections are told, so an unexpected passkey
			// can be spotted and removed with /logins: first, since a connection
			// that added one and closed at once would keep it quiet otherwise.
			const text = options.added
				? `${ADDED_SIGN_IN[options.added]} was added to your account's sign-ins from another connection${signIn.replaces?.length ? `, replacing ${signIn.replaces.map((id) => signInName(id, true)).join(" and ")}` : ""}. If it wasn't you, remove it with \`/logins\`.`
				: "A passkey was added to your account from another connection. If it wasn't you, remove it with `/logins`.";
			for (const peer of this.connectionsOf(finished.identity.user_id, socket)) {
				this.deliverTo(peer, { method: "message", params: { from: { ...PRIVATE_IDENTITY }, body: { text, format: "markdown" } } });
			}
		}
		const latest = connectionAttachment(socket);
		if (!latest || latest.closing || !openSocket(socket)) return;
		if (options.adds) {
			// The connection stays signed in as it was, now with one more passkey.
			this.reply(socket, request, { you: this.you(latest) });
			recordMetric(this.runtimeEnv.METRICS, "sign_in", [method, "add"]);
			this.releaseDeliveries(socket);
			await this.rescheduleAlarm();
			return;
		}
		// Read before the session is issued and before the connection changes,
		// so a failure leaves neither an orphan session nor a changed
		// connection. The storage writes awaited in between hold the input
		// gate, so no other event changes the user's status or mutes meanwhile.
		// Refused before a session exists, so none is left behind.
		if (signIn.waiting && this.config.access === "private") throw { name: "denied", message: WAITING_REFUSED } satisfies ProtocolError;
		const stored = this.readStatusInputs(finished.identity.user_id, signIn.seen);
		const token = await this.issueSession(finished.identity.user_id, options.origin, nowMs(), signIn.handle);
		const sessionCredential = await sessionKey(token);
		if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
		// A passkey or external sign-in that `/invite-reset` removed meanwhile
		// signs nobody in; with no await from here, a later purge finds this
		// connection signed in and closes it.
		if (finished.credential && !this.store.credentials.get(finished.credential.credentialId)) {
			throw { name: "denied", message: "This passkey is no longer on the account" } satisfies ProtocolError;
		}
		if (finished.external !== undefined && this.store.credentials.externalOwner(finished.external) !== finished.identity.user_id) {
			throw { name: "denied", message: "This sign-in is no longer on the account" } satisfies ProtocolError;
		}
		const previous = this.guestBefore(socket, attachment);
		this.becomeRegistered(socket, attachment, request, { userId: finished.identity.user_id, name: finished.identity.name, avatar: signIn.avatar, roles: signIn.roles, ext: signIn.ext, waiting: signIn.waiting },
			this.registeredRooms(socket, finished.identity.user_id), sessionCredential);
		this.prepareStatus(socket, stored);
		this.reply(socket, request, { you: this.you(connectionAttachment(socket) ?? attachment), token });
		recordMetric(this.runtimeEnv.METRICS, "sign_in", [method, options.newAccount ? "new" : "login"]);
		this.releaseDeliveries(socket);
		await this.guestLeaves(socket, attachment, previous, options.newAccount);
		// A guest's new account is announced with `old` (guestLeaves); one made on a connection that was no guest, as a newcomer.
		if (options.newAccount && !previous?.userId) this.announceNewcomer(finished.identity.user_id, connectionAttachment(socket)?.rooms ?? []);
		this.makeRoomFor(socket, finished.identity.user_id);
		this.afterSignIn(socket, stored);
		this.refreshAvatar(finished.identity.user_id);
		await this.rescheduleAlarm();
	}

	// --- Sign-in pages: the passkey page and `external` (oauth.ts) ---

	/**
	 * The server's origin for the passkey page, from the WebSocket address
	 * this connection reached (protocol §4.12.1), where the page can run
	 * ceremonies for the RP ID there; else undefined.
	 */
	private passkeyPageOrigin(attachment: ConnectionAttachment): string | undefined {
		const origin = originOfEndpoint(attachment.endpoint);
		return origin && this.config.passkeyPage && this.pageServes(origin) ? origin : undefined;
	}

	/** Whether sign-in pages are served on `origin`: the passkey page or `/oauth/authorize` is on, and its host is the RP ID or under it. */
	private pageServes(origin: string): boolean {
		return (this.config.passkeyPage || this.config.externalSignIn) && pageOriginServes(origin, this.config.rpId);
	}

	/** The server's origin for `external` on this connection, where it is offered (AUTH_EXTERNAL); else undefined. */
	private externalOrigin(attachment: ConnectionAttachment): string | undefined {
		const origin = originOfEndpoint(attachment.endpoint);
		return this.config.externalSignIn && origin && this.pageServes(origin) ? origin : undefined;
	}

	/** Whether this connection is offered `webauthn`: in the client from one of AUTH_PASSKEY_RP_ORIGINS, or through the passkey page. */
	private passkeysOfferedTo(origin: string | null, endpoint: string | undefined): boolean {
		if (this.passkeysOffered(origin)) return true;
		const server = originOfEndpoint(endpoint);
		return server !== undefined && this.config.passkeyPage && this.pageServes(server);
	}

	/**
	 * Puts a short-lived sign-in record (a code, its pending passkey, a page
	 * ceremony, an addition's handle) with its entry in the expiry index, which
	 * sweepSignIn reads. Keys are SHA-256s of the secrets, as sessions' are.
	 */
	private async putSignInRecord<T extends { expiresMs: number }>(key: string, value: T): Promise<void> {
		await this.store.meter.foreground({ writes: 2 }, async () => {
			await this.ctx.storage.put<SignInExpiryEntry>(signInExpiryKey(value.expiresMs, key), { v: 1, key, expiresMs: value.expiresMs });
			await this.ctx.storage.put(key, value);
		});
	}

	/**
	 * Takes a single-use sign-in record: read, then deleted, and returned
	 * only to the caller whose delete removed it, so two requests racing with
	 * one code cannot both have it. Expired records are taken too, and
	 * refused by the caller. Its expiry entry is the sweep's to delete.
	 */
	private async takeSignInRecord<T extends { expiresMs: number }>(key: string): Promise<T | undefined> {
		return await this.store.meter.foreground({ reads: 1, writes: 1 }, async () => {
			const value = await this.ctx.storage.get<T>(key);
			if (value === undefined) return undefined;
			return await this.ctx.storage.delete(key) ? value : undefined;
		});
	}

	/**
	 * An addition's `request` handle (protocol §4.10.1; SPEC.md section 5,
	 * Passkey page): unguessable, bound to the account and its user handle, and
	 * expiring. The passkey page reads it to name the account and to create
	 * the passkey for it; its code then works only on that account's
	 * connections.
	 */
	private async createRequestHandle(userId: string, userHandle: string | undefined, now: number): Promise<string> {
		const handle = `rq_${bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
		await this.putSignInRecord(REQUEST_HANDLE_KEY_PREFIX + await sha256Hex(handle), {
			v: 1, userId, ...(userHandle ? { userHandle } : {}), expiresMs: now + REQUEST_HANDLE_TTL_MS,
		} satisfies StoredRequestHandle);
		return handle;
	}

	/** An addition's handle, still good, and the account it names, which may still take a passkey; else undefined. */
	private async readRequestHandle(handle: string, now: number): Promise<{ record: StoredRequestHandle; identity: NonNullable<ReturnType<Accounts["get"]>> } | undefined> {
		const key = REQUEST_HANDLE_KEY_PREFIX + await sha256Hex(handle);
		const record = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredRequestHandle>(key));
		if (record?.v !== 1 || typeof record.userId !== "string" || !(record.expiresMs > now)) return undefined;
		const identity = this.store.accounts.get(record.userId);
		// The account must still be one that adds passkeys (§4.10): not a bot or
		// `admin`, and still under its user handle, which `/invite-reset` changes.
		if (!identity || identity.userId === ADMIN_USER_ID || (identity.roles ?? []).includes("bot") || isBotId(identity.userId)) return undefined;
		if (record.userHandle && identity.userHandle !== record.userHandle) return undefined;
		return { record, identity };
	}

	/**
	 * Redeems a sign-in page's code, as `auth` sends it (`code`,
	 * `code_verifier`, `redirect_uri`, `client_id`) or the token endpoint
	 * does: single use, unexpired, from `page`, for this server's `origin`
	 * (its `resource`), with the same client and return address, and a
	 * verifier that answers its PKCE challenge. Anything else is `denied`,
	 * and a code that was tried is gone either way, except one that `fits`
	 * refuses: a valid code on a connection that cannot take it is kept for
	 * one that can, so a new account's passkey is not left without one.
	 * Read, then deleted, and returned only to the caller whose delete
	 * removed it, as takeSignInRecord does.
	 */
	private async takeSignInCode(params: Record<string, unknown>, page: SignInPage, origin: string, fits?: (record: StoredSignInCode) => void): Promise<StoredSignInCode> {
		const code = requiredString(params, "code");
		const verifier = requiredString(params, "code_verifier");
		const redirectUri = requiredString(params, "redirect_uri");
		const clientId = requiredString(params, "client_id");
		const invalid = { name: "denied", message: "Sign-in code is invalid or expired" } satisfies ProtocolError;
		if (code.length > MAX_SESSION_TOKEN_CHARS) throw invalid;
		const key = SIGN_IN_CODE_KEY_PREFIX + await sha256Hex(code);
		return await this.store.meter.foreground({ reads: 1, writes: 1 }, async () => {
			const record = await this.ctx.storage.get<StoredSignInCode>(key);
			if (record === undefined) throw invalid;
			const valid = record.v === 1 && record.page === page && record.expiresMs > nowMs() && record.resource === origin &&
				record.clientId === clientId && record.redirectUri === redirectUri && await pkceMatches(verifier, record.codeChallenge);
			if (valid) fits?.(record);
			if (!await this.ctx.storage.delete(key) || !valid) throw invalid;
			return record;
		});
	}

	/**
	 * What a code's passkey did, now on the account: a sign-in's passkey,
	 * still on its account; a new account, created now by the usual policy
	 * (under its `user_id` from the page, or a new one if that was taken
	 * since, or for `requestedName`, which replaces the page's name); or the
	 * passkey added to an addition's account.
	 */
	private async redeemPasskeyCode(code: StoredSignInCode, repository: CredentialRepository, ipKey: string, requestedName?: CleanName): Promise<{ identity: { user_id: string; name?: CleanName }; credential?: StoredCredential; external?: string }> {
		if (code.external) return await this.redeemExternalCode(code, code.external, repository, ipKey);
		const gone = { name: "denied", message: "This passkey is no longer on the account" } satisfies ProtocolError;
		if (code.action === "login") {
			const credential = code.credentialId ? this.store.credentials.get(code.credentialId) : null;
			if (!credential || credential.userId !== code.userId) throw gone;
			const identity = await repository.getIdentity!(code.userId);
			if (!identity) throw gone;
			return { identity, credential };
		}
		const created = code.register;
		if (!created) throw { name: "denied", message: "Sign-in code is invalid or expired" } satisfies ProtocolError;
		// A new account takes the name its redeemer asks for, else the page's; a name chosen on the page stays.
		const name = code.adds || code.named ? created.name : requestedName ?? created.name;
		const userId = code.adds || (name === created.name && !this.store.accounts.idTaken(code.userId)) ? code.userId : candidateUserIdFor(name, (candidate) => this.store.accounts.idTaken(candidate));
		const identity = await repository.registerCredential({
			userId, name, userHandle: created.userHandle, credential: { ...created.credential, userId }, ipKey, now: nowMs(),
			...(code.adds ? { adds: true } : {}),
		});
		return { identity };
	}

	/**
	 * What a code from one of `/oauth/authorize`'s other sign-ins does (an
	 * Ethereum address, an AT Protocol DID), or an approved email proposal:
	 * signs in to its account, if the
	 * sign-in is still that account's; adds it to an addition's account; or
	 * creates the account, under the name chosen (a `user_id`
	 * from it, or a new one if that was taken since). The sign-in is stored
	 * as a credential (StoredCredential.external), with a WebAuthn user handle
	 * for its sessions as a passkey account has. Its credential ID comes back
	 * as `external`, for a last check that the account still has it.
	 */
	private async redeemExternalCode(code: ExternalOutcome, external: ExternalSignIn, repository: CredentialRepository, ipKey: string): Promise<{ identity: { user_id: string; name?: CleanName }; external: string }> {
		const credentialId = externalCredentialId(external.kind, external.subject);
		if (code.action === "login") {
			const gone = { name: "denied", message: "This sign-in is no longer on the account" } satisfies ProtocolError;
			if (this.store.credentials.externalOwner(credentialId) !== code.userId) throw gone;
			const identity = await repository.getIdentity!(code.userId);
			if (!identity) throw gone;
			// When it was last used, as a passkey's sign-in records.
			this.store.credentials.updateCounter(credentialId, 0);
			return { identity, external: credentialId };
		}
		const credential: StoredCredential = { credentialId, userId: code.userId, publicKey: "", counter: 0, external: external.kind, ...(external.signer ? { signer: external.signer } : {}) };
		if (code.adds) {
			const handle = this.store.accounts.get(code.userId)?.userHandle || this.store.credentials.ensureHandle(code.userId, bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))), nowMs());
			if (!handle) throw { name: "denied", message: "Your account changed; reconnect and try again" } satisfies ProtocolError;
			const identity = await repository.registerCredential({ userId: code.userId, name: NO_NAME, userHandle: handle, credential, ipKey, now: nowMs(), adds: true });
			return { identity, external: credentialId };
		}
		const created = code.register;
		if (!created) throw { name: "denied", message: "Sign-in code is invalid or expired" } satisfies ProtocolError;
		const userId = !this.store.accounts.idTaken(code.userId) ? code.userId : candidateUserIdFor(created.name, (candidate) => this.store.accounts.idTaken(candidate));
		const identity = await repository.registerCredential({
			userId, name: created.name, userHandle: created.userHandle, credential: { ...credential, userId }, ipKey, now: nowMs(),
		});
		return { identity, external: credentialId };
	}

	/**
	 * `external` (protocol §4.12), with this server as its own authorization
	 * server: a begin returns `/oauth/authorize`, and on a signed-in
	 * connection, with an addition's `request` handle for its account; a
	 * `code` from that page signs in, or on a signed-in connection adds the
	 * page's sign-in to the account (§4.12.4), or answers `you` for one the
	 * account already has. A sign-in that belongs to another account is
	 * `denied`, guests' included: `external` never signs in to another
	 * account, and that code is kept for a connection that can take it. A new
	 * account is named on the page, else by the request's `name` (§3.2).
	 */
	private async handleExternal(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		const origin = this.externalOrigin(attachment);
		if (!origin) throw { name: "unsupported", message: "External sign-in is not offered" } satisfies ProtocolError;
		const params = request.params;
		// This server's own access tokens are Apron tokens, for `token` (ext:oauth).
		if (params.token !== undefined) throw { name: "denied", message: "Sign in with this server's tokens through the token scheme" } satisfies ProtocolError;
		if (params.code === undefined) {
			// Signed in: the page adds a sign-in to this account, which a handle names (as the passkey page's addition does).
			const stored = attachment.tier === "registered" && attachment.userId ? this.store.accounts.get(attachment.userId) : null;
			const adds = stored && stored.userId !== ADMIN_USER_ID && !(stored.roles ?? []).includes("bot") && !isBotId(stored.userId);
			const handle = adds ? await this.createRequestHandle(stored.userId, stored.userHandle || undefined, nowMs()) : undefined;
			if (handle) await this.rescheduleAlarm();
			// The way the user chose (ext:auth_external), which the page opens on; an unknown one is no choice.
			const chosen = objectField(objectField(params.ext, "auth_external"), "prefer");
			const provider = typeof chosen === "string" ? this.externalWays(origin).find((way) => way.id === chosen)?.id : undefined;
			this.reply(socket, request, { external: { url: pageUrl(origin, AUTHORIZE_PATH, { ...(provider ? { provider } : {}), ...(handle ? { request: handle } : {}) }) } });
			return;
		}
		// A new account's name (§3.2), checked before the code is used up.
		const name = this.requestedName(params);
		let same = false;
		// A code this connection cannot take is refused before it is used up,
		// so a new account's code still works on a new connection.
		const code = await this.takeSignInCode(params, "authorize", origin, (record) => {
			// An addition's code works only on its account's connections, as the passkey page's does.
			if (record.adds && !(attachment.tier === "registered" && record.userId === attachment.userId)) {
				throw { name: "denied", message: "That sign-in is for another account's connection" } satisfies ProtocolError;
			}
			if (attachment.tier !== "registered" && attachment.tier !== "anonymous") return;
			same = attachment.tier === "registered" && record.action === "login" && record.userId === attachment.userId && (record.external
				? this.store.credentials.externalOwner(externalCredentialId(record.external.kind, record.external.subject)) === record.userId
				: !!record.credentialId && this.store.credentials.get(record.credentialId)?.userId === record.userId);
			// A guest is not an account yet: a new account's code makes it one,
			// as a passkey registration on a guest connection does (§4.10).
			if (!same && !record.adds && !(attachment.tier === "anonymous" && record.action === "register")) {
				throw { name: "denied", message: "That sign-in belongs to another account; sign in on a new connection" } satisfies ProtocolError;
			}
		});
		if (same) {
			this.reply(socket, request, { you: this.you(attachment) });
			return;
		}
		const signIn = this.passkeySignIn(socket, attachment);
		this.holdDeliveries(socket);
		const finished = await this.redeemPasskeyCode(code, signIn.repository, attachment.ipKey, name);
		await this.completePasskeySignIn(socket, attachment, request, finished, signIn, {
			adds: code.adds === true, newAccount: code.action === "register" && !code.adds, ...(code.external ? { added: code.external.kind } : {}),
		});
	}

	// --- Email sign-in (protocol §4.11, src/email.ts) ---

	/**
	 * Sends one email through the `EMAIL` binding (Cloudflare Email Service),
	 * counted by `kind`. One the service refuses is counted and logged, by
	 * its code (`E_…`) and its words without the address they may quote, and
	 * its code returned.
	 */
	private async deliverEmail(to: string, message: EmailMessage, kind: string): Promise<string | undefined> {
		try {
			await this.runtimeEnv.EMAIL!.send({ to, from: { email: this.config.email!.from, name: this.serverTitle() }, ...message });
		} catch (error) {
			const reason = String((error as { code?: unknown } | null)?.code ?? "unknown").slice(0, 64);
			recordMetric(this.runtimeEnv.METRICS, "email_failed", [kind, reason]);
			console.warn(JSON.stringify({ event: "email_send_failed", kind, code: reason, error: String((error as Error)?.message ?? error).replaceAll(to, "[address]").slice(0, 200) }));
			return reason;
		}
		recordMetric(this.runtimeEnv.METRICS, "email", [kind]);
		return undefined;
	}

	/**
	 * Tells each email address among an account's sign-ins `gone` that it no
	 * longer signs in to `userId`, in case someone else did that with a
	 * session of theirs. Not charged to the send limits, which whoever did it
	 * could use up first to keep it quiet: an address is told once for the
	 * charged email that proved it. The change stands if it can't be sent.
	 */
	private tellRemovedEmails(userId: string, gone: readonly string[], change: "replaced" | "removed"): void {
		const email = this.config.email;
		if (!email) return;
		for (const credentialId of gone) {
			const external = externalSubject(credentialId);
			if (external?.kind !== "email") continue;
			this.ctx.waitUntil(this.deliverEmail(external.subject, emailRemovedNotice({ server: this.serverTitle(), address: email.server, userId, change }), change));
		}
	}

	/**
	 * An email proposal (§4.11.1, §4.11.2): `auth` with `email` and no
	 * `token`. On a connection signed in to an account it adds the address
	 * to that account; anywhere else, a guest's included, it signs in, or
	 * signs up when no account holds the address. The result is `{}` either
	 * way, and only the address's owner reads which. The email has a
	 * six-digit code, which works on this connection or with the proposal's
	 * `state` on any, and for a proposal with `state` a link, whose token
	 * works on any. One that nothing could approve is refused before it is
	 * sent. Each email is charged first (chargeEmailSend).
	 */
	private async handleEmailProposal(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		const email = this.config.email!;
		const address = normalizeEmail(request.params.email);
		if (!address) throw { name: "invalid_params", message: "email must be an email address, such as ada@example.com" } satisfies ProtocolError;
		const state = optionalString(request.params, "state");
		if (state !== undefined && !validEmailState(state)) throw { name: "invalid_params", message: "state must be 16 to 256 printable ASCII characters" } satisfies ProtocolError;
		const adds = attachment.tier === "registered" ? attachment.userId! : undefined;
		if (adds && hasRole(attachment, "bot")) throw { name: "denied", message: "Bots sign in with their token and do not take an email address" } satisfies ProtocolError;
		// An address would outlive the token: deleting APRON_ADMIN_TOKEN must turn `admin` off.
		if (adds === ADMIN_USER_ID) throw { name: "denied", message: "Admin user signs in with APRON_ADMIN_TOKEN only (use /admin to make more)" } satisfies ProtocolError;
		// Its code would work on this connection only, which can't sign in to an account.
		if (attachment.tier === "anonymous" && state === undefined) throw { name: "invalid_params", message: "Send state with a guest's request, to use its code on a new connection" } satisfies ProtocolError;
		const name = adds ? undefined : this.requestedName(request.params);
		const code = emailCode();
		const secret = state !== undefined ? bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))) : undefined;
		// Its ID comes from `state`, so a code presented with that finds it; the link's token carries it.
		const id = await sha256Hex(state ?? bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32))));
		const key = EMAIL_PROPOSAL_KEY_PREFIX + id;
		const digests = { code: await sha256Hex(code), ...(secret !== undefined ? { link: await sha256Hex(secret) } : {}) };
		const addressKey = await sha256Hex(emailInbox(address));
		// Closed meanwhile, as `/invite-reset` closes an account's connections: an
		// addition stored now would be bound to the account as it is after that.
		if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
		const now = nowMs();
		const expiresMs = now + email.policy.proposalSeconds * 1_000;
		const owner = this.store.credentials.externalOwner(externalCredentialId("email", address));
		// Already this account's: nothing to approve, so nothing is sent.
		const held = adds !== undefined && owner === adds;
		if (adds && !held && this.store.credentials.signIns(adds).length - this.replacedEmails(adds).length >= MAX_PASSKEYS_PER_USER) {
			throw { name: "denied", message: `Accounts hold at most ${MAX_PASSKEYS_PER_USER} passkeys and other sign-ins` } satisfies ProtocolError;
		}
		// An account without a handle yet (an invited user) gets one now, as a passkey ceremony's begin does.
		const userHandle = adds && !held ? this.store.accounts.get(adds)?.userHandle || this.store.credentials.ensureHandle(adds, bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))), now) : undefined;
		if (userHandle === null) throw { name: "denied", message: "Your account changed; reconnect and try again" } satisfies ProtocolError;
		if (!held) this.store.admission.chargeEmailSend({ ipKey: attachment.ipKey, ...(attachment.prefixKey ? { prefixKey: attachment.prefixKey } : {}), addressKey, now, policy: email.policy });
		await this.withSessionLock(async () => {
			// A new proposal replaces the connection's last (§4.11.1), and any under the same `state`.
			const previous = connectionAttachment(socket)?.emailProposal;
			await this.dropEmailProposals([...(previous !== undefined ? [EMAIL_PROPOSAL_KEY_PREFIX + previous] : []), key]);
			if (!held) await this.putSignInRecord(key, {
				v: 1, address, ...digests, failures: 0, ...(adds && userHandle ? { adds: { userId: adds, userHandle } } : {}), ...(name !== undefined ? { name } : {}), expiresMs,
			} satisfies StoredEmailProposal);
		});
		if (held) delete attachment.emailProposal;
		else attachment.emailProposal = id;
		// A connection not signed in may wait for its code as long as the
		// proposal lasts, past the sign-in deadline: each wait costs an email,
		// which the limits bound.
		const current = connectionAttachment(socket);
		attachment.authDeadline = Math.max(current?.authDeadline ?? 0, current?.tier === "pending" ? expiresMs : 0);
		writeSessionAttachment(socket, attachment, ["emailProposal", "authDeadline"]);
		if (!held) {
			// For the email's wording only: approval decides again.
			const purpose: EmailPurpose = adds ? { kind: "add", userId: adds } : owner ? { kind: "sign-in", userId: owner } : { kind: "sign-up" };
			const link = state !== undefined && secret !== undefined ? emailLink(email.linkUrl, { server: email.server, token: emailLinkToken(id, secret), state }) : undefined;
			const message = emailMessage({ server: this.serverTitle(), address: email.server, code, ...(link ? { link } : {}), purpose, minutes: Math.max(1, Math.floor(email.policy.proposalSeconds / 60)) });
			const failed = await this.deliverEmail(address, message, purpose.kind);
			// Cloudflare won't mail it again, for a day after a full mailbox and otherwise until someone lifts it.
			if (failed === "E_RECIPIENT_SUPPRESSED") throw { name: "denied", message: "Email to this address bounced or was reported as spam, so none can be sent; use another address or way to sign in" } satisfies ProtocolError;
			if (failed !== undefined) throw { name: "internal_error", message: "Email could not be sent, try again later" } satisfies ProtocolError;
		}
		this.reply(socket, request, {});
		await this.rescheduleAlarm();
	}

	/**
	 * Deletes email proposals with their expiry entries: a record made later
	 * under the same `state` has the same key, which an entry left behind
	 * would end early.
	 */
	private async dropEmailProposals(keys: string[]): Promise<void> {
		await this.store.meter.foreground({ reads: keys.length, writes: 2 * keys.length }, async () => {
			const found = await this.ctx.storage.get<StoredEmailProposal>(keys);
			const stale = [...found].flatMap(([key, proposal]) => [key, signInExpiryKey(proposal.expiresMs, key)]);
			if (stale.length) await this.ctx.storage.delete(stale);
		});
	}

	/** The email addresses of an account that one more takes the place of: its oldest, past `addressesPerUser`. */
	private replacedEmails(userId: string): string[] {
		const held = this.store.credentials.externalSignIns(userId).map((entry) => entry.credentialId).filter((id) => externalSubject(id)?.kind === "email");
		return held.slice(0, Math.max(0, held.length + 1 - this.config.email!.policy.addressesPerUser));
	}

	/**
	 * Takes the email proposal that `token` approves (§4.11.2, §4.11.3): a
	 * code's by `state`, else this connection's own; a link token's by the ID
	 * in it. An addition is approved only on a connection of its account,
	 * unless `/invite-reset` ran since, and a sign-in only on one not signed in, guests' included, so no link
	 * moves a connection into another account. It is used up here, once; a
	 * wrong code, or a connection that cannot approve it, counts against it
	 * instead, and `maxFailures` of those cancel it (§4.11.1). Read and
	 * written under the session lock, so attempts racing each other all count.
	 */
	private async takeEmailProposal(attachment: ConnectionAttachment, token: string, state: string | undefined): Promise<StoredEmailProposal> {
		const invalid = { name: "denied", message: "Code or link is invalid or expired, request a new email" } satisfies ProtocolError;
		const link = parseEmailLinkToken(token);
		const stateId = state !== undefined ? await sha256Hex(state) : undefined;
		const id = link ? link.proposal : isEmailCode(token) ? stateId ?? attachment.emailProposal : undefined;
		if (id === undefined || (stateId !== undefined && stateId !== id)) throw invalid;
		const key = EMAIL_PROPOSAL_KEY_PREFIX + id;
		const digest = await sha256Hex(link ? link.secret : token);
		return await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: 2 }, async () => {
			const proposal = await this.ctx.storage.get<StoredEmailProposal>(key);
			if (proposal?.v !== 1 || !(proposal.expiresMs > nowMs()) || proposal.failures >= this.config.email!.policy.maxFailures) throw invalid;
			const refusal = (link ? proposal.link : proposal.code) !== digest ? (link ? invalid.message : "Code is not the one in the email, check it and try again")
				: proposal.adds ? (attachment.tier !== "registered" || attachment.userId !== proposal.adds.userId ? "That address is for another account's connection"
					: this.store.accounts.get(proposal.adds.userId)?.userHandle !== proposal.adds.userHandle ? "Your account changed, request a new email" : undefined)
					: attachment.tier !== "pending" ? "You are already signed in, sign in to another account on a new connection" : undefined;
			if (refusal !== undefined) {
				await this.ctx.storage.put(key, { ...proposal, failures: proposal.failures + 1 } satisfies StoredEmailProposal);
				throw { name: "denied", message: refusal } satisfies ProtocolError;
			}
			await this.ctx.storage.delete([key, signInExpiryKey(proposal.expiresMs, key)]);
			return proposal;
		}));
	}

	/**
	 * Approves an email proposal (§4.11.3), as redeeming a sign-in page's
	 * code does: the address, one of an account's sign-ins, signs in to its
	 * account with a bearer session token, or creates it (under the
	 * proposal's `name`, charged as a registration); an addition adds it to
	 * the account, in place of its oldest past `addressesPerUser`, which is
	 * told by email, and answers `you`. One that another account holds is `denied`.
	 */
	private async handleEmailApproval(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string): Promise<void> {
		const proposal = await this.takeEmailProposal(attachment, token, optionalString(request.params, "state"));
		delete attachment.emailProposal;
		writeSessionAttachment(socket, attachment, ["emailProposal"]);
		const credentialId = externalCredentialId("email", proposal.address);
		const owner = this.store.credentials.externalOwner(credentialId);
		const adds = proposal.adds?.userId;
		if (adds && owner === adds) {
			this.reply(socket, request, { you: this.you(connectionAttachment(socket) ?? attachment) });
			return;
		}
		const name = proposal.name ?? JOIN_DEFAULT_NAME;
		const outcome: ExternalOutcome = adds ? { action: "register", userId: adds, adds: true }
			: owner ? { action: "login", userId: owner }
				: {
					action: "register", userId: candidateUserIdFor(name, (candidate) => this.store.accounts.idTaken(candidate)),
					register: { name, userHandle: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))) },
				};
		const signIn = this.passkeySignIn(socket, attachment);
		// The approval proved the new address, so an account at its cap changes address in one step.
		if (adds) signIn.replaces = this.replacedEmails(adds);
		this.holdDeliveries(socket);
		const finished = await this.redeemExternalCode(outcome, { kind: "email", subject: proposal.address }, signIn.repository, attachment.ipKey);
		if (adds && signIn.replaces) this.tellRemovedEmails(adds, signIn.replaces, "replaced");
		await this.completePasskeySignIn(socket, attachment, request, finished, signIn, {
			adds: adds !== undefined, newAccount: outcome.action === "register" && !adds, added: "email",
		});
	}

	/**
	 * The sign-in pages' requests, which the Worker forwards here for a host
	 * the pages serve, with the server's origin and the client's address:
	 * the passkey page and `/oauth/authorize` (`GET`), their ceremonies
	 * (`POST` begin and finish), and the token endpoint.
	 */
	private async signInFetch(request: Request, route: string): Promise<Response> {
		const ipKey = trustedIpKey(request);
		if (!ipKey) return responseError(403, "Trusted client address unavailable");
		const origin = request.headers.get(SERVER_ORIGIN_HEADER) ?? "";
		if (!this.pageServes(origin) || (EXTERNAL_ROUTES.has(route) ? !this.config.externalSignIn : !this.config.passkeyPage)) return responseError(404, "Not found");
		if ((ETHEREUM_ROUTES.has(route) && !this.config.siweSignIn) || (BLUESKY_ROUTES.has(route) && !this.config.blueskySignIn)) return responseError(404, "Not found");
		const nonce = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
		try {
			if (route === "passkey" || route === "authorize") return await this.signInPage(new URL(request.url).searchParams, route === "passkey" ? "passkey" : "authorize", origin, nonce);
			if (route === "bsky-callback") return await this.blueskyCallback(new URL(request.url).searchParams, origin, ipKey, nonce);
			if (route === "token") return await this.tokenEndpoint(request, origin, ipKey);
			// The page's own requests come from the page: same origin, JSON.
			if (request.headers.get("Origin") !== origin) return pageJson(403, { error: "This request must come from the sign-in page." });
			let body: Record<string, unknown>;
			try {
				const parsed: unknown = JSON.parse(await request.text());
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
				body = parsed as Record<string, unknown>;
			} catch {
				return pageJson(400, { error: "The request was not understood." });
			}
			if (route === "begin") return await this.pageBegin(body, origin, ipKey);
			if (route === "finish") return await this.pageFinish(body, origin, ipKey);
			if (route === "eth-begin") return await this.ethereumBegin(body, origin, ipKey);
			if (route === "eth-finish") return await this.ethereumFinish(body, origin, ipKey);
			if (route === "bsky-begin") return await this.blueskyBegin(body, origin, ipKey);
			if (route === "create") return await this.createAccount(body, origin, ipKey);
			return responseError(404, "Not found");
		} catch (error) {
			const failure = error as { name?: string; code?: string; message?: string; retryAfterMs?: number };
			const kind = failure instanceof StoreError ? failure.code : failure.name;
			if (route === "token") return tokenError(kind === "retry_after" ? 429 : 400, kind === "retry_after" ? "slow_down" : "invalid_grant");
			if (PAGE_ROUTES.has(route)) return new Response(renderErrorPage("Try again later", "The server cannot take this sign-in right now.", nonce, this.pageBrand(origin)), { status: 503, headers: pageHeaders(nonce) });
			if (kind === "retry_after") return pageJson(429, { error: "Too many attempts. Wait a minute, then try again." });
			if (error instanceof AuthError) return pageJson(400, { error: "That passkey didn't work here. Try again, or use another passkey." });
			return pageJson(kind === "denied" || kind === "invalid_params" || kind === "too_large" ? 400 : 503, {
				error: kind === "denied" && failure.message && !(failure instanceof StoreError) ? failure.message : "Something went wrong. Try again.",
			});
		}
	}

	/**
	 * A sign-in page: the passkey page, or `/oauth/authorize`, for a valid
	 * request; otherwise an error shown on the page itself, never sent to an
	 * unchecked return address.
	 */
	private async signInPage(query: URLSearchParams, page: SignInPage, origin: string, nonce: string): Promise<Response> {
		const refuse = (message: string, title = "This sign-in link doesn't work") =>
			new Response(renderErrorPage(title, message, nonce, this.pageBrand(origin)), { status: 400, headers: pageHeaders(nonce) });
		const parsed = page === "passkey" ? parsePasskeyPageRequest(query, origin) : parseAuthorizePageRequest(query, origin);
		if (!parsed.ok) return refuse(parsed.error);
		const value: PasskeyPageRequest = { action: "login", ...parsed.value };
		let account: { userId: string; name: string } | undefined;
		if (value.request) {
			const found = await this.readRequestHandle(value.request, nowMs());
			if (!found) return refuse(page === "passkey" ? "This link to add a passkey has expired. Start again from the app." : "This link to add a sign-in has expired. Start again from the app.", "This link has expired");
			account = { userId: found.identity.userId, name: found.identity.name || found.identity.userId };
		}
		return this.renderPage(page, value, query.toString(), origin, nonce, { ...(account ? { account } : {}) });
	}

	/** A sign-in page's brand line: the server's title (an admin's `/server` title, where it can be read) and host. */
	private pageBrand(origin: string): { title: string; host: string } {
		return { title: this.serverTitle(), host: new URL(origin).host };
	}

	/**
	 * A sign-in page for a request already checked: the first screen, or on
	 * `/oauth/authorize`, a new account's name (`create`) or a problem to
	 * show (`notice`), as a Bluesky sign-in comes back with.
	 */
	private async renderPage(page: SignInPage, value: PasskeyPageRequest, query: string, origin: string, nonce: string,
		extra: { account?: { userId: string; name: string }; create?: NewAccountView; notice?: string }): Promise<Response> {
		const { account } = extra;
		const redirect = redirectTarget(value.redirectUri)!;
		const { who, client } = clientLabel(redirect);
		const view: SignInPageView = {
			page,
			start: extra.create ? "create" : account ? "add" : value.action,
			...this.pageBrand(origin),
			who, client,
			recognised: recognisedClient(redirect, this.config.rpOrigins),
			...(account ? { account } : {}),
			// A sign-in screen that also finds passkeys for AUTH_PASSKEY_LEGACY_RP_ID (src/legacy-passkeys.ts), asking first
			// for the RP ID the client's hints point to (`login_hint`, `rp_id_last`), where they do.
			...(!account && value.action === "login" && this.config.legacyRpId ? { legacyRpId: this.config.legacyRpId, rpId: this.config.rpId, ...await this.firstOnPage(new URLSearchParams(query), this.config.legacyRpId) } : {}),
			query,
			deny: redirectWith(value.redirectUri, { error: "access_denied", state: value.state, iss: origin }),
			...(page === "authorize" ? {
				ways: { passkey: this.config.passkeyPage, ethereum: this.config.siweSignIn, bluesky: this.config.blueskySignIn && blueskyClient(origin) !== undefined },
				...(this.config.siweSignIn && this.config.walletConnectProjectId ? { walletConnect: { projectId: this.config.walletConnectProjectId } } : {}),
				// The way the client's user chose (ext:auth_external), if this page offers it.
				...wayChosen(this.externalWays(origin), new URLSearchParams(query).get("provider")),
				maxName: this.config.limits.maxNameCodePoints,
			} : {}),
			...(extra.create ? { create: extra.create } : {}),
			...(extra.notice ? { notice: extra.notice } : {}),
		};
		const wallets = page === "authorize" && this.config.siweSignIn;
		return new Response(renderSignInPage(view, nonce), { headers: pageHeaders(nonce, { wallets, walletConnect: wallets && view.walletConnect !== undefined }) });
	}

	/**
	 * Which RP ID a sign-in page with AUTH_PASSKEY_LEGACY_RP_ID asks for first, from the
	 * client's hints (`firstKind`): `login_hint`, a `user_id`, and
	 * `rp_id_last`, an RP ID to ask for last. Anything else, or a hint naming no account, says nothing.
	 */
	private async firstOnPage(query: URLSearchParams, legacyRpId: string): Promise<{ first?: "login" | "legacy" }> {
		const hint = query.getAll("login_hint").length === 1 ? query.get("login_hint")! : undefined;
		const last = query.getAll("rp_id_last").length === 1 ? query.get("rp_id_last")! : undefined;
		// Only hints: one that can't be read (the store refusing a metered read, say) says nothing.
		try {
			const account = hint && hint.length <= 128 ? this.legacyPort().account(hint) : undefined;
			const first = firstKind({
				passkeys: account?.passkeys, since: account ? await this.legacyPort().since() : undefined,
				...(last === this.config.rpId || last === legacyRpId ? { last } : {}), rpId: this.config.rpId, legacyRpId,
			});
			return first ? { first } : {};
		} catch {
			return {};
		}
	}

	/**
	 * The page's begin: its request checked again, then a ceremony on the
	 * server's own origin, kept until finish with the request it is for.
	 * Charged as an `auth` attempt.
	 */
	private async pageBegin(body: Record<string, unknown>, origin: string, ipKey: string): Promise<Response> {
		const page = body.page === "authorize" && this.config.externalSignIn ? "authorize" : body.page === "passkey" ? "passkey" : undefined;
		const query = typeof body.query === "string" && body.query.length <= 8_192 ? new URLSearchParams(body.query) : undefined;
		if (!page || !query) return pageJson(400, { error: "The request was not understood." });
		const parsed = page === "passkey" ? parsePasskeyPageRequest(query, origin) : parseAuthorizePageRequest(query, origin);
		if (!parsed.ok) return pageJson(400, { error: parsed.error });
		// The passkey page's action is its link's; `/oauth/authorize` lets the person choose, except that an addition only adds.
		const chosen = page === "passkey" ? (parsed.value as PasskeyPageRequest).action : body.action === "register" || parsed.value.request ? "register" : "login";
		// `/oauth/authorize`'s new account, named on the page (its `register` screen).
		if (page === "authorize" && chosen === "register" && !parsed.value.request && body.name !== undefined) {
			const name = typeof body.name === "string" ? body.name.trim() : "";
			if (!name || name.length > 256) return pageJson(400, { error: "Enter a display name." });
			(parsed.value as PasskeyPageRequest).name = name;
		}
		// A sign-in with a passkey for AUTH_PASSKEY_LEGACY_RP_ID (`legacy`), or after one, a new passkey (`upgrade`): src/legacy-passkeys.ts.
		const old = legacyBegin(body, this.config.legacyRpId, chosen, (parsed.value as PasskeyPageRequest).request !== undefined);
		if (old === "refused") return pageJson(400, { error: "The request was not understood." });
		const legacy = old !== undefined && "legacy" in old;
		const upgrade = old !== undefined && "upgrade" in old ? old.upgrade : undefined;
		const action = upgrade ? "register" : chosen;
		// The new account's name, cleaned as every display name is; nothing left is no name.
		const given = (parsed.value as Partial<PasskeyPageRequest>).name;
		const cleaned = given === undefined ? undefined : cleanName(given);
		const value: PasskeyPageRequest = { ...parsed.value, action };
		if (cleaned) value.name = cleaned;
		else delete value.name;
		const named = page === "authorize" && value.name !== undefined;
		const { maxNameCodePoints, maxNameBytes } = this.config.limits;
		if (value.name !== undefined && ([...value.name].length > maxNameCodePoints || utf8Bytes(value.name) > maxNameBytes)) {
			return pageJson(400, { error: "The name for the new account is too long. Start again from the app with a shorter one." });
		}
		// A new account only where people come in by themselves (selfSignUp).
		// An upgrade from an AUTH_PASSKEY_LEGACY_RP_ID passkey adds one to an existing account.
		if (action === "register" && !value.request && !upgrade && !this.selfSignUp()) return pageJson(403, this.pageClosed());
		const now = nowMs();
		this.store.admission.reserveAuthAttempt({ ipKey, now });
		await this.noteLegacySince();
		let adds: { userId: string; name: CleanName; userHandle?: string; existing: string[] } | undefined;
		// After a sign-in with a passkey for AUTH_PASSKEY_LEGACY_RP_ID: the upgrade it offered (src/legacy-passkeys.ts).
		let upgradeKey: string | undefined;
		if (upgrade) {
			const found = await beginUpgrade(this.legacyPort(), upgrade, { origin, page, request: {
				clientId: value.clientId, redirectUri: value.redirectUri, codeChallenge: value.codeChallenge, state: value.state, resource: value.resource,
			} }, now);
			if (!found) return pageJson(400, { error: "This sign-in expired. Start again from the app." });
			upgradeKey = found.key;
			adds = found;
		} else if (value.request) {
			const found = await this.readRequestHandle(value.request, now);
			if (!found) return pageJson(400, { error: "This link to add a passkey has expired. Start again from the app." });
			if (this.store.credentials.signIns(found.identity.userId).length >= MAX_PASSKEYS_PER_USER) return pageJson(400, { error: `Accounts hold at most ${MAX_PASSKEYS_PER_USER} passkeys and other sign-ins.` });
			const existing = await this.excludedPasskeys(found.identity.userId);
			adds = { userId: found.identity.userId, name: found.identity.name || cleanName(found.identity.userId), existing, ...(found.record.userHandle ? { userHandle: found.record.userHandle } : {}) };
		}
		const begun = await this.webAuthn.begin(action, origin, now,
			adds ? { user_id: adds.userId, name: adds.name, tier: "registered" } : undefined, adds?.existing ?? [], undefined, {
				...(cleaned ? { name: cleaned } : {}),
				userIdTaken: (userId) => this.store.accounts.idTaken(userId),
				...(adds ? { adds: adds.userHandle ? { userHandle: adds.userHandle } : {} } : {}),
			}, { page: true, ...(legacy ? { legacy: true } : {}) });
		const ceremony: StoredPageCeremony = {
			v: 1, page, challenge: begun.challenge,
			request: { clientId: value.clientId, redirectUri: value.redirectUri, codeChallenge: value.codeChallenge, state: value.state, resource: value.resource },
			...(adds ? { addsUserId: adds.userId } : {}),
			...(upgradeKey ? { upgrade: upgradeKey } : {}),
			...(named ? { named: true } : {}),
			expiresMs: begun.challenge.expiresAt,
		};
		await this.putSignInRecord(PAGE_CEREMONY_KEY_PREFIX + await sha256Hex(begun.challenge.challengeId), ceremony);
		await this.rescheduleAlarm();
		return pageJson(200, { challenge_id: begun.challenge.challengeId, public_key: begun.publicKey });
	}

	/** The passkey page's refusal of a new account where selfSignUp says no. */
	private pageClosed(): Record<string, unknown> {
		return { error: this.config.access === "private" ? "This server is invite-only. Ask an admin for an invite link." : "The Public Lobby is closed. Ask for an invite link." };
	}

	/**
	 * The page's finish: the ceremony is used up, verified on the server's
	 * origin (no frame, user verification), and a code issued for its
	 * request, which the page sends straight back to the client: its one
	 * screen asked before the passkey. A new account's passkey is kept with
	 * the code, and the account created when it is redeemed; until then it is
	 * pending (pendingCredential). A login with a passkey that is neither
	 * an account's nor pending answers `unknown_credential`.
	 */
	private async pageFinish(body: Record<string, unknown>, origin: string, ipKey: string): Promise<Response> {
		// "Not now" on the upgrade after a sign-in with a passkey for AUTH_PASSKEY_LEGACY_RP_ID (src/legacy-passkeys.ts).
		if (body.skip === true) {
			const now = nowMs();
			this.store.admission.reserveAuthAttempt({ ipKey, now });
			const answer = await skipUpgrade(this.legacyPort(), body, origin, now);
			return pageJson(answer.status, answer.body);
		}
		const challengeId = typeof body.challenge_id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(body.challenge_id) ? body.challenge_id : undefined;
		if (!challengeId) return pageJson(400, { error: "The request was not understood." });
		const now = nowMs();
		const finishedKey = PAGE_FINISHED_KEY_PREFIX + await sha256Hex(challengeId);
		const sent = JSON.stringify(body.credential ?? null);
		// The same finish again, whose answer was lost on the way (the page retries it): that answer
		// again, before the attempt is charged, so a retry is never refused for the first one.
		const earlier = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredPageFinished>(finishedKey));
		if (earlier?.v === 1 && earlier.expiresMs > now && earlier.origin === origin) {
			const answer = await openFinishAnswer(sent, earlier);
			if (answer) return pageJson(200, answer);
		}
		this.store.admission.reserveAuthAttempt({ ipKey, now });
		const ceremony = await this.takeSignInRecord<StoredPageCeremony>(PAGE_CEREMONY_KEY_PREFIX + await sha256Hex(challengeId));
		if (ceremony?.v !== 1 || !(ceremony.expiresMs > now) || ceremony.challenge.challengeId !== challengeId || ceremony.request.resource !== origin) {
			return pageJson(400, { error: "This passkey request expired. Try again." });
		}
		const answer = await this.finishPageCeremony(ceremony, challengeId, body, origin, ipKey, now);
		// Kept for a retry of this finish, as long as a code lasts: the page can't tell an answer lost
		// on the way from no answer, and its passkey is made. Best effort: the finish itself worked.
		if (answer.status === 200) {
			try {
				await this.putSignInRecord(finishedKey, { v: 1, origin, ...await sealFinishAnswer(sent, answer.body), expiresMs: now + CODE_TTL_MS } satisfies StoredPageFinished);
			} catch { /* a retry then finds the ceremony used up, as before */ }
		}
		return pageJson(answer.status, answer.body);
	}

	/** The page's finish, once its ceremony is taken: the answer, for `pageFinish` to send and keep. */
	private async finishPageCeremony(ceremony: StoredPageCeremony, challengeId: string, body: Record<string, unknown>, origin: string, ipKey: string, now: number): Promise<{ status: number; body: Record<string, unknown> }> {
		const out = (status: number, answer: Record<string, unknown>) => ({ status, body: answer });
		const action = ceremony.challenge.action;
		// A new account only where people come in by themselves: a ceremony
		// begun before the mode changed issues no code (selfSignUp).
		if (action === "register" && !ceremony.addsUserId && !this.selfSignUp()) return out(403, this.pageClosed());
		let credential: Record<string, unknown>;
		try {
			credential = passkeyCredentialParam(body, action);
		} catch {
			return out(400, { error: "The passkey's answer was not understood. Try again." });
		}
		let created: { userId: string; name: CleanName; userHandle: string; credential: StoredCredential } | undefined;
		const repository: CredentialRepository = {
			getCredential: (credentialId) => this.store.credentials.get(credentialId),
			getIdentity: (userId) => {
				const identity = this.store.accounts.get(userId);
				return identity ? { user_id: identity.userId, name: identity.name } : null;
			},
			// Kept with the code, not written: the account, or the addition, is the redeemer's.
			registerCredential: (input) => {
				if (this.store.credentials.get(input.credential.credentialId)) throw new AuthError("This passkey is already registered");
				created = { userId: input.userId, name: input.name, userHandle: input.userHandle, credential: input.credential };
				return { user_id: input.userId, name: input.name };
			},
			updateCredentialCounter: (credentialId, counter) => this.store.credentials.updateCounter(credentialId, counter),
		};
		let finished: Awaited<ReturnType<WebAuthnService["finish"]>>;
		try {
			finished = await this.webAuthn.finish(ceremony.challenge, challengeId, credential, repository, {
				now, ipKey, ...(ceremony.addsUserId ? { identity: { user_id: ceremony.addsUserId, tier: "registered" as const } } : {}),
			});
		} catch (error) {
			// A passkey no account has, nor a code about to give it one, such as
			// one made here whose code was never redeemed: the script asks the
			// device to drop it. Anything else, or a failed read, is the usual error.
			// Never for a passkey for AUTH_PASSKEY_LEGACY_RP_ID, which other sites may have made.
			if (error instanceof UnknownCredentialError && this.config.signalUnknownPasskeys && ceremony.challenge.rpId === this.config.rpId && !await this.pendingCredential(error.credentialId)) {
				return out(400, { error: "This passkey isn't for an account here. Try another passkey, or cancel to go back.", unknown_credential: true });
			}
			throw error;
		}
		// The upgrade after a sign-in with a passkey for AUTH_PASSKEY_LEGACY_RP_ID (src/legacy-passkeys.ts).
		if (ceremony.upgrade) {
			const answer = await finishUpgrade(this.legacyPort(), ceremony.upgrade, created, origin, { now, ipKey });
			return out(answer.status, answer.body);
		}
		const record: Omit<StoredSignInCode, "expiresMs"> = {
			v: 1, page: ceremony.page, action, ...ceremony.request,
			userId: finished.identity.user_id,
			...(finished.credential ? { credentialId: finished.credential.credentialId } : {}),
			...(created ? { register: { name: created.name, userHandle: created.userHandle, credential: created.credential } } : {}),
			...(ceremony.addsUserId ? { adds: true } : {}),
			...(ceremony.named && created ? { named: true } : {}),
		};
		// After a sign-in with a passkey for AUTH_PASSKEY_LEGACY_RP_ID, the page offers one for AUTH_PASSKEY_RP_ID
		// first, and the code is issued when that ends (src/legacy-passkeys.ts).
		if (ceremony.challenge.rpId !== this.config.rpId) {
			const upgrade = await offerUpgrade(this.legacyPort(), record.userId, record as unknown as Record<string, unknown>, { origin, page: ceremony.page, request: ceremony.request }, now);
			if (upgrade) return out(200, { upgrade });
		}
		return out(200, { redirect: await this.issuePageCode(record, origin) });
	}

	/**
	 * Issues a sign-in page's code for its record (5 minutes, single use,
	 * under its SHA-256), a new passkey it holds marked pending first; the
	 * redirect back to the client with it.
	 */
	private async issuePageCode(fields: Omit<StoredSignInCode, "expiresMs">, origin: string): Promise<string> {
		const code = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const record: StoredSignInCode = { ...fields, expiresMs: nowMs() + CODE_TTL_MS };
		// Before the code, so no code holds a passkey that is not marked pending.
		if (record.register && !record.external) {
			await this.putSignInRecord(PENDING_CREDENTIAL_KEY_PREFIX + await sha256Hex(record.register.credential.credentialId), {
				v: 1, expiresMs: record.expiresMs + PENDING_CREDENTIAL_GRACE_MS,
			} satisfies StoredPendingCredential);
		}
		await this.putSignInRecord(SIGN_IN_CODE_KEY_PREFIX + await sha256Hex(code), record);
		return redirectWith(record.redirectUri, { code, state: record.state, iss: origin });
	}

	/** What the sign-in with a passkey for AUTH_PASSKEY_LEGACY_RP_ID, and its upgrade, use here (src/legacy-passkeys.ts). */
	private legacyPort(): LegacyPort {
		return {
			account: (userId) => {
				const identity = this.store.accounts.get(userId);
				if (!identity) return undefined;
				const passkeys = this.store.credentials.passkeys(userId).map(({ credentialId, createdMs }) => ({ credentialId, createdMs }));
				const mayAddPasskey = identity.userId !== ADMIN_USER_ID && !(identity.roles ?? []).includes("bot") && !isBotId(identity.userId) && passkeys.length < MAX_PASSKEYS_PER_USER;
				return { name: identity.name || cleanName(identity.userId), ...(identity.userHandle ? { userHandle: identity.userHandle } : {}), passkeys, mayAddPasskey };
			},
			// Recorded on first use as when this object woke: a deploy restarts it, and its
			// clients sign in again (afterSignIn) before they can make a passkey on it.
			since: async () => {
				if (this.legacySince !== undefined) return this.legacySince;
				try {
					const stored = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<number>(SINCE_KEY));
					if (typeof stored === "number") return this.legacySince = stored;
					const since = this.wokeMs;
					await this.store.meter.foreground({ writes: 1 }, () => this.ctx.storage.put(SINCE_KEY, since));
					return this.legacySince = since;
				} catch {
					return undefined;
				}
			},
			put: (key, record) => this.putSignInRecord(key, record),
			read: (key) => this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredUpgrade>(key)),
			take: (key) => this.takeSignInRecord<StoredUpgrade>(key),
			addPasskey: (input) => {
				this.store.credentials.add(input);
				recordMetric(this.runtimeEnv.METRICS, "sign_in", ["passkey", "add"]);
			},
			tellAdded: (userId) => {
				for (const peer of this.connectionsOf(userId)) {
					this.deliverTo(peer, { method: "message", params: { from: { ...PRIVATE_IDENTITY }, body: {
						text: "A passkey was added to your account on the passkey page. If it wasn't you, remove it with `/logins`.", format: "markdown",
					} } });
				}
			},
			issueCode: (code, origin) => this.issuePageCode(code as unknown as Omit<StoredSignInCode, "expiresMs">, origin),
		};
	}

	/**
	 * Whether a code from the passkey page that may still be redeemed holds
	 * a new passkey with this credential ID (pageFinish). Any record but an
	 * expired one counts; a failed read throws.
	 */
	private async pendingCredential(credentialId: string): Promise<boolean> {
		const key = PENDING_CREDENTIAL_KEY_PREFIX + await sha256Hex(credentialId);
		const record = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredPendingCredential>(key));
		if (record === undefined) return false;
		return !(record?.v === 1 && typeof record.expiresMs === "number" && record.expiresMs <= nowMs());
	}

	/**
	 * `POST /oauth/token` (`ext:oauth`, RFC 6749 §4.1.3): an
	 * `/oauth/authorize` code for an Apron bearer token, which signs in with
	 * `scheme: "token"` from any origin. A new account's code creates it
	 * here. Passkey-page codes finish only `webauthn`, so are refused.
	 * The public client's `client_id` comes in the body or with HTTP Basic
	 * and an empty password (basicClientId), or both if they agree. A
	 * request refused before the code is looked up (its form, grant type,
	 * client or `resource`) leaves the code usable, so a client that tries
	 * Basic first and then the body, as x/oauth2's AutoDetect does, keeps
	 * its code; any attempt to redeem it uses it up (takeSignInCode).
	 */
	private async tokenEndpoint(request: Request, origin: string, ipKey: string): Promise<Response> {
		const form = new URLSearchParams(await request.text());
		if (form.get("grant_type") !== "authorization_code") return tokenError(400, "unsupported_grant_type");
		const params: Record<string, unknown> = {};
		for (const name of ["code", "code_verifier", "redirect_uri"]) {
			const values = form.getAll(name);
			if (values.length !== 1 || !values[0]) return tokenError(400, "invalid_request");
			params[name] = values[0];
		}
		const inBody = form.getAll("client_id");
		if (inBody.length > 1 || (inBody.length === 1 && !inBody[0])) return tokenError(400, "invalid_request");
		const basic = basicClientId(request.headers.get("Authorization"));
		if (basic === null || (basic !== undefined && inBody.length === 1 && inBody[0] !== basic)) return tokenError(401, "invalid_client");
		const clientId = basic ?? inBody[0];
		if (!clientId) return tokenError(400, "invalid_request");
		params.client_id = clientId;
		const resource = form.getAll("resource");
		if (resource.length > 1 || (resource.length === 1 && resource[0] !== origin)) return tokenError(400, "invalid_target");
		this.store.admission.reserveAuthAttempt({ ipKey, now: nowMs() });
		// An addition's code adds to a signed-in connection's account (handleExternal), which a token request has none of.
		const code = await this.takeSignInCode(params, "authorize", origin, (record) => {
			if (record.adds) throw { name: "denied", message: "Sign-in code is invalid or expired" } satisfies ProtocolError;
		});
		let handle: string | undefined;
		const repository: CredentialRepository = {
			getCredential: (credentialId) => this.store.credentials.get(credentialId),
			getIdentity: (userId) => {
				const identity = this.store.accounts.get(userId);
				handle = identity?.userHandle;
				return identity ? { user_id: identity.userId, name: identity.name } : null;
			},
			registerCredential: (input) => {
				// Refused, the token request is `invalid_grant`.
				const place = this.newAccountPlace();
				if (place.waiting) this.applyAccess();
				handle = input.userHandle;
				const identity = this.store.accounts.register({ ...input, ...place });
				for (const record of identity.broadcasts) this.broadcastRecord(record);
				// No connection to read it from: the account as it was made.
				if (place.waiting) this.announceNewcomer(identity.userId, identity.rooms, userObject(storedFacts({ ...identity, roles: this.storedRoles(identity) }), "current"));
				return { user_id: identity.userId, name: identity.name };
			},
			updateCredentialCounter: (credentialId, counter) => this.store.credentials.updateCounter(credentialId, counter),
		};
		const finished = await this.redeemPasskeyCode(code, repository, ipKey);
		// A waiting account gets no session where it cannot sign in (`private`).
		if (this.config.access === "private" && this.store.accounts.get(finished.identity.user_id)?.waiting) throw { name: "denied", message: WAITING_REFUSED } satisfies ProtocolError;
		const token = await this.issueSession(finished.identity.user_id, undefined, nowMs(), handle);
		// Here, since the client signs in with the token, which is not counted.
		recordMetric(this.runtimeEnv.METRICS, "sign_in", [code.external?.kind ?? "passkey", code.action === "register" ? "new" : "login"]);
		await this.rescheduleAlarm();
		return new Response(JSON.stringify({ access_token: token, token_type: "Bearer", expires_in: this.config.limits.sessionTtlSeconds }), { headers: tokenHeaders() });
	}

	// --- `/oauth/authorize`'s other sign-ins: Ethereum (src/ethereum.ts) and Bluesky (src/atproto.ts) ---

	/**
	 * Where the page's script was opened, from its query: the client's
	 * request, checked again, and an addition's account from its `request`
	 * handle. Charged as an `auth` attempt.
	 */
	private async authorizeContext(body: Record<string, unknown>, origin: string, ipKey: string): Promise<{ context: StoredAuthorizeContext } | { refused: Response }> {
		const query = typeof body.query === "string" && body.query.length <= 8_192 ? new URLSearchParams(body.query) : undefined;
		if (!query) return { refused: pageJson(400, { error: "The request was not understood." }) };
		const parsed = parseAuthorizePageRequest(query, origin);
		if (!parsed.ok) return { refused: pageJson(400, { error: parsed.error }) };
		this.store.admission.reserveAuthAttempt({ ipKey, now: nowMs() });
		const { request: handle, ...request } = parsed.value;
		let addsUserId: string | undefined;
		if (handle) {
			const found = await this.readRequestHandle(handle, nowMs());
			if (!found) return { refused: pageJson(400, { error: "This link to add a sign-in has expired. Start again from the app." }) };
			addsUserId = found.identity.userId;
		}
		return { context: { request, query: query.toString(), ...(addsUserId ? { addsUserId } : {}) } };
	}

	/**
	 * After an external sign-in is verified on the page: a code that signs in
	 * to the account it belongs to; on an addition, one that adds it to that
	 * account (or signs in, if it is that account's already); else a new
	 * account's name to ask for, under a ticket (`POST /oauth/create`), with
	 * the name `suggest` finds (an ENS name, a handle) where it fits the
	 * server's name limits. A sign-in that belongs to another account is never
	 * added to this one.
	 */
	private async externalSignedIn(context: StoredAuthorizeContext, who: ExternalSignIn & { suggest: () => Promise<string | undefined> }, origin: string): Promise<Record<string, unknown>> {
		const external: ExternalSignIn = { kind: who.kind, subject: who.subject, ...(who.signer ? { signer: who.signer } : {}) };
		const owner = this.store.credentials.externalOwner(externalCredentialId(who.kind, who.subject));
		const fields = { v: 1 as const, page: "authorize" as const, ...context.request, external };
		const what = who.kind === "ethereum" ? "Ethereum account" : "Bluesky account";
		if (context.addsUserId) {
			if (owner && owner !== context.addsUserId) return { error: `This ${what} already signs in to another account here. Sign in to that account instead, or use another.` };
			if (!owner && this.store.credentials.signIns(context.addsUserId).length >= MAX_PASSKEYS_PER_USER) {
				return { error: `Accounts hold at most ${MAX_PASSKEYS_PER_USER} passkeys and other sign-ins.` };
			}
			const redirect = await this.issuePageCode(owner ? { ...fields, action: "login", userId: owner } : { ...fields, action: "register", userId: context.addsUserId, adds: true }, origin);
			await this.rescheduleAlarm();
			return { redirect };
		}
		if (owner) {
			const redirect = await this.issuePageCode({ ...fields, action: "login", userId: owner }, origin);
			await this.rescheduleAlarm();
			return { redirect };
		}
		const ticket = `nt_${bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
		let found = "";
		try {
			found = (await who.suggest())?.trim() ?? "";
		} catch { /* no suggestion */ }
		// The handle or ENS name is the new account's `user_id` too, as it is, where it makes one and is free.
		const preferred = externalUserId(found);
		const userId = preferred && !this.store.accounts.idTaken(preferred) ? preferred : undefined;
		await this.putSignInRecord(NEW_ACCOUNT_KEY_PREFIX + await sha256Hex(ticket), {
			v: 1, ...context, kind: who.kind, subject: who.subject, ...(who.signer ? { signer: who.signer } : {}), ...(userId ? { userId } : {}), expiresMs: nowMs() + NEW_ACCOUNT_TTL_MS,
		} satisfies StoredNewAccount);
		await this.rescheduleAlarm();
		const { maxNameCodePoints, maxNameBytes } = this.config.limits;
		const suggested = cleanName(found);
		const name = [...suggested].length <= maxNameCodePoints && utf8Bytes(suggested) <= maxNameBytes ? suggested : "";
		return { create: { ticket, kind: who.kind, name, ...(userId ? { userId } : {}) } satisfies NewAccountView };
	}

	/** `POST /oauth/create`: a new account for an external sign-in, under the name the person chose on the page; the code that creates it when the client redeems it. */
	private async createAccount(body: Record<string, unknown>, origin: string, ipKey: string): Promise<Response> {
		const ticket = typeof body.ticket === "string" && /^nt_[A-Za-z0-9_-]{43}$/.test(body.ticket) ? body.ticket : undefined;
		if (!ticket) return pageJson(400, { error: "The request was not understood." });
		// Cleaned as every display name is; one that shows nothing is none.
		const name = typeof body.name === "string" ? cleanName(body.name) : "";
		const { maxNameCodePoints, maxNameBytes } = this.config.limits;
		if (!name) return pageJson(400, { error: "Enter a display name." });
		if ([...name].length > maxNameCodePoints || utf8Bytes(name) > maxNameBytes) return pageJson(400, { error: `Names are at most ${maxNameCodePoints} characters. Choose a shorter one.` });
		this.store.admission.reserveAuthAttempt({ ipKey, now: nowMs() });
		const record = await this.takeSignInRecord<StoredNewAccount>(NEW_ACCOUNT_KEY_PREFIX + await sha256Hex(ticket));
		if (record?.v !== 1 || !(record.expiresMs > nowMs()) || record.request.resource !== origin) return pageJson(400, { error: "This sign-in expired. Start again from the app." });
		const credentialId = externalCredentialId(record.kind, record.subject);
		const signer = record.signer ? { signer: record.signer } : {};
		if (this.store.credentials.externalOwner(credentialId)) return pageJson(400, { error: "An account was made for this sign-in meanwhile. Start again from the app to sign in to it." });
		// The sign-in's own name where it made one and it is still free, else one from the name chosen here.
		const taken = (candidate: string) => this.store.accounts.idTaken(candidate);
		const userId = record.userId && externalUserId(record.userId) === record.userId && !taken(record.userId) ? record.userId : candidateUserIdFor(name, taken);
		const userHandle = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
		const redirect = await this.issuePageCode({
			v: 1, page: "authorize", ...record.request, action: "register", userId,
			register: { name, userHandle, credential: { credentialId, userId, publicKey: "", counter: 0, external: record.kind, ...signer } },
			external: { kind: record.kind, subject: record.subject, ...signer }, named: true,
		}, origin);
		await this.rescheduleAlarm();
		return pageJson(200, { redirect });
	}

	/**
	 * `POST /oauth/ethereum/begin`: the Sign-In with Ethereum message (EIP-4361)
	 * for the address the wallet shared, on its chain, for this server's
	 * host, kept under a challenge ID until the signature comes back.
	 */
	private async ethereumBegin(body: Record<string, unknown>, origin: string, ipKey: string): Promise<Response> {
		const address = parseAddress(body.address);
		const chainId = parseChainId(body.chain_id);
		if (!address) return pageJson(400, { error: "The wallet didn't share an address. Try again." });
		if (!chainId) return pageJson(400, { error: "The wallet didn't say which network it's on. Try again." });
		const found = await this.authorizeContext(body, origin, ipKey);
		if ("refused" in found) return found.refused;
		const now = nowMs();
		const challengeId = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const nonce = toHex(crypto.getRandomValues(new Uint8Array(12)));
		const message = siweMessage({
			domain: new URL(origin).host, address,
			statement: siweStatement(this.serverMetadata().title ?? this.config.rpName),
			uri: origin, chainId, nonce, issuedAt: new Date(now), expirationTime: new Date(now + SIWE_TTL_MS),
		});
		await this.putSignInRecord(ETHEREUM_KEY_PREFIX + await sha256Hex(challengeId), {
			v: 1, ...found.context, address, chainId, message, nonce, expiresMs: now + SIWE_TTL_MS,
		} satisfies StoredEthereumSignIn);
		await this.rescheduleAlarm();
		return pageJson(200, { challenge_id: challengeId, message });
	}

	/**
	 * `POST /oauth/ethereum/finish`: the message's signature, used up once
	 * tried: the address's key's (`personal_sign`), or on chain 1, where
	 * AUTH_SIWE_ETH_RPC_URL reaches, its smart account's (EIP-1271, ERC-6492). A new
	 * account's name is the address's ENS name, where it has one and
	 * AUTH_SIWE_ETH_RPC_URL can find it.
	 */
	private async ethereumFinish(body: Record<string, unknown>, origin: string, ipKey: string): Promise<Response> {
		const challengeId = typeof body.challenge_id === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.challenge_id) ? body.challenge_id : undefined;
		if (!challengeId || !wellFormedSignature(body.signature)) return pageJson(400, { error: "The request was not understood." });
		const signature = body.signature;
		const now = nowMs();
		this.store.admission.reserveAuthAttempt({ ipKey, now });
		const record = await this.takeSignInRecord<StoredEthereumSignIn>(ETHEREUM_KEY_PREFIX + await sha256Hex(challengeId));
		if (record?.v !== 1 || !(record.expiresMs > now) || record.request.resource !== origin) return pageJson(400, { error: "This sign-in expired. Try again." });
		const client = ethereumClient(this.config.ethRpcUrl, this.outboundFetch);
		const signer = await siweSigner(client, { message: record.message, signature, address: record.address, domain: new URL(origin).host, nonce: record.nonce, chainId: record.chainId });
		if (!signer) return pageJson(400, { error: "That signature isn't from the address the wallet shared. Try again." });
		// An address linked by its key never takes the chain's (the RPC endpoint's) word for a signature again.
		const linked = this.store.credentials.externalSignIn(externalCredentialId("ethereum", record.address));
		if (linked && signer === "contract" && linked.signer !== "contract") {
			return pageJson(400, { error: "This address signs in here with its own key. Sign the message with the wallet that holds it." });
		}
		return pageJson(200, await this.externalSignedIn(record, {
			kind: "ethereum", subject: record.address, signer,
			suggest: async () => this.config.ethRpcUrl ? await ensName(client, record.address) : undefined,
		}, origin));
	}

	/**
	 * `POST /oauth/bluesky/begin`: the account a handle names, and its sign-in
	 * server, which takes this server's request (PAR, PKCE, DPoP) and is where
	 * the page goes next. Kept under the request's `state` until the callback.
	 */
	private async blueskyBegin(body: Record<string, unknown>, origin: string, ipKey: string): Promise<Response> {
		const client = blueskyClient(origin);
		if (!client) return pageJson(400, { error: "Bluesky sign-in needs this server on https." });
		const input = parseAccountInput(body.handle);
		if (!input) return pageJson(400, { error: "That isn't a handle. Enter one such as alice.bsky.social." });
		const found = await this.authorizeContext(body, origin, ipKey);
		if ("refused" in found) return found.refused;
		const { clientId, redirectUri } = client;
		const codeVerifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const codeChallenge = bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier))));
		const state = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		let account: Awaited<ReturnType<typeof resolveAccount>>;
		let pushed: Awaited<ReturnType<typeof pushAuthorization>>;
		const key = await newDpopKey();
		try {
			account = await resolveAccount(input, this.outboundFetch);
			pushed = await pushAuthorization(this.outboundFetch, account, { clientId, redirectUri, state, codeChallenge, loginHint: account.handle ?? account.did, key });
		} catch (error) {
			if (error instanceof BlueskyError) return pageJson(400, { error: `${error.message}. Check the handle and try again.` });
			throw error;
		}
		const now = nowMs();
		await this.putSignInRecord(BLUESKY_KEY_PREFIX + await sha256Hex(state), {
			v: 1, ...found.context, did: account.did, ...(account.handle ? { handle: account.handle } : {}), issuer: account.issuer, tokenEndpoint: account.tokenEndpoint,
			clientId, redirectUri, codeVerifier, key, ...(pushed.nonce ? { nonce: pushed.nonce } : {}), expiresMs: now + BLUESKY_FLOW_TTL_MS,
		} satisfies StoredBlueskySignIn);
		await this.rescheduleAlarm();
		return pageJson(200, { redirect: pushed.url });
	}

	/**
	 * `GET /oauth/bluesky/callback`: the account's sign-in server sends the
	 * person back with a code, which this server redeems there for the DID it
	 * signed in, which must be the one the handle named. Then on to the client
	 * with a code, or the page asks a new account's name (the handle, to
	 * start with). Anything else opens the page again, saying what happened.
	 */
	private async blueskyCallback(query: URLSearchParams, origin: string, ipKey: string, nonce: string): Promise<Response> {
		const refuse = (message: string) => new Response(renderErrorPage("This sign-in didn't finish", message, nonce, this.pageBrand(origin)), { status: 400, headers: pageHeaders(nonce) });
		const state = query.getAll("state").length === 1 ? query.get("state")! : undefined;
		if (!state || state.length > 128) return refuse("Bluesky sent you back without the sign-in it was for.");
		const now = nowMs();
		this.store.admission.reserveAuthAttempt({ ipKey, now });
		const record = await this.takeSignInRecord<StoredBlueskySignIn>(BLUESKY_KEY_PREFIX + await sha256Hex(state));
		if (record?.v !== 1 || !(record.expiresMs > now) || record.request.resource !== origin) return refuse("This sign-in expired.");
		const account = record.addsUserId ? this.store.accounts.get(record.addsUserId) : undefined;
		const again = (notice: string) => this.renderPage("authorize", { action: "login", ...record.request }, record.query, origin, nonce, {
			notice, ...(account ? { account: { userId: account.userId, name: account.name || account.userId } } : {}),
		});
		const error = query.get("error");
		if (error) return again(error === "access_denied" ? "Bluesky sign-in was cancelled." : "Bluesky couldn't sign you in. Try again.");
		const code = query.getAll("code").length === 1 ? query.get("code")! : undefined;
		if (!code || code.length > 2_048) return again("Bluesky sent you back without a sign-in. Try again.");
		if (query.get("iss") !== record.issuer) return again("That answer didn't come from your account's sign-in server. Try again.");
		let did: string;
		try {
			did = await redeemAuthorization(this.outboundFetch, {
				tokenEndpoint: record.tokenEndpoint, clientId: record.clientId, redirectUri: record.redirectUri, code, codeVerifier: record.codeVerifier,
				key: record.key, ...(record.nonce ? { nonce: record.nonce } : {}),
			});
		} catch (failure) {
			if (failure instanceof BlueskyError) return again(`${failure.message}. Try again.`);
			throw failure;
		}
		if (did !== record.did) return again("Bluesky signed in another account than the handle you entered. Try again.");
		const result = await this.externalSignedIn(record, {
			kind: "bluesky", subject: did,
			suggest: async () => record.handle,
		}, origin);
		if (typeof result.redirect === "string") return new Response(null, { status: 303, headers: { Location: result.redirect, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
		if (result.create) return this.renderPage("authorize", { action: "login", ...record.request }, record.query, origin, nonce, { create: result.create as NewAccountView });
		return again(String(result.error));
	}

	/** Drops expired sign-in records (codes, their pending passkeys, page ceremonies, addition handles) from their expiry index; whether a full batch was processed. */
	private async sweepSignIn(now: number): Promise<boolean> {
		const end = `${SIGN_IN_EXPIRY_PREFIX}${Math.max(0, Math.trunc(now)).toString().padStart(16, "0")}￿`;
		const dueProbe = await this.store.meter.maintenance({ reads: 1 }, () => this.ctx.storage.list<SignInExpiryEntry>({ prefix: SIGN_IN_EXPIRY_PREFIX, end, limit: 1 }), now);
		if (dueProbe.size === 0) return false;
		return await this.store.meter.maintenance({ reads: SESSION_CLEANUP_BATCH + 1, writes: 2 * SESSION_CLEANUP_BATCH }, async () => {
			const indexed = await this.ctx.storage.list<SignInExpiryEntry>({ prefix: SIGN_IN_EXPIRY_PREFIX, end, limit: SESSION_CLEANUP_BATCH });
			// A record is written once and never renewed, so its entry's time is its own: both go.
			const keys = [...indexed].flatMap(([indexKey, entry]) => entry?.v === 1 && typeof entry.key === "string" && SIGN_IN_RECORD_KEY.test(entry.key) ? [indexKey, entry.key] : [indexKey]);
			if (keys.length) await this.ctx.storage.delete(keys);
			return indexed.size >= SESSION_CLEANUP_BATCH;
		}, now);
	}

	/**
	 * The display name a passkey registration asks for, if any: trimmed, and
	 * within the name limits. It also seeds the new `user_id` (`foo_1234`).
	 */
	private requestedName(params: Record<string, unknown>): CleanName | undefined {
		const requested = optionalString(params, "name");
		// Cleaned as every display name is; one that cleans to nothing is none.
		const name = requested === undefined ? undefined : cleanName(requested);
		if (!name) return undefined;
		const { maxNameCodePoints, maxNameBytes } = this.config.limits;
		if ([...name].length > maxNameCodePoints || utf8Bytes(name) > maxNameBytes) {
			throw { name: "too_large", message: "name is too long" } satisfies ProtocolError;
		}
		return name;
	}

	/**
	 * The guest a sign-in is about to replace on `socket`, as its attachment
	 * holds it now (its rooms, chosen status, and what others were told of it),
	 * or null when the connection is not a guest's. Read before the connection
	 * changes, for guestLeaves.
	 */
	private guestBefore(socket: WebSocketConnection, attachment: ConnectionAttachment): ConnectionAttachment | null {
		if (attachment.tier !== "anonymous") return null;
		const current = connectionAttachment(socket) ?? attachment;
		return { ...current, rooms: [...(current.rooms ?? attachment.rooms ?? [])] };
	}

	/**
	 * After a guest connection signs in (§3.3): a `newAccount` (passkey
	 * registration, sign-up invite, `external`) is the same person under a
	 * new `user_id`, so those who shared a room with the guest or share one
	 * with the account get `user` `new` with `old`, and so does the
	 * connection itself, after its `auth` result: `you` carries no `old`
	 * (§3.3.3), so this is how its client learns that what the guest posted
	 * is the account's. Its `new` carries the account's roles (`waiting` for
	 * one the lobby holds), not `guest`. In lobby mode the guest's logged
	 * join of the lobby gets its logged leave after the account's own logged
	 * joins (the lobby, and `general` for a welcomed or invited guest) and
	 * before `new` with `old`, so the log shows the guest gone to whoever
	 * reads it later, and a live client links the two once both are in;
	 * the change is kept (Accounts.noteGuestAccount) for `/welcome` and for
	 * clients that list their rooms later.
	 * Signing in to an
	 * existing account is not that: the guest departs as a guest that
	 * disconnects does (its connected memberships go with it, its logged
	 * lobby leave in lobby mode, and its status turns `offline` after the
	 * offline grace, if others were told one), with no `old` link, and the
	 * account shows only through the usual paths, so an `invisible` or `""`
	 * account tells others nothing.
	 */
	private async guestLeaves(socket: WebSocketConnection, attachment: ConnectionAttachment, previous: ConnectionAttachment | null, newAccount: boolean): Promise<void> {
		if (!previous?.userId) return;
		if (!newAccount) {
			this.connectionGone(previous);
			return;
		}
		// Marked before anything awaits, so a listing the client sends on its `auth` result, before the change is told
		// below, doesn't tell it too (resendRenames): it is told the change once.
		const signedUp = this.lobby() ? connectionAttachment(socket) : null;
		if (signedUp && signedUp.userId !== previous.userId && isGuestId(previous.userId)) {
			signedUp.signedUpFrom = previous.userId;
			writeAttachment(socket, signedUp);
		}
		await this.guestLobbyGone(previous);
		const user = this.current(connectionAttachment(socket) ?? attachment);
		const old = publicIdentity(previous);
		// In lobby mode the change is kept, as the guest's records keep its id:
		// `/welcome` of the guest reaches the account, and those who list their
		// rooms later are told the change (handleRoomList). Best effort: a
		// refused write leaves only them untold.
		if (this.lobby() && user && old && old.user_id !== user.user_id) {
			try {
				this.store.accounts.noteGuestAccount(old.user_id, user.user_id);
			} catch (error) {
				console.warn(JSON.stringify({ event: "guest_account_note_failed", reason: errorToProtocol(error).message }));
			}
		}
		this.announceUser(socket, user, [...(previous.rooms ?? []), ...(attachment.rooms ?? [])], old);
		if (user && old && old.user_id !== user.user_id) this.deliverTo(socket, { method: "user", params: { new: user, old } });
	}

	/**
	 * A registered user's joined rooms for a connection it is authenticating:
	 * those of its other live connections, which are kept current, or else the
	 * ones stored with the identity.
	 */
	private registeredRooms(socket: WebSocketConnection, userId: string): string[] {
		return this.liveRoomsOf(userId, socket) ?? this.store.accounts.get(userId)?.rooms ?? [...DEFAULT_JOINED_ROOMS];
	}

	/**
	 * Makes room for `socket`, just signed in as `userId`, within
	 * registeredConnectionsPerUser. Stale connections close first, as they
	 * would at the next sweep (closeStale); past the limit the user's other
	 * connections then close: first those that have missed a ping (nothing
	 * heard for more than one and a half intervals, as a socket whose peer
	 * vanished goes quiet long before it is stale), least recently heard
	 * first, then the oldest by when they opened. Each is sent a `denied` error first (§1.1),
	 * so its client shows it signed out and waits for Sign in rather than
	 * reconnecting and closing another in turn. `socket` is told how many
	 * there were and when the closed ones opened, in a `~private` notice after
	 * its `auth` result. Refusing the newest instead locked a person out of the
	 * tab in front of them for the sake of one left open elsewhere, or a dead
	 * one not yet found stale.
	 */
	private makeRoomFor(socket: WebSocketConnection, userId: string): void {
		const now = nowMs();
		this.closeStale(now, socket);
		const limit = this.config.limits.registeredConnectionsPerUser;
		const opened = (peer: WebSocketConnection): number => {
			const state = connectionAttachment(peer);
			return state?.openedAt ?? state?.authDeadline ?? 0;
		};
		const quietAfter = this.config.limits.pingSeconds * 1_500;
		// When it was last heard from (a ping or a frame), and whether it has missed a ping since. One that never
		// pinged is never taken for quiet: an idle bot that doesn't ping is not gone.
		const contact = (peer: WebSocketConnection): EvictedConnection => {
			const frames = connectionAttachment(peer)?.frameTimes ?? [];
			const pinged = this.ctx.getWebSocketAutoResponseTimestamp(peer)?.getTime();
			const heard = Math.max(pinged ?? opened(peer), frames[frames.length - 1] ?? 0);
			return { opened: opened(peer), heard, quiet: pinged !== undefined && now - heard > quietAfter };
		};
		// A dropped socket lingers here until its close is processed: it is going already.
		const others = this.ctx.getWebSockets().filter(peer => {
			if (peer === socket || !openSocket(peer)) return false;
			const state = connectionAttachment(peer);
			return !!state && !state.closing && state.userId === userId;
		}).map(peer => ({ peer, ...contact(peer) })).sort((a, b) =>
			a.quiet !== b.quiet ? (a.quiet ? -1 : 1) : a.quiet ? a.heard - b.heard : a.opened - b.opened);
		const excess = others.length + 1 - limit;
		if (excess <= 0) return;
		const evicted = others.slice(0, excess);
		const denied = { name: "denied", message: `Signed out here: this account signed in on a newer connection, and at most ${limit} may be open at once. Sign in to use it here again` } satisfies ProtocolError;
		for (const { peer } of evicted) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			this.send(peer, protocolError(undefined, denied));
			this.closePolicy(peer, state, 1008, "Signed in on a newer connection");
		}
		console.log(JSON.stringify({ event: "connections_evicted", user: userId, open: others.length + 1, limit, evicted: evicted.length, quiet: evicted.filter(({ quiet }) => quiet).length, opened: evicted.map(({ opened }) => new Date(opened).toISOString()) }));
		this.deliverTo(socket, { method: "message", params: { from: { ...PRIVATE_IDENTITY }, body: { text: evictionNotice(others.length + 1, limit, evicted.map(({ opened, heard, quiet }) => ({ opened, heard, quiet })), now), format: "markdown" } } });
	}

	/**
	 * Resumes a passkey session through the protocol's `token` scheme. The
	 * session must come from a ceremony on this same allowed origin and be
	 * unexpired. A resume once less than half its lifetime remains renews it for
	 * a full lifetime; earlier resumes leave it as is, since renewal is three KV
	 * writes charged at their bound on every reload, tab and reconnect. The
	 * token is not rotated, so several tabs may share one persisted token.
	 */
	/**
	 * Resumes a passkey session (§3.2.1). One from a ceremony in the client is
	 * bound to that client's origin (§4.10), and resumes only from it; one
	 * from a sign-in page's code (`bearer`, SESSION_TOKEN_PREFIX) from any
	 * origin, or none.
	 */
	private async handleTokenResume(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, bearer: boolean): Promise<void> {
		return this.withSessionLock(() => this.handleTokenResumeLocked(socket, attachment, request, bearer));
	}

	private async handleTokenResumeLocked(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, bearer: boolean): Promise<void> {
		if (attachment.tier === "registered") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
		const origin = this.requestOrigin(socket);
		if (!bearer && (!origin || !this.config.rpOrigins.includes(origin))) throw passkeyOriginRefusal(origin);
		const token = requiredString(request.params, "token");
		if (token.length > MAX_SESSION_TOKEN_CHARS) throw { name: "too_large", message: "token is too long" } satisfies ProtocolError;
		const key = await sessionKey(token);
		const session = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredSession>(key));
		const now = nowMs();
		const expired = { name: "denied", message: "Session expired; sign in again" } satisfies ProtocolError;
		if (!session || session.v !== 1 || (bearer ? session.origin !== undefined : session.origin !== origin) || session.expiresMs <= now) {
			if (session && session.expiresMs <= now) {
				await this.store.meter.foreground({ writes: 1 }, () => this.ctx.storage.delete(key));
			}
			throw expired;
		}
		const identity = this.store.accounts.get(session.userId);
		const lifetimeMs = this.config.limits.sessionTtlSeconds * 1_000;
		// A session carries the user handle it was issued under, which
		// `/invite-reset` clears, and an account later created under a freed
		// `user_id` never has. One from before sessions carried it is checked
		// against the purge's marker instead, and only for an account from
		// before then (SESSION_HANDLES_SINCE): a new account under a retired id
		// never resumes it. Its handle is added below, so this goes once such
		// sessions are resumed or expire.
		const legacy = session.handle === undefined;
		const reset = !identity ? false : !legacy
			? session.handle !== identity.userHandle
			: (identity.createdMs ?? 0) >= SESSION_HANDLES_SINCE ||
				!!await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredAuthReset>(AUTH_RESET_KEY_PREFIX + identity.userId));
		if (!identity || reset) {
			await this.store.meter.foreground({ writes: 1 }, () => this.ctx.storage.delete(key));
			throw expired;
		}
		if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
		const renewed = { ...session, expiresMs: now + lifetimeMs, ...(legacy && identity.userHandle ? { handle: identity.userHandle } : {}) };
		if (legacy && identity.userHandle && session.expiresMs - now >= lifetimeMs / 2) {
			// Carries its handle from now on, renewed or not.
			try {
				await this.store.meter.foreground({ writes: 1 }, () => this.ctx.storage.put<StoredSession>(key, { ...session, handle: identity.userHandle }));
			} catch { /* checked the old way next time */ }
		}
		if (session.expiresMs - now < lifetimeMs / 2) {
			await this.store.meter.foreground({ writes: 3 }, async () => {
				// The index is advisory. Writing it first means a crash cannot leave a
				// live session without an expiry entry; a stale entry is harmless.
				await this.ctx.storage.put<SessionExpiryEntry>(sessionExpiryKey(renewed.expiresMs, key), {
					v: 1, sessionKey: key, expiresMs: renewed.expiresMs,
				});
				await this.ctx.storage.put<StoredSession>(key, renewed);
				const oldIndex = sessionExpiryKey(session.expiresMs, key);
				const newIndex = sessionExpiryKey(renewed.expiresMs, key);
				if (oldIndex !== newIndex) await this.ctx.storage.delete(oldIndex);
			});
		}
		if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
		// Read before the connection changes, with no await after, so a failure leaves it as it was.
		const stored = this.readStatusInputs(identity.userId, identity.seen);
		const previous = this.guestBefore(socket, attachment);
		this.becomeRegistered(socket, attachment, request, identity, this.liveRoomsOf(identity.userId, socket) ?? identity.rooms, key);
		this.prepareStatus(socket, stored);
		this.reply(socket, request, { you: this.you(connectionAttachment(socket) ?? attachment), token });
		await this.guestLeaves(socket, attachment, previous, false);
		this.makeRoomFor(socket, identity.userId);
		this.afterSignIn(socket, stored);
		this.refreshAvatar(identity.userId);
		await this.rescheduleAlarm();
	}

	/**
	 * Finishes the key-value token moves a `/rename` or `/merge-accounts`
	 * still owes (Store accounts.tokenMoves), in order, so every token
	 * signs in as, and is revoked with, the account it belongs to now. The
	 * caller holds the session lock: every token sign-in and every command
	 * that revokes tokens runs this first, and a move finishes its own at
	 * once. Owed moves are known on this object (tokenMovesOwed), so none
	 * costs a read until one is made; `force` reads them anyway. Returns
	 * what each move revoked, by `from`.
	 */
	private async settleTokenMovesLocked(force = false): Promise<Map<string, TokenMoveReport>> {
		const reports = new Map<string, TokenMoveReport>();
		if (!force && this.tokenMovesOwed === false) return reports;
		// Unknown again until every owed move is done: one that fails is read and tried at the next settle.
		this.tokenMovesOwed = undefined;
		for (const move of this.store.accounts.tokenMoves()) {
			reports.set(move.from, await this.tokens.moveLocked(move.from, move.to, nowMs()));
			this.store.accounts.tokenMoveDone(move);
		}
		this.tokenMovesOwed = false;
		return reports;
	}

	/**
	 * Signs a bot in with the token its owner got from `/invite-bot`, through
	 * the `token` scheme (§3.2). Bots are not browsers, so unlike a passkey
	 * session the token is taken from any origin, or none.
	 */
	private async handleBotToken(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string): Promise<void> {
		return this.withSessionLock(async () => {
			if (attachment.tier === "registered") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
			if (token.length > MAX_SESSION_TOKEN_CHARS) throw { name: "too_large", message: "token is too long" } satisfies ProtocolError;
			await this.settleTokenMovesLocked();
			const key = BOT_TOKEN_KEY_PREFIX + await sha256Hex(token);
			const stored = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredBotToken>(key));
			const invalid = { name: "denied", message: "Bot token is not valid; its owner can get a new one with /invite-bot" } satisfies ProtocolError;
			if (!stored || stored.v !== 1 || !isBotId(stored.botId)) throw invalid;
			const identity = this.store.accounts.get(stored.botId);
			if (!identity) throw invalid;
			if (this.ownerWaiting(stored.botId)) throw { name: "denied", message: OWNER_WAITING } satisfies ProtocolError;
			await this.signInKeyless(socket, attachment, request, identity, undefined, false, key);
		});
	}

	/**
	 * Signs a user in with the token an admin made for them (`/invite-token`,
	 * or `/invite-reset`'s one-time token), through the `token` scheme
	 * (§3.2), from any origin like a bot token.
	 */
	private async handleInviteToken(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string): Promise<void> {
		const outcome = await this.withSessionLock(async (): Promise<{ bind: { key: string; invite: StoredLinkInvite } } | undefined> => {
			if (attachment.tier === "registered") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
			if (token.length > MAX_SESSION_TOKEN_CHARS) throw { name: "too_large", message: "token is too long" } satisfies ProtocolError;
			await this.settleTokenMovesLocked();
			const key = INVITE_TOKEN_KEY_PREFIX + await sha256Hex(token);
			const stored = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredInviteToken>(key));
			const invalid = { name: "denied", message: "This invite token is not valid; ask an admin for a new one" } satisfies ProtocolError;
			// ext:remote hook: an invite of `/remote invite` without an address binds a link at its first sign-in.
			if (!stored && this.remote) {
				const claimed = await this.claimLinkInvite(token);
				if (claimed) return { bind: claimed };
			}
			if (!stored || stored.v !== 1 || typeof stored.userId !== "string") throw invalid;
			const identity = this.store.accounts.get(stored.userId);
			if (!identity) throw invalid;
			// ext:remote hook: a link's token signs in only from the server it is bound to, when the sign-in says which (the recipe's Links).
			const bound = this.remote?.linkServer(identity.userId);
			const stated = remoteOf(request.params)?.server;
			if (bound !== undefined && typeof stated === "string" && normalizeAddress(stated) !== bound) throw { name: "denied", message: "Token is bound to another server" } satisfies ProtocolError;
			if (stored.expiresMs === undefined) return void await this.signInKeyless(socket, attachment, request, identity, undefined, false, key);
			// A one-time token from `/invite-reset`: an expired one is dropped when
			// tried; a live one is spent, and the user gets their own token, which
			// the result carries, as a sign-up's does.
			if (!(stored.expiresMs > nowMs())) {
				await this.store.meter.foreground({ writes: 1 }, () => this.ctx.storage.delete(key));
				throw { name: "denied", message: "This reset token has expired; ask an admin for a new one" } satisfies ProtocolError;
			}
			// The sign-in's reads come before the spend, so their failure spends nothing.
			const status = { stored: this.readStatusInputs(identity.userId, identity.seen) };
			const own = INVITE_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
			const ownKey = INVITE_TOKEN_KEY_PREFIX + await sha256Hex(own);
			// A connection gone before the sign-in leaves the token unspent.
			if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
			// Six writes: the spend's three, and the three that put it back if the
			// sign-in then fails, so that restore needs no reservation of its own.
			await this.store.meter.foreground({ writes: 6 }, async () => {
				// No await between them, so they commit together: the one-time
				// token never outlives the pointer moving off it.
				const spent = this.ctx.storage.delete(key);
				const replaced = this.ctx.storage.put({
					[ownKey]: { v: 1, userId: identity.userId } satisfies StoredInviteToken,
					[INVITE_KEY_PREFIX + identity.userId]: { v: 1, tokenKey: ownKey } satisfies StoredInvitePointer,
				});
				await Promise.all([spent, replaced]);
			});
			try {
				await this.signInKeyless(socket, attachment, request, identity, own, false, ownKey, status);
			} finally {
				// A sign-in that did not happen (the connection closed, or the
				// account changed, during the spend) puts the reset token back,
				// so the user can try again. Still under the session lock, so a
				// `/purge`, `/rename` or `/invite-reset` waiting on it acts on
				// what this restores. Once signed in, the reply is sent with the
				// user's own token; a reply lost after that spends the token.
				// Its writes were reserved with the spend's; a failure is logged, so
				// the sign-in's own error is the one the client sees.
				if (connectionAttachment(socket)?.credential !== ownKey) {
					try {
						const dropped = this.ctx.storage.delete(ownKey);
						const restored = this.ctx.storage.put({
							[key]: stored,
							[INVITE_KEY_PREFIX + identity.userId]: { v: 1, tokenKey: key, expiresMs: stored.expiresMs } satisfies StoredInvitePointer,
						});
						await Promise.all([dropped, restored]);
					} catch (error) {
						console.warn(JSON.stringify({ event: "reset_token_restore_failed", reason: errorToProtocol(error).message }));
					}
				}
			}
		});
		if (outcome) await this.bindLinkInvite(socket, attachment, request, token, outcome.bind);
	}

	/**
	 * Signs a user in with a token they made for another device
	 * (`/invite-device`), through the `token` scheme (§3.2), from any origin
	 * like an invite token. The connection keeps the token's key, so
	 * replacing or removing the token closes it.
	 */
	private async handleDeviceToken(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string): Promise<void> {
		return this.withSessionLock(async () => {
			if (attachment.tier === "registered") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
			if (token.length > MAX_SESSION_TOKEN_CHARS) throw { name: "too_large", message: "token is too long" } satisfies ProtocolError;
			await this.settleTokenMovesLocked();
			const key = DEVICE_TOKEN_KEY_PREFIX + await sha256Hex(token);
			const stored = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredDeviceToken>(key));
			const invalid = { name: "denied", message: "This device token is not valid; get a new one with /invite-device add on a signed-in device" } satisfies ProtocolError;
			if (!stored || stored.v !== 1 || typeof stored.userId !== "string" || typeof stored.device !== "string") throw invalid;
			// With idleAccountSeconds set (0, the default, never), a token unused
			// that long is forgotten: from its last use, else when it was minted.
			// One from before either was kept starts counting at its next use.
			const now = nowMs();
			const last = stored.usedMs ?? stored.createdMs;
			const idleMs = this.config.limits.idleAccountSeconds * 1_000;
			if (idleMs > 0 && last !== undefined && now - last > idleMs) {
				await this.tokens.forgetDevice(stored.userId, key);
				throw { name: "denied", message: "This device token expired after going unused; get a new one with /invite-device add on a signed-in device" } satisfies ProtocolError;
			}
			const identity = this.store.accounts.get(stored.userId);
			if (!identity) throw invalid;
			await this.signInKeyless(socket, attachment, request, identity, undefined, false, key);
			// When it was last used, at most once a UTC day, for `/invite-device list`.
			if (stored.usedMs === undefined || utcDay(stored.usedMs) !== utcDay(now)) {
				// Best effort: the sign-in has been answered, and a budget refusal only leaves the day unrecorded.
				try {
					await this.store.meter.foreground({ writes: 1 }, () => this.ctx.storage.put<StoredDeviceToken>(key, { ...stored, usedMs: now }));
				} catch { /* unrecorded */ }
			}
		});
	}

	/**
	 * Signs in as the admin user with `APRON_ADMIN_TOKEN`, without a passkey. Like a
	 * bot token it is taken from any origin; the user is a registered one,
	 * created on first use, that can post, run `/invite-bot`, and run the admin
	 * commands.
	 */
	private async handleAdminToken(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		return this.withSessionLock(async () => {
			if (attachment.tier === "registered") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
			// On first use, the admin's logged join reaches this connection after
			// its `auth` result (§3.2); signInKeyless releases it.
			this.holdDeliveries(socket);
			const created = this.store.accounts.ensureAdmin({ userId: ADMIN_USER_ID, name: ADMIN_USER_NAME, now: nowMs(), ipKey: attachment.ipKey });
			for (const record of created.broadcasts) this.broadcastHeld(socket, record);
			const identity = this.store.accounts.get(ADMIN_USER_ID);
			if (!identity) throw { name: "internal_error", message: "Admin user is missing" } satisfies ProtocolError;
			await this.signInKeyless(socket, attachment, request, identity);
		});
	}

	/**
	 * Makes a connection `identity`, registered: the one place a sign-in
	 * (passkey, session token, or keyless token) changes who a connection
	 * is. Its read cursors still unwritten are the previous user's, so they
	 * are written first; then its identity, rooms and `credential` (none for
	 * APRON_ADMIN_TOKEN) are stored, and nothing else (SIGN_IN_FIELDS).
	 */
	private becomeRegistered(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame,
		identity: { userId: string; name?: CleanName; avatar?: string; roles: string[]; ext?: Record<string, unknown>; waiting?: boolean }, rooms: string[], credential: string | undefined): void {
		// A waiting account (made in the lobby, never welcomed in) does not
		// sign in where only invite links let people in; its data stays.
		if (identity.waiting && this.config.access === "private") throw { name: "denied", message: WAITING_REFUSED } satisfies ProtocolError;
		// The identity was read before the sign-in awaited storage; a `/purge` or
		// `/rename` meanwhile must not leave this connection signed in as it.
		if (!this.store.accounts.exists(identity.userId)) throw { name: "denied", message: "That account changed; try again" } satisfies ProtocolError;
		if (this.config.access === "lobby") this.applyAccess();
		// Nor where the lobby is refused (lobbyRefused): it waits for the setting to be fixed.
		if (identity.waiting && this.lobbyRefused !== undefined && this.store.accounts.isWaiting(identity.userId)) throw { name: "denied", message: LOBBY_UNAVAILABLE } satisfies ProtocolError;
		if (attachment.reads) this.flushReads(attachment, nowMs());
		attachment.tier = "registered";
		attachment.userId = identity.userId;
		this.store.accounts.noteActive(identity.userId, nowMs());
		attachment.name = identity.name;
		setAvatar(attachment, identity.avatar);
		attachment.roles = identity.roles;
		setExt(attachment, identity.ext);
		// In the lobby a waiting account sees only it and its threads; another
		// mode ignores the mark (a member there), but keeps it.
		// Asked again: a `/welcome` since the identity was read reached the
		// account's other connections, but not this one, not yet signed in.
		if (identity.waiting && this.config.access === "lobby" && this.store.accounts.isWaiting(identity.userId)) attachment.lobby = "waiting";
		else delete attachment.lobby;
		// The guest's mark goes with it (guestLeaves logs its leave from the copy it kept).
		delete attachment.lobbyLogged;
		// A waiting account acts on no role it holds (one given while another
		// mode ignored the mark, before roles cleared it): none until welcomed.
		if (attachment.lobby) attachment.roles = [];
		attachment.rooms = attachment.lobby ? rooms.filter((id) => this.sees(attachment, id)) : rooms;
		delete attachment.listedJoined;
		delete attachment.signedUpFrom;
		if (credential !== undefined) attachment.credential = credential;
		else delete attachment.credential;
		setSignInClient(attachment, request.params);
		writeSessionAttachment(socket, attachment);
	}

	/**
	 * Finishes a bearer-token sign-in that has no passkey session behind it
	 * (a bot, the admin user, an invited user, one `created` by a sign-up
	 * invite, or a user's other `device`): the connection becomes the
	 * identity, and the guest it replaces leaves as guestLeaves has it.
	 */
	private async signInKeyless(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, identity: { userId: string; name: CleanName; rooms: string[]; avatar?: string; roles: string[]; ext?: Record<string, unknown>; seen?: number }, token?: string, created = false, credential?: string, status?: { stored: SignInStatus | undefined }): Promise<void> {
		if (connectionAttachment(socket)?.closing || !openSocket(socket)) return;
		// Read before the connection changes, so a failure leaves it as it was;
		// `status` when the caller read them before spending something.
		const stored = status ? status.stored : this.readStatusInputs(identity.userId, identity.seen);
		const previous = this.guestBefore(socket, attachment);
		this.becomeRegistered(socket, attachment, request, identity, this.liveRoomsOf(identity.userId, socket) ?? identity.rooms, credential);
		this.prepareStatus(socket, stored);
		this.reply(socket, request, { you: this.you(connectionAttachment(socket) ?? attachment), ...(token ? { token } : {}) });
		if (created) recordMetric(this.runtimeEnv.METRICS, "sign_in", ["invite", "new"]);
		this.releaseDeliveries(socket);
		await this.guestLeaves(socket, attachment, previous, created);
		this.makeRoomFor(socket, identity.userId);
		this.afterSignIn(socket, stored);
		this.refreshAvatar(identity.userId);
		this.noteBotActive(identity.userId, identity.roles);
		await this.rescheduleAlarm();
	}

	/**
	 * Signs up a new user with the live `/invite-code` token (protocol Appendix B):
	 * each use creates a registered user with no passkey, named as `auth`
	 * asks (else "Guest"), with a `user_id` picked from the name like a
	 * passkey registration's, charged as a registration. The result carries
	 * the new user's own invite token (`apron_invite_…`, as `/invite-token`
	 * mints), so the shared invite is not needed again; they may add a
	 * passkey once signed in (§4.10). A used-up, expired, or replaced invite is
	 * `denied`.
	 */
	private async handleJoinToken(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string): Promise<void> {
		return this.withSessionLock(async () => {
			if (attachment.tier === "registered") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
			if (token.length > MAX_SESSION_TOKEN_CHARS) throw { name: "too_large", message: "token is too long" } satisfies ProtocolError;
			const name = this.requestedName(request.params) ?? JOIN_DEFAULT_NAME;
			const key = JOIN_TOKEN_KEY_PREFIX + await sha256Hex(token);
			const own = INVITE_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
			const ownKey = INVITE_TOKEN_KEY_PREFIX + await sha256Hex(own);
			const open = () => !connectionAttachment(socket)?.closing && openSocket(socket);
			// The whole key-value cost (the invite read, then its count and the new
			// user's token, or pruning a dead invite) is reserved before the
			// account exists, so an exhausted budget cannot strand an account
			// without its token or an invite not counted down.
			const userId = await this.store.meter.foreground({ reads: 1, writes: 3 }, async () => {
				const invite = await this.ctx.storage.get<StoredJoinInvite>(key);
				if (!invite || invite.v !== 1 || !(invite.remaining > 0) || invite.expiresMs <= nowMs()) {
					// A used-up or expired invite is dropped when it is next tried.
					if (invite) await this.ctx.storage.delete(key);
					throw { name: "denied", message: "This invite is used up or has expired; ask an admin for a new one" } satisfies ProtocolError;
				}
				// A connection gone before the sign-up spends no use.
				if (!open()) return null;
				const userId = candidateUserIdFor(name, (candidate) => this.store.accounts.idTaken(candidate));
				// A guest signing up on its connection keeps the rooms it had
				// joined (the lobby, in lobby mode), as a passkey registration's
				// does (passkeySignIn), and starts in `general` too: an invite
				// makes a member.
				const guest = connectionAttachment(socket) ?? attachment;
				const rooms = guest.tier === "anonymous" ? [...(guest.rooms ?? []), ...DEFAULT_JOINED_ROOMS] : undefined;
				// The new user's logged joins reach this connection after its
				// `auth` result (§3.2); signInKeyless releases them.
				this.holdDeliveries(socket);
				try {
					await this.runMutation(async () => {
						const created = this.store.accounts.createInvited({ userId, name, now: nowMs(), ipKey: attachment.ipKey, ...(rooms ? { rooms } : {}) });
						for (const record of created.broadcasts) this.broadcastHeld(socket, record);
					});
				} catch (error) {
					// No account: the guest gets what it was sent meanwhile.
					this.releaseDeliveries(socket);
					throw error;
				}
				// One put of three keys, with no await between creation and it: the
				// new user's token and pointer, and the invite counted down (a
				// used-up invite is pruned on its next try).
				await this.ctx.storage.put({
					[ownKey]: { v: 1, userId } satisfies StoredInviteToken,
					[INVITE_KEY_PREFIX + userId]: { v: 1, tokenKey: ownKey } satisfies StoredBot,
					[key]: { ...invite, remaining: invite.remaining - 1 } satisfies StoredJoinInvite,
				});
				return userId;
			});
			if (userId === null) return;
			try {
				const identity = this.store.accounts.get(userId);
				if (!identity) throw { name: "internal_error", message: "Invited user is missing" } satisfies ProtocolError;
				await this.signInKeyless(socket, attachment, request, identity, own, true, ownKey);
			} finally {
				// A sign-up whose sign-in did not happen (a failed read, or the
				// connection closed while the account was made) is undone, so the
				// person can try again with the use it gave back. Once signed in,
				// the reply is sent with their token; a reply lost after that
				// costs one use, and the account stays until an admin /purges it.
				if (connectionAttachment(socket)?.credential !== ownKey) await this.undoSignUp(socket, userId, key, ownKey);
			}
		});
	}

	/**
	 * Undoes a sign-up (handleJoinToken) whose sign-in did not happen, under
	 * the session lock it holds: the new user's token first, so a `user_id`
	 * the account frees never comes with a live token, and the use given back
	 * in the same commit; then the account; and the connection, still a
	 * guest, gets what was held for it. A failure here is logged, not
	 * thrown, so the sign-in's own error is the one the client sees. If the
	 * first step is refused (an exhausted budget), nothing is undone: the
	 * account stays with a token nobody received and the use stays spent,
	 * as before undoing existed, until an admin /purges it; if the purge
	 * fails, the account stays without a token.
	 */
	private async undoSignUp(socket: WebSocketConnection, userId: string, inviteKey: string, ownKey: string): Promise<void> {
		this.releaseDeliveries(socket);
		// None should be signed in as the account, but none may stay if one is.
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (state) this.closePolicy(peer, state, 1008, "Sign-up undone");
		}
		try {
			await this.store.meter.foreground({ reads: 1, writes: 3 }, async () => {
				const invite = await this.ctx.storage.get<StoredJoinInvite>(inviteKey);
				const dropped = this.ctx.storage.delete([ownKey, INVITE_KEY_PREFIX + userId]);
				// The same invite, as the session lock kept it: a new one, or a
				// revocation, would have replaced it under that lock.
				const restored = invite?.v === 1 ? this.ctx.storage.put<StoredJoinInvite>(inviteKey, { ...invite, remaining: invite.remaining + 1 }) : undefined;
				await Promise.all([dropped, restored]);
			});
			await this.runMutation(async () => {
				this.store.accounts.purge({ userIds: [userId], now: nowMs() });
			});
		} catch (error) {
			console.warn(JSON.stringify({ event: "sign_up_undo_failed", reason: errorToProtocol(error).message }));
		}
	}

	/**
	 * `/invite-code <uses>`: mints the sign-up invite (protocol Appendix B), a
	 * token that signs up to `uses` new users within a week, and revokes the
	 * last one; `/invite-code 0` only revokes. More uses than the server
	 * allows is a count limit, `denied` (§1.1), when the count is parsed
	 * (inviteUses). The token goes to this connection
	 * only, in a `~private` notice, before the result (§1).
	 */
	private async invite(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string, uses: InviteUses): Promise<void> {
		assertAdmin(cap);
		const token = JOIN_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const key = JOIN_TOKEN_KEY_PREFIX + await sha256Hex(token);
		const expiresMs = nowMs() + JOIN_INVITE_TTL_MS;
		await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: 3 }, async () => {
			const previous = await this.ctx.storage.get<StoredBot>(JOIN_INVITE_KEY);
			// Revoke first: a failure between the writes leaves no invite, never two.
			if (previous?.v === 1 && typeof previous.tokenKey === "string") await this.ctx.storage.delete(previous.tokenKey);
			if (uses === 0) return void await this.ctx.storage.delete(JOIN_INVITE_KEY);
			await this.ctx.storage.put<StoredJoinInvite>(key, { v: 1, remaining: uses, expiresMs });
			await this.ctx.storage.put<StoredBot>(JOIN_INVITE_KEY, { v: 1, tokenKey: key });
		}));
		this.sendNotice(socket, roomId, uses === 0 ? "The sign-up invite is revoked." : [
			`This invite signs up ${uses} new user${uses === 1 ? "" : "s"} until ${new Date(expiresMs).toISOString().slice(0, 16).replace("T", " ")} UTC, and replaces any earlier one. Each gets their own token to sign in again with, and can add another way to sign in after.`,
			"```\n" + token + "\n```",
			...this.tokenLink(socket, token, "Or send this link, which signs each of them up with any Apron app", undefined, true),
			`To sign up, authenticate with the token scheme and a name: \`{"method": "auth", "params": {"scheme": "token", "token": "${token}", "name": "Ada"}}\``,
		].join("\n\n"));
		this.reply(socket, request, {});
	}

	/**
	 * Mints a bot's token and revokes the one before it. The token is stored
	 * only as its SHA-256; the plaintext goes to the owner once.
	 */
	private async issueBotToken(botId: string, ownerId: string): Promise<string> {
		return this.withSessionLock(async () => {
			const token = BOT_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
			const key = BOT_TOKEN_KEY_PREFIX + await sha256Hex(token);
			await this.store.meter.foreground({ reads: 1, writes: 3 }, async () => {
				const previous = await this.ctx.storage.get<StoredBot>(BOT_KEY_PREFIX + botId);
				// Revoke first: a failure between the writes leaves no token, never two.
				if (previous?.v === 1 && typeof previous.tokenKey === "string") await this.ctx.storage.delete(previous.tokenKey);
				await this.ctx.storage.put<StoredBotToken>(key, { v: 1, botId, ownerId });
				await this.ctx.storage.put<StoredBot>(BOT_KEY_PREFIX + botId, { v: 1, tokenKey: key });
			});
			return token;
		});
	}

	/**
	 * A new passkey session's token: bound to `origin` for a ceremony in the
	 * client (§4.10); without one, from a sign-in page's code, a bearer token
	 * for any client, which says so by its prefix (SESSION_TOKEN_PREFIX).
	 */
	private async issueSession(userId: string, origin: string | undefined, now: number, handle: string | undefined): Promise<string> {
		return this.withSessionLock(() => this.issueSessionLocked(userId, origin, now, handle));
	}

	private async issueSessionLocked(userId: string, origin: string | undefined, now: number, given: string | undefined): Promise<string> {
		// Every session carries its account's handle (a caller that has none at hand gets the stored one).
		const handle = given ?? this.store.accounts.get(userId)?.userHandle;
		const token = `${origin === undefined ? SESSION_TOKEN_PREFIX : ""}${bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
		const key = await sessionKey(token);
		const expiresMs = now + this.config.limits.sessionTtlSeconds * 1_000;
		await this.store.meter.foreground({ writes: 2 }, async () => {
			await this.ctx.storage.put<SessionExpiryEntry>(sessionExpiryKey(expiresMs, key), { v: 1, sessionKey: key, expiresMs });
			await this.ctx.storage.put<StoredSession>(key, { v: 1, userId, ...(origin !== undefined ? { origin } : {}), expiresMs, ...(handle ? { handle } : {}) });
		});
		return token;
	}

	/** Drops expired session records from a bounded, ordered expiry index; whether it processed a full batch, so more may be due. */
	private async sweepSessions(now: number): Promise<boolean> {
		return this.withSessionLock(() => this.sweepSessionsLocked(now));
	}

	private async sweepSessionsLocked(now: number): Promise<boolean> {
		// Socket deadline alarms can be frequent. Probe the bounded expiry index
		// before reserving a full batch; this is the only maintenance work
		// performed until an expiry is actually due.
		const dueProbe = await this.store.meter.maintenance({ reads: 1 }, () => this.ctx.storage.list<SessionExpiryEntry>({
			prefix: SESSION_EXPIRY_PREFIX,
			end: `${SESSION_EXPIRY_PREFIX}${Math.max(0, Math.trunc(now)).toString().padStart(16, "0")}\uffff`,
			limit: 1,
		}), now);
		if (dueProbe.size === 0) return false;
		// Up to B index rows + B session reads; writes cover 2B expiry deletes.
		return await this.store.meter.maintenance({
			reads: 2 * SESSION_CLEANUP_BATCH + 2,
			writes: 2 * SESSION_CLEANUP_BATCH,
		}, async () => {
			const indexed = await this.ctx.storage.list<SessionExpiryEntry>({
				prefix: SESSION_EXPIRY_PREFIX,
				end: `${SESSION_EXPIRY_PREFIX}${Math.max(0, Math.trunc(now)).toString().padStart(16, "0")}\uffff`,
				limit: SESSION_CLEANUP_BATCH,
			});
			for (const [indexKey, entry] of indexed) {
				if (!entry || entry.v !== 1 || typeof entry.sessionKey !== "string" || !Number.isSafeInteger(entry.expiresMs)) {
					await this.ctx.storage.delete(indexKey);
					continue;
				}
				const session = await this.ctx.storage.get<StoredSession>(entry.sessionKey);
				if (!session || session.v !== 1 || !Number.isSafeInteger(session.expiresMs)) {
					await this.ctx.storage.delete(indexKey);
					continue;
				}
				if (session.expiresMs <= now) {
					await this.ctx.storage.delete([entry.sessionKey, indexKey]);
					continue;
				}
				if (entry.expiresMs < session.expiresMs) {
					await this.ctx.storage.delete(indexKey);
					continue;
				}
				// This should only be reached for a stale/malformed ordering entry;
				// preserve the live session and discard its obsolete index row.
				await this.ctx.storage.delete(indexKey);
			}
			return indexed.size >= SESSION_CLEANUP_BATCH;
		});
	}

	/**
	 * Serialize session KV decisions across fetches and alarms. Lock order:
	 * a holder of this lock may take runMutation's (a sign-up invite creates
	 * its user inside it), so a runMutation body must never wait for this
	 * lock, or the two deadlock.
	 */
	private async withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
		const prior = this.sessionWorkTail;
		let release!: () => void;
		const held = new Promise<void>(resolve => { release = resolve; });
		this.sessionWorkTail = prior.catch(() => undefined).then(() => held);
		await prior.catch(() => undefined);
		try {
			return await fn();
		} finally {
			release();
		}
	}

	private requestOrigin(socket: WebSocketConnection): string | null {
		const attachment = connectionAttachment(socket) as ConnectionAttachment & { origin?: string } | null;
		return attachment?.origin ?? null;
	}

	private async handleHistory(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		if (!identityOf(attachment)) throw { name: "denied", message: "Authenticate before loading history" } satisfies ProtocolError;
		if (attachment.historyInFlight >= this.config.limits.concurrentHistoryPerConnection) throw { name: "retry_after", message: "History request already in progress", data: { retry_after: 1, ...limitData("read") } } satisfies ProtocolError;
		const params = request.params;
		// With room_id, that room's log, which any room's visitor may read
		// without joining it, unless it is private (§4.3.1). Without room_id,
		// the log of every room whose deliveries this connection receives, its
		// joined rooms, so one request catches up on all of them (§4.3).
		const roomId = optionalString(params, "room_id");
		const after = asDecimalId(params.after, "after");
		const before = asDecimalId(params.before, "before");
		const limit = positiveIntParam(params, "limit");
		// Scrolling back (`before` alone) is the costliest history, and a crowd
		// of guests can spend it all: a guest's reaches `guestHistoryDepth`
		// records back from the head, the store decides (Store.history), and
		// older pages are for accounts. The newest page, `before` the head,
		// catching up with `after`, and a window bounded by both stay open.
		const guest = attachment.tier !== "registered";
		attachment.historyInFlight += 1;
		writeAttachment(socket, attachment);
		try {
			const found = this.store.messages.historyAcrossTiers({
				...(roomId !== undefined ? { roomId } : { roomIds: attachment.rooms ?? [] }),
				after,
				before,
				limit: limit ?? this.config.limits.historyPageSize,
				maxBytes: this.config.limits.historyMaxResponseBytes,
				now: nowMs(),
				userId: attachment.userId,
				ipKey: attachment.ipKey,
				guest,
			});
			// A page below the hot floor reads the tiers below; without them, no
			// page. They apply a `/purge` or `/rename` they have yet to, or that
			// came while this page waited (HistoryChain.read).
			let page: StoreHistoryResult;
			if (!isPendingHistory(found)) page = found;
			else {
				let rows: ChatRecord[];
				try {
					// What the unbound D1 tier holds is nowhere else to read.
					if (await this.d1Missing()) throw new Error("the D1 tier is off");
					rows = await this.history!.read(found.below, { skipHead: true });
				}
				catch { throw { name: "retry_after", message: "Older history is unavailable for now", data: { retry_after: 60, ...limitData("read") } } satisfies ProtocolError; }
				page = found.assemble(rows);
			}
			this.reply(socket, request, await this.withPageOutputs(page));
		} finally {
			const latest = connectionAttachment(socket);
			if (latest) {
				latest.historyInFlight = Math.max(0, latest.historyInFlight - 1);
				writeAttachment(socket, latest);
			}
		}
	}

	/**
	 * Whether the D1 tier is off in this deploy (HISTORY_D1 unbound, or
	 * LIMIT_HISTORY_D1_RECORDS 0) while it holds history: the Store has its
	 * state, and a tier below (the cold tier) is still bound. Then nothing
	 * moves below SQLite, nor is exported or imported: the cold tier in its
	 * place would skip what D1 holds (the copy marker describes D1), so SQLite
	 * keeps what it holds until HISTORY_D1 is bound again. Read once; an
	 * unreadable state counts as unbound for now.
	 */
	private async d1Missing(): Promise<D1Off | undefined> {
		const off = d1Off(this.runtimeEnv, this.config.limits);
		if (!this.history || !off) return undefined;
		if (this.d1Held === undefined) {
			try {
				this.d1Held = await this.history.hasTierState(D1_TIER);
			} catch {
				return off;
			}
			if (this.d1Held) console.warn(JSON.stringify({ event: "history_tier_unbound", tier: D1_TIER, missing: off === "unbound" ? "HISTORY_D1" : "LIMIT_HISTORY_D1_RECORDS" }));
		}
		return this.d1Held ? off : undefined;
	}

	/**
	 * How long a cleanup job waiting on a copy below waits before it looks
	 * again: a second only while a cycle is due and nothing holds the lock,
	 * so the copy it waits for can come next wake. Otherwise nothing will
	 * have moved by then (the D1 tier off, upkeep backing off or settled with
	 * the link waiting for a whole batch, a job running: its release asks
	 * for a cycle), so it waits HISTORY_RETRY_MS: no alarm a second.
	 */
	private copyWaitMs(): number {
		const schedule = this.historySchedule;
		return schedule.want.kind === "due" && schedule.holder === undefined ? 1_000 : HISTORY_RETRY_MS;
	}

	/**
	 * The D1 tier is off while it holds history (d1Missing): the copy into it
	 * counts as failing from the first wake that sees it, and once that has
	 * lasted HISTORY_STALL_ALERT_MS, admins get the history_stall alert, once,
	 * as for any stalled copy (src/history/stall.ts). On again, the chain's
	 * first good copy clears it.
	 */
	private async noteD1Missing(now: number): Promise<void> {
		try {
			const alert = await this.history!.noteHeadBlocked(now, HISTORY_STALL_ALERT_MS);
			if (alert) this.announce({ kind: "history_stall", from: HEAD_TIER, to: D1_TIER, hours: (now - alert.since) / 3_600_000 });
		} catch {
			// The maintenance budget: noted on a later wake.
		}
	}

	/**
	 * History upkeep on a full alarm, before and after cleanup
	 * (Store.runCleanup): a bounded cycle of the chain (HistoryChain.cycle)
	 * that applies queued `/purge` and `/rename` below, copies the records the
	 * running cleanup job will remove to the tier below, and lets each tier
	 * below go of what its retention no longer keeps. A failure waits
	 * HISTORY_RETRY_MS, and cleanup waits that long for the copy meanwhile; a
	 * copy failing for HISTORY_STALL_ALERT_MS tells the admins once.
	 */
	private async runHistory(now: number): Promise<void> {
		const history = this.history!;
		const schedule = this.historySchedule;
		if (!schedule.mayRun(now)) return;
		if (await this.d1Missing()) {
			// Nothing runs until D1 is on: no cycle or queued rewrite is due meanwhile.
			schedule.idle();
			await this.noteD1Missing(now);
			return;
		}
		// Held by a job: the cycle is left due, and the job's release asks for it.
		const lease = schedule.acquire({ kind: "cycle" });
		if (isRefusal(lease)) return;
		try {
			const { more, report } = await history.cycle({ steps: HISTORY_CYCLE_STEPS });
			if (report.failure) {
				schedule.failed(now, HISTORY_RETRY_MS, true);
				this.deadlines.maintenance.soonest(now + HISTORY_RETRY_MS);
				console.warn(JSON.stringify({ event: "history_step_failed", step: report.failure.step.kind, message: report.failure.error instanceof Error ? report.failure.error.message : String(report.failure.error) }));
			} else {
				// A finished round applied every op it found.
				schedule.succeeded(more);
				if (more) this.maintenanceSoon(now);
			}
			for (const stall of await history.stallsToAlert(HISTORY_STALL_ALERT_MS)) {
				this.announce({ kind: "history_stall", from: stall.from, to: stall.to, hours: (now - stall.since) / 3_600_000 });
			}
		} catch {
			// The state could not be read or saved (the maintenance budget): tried again later.
			schedule.failed(now, HISTORY_RETRY_MS, false);
			this.deadlines.maintenance.soonest(now + HISTORY_RETRY_MS);
		} finally {
			lease.release();
		}
	}

	/** A history page with its stored terminal outputs put back (loadTerminalOutputs). */
	private async withPageOutputs<T extends { messages?: MessageSnapshot[] }>(page: T): Promise<T> {
		if (!page.messages?.some((message) => hasOutputRef(message))) return page;
		await this.loadTerminalOutputs(page.messages);
		return { ...page, messages: page.messages.map((message) => withTerminalOutputs(message, (key) => this.cachedOutput(key))) };
	}

	/**
	 * Profile update (§3.3): a given field replaces its value, an omitted one
	 * is unchanged, and an empty one removes it. Registered users may change
	 * their name, a bot only to one with "bot" in it (BOT_NAME_PATTERN), and
	 * guests only where they post (renameGuest); `name: ""` removes it, so
	 * the user falls back to `user_id` and a guest to "Guest <n>". With
	 * uploads, `avatar: ""` removes a registered user's avatar; a new one
	 * comes only through `/avatar` (§4.8.7), so other values are declined.
	 * `ext` (§4.13) merges one level deep into the user's kept
	 * one, at most MAX_USER_EXT_BYTES after the merge (else `too_large`); only
	 * registered users keep one, so a guest's `ext` with keys is `denied`, and
	 * `"ext": {}` changes nothing. `roles` is not settable (§3.3) and is
	 * ignored. Where capability `status` is advertised, `status` sets the
	 * status the user chooses (§4.5, changeChoice), guests included;
	 * elsewhere it is ignored. A `status` that is not a string is
	 * `invalid_params`. A `name` or `ext` write is one identity row update,
	 * not logged, and deduplicated and charged as a post like any mutation.
	 */
	private async handleMe(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		const identity = identityOf(attachment);
		if (!identity) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		const given = optionalString(request.params, "name");
		// A guest names itself only where guests post (GUEST_POSTING): its name shows beside its posts, and is charged as one.
		if (given !== undefined && attachment.tier === "anonymous" && !this.config.guestPosting) {
			throw { name: "denied", message: "Only registered users may change their name" } satisfies ProtocolError;
		}
		// Cleaned as every display name is (cleanName); what the store keeps is this.
		const name = given === undefined ? undefined : cleanName(given);
		if (name !== undefined) request.params.name = name;
		const avatar = optionalString(request.params, "avatar");
		const status = optionalString(request.params, "status");
		// The keys the server owns, `permissions` and `remote` (ext:remote), are ignored like `roles`.
		const ext = withoutRemoteExt(clientUserExt(objectParam(request.params, "ext", false)));
		const writesExt = ext !== undefined && Object.keys(ext).length > 0;

		// A bot names itself, so long as the name says it is one (BOT_NAME_PATTERN).
		if (name !== undefined && hasRole(attachment, "bot") && !BOT_NAME_PATTERN.test(name)) {
			throw { name: "denied", message: BOT_NAME_RULE } satisfies ProtocolError;
		}
		if (writesExt && attachment.tier !== "registered") {
			throw { name: "denied", message: "Only registered users can set ext" } satisfies ProtocolError;
		}
		// Every check comes before any change, so an invalid `me` changes
		// nothing (§3.3): the name's limits and the merged ext's size, as the
		// store checks them, and the status's rate. `avatar` is checked above
		// (a string); a value other than `""` is declined by being ignored.
		if (name !== undefined) {
			const { maxNameCodePoints, maxNameBytes } = this.config.limits;
			if (utf8Bytes(name) > maxNameBytes) throw { name: "too_large", message: "name is too large" } satisfies ProtocolError;
			if ([...name].length > maxNameCodePoints) throw { name: "too_large", message: "name is too long" } satisfies ProtocolError;
		}
		if (writesExt && !userExtFits(mergeExt(attachment.ext, ext))) {
			throw { name: "too_large", message: `ext is at most ${MAX_USER_EXT_BYTES} bytes` } satisfies ProtocolError;
		}
		// changeChoice checks the rate before it changes anything.
		if (status !== undefined && this.config.push) this.changeChoice(socket, attachment, statusChoice(status));
		const uploads = this.store.uploads;
		const removeAvatar = avatar === "" && attachment.tier === "registered" && !!uploads;
		if (removeAvatar) {
			const cleared = uploads.clearAvatar({ userId: identity.user_id, now: nowMs() });
			this.deleteMedia(cleared.deletedUploads);
			// Announced as its empty value (§3.3), before the result.
			if (cleared.changed) this.announceAvatar(identity.user_id, "");
		}
		// A guest's name lives on its connection, like the rest of its identity.
		if (name !== undefined && attachment.tier === "anonymous") {
			this.renameGuest(socket, attachment, request, name, removeAvatar);
			return;
		}
		if (name === undefined && !writesExt) {
			const current = connectionAttachment(socket) ?? attachment;
			this.reply(socket, request, { you: removeAvatar ? { ...this.you(current), avatar: "" } : this.you(current) });
			return;
		}
		await this.runMutation(async () => {
			const result = this.store.messages.commit({
				userId: identity.user_id, ipKey: attachment.ipKey,
				requestId: request.id, method: "me", now: nowMs(),
				params: request.params, identity,
			});
			const changed = result.profile?.changed;
			// Persist first, then refresh every live attachment for this identity so
			// subsequent messages from other tabs carry the same name, and every
			// complete object the same ext. An accepted retry must not roll back a
			// newer change.
			if (!result.deduplicated) {
				for (const peer of this.connectionsOf(identity.user_id)) {
					const state = connectionAttachment(peer);
					if (!state) continue;
					if (name !== undefined) state.name = name;
					setExt(state, result.profile?.ext);
					writeAttachment(peer, state);
				}
			}
			const current = connectionAttachment(socket);
			if (!current) return;
			// A removed name is announced as its empty value (§3.3).
			const cleared = { ...(current.name ? {} : { name: NO_NAME }), ...(removeAvatar ? { avatar: "" } : {}) };
			this.reply(socket, request, { you: { ...this.you(current), ...cleared } });
			if (result.deduplicated || (name === undefined && !changed)) return;
			// ext:remote hook: the owners this server mirrors get the user's new name.
			if (name !== undefined) this.remote?.onProfile(identity.user_id);
			// §3.3: `you` to the user's other connections, `new` to those who share
			// a room with the user, with the ext keys that changed (§4.13).
			const user = { ...this.current(current)!, ...(current.name ? {} : { name: NO_NAME }), ...(changed ? { ext: changed } : {}) };
			this.announceUser(socket, user, current.rooms ?? []);
		});
	}

	/**
	 * A guest's `me` `name` (§3.3), where guests post (handleMe refuses a
	 * read-only guest's): checked and charged as a registered user's
	 * (Store.checkGuestName), kept on its connection and stored nowhere; `""` returns to the generated `Guest <n>`. Announced as any
	 * profile change: `you` to its other connections and `new` to those who
	 * share a room with it. Not deduplicated: setting a name twice is the
	 * same name. No uniqueness is checked: in lobby mode a guest's current
	 * user objects carry the role `guest`; elsewhere its `user_id` alone
	 * tells it from a member of the same name.
	 */
	private renameGuest(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, name: string, removeAvatar: boolean): void {
		const userId = attachment.userId!;
		const generated = guestName(userId, this.config.limits);
		const next = name === "" ? generated : this.store.admission.checkGuestName({ name, ipKey: attachment.ipKey, now: nowMs() });
		const current = connectionAttachment(socket) ?? attachment;
		const changed = !sameName(current.name, next);
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			state.name = next;
			writeAttachment(peer, state);
		}
		const latest = connectionAttachment(socket) ?? { ...current, name: next };
		this.reply(socket, request, { you: { ...this.you(latest), ...(removeAvatar ? { avatar: "" } : {}) } });
		if (changed) this.announceUser(socket, this.current(latest), latest.rooms ?? []);
	}

	/**
	 * Guests only read unless `GUEST_POSTING` is on: posting, reacting,
	 * joining, leaving, and room changes are denied by policy (§3.5, §4.2.2).
	 * Listing rooms and reading history stay open.
	 */
	private assertMayWrite(attachment: ConnectionAttachment): void {
		// In the lobby, guests post there unless GUEST_POSTING is off (sees keeps them in it).
		if (attachment.tier === "anonymous" && !this.config.guestPosting) throw { name: "denied", message: GUEST_READ_ONLY } satisfies ProtocolError;
	}

	/** Shared path for logged mutations: dedup, quotas, commit, reply, broadcast. */
	private async commitAndBroadcast(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, method: "message" | "reactions", action: string, actor?: ActAs): Promise<void> {
		// A link's act-as request runs as its remote user (ext:remote).
		const identity = actor?.identity ?? identityOf(attachment);
		if (!identity) throw { name: "denied", message: `Authenticate before ${action}` } satisfies ProtocolError;
		// A reply to a message that left this SQLite is checked against the tiers below, as history reads them,
		// for whoever posts: a link's remote user too (ext:remote).
		const older = method === "message" ? await this.olderReference(attachment, request, identity) : undefined;
		const input: StoreMutationInput = {
			userId: identity.user_id,
			tier: identity.tier,
			ipKey: attachment.ipKey,
			requestId: request.id,
			method,
			now: nowMs(),
			params: request.params,
			identity,
			...(actor ? { remote: { user: actor.remote, link: actor.link, ...(method === "message" ? { message: actor.remote } : {}) } } : {}),
			// A link's own writes record it with its `remote` (ext:remote), as every user object of a link carries it.
			...(!actor && this.remote && this.isLinkConnection(attachment) ? { remote: { user: { ...remoteOf(attachment) } } } : {}),
			...(older ? { olderReference: older } : {}),
		};
		let started = false;
		let liveEnded = false;
		let created: MessageSnapshot | undefined;
		// A changed reaction set, which may call webhooks (§4.9.2 `reactions`).
		let reacted: ReactionChange | undefined;
		// A new live text first ends any a lost instance left open (recoverLiveTexts).
		if (method === "message" && this.config.liveText && hasLiveEmbed(request.params)) await this.recoverLiveTexts();
		await this.runMutation(async () => {
			const result = this.store.messages.mutate(input);
			// A deduplicated retry carries no records and is never rebroadcast.
			// The broadcast comes before the result on the sender's connection (§1).
			await this.broadcastRecords(result.broadcasts);
			this.reply(socket, request, await this.withWriteUrls(result.result));
			started = this.afterUploads(result);
			// A save that removed a live text's embed ended it (§4.8.3): its write stops.
			for (const key of result.liveEnded ?? []) this.stopLiveText(key, "removed");
			if (result.liveEnded?.length) liveEnded = true;
			for (const entry of result.liveStarted ?? []) started = this.noteLiveDeadline(liveDeadline(entry)) || started;
			// Only a new message wakes anyone: not an edit, move, or retry (§4.9).
			if (method === "message" && !result.deduplicated && result.message?.prev_log_id === undefined) created = result.message;
			if (method === "reactions" && !result.deduplicated) reacted = result.reactions;
		});
		this.noteBotActive(attachment.userId ?? identity.user_id, attachment.roles ?? []);
		if (created) {
			const latest = connectionAttachment(socket);
			const active = latest && this.markActive(latest, "write", nowMs());
			if (latest && active) {
				writeAttachment(socket, latest);
				this.recordActive(active);
			}
			// Posting in a room shows its poster saw it: their waiting and held wakes for it go.
			this.dropWakes(identity.user_id, created.room_id);
			this.dropHeld(identity.user_id, created.room_id);
			// A guest's message calls webhooks too (§4.9.4), but pushes to no one (wakeFor).
			this.wakeFor(created, identity.tier === "registered", older);
		}
		if (reacted) this.webhookForReactions(reacted);
		// Pending writes that never come are failed by the alarm (§4.8.3).
		if (started) await this.rescheduleAlarm();
		// A live text a save ended leaves no alarm for its deadline.
		if (liveEnded) await this.refreshLiveDeadline().catch(() => undefined);
	}

	private async handleMessage(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, actor?: ActAs): Promise<void> {
		if (!identityOf(attachment)) throw { name: "denied", message: "Authenticate before posting" } satisfies ProtocolError;
		this.assertMayWrite(attachment);
		// Without room_id a message goes to the default room (§3.5), the
		// lobby for a user it holds. Posting does not require joining; a
		// poster who has not joined gets only the result.
		if (optionalString(request.params, "room_id") === undefined && this.restricted(attachment)) request.params.room_id = this.defaultRoom(attachment);
		// Server-owned fields are ignored on input (PROTOCOL.md §2).
		delete request.params.log_id;
		delete request.params.from;
		const messageId = optionalString(request.params, "message_id");
		if (messageId === undefined && request.params.body === undefined) throw { name: "invalid_params", message: "New message needs a body" } satisfies ProtocolError;
		if (request.params.body !== undefined) objectParam(request.params, "body");
		// A link's remote user first joins the room it writes in, if its link is in it (ext:remote); a resend's result is the store's alone.
		if (actor && !actor.replay) await this.remoteJoins(socket, attachment, actor, optionalString(request.params, "room_id") ?? ROOM_ID);
		try {
			await this.commitAndBroadcast(socket, attachment, request, "message", "posting", actor);
		} catch (error) {
			// An empty new message is refused (§3.5.1), but not as a policy violation:
			// it used to be accepted, and people send one by mistake (EMPTY_MESSAGE).
			if (!(error instanceof StoreError && error.code === "invalid_params" && error.message === EMPTY_MESSAGE)) throw error;
			this.fail(socket, request, { name: "invalid_params", message: EMPTY_MESSAGE });
		}
	}

	/**
	 * The message a post's `reply_to` names, where it has left this SQLite for
	 * a tier below while the history this server publishes still reaches it
	 * (Messages.needsOlderReference, which charges the lookup as a history
	 * page): found as `history` would serve it, so a message an account can
	 * page back to can be replied to. Its creation is found by its log ID (a
	 * `message_id` is the log ID it was created at, §2), the one index the
	 * tiers keep, in the tier that serves it, then read back from its room
	 * through the chain, which applies a `/purge` still on its way below.
	 * Undefined where the head decides alone: no tiers, a guest, the message
	 * held here or older than any history kept, a reply an edit resubmits, or
	 * not found below (the store then refuses it as unknown or expired, as
	 * before). The tiers unreadable for now: retry_after, as for a history page.
	 * `identity` posts: the connection's user, or a link's remote user it acts
	 * as (ext:remote), whose lookup is charged to it and the link's IP.
	 */
	private async olderReference(attachment: ConnectionAttachment, request: RequestFrame, identity = identityOf(attachment)): Promise<OlderReference | undefined> {
		const params = request.params;
		const reply = params.reply_to;
		const messageId = isObject(reply) && typeof reply.message_id === "string" ? reply.message_id : undefined;
		if (messageId === undefined || !identity) return undefined;
		const read = await this.olderMessage({
			messageId,
			userId: identity.user_id,
			ipKey: attachment.ipKey,
			guest: identity.tier !== "registered",
			...(typeof params.message_id === "string" ? { editing: params.message_id } : {}),
			...(typeof request.id === "string" ? { requestId: request.id } : {}),
			now: nowMs(),
		});
		const from = read?.snapshot.from;
		if (!read || !isObject(from) || typeof from.user_id !== "string") return undefined;
		return { message_id: messageId, room_id: read.record.room_id, author_id: from.user_id };
	}

	/**
	 * The creation record of the message `query.messageId`, found below the
	 * hot floor as `history` serves it, where Messages.needsOlderReference says
	 * to look (and charges it): by its log ID in the tier that serves it, then
	 * read back from its room through the chain (olderReference). Undefined
	 * where there is nothing to look up or nothing is found; the tiers
	 * unreadable for now: retry_after, as for a history page.
	 */
	private async olderMessage(query: OlderReferenceQuery): Promise<{ record: ChatRecord; snapshot: Record<string, unknown> } | undefined> {
		if (!this.history || !this.store.messages.needsOlderReference(query)) return undefined;
		const messageId = query.messageId;
		const created = Number(messageId);
		const message = (records: readonly ChatRecord[]) => records
			.filter((record) => record.kind === "message")
			.map((record) => ({ record, snapshot: parseJsonObject(record.record_json) }))
			.find((found): found is { record: ChatRecord; snapshot: Record<string, unknown> } => found.snapshot?.message_id === messageId);
		try {
			if (await this.d1Missing()) throw new Error("the D1 tier is off");
			const found = message(await this.history.lookupServed(created, { skipHead: true }));
			if (!found) return undefined;
			return message(await this.history.read({ roomIds: [found.record.room_id], lower: created, upper: created, forward: true, limit: 1 }, { skipHead: true }));
		} catch {
			throw { name: "retry_after", message: "Older history is unavailable for now", data: { retry_after: 60, ...limitData("read") } } satisfies ProtocolError;
		}
	}

	private async handleReactions(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, actor?: ActAs): Promise<void> {
		if (identityOf(attachment)) this.assertMayWrite(attachment);
		// A link's remote user first joins the message's room, if its link is in it (ext:remote).
		const messageId = request.params.message_id;
		if (actor && !actor.replay && typeof messageId === "string" && messageId !== "") {
			const roomId = this.store.remote?.message(messageId)?.roomId;
			if (roomId !== undefined) {
				// A message in a private room the link is not in is unknown, as it is to anyone else (§5.3).
				if (!this.sees(connectionAttachment(socket) ?? attachment, roomId)) throw this.store.messages.unknownMessage(messageId);
				await this.remoteJoins(socket, attachment, actor, roomId);
			}
		}
		await this.commitAndBroadcast(socket, attachment, request, "reactions", "reacting", actor);
	}

	/**
	 * `room_set` (§4.2.4): creates a thread under a top-level room, or for an
	 * admin or mod a top-level room, which joins its creator, or merges into a
	 * room's client fields (Store.commitRoom has who may). Creating sends the
	 * creator's connections `room_update` `joined` with the room's members,
	 * then a registered creator's logged membership, and the parent's other
	 * members `updated`. A save sends `updated` to the members of the room and
	 * of its parent, and to the saver. Both come before the result (§1).
	 */
	private async handleRoomSet(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		const identity = identityOf(attachment);
		if (!identity) throw { name: "denied", message: "Authenticate before changing rooms" } satisfies ProtocolError;
		this.assertMayWrite(attachment);
		await this.runMutation(async () => {
			// The server's description follows `general`'s while nothing else
			// sets it (serverMetadata): read before a save of `general`.
			const describedBefore = request.params.room_id === ROOM_ID ? this.serverMetadata().description : undefined;
			// The lobby's description is the `welcome` and description of the
			// frames the lobby's views get (serverAnnouncement): read before a save of it.
			const lobbyRoom = this.lobby()?.defaultRoom;
			const lobbyBefore = lobbyRoom !== undefined && request.params.room_id === lobbyRoom ? this.roomDescription(lobbyRoom) : undefined;
			let result: StoreMutationResult | undefined;
			// ext:remote hook: a new thread of a room links share carries their links from its creation.
			const parentId = request.params.room_id === undefined && typeof request.params.parent_room_id === "string" ? request.params.parent_room_id : undefined;
			const threadRemote = parentId !== undefined ? this.remote?.threadRemote(parentId) : undefined;
			try {
				result = this.store.messages.mutate({
					userId: identity.user_id, tier: identity.tier, ipKey: attachment.ipKey,
					requestId: request.id, method: "room_set", now: nowMs(), params: request.params, identity,
					...(threadRemote ? { remote: { room: threadRemote } } : {}),
				});
			} finally {
				// Refused or not: a refusal for the total is what tells the admins.
				this.maybeAlertRoomNotes(nowMs(), result !== undefined);
			}
			const room = result.room;
			if (room && !result.deduplicated) {
				this.noteRoom(room.room_id, room);
				const scope = [room.room_id, ...(room.parent_room_id !== undefined ? [room.parent_room_id] : [])];
				if (result.created) {
					if (room.parent_room_id === undefined && !room.private) this.topLevelRooms?.push(room.room_id);
					this.setRooms(identity.user_id, [...(this.liveRoomsOf(identity.user_id) ?? []), room.room_id]);
					// A new room's only member is its creator: no storage to read.
					const creator = this.complete(attachment)!;
					// The room with its members and a registered creator's membership, in one frame (§4.2.4).
					this.sendToUser(identity.user_id, this.joinedUpdate(room, [creator], undefined, undefined, result.membership));
					if (result.membership) this.broadcastRecord(result.membership, identity.user_id);
					this.deliver(roomUpdate("updated", room), scope, (state) => state.userId !== identity.user_id);
					// ext:remote hook: the links in the room join its new thread before the result, so their mirrors read it.
					if (room.parent_room_id !== undefined) this.remote?.threadCreated(room.room_id, room.parent_room_id);
				} else {
					this.deliver(roomUpdate("updated", room), scope, (state) => state.userId !== identity.user_id);
					this.sendToUser(identity.user_id, roomUpdate("updated", room));
					// A new `general` description that is the server's: every
					// connection gets a new `server` frame with it.
					if (room.room_id === ROOM_ID && this.serverMetadata({ description: room.description }).description !== describedBefore) this.announceServer();
					else if (room.room_id === lobbyRoom && room.description !== lobbyBefore) this.announceServer();
				}
			}
			this.reply(socket, request, result.result);
		});
	}

	/**
	 * `room_join` (§4.2.2): every connection of the user receives the room's
	 * deliveries from now on. A registered user's join is stored and logged:
	 * its membership goes to the room's members, the joiner's connections
	 * included. Then the user's connections get `room_update` `joined` with
	 * the room's members, and then the result. A guest's join lives in its
	 * connection and is not logged, but is charged as a post like a
	 * registered user's (Store.chargeGuestMembership). Joining a room already joined logs
	 * nothing and re-sends `joined` to this connection only. With another
	 * user's `user_id`, it adds that user (see addMember).
	 */
	private async handleRoomJoin(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		const identity = identityOf(attachment);
		if (!identity) throw { name: "denied", message: "Authenticate before joining rooms" } satisfies ProtocolError;
		this.assertMayWrite(attachment);
		const roomId = requiredString(request.params, "room_id");
		const target = optionalUserId(request.params);
		const known = this.store.rooms.get(roomId, nowMs());
		this.noteRoom(roomId, known);
		// Only a private room's members see it: to anyone else, joining it or
		// adding someone to it is a join of a room that does not exist.
		if (!known || !this.sees(attachment, roomId)) throw unknownRoom();
		if (target !== undefined && target !== identity.user_id) {
			// Guests and waiting accounts add nobody.
			if (this.restricted(attachment)) throw { name: "denied", message: LOBBY_ROOMS_DENIED } satisfies ProtocolError;
			await this.addMember(socket, attachment, request, known, target);
			return;
		}
		// The members before the join, read before anything commits.
		const totals = new Map<string, number>();
		const before = this.membersOf([roomId], totals);
		const joiner = this.complete(attachment)!;
		const current = attachment.rooms ?? [];
		if (current.includes(roomId)) {
			this.send(socket, this.joinedUpdate(known, before.get(roomId), joiner, totals.get(roomId)));
			this.reply(socket, request, {});
			return;
		}
		if (identity.tier !== "registered") {
			// A guest's join counts as a post (§6), charged before it changes anything.
			this.store.rooms.chargeGuestMembership({ ipKey: attachment.ipKey, now: nowMs() });
			this.setRooms(identity.user_id, [...current, roomId]);
			this.sendToUser(identity.user_id, this.joinedUpdate(known, before.get(roomId), joiner, totals.get(roomId)));
			this.announceJoiner(identity.user_id, roomId);
			await this.guestLobbyChange(socket, connectionAttachment(socket) ?? { ...attachment, rooms: [...current, roomId] }, roomId, true);
			this.announceNewcomer(identity.user_id, [roomId]);
			this.reply(socket, request, {});
			return;
		}
		await this.runMutation(async () => {
			const change = this.store.rooms.changeMembership({ userId: identity.user_id, ipKey: attachment.ipKey, roomId, join: true, now: nowMs() });
			this.setRooms(identity.user_id, change.rooms);
			// The room's other members get the membership; the joiner's connections
			// get it with the room and its members (§4.2.2).
			if (change.membership) this.broadcastRecord(change.membership, identity.user_id);
			this.sendToUser(identity.user_id, this.joinedUpdate(change.room ?? known, before.get(roomId), joiner, totals.get(roomId), change.membership));
			if (change.changed) {
				this.announceJoiner(identity.user_id, roomId);
				this.announceNewcomer(identity.user_id, [roomId]);
			}
			this.reply(socket, request, {});
		});
	}

	/**
	 * Whether this connection's user may add `userId` to a room or remove
	 * them from one (§4.2.2): an admin may for anyone, and a registered user
	 * for a bot they own (their own `bot_<user_id>`, or another a mod named),
	 * say to have it keep a thread's `description` current.
	 * While `addmember` is on (the default), any registered user may also add
	 * anyone. Whoever may move others' messages (mayMoveAny), a threader bot
	 * included, may add anyone to a thread (`thread`), whatever `addmember`
	 * says, to bring people into a conversation it moved there. The room's
	 * creator may remove anyone from it; others may not.
	 */
	private assertMayManage(attachment: ConnectionAttachment, userId: string, roomId: string, adding: boolean, thread = false): void {
		const owner = attachment.tier === "registered" && !hasRole(attachment, "bot");
		if (owner && (userId === BOT_ID_PREFIX + attachment.userId || hasRole(attachment, "admin"))) return;
		// Another bot of theirs, one a mod named (/invite-bot <bot_user_id>).
		if (owner && isBotId(userId) && this.store.accounts.botOwner(userId) === attachment.userId) return;
		if (owner && adding && this.addMemberOn(true)) return;
		if (adding && thread && mayMoveAny(attachment)) return;
		if (owner && !adding && this.store.rooms.creator(roomId, nowMs()) === attachment.userId) return;
		throw { name: "denied", message: adding ? "Only an admin, a threader in a thread, or a bot's owner, can add someone else here" : "Only an admin, the room's creator, or a bot's owner, can remove someone else" } satisfies ProtocolError;
	}

	/**
	 * `room_join` with another user's `user_id` (§4.2.2): an admin, the owner
	 * of the bot named, while `addmember` is on any registered user (not a
	 * bot), or in a thread whoever may move others' messages (a threader bot
	 * included; assertMayManage), adds a registered user to the room as if they
	 * had joined it. The join is stored and logged, charged to the adder's
	 * posting limits, and its membership goes to the room's members; the
	 * added user's connections then get `room_update` `joined`. Guests' rooms
	 * live in their own connections, so they are not added. A user already
	 * in the room changes nothing.
	 */
	private async addMember(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, room: RoomRecord, userId: string): Promise<void> {
		// Adding is the only way into a private room, so its members (the
		// caller is one: handleRoomJoin checked) may add anyone, whether or not
		// `addmember` is on. A bot may not.
		if (!room.private) this.assertMayManage(attachment, userId, room.room_id, true, room.parent_room_id !== undefined);
		else if (attachment.tier !== "registered" || hasRole(attachment, "bot")) throw { name: "denied", message: "Only a signed-in member who is not a bot can add someone to a private room" } satisfies ProtocolError;
		if (!this.store.accounts.exists(userId)) throw { name: "invalid_params", message: `${userId} is not a registered user`.slice(0, 200) } satisfies ProtocolError;
		// A waiting account sees only the lobby and its threads: it is welcomed in, not added elsewhere.
		const lobby = this.lobby();
		if (lobby && !lobby.holds(room) && this.store.accounts.isWaiting(userId, nowMs())) {
			throw { name: "denied", message: `${userId} is waiting in the lobby; /welcome them first`.slice(0, 200) } satisfies ProtocolError;
		}
		const totals = new Map<string, number>();
		const before = this.membersOf([room.room_id], totals);
		await this.runMutation(async () => {
			const change = this.store.rooms.changeMembership({ userId, ipKey: attachment.ipKey, roomId: room.room_id, join: true, now: nowMs(), actorId: attachment.userId });
			if (change.changed) {
				this.setRooms(userId, change.rooms);
				if (change.membership) this.broadcastRecord(change.membership, userId);
				const peer = this.connectionsOf(userId)[0];
				const state = peer ? connectionAttachment(peer) : null;
				const joiner = state ? this.complete(state) : null;
				if (joiner) this.sendToUser(userId, this.joinedUpdate(change.room ?? room, before.get(room.room_id), joiner, totals.get(room.room_id), change.membership));
				else if (this.store.webhooks?.of(userId).length) {
					// A bot with no connection hears of it through its webhook alone (§4.9.4).
					const stored = this.store.accounts.get(userId);
					if (stored) this.webhookRoomChange(userId, this.joinedUpdate(change.room ?? room, before.get(room.room_id), { user_id: userId, name: stored.name, roles: this.storedRoles(stored) }, totals.get(room.room_id), change.membership));
				}
				this.announceJoiner(userId, room.room_id);
				this.announceNewcomer(userId, [room.room_id]);
			}
			this.reply(socket, request, {});
		});
	}

	/**
	 * `room_leave` (§4.2.2): a registered user's leave is stored and logged,
	 * and its membership goes to the room's members, the leaver's connections
	 * included. Then the user's connections stop receiving the room's
	 * deliveries and get `room_update` `left`, and then the result. The room
	 * stays visible and can be joined again, unless it is a thread that
	 * nobody is left in, which is removed (removeIfEmpty). A guest's leave
	 * lives in its connection and is charged as a post
	 * (Store.chargeGuestMembership). Leaving a room not joined changes nothing
	 * and is not charged. With another user's `user_id`, an admin, the room's
	 * creator, or the bot's owner removes that user, as `/kick` does but
	 * without its notice.
	 */
	private async handleRoomLeave(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		const identity = identityOf(attachment);
		if (!identity) throw { name: "denied", message: "Authenticate before leaving rooms" } satisfies ProtocolError;
		this.assertMayWrite(attachment);
		const roomId = requiredString(request.params, "room_id");
		const target = optionalUserId(request.params);
		if (!this.roomExists(roomId) || !this.sees(attachment, roomId)) throw unknownRoom();
		if (target !== undefined && target !== identity.user_id) {
			this.assertMayManage(attachment, target, roomId, false);
			if (!this.store.accounts.exists(target) && !this.connectionsOf(target).length) {
				throw { name: "invalid_params", message: `${target} is not a user here`.slice(0, 200) } satisfies ProtocolError;
			}
			await this.removeMember(attachment, roomId, target);
			this.reply(socket, request, {});
			return;
		}
		const current = attachment.rooms ?? [];
		if (!current.includes(roomId)) {
			this.reply(socket, request, {});
			return;
		}
		if (identity.tier !== "registered") {
			// A guest's leave counts as a post (§6), charged before it changes anything.
			this.store.rooms.chargeGuestMembership({ ipKey: attachment.ipKey, now: nowMs() });
			this.setRooms(identity.user_id, current.filter((id) => id !== roomId));
			this.sendToUser(identity.user_id, roomUpdate("left", { room_id: roomId }));
			this.removeIfEmpty(roomId);
			await this.guestLobbyChange(socket, connectionAttachment(socket) ?? attachment, roomId, false);
			this.reply(socket, request, {});
			return;
		}
		await this.runMutation(async () => {
			const change = this.store.rooms.changeMembership({ userId: identity.user_id, ipKey: attachment.ipKey, roomId, join: false, now: nowMs() });
			// The room's other members get the membership; the leaver's connections
			// get it with `left` (§4.2.2).
			if (change.membership) this.broadcastRecord(change.membership, identity.user_id);
			this.setRooms(identity.user_id, change.rooms);
			this.sendToUser(identity.user_id, leftUpdate(roomId, change.membership));
			if (change.changed) {
				this.noteLeft("self", roomId, identity.user_id, attachment, change.membership);
				this.removeIfEmpty(roomId);
			}
			this.reply(socket, request, {});
		});
	}

	/**
	 * Records what caused a registered user's logged leave (metric
	 * `membership_left`), which the membership record does not say
	 * (§4.2.2): kept for operators, never sent to clients. `actor` is the
	 * connection that asked, or for the idle bot sweep its limiter key alone.
	 */
	private noteLeft(how: "self" | "removed" | "bot_sweep", roomId: string, userId: string, actor: { userId?: string; origin?: string }, membership?: Broadcast): void {
		const logId = typeof membership?.params.log_id === "string" ? membership.params.log_id : "";
		recordMetric(this.runtimeEnv.METRICS, "membership_left", [how, roomId, userId, how === "removed" ? actor.userId ?? "" : "", actor.origin || "none", logId]);
	}

	/**
	 * Activity (§4.6). Typing is relayed to the room's other members and never
	 * stored; without room_id it is in the default room. A registered user's
	 * read cursor is relayed to their own other connections only, and kept
	 * for a room they joined (noteRead); a guest's is dropped. Neither touches
	 * the connection's `status` `idle` (§4.5). At most
	 * `activityBroadcastsPerUserMinute` relays per user; past that typing is
	 * dropped and the sender gets one `~private` notice per minute, and a read
	 * cursor is kept but not relayed. A stop (`typing` under 1) that ends the
	 * user's indicator still showing in the room is not counted (typingUntil):
	 * a client that ends what it started spends no more than one that lets it
	 * run out, and an indicator is not left showing for want of allowance.
	 */
	private async handleActivity(socket: WebSocketConnection, request: RequestFrame): Promise<void> {
		const attachment = connectionAttachment(socket);
		const identity = attachment ? publicIdentity(attachment) : null;
		if (!attachment || !identity) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		const typing = request.params.typing;
		if (typing !== undefined && (typeof typing !== "number" || !Number.isFinite(typing) || typing < 0)) {
			throw { name: "invalid_params", message: "typing must be a non-negative number of seconds" } satisfies ProtocolError;
		}
		const read = asDecimalId(request.params.read_message_id, "read_message_id", false);
		const roomId = request.params.room_id ?? this.defaultRoom(attachment);
		if ((typing !== undefined || read !== undefined) && !validRoomId(roomId)) {
			throw { name: "invalid_params", message: "room_id must refer to a room" } satisfies ProtocolError;
		}
		if (typeof roomId !== "string" || (typing === undefined && read === undefined) || !this.roomExists(roomId) || !this.sees(attachment, roomId)) return;
		const now = nowMs();
		if (read !== undefined) this.noteRead(socket, attachment, roomId, read, now);
		// A guest who only reads has nothing to be typing.
		if (typing === undefined || (attachment.tier === "anonymous" && !this.config.guestPosting)) return;
		// A status that hides being connected (connectedMembers) hides typing too: it would show they are.
		const choice = (connectionAttachment(socket) ?? attachment).choice;
		if (this.config.push && (choice === "invisible" || choice === "")) return;
		const seconds = Math.min(Math.floor(typing), this.config.limits.activityMaxTypingSeconds);
		const key = typingKey(identity.user_id, roomId);
		const ending = seconds === 0 && (this.typingUntil.get(key) ?? 0) > now;
		const limit = this.config.limits.activityBroadcastsPerUserMinute;
		if (!ending && !this.takeThrottle(socket, identity.user_id, "activity", limit, now)) {
			this.noticeThrottled(socket, identity.user_id, "activity", roomId, now,
				`Typing updates are limited to ${limit} per minute, so others may not see you typing for a moment.`);
			return;
		}
		this.typingUntil.delete(key);
		if (seconds > 0) {
			this.typingUntil.set(key, now + seconds * 1_000);
			if (this.typingUntil.size > RATE_LIMIT_KEYS) this.typingUntil.delete(this.typingUntil.keys().next().value!);
		}
		const frame = { method: "activity", params: { room_id: roomId, from: identity, typing: seconds } };
		this.deliver(frame, [roomId], undefined, socket);
	}

	/**
	 * A registered user's `read_message_id` in a room they see (§4.6): relayed
	 * at once to their other connections, so each of their devices shows the
	 * room read, and in a private room to its other members' connections too
	 * (read receipts, `ext.settings.read_receipts`) unless they chose
	 * `invisible`, within an allowance of its own as large as typing's (a
	 * cursor past it is kept, and the others learn of it at their next
	 * listing). For a room
	 * they joined, it is kept on this connection until written (flushReads)
	 * rather than written now: a reader's cursors cost about one write a
	 * minute and a room, however often their client sends them. One not past
	 * the one kept for the room is dropped; one kept here and lost with the
	 * instance before it is written (a deploy) leaves the room read up to the
	 * last one written. A guest's is dropped: guests keep nothing.
	 */
	private noteRead(socket: WebSocketConnection, attachment: ConnectionAttachment, roomId: string, read: string, now: number): void {
		const identity = publicIdentity(attachment);
		if (attachment.tier !== "registered" || !identity) return;
		const kept = attachment.reads?.[roomId];
		if (kept !== undefined && Number(read) <= Number(kept)) return;
		// Reading, from a connection that may never have said it was back (a stale one resuming).
		this.clearUnread(attachment);
		// Read through `read`: what waits or is held to push for the room up to it is not needed.
		this.dropWakes(identity.user_id, roomId, read);
		this.dropHeld(identity.user_id, roomId, read);
		const peers = new Set(this.connectionsOf(identity.user_id, socket));
		// Read receipts: a small private room's other members (only they see it) get it too, unless the reader is invisible.
		// The room's size is read only when another member is connected to receive it, and within the allowance.
		const members = isPrivateRoomId(roomId) && (connectionAttachment(socket) ?? attachment).choice !== "invisible"
			? this.ctx.getWebSockets().filter((ws) => {
				const state = connectionAttachment(ws as WebSocketConnection);
				return ws !== socket && state?.userId !== identity.user_id && state?.rooms?.includes(roomId);
			}) as WebSocketConnection[]
			: [];
		if ((peers.size || members.length) && this.takeThrottle(socket, identity.user_id, "read", this.config.limits.activityBroadcastsPerUserMinute, now)) {
			if (members.length && this.receiptsRoom(roomId, now)) for (const peer of members) peers.add(peer);
			const frame = { method: "activity", params: { room_id: roomId, from: identity, read_message_id: read } };
			for (const peer of peers) this.deliverTo(peer, frame);
		}
		const latest = connectionAttachment(socket) ?? attachment;
		if (!latest.rooms?.includes(roomId)) return;
		// Pushed with the read cursor to their registrations with `unread` (§4.9.3), so their other devices close what it read:
		// only a room they joined, whose cursor the store keeps, so the rooms that wait are bounded by their memberships.
		this.noteUnreadChange(identity.user_id, { roomId, messageId: read });
		const holding = !latest.reads;
		latest.reads = { ...latest.reads, [roomId]: read };
		if (now - (latest.readsAt ?? 0) >= READ_CURSOR_FLUSH_MS || Object.keys(latest.reads).length > MAX_ATTACHED_READS) this.flushReads(latest, now, socket);
		else {
			writeAttachment(socket, latest);
			// A connection that starts holding cursors has a new deadline (connectionDeadlines): schedule it.
			if (holding) void this.rescheduleAlarm();
		}
	}

	/**
	 * Whether a private room is small enough for read receipts, at most
	 * MAX_READ_RECEIPT_MEMBERS registered members (Store.roomMemberCount, one
	 * read). One the store cannot read for now is not: the cursor still goes
	 * to the reader's own connections.
	 */
	private receiptsRoom(roomId: string, now: number): boolean {
		try {
			const count = this.store.rooms.memberCount(roomId, now);
			return count !== undefined && count <= MAX_READ_RECEIPT_MEMBERS;
		} catch {
			return false;
		}
	}

	/**
	 * Writes the read cursors a connection holds unwritten (`reads`) to the
	 * store, which keeps each only where its user is still a member, and only
	 * forward (Store.saveReadCursors), and dates the connection's last write
	 * (`readsAt`). Without `socket` the connection is closing, and its
	 * attachment is not written back. Cursors the store refuses (an exhausted
	 * budget) are dropped, not retried.
	 */
	private flushReads(attachment: ConnectionAttachment, now: number, socket?: WebSocketConnection): void {
		const cursors = Object.entries(attachment.reads ?? {});
		delete attachment.reads;
		attachment.readsAt = now;
		if (socket) writeAttachment(socket, attachment);
		if (!cursors.length || attachment.tier !== "registered" || !attachment.userId) return;
		try {
			this.store.reads.saveCursors({ userId: attachment.userId, cursors, now });
		} catch (error) {
			console.warn(JSON.stringify({ event: "read_cursors_dropped", count: cursors.length, error: error instanceof Error ? error.message : String(error) }));
		}
	}

	/**
	 * After a listing that has `joined` (§4.6): the user's read cursors for
	 * the joined rooms in it, as `activity` from them, each the one kept
	 * (Store.readCursors, one range read) or, if further, one their
	 * connections hold unwritten. A cursor the store cannot read for now (an
	 * exhausted budget) is not sent: the client keeps the one it has. Then
	 * the read receipts of the private rooms in it (sendReadReceipts).
	 */
	private sendReadCursors(socket: WebSocketConnection, attachment: ConnectionAttachment, roomIds: readonly string[]): void {
		const identity = publicIdentity(attachment);
		if (attachment.tier !== "registered" || !identity || !roomIds.length || !this.activityOn(true)) return;
		let cursors: Map<string, string>;
		try {
			cursors = this.store.reads.cursors(identity.user_id, nowMs());
		} catch {
			return;
		}
		for (const peer of [socket, ...this.connectionsOf(identity.user_id, socket)]) {
			for (const [roomId, read] of Object.entries(connectionAttachment(peer)?.reads ?? {})) {
				const kept = cursors.get(roomId);
				if (kept === undefined || Number(read) > Number(kept)) cursors.set(roomId, read);
			}
		}
		for (const roomId of roomIds) {
			const read = cursors.get(roomId);
			if (read !== undefined) this.deliverTo(socket, { method: "activity", params: { room_id: roomId, from: identity, read_message_id: read } });
		}
		this.sendReadReceipts(socket, identity.user_id, roomIds.filter(isPrivateRoomId));
	}

	/**
	 * Read receipts after a listing (`ext.settings.read_receipts`
	 * `"private"`): for each private room listed of at most
	 * MAX_READ_RECEIPT_MEMBERS members, the other members' read cursors, as
	 * `activity` from each (`from` holds only their `user_id`: the client
	 * knows the members), the one kept (Store.roomReadCursors) or, if
	 * further, one their connections hold unwritten. A member who chose `invisible` shows no
	 * cursor (Store.roomReadCursors leaves theirs out too). Those the store
	 * cannot read for now are not sent, as for the user's own.
	 */
	private sendReadReceipts(socket: WebSocketConnection, userId: string, roomIds: readonly string[]): void {
		if (!roomIds.length) return;
		let kept: Map<string, Array<[string, string]>>;
		try {
			kept = this.store.reads.roomCursors(roomIds, userId, nowMs());
		} catch {
			return;
		}
		// The rooms small enough for receipts are those the store answered for.
		const cursors = new Map([...kept].map(([roomId, rows]) => [roomId, new Map(rows)]));
		for (const ws of this.ctx.getWebSockets()) {
			const state = connectionAttachment(ws as WebSocketConnection);
			if (state?.tier !== "registered" || !state.userId || !state.reads || state.choice === "invisible") continue;
			for (const [roomId, read] of Object.entries(state.reads)) {
				// Held for a room the connection has since left (a leave, a kick): not a member's any more.
				if (!state.rooms?.includes(roomId)) continue;
				const room = cursors.get(roomId);
				const current = room?.get(state.userId);
				if (room && (current === undefined || Number(read) > Number(current))) room.set(state.userId, read);
			}
		}
		for (const [roomId, room] of cursors) {
			for (const [member, read] of room) {
				if (member !== userId) this.deliverTo(socket, { method: "activity", params: { room_id: roomId, from: { user_id: member }, read_message_id: read } });
			}
		}
	}

	/**
	 * `status` (§4.5), a request: `idle` for the sending connection, and
	 * the user's `mute`, everywhere or, with `room_id`, in one room and its
	 * threads. Replies `{}` once the change is applied; on an error nothing
	 * changes. Before sign-in it gets `denied`. `idle` marks this connection
	 * unattended (the seconds since nobody attended it) or attended
	 * (`false`), kept in the attachment, so it survives hibernation; only
	 * `idle: false` ends it, and closing removes the connection. `room_id`
	 * scopes only `mute`: without `mute` it is `invalid_params`. At most
	 * IDLE_CHANGES_PER_CONNECTION_MINUTE changes to idle a connection, past which `retry_after`;
	 * `idle: false` is never refused, so a client coming back is always
	 * shown attended. `mute` is `true`, `false`, or a positive integer
	 * number of seconds (cut to MAX_MUTE_SECONDS), stored for a registered user, so it
	 * outlasts the connection (changeMute). Guests get no pushes, so there is
	 * nothing for their mutes to silence: a guest's `mute` is `denied`, and
	 * with it the whole request; a guest's `idle` alone applies. An invalid
	 * `idle` or `mute`, a `room_id` without `mute`, or an invalid `room_id`, is
	 * `invalid_params`; unknown fields are ignored. Every check that can fail
	 * comes before any change, and the mute, the only part that can fail in
	 * storage, is applied before `idle`.
	 */
	private handleStatus(socket: WebSocketConnection, request: RequestFrame): void {
		const state = connectionAttachment(socket);
		if (!state || !identityOf(state)) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		const params = request.params;
		// `idle` is `false`, or the whole seconds nobody has attended the connection, which is idle (§4.5.3).
		const idleParam = params.idle;
		if (idleParam !== undefined && idleParam !== false && !(Number.isSafeInteger(idleParam) && (idleParam as number) >= 0)) {
			throw { name: "invalid_params", message: "idle must be false or a whole number of seconds" } satisfies ProtocolError;
		}
		const idle = idleParam === undefined ? undefined : idleParam !== false;
		const idleSeconds = typeof idleParam === "number" ? idleParam : 0;
		const mute = muteParam(params.mute);
		if (params.mute !== undefined && mute === undefined) {
			throw { name: "invalid_params", message: "mute must be true, false, or a positive whole number of seconds" } satisfies ProtocolError;
		}
		// `room_id` scopes only `mute`, so one without `mute` is invalid (§4.5).
		const roomId = params.room_id;
		if (roomId !== undefined && mute === undefined) throw { name: "invalid_params", message: "room_id scopes a mute; send it with mute" } satisfies ProtocolError;
		if (roomId !== undefined && !validRoomId(roomId)) throw { name: "invalid_params", message: "room_id must refer to a room" } satisfies ProtocolError;
		// Guests get no pushes, so a mute could change nothing: denied, and
		// the whole request with it, `idle` included.
		if (mute !== undefined && (state.tier !== "registered" || !state.userId)) {
			throw { name: "denied", message: "Only registered users can mute" } satisfies ProtocolError;
		}
		const now = nowMs();
		const idleChange = idle !== undefined && (state.idle === true) !== idle;
		// Only going idle is limited: each one takes a coming back to repeat,
		// so this bounds both, and a client coming back is never refused.
		const limited = idleChange && idle === true;
		if (limited) {
			const wait = this.idleChanges.retry(state.connId, now);
			if (wait !== undefined) throw { name: "retry_after", message: "Idle changes limited", data: { retry_after: wait } } satisfies ProtocolError;
		}
		if (mute !== undefined) {
			this.changeMute(state, roomId ?? null, mute, now);
		}
		if (idleChange) {
			if (limited) this.idleChanges.take(state.connId, now);
			this.setIdle(socket, connectionAttachment(socket) ?? state, idle!, now, idleSeconds);
		}
		this.reply(socket, request, {});
	}

	/**
	 * Changes a registered user's mute (§4.5) for a `status` request: the unscoped one (`roomId` null, in `user_status`) or a
	 * room's (`room_mutes`): seconds from `now` (cut to MAX_MUTE_SECONDS),
	 * `true` until changed, or `false` to end it. Each change is cached on
	 * all the user's connections (the unscoped end, and when the next room
	 * mute runs out) and sent to each of them, the sender too, before its
	 * result, as `status` with the resulting `mute`: the seconds left,
	 * `true`, or `false` once it ends. Throws, changing nothing, past
	 * `mutesPerUserMinute` (`retry_after`), for a mute of a room that does
	 * not exist (`invalid_params`), and for a room mute past
	 * MAX_ROOM_MUTES_PER_USER (`denied`); only a change that the store
	 * accepted counts against `mutesPerUserMinute`.
	 */
	private changeMute(attachment: ConnectionAttachment, roomId: string | null, mute: number | boolean, now: number): void {
		const userId = attachment.userId!;
		const untilMs = mute === true ? MUTE_FOREVER : mute === false ? null : now + Math.min(mute, MAX_MUTE_SECONDS) * 1_000;
		// Clearing a room's mute needs no room: one that was removed can still be unmuted.
		// A private room the user is not in is unknown, as everywhere.
		if (roomId !== null && untilMs !== null && (!this.roomExists(roomId) || !this.sees(attachment, roomId))) {
			throw unknownRoom();
		}
		// Each change writes rows: past `mutesPerUserMinute` a user's changes
		// are refused. Only an applied change counts: a refused or failed one
		// spends nothing.
		const wait = this.statusChanges.retry(userId, now);
		if (wait !== undefined) throw { name: "retry_after", message: "Mute changes limited", data: { retry_after: wait } } satisfies ProtocolError;
		const result = roomId === null ? this.store.accounts.setMute({ userId, untilMs, now }) : this.store.reads.setRoomMute({ userId, roomId, untilMs, now });
		if ("refused" in result && result.refused) {
			throw { name: "denied", message: `At most ${MAX_ROOM_MUTES_PER_USER} rooms can be muted; unmute one first` } satisfies ProtocolError;
		}
		this.statusChanges.take(userId, now);
		if (!result.changed) return;
		this.cacheStatusState(userId, (state) => {
			if (roomId === null) {
				if (result.untilMs !== undefined) state.muteUntil = result.untilMs;
				else delete state.muteUntil;
			} else if (result.untilMs !== undefined && result.untilMs < MUTE_FOREVER && result.untilMs < (state.roomMuteNext ?? Number.POSITIVE_INFINITY)) {
				state.roomMuteNext = result.untilMs;
			}
		});
		const frame = statusFrame(roomId, result.untilMs === undefined ? false : muteValue(result.untilMs, now));
		for (const peer of this.connectionsOf(userId)) this.deliverTo(peer, frame);
		// A timed mute that runs out within the minute is told on time (flushPresence).
		if (result.untilMs !== undefined && result.untilMs - now <= MAX_STATUS_DELAY_SECONDS * 1_000) this.armPresence(result.untilMs, isGuestId(userId));
	}

	/** Applies `change` to the cached status state on each of a user's connections. */
	private cacheStatusState(userId: string, change: (state: ConnectionAttachment) => void): void {
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			change(state);
			writeAttachment(peer, state);
		}
	}

	/**
	 * A registered user's stored `status` state (Store.statusInputs: the
	 * status they chose, their unscoped mute and their room mutes), read once
	 * as they sign in, with `seen` from the identity row the sign-in already
	 * read (Store.getIdentity), or undefined without push. Called before the
	 * connection becomes theirs: if the read fails, the sign-in fails, with
	 * the connection as it was. Signing in without it would show an invisible
	 * user to others as connected and tell the client none of its mutes are
	 * in effect, both until the next sign-in; a failed sign-in can be tried
	 * again at once. The read zeroes their `unread` too.
	 */
	private readStatusInputs(userId: string, seen: number | undefined): SignInStatus | undefined {
		if (!this.config.push) return undefined;
		const unreadClaims = this.unreadClaims;
		try {
			return { ...this.store.reads.statusInputs(userId, nowMs()), ...(seen !== undefined ? { seen } : {}), unreadClaims };
		} catch (error) {
			const failure = errorToProtocol(error);
			console.warn(JSON.stringify({ event: "status_inputs_failed", reason: failure.message }));
			if (failure.name !== "internal_error") throw failure;
			throw { name: "internal_error", message: "Could not read your status and mutes; sign in again" } satisfies ProtocolError;
		}
	}

	/**
	 * Readies a connection that just signed in for its user's `status`:
	 * forgets what it held for an identity it had before, keeps a registered
	 * user's `stored` state (readStatusInputs) on the connection. Its `idle`
	 * is its own and stays. Its `seen` is the latest of the one read and
	 * those their other connections hold, which all get each one stored
	 * (settleSeen), so one stored after the read, though the input gate
	 * keeps that from happening, is not missed. Call before replying with
	 * `you`; afterSignIn after.
	 */
	private prepareStatus(socket: WebSocketConnection, stored?: SignInStatus): void {
		const state = connectionAttachment(socket);
		if (!state) return;
		for (const key of ["choice", "muteUntil", "roomMuteNext", "seen", "pres", "held", "unreadOwed", "unreadPush"] as const) delete state[key];
		if (state.tier === "registered" && stored) {
			applyStatusInputs(state, stored);
			const kept = keptSeen([{ state }, ...this.liveStatesOf(state.userId!).filter((peer) => peer.socket !== socket)]);
			if (kept !== undefined) state.seen = kept;
		}
		writeAttachment(socket, state);
	}

	/**
	 * After an `auth` result that signed a connection in (§4.5): sends it
	 * one `status` for each of its user's mutes in effect, then carries on
	 * its user's status (presenceSignedIn) and sends it the status of each
	 * connected user who shares a room with it (sendShownStatus). Every
	 * sign-in path calls it after its reply; an `auth` that only adds a
	 * passkey to a signed-in connection, or a guest `auth` on one, is not a
	 * sign-in and does not.
	 */
	private afterSignIn(socket: WebSocketConnection, stored?: SignInStatus): void {
		// The sign-in zeroed their `unread` (readStatusInputs). A push that
		// counted it up again while the sign-in went on did not see this
		// connection as theirs: it owes the zeroing too.
		const signedIn = connectionAttachment(socket);
		if (signedIn) {
			// A sign-in counts its user active today, even one this connection
			// counted as someone else before.
			delete signedIn.activeDay;
			delete signedIn.postedDay;
			const active = this.markActive(signedIn, "read", nowMs());
			if (stored && stored.unreadClaims !== this.unreadClaims) signedIn.unreadOwed = true;
			writeAttachment(socket, signedIn);
			if (active) this.recordActive(active);
		}
		// The sign-in zeroed a count (readStatusInputs): a change the trigger `unread` selects (§4.9.2).
		if (stored?.unreadZeroed && signedIn?.userId) this.noteUnreadChange(signedIn.userId);
		this.syncServer(socket);
		this.sendMutesInEffect(socket, stored);
		this.presenceSignedIn(socket);
		this.sendShownStatus(socket);
		void this.recordLegacySince(socket);
	}

	/**
	 * The passkeys a new one for `userId` excludes (`excludeCredentials`):
	 * all of them, or with AUTH_PASSKEY_LEGACY_RP_ID only those for AUTH_PASSKEY_RP_ID, so a password
	 * manager that matches the list by ID alone still saves the new one
	 * (`passkeysForRpId`).
	 */
	private async excludedPasskeys(userId: string): Promise<string[]> {
		if (!this.config.legacyRpId) return this.store.credentials.idsForUser(userId);
		return passkeysForRpId(this.store.credentials.passkeys(userId), await this.legacyPort().since());
	}

	/**
	 * With AUTH_PASSKEY_LEGACY_RP_ID, on a registered sign-in: records when this server
	 * first ran with it (`noteLegacySince`).
	 */
	private async recordLegacySince(socket: WebSocketConnection): Promise<void> {
		const attachment = connectionAttachment(socket);
		if (attachment?.tier !== "registered") return;
		await this.noteLegacySince();
	}

	/**
	 * With AUTH_PASSKEY_LEGACY_RP_ID: records when this server first ran with it
	 * (LegacyPort.since, kept once stored), so passkeys made since count as
	 * for AUTH_PASSKEY_RP_ID (src/legacy-passkeys.ts). Called on a registered sign-in and
	 * at the start of every passkey ceremony, in the client or on the passkey
	 * page, which comes before any passkey it makes, in this instance or a
	 * later one: so the time recorded comes before every passkey for AUTH_PASSKEY_RP_ID.
	 * Best effort: a failure only defers it to the next call.
	 */
	private async noteLegacySince(): Promise<void> {
		if (!this.config.legacyRpId) return;
		try { await this.legacyPort().since(); } catch { /* deferred */ }
	}

	/**
	 * After a sign-in's `auth` result, one `status` for each mute in effect
	 * (§4.5), with the seconds left or `true`: the unscoped one from the
	 * attachment, and the room mutes read at sign-in. Any scope not sent is
	 * unmuted. A guest has none.
	 */
	private sendMutesInEffect(socket: WebSocketConnection, stored?: SignInStatus): void {
		const state = connectionAttachment(socket);
		if (!this.config.push || !state || state.closing || state.tier !== "registered") return;
		const now = nowMs();
		if ((state.muteUntil ?? 0) > now) this.deliverTo(socket, statusFrame(null, muteValue(state.muteUntil!, now)));
		for (const mute of stored?.roomMutes ?? []) {
			if (mute.untilMs > now) this.deliverTo(socket, statusFrame(mute.roomId, muteValue(mute.untilMs, now)));
		}
	}

	/**
	 * `me` `status` (§3.3, §4.5): the status the user chooses, `""` for a
	 * value this server does not support (statusChoice). A registered user's
	 * is stored; a guest's lives on their connection, as their identity
	 * does. Kept on all the user's connections, so deriving what others see
	 * needs no SQL. A change counts against `mutesPerUserMinute` with mutes,
	 * once stored; past it, `retry_after`, before anything changes. Each
	 * change is sent to the user's other
	 * connections in `you`, and to others who share a room at once, without
	 * waiting out the coalescing minute (touchPresence).
	 */
	private changeChoice(socket: WebSocketConnection, attachment: ConnectionAttachment, choice: StatusChoice): void {
		const userId = attachment.userId!;
		if ((connectionAttachment(socket)?.choice ?? "online") === choice) return;
		const now = nowMs();
		const wait = this.statusChanges.retry(userId, now);
		if (wait !== undefined) throw { name: "retry_after", message: "Status changes limited", data: { retry_after: wait } } satisfies ProtocolError;
		// Choosing `invisible` shows a connected user `offline` at once, with
		// a `seen` (announceStatus), settled here: when the one known no
		// longer stands (seenFor), a registered user's is settled by the
		// store with the choice, in one reservation and transaction (the
		// stored one if it stands after all, else now, written); otherwise
		// the known one is carried and only the choice is written.
		const registered = attachment.tier === "registered";
		const settled = choice === "invisible" ? this.seenOnInvisible(userId, registered, now) : undefined;
		let seen = settled?.seen;
		if (registered) {
			const result = this.store.accounts.setStatus({ userId, choice, now, ...(settled?.settle ? { seenAt: now } : {}) });
			if (settled?.settle && result.seen !== undefined) seen = result.seen;
		}
		this.statusChanges.take(userId, now);
		this.cacheStatusState(userId, (state) => {
			if (choice === "online") delete state.choice;
			else state.choice = choice;
			if (seen !== undefined) state.seen = seen;
		});
		for (const peer of this.connectionsOf(userId, socket)) this.deliverTo(peer, { method: "user", params: { you: { user_id: userId, status: choice } } });
		this.touchPresence(userId, now, { immediate: true, ...(seen !== undefined ? { seen } : {}) });
	}

	/**
	 * The `seen` (§4.5.2) a connected user's choosing `invisible` now will
	 * announce, as touchPresence does it at once, and whether the store has
	 * to settle it (seenFor, from the one their connections hold, no earlier
	 * than the floor: seenWithFloor): when others
	 * were told something other than `offline`; else none (presence off,
	 * nothing announced for them on this object yet, or already `offline`).
	 */
	private seenOnInvisible(userId: string, registered: boolean, now: number): { seen: number; settle: boolean } | undefined {
		if (!this.presenceMode()) return undefined;
		const states = this.liveStatesOf(userId);
		const told = states.find(({ state }) => state.pres)?.state.pres?.s;
		return told !== undefined && told !== "offline" ? seenFor(this.seenWithFloor(keptSeen(states)), registered, now) : undefined;
	}

	/**
	 * A connection's own user object (`you`, §3.3): its current object and,
	 * where capability `status` is advertised, the `status` its user chose
	 * (§4.5), which only `you` shows as chosen: others see what shownStatus
	 * makes of it.
	 */
	private you(attachment: ConnectionAttachment): PublicUser | null {
		const user = this.complete(attachment);
		if (!user) return user;
		return { ...this.withPermissions(user, attachment), ...this.ownStatus(attachment) };
	}

	/**
	 * What a connection's user may do (extension `ext:permissions`,
	 * EXTENSIONS.md), for their own `you` only, as an object whose absent
	 * keys take their defaults, so only the keys that differ are sent:
	 * `write: false` for a guest while guests only read (GUEST_POSTING off),
	 * who may then send none of `message`, `reactions`, `room_join`,
	 * `room_leave` and `room_set`; `add_members`, adding others to any room
	 * with `room_join` and a `user_id`, for an admin and, while `addmember` is
	 * on, any other registered user not a bot (assertMayManage); `move_any`,
	 * moving others' messages between rooms, for a registered user with a
	 * moderator role (MODERATOR_ROLES, which the store checks), and for an
	 * owner's bot, whose identity tier is `bot`, only with `threader`
	 * (BOT_MODERATOR_ROLES). Who may push for trigger `joined` is
	 * in the connection's `server` frame instead (wakesJoined). Adding one's
	 * own bot, and adding others to a private room one is in, needs no
	 * permission. Every `you` carries it,
	 * `{}` when every key takes its default; a role change or `/toggle
	 * addmember` sends it again.
	 */
	private permissions(attachment: ConnectionAttachment): Record<string, boolean> {
		// In the lobby, guests post there unless GUEST_POSTING is off (sees keeps them in it).
		if (attachment.tier !== "registered") return this.config.guestPosting ? {} : { write: false };
		// A waiting account adds nobody and moves nothing (LOBBY_ROOMS_DENIED).
		if (this.restricted(attachment)) return {};
		return {
			...(!hasRole(attachment, "bot") && (hasRole(attachment, "admin") || this.addMemberOn()) ? { add_members: true } : {}),
			...(mayMoveAny(attachment) ? { move_any: true } : {}),
		};
	}

	/** A user object as the user's own `you`: with their `permissions` in `ext` (see permissions), beside its other keys. */
	private withPermissions(user: PublicUser, attachment: ConnectionAttachment): PublicUser {
		return { ...user, ext: { ...user.ext, permissions: this.permissions(attachment) } };
	}

	/** The `status` a connection's user chose, as their own `you` carries it (see you). */
	private ownStatus(attachment: ConnectionAttachment): { status?: StatusChoice } {
		return this.config.push ? { status: attachment.choice ?? "online" } : {};
	}

	/**
	 * Marks a signed-in connection idle or attended (`status` `idle`,
	 * §4.5) and re-derives its user's status. handleStatus calls it only
	 * for a change.
	 */
	private setIdle(socket: WebSocketConnection, state: ConnectionAttachment, idle: boolean, now = nowMs(), seconds = 0): void {
		if (idle) {
			state.idle = true;
			state.idleAt = now - Math.min(seconds, HELD_WAKE_SECONDS) * 1_000;
		} else {
			delete state.idle;
			delete state.idleAt;
		}
		writeAttachment(socket, state);
		// Back: a push still waiting for them is not needed, and what was pushed counts as unread no longer.
		if (!idle && state.userId) {
			this.dropWakes(state.userId);
			this.clearUnread(state);
		}
		// Gone: what they were passed over for since they were last attended is pushed.
		if (idle && state.userId) this.releaseHeld(state.userId, now);
		this.touchPresence(state.userId);
	}

	/**
	 * Whether a user has a connection someone attends: authenticated as them,
	 * not stale, and not idle (§4.5). A connection is attended from sign-in
	 * until its client sends `idle` with seconds, however long it stays silent
	 * while it is not stale: the server never infers idleness. A connection
	 * that never pings is stale, and closed, after `unpingedTimeoutSeconds`
	 * without a frame (staleAfter).
	 */
	private attended(userId: string, now: number): boolean {
		return this.connectionsOf(userId).some((peer) => this.attendedConnection(peer, connectionAttachment(peer), now));
	}

	/** Whether one connection is attended (see attended). */
	private attendedConnection(socket: WebSocketConnection, state: ConnectionAttachment | null, now: number): boolean {
		return !!state && !state.idle && !this.isStale(socket, now);
	}

	// User `status` shown to others (§4.5). What others see of a user is
	// derived (shownStatus) from the status they chose, cached on their
	// connections, and whether one of those is attended: no SQL. A user
	// without a connection is `offline`, or `""` when they chose none, read
	// with listings. What others were last told is kept on the user's
	// connections (`pres`), and for a user whose last connection closed, on
	// each connection still owed the change (`owed`), so a change waiting to
	// be announced survives hibernation. A change goes out at most once a
	// `statusCoalesceSeconds` per user, the latest winning, and one a closed
	// connection caused waits `offlineGraceSeconds` first, so a reload or a
	// reconnect shows nothing; a change the user makes with `me`, and one
	// that shows them more present than others were told (showsMorePresent:
	// back from `offline`, or `idle` to `online`), goes out at once. The
	// object's alarm announces a change when it is due (armPresence),
	// rounded up to `presenceAlarmSeconds` (a guest's to
	// `guestPresenceAlarmSeconds`), and lets the object hibernate meanwhile;
	// events sweep too. Changes go as `user` `new` to others who share a room. The
	// same sweep tells the user's connections of mutes that run out.

	/** Presence as configured and toggled: off without push, which capability `status` needs. */
	private presenceMode(): boolean {
		if (!this.config.push) return false;
		return this.toggled("presence") ?? this.config.presence;
	}

	/**
	 * Presence turned off (`/toggle presence`): tells each connection to drop
	 * the statuses it was told, with `status: ""`, which means none (§4.5),
	 * in `user` `new` for each user it was told of: those with a connection
	 * who share a room with it and those it is owed a change for. Users
	 * without a connection shown only in an earlier listing are not known
	 * here; the next listing clears them, or clients drop them at their next
	 * sign-in (§4.5).
	 * Attachments only: no SQL. Each user's own `you` keeps the status they
	 * chose, which stays theirs while presence is off.
	 */
	private clearShownStatus(): void {
		const users = new Map<string, Set<string>>();
		const connected: Array<{ socket: WebSocketConnection; state: ConnectionAttachment }> = [];
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			if (!openSocket(socket)) continue;
			const state = connectionAttachment(socket);
			if (!state || state.closing || !state.userId || (state.tier !== "anonymous" && state.tier !== "registered")) continue;
			let rooms = users.get(state.userId);
			if (!rooms) users.set(state.userId, rooms = new Set());
			for (const roomId of state.rooms ?? []) rooms.add(roomId);
			connected.push({ socket, state });
		}
		for (const { socket, state } of connected) {
			const told = new Set<string>();
			const shared = state.rooms ?? [];
			for (const [userId, rooms] of users) {
				if (userId !== state.userId && shared.some((roomId) => rooms.has(roomId))) told.add(userId);
			}
			for (const [userId] of state.owed ?? []) told.add(userId);
			for (const userId of told) this.deliverTo(socket, { method: "user", params: { new: { user_id: userId, status: "" } } });
		}
	}

	/** Forgets every announced status and pending change (`/toggle presence`). */
	private resetPresence(): void {
		this.deadlines.presence.clear();
		this.presenceAlarmDue = Number.POSITIVE_INFINITY;
		this.presenceDueAt = Number.POSITIVE_INFINITY;
		this.announcedAt.clear();
		this.departed.clear();
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			const state = connectionAttachment(socket);
			if (!state || (state.pres === undefined && state.owed === undefined)) continue;
			delete state.pres;
			delete state.owed;
			writeAttachment(socket, state);
		}
	}

	/**
	 * Connections the runtime already reports closing or closed whose close
	 * this object has not yet handled: handled now, so their users' status
	 * waits out the grace like any close rather than changing at once.
	 */
	private noteClosedSockets(): void {
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			if (openSocket(socket) || socket.readyState === 0) continue;
			const state = connectionAttachment(socket);
			if (!state || state.closing) continue;
			state.closing = true;
			writeAttachment(socket, state);
			this.connectionGone(state);
		}
	}

	/** A user's authenticated, open connections with their attachments. */
	private liveStatesOf(userId: string): Array<{ socket: WebSocketConnection; state: ConnectionAttachment }> {
		const states: Array<{ socket: WebSocketConnection; state: ConnectionAttachment }> = [];
		for (const socket of this.connectionsOf(userId)) {
			const state = connectionAttachment(socket);
			if (state) states.push({ socket, state });
		}
		return states;
	}

	/** What others see of a connected user (shownStatus), from their connections. */
	private shownConnected(states: ReadonlyArray<{ socket: WebSocketConnection; state: ConnectionAttachment }>, now: number): Status {
		return shownStatus({
			choice: states.find(({ state }) => state.choice !== undefined)?.state.choice ?? "online",
			connected: states.length > 0,
			attended: states.some(({ socket, state }) => this.attendedConnection(socket, state, now)),
		});
	}

	/** Writes a user's announced status onto each of their connections. */
	private writePresence(states: ReadonlyArray<{ socket: WebSocketConnection }>, pres: PresenceRecord): void {
		for (const { socket } of states) {
			const state = connectionAttachment(socket);
			if (!state) continue;
			state.pres = { ...pres };
			if (pres.h === undefined) delete state.pres.h;
			writeAttachment(socket, state);
		}
	}

	/** When a user's status was last announced, as far as this object knows. */
	private lastAnnounced(userId: string, pres?: PresenceRecord): number {
		return Math.max(this.announcedAt.get(userId) ?? 0, pres?.a ?? 0);
	}

	private noteAnnounced(userId: string, now: number): void {
		this.announcedAt.delete(userId);
		this.announcedAt.set(userId, now);
		if (this.announcedAt.size > RATE_LIMIT_KEYS) this.announcedAt.delete(this.announcedAt.keys().next().value!);
	}

	/**
	 * Runs status work one piece at a time: a delivery that fails closes its
	 * connection, whose own status work then waits for this to finish.
	 */
	private presenceWork(work: () => void): void {
		if (this.presenceBusy) {
			this.presenceQueue.push(work);
			return;
		}
		this.presenceBusy = true;
		try {
			work();
		} catch (error) {
			console.warn(JSON.stringify({ event: "presence_failed", reason: errorToProtocol(error).message }));
		} finally {
			this.presenceBusy = false;
		}
		const queued = this.presenceQueue.splice(0);
		for (const next of queued) this.presenceWork(next);
	}

	/**
	 * Re-derives one user's status after something that may have changed it,
	 * and announces it, or schedules it when due (see the section comment).
	 * `hold`: a connection closed, so the change waits `offlineGraceSeconds`.
	 * `closing`: that connection's attachment, which tells, when it was the
	 * last, what others were told and what they are owed now.
	 * `immediate`: announce now, whatever the coalescing (a `me` change).
	 * `seen`: the `seen` a change to `offline` carries, already settled and
	 * kept (changeChoice).
	 */
	private touchPresence(userId: string | undefined, now = nowMs(), options: { hold?: boolean; closing?: ConnectionAttachment; immediate?: boolean; seen?: number } = {}): void {
		if (!userId || !this.presenceMode()) return;
		if (!this.presenceBusy) this.noteClosedSockets();
		this.presenceWork(() => {
			const limits = this.config.limits;
			const coalesceMs = limits.statusCoalesceSeconds * 1_000;
			const graceMs = limits.offlineGraceSeconds * 1_000;
			const states = this.liveStatesOf(userId);
			if (states.length) {
				const shown = this.shownConnected(states, now);
				const pres = states.find(({ state }) => state.pres)?.state.pres;
				if (!pres) {
					// Nothing was announced for them on this object: start from now.
					this.writePresence(states, { s: shown, a: this.lastAnnounced(userId) });
					return;
				}
				if (shown === pres.s) {
					// Back to what others were told (a reconnect within the grace): nothing to send.
					if (pres.h !== undefined) this.writePresence(states, { s: pres.s, a: pres.a });
					return;
				}
				const hold = Math.max(pres.h ?? 0, options.hold ? now + graceMs : 0);
				// Coming back (showsMorePresent) goes out at once, past the minute and any grace.
				const due = options.immediate || showsMorePresent(pres.s, shown) ? now : Math.max(this.lastAnnounced(userId, pres) + coalesceMs, hold);
				if (due <= now) {
					this.announceStatus(userId, states, shown, now, options.seen);
					return;
				}
				if (hold > now && hold !== pres.h) this.writePresence(states, { ...pres, h: hold });
				this.armPresence(due, isGuestId(userId));
				return;
			}
			// Their last connection closed: whoever shares a room is owed the change.
			const closing = options.closing;
			if (!closing?.pres) return;
			// Another close of a departure already handled (departed): it owes nothing more.
			if (this.departed.has(userId) || this.owedChange(userId)) return;
			this.departed.delete(userId);
			this.departed.add(userId);
			if (this.departed.size > RATE_LIMIT_KEYS) this.departed.delete(this.departed.values().next().value!);
			const told = closing.pres.s;
			const status = shownStatus({ choice: closing.choice ?? "online", connected: false, attended: false });
			const due = options.immediate ? now : Math.max(this.lastAnnounced(userId, closing.pres) + coalesceMs, options.hold ? now + graceMs : 0);
			// A change to offline carries `seen`, settled now, as they leave: a
			// registered user's is written now, even if they come back within
			// the grace and nothing is announced, unless the one known (or,
			// failing that, the stored one) stands. One already shown offline
			// (invisible) changes nothing, so `seen` stays.
			const seen = status === "offline" && told !== "offline"
				? this.settleSeen(userId, closing.tier === "registered", this.seenWithFloor(closing.seen), now) : undefined;
			this.oweStatus(userId, closing.rooms ?? [], told, status, due, now, seen);
		});
	}

	/**
	 * Tells those who share one of `rooms` with a user who has no connection
	 * that their status is now `status`, once `due`: at once if due, else as
	 * an `owed` entry on each connection, sent when due (flushPresence) or
	 * dropped if the user comes back first (presenceSignedIn). A change to
	 * `offline` carries `seen`, the same to everyone.
	 */
	private oweStatus(userId: string, rooms: readonly string[], told: Status, status: Status, due: number, now: number, seen?: number): void {
		const shared = new Set(rooms);
		let owing = false;
		const toldNow: WebSocketConnection[] = [];
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			if (!openSocket(socket)) continue;
			const state = connectionAttachment(socket);
			if (!state || state.closing || state.userId === userId || (state.tier !== "anonymous" && state.tier !== "registered")) continue;
			if (!state.rooms?.some((id) => shared.has(id))) continue;
			const owed = (state.owed ?? []).filter(([id]) => id !== userId);
			if (told !== status) {
				if (due <= now || owed.length >= MAX_OWED) {
					toldNow.push(socket);
				} else {
					owed.push(seen !== undefined ? [userId, told, status, due, seen] : [userId, told, status, due]);
					owing = true;
				}
			}
			if (owed.length === (state.owed?.length ?? 0) && owed.every((entry, index) => entry === state.owed![index])) continue;
			if (owed.length) state.owed = owed;
			else delete state.owed;
			writeAttachment(socket, state);
		}
		// Sent after the attachments are written: a failed send closes its connection.
		for (const socket of toldNow) this.deliverTo(socket, { method: "user", params: { new: { user_id: userId, ...shownFields(status, seen) } } });
		if (told === status) return;
		if (owing) this.armPresence(due, isGuestId(userId));
		else this.noteAnnounced(userId, now);
	}

	/**
	 * Announces a connected user's status: `user` `new` to the connections of
	 * others who share a room with them. It differs from what they were told,
	 * so a change to `offline` (a chosen `invisible`) carries a `seen`:
	 * `settled`, when changeChoice settled and stored it with the choice,
	 * else settled now (settleSeen).
	 */
	private announceStatus(userId: string, states: ReadonlyArray<{ socket: WebSocketConnection; state: ConnectionAttachment }>, shown: Status, now: number, settled?: number): void {
		const rooms = [...new Set(states.flatMap(({ state }) => state.rooms ?? []))];
		this.writePresence(states, { s: shown, a: now });
		this.noteAnnounced(userId, now);
		const seen = shown !== "offline" ? undefined
			: settled ?? this.settleSeen(userId, states.some(({ state }) => state.tier === "registered"), this.seenWithFloor(keptSeen(states)), now);
		this.deliver({ method: "user", params: { new: { user_id: userId, ...shownFields(shown, seen) } } }, rooms, (state) => state.userId !== userId);
	}

	/**
	 * Settles the `seen` (§4.5.2) that a user's shown status changing to
	 * `offline` at `now` carries, from `known`, the one their connections
	 * (or the closing one) hold, read at sign-in, no earlier than the floor
	 * (seenWithFloor; seenFor): if no older than SEEN_WRITE_GRANULARITY_MS,
	 * that one, with no SQL; else, for a registered user, what the store
	 * settles (Store.settleSeen: the stored one if it stands, however stale
	 * the copy, else `now`, written), so listings carry it once they have no
	 * connection and it survives eviction. What it returns is what listings
	 * show, so the announcement and every later listing agree. If the store
	 * refuses (an exhausted budget; it is logged), `known` is carried
	 * instead, absent when none is: what is stored, since every `seen` this
	 * object settles is set on the user's connections and read again at
	 * sign-in, unless the copy is one an older deployment made (none, so
	 * none is carried). A guest's is `now` unless the one known stands,
	 * never stored: it lives and goes with its connections. Kept on the
	 * user's connections, if any.
	 */
	private settleSeen(userId: string, registered: boolean, known: number | undefined, now: number): number | undefined {
		const decided = seenFor(known, registered, now);
		let seen = decided.seen;
		if (decided.settle) {
			try {
				// Undefined for a user with no identity row (purged meanwhile), who is listed nowhere.
				seen = this.store.reads.settleSeen({ userId, at: now, now }) ?? now;
			} catch (error) {
				console.warn(JSON.stringify({ event: "seen_write_failed", reason: errorToProtocol(error).message }));
				return known;
			}
		}
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state || state.seen === seen) continue;
			state.seen = seen;
			writeAttachment(peer, state);
		}
		return seen;
	}

	/**
	 * Whether a connection still owes others a change of a user's status
	 * (`owed`), which survives eviction: so the user has not signed in since
	 * their last connection's close was handled (presenceSignedIn drops it).
	 */
	private owedChange(userId: string): boolean {
		return this.ctx.getWebSockets().some((ws) => connectionAttachment(ws as WebSocketConnection)?.owed?.some(([id]) => id === userId) === true);
	}

	/**
	 * The earliest `seen` (§4.5.2) a user shown `offline` carries: when
	 * presence was last turned on with `/toggle`, 0 for never. Turning it on
	 * changes every user's shown status from `""` (what presence off shows),
	 * so for each user shown `offline` since, that is when it last became
	 * `offline`, unless a later `seen` is recorded; a brief return while it
	 * was off, which settled nothing, is never shown as earlier. The same for
	 * every user, connected (`invisible`) or not, so it tells nothing of
	 * anyone's connections. One `_meta` row written per toggle, read with the
	 * toggle; code before it ignores the row.
	 */
	private seenFloor(): number {
		this.presenceMode();
		return this.presenceSince;
	}

	/** A `seen` as shown: no earlier than the floor (seenFloor), which stands in for none. */
	private seenWithFloor(seen: number | undefined): number | undefined {
		const floor = this.seenFloor();
		return floor > 0 && (seen === undefined || seen < floor) ? floor : seen;
	}

	/**
	 * Notes that status work is due at `due`, and asks the alarm for it,
	 * rounded up to the next boundary of `presenceAlarmSeconds`, or of the
	 * coarser `guestPresenceAlarmSeconds` for a guest's change, since anyone
	 * can open a guest connection. An alarm, not a timer: a timer kept the
	 * object awake (and billed) until it fired, while the object hibernates
	 * until an alarm wakes it, which costs metered maintenance writes when it
	 * moves the alarm earlier (Store.scheduleAlarm). Rounding lets changes due
	 * in the same window share one wake, and bounds the wakes a day; the
	 * guests' rounding is a multiple of the users', so it adds no boundaries.
	 */
	private armPresence(due: number, guest = false): void {
		if (!Number.isFinite(due)) return;
		this.presenceDueAt = Math.min(this.presenceDueAt, due);
		this.askPresenceAlarm(this.presenceAlarmTime(due, guest));
	}

	/** When the alarm should announce a change due at `due`: rounded up by tier (armPresence). */
	private presenceAlarmTime(due: number, guest: boolean): number {
		if (!Number.isFinite(due)) return due;
		const limits = this.config.limits;
		const round = (guest ? limits.guestPresenceAlarmSeconds : limits.presenceAlarmSeconds) * 1_000;
		return Math.ceil(due / round) * round;
	}

	/**
	 * Asks the alarm for `at`, an already rounded time, unless it is already
	 * asked for sooner; only while a signed-in connection is open to be told,
	 * otherwise the next event sweeps (sweepPresence).
	 */
	private askPresenceAlarm(at: number): void {
		if (!Number.isFinite(at)) return;
		this.presenceAlarmDue = Math.min(this.presenceAlarmDue, at);
		if (!this.deadlines.presence.isSooner(at) || !this.anySignedIn()) return;
		this.deadlines.presence.soonest(at);
		// The alarm handler sets the next alarm itself once it is done.
		if (!this.inAlarm) void this.rescheduleAlarm();
	}

	/**
	 * Sweeps for status work at the start of an event: after a wake (what
	 * was due was lost with the instance), when the alarm is overdue, or once
	 * every half `statusCoalesceSeconds`, for changes nothing announces (a
	 * mute running out, a peer gone stale).
	 */
	private sweepPresence(now = nowMs(), live?: WebSocket): void {
		if (this.presenceSweptAt !== 0 && now < this.presenceDueAt && now - this.presenceSweptAt < this.config.limits.statusCoalesceSeconds * 500) return;
		this.flushPresence(now, live);
	}

	/** Whether any open connection is signed in, and so may be told of changes. */
	private anySignedIn(): boolean {
		return this.ctx.getWebSockets().some((ws) => {
			if (!openSocket(ws)) return false;
			const state = connectionAttachment(ws as WebSocketConnection);
			return !!state && !state.closing && (state.tier === "anonymous" || state.tier === "registered");
		});
	}

	/**
	 * Does every piece of status work that is due, then asks the alarm for
	 * the next one. Mutes that ran out (§4.5), presence on or off: an
	 * unscoped one, from attachments, is sent as `status` `mute: false` to
	 * each of the user's connections; room mutes, once the attachments say
	 * one ran out, are read and deleted (Store.expireRoomMutes), each sent the
	 * same way with its `room_id`. With presence on, every status change that
	 * is due, from attachments alone (no SQL): each connected user whose
	 * status differs from what was announced and whose wait is over, and each
	 * `owed` entry that is due.
	 */
	flushPresence(now = nowMs(), live?: WebSocket): void {
		this.presenceSweptAt = now;
		this.deadlines.presence.clear();
		this.presenceAlarmDue = Number.POSITIVE_INFINITY;
		this.presenceDueAt = Number.POSITIVE_INFINITY;
		if (!this.config.push) return;
		const mode = this.presenceMode();
		// A vanished or closed peer's close starts its own grace (connectionGone).
		this.closeStale(now, live);
		this.noteClosedSockets();
		this.presenceWork(() => {
			const coalesceMs = this.config.limits.statusCoalesceSeconds * 1_000;
			const users = new Map<string, Array<{ socket: WebSocketConnection; state: ConnectionAttachment }>>();
			const holders: Array<{ socket: WebSocketConnection; state: ConnectionAttachment }> = [];
			for (const ws of this.ctx.getWebSockets()) {
				const socket = ws as WebSocketConnection;
				if (!openSocket(socket)) continue;
				const state = connectionAttachment(socket);
				if (!state || state.closing || !state.userId || (state.tier !== "anonymous" && state.tier !== "registered")) continue;
				let list = users.get(state.userId);
				if (!list) users.set(state.userId, list = []);
				list.push({ socket, state });
				if (state.owed?.length) holders.push({ socket, state });
			}
			// The next change for an event to sweep, and the alarm time it asks for (rounded by tier).
			let next = Number.POSITIVE_INFINITY;
			let nextAlarm = Number.POSITIVE_INFINITY;
			const wait = (userId: string, due: number) => {
				next = Math.min(next, due);
				nextAlarm = Math.min(nextAlarm, this.presenceAlarmTime(due, isGuestId(userId)));
			};
			for (const [userId, states] of users) {
				wait(userId, this.expireMutes(userId, states, now));
				if (!mode) continue;
				const shown = this.shownConnected(states, now);
				const pres = states.find(({ state }) => state.pres)?.state.pres;
				if (!pres) {
					this.writePresence(states, { s: shown, a: this.lastAnnounced(userId) });
					continue;
				}
				if (shown === pres.s) {
					if (pres.h !== undefined) this.writePresence(states, { s: pres.s, a: pres.a });
					continue;
				}
				const due = showsMorePresent(pres.s, shown) ? now : Math.max(this.lastAnnounced(userId, pres) + coalesceMs, pres.h ?? 0);
				if (due <= now) this.announceStatus(userId, states, shown, now);
				else wait(userId, due);
			}
			for (const { socket } of mode ? holders : []) {
				const state = connectionAttachment(socket);
				if (!state?.owed?.length) continue;
				const owed: OwedStatus[] = [];
				for (const entry of state.owed) {
					const [userId, told, status, due, seen] = entry;
					// Back before it was due: their connection carries on from what was told.
					if (users.has(userId)) continue;
					if (due > now) {
						owed.push(entry);
						wait(userId, due);
						continue;
					}
					if (told !== status) this.deliverTo(socket, { method: "user", params: { new: { user_id: userId, ...shownFields(status, seen) } } });
					this.noteAnnounced(userId, now);
				}
				const latest = connectionAttachment(socket);
				if (!latest || latest.closing) continue;
				if (owed.length) latest.owed = owed;
				else delete latest.owed;
				writeAttachment(socket, latest);
			}
			// A mute that runs out within the minute is told on time; a later one when an event sweeps.
			if (Number.isFinite(next)) this.presenceDueAt = Math.min(this.presenceDueAt, next);
			this.askPresenceAlarm(nextAlarm);
		});
	}

	/**
	 * Tells a connected registered user's connections of their mutes that ran
	 * out by `now` (see flushPresence), and returns when the next one runs out
	 * if that is within MAX_STATUS_DELAY_SECONDS, else infinity. The unscoped
	 * mute needs no SQL; room mutes are read only once one ran out. A failed
	 * read is logged and tried again at the next sweep.
	 */
	private expireMutes(userId: string, states: ReadonlyArray<{ socket: WebSocketConnection; state: ConnectionAttachment }>, now: number): number {
		if (!states.some(({ state }) => state.tier === "registered")) return Number.POSITIVE_INFINITY;
		const soon = now + MAX_STATUS_DELAY_SECONDS * 1_000;
		let next = Number.POSITIVE_INFINITY;
		const frames: Array<Record<string, unknown>> = [];
		const until = Math.min(...states.map(({ state }) => state.muteUntil ?? Number.POSITIVE_INFINITY));
		if (until <= now) {
			frames.push(statusFrame(null, false));
			this.cacheStatusState(userId, (state) => { delete state.muteUntil; });
		} else if (until <= soon) next = until;
		const roomNext = Math.min(...states.map(({ state }) => state.roomMuteNext ?? Number.POSITIVE_INFINITY));
		if (roomNext <= now) {
			try {
				const expired = this.store.reads.expireRoomMutes(userId, now);
				for (const roomId of expired.expired) frames.push(statusFrame(roomId, false));
				this.cacheStatusState(userId, (state) => {
					if (expired.next !== undefined) state.roomMuteNext = expired.next;
					else delete state.roomMuteNext;
				});
				if (expired.next !== undefined && expired.next <= soon) next = Math.min(next, expired.next);
			} catch (error) {
				console.warn(JSON.stringify({ event: "room_mute_expiry_failed", reason: errorToProtocol(error).message }));
			}
		} else if (roomNext <= soon) next = Math.min(next, roomNext);
		if (frames.length) for (const peer of this.connectionsOf(userId)) for (const frame of frames) this.deliverTo(peer, frame);
		return next;
	}

	/**
	 * A connection that just signed in (after its auth result): it carries on
	 * from what others were last told of its user, from their other
	 * connections, or from what those owed a change were told, or else from
	 * what a listing showed them without a connection; then any change is
	 * announced (touchPresence).
	 */
	private presenceSignedIn(socket: WebSocketConnection): void {
		const state = connectionAttachment(socket);
		if (!this.presenceMode() || !state?.userId || (state.tier !== "anonymous" && state.tier !== "registered")) return;
		const userId = state.userId;
		const now = nowMs();
		// Back: their next last close is a departure of its own.
		this.departed.delete(userId);
		this.presenceWork(() => {
			const others = this.liveStatesOf(userId).filter((entry) => entry.socket !== socket);
			let pres = others.find((entry) => entry.state.pres)?.state.pres;
			if (!pres) {
				let told: Status | undefined;
				for (const ws of this.ctx.getWebSockets()) {
					const holder = connectionAttachment(ws as WebSocketConnection);
					const entry = holder?.owed?.find(([id]) => id === userId);
					if (!holder || !entry) continue;
					told ??= entry[1];
					holder.owed = holder.owed!.filter(([id]) => id !== userId);
					if (!holder.owed.length) delete holder.owed;
					writeAttachment(ws as WebSocketConnection, holder);
				}
				const listed = state.tier === "registered" ? shownStatus({ choice: state.choice ?? "online", connected: false, attended: false }) : "offline";
				pres = { s: told ?? listed, a: this.lastAnnounced(userId) };
			}
			const latest = connectionAttachment(socket);
			if (!latest) return;
			latest.pres = { ...pres };
			writeAttachment(socket, latest);
		});
		this.touchPresence(userId, now);
		// A change waiting from before now has a connection to tell.
		this.askPresenceAlarm(this.presenceAlarmDue);
	}

	/**
	 * A connection stopped counting as its user's (it is closing): their
	 * status may change, once `offlineGraceSeconds` pass without them back.
	 */
	private connectionGone(attachment: ConnectionAttachment | null): void {
		// ext:remote hook: an owner's connection closed.
		if (attachment?.ownerLink !== undefined) this.remote?.ownerClosed(attachment.connId);
		if (!attachment?.userId || (attachment.tier !== "anonymous" && attachment.tier !== "registered")) return;
		// A guest in the lobby leaves it with its connection, logged for the lobby's members.
		if (attachment.tier === "anonymous") void this.guestLobbyGone(attachment);
		if (attachment.reads) this.flushReads(attachment, nowMs());
		this.touchPresence(attachment.userId, nowMs(), { hold: true, closing: attachment });
	}

	/**
	 * The status every connected user and every user owed a change is shown
	 * with in a snapshot (a listing, `room_update` `joined`): what others
	 * were last told, so the changes still to come apply to it; and each
	 * connected user's `seen`, from their connections.
	 */
	private presenceSnapshot(now: number): { shown: Map<string, Status>; owed: Map<string, OwedStatus>; rooms: Map<string, Set<string>>; seen: Map<string, number> } {
		const shown = new Map<string, Status>();
		const seen = new Map<string, number>();
		const owed = new Map<string, OwedStatus>();
		const rooms = new Map<string, Set<string>>();
		const users = new Map<string, Array<{ socket: WebSocketConnection; state: ConnectionAttachment }>>();
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			if (!openSocket(socket)) continue;
			const state = connectionAttachment(socket);
			if (!state || state.closing || !state.userId || (state.tier !== "anonymous" && state.tier !== "registered")) continue;
			for (const entry of state.owed ?? []) if (!owed.has(entry[0])) owed.set(entry[0], entry);
			let list = users.get(state.userId);
			if (!list) users.set(state.userId, list = []);
			list.push({ socket, state });
		}
		for (const [userId, states] of users) {
			shown.set(userId, states.find(({ state }) => state.pres)?.state.pres?.s ?? this.shownConnected(states, now));
			rooms.set(userId, new Set(states.flatMap(({ state }) => state.rooms ?? [])));
			const kept = this.seenWithFloor(keptSeen(states));
			if (kept !== undefined) seen.set(userId, kept);
			owed.delete(userId);
		}
		return { shown, owed, rooms, seen };
	}

	/**
	 * After a sign-in's `auth` result (§4.5): sends the connection, as
	 * `user` `new`, the status of each other connected user who shares a
	 * room with it, as others were last told it (presenceSnapshot), so a
	 * change still waiting on the coalescing minute is not told early.
	 * Users shown `offline` (invisible, or just made visible and not yet
	 * announced) or `""` (none) are left out, as §4.5 has it and as users
	 * without a connection are, so the frames never tell that a user who
	 * hides it is connected; listings carry their status. Attachments only,
	 * no SQL.
	 */
	private sendShownStatus(socket: WebSocketConnection): void {
		if (!this.presenceMode()) return;
		const state = connectionAttachment(socket);
		if (!state?.rooms?.length || state.closing || (state.tier !== "anonymous" && state.tier !== "registered")) return;
		const own = state.rooms;
		const { shown, rooms } = this.presenceSnapshot(nowMs());
		for (const [userId, status] of shown) {
			if (userId === state.userId || status === "offline" || status === "") continue;
			const theirs = rooms.get(userId);
			if (!theirs || !own.some((roomId) => theirs.has(roomId))) continue;
			this.deliverTo(socket, { method: "user", params: { new: { user_id: userId, status } } });
		}
	}

	/**
	 * Tells a room's members the status of a connected user who just joined
	 * it, which a membership record (a recorded object) does not carry: they
	 * may share no other room with them. No SQL.
	 */
	private announceJoiner(userId: string, roomId: string): void {
		if (!this.presenceMode()) return;
		const snapshot = this.presenceSnapshot(nowMs());
		const status = snapshot.shown.get(userId);
		if (status === undefined) return;
		this.deliver({ method: "user", params: { new: { user_id: userId, ...shownFields(status, snapshot.seen.get(userId)) } } }, [roomId], (state) => state.userId !== userId);
	}

	/**
	 * In lobby mode, after a user the lobby holds (a guest, welcomed or not,
	 * or a waiting account) comes into `rooms`, those of them in the lobby or
	 * its threads: their other members get `user` `new` with its current
	 * object (§3.3.3), whose display roles the membership, a recorded object,
	 * does not carry (§3.3.1), so they see at once who it is. From its
	 * connection, else `user` (an account made with no connection), else for
	 * an account with none connected its stored one (one read); nothing for
	 * a member, nor outside lobby mode.
	 */
	private announceNewcomer(userId: string, rooms: readonly string[], user?: PublicUser): void {
		if (!this.lobby()) return;
		const shared = rooms.filter((roomId) => this.inLobby(roomId));
		if (!shared.length) return;
		let shown = user;
		if (!shown) {
			const state = this.connectionsOf(userId).map((peer) => connectionAttachment(peer)).find((candidate) => !!candidate);
			if (state) shown = this.restricted(state) ? this.current(state) ?? undefined : undefined;
			else if (!isGuestId(userId)) shown = this.userOf(userId, "current")?.user;
		}
		if (!shown?.roles?.some((role) => COMPUTED_ROLES.includes(role))) return;
		this.deliver({ method: "user", params: { new: shown } }, shared, (state) => state.userId !== userId);
	}

	/**
	 * Adds each listed user's `status` (§4.5) to a snapshot's current user
	 * objects, which §4.5 has every listing carry, `offline` and `""`
	 * included: as presenceSnapshot shows them, else from the status they
	 * chose (`stored`, read with the listing) as a user without a
	 * connection, else `offline`. Each shown `offline` carries `seen`
	 * (§4.5.2) where one is recorded: a connected user's from their
	 * connections, else the one read with the listing. A `lister` is made owed the changes still
	 * due for the users without a connection it was shown, so what it was
	 * shown does not go stale. With presence off (capability `status` is
	 * still advertised) every user is `""`, none, as /toggle presence off
	 * told connected clients (clearShownStatus): a listing then shows no
	 * one's status, and replaces any a client kept. Without push there is
	 * no capability `status`, and no `status`.
	 */
	private withStatus<T extends PublicUser>(users: T[], stored: ReadonlyMap<string, StoredStatus>, lister?: WebSocketConnection): T[] {
		if (!this.config.push) return users;
		if (!this.presenceMode()) return users.map((user) => ({ ...user, status: "" as Status }));
		const now = nowMs();
		const { shown, owed, seen } = this.presenceSnapshot(now);
		const owing: OwedStatus[] = [];
		const out = users.map((user) => {
			const pending = owed.get(user.user_id);
			if (pending) owing.push(pending);
			const kept = stored.get(user.user_id);
			const status = shown.get(user.user_id) ?? pending?.[1] ?? shownStatus({ choice: kept?.choice ?? "online", connected: false, attended: false });
			return { ...user, ...shownFields(status, seen.get(user.user_id) ?? this.seenWithFloor(kept?.seen)) };
		});
		if (lister && owing.length) {
			const state = connectionAttachment(lister);
			if (state && !state.closing) {
				const held = new Map((state.owed ?? []).map((entry) => [entry[0], entry]));
				for (const entry of owing) if (!held.has(entry[0]) && held.size < MAX_OWED) held.set(entry[0], [...entry] as OwedStatus);
				if (held.size !== (state.owed?.length ?? 0)) {
					state.owed = [...held.values()];
					writeAttachment(lister, state);
				}
			}
		}
		return out;
	}

	/**
	 * `push_register` (§4.9.1): kind `webhook` goes to handleWebhookRegister
	 * where webhooks are on; this handles kind `webpush` (§4.9.3), and any
	 * other kind is `invalid_params`. For `webpush`: `{kind: "webpush", url,
	 * subscription_keys: {p256dh, auth}, push_id?, triggers?}`, the
	 * browser's `PushSubscription.toJSON()` endpoint and `keys`, with `kind`
	 * added (`expirationTime` is ignored). `push_id`, 1 to 64 letters,
	 * digits, `_` or `-`, goes unchanged into every push to this registration.
	 * `triggers` lists what it pushes for (§4.9.2): at most
	 * MAX_TRIGGER_ENTRIES strings of at most 64 characters; triggers this
	 * server does not implement are ignored, and so is `joined` for a user
	 * without one of JOINED_WAKE_ROLES (the store drops it); a list left
	 * with no trigger, `[]` included, is `invalid_params`, and without one
	 * the registration pushes for `mentions` and `replies`. At most
	 * `registersPerUserMinute` a user, across their connections; past that,
	 * `retry_after`. Registered users only; a guest's identity lasts one
	 * connection, so there is no one to push to. The endpoint must be a
	 * public `https` URL (pushEndpointError), `p256dh` an uncompressed P-256
	 * point and `auth` 16 bytes, both base64url. A user registering a `url`
	 * again replaces their own registration of it, keeping its state
	 * (Store.registerPushSubscription). The result is its `state`, `on` or
	 * `failing` with a `reason` (§4.9.1: see deliverPushes).
	 */
	private async handlePushRegister(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		if (!identityOf(attachment)) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		if (attachment.tier !== "registered") throw { name: "denied", message: "Sign in to receive push notifications" } satisfies ProtocolError;
		const now = nowMs();
		// Counted before validation, so refused registrations count too.
		if (!this.pushRegisters.take(attachment.userId!, now)) {
			throw { name: "retry_after", message: "Push registrations limited", data: { retry_after: this.pushRegisters.retry(attachment.userId!, now) ?? 1 } } satisfies ProtocolError;
		}
		const kind = requiredString(request.params, "kind");
		const webhooks = this.store.webhooks;
		if (kind === "webhook" && webhooks && this.webhookSigning) return this.handleWebhookRegister(webhooks, socket, attachment, request);
		const push = this.store.push;
		if (kind !== "webpush" || !push) {
			const offered = [...(push ? ["webpush"] : []), ...(webhooks ? ["webhook"] : [])].join(" and ");
			throw { name: "invalid_params", message: `Unknown push kind; this server offers ${offered}` } satisfies ProtocolError;
		}
		const params = request.params;
		const sent = requiredString(params, "url");
		const wake = triggersParam(params);
		// `triggers` that select none this server supports for the kind are refused (§4.9.2):
		// `joined` counts only for a user who may push for it, as the store checks again.
		if (wake !== undefined && (wake & ~(this.wakesJoined(attachment) ? 0 : WAKE_SCOPES.joined)) === 0) {
			throw { name: "invalid_params", message: "triggers does not select a trigger that this server supports for webpush" } satisfies ProtocolError;
		}
		// ext:push_filters: this server applies no filter to web push, so a registration that names one fails.
		pushFiltersParam(params, "webpush");
		const pushId = optionalString(params, "push_id");
		if (pushId !== undefined && !PUSH_ID_PATTERN.test(pushId)) throw { name: "invalid_params", message: "push_id must be 1 to 64 letters, digits, _ or -" } satisfies ProtocolError;
		// A url past the size limit is too_large (§1.1); other endpoint problems are invalid_params.
		if (utf8Bytes(sent) > MAX_PUSH_URL_BYTES) throw { name: "too_large", message: `url is at most ${MAX_PUSH_URL_BYTES} bytes` } satisfies ProtocolError;
		const problem = pushEndpointError(sent, this.config.pushHosts);
		if (problem) throw { name: "invalid_params", message: problem } satisfies ProtocolError;
		// Stored as the URL parser spells it, so one endpoint has one key.
		const url = new URL(sent).href;
		if (utf8Bytes(url) > MAX_PUSH_URL_BYTES) throw { name: "too_large", message: `url is at most ${MAX_PUSH_URL_BYTES} bytes` } satisfies ProtocolError;
		// `subscription_keys` (§4.9.3).
		const keys = objectParam(params, "subscription_keys");
		if (!keys) throw { name: "invalid_params", message: "subscription_keys is required" } satisfies ProtocolError;
		const key = (name: string): Uint8Array | null => typeof keys[name] === "string" && keys[name].length <= 256 ? base64UrlDecode(keys[name]) : null;
		const p256dh = key("p256dh");
		if (!p256dh || !await validP256PublicKey(p256dh)) {
			throw { name: "invalid_params", message: `subscription_keys.p256dh must be an uncompressed P-256 public key in base64url` } satisfies ProtocolError;
		}
		const auth = key("auth");
		if (auth?.byteLength !== AUTH_SECRET_BYTES) throw { name: "invalid_params", message: `subscription_keys.auth must be ${AUTH_SECRET_BYTES} bytes in base64url` } satisfies ProtocolError;
		// The key check awaited: register for the connection as it is now (a /rename may have moved it).
		const current = connectionAttachment(socket);
		if (!current || current.closing || current.tier !== "registered" || !current.userId) return;
		const state = push.register({ userId: current.userId, url, p256dh: base64UrlEncode(p256dh), auth: base64UrlEncode(auth), ...(pushId !== undefined ? { pushId } : {}), ...(wake !== undefined ? { wake } : {}), now: nowMs() });
		// They hold one with `unread` now: no longer marked as holding none (noteUnreadChange).
		if (wake !== undefined && wake & WAKE_SCOPES.unread) {
			const { none: _none, ...mark } = this.unreadMark(current.userId);
			this.setUnreadMark(current.userId, mark);
		}
		// One registration a user and url (§4.9.1): a webhook of the same url gives way (no SQL when there is none).
		if (this.store.webhooks?.remove({ userId: current.userId, url, now: nowMs() })) this.webhookRemoved(current.userId);
		this.reply(socket, request, state);
	}

	/**
	 * `push_unregister` (§4.9.1): with `url`, removes the user's own
	 * registration of it, whatever `kind` says; an unknown one is already
	 * gone, as is one too long to have been registered, which is answered
	 * without SQL. Without `url`, `kind` removes all of the user's
	 * registrations of that kind (removePushRegistrationsOfKind); a kind
	 * this server does not offer has none, so nothing goes. Neither is
	 * `invalid_params`, so a forgotten `url` never removes everything.
	 */
	private handlePushUnregister(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): void {
		if (!identityOf(attachment)) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		if (attachment.tier !== "registered") throw { name: "denied", message: "Sign in to receive push notifications" } satisfies ProtocolError;
		if (request.params.url === undefined) {
			if (request.params.kind === undefined) throw { name: "invalid_params", message: "push_unregister needs url, or kind to remove all of that kind" } satisfies ProtocolError;
			this.removePushRegistrationsOfKind(attachment.userId!, requiredString(request.params, "kind"));
			this.reply(socket, request, {});
			return;
		}
		const sent = requiredString(request.params, "url");
		// A url longer than registration takes was never registered: unregistering an unknown url succeeds (§4.9).
		if (utf8Bytes(sent) > MAX_PUSH_URL_BYTES) {
			this.reply(socket, request, {});
			return;
		}
		// As registration stores it; an unparsable url was never registered.
		let url = sent;
		try { url = new URL(sent).href; } catch { /* removes nothing */ }
		this.removePushRegistrations(attachment.userId!, url);
		this.reply(socket, request, {});
	}

	/** Removes a user's registration of `url`, of either kind: the protocol keys both by user and url (§4.9.1). */
	private removePushRegistrations(userId: string, url: string): void {
		this.store.push?.remove({ userId, url, now: nowMs() });
		if (this.store.webhooks?.remove({ userId, url, now: nowMs() })) this.webhookRemoved(userId);
	}

	/**
	 * `push_unregister` with `kind` and no `url` (§4.9.1): removes all of the
	 * user's registrations of that kind. `webpush`: one delete of the user's
	 * range (Push.clearSubscriptions). `webhook`: each of theirs, read from
	 * memory (no SQL when they hold none), as removing one does: their calls
	 * waiting in memory are dropped, a verification still being tried stops
	 * at its next check (it finds the registration gone), and connections
	 * signed in with a call's token are closed (webhookRemoved). Any other
	 * kind removes nothing.
	 */
	private removePushRegistrationsOfKind(userId: string, kind: string): void {
		const now = nowMs();
		if (kind === "webpush" && this.store.push) {
			this.store.push.clearSubscriptions(userId, now);
			this.setUnreadMark(userId, { ...this.unreadMark(userId), none: true });
			return;
		}
		const webhooks = this.store.webhooks;
		if (kind !== "webhook" || !webhooks) return;
		let removed = false;
		for (const hook of webhooks.of(userId, now)) removed = webhooks.forget({ userId, endpointId: hook.endpointId, now }) || removed;
		if (removed) this.webhookRemoved(userId);
	}

	// Push kind `webhook` (§4.9.4). A bot registers a public https URL with
	// `push_register`; the server verifies it with Standard Webhooks' endpoint
	// verification, then POSTs it one signed `webhook` call for the new
	// messages that match its scopes, whatever connections the bot has open,
	// with a short-lived token, and runs the request frames its 2xx answer
	// holds. Registrations are matched from memory (Webhooks.all), so a
	// message that calls no webhook reads no row for it.

	/**
	 * `push_register` kind `webhook`: `{kind: "webhook", url, triggers?, mode?, ext?}`
	 * from a bot (webhookAccount: an owner's bot, or a registered user with
	 * the role `bot`); anyone else's is `denied`. The url is any public https
	 * host (webhookEndpointError); `triggers`
	 * defaults to `mentions`, `replies` and `private`, and a list with none
	 * of WEBHOOK_TRIGGERS is `invalid_params`; `mode` is `full` (the
	 * default) or `thin`; `ext.push_filters` holds the filters
	 * (pushFiltersParam), which registering again replaces. The result is `{endpoint_id, state, reason?}`
	 * (webhookResult); a `url` registered again keeps its `endpoint_id` and
	 * its state. A new registration, or one still `verifying` or `failing`,
	 * is verified after the result (verifyWebhook), which carries what the
	 * answer needs; one `failing` stays so until the verification passes,
	 * and one paused by its bot's owner stays `paused`. A call waiting to be
	 * retried is retried at once (retryWebhookNow): the bot is back.
	 */
	private async handleWebhookRegister(webhooks: Webhooks, socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		if (!webhookAccount(attachment.userId!, attachment.tier, attachment.roles ?? [])) {
			throw { name: "denied", message: "Only bots may register a webhook here" } satisfies ProtocolError;
		}
		const server = attachment.endpoint ?? `wss://${this.config.serverHost}/`;
		const { hook, verify } = this.registerWebhook(webhooks, attachment.userId!, request.params, server, attachment.roles ?? []);
		this.reply(socket, request, webhookResult(hook));
		this.startWebhook(hook, verify);
	}

	/**
	 * Registers a webhook for `userId`, a bot, from `push_register`'s params
	 * (handleWebhookRegister) or `/webhook add` (webhookCommand): checks
	 * `url`, `triggers` and `mode` as handleWebhookRegister says, stores it,
	 * and removes the user's web push registration of the same url. Throws
	 * the ProtocolError of a bad param. Call startWebhook once the result
	 * that carries its `endpoint_id` is sent.
	 */
	private registerWebhook(webhooks: Webhooks, userId: string, params: Record<string, unknown>, server: string, roles: readonly string[]): { hook: WebhookRecord; verify: boolean } {
		const sent = requiredString(params, "url");
		const requested = triggersParam(params, WEBHOOK_ONLY_TRIGGERS);
		// `unread` is web push's (§4.9.2): ignored here, as triggers the kind does not offer are.
		const triggers = requested !== undefined ? requested & WEBHOOK_TRIGGER_MASK : DEFAULT_WEBHOOK_TRIGGERS;
		if (triggers === 0) throw { name: "invalid_params", message: "triggers does not select a trigger that this server supports for webhooks" } satisfies ProtocolError;
		const filters = pushFiltersParam(params, "webhook");
		// Filters apply only with their trigger (ext:push_filters): one the registration lacks is refused.
		if (filters?.reactions && !(triggers & REACTIONS_TRIGGER)) {
			throw { name: "invalid_params", message: "ext.push_filters.reactions needs the trigger reactions in triggers" } satisfies ProtocolError;
		}
		// Server policy (ext:push_filters): every reaction in every public room is for bots only.
		if (filters?.reactions?.all_public_rooms && !roles.includes("bot")) {
			throw { name: "denied", message: "ext.push_filters.reactions.all_public_rooms is for accounts with the role bot only" } satisfies ProtocolError;
		}
		// Server policy too: only with `emojis` or `emojis_on_mine`, so every public reaction does not spend the server's calls.
		if (filters?.reactions?.all_public_rooms && !filters.reactions.emojis?.length && !filters.reactions.emojis_on_mine?.length) {
			throw { name: "denied", message: "ext.push_filters.reactions.all_public_rooms is allowed here only with ext.push_filters.reactions.emojis or emojis_on_mine" } satisfies ProtocolError;
		}
		const mode = optionalString(params, "mode") ?? "full";
		if (!WEBHOOK_MODES.includes(mode as WebhookMode)) throw { name: "invalid_params", message: `mode must be one of ${WEBHOOK_MODES.join(", ")}` } satisfies ProtocolError;
		if (utf8Bytes(sent) > MAX_PUSH_URL_BYTES) throw { name: "too_large", message: `url is at most ${MAX_PUSH_URL_BYTES} bytes` } satisfies ProtocolError;
		const problem = webhookEndpointError(sent, this.config.webhookDevUrls);
		if (problem) throw { name: "invalid_params", message: problem } satisfies ProtocolError;
		const url = new URL(sent).href;
		if (utf8Bytes(url) > MAX_PUSH_URL_BYTES) throw { name: "too_large", message: `url is at most ${MAX_PUSH_URL_BYTES} bytes` } satisfies ProtocolError;
		const registered = webhooks.register({ userId, url, server, triggers, mode: mode as WebhookMode, endpointId: newWebhookId("wh_"), ...(filters ? { filters } : {}), now: nowMs() });
		// One registration a user and url (§4.9.1): a web push one of the same url gives way.
		this.store.push?.remove({ userId, url, now: nowMs() });
		return registered;
	}

	/**
	 * After a registration's result, which carries the endpoint_id the answer
	 * needs (§4.9.4): verifies it if registerWebhook said to, and retries at
	 * once a call that waits for a retry (retryWebhookNow).
	 */
	private startWebhook(hook: WebhookRecord, verify: boolean): void {
		if (verify) this.ctx.waitUntil(this.verifyWebhook(hook));
		this.retryWebhookNow(hook.endpointId);
		// After its own verification has started, so this one is not started twice.
		this.resumeWebhookVerifications();
	}

	/**
	 * Restarts, once an instance, the verification of each webhook still
	 * `verifying` that no verification here is deciding: one a lost
	 * instance was running (verifications run under waitUntil, so a deploy,
	 * reset or eviction ends them), which would otherwise stay `verifying`,
	 * never called. Runs where the registrations are first read anyway (a
	 * message that may call a webhook, a registration, `/webhook`), so it
	 * costs no read of its own. A verification running here is left alone,
	 * so two never run for one url; a newer one still replaces an older one
	 * (§4.9.4). Never throws.
	 */
	private resumeWebhookVerifications(): void {
		if (this.webhookVerificationsResumed || !this.webhookSigning) return;
		const webhooks = this.store.webhooks;
		if (!webhooks) return;
		let stuck: WebhookRecord[];
		try {
			stuck = webhooks.all().filter((hook) => hook.state === "verifying" && !this.webhookVerifications.has(hook.endpointId));
		} catch {
			return;
		}
		this.webhookVerificationsResumed = true;
		for (const hook of stuck) this.ctx.waitUntil(this.verifyWebhook(hook));
	}

	/**
	 * After one of a bot's webhooks is removed (push_unregister, a 410, a web
	 * push registration of its url): drops its calls in memory
	 * (pruneWebhookQueues), and closes the bot's connections signed in with a
	 * call's token if no webhook of its own is left called (closeWebhookTokens).
	 */
	private webhookRemoved(userId: string): void {
		this.pruneWebhookQueues();
		this.closeWebhookTokens(userId, "Webhook removed");
	}

	/**
	 * Closes a bot's connections signed in with a webhook call's token
	 * (1008, `reason`) once none of its webhooks is called (webhookCallable),
	 * the rule a token signs in by (handleWebhookToken): removed, paused,
	 * stopped after its calls failed, or being verified again. From memory
	 * (Webhooks.all, read again after the change that led here).
	 */
	private closeWebhookTokens(userId: string, reason: string): void {
		try {
			if (this.store.webhooks?.of(userId).some(webhookCallable)) return;
		} catch {
			return;
		}
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (state?.webhookUntil !== undefined) this.closePolicy(peer, state, 1008, reason);
		}
	}

	/**
	 * Drops the calls in memory (webhookQueues) of each webhook that is no
	 * longer registered: removed (push_unregister, a 410, `/webhook remove`,
	 * a web push registration of its url, /purge), so its endpoint_id is
	 * never called again. A call being made stops at its own check. No SQL
	 * where the registrations are in memory.
	 */
	private pruneWebhookQueues(): void {
		if (!this.webhookQueues.size) return;
		let held: Set<string>;
		try {
			held = new Set((this.store.webhooks?.all() ?? []).map((hook) => hook.endpointId));
		} catch {
			return;
		}
		for (const endpointId of this.webhookQueues.keys()) if (!held.has(endpointId)) this.webhookQueues.delete(endpointId);
	}

	/**
	 * Waits `ms` within a webhook's delivery (kept alive by waitUntil), as
	 * Retry-After or the retry schedule asks; a call's wait (`endpointId`)
	 * ends early when retryWebhookNow says the bot is back.
	 */
	private webhookWait(ms: number, endpointId?: string): Promise<void> {
		return new Promise((resolve) => {
			let waiting: Set<() => void> | undefined;
			const done = () => {
				clearTimeout(timer);
				waiting?.delete(done);
				// The last wait of a webhook to end takes its entry with it.
				if (waiting?.size === 0 && this.webhookRetryWaits.get(endpointId!) === waiting) this.webhookRetryWaits.delete(endpointId!);
				resolve();
			};
			const timer = setTimeout(done, ms);
			if (endpointId === undefined) return;
			waiting = this.webhookRetryWaits.get(endpointId);
			if (!waiting) this.webhookRetryWaits.set(endpointId, waiting = new Set());
			waiting.add(done);
		});
	}

	/**
	 * Ends the wait of each call to a webhook that waits for a retry, so it
	 * is retried at once (recipes/bot.md, step 11): the bot registered again,
	 * or its url passed a verification, so a bot that restarts gets its calls
	 * without waiting for the next retry. A call whose webhook is no longer
	 * called (webhookCallable) still stops at its check after the wait.
	 */
	private retryWebhookNow(endpointId: string): void {
		const waiting = this.webhookRetryWaits.get(endpointId);
		if (!waiting) return;
		this.webhookRetryWaits.delete(endpointId);
		for (const wake of waiting) wake();
	}

	/**
	 * Verifies a webhook's url (Standard Webhooks endpoint verification): a
	 * signed POST of a `webhook` notification with only `server` and `you`
	 * (§4.9.4), so a url that serves several registrations can tell which
	 * `endpoint_id` to answer with, and a fresh `webhook-challenge`; it passes on a
	 * 2xx whose `webhook-challenge-response` answers it for one of the
	 * signing keys and the `endpoint_id`. One that times out, cannot connect,
	 * gets 429 or 5xx, or answers wrongly is tried again on the retry
	 * schedule, each failure kept as the registration's `reason`
	 * (`verification: ...`); a 410 removes the registration. It is then `on`,
	 * and a call waiting for a retry is retried at once (retryWebhookNow),
	 * or `failing` with why, until it is registered again. A registration
	 * registered again while `failing` stays `failing` until this passes
	 * (§4.9.1). It stops when a newer verification replaces it, or the
	 * registration is removed, paused or `on` meanwhile; what it decides is
	 * written only while the registration is still `verifying` or `failing`
	 * (compare-and-set), so a pause that lands during a try stands. Each try
	 * is charged to the day's call allowances as a call is (chargeCall): one
	 * past them is not sent, and the registration is `failing` with why.
	 * Never throws.
	 */
	private async verifyWebhook(hook: WebhookRecord): Promise<void> {
		const webhooks = this.store.webhooks;
		const keys = this.webhookSigning;
		if (!webhooks || !keys) return;
		// This verification replaces any older one of the url that is still being retried (§4.9.4).
		const generation = Symbol(hook.endpointId);
		this.webhookVerifications.set(hook.endpointId, generation);
		const replaced = () => this.webhookVerifications.get(hook.endpointId) !== generation;
		// Still this verification's to decide: the registration is there, and verifying or failing.
		const deciding: readonly WebhookState[] = ["verifying", "failing"];
		const pending = () => !replaced() && webhooks.all().some((entry) => entry.endpointId === hook.endpointId && deciding.includes(entry.state));
		let reason = "verification: no answer";
		try {
			const identity = this.store.accounts.get(hook.userId);
			if (!identity) return;
			const body = JSON.stringify({ method: "webhook", params: { server: hook.server, you: webhookYou(identity) } });
			for (let retry = 0; ; retry++) {
				// Charged as a call, so registering again and again costs the bot's own allowance.
				if (!webhooks.chargeCall(hook.userId, nowMs())) {
					reason = "verification: the day's webhook calls are spent";
					break;
				}
				const challenge = newChallenge();
				const outcome = await postWebhook({ url: hook.url, endpointId: hook.endpointId, msgId: newWebhookId("msg_"), body, keys, nowMs: nowMs(), challenge });
				recordMetric(this.runtimeEnv.METRICS, "webhook", ["verify", String(outcome.status)], 1);
				if (!pending()) return;
				const answered = outcome.status >= 200 && outcome.status < 300;
				if (answered && await checkVerificationResponse(keys, hook.endpointId, challenge, outcome.challengeResponse)) {
					// Passed: `on`, with no reason (§4.9.1), and called again, unless paused, removed or replaced meanwhile.
					if (replaced() || !webhooks.update({ userId: hook.userId, endpointId: hook.endpointId, state: "on", reason: null, failures: 0, from: deciding, now: nowMs() })) return;
					this.retryWebhookNow(hook.endpointId);
					return;
				}
				if (outcome.status === 410) {
					if (webhooks.forget({ userId: hook.userId, endpointId: hook.endpointId, now: nowMs() })) this.webhookRemoved(hook.userId);
					return;
				}
				// A wrong answer is tried again too: the first challenge can come before the
				// account has kept the endpoint_id from the result.
				reason = answered ? "verification: webhook-challenge-response does not answer the challenge for this endpoint_id" : describeOutcome(outcome, "verification");
				const delay = answered || retryableOutcome(outcome) ? this.webhookRetryDelay(outcome, retry) : undefined;
				if (delay === undefined) break;
				// Why it failed, while it is retried: registering again shows it (§4.9.1).
				webhooks.update({ userId: hook.userId, endpointId: hook.endpointId, reason, from: deciding, now: nowMs() });
				await this.webhookWait(delay);
				// Registered again or removed meanwhile: that registration's own verification decides.
				if (!pending()) return;
			}
			// Not called while it fails its verification (no failed calls counted: webhookCallable).
			if (!replaced()) webhooks.update({ userId: hook.userId, endpointId: hook.endpointId, state: "failing", failures: 0, reason, from: deciding, now: nowMs() });
		} catch (failure) {
			console.warn(JSON.stringify({ event: "webhook_verification_failed", reason: errorToProtocol(failure).message }));
		} finally {
			if (!replaced()) this.webhookVerifications.delete(hook.endpointId);
		}
	}

	/** The wait before retry `index` (retryDelay over webhookRetryDelaysMs), or undefined to give up. */
	private webhookRetryDelay(outcome: WebhookOutcome, index: number): number | undefined {
		const base = this.webhookRetryDelaysMs[index];
		if (base === undefined) return undefined;
		const bounded = retryDelay(outcome, Math.min(index, WEBHOOK_LIMITS.retryDelaysMs.length - 1));
		if (bounded === undefined) return undefined;
		return outcome.retryAfterMs === undefined ? base : Math.max(base, Math.min(bounded, outcome.retryAfterMs));
	}

	/**
	 * The webhooks a new message calls (§4.9.4), a registered user's or a
	 * guest's: each registration that is `on`, not the sender's (§4.9.2: a
	 * user's own messages match no trigger but `records`, which this server
	 * does not offer), one of whose triggers the message matches
	 * (`mentions` of the bot, `replies` to it, by the replied-to author the
	 * push wake looked up, `private`, `joined`), whatever connections the
	 * bot has open (§4.9.4: a connection signed in with a call's token among
	 * them). The call's `matches` lists every trigger the message matches,
	 * chosen or not, so each is worked out here. Membership, for a private
	 * room and for `joined`, is checked as the call is made; while a call is
	 * being made, where a match depends on it, also here (the bot's rooms
	 * from a connection of its own, else its identity row, and a thread's
	 * parent, each read once), so a record the bot may not see never takes
	 * one of the WEBHOOK_LIMITS.messagesPerCall places that wait for the
	 * next call.
	 * None of the person-oriented waits, holds, coalescing, mutes or `dnd`.
	 * From memory: no SQL unless a webhook may be called.
	 */
	private webhookFor(message: MessageSnapshot, replyAuthor: () => string | null): void {
		const webhooks = this.store.webhooks;
		if (!webhooks || !this.webhookSigning || !message.message_id || !message.log_id) return;
		let live: WebhookRecord[];
		try {
			live = webhooks.all().filter((hook) => hook.userId !== message.from.user_id);
		} catch (error) {
			console.warn(JSON.stringify({ event: "webhook_lookup_failed", reason: errorToProtocol(error).message }));
			return;
		}
		this.resumeWebhookVerifications();
		if (!live.length) return;
		const mentions = new Set(Array.isArray(message.body?.mentions) ? (message.body.mentions as unknown[]).filter((id): id is string => typeof id === "string") : []);
		const replying = message.reply_to?.message_id !== undefined;
		// Each bot's rooms and the room's parent, read only where a membership check needs them, once.
		const botRooms = new Map<string, Set<string> | null>();
		const roomsOf = (userId: string): Set<string> | null => {
			if (botRooms.has(userId)) return botRooms.get(userId)!;
			let rooms: Set<string> | null = null;
			try {
				const listed = this.liveRoomsOf(userId) ?? this.store.accounts.get(userId)?.rooms;
				if (listed) rooms = new Set(listed);
			} catch { /* the call checks it */ }
			botRooms.set(userId, rooms);
			return rooms;
		};
		let parent: { id: string | undefined } | undefined;
		const parentOf = (): string | undefined => {
			if (parent) return parent.id;
			parent = { id: undefined };
			try { parent.id = this.store.rooms.get(message.room_id, nowMs())?.parent_room_id; } catch { /* taken as none */ }
			return parent.id;
		};
		for (const hook of live) {
			// `joined` and `private` stand until membership is checked.
			let why: number = WAKE_SCOPES.joined;
			if (mentions.has(hook.userId)) why |= WAKE_SCOPES.mentions;
			if (isPrivateRoomId(message.room_id)) why |= WAKE_SCOPES.private;
			// The replied-to author is looked up once, and only for a reply that may call a webhook.
			if (replying && (why & hook.triggers || hook.triggers & WAKE_SCOPES.replies) && replyAuthor() === hook.userId) why |= WAKE_SCOPES.replies;
			if (!(why & hook.triggers)) continue;
			// Matched but not sent (§4.9.4): the next call leaves `since` out. Membership is
			// not checked for that, so a `private` or `joined` match may leave it out needlessly.
			if (!webhookCallable(hook)) {
				this.webhookQueue(hook.endpointId).gap = true;
				continue;
			}
			// Behind a call being made, it waits among at most WEBHOOK_LIMITS.messagesPerCall: a match
			// that depends on membership is checked first, so one the bot may not see takes no place,
			// and leaves `since` as it is. Otherwise the call, made at once, checks it.
			const dependsOnMembership = isPrivateRoomId(message.room_id) || !(why & hook.triggers & ~WAKE_SCOPES.joined);
			if (dependsOnMembership && this.webhookQueues.get(hook.endpointId)?.running) {
				const rooms = roomsOf(hook.userId);
				if (rooms) {
					why = webhookReasonsSeen(why, message.room_id, rooms, parentOf);
					if (!(why & hook.triggers)) continue;
				}
			}
			this.queueWebhook(hook, { message, reasons: why });
		}
	}

	/**
	 * The webhooks another user's new reaction set calls (§4.9.2 `reactions`,
	 * §4.7): each registration that is called (webhookCallable), holds the
	 * trigger `reactions`, and is not the reactor's (only `records` matches
	 * a user's own records), whose filters (ext:push_filters) select it:
	 * with `emojis`, only a change that adds or removes one of them, and with
	 * `emojis_on_mine`, on the bot's own message, one of those
	 * (reactionChangeSelected). The room is checked here, before the set is
	 * queued, whether or not a call is being made, so a set in a room the
	 * bot cannot see starts no call (reactionSeen: a room the bot or the
	 * thread's parent joined, or with `all_public_rooms`, for a bot, any
	 * public room), and again as the call is made. A record that re-logs sets
	 * (a moved message's) is not a new set, and never comes here. From
	 * memory: no SQL unless a webhook may be called.
	 */
	private webhookForReactions(change: ReactionChange): void {
		const webhooks = this.store.webhooks;
		const record = change.record;
		const set = record.reactions[0];
		if (!webhooks || !this.webhookSigning || !set || record.reactions.length !== 1) return;
		let live: WebhookRecord[];
		try {
			live = webhooks.all().filter((hook) => hook.userId !== set.from.user_id && hook.triggers & REACTIONS_TRIGGER);
		} catch (error) {
			console.warn(JSON.stringify({ event: "webhook_lookup_failed", reason: errorToProtocol(error).message }));
			return;
		}
		this.resumeWebhookVerifications();
		if (!live.length) return;
		let parent: { id: string | undefined } | undefined;
		const parentOf = (): string | undefined => {
			if (parent) return parent.id;
			parent = { id: undefined };
			try { parent.id = this.store.rooms.get(record.room_id, nowMs())?.parent_room_id; } catch { /* taken as none */ }
			return parent.id;
		};
		for (const hook of live) {
			if (!reactionChangeSelected(hook.filters, change.before, set.emojis, change.author === hook.userId)) continue;
			// Selected but not sent (§4.9.4): the next call leaves `since` out, the room unchecked.
			if (!webhookCallable(hook)) {
				this.webhookQueue(hook.endpointId).gap = true;
				continue;
			}
			// A set the bot may not see starts no call, nor takes one of the places that wait behind a call
			// being made: checked here whether or not one is, from a connection of the bot's own (no SQL),
			// else its identity row, read at most once, also for its role where `all_public_rooms` asks.
			let account: StoredIdentity | null | undefined;
			const accountOf = () => {
				if (account === undefined) {
					try { account = this.store.accounts.get(hook.userId); } catch { account = null; }
				}
				return account;
			};
			const listed = this.liveRoomsOf(hook.userId) ?? accountOf()?.rooms;
			// Unknown (not read): the call checks it.
			if (listed && !reactionSeen(hook, record.room_id, new Set(listed), parentOf, () => accountOf()?.roles.includes("bot") ?? true)) continue;
			this.queueWebhook(hook, { reaction: change });
		}
	}

	/**
	 * A change to a bot's rooms that its connections get as `room_update`
	 * (sendToUser): the membership record that changed its own membership
	 * always calls its webhooks (§4.9.4), with the record's room in `joined`
	 * or `left`, whatever connections it has open. A webhook not called gets
	 * no call, and its next call leaves `since` out, as for a message. No SQL.
	 */
	private webhookRoomChange(userId: string, value: unknown): void {
		const webhooks = this.store.webhooks;
		if (!webhooks || !this.webhookSigning || !isObject(value) || value.method !== "room_update" || !isObject(value.params)) return;
		const params = value.params;
		const joined = Array.isArray(params.joined) ? params.joined : undefined;
		const left = Array.isArray(params.left) ? params.left : undefined;
		if (!joined && !left) return;
		let hooks: WebhookRecord[];
		try {
			hooks = webhooks.all().filter((hook) => hook.userId === userId);
		} catch {
			return;
		}
		this.resumeWebhookVerifications();
		// The logged membership the change made, the record that calls the webhook.
		const record = Array.isArray(params.memberships) ? params.memberships[0] : undefined;
		const membership = isObject(record) && typeof record.log_id === "string" ? record as Record<string, unknown> & { log_id: string } : undefined;
		for (const hook of hooks) {
			if (!webhookCallable(hook)) {
				if (membership) this.webhookQueue(hook.endpointId).gap = true;
				continue;
			}
			this.queueWebhook(hook, {
				...(joined ? { joined } : {}), ...(left ? { left } : {}), ...(Array.isArray(params.users) ? { users: params.users } : {}),
				...(membership ? { membership } : {}),
			});
		}
	}

	/**
	 * Adds to a webhook's next call; makes it now unless one is being made,
	 * whose end makes the next with all that came meanwhile (one call MAY
	 * carry several records). At most WEBHOOK_LIMITS.messagesPerCall wait;
	 * past that a record is left out, and the calls such records would have
	 * taken are counted in the next call's `skipped` (webhookSkipped). Where
	 * a day's call allowance is known spent (Webhooks.spent), the call this
	 * would make is skipped at once, with no SQL, and counted.
	 */
	private queueWebhook(hook: WebhookRecord, item: WebhookItem): void {
		const queue = this.webhookQueue(hook.endpointId);
		if (!queue.running && this.store.webhooks?.spent(hook.userId)) {
			queue.skipped += 1;
			queue.gap = true;
			return;
		}
		if (queue.items.length >= WEBHOOK_LIMITS.messagesPerCall) {
			queue.overflow += 1;
			queue.gap = true;
			return;
		}
		queue.items.push(item);
		if (queue.running) return;
		queue.running = true;
		this.ctx.waitUntil(this.drainWebhook(hook.userId, hook.endpointId, queue));
	}

	/**
	 * A webhook's calls in memory, made on first use (a restart starts with
	 * no `since`); making one first drops those of webhooks removed since
	 * (pruneWebhookQueues), so they never outnumber the registrations long.
	 */
	private webhookQueue(endpointId: string): WebhookQueue {
		let queue = this.webhookQueues.get(endpointId);
		if (!queue) {
			this.pruneWebhookQueues();
			this.webhookQueues.set(endpointId, queue = { items: [], running: false, gap: false, skipped: 0, overflow: 0 });
		}
		return queue;
	}

	/** Makes a webhook's calls until nothing waits; never throws. */
	private async drainWebhook(userId: string, endpointId: string, queue: WebhookQueue): Promise<void> {
		try {
			while (queue.items.length) {
				const items = queue.items.splice(0, WEBHOOK_LIMITS.messagesPerCall);
				const hook = this.store.webhooks?.all().find((entry) => entry.userId === userId && entry.endpointId === endpointId);
				if (!hook || !webhookCallable(hook)) {
					queue.items.length = 0;
					queue.gap = true;
					// Removed: its calls go with it.
					if (!hook && this.webhookQueues.get(endpointId) === queue) this.webhookQueues.delete(endpointId);
					break;
				}
				await this.callWebhook(hook, items, queue);
			}
		} catch (error) {
			// What waits is dropped with the failed call: the next has no `since`, so the bot catches up.
			queue.items.length = 0;
			queue.gap = true;
			console.warn(JSON.stringify({ event: "webhook_call_failed", reason: errorToProtocol(error).message }));
		} finally {
			queue.running = false;
		}
	}

	/**
	 * A user as a call's `users` carry them (§4.9.4): their complete current
	 * object (userOf), from a connection of theirs, else their identity row,
	 * looked up once a call.
	 */
	private webhookUser(userId: string, known: Map<string, PublicUser | null>): PublicUser | null {
		if (known.has(userId)) return known.get(userId)!;
		const user = this.userOf(userId, "complete")?.user ?? null;
		known.set(userId, user);
		return user;
	}

	/**
	 * A message as a call carries it: as recorded, its `from` included
	 * (§3.3.1: the bot reads `roles` from the call's `users`), terminal
	 * output put back where cached; its sender is looked up for `users`.
	 */
	private webhookMessage(message: MessageSnapshot, users: Map<string, PublicUser | null>): Record<string, unknown> {
		this.webhookUser(message.from.user_id, users);
		return { ...(hasOutputRef(message) ? withTerminalOutputs(message, (key) => this.cachedOutput(key)) : message) };
	}

	/**
	 * Makes one call (§4.9.4) for `items`, retried on the schedule while it
	 * times out, cannot connect, or gets 429 or 5xx (Retry-After within
	 * bounds); 3xx and other 4xx are not retried, and 410 removes the
	 * registration. Only what the bot may see is sent: a private room's
	 * messages to its members, and `joined` for a room it or its parent is
	 * joined to; a message goes when one of the registration's triggers is
	 * among those it matches, and `matches` lists them all. A `thin` call
	 * carries, besides the fields of every call, `latest_log_id` and
	 * `rooms`, each room with a record that called the webhook with only its
	 * `room_id` and `latest_log_id`. The call's token acts in the rooms the
	 * call lists in `rooms` (those of its messages and memberships), at most
	 * MAX_WEBHOOK_TOKEN_ROOMS: records in rooms past that wait for the next
	 * call. Charged to the day's allowances as it is made, delivered or not;
	 * one past them is skipped, and counted in the next call's `skipped`; once
	 * an allowance is known spent (Webhooks.spent), a call is skipped before
	 * anything is read, looked up or signed for it. A 2xx body's frames run
	 * as the bot (runWebhookFrames). A call given up makes it `failing`, and
	 * WEBHOOK_LIMITS.failingAfter in a row stop it (webhookStopped). What a
	 * call's outcome decides is written only while the webhook is still `on`
	 * or `failing` (compare-and-set), so a pause, removal or re-verification
	 * that came while it waited stands.
	 */
	private async callWebhook(hook: WebhookRecord, items: WebhookItem[], queue: WebhookQueue): Promise<void> {
		const webhooks = this.store.webhooks;
		const keys = this.webhookSigning;
		if (!webhooks || !keys) return;
		const now = nowMs();
		if (webhooks.spent(hook.userId, now)) {
			queue.skipped += 1;
			queue.gap = true;
			return;
		}
		const identity = this.store.accounts.get(hook.userId);
		// Gone, or no longer a bot, or (outside `public`) its owner waits to be
		// let in, as its connections must (ownerWaiting): its records are
		// dropped, so the next call has no `since`.
		if (!identity || !webhookAccount(identity.userId, "registered", identity.roles) || this.ownerWaiting(identity.userId)) {
			queue.gap = true;
			return;
		}
		const rooms = new Set(this.liveRoomsOf(identity.userId) ?? identity.rooms);
		const records = new Map<string, RoomRecord | null>();
		const roomOf = (roomId: string) => {
			if (!records.has(roomId)) records.set(roomId, this.store.rooms.get(roomId, now));
			return records.get(roomId) ?? null;
		};
		// Each message's triggers, all it matches (§4.9.4), several snapshots of one combined.
		const matched = new Map<string, number>();
		const messages: MessageSnapshot[] = [];
		// The bot's own memberships that called it, each once, by log_id.
		const memberships = new Map<string, Record<string, unknown> & { log_id: string }>();
		const joined: unknown[] = [];
		const left: unknown[] = [];
		const listed: unknown[] = [];
		// The newest record that called the webhook, room changes' memberships included (a thin call's `latest_log_id`).
		let newest: string | undefined;
		// The rooms the call lists in `rooms`, which its token names (§4.9.4), with the newest record of each.
		const callRooms = new Map<string, string>();
		const noteRoom = (roomId: string, logId: string) => {
			if (laterLogId(logId, callRooms.get(roomId))) callRooms.set(roomId, logId);
		};
		// The records a link's webhook was called for (trigger `records`, ext:remote).
		let recordsCalled = 0;
		// Other users' reaction sets that called it (trigger `reactions`), in log order.
		const reactionSets: Array<ReactionChange["record"]> = [];
		// Each item's place among those that call it (a message or a reaction set), where the call is cut in two to fit.
		const called: number[] = [];
		for (const [index, item] of items.entries()) {
			const message = item.message;
			let why = item.reasons ?? 0;
			if (message) {
				why = webhookReasonsSeen(why, message.room_id, rooms, () => roomOf(message.room_id)?.parent_room_id);
				if (!(why & hook.triggers)) continue;
			}
			const reaction = item.reaction?.record;
			// The registration as it is now: its trigger and filters may have changed while the set waited.
			if (reaction && (!(hook.triggers & REACTIONS_TRIGGER) || !reactionChangeSelected(hook.filters, item.reaction!.before, reaction.reactions[0]?.emojis ?? [], item.reaction!.author === hook.userId)
				|| !reactionSeen(hook, reaction.room_id, rooms, () => roomOf(reaction.room_id)?.parent_room_id, () => identity.roles.includes("bot")))) continue;
			// A room the token cannot name too: this and what follows wait for the next call.
			// A membership's room is listed in `rooms` in either mode (§4.9.4).
			const roomId = message?.room_id ?? reaction?.room_id ?? (typeof item.membership?.room_id === "string" ? item.membership.room_id : item.record?.room_id);
			if (roomId !== undefined && !callRooms.has(roomId) && callRooms.size >= MAX_WEBHOOK_TOKEN_ROOMS) {
				queue.items.unshift(...items.slice(index));
				items = items.slice(0, index);
				break;
			}
			if (item.membership) {
				memberships.set(item.membership.log_id, item.membership);
				if (laterLogId(item.membership.log_id, newest)) newest = item.membership.log_id;
				if (roomId !== undefined) noteRoom(roomId, item.membership.log_id);
			}
			if (item.joined) joined.push(...item.joined);
			if (item.left) left.push(...item.left);
			if (item.users) listed.push(...item.users);
			if (item.record) {
				recordsCalled += 1;
				if (laterLogId(item.record.log_id, newest)) newest = item.record.log_id;
				noteRoom(item.record.room_id, item.record.log_id);
			}
			if (reaction) {
				called.push(index);
				reactionSets.push(reaction);
				if (laterLogId(reaction.log_id, newest)) newest = reaction.log_id;
				noteRoom(reaction.room_id, reaction.log_id);
			}
			if (!message) continue;
			called.push(index);
			messages.push(message);
			matched.set(message.message_id, (matched.get(message.message_id) ?? 0) | why);
			if (laterLogId(message.log_id, newest)) newest = message.log_id;
			noteRoom(message.room_id, message.log_id);
		}
		if (!messages.length && !joined.length && !left.length && !recordsCalled && !reactionSets.length) return;
		const you = webhookYou(identity);
		// A link's calls carry no token (the recipe): it signs in with its own.
		const tokenless = (hook.triggers & RECORDS_TRIGGER) !== 0;
		// For each reaction set, a full call's snapshot of its message as the call is first sent (retries
		// resend it unchanged), a tombstone included (§4.9.4: a full call SHOULD carry it), one lookup each
		// message: a record that helps read the call, so not in `matches` or the call's bounds, but its
		// room is one of the call's `rooms`, where the token acts too (a move may have taken it to another
		// public room). Left out where the bot can no longer see the message's room (moved to a private
		// room it is not in), where that room would be past the rooms a token names, and where SQLite no
		// longer holds it (moved down to D1 since the reaction, which needs it held): not read from the
		// tier below.
		const snapshotRecords: MessageSnapshot[] = [];
		if (hook.mode !== "thin") {
			const carried = new Set(messages.map((message) => message.log_id));
			for (const messageId of new Set(reactionSets.map((set) => set.message_id))) {
				let current: MessageSnapshot | null = null;
				try { current = webhooks.snapshot(messageId, now); } catch { /* left out */ }
				if (!current?.log_id || carried.has(current.log_id)) continue;
				if (isPrivateRoomId(current.room_id) && !rooms.has(current.room_id)) continue;
				if (!callRooms.has(current.room_id)) {
					if (callRooms.size >= MAX_WEBHOOK_TOKEN_ROOMS) continue;
					callRooms.set(current.room_id, current.log_id);
				}
				carried.add(current.log_id);
				snapshotRecords.push(current);
			}
		}
		// The token acts in the bot's rooms and in those the call lists, such as a public room it
		// has not joined where it was mentioned (§3.5.1: posting needs no join), or a snapshot's.
		// Each attempt carries its own (§4.9.4), signed as it is sent; this first one also sizes the call.
		const tokenRooms = [...callRooms.keys()];
		const tokenFor = async (at: number) => {
			const expires = at + WEBHOOK_TOKEN_TTL_MS;
			return { expires, token: await signWebhookToken(keys[0], { userId: identity.userId, createdMs: identity.createdMs ?? 0, expiresMs: expires, roomIds: tokenRooms }) };
		};
		let { expires, token } = await tokenFor(now);
		// Left out after records that matched were not sent (§4.9.4); taken from the queue once the call is charged.
		const since = queue.gap ? undefined : queue.since;
		const skipped = webhookSkipped(queue);
		// A full call's records in log_id order, and its bounds over all of them (§4.9.4).
		const byLogId = (a: { log_id: string }, b: { log_id: string }) => laterLogId(a.log_id, b.log_id) ? 1 : laterLogId(b.log_id, a.log_id) ? -1 : 0;
		const ownMemberships = [...memberships.values()].sort(byLogId);
		reactionSets.sort(byLogId);
		// Only the records that called the webhook: not the snapshots carried to help read the reaction sets (§4.9.4).
		const bounds = [messages[0]?.log_id, messages.at(-1)?.log_id, ownMemberships[0]?.log_id, ownMemberships.at(-1)?.log_id, reactionSets[0]?.log_id, reactionSets.at(-1)?.log_id]
			.filter((id): id is string => id !== undefined);
		const first = bounds.reduce<string | undefined>((low, id) => low === undefined || laterLogId(low, id) ? id : low, undefined);
		const latest = bounds.reduce<string | undefined>((high, id) => laterLogId(id, high) ? id : high, undefined);
		let fields: Record<string, unknown>;
		if (hook.mode === "thin") {
			// Each room as `room_list` lists its head (§4.2.1), read as the call is made; a room
			// gone meanwhile shows its newest record that called the webhook.
			const thinRooms = [...callRooms].map(([roomId, logId]) => {
				const head = roomOf(roomId)?.latest_log_id;
				return { room_id: roomId, latest_log_id: head !== undefined && laterLogId(head, logId) ? head : logId };
			});
			fields = {
				...(newest !== undefined ? { latest_log_id: newest } : {}), ...(tokenless ? {} : { token, token_expires: String(expires) }), ...(skipped ? { skipped } : {}),
				...(thinRooms.length ? { rooms: thinRooms } : {}),
			};
		} else {
			const users = new Map<string, PublicUser | null>([[identity.userId, null]]);
			const bare: Array<Record<string, unknown>> = [];
			const out = messages.map((message) => {
				const shown = this.webhookMessage(message, users);
				bare.push({ ...shown });
				// The message it replies to, as a full snapshot where it is retained (§3.5.4): one lookup.
				const replyTo = message.reply_to?.message_id;
				if (replyTo !== undefined) {
					let target: MessageSnapshot | null = null;
					try { target = webhooks.message(replyTo, now); } catch { /* sent bare */ }
					if (target) shown.reply_to = this.webhookMessage(target, users);
				}
				return shown;
			});
			// The reacted messages' snapshots (read above, as the token names their rooms).
			const snapshots = snapshotRecords.map((current) => this.webhookMessage(current, users));
			for (const set of reactionSets) for (const entry of set.reactions) this.webhookUser(entry.from.user_id, users);
			// Every message in log_id order, those that called it and the snapshots alike (§4.9.4).
			const inOrder = (list: Array<Record<string, unknown>>) => snapshots.length
				? [...list, ...snapshots].sort((a, b) => byLogId(a as { log_id: string }, b as { log_id: string }))
				: list;
			const roomList = tokenRooms.flatMap((roomId) => {
				const room = roomOf(roomId);
				if (!room) return [];
				const { history_log_id: history, ...rest } = room;
				return [history === null ? rest : room];
			});
			// The users the call refers to, each once, as complete current objects (§4.9.4):
			// the senders and replied-to authors, then those its room changes list.
			const userList = [...users.values()].filter((user): user is PublicUser => !!user && user.user_id !== identity.userId);
			for (const user of listed) {
				if (!isObject(user) || typeof user.user_id !== "string" || user.user_id === identity.userId || users.has(user.user_id)) continue;
				users.set(user.user_id, user as PublicUser);
				userList.push(user as PublicUser);
			}
			const matches = [...matched].map(([message_id, mask]) => ({ message_id, triggers: scopeNames(mask) }));
			fields = {
				...(first !== undefined ? { first_log_id: first, last_log_id: latest } : {}),
				token, token_expires: String(expires), ...(skipped ? { skipped } : {}),
				...(matches.length ? { matches } : {}),
				...(out.length || snapshots.length ? { messages: inOrder(out) } : {}),
				...(reactionSets.length ? { reactions: reactionSets } : {}),
				...(ownMemberships.length ? { memberships: ownMemberships } : {}),
				...(roomList.length ? { rooms: roomList } : {}),
				...(joined.length ? { joined } : {}),
				...(left.length ? { left } : {}),
				...(userList.length ? { users: sortedUsers(userList) } : {}),
			};
			// Within WEBHOOK_LIMITS.callBytes (recipes/bot.md): first each `reply_to` bare, then
			// without the `rooms` and `users` that only help read the call, then the later
			// records put back for the next call, which the bot reads as any other.
			const callBytes = () => utf8Bytes(JSON.stringify({ method: "webhook", params: { server: hook.server, you, attempt: WEBHOOK_LIMITS.retryDelaysMs.length + 1, ...(since !== undefined ? { since } : {}), ...fields } }));
			if (callBytes() > WEBHOOK_LIMITS.callBytes && out.length) fields.messages = inOrder(bare);
			if (callBytes() > WEBHOOK_LIMITS.callBytes) {
				delete fields.rooms;
				delete fields.users;
			}
			if (callBytes() > WEBHOOK_LIMITS.callBytes && called.length > 1) {
				// Keep the first half of the records that called it (and the room changes before them) in this call.
				const cut = called[Math.ceil(called.length / 2)];
				if (cut > 0) {
					queue.items.unshift(...items.slice(cut));
					return this.callWebhook(hook, items.slice(0, cut), queue);
				}
			}
			// One record that still does not fit: without the snapshot that only helps read it (a SHOULD).
			// Splitting keeps each reaction set's snapshot with it, as the call it goes to reads its own.
			if (callBytes() > WEBHOOK_LIMITS.callBytes && snapshots.length) {
				if (out.length) fields.messages = bare;
				else delete fields.messages;
			}
		}
		if (!webhooks.chargeCall(hook.userId, now)) {
			queue.skipped += 1;
			queue.gap = true;
			console.warn(JSON.stringify({ event: "webhook_allowance_reached", user_id: hook.userId }));
			return;
		}
		queue.gap = false;
		queue.skipped = 0;
		queue.overflow = 0;
		// The next call says where this one ended, delivered or not, so a bot that missed it catches up:
		// a full call's `last_log_id`, a thin call's `latest_log_id` (§4.9.4).
		const marker = hook.mode === "thin" ? newest : latest;
		if (marker !== undefined) queue.since = marker;
		const msgId = newWebhookId("msg_");
		let reason: string | undefined;
		for (let attempt = 1; ; attempt++) {
			if (attempt > 1 && !tokenless) {
				({ expires, token } = await tokenFor(nowMs()));
				fields.token = token;
				fields.token_expires = String(expires);
			}
			const body = JSON.stringify({ method: "webhook", params: { server: hook.server, you, attempt, ...(since !== undefined ? { since } : {}), ...fields } });
			const outcome = await postWebhook({ url: hook.url, endpointId: hook.endpointId, msgId, body, keys, nowMs: nowMs(), readBody: true });
			recordMetric(this.runtimeEnv.METRICS, "webhook", ["call", String(outcome.status)], 1);
			if (outcome.status >= 200 && outcome.status < 300) {
				// A success after calls given up is `on` again, with no reason (§4.9.1); one paused,
				// removed or being verified again meanwhile stays as it is, and its frames do not run.
				const current = webhooks.update({ userId: hook.userId, endpointId: hook.endpointId, state: "on", reason: null, failures: 0, from: WEBHOOK_CALLED_STATES, now: nowMs() });
				// Two frames for each record it carries that called it (§4.9.4): messages, reaction sets, the bot's own
				// memberships and a link's records alike, not the snapshots that only help read the call.
				if (current && outcome.body) await this.runWebhookFrames(current, identity, outcome.body, expires, tokenRooms, messages.length + reactionSets.length + memberships.size + recordsCalled);
				return;
			}
			if (outcome.status === 410) {
				if (webhooks.forget({ userId: hook.userId, endpointId: hook.endpointId, now: nowMs() })) this.webhookRemoved(hook.userId);
				return;
			}
			reason = describeOutcome(outcome, "delivery");
			const delay = retryableOutcome(outcome) ? this.webhookRetryDelay(outcome, attempt - 1) : undefined;
			if (delay === undefined) break;
			// Waits for the retry, ended early when the bot is back (retryWebhookNow).
			await this.webhookWait(delay, hook.endpointId);
			const still = webhooks.all().find((entry) => entry.endpointId === hook.endpointId);
			if (!still || !webhookCallable(still)) return;
		}
		// Given up: `failing` (§4.9.1), with why, still called until WEBHOOK_LIMITS.failingAfter in a row (webhookCallable),
		// counted from the count it has now, not the one this call began with.
		const given = webhooks.update({ userId: hook.userId, endpointId: hook.endpointId, state: "failing", failures: "increment", reason, from: WEBHOOK_CALLED_STATES, now: nowMs() });
		// Stopped by this one (webhookStopped): its tokens no longer sign in, nor do the connections they signed in stay.
		if (given && webhookStopped(given)) this.closeWebhookTokens(hook.userId, "Webhook stopped after its calls failed");
	}

	/**
	 * Runs the frames a call's 2xx answer holds (§4.9.4), requests or
	 * notifications (such as `activity` typing), one a line, in order, as
	 * the bot with the call token's limits (WEBHOOK_TOKEN_METHODS in its
	 * rooms and `callRooms`, those the call listed, until the token
	 * expires): on a connection in memory only (WebhookSocket), through the
	 * same path as a socket's frames, so each is charged, limited and
	 * deduplicated as any request (§1.2), and gets no result. At most
	 * framesAllowed(`records`, the records that called the webhook, messages and reaction sets) run: each request past them is refused
	 * (`denied`), and a line that is not a frame is skipped. Then, if a
	 * request failed, was refused, or a line was not a frame, an error call
	 * reports each (sendWebhookErrors); nothing here changes the
	 * registration (§4.9.1: its `reason` is a verification's or delivery's).
	 * A webhook paused, removed or sent to be verified again while they wait
	 * runs none of the frames left, and gets no error call.
	 */
	private async runWebhookFrames(
		hook: WebhookRecord, identity: { userId: string; name: CleanName; roles: string[]; rooms: string[]; avatar?: string; ext?: Record<string, unknown> },
		text: string, until: number, callRooms: readonly string[] = [], records = 0,
	): Promise<void> {
		const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => this.webhookLine(line));
		if (!lines.length) return;
		const allowed = framesAllowed(records);
		const toRun = Math.min(allowed, lines.filter((line) => line.error === undefined).length);
		const errors: Record<string, unknown>[] = [];
		const note = (reply: Record<string, unknown>) => { if (errors.length < WEBHOOK_LIMITS.errorsPerCall) errors.push(reply); };
		const key = this.webhookSigning?.[0];
		const roomTags = key ? await Promise.all(callRooms.map((roomId) => webhookRoomTag(key, roomId))) : [];
		const socket = new WebhookSocket();
		this.webhookSockets.add(socket);
		const connection = socket as unknown as WebSocketConnection;
		const now = nowMs();
		const ipKey = `webhook:${identity.userId}`;
		const attachment: ConnectionAttachment = {
			v: 1, connId: randomId("w"), ipKey, tier: "registered", userId: identity.userId, name: identity.name, roles: identity.roles,
			rooms: this.liveRoomsOf(identity.userId) ?? identity.rooms, endpoint: hook.server, openedAt: now, authDeadline: 0,
			pendingFrames: 0, pendingBytes: 0, policyViolations: [], historyInFlight: 0, frameTimes: [], webhookUntil: until,
			...(roomTags.length ? { webhookRooms: roomTags } : {}),
		};
		setAvatar(attachment, identity.avatar);
		setExt(attachment, identity.ext);
		// Why every request is refused, where the frames could not be reserved; those past the number
		// allowed, or after the connection closed under them (a policy close), are refused below.
		let refusal: ProtocolError | undefined;
		if (toRun) {
			try {
				// The frames are reserved together, as a connection's block is, sized to them.
				this.store.admission.reserveFrames({ ipKey, now, count: toRun });
				attachment.frameLease = { day: new Date(now).toISOString().slice(0, 10), remaining: toRun };
				writeAttachment(connection, attachment);
			} catch (failure) {
				refusal = errorToProtocol(failure);
			}
		}
		// Still the webhook's to answer: not paused, removed or being verified again since the call (§4.9.1: the kill switch).
		const stillCalled = () => this.store.webhooks?.all().some((entry) => entry.endpointId === hook.endpointId && WEBHOOK_CALLED_STATES.includes(entry.state)) ?? false;
		let ran = 0;
		let stopped = false;
		for (const line of lines) {
			if (line.error !== undefined) {
				note(line.error);
				continue;
			}
			if (!stillCalled()) {
				stopped = true;
				break;
			}
			const closed = socket.readyState !== 1;
			if (refusal !== undefined || closed || ran >= allowed) {
				// A notification gets no error, here as on any connection (§1.1).
				const why: ProtocolError = refusal ?? (closed
					? { name: "denied", message: `${line.subject}: not run, as the connection the response ran on closed` }
					: { name: "denied", message: `${line.subject}: past the ${allowed} frames that a response to this call may run` });
				if (line.id !== undefined && !isNotification(line.method, line.id)) note(protocolError(line.id, why));
				continue;
			}
			ran += 1;
			await this.processFrame(connection, line.text);
			for (const reply of socket.errors.splice(0)) note(reply);
		}
		// Read cursors the frames moved are written as a closing connection's are.
		const latest = connectionAttachment(connection);
		if (latest?.reads) this.flushReads(latest, nowMs());
		if (errors.length && !stopped) this.ctx.waitUntil(this.sendWebhookErrors(hook, identity, errors));
	}

	/**
	 * One line of a response (runWebhookFrames): a frame, a JSON object with
	 * a `method` (§1), with its `id` where it is a string, and its method as
	 * an error's subject where it is short and plain; or a line that is not
	 * a frame, with the error reply, without `id`, that a connection sending
	 * it would get (parseFrame's).
	 */
	private webhookLine(text: string): { text: string; method: string; subject: string; id?: string; error?: undefined } | { error: Record<string, unknown> } {
		let value: unknown;
		try { value = JSON.parse(text); } catch { /* not a frame */ }
		if (isObject(value) && typeof value.method === "string" && value.method.length > 0) {
			const method = value.method;
			return { text, method, subject: /^[A-Za-z0-9_:.-]{1,64}$/.test(method) ? method : "method", ...(typeof value.id === "string" ? { id: value.id } : {}) };
		}
		let protocol: ProtocolError = { name: "invalid_request", message: "Request must be an object" };
		try {
			parseFrame(text, {
				maxFrameBytes: this.config.limits.maxFrameBytes, maxJsonDepth: this.config.limits.maxJsonDepth,
				maxJsonNodes: this.config.limits.maxJsonNodes, maxRequestIdBytes: this.config.limits.maxRequestIdBytes,
			});
		} catch (error) {
			if (error instanceof FrameError) protocol = error.protocol;
		}
		return { error: protocolError(undefined, protocol) };
	}

	/**
	 * An error call (§4.9.4): after a response in which a request failed or
	 * was refused, or which held a line that is not a frame, a `webhook`
	 * call with only `server`, `you` and `errors`, the error replies (§1.1)
	 * in the response's order. Signed as any call, with its own
	 * `webhook-id`; never retried, its response ignored, and no `since`
	 * moved. At most WEBHOOK_LIMITS.errorsPerCall errors, fewer where they
	 * would pass callBytes (it MAY leave some out). Not charged to the day's
	 * call allowances: at most one follows each call. Sent only to a webhook
	 * still called (webhookCallable): not one removed, paused, stopped or
	 * sent to be verified again meanwhile. Never throws.
	 */
	private async sendWebhookErrors(hook: WebhookRecord, identity: { userId: string; name: CleanName; roles: string[]; avatar?: string }, errors: readonly Record<string, unknown>[]): Promise<void> {
		const keys = this.webhookSigning;
		if (!keys || !errors.length) return;
		try {
			const current = this.store.webhooks?.all().find((entry) => entry.userId === hook.userId && entry.endpointId === hook.endpointId);
			if (!current || !webhookCallable(current)) return;
			let kept = errors.slice(0, WEBHOOK_LIMITS.errorsPerCall);
			const bodyOf = () => JSON.stringify({ method: "webhook", params: { server: current.server, you: webhookYou(identity), errors: kept } });
			let body = bodyOf();
			while (utf8Bytes(body) > WEBHOOK_LIMITS.callBytes && kept.length > 1) {
				kept = kept.slice(0, Math.ceil(kept.length / 2));
				body = bodyOf();
			}
			const outcome = await postWebhook({ url: current.url, endpointId: current.endpointId, msgId: newWebhookId("msg_"), body, keys, nowMs: nowMs() });
			recordMetric(this.runtimeEnv.METRICS, "webhook", ["errors", String(outcome.status)], 1);
		} catch (failure) {
			console.warn(JSON.stringify({ event: "webhook_error_call_failed", reason: errorToProtocol(failure).message }));
		}
	}

	/**
	 * Why a frame from a connection signed in with a webhook call's token is
	 * refused, if it is (§4.9.4; recipes/bot.md): a method beyond
	 * WEBHOOK_TOKEN_METHODS, or for one of WEBHOOK_TOKEN_ROOM_METHODS a room
	 * that is neither one the bot has joined nor one the call listed (the
	 * token's room tags), such as a public room it was mentioned in. A frame
	 * that names a `message_id` (a reaction, a save that edits or moves a
	 * message) acts in the message's room too, as it is now (one metered
	 * lookup), so that room must be one of those as well: a move, both
	 * rooms. A message not known here is left to the method's own check. Only a
	 * connection signed in so is refused this way, so the message reads
	 * `<method>: <reason>`, for a program to split at the first `: `. A
	 * frame past the token's expiry closes the connection instead
	 * (dispatch). Whether the bot may then do it there is the method's own
	 * check, as on any connection.
	 */
	private async webhookTokenRefusal(attachment: ConnectionAttachment, request: RequestFrame): Promise<ProtocolError | undefined> {
		// The method as sent, where it is short and plain enough to repeat.
		const subject = /^[A-Za-z0-9_:.-]{1,64}$/.test(request.method) ? request.method : "method";
		if (!WEBHOOK_TOKEN_METHODS.has(request.method)) return { name: "denied", message: `${subject}: not allowed with a webhook token` };
		if (!WEBHOOK_TOKEN_ROOM_METHODS.has(request.method)) return undefined;
		const refusal: ProtocolError = { name: "denied", message: `${subject}: a webhook token acts only in the bot's rooms and the rooms its call listed` };
		const inScope = async (roomId: unknown): Promise<boolean> => roomId === undefined || (typeof roomId === "string" && ((attachment.rooms ?? []).includes(roomId) ||
			(roomId.length <= 64 && await webhookTokenNamesRoom(this.webhookSigning ?? [], attachment.webhookRooms ?? [], roomId))));
		const roomId = request.params.room_id;
		if (!await inScope(request.method === "message" || request.method === "activity" ? roomId ?? ROOM_ID : roomId)) return refusal;
		// The room of the message a frame names, where it is now: a reaction's, or the source of a save or move.
		const messageId = request.params.message_id;
		if ((request.method === "message" || request.method === "reactions") && typeof messageId === "string" && messageId.length <= 64) {
			let source: string | null = null;
			try {
				source = this.store.webhooks?.messageRoom(messageId, nowMs()) ?? null;
			} catch {
				return refusal;
			}
			if (source !== null && !await inScope(source)) return refusal;
		}
		return undefined;
	}

	/**
	 * Signs a bot in with a webhook call's token (§4.9.4 `token`, §3.2.1),
	 * through the `token` scheme, from any origin as a bot token: one this
	 * server signed (verifyWebhookToken) that has not expired, for an account
	 * that is still the one it was made for (its creation time) and still
	 * holds a webhook that is called (webhookCallable: not paused by its
	 * owner, stopped after its calls failed, being verified again, or
	 * failing its verification). The connection may then
	 * send only WEBHOOK_TOKEN_METHODS, in the bot's rooms and those the
	 * token names (the rooms its call listed), until the token expires. It keeps no
	 * credential and gets no token: the bot's own token stays as it was.
	 */
	private async handleWebhookToken(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string): Promise<void> {
		return this.withSessionLock(async () => {
			if (attachment.tier === "registered") throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
			const invalid = { name: "denied", message: "auth: this webhook token is not valid or has expired" } satisfies ProtocolError;
			const keys = this.webhookSigning;
			if (!keys || token.length > WEBHOOK_TOKEN_MAX_CHARS) throw invalid;
			const grant = await verifyWebhookToken(keys, token, nowMs());
			if (!grant) throw invalid;
			const identity = this.store.accounts.get(grant.userId);
			if (!identity || (identity.createdMs ?? 0) !== grant.createdMs || !webhookAccount(identity.userId, "registered", identity.roles)) throw invalid;
			if (!this.store.webhooks?.of(identity.userId).some(webhookCallable)) throw invalid;
			if (this.ownerWaiting(identity.userId)) throw { name: "denied", message: OWNER_WAITING } satisfies ProtocolError;
			attachment.webhookUntil = grant.expiresMs;
			if (grant.roomTags.length) attachment.webhookRooms = grant.roomTags;
			try {
				await this.signInKeyless(socket, attachment, request, identity);
			} catch (error) {
				delete attachment.webhookUntil;
				delete attachment.webhookRooms;
				throw error;
			}
		});
	}

	/**
	 * `/webhook` (recipes/bot.md, owner controls): the sender's bot's webhooks
	 * (`bot_<owner>`), each with its url, `endpoint_id`, triggers, mode,
	 * state, and while `verifying` or `failing` its reason, in prose for
	 * people; `pause` stops them calling and their tokens signing in,
	 * keeping their settings (the bot's push_register then answers
	 * `paused`); `resume` verifies them again before they call; `remove`
	 * deletes them. Pausing or removing closes the bot's
	 * connections signed in with a call's token. `add` registers a webhook
	 * for the bot as its own `push_register` would (registerWebhook), for a
	 * bot that cannot send one, such as one that runs only when called; the
	 * notice gives its `endpoint_id`, which the bot needs to answer the
	 * verification, and adding the same url again verifies it again,
	 * keeping the triggers and mode that the add leaves out. It
	 * counts against the bot's `registersPerUserMinute`. Shown in a
	 * `~private` notice.
	 */
	private webhookCommand(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, args: WebhookArgs): void {
		// A waiting account's bot neither signs in nor is called (ownerWaiting): nothing to manage until it is welcomed in.
		if (this.restricted(attachment)) throw { name: "denied", message: "Accounts waiting in the lobby can't manage webhooks until an admin or mod welcomes them in" } satisfies ProtocolError;
		const webhooks = this.store.webhooks!;
		const botId = BOT_ID_PREFIX + attachment.userId!;
		const now = nowMs();
		if (args.action === "add") {
			// Counted before anything is read or checked, as push_register's are, so refused adds count too.
			if (!this.pushRegisters.take(botId, now)) {
				throw { name: "retry_after", message: "Push registrations limited", data: { retry_after: this.pushRegisters.retry(botId, now) ?? 1 } } satisfies ProtocolError;
			}
			// The owner's own bot: only /invite-bot makes `bot_<owner>`, which holds the role `bot` (no other user_id starts `bot_`).
			if (!this.store.accounts.get(botId)?.roles.includes("bot")) throw { name: "invalid_params", message: "You do not have a bot yet. Use /invite-bot to create a bot account" } satisfies ProtocolError;
			// A url the bot already holds keeps the triggers and mode that the add leaves out, so adding it again only verifies it again.
			let held: WebhookRecord | undefined;
			try {
				const href = new URL(args.url).href;
				held = webhooks.of(botId, now).find((hook) => hook.url === href);
			} catch {
				// Not a URL: registerWebhook refuses it.
			}
			const triggers = args.triggers ?? (held ? webhookTriggerNames(held.triggers) : undefined);
			const mode = args.mode ?? held?.mode;
			// Its filters (ext:push_filters), which only the bot's push_register sets, are kept while it keeps their trigger.
			const keep = held?.filters?.reactions && triggers?.includes("reactions") ? held.filters : undefined;
			const params = { url: args.url, ...(triggers ? { triggers } : {}), ...(mode ? { mode } : {}), ...(keep ? { ext: { push_filters: keep } } : {}) };
			const { hook, verify } = this.registerWebhook(webhooks, botId, params, attachment.endpoint ?? `wss://${this.config.serverHost}/`, this.store.accounts.get(botId)?.roles ?? []);
			const next = hook.state === "paused"
				? "It stays paused: `/webhook resume` verifies it again."
				: verify
					? "The server verifies the url now. Until the bot answers with this endpoint_id, the verification fails, so once the bot has it, run this command again."
					: "It is verified, so it is not verified again.";
			this.sendNotice(socket, roomId, `Registered ${hook.url} for your bot (\`${botId}\`): ${hook.state}, called for ${webhookTriggerNames(hook.triggers).join(", ")}${webhookFiltersText(hook)}, mode ${hook.mode}. Its \`endpoint_id\` is \`${hook.endpointId}\`: the bot answers the verification with it, so give it to the bot. ${next}`);
			this.reply(socket, request, {});
			this.startWebhook(hook, verify);
			return;
		}
		const action = args.action;
		const hooks = webhooks.of(botId, now);
		if (!hooks.length) {
			this.sendNotice(socket, roomId, `Your bot (\`${botId}\`) has no webhook. \`/webhook add <url>\` registers one, as the bot's \`push_register\` of kind \`webhook\` does.`);
			this.reply(socket, request, {});
			return;
		}
		const lines: string[] = [];
		for (const hook of hooks) {
			// The owner's pause, with no reason, also over a stop for failures (webhookStopped), which registering again would end.
			if (action === "pause" && hook.state !== "paused") webhooks.update({ userId: botId, endpointId: hook.endpointId, state: "paused", reason: null, failures: 0, now });
			if (action === "resume" && webhookState(hook) === "paused") {
				// A fresh verification, whose own failures alone are its reason.
				const resumed = webhooks.update({ userId: botId, endpointId: hook.endpointId, state: "verifying", reason: null, failures: 0, now });
				if (resumed) this.ctx.waitUntil(this.verifyWebhook(resumed));
			}
			if (action === "remove") webhooks.forget({ userId: botId, endpointId: hook.endpointId, now });
		}
		if (action === "remove") this.pruneWebhookQueues();
		this.resumeWebhookVerifications();
		if (action === "pause" || action === "remove") {
			for (const peer of this.connectionsOf(botId)) {
				const state = connectionAttachment(peer);
				if (state?.webhookUntil !== undefined) this.closePolicy(peer, state, 1008, action === "pause" ? "Webhook paused by the bot's owner" : "Webhook removed by the bot's owner");
			}
		}
		const verb = { show: "", pause: "Paused. ", resume: "Resumed; each is verified again before it calls. ", remove: "Removed. " }[action];
		for (const hook of action === "remove" ? hooks : webhooks.of(botId, now)) {
			// The reason as prose, for people: "delivery: HTTP 503 from the URL" reads "the last delivery failed: HTTP 503 from the URL".
			const reason = webhookReason(hook);
			const split = reason?.indexOf(": ") ?? -1;
			const why = reason === undefined ? "" : split > 0 ? `; the last ${reason.slice(0, split)} failed: ${reason.slice(split + 2)}` : `; ${reason}`;
			const state = webhookStopped(hook) ? "paused after its calls failed, until the bot registers it again or you resume it" : hook.state;
			lines.push(`- ${hook.url} (\`${hook.endpointId}\`): ${state}, called for ${webhookTriggerNames(hook.triggers).join(", ")}${webhookFiltersText(hook)}, mode ${hook.mode}${why}`);
		}
		this.sendNotice(socket, roomId, [`${verb}Your bot's webhooks (\`${botId}\`):`, ...lines].join("\n"));
		this.reply(socket, request, {});
	}

	/**
	 * Wakes those a registered user's new message concerns (§4.9): the users
	 * its `body.mentions` lists (scope `mentions`), the author of the
	 * message it replies to (scope `replies`, one metered lookup), a private
	 * room's members (scope `private`), and the moderators who kept `joined`
	 * (Store.joinedWakers, one metered read; the claim wakes only those in
	 * the room); a guest's message (`pushes` false) wakes no one, and only
	 * calls webhooks (webhookFor), as every new message does. The
	 * candidates, the replied-to author first so mentions cannot crowd them
	 * out, then mentions in order, private members, and `joined` last, so it
	 * crowds out nothing, deduplicated
	 * with their reasons combined, are users other than the sender (and not
	 * guests) with no attended connection (see attended), at most
	 * MAX_PUSH_CANDIDATES. Store.claimPushes then wakes up to
	 * `wakesPerMessage` of those with live registrations for one of their
	 * reasons, at most once a `coalesceSeconds` per room, within the sender's
	 * and the server's daily allowances. Every room is visible to everyone,
	 * so a mention or reply anywhere counts, joined or not. The candidates
	 * first wait `pushDelaySeconds` (§4.9's suggested convention, see
	 * pendingWakes); those still unattended then are pushed. Pushes go out
	 * after the result, kept alive with waitUntil. A failure here is logged
	 * and never touches the post. Only logged messages wake anyone: a
	 * transient notice (no `message_id`, such as a `~private` command reply)
	 * is never pushed (§4.9), and never reaches here.
	 */
	private wakeFor(message: MessageSnapshot, pushes = true, older?: OlderReference): void {
		// The replied-to author, looked up once for pushes and webhooks, and only when one needs it: found already,
		// for a message below the hot floor (olderReference).
		let author: string | null | undefined;
		const replyAuthor = (): string | null => {
			if (author !== undefined) return author;
			author = null;
			const replyTo = message.reply_to?.message_id;
			if (replyTo === undefined) return author;
			if (older?.message_id === replyTo) return (author = older.author_id);
			try {
				author = this.store.messages.author(replyTo, nowMs());
			} catch (error) {
				console.warn(JSON.stringify({ event: "push_reply_lookup_failed", reason: errorToProtocol(error).message }));
			}
			return author;
		};
		this.webhookFor(message, replyAuthor);
		const push = this.store.push;
		if (!pushes || !push || !PUSH_POLICY || !message.message_id || !message.log_id) return;
		const now = nowMs();
		const sender = message.from.user_id;
		const reasons = new Map<string, number>();
		// Attended users are held instead: pushed if they go idle without having been back since (holdWake).
		const held = new Map<string, number>();
		const consider = (userId: unknown, reason: number) => {
			// Nor a remote user (ext:remote, an `@` in its `user_id`): it has no push registration here, and would take a local user's place.
			if (typeof userId !== "string" || userId === sender || userId.startsWith("guest_") || isRemoteForm(userId)) return;
			for (const map of [reasons, held]) {
				const known = map.get(userId);
				if (known !== undefined) return void map.set(userId, known | reason);
			}
			if (!this.attended(userId, now)) {
				if (reasons.size < MAX_PUSH_CANDIDATES) reasons.set(userId, reason);
			} else if (held.size < MAX_PUSH_CANDIDATES) held.set(userId, reason);
		};
		if (message.reply_to?.message_id !== undefined) consider(replyAuthor(), WAKE_SCOPES.replies);
		const mentions = message.body?.mentions;
		if (Array.isArray(mentions)) for (const userId of mentions) consider(userId, WAKE_SCOPES.mentions);
		// Every member of a private room may wake for it (`private`, §4.9.2); claimPushes
		// wakes only members there, for whatever reason they were considered.
		if (isPrivateRoomId(message.room_id)) {
			try {
				// This server's own members alone: a remote user (ext:remote) is pushed on its own server, if at all.
				for (const userId of this.store.rooms.localMemberIds(message.room_id, MAX_PUSH_CANDIDATES, now)) consider(userId, WAKE_SCOPES.private);
			} catch (error) {
				console.warn(JSON.stringify({ event: "push_members_lookup_failed", reason: errorToProtocol(error).message }));
			}
		}
		// Moderators may wake for every message in a room they joined (`joined`, §4.9.2,
		// JOINED_WAKE_ROLES); claimPushes checks the role and the membership.
		try {
			for (const userId of push.joinedWakers(now)) consider(userId, WAKE_SCOPES.joined);
		} catch (error) {
			console.warn(JSON.stringify({ event: "push_joined_lookup_failed", reason: errorToProtocol(error).message }));
		}
		// `joined` is not held: what came while a moderator was there, they could see,
		// and a busy room would otherwise crowd their mentions out of what is held.
		for (const [userId, reason] of held) if (reason & ~WAKE_SCOPES.joined) this.holdWake(userId, message, reason & ~WAKE_SCOPES.joined, now);
		if (reasons.size) this.scheduleWake(message, reasons);
	}

	/**
	 * Pushes a message's wake for `reasons` once `pushDelaySeconds` is over
	 * (see pendingWakes), with the message as it is then (keepReasons), or at
	 * once without a wait.
	 */
	private scheduleWake(message: MessageSnapshot, reasons: Map<string, number>, others?: HeldOther[]): void {
		const wake: PendingWake = { message, reasons, ...(others ? { others } : {}) };
		const delay = this.config.pushDelaySeconds * 1_000;
		// Past the bound, a wake goes at once, as it would with no wait.
		if (delay === 0 || this.pendingWakes.size >= MAX_PENDING_WAKES) {
			this.sendWake(wake);
			return;
		}
		wake.timer = setTimeout(() => {
			this.pendingWakes.delete(wake);
			const now = nowMs();
			for (const userId of [...wake.reasons.keys()]) if (this.attended(userId, now)) wake.reasons.delete(userId);
			if (!wake.reasons.size) return;
			// The message as it is now: one deleted, expired, or gone with its
			// room during the wait is not pushed, and an edit is pushed as edited.
			const current = this.heldMessage(message.message_id, now);
			if (!current) return;
			if (current.log_id !== message.log_id && !wake.others) this.keepReasons(wake.reasons, message, current);
			if (wake.reasons.size) this.sendWake({ ...wake, message: current });
		}, delay);
		this.pendingWakes.add(wake);
	}

	/**
	 * Narrows a wake's reasons to what an edit made during the wait left: a
	 * mention only for a user it still mentions, a reply only while it still
	 * replies to the same message; `private` and `joined` stay, as the room
	 * does. Users left with no reason are dropped.
	 */
	private keepReasons(reasons: Map<string, number>, before: MessageSnapshot, after: MessageSnapshot): void {
		const mentions = new Set(Array.isArray(after.body?.mentions) ? after.body.mentions : []);
		const sameReply = after.reply_to?.message_id === before.reply_to?.message_id;
		for (const [userId, reason] of reasons) {
			const kept = (mentions.has(userId) ? reason & WAKE_SCOPES.mentions : 0) | (sameReply ? reason & WAKE_SCOPES.replies : 0) | (reason & (WAKE_SCOPES.private | WAKE_SCOPES.joined));
			if (kept) reasons.set(userId, kept);
			else reasons.delete(userId);
		}
	}

	/**
	 * Pushes a wake; for held wakes released together, one whose message
	 * wakes no one (its room muted, or woken for within `coalesceSeconds`)
	 * falls back to the next newest of `others`.
	 */
	private sendWake(wake: PendingWake): void {
		let message: MessageSnapshot | null = wake.message;
		let reasons = wake.reasons;
		const others = [...(wake.others ?? [])];
		while (message) {
			if (this.pushWake(message, reasons) || !others.length) return;
			message = null;
			while (!message && others.length) {
				const [messageId, , held] = others.shift()!;
				const next = this.heldMessage(messageId, nowMs());
				if (!next) continue;
				// Held wakes are one user's: the next stands in with its own reasons, as it reads now.
				reasons = new Map([...wake.reasons.keys()].flatMap((userId) => {
					const why = stillMentioned(next, userId, held);
					return why ? [[userId, why] as [string, number]] : [];
				}));
				if (reasons.size) message = next;
			}
		}
	}

	/**
	 * Drops a user from the wakes waiting to push (pendingWakes): all of them
	 * when they come back (`idle: false`); `roomId`'s when they post there;
	 * and its messages up to `through` when their read cursor passes them
	 * (§4.9.3's suggested convention), which their client sends only for
	 * what was on screen. For held wakes released together (`others`), the
	 * messages seen go, and if the newest is one, the next left waits in its
	 * place (scheduleHeld).
	 */
	private dropWakes(userId: string, roomId?: string, through?: string): void {
		const seen = (messageId: string, room: string) =>
			roomId === undefined || (room === roomId && (through === undefined || Number(messageId) <= Number(through)));
		for (const wake of [...this.pendingWakes]) {
			const reasons = wake.reasons.get(userId);
			if (reasons === undefined) continue;
			if (wake.others && roomId !== undefined) wake.others = wake.others.filter(([messageId, room]) => !seen(messageId, room));
			if (!seen(wake.message.message_id, wake.message.room_id)) continue;
			wake.reasons.delete(userId);
			if (wake.reasons.size) continue;
			clearTimeout(wake.timer);
			this.pendingWakes.delete(wake);
			if (roomId !== undefined && wake.others?.length) this.scheduleHeld(userId, wake.others, nowMs());
		}
	}

	/**
	 * Keeps a wake an attended user was passed over for on each of their
	 * connections (`held`), so that if they go idle without having been back
	 * since it came, it is pushed then (releaseHeld), as chat apps push what
	 * arrived after you left. Attachments only, no SQL.
	 */
	private holdWake(userId: string, message: MessageSnapshot, reasons: number, now: number): void {
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			const kept = (state.held ?? []).filter(([messageId, , , at]) => messageId !== message.message_id && at > now - HELD_WAKE_SECONDS * 1_000);
			state.held = [...kept, [message.message_id, message.room_id, reasons, now] as HeldWake].slice(-MAX_HELD_WAKES);
			try {
				writeAttachment(peer, state);
			} catch {
				// Past the attachment's budget: the connection holds none rather than fail.
				delete state.held;
				writeAttachment(peer, state);
			}
		}
	}

	/**
	 * Forgets a user's held wakes (holdWake): `roomId`'s when they post there,
	 * which shows they saw it, or its messages up to `through` when their
	 * read cursor passes them; or all of them.
	 */
	private dropHeld(userId: string, roomId?: string, through?: string): void {
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state?.held) continue;
			const kept = roomId === undefined ? [] : state.held.filter(([messageId, room]) =>
				room !== roomId || (through !== undefined && Number(messageId) > Number(through)));
			if (kept.length === state.held.length) continue;
			if (kept.length) state.held = kept;
			else delete state.held;
			writeAttachment(peer, state);
		}
	}

	/**
	 * Zeroes a registered user's `unread` (Store.clearPushUnread) as they
	 * come back, when a push counted it up since it was last zeroed: any of
	 * their connections holds `unreadOwed`. Otherwise no SQL. A failure
	 * leaves it owed, for the next time.
	 */
	private clearUnread(state: ConnectionAttachment): void {
		const userId = state.userId;
		const push = this.store.push;
		if (!push || state.tier !== "registered" || !userId) return;
		if (!state.unreadOwed && !this.connectionsOf(userId).some((peer) => connectionAttachment(peer)?.unreadOwed)) return;
		let zeroed: boolean;
		try {
			zeroed = push.clearUnread(userId, nowMs());
		} catch (error) {
			console.warn(JSON.stringify({ event: "push_unread_clear_failed", reason: errorToProtocol(error).message }));
			return;
		}
		// The caller's copy too, so writing it back does not owe it again.
		delete state.unreadOwed;
		this.markUnreadOwed(userId, false);
		// The count went to 0: a change the trigger `unread` selects (§4.9.2).
		if (zeroed) this.noteUnreadChange(userId);
	}

	/** Sets or clears `unreadOwed` on all of a user's connections: attachments only. */
	private markUnreadOwed(userId: string, owed: boolean): void {
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state || !!state.unreadOwed === owed) continue;
			if (owed) state.unreadOwed = true;
			else delete state.unreadOwed;
			writeAttachment(peer, state);
		}
	}

	/**
	 * When a user's last attended connection goes idle, pushes the wakes they
	 * were held for (holdWake) that came after they were last attended: the
	 * latest `idleAt` of their connections, which `idle` dates back
	 * (§4.5.3), and no further back than HELD_WAKE_SECONDS. An `idle: 0`
	 * dates it to now, so it pushes none of them. Each goes through the usual
	 * wait and claim (scheduleWake), with the message as it is now; one since
	 * deleted or expired is not pushed. Their held wakes are then forgotten.
	 */
	private releaseHeld(userId: string, now: number): void {
		const states = this.liveStatesOf(userId);
		if (!states.some(({ state }) => state.held?.length)) return;
		if (states.some(({ socket, state }) => this.attendedConnection(socket, state, now))) return;
		const attendedUntil = Math.max(now - HELD_WAKE_SECONDS * 1_000, ...states.map(({ state }) => state.idleAt ?? state.frameTimes[state.frameTimes.length - 1] ?? 0));
		const due = new Map<string, { at: number; roomId: string; why: number }>();
		for (const { state } of states) {
			for (const [messageId, roomId, why, at] of state.held ?? []) {
				if (at <= attendedUntil) continue;
				const kept = due.get(messageId);
				due.set(messageId, { at: Math.max(kept?.at ?? 0, at), roomId, why: (kept?.why ?? 0) | why });
			}
		}
		this.dropHeld(userId);
		// One push for them all, as each push costs: the newest; the rest stand by in case it wakes no one.
		// At most MAX_HELD_WAKES of them, so the lookups and claims a release may try stay bounded.
		const ids = [...due].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_HELD_WAKES).map(([messageId, { roomId, why }]): HeldOther => [messageId, roomId, why]);
		this.scheduleHeld(userId, ids, now);
	}

	/**
	 * Schedules held wakes released together (releaseHeld) as one: the first
	 * of `ids` whose message is still there (one metered lookup each), the
	 * rest standing by (`others`).
	 */
	private scheduleHeld(userId: string, ids: HeldOther[], now: number): void {
		const rest = [...ids];
		while (rest.length) {
			const [messageId, , held] = rest.shift()!;
			const message = this.heldMessage(messageId, now);
			const why = message ? stillMentioned(message, userId, held) : 0;
			if (!message || !why) continue;
			this.scheduleWake(message, new Map([[userId, why]]), rest);
			return;
		}
	}

	/** A held wake's message as it is now (one metered lookup), or null when gone, deleted, or unreadable. */
	private heldMessage(messageId: string, now: number): MessageSnapshot | null {
		const push = this.store.push;
		if (!push) return null;
		try {
			const message = push.message(messageId, now);
			return message && !message.deleted ? message : null;
		} catch (error) {
			console.warn(JSON.stringify({ event: "push_held_lookup_failed", reason: errorToProtocol(error).message }));
			return null;
		}
	}

	/**
	 * The server's tier now, least to most refused, with why: account stop
	 * (Cloudflare usage reached its stop line), exhausted (a foreground SQL or
	 * frame ceiling all but spent today: the ledger refuses a reservation
	 * before a share reaches 1), degraded (one at DEGRADE_SHARE), else open;
	 * and the open breakers. The tier is null while today's budget is not in
	 * memory (before the day's first reservation, or just after an overrun's
	 * charge), so callers keep the one they had.
	 */
	private currentTier(now: number): { tier: ServerTier | null; reasons: string[]; breakers: Record<string, number> } {
		const breakers = this.store.ops.accountingGuard(now).breakers;
		const paused = this.pausedUntil(now);
		const record = this.attackPauseRecord;
		if (paused && record) {
			const repeat = record.count > 1 ? `, pause ${record.count} today` : "";
			return { tier: "paused", reasons: [`${ATTACK_TRIGGER_LABEL[record.trigger] ?? record.trigger}: ${record.summary}`, `held until ${utcMinute(paused)}${repeat}`], breakers };
		}
		if (this.accountUsage.stops(now)) {
			const snapshot = this.accountUsage.snapshot;
			const reached = snapshot ? snapshotReasons(snapshot) : [];
			const lead = this.config.billCap ? "Cloudflare bill cap reached" : "Cloudflare usage reached";
			return { tier: "account_stop", reasons: [`${lead}: ${reached.length ? reached.join(", ") : "a stop line"}`], breakers };
		}
		const shares = this.store.ops.budgetShares(now);
		if (!shares) return { tier: null, reasons: [], breakers };
		const named: Array<[string, number]> = [["foreground SQL reads", shares.reads], ["foreground SQL writes", shares.writes], ["frames", shares.frames]];
		const highest = Math.max(...named.map(([, share]) => share));
		const tier: ServerTier = highest >= EXHAUSTED_SHARE ? "exhausted" : highest >= DEGRADE_SHARE ? "degraded" : "open";
		const reasons = tier === "open" ? [] : named.filter(([, share]) => share >= DEGRADE_SHARE).map(([name, share]) => `${name} at ${Math.round(share * 100)}% of today's ceiling`);
		return { tier, reasons, breakers };
	}

	/**
	 * Evaluates the tier at most once a minute (evaluateTier): on frames and
	 * alarms, never on a connection attempt, whose refusals must cost no SQL.
	 */
	private maybeEvaluateTier(now: number): void {
		if (now - this.tierCheckedAt < 60_000) return;
		this.evaluateTier(now);
	}

	/**
	 * Announces every change since the last announcement: the tier, and each
	 * breaker opening or closing, in a public post in `general` mentioning
	 * every admin (notifyAdmins). The record of what was announced is kept in
	 * storage, so a wake does not announce again what was already told; a
	 * change while nobody is connected is told at the next event or alarm.
	 */
	private evaluateTier(now: number): void {
		this.tierCheckedAt = now;
		let state: ReturnType<ApronDemoServer["currentTier"]>;
		try {
			state = this.currentTier(now);
			if (!this.announcedTier) {
				const raw = this.store.ops.announcedTier(now);
				let parsed: { tier?: unknown; breakers?: unknown } = {};
				try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* a bad record starts from open */ }
				const tier = typeof parsed.tier === "string" && parsed.tier in TIER_LABEL ? parsed.tier as ServerTier : "open";
				const breakers = Array.isArray(parsed.breakers) ? parsed.breakers.filter((op): op is string => typeof op === "string") : [];
				this.announcedTier = { tier, breakers };
			}
		} catch (error) {
			console.warn(JSON.stringify({ event: "tier_evaluation_failed", message: error instanceof Error ? error.message : String(error) }));
			return;
		}
		const before = this.announcedTier;
		// Unknown (budget not in memory): the tier stays as announced, and breakers are still compared.
		const tier = state.tier ?? before.tier;
		const open = Object.keys(state.breakers).sort();
		const notices: TriggerNotice[] = [];
		if (tier !== before.tier) notices.push({ kind: "tier", from: before.tier, to: tier, reasons: state.reasons });
		for (const operation of open) if (!before.breakers.includes(operation)) notices.push({ kind: "breaker", operation, open: true, until: state.breakers[operation] });
		for (const operation of before.breakers) if (!open.includes(operation)) notices.push({ kind: "breaker", operation, open: false });
		if (!notices.length) return;
		this.announcedTier = { tier, breakers: open };
		try { this.store.ops.setAnnouncedTier(JSON.stringify(this.announcedTier), now); } catch { /* told again after a wake, rather than not at all */ }
		if (tier !== before.tier) recordMetric(this.runtimeEnv.METRICS, "tier", [tier, before.tier]);
		for (const notice of notices) this.announce(notice);
	}

	/** When the attack pause holds until, if it holds at `now`; else 0. Its record is read as the instance starts. */
	private pausedUntil(now: number): number {
		if (!this.config.attackPause) return 0;
		if (this.attackPauseRecord === undefined) {
			try {
				this.attackPauseRecord = parseAttackPause(this.store.admission.attackPause());
			} catch {
				// Unreadable: not paused, and read again at the next event.
				return 0;
			}
		}
		const until = this.attackPauseRecord?.until ?? 0;
		return until > now ? until : 0;
	}

	/**
	 * Checks the database's size against the storage alert at most once an
	 * hour an instance (DATABASE_SIZE_METRIC_MS), and records it in the
	 * `db_bytes` metric from a full alarm, at most as often, so its trend
	 * toward the storage watermarks shows in npm run usage:report long before
	 * they refuse anything. Only full alarms record it: a wake from
	 * hibernation starts a new instance, so an hourly limit in memory alone
	 * let nearly every light alarm record it, hundreds a day. Reading the
	 * size is a property of the SQL handle: no query.
	 */
	private checkDatabaseSize(now: number, full: boolean): void {
		const check = now - this.databaseSizeCheckedAt >= DATABASE_SIZE_METRIC_MS;
		const record = full && now - this.databaseSizeRecordedAt >= DATABASE_SIZE_METRIC_MS;
		if (!check && !record) return;
		const size = this.store.ops.databaseSize();
		if (size === null) return;
		if (record) {
			this.databaseSizeRecordedAt = now;
			recordMetric(this.runtimeEnv.METRICS, "db_bytes", [], size);
		}
		if (check) {
			this.databaseSizeCheckedAt = now;
			this.maybeAlertStorage(size, now);
		}
	}

	/**
	 * Tells the admins once the database passes STORAGE_ALERT_SHARE of its
	 * high-water mark (where posting is refused), from the hourly size reading
	 * above, so it costs no query. Told once: the flag is kept in `_meta`,
	 * written only when it flips, and read once an instance; it is armed again
	 * once the size falls under STORAGE_REARM_SHARE. Never throws.
	 */
	private maybeAlertStorage(size: number, now: number): void {
		try {
			const highWaterBytes = this.config.limits.databaseHighWaterBytes;
			const rearmBytes = Math.floor(highWaterBytes * STORAGE_REARM_SHARE);
			this.storageAlerted ??= this.store.ops.storageAlerted();
			if (!this.storageAlerted && size >= highWaterBytes * STORAGE_ALERT_SHARE) {
				this.storageAlerted = true;
				try { this.store.ops.setStorageAlerted(true, now); } catch { /* told again after a wake, rather than not at all */ }
				console.warn(JSON.stringify({ event: "storage_alert", bytes: size, high_water_bytes: highWaterBytes }));
				this.announce({ kind: "storage", bytes: size, highWaterBytes, rearmBytes });
			} else if (this.storageAlerted && size < rearmBytes) {
				this.store.ops.setStorageAlerted(false, now);
				this.storageAlerted = false;
			}
		} catch (error) {
			console.warn(JSON.stringify({ event: "storage_alert_failed", message: error instanceof Error ? error.message : String(error) }));
		}
	}

	/**
	 * Tells the admins once a `room_set` is refused because long room
	 * descriptions filled roomMetadataTotalBytes, naming the public rooms
	 * holding the most past the minimum, from what the save's own check read
	 * (Store.takeRoomNotesCheck), so it costs no query. Told once, as the
	 * storage alert is: the flag is kept in `_meta`, written only when it
	 * flips, and read once an instance; a later committed save whose check
	 * saw the total under ROOM_NOTES_REARM_SHARE arms it again (`committed`:
	 * a save rolled back after its check saw a total that never was). Never
	 * throws.
	 */
	private maybeAlertRoomNotes(now: number, committed: boolean): void {
		try {
			const check = this.store.ops.takeRoomNotesCheck();
			if (!check) return;
			// The store's limits, which the check applied (asStoreConfig sets them from the plan).
			const limits = this.store.ops.config;
			const rearmBytes = Math.floor(limits.roomMetadataTotalBytes * ROOM_NOTES_REARM_SHARE);
			this.roomNotesAlerted ??= this.store.ops.roomNotesAlerted();
			if (check.full && !this.roomNotesAlerted) {
				this.roomNotesAlerted = true;
				try { this.store.ops.setRoomNotesAlerted(true, now); } catch { /* told again after a wake, rather than not at all */ }
				console.warn(JSON.stringify({ event: "room_notes_alert", bytes: check.total, limit_bytes: limits.roomMetadataTotalBytes }));
				this.announce({
					kind: "room_notes", totalBytes: check.total, limitBytes: limits.roomMetadataTotalBytes, ceilingBytes: MAX_ROOM_METADATA_TOTAL_LIMIT,
					minBytes: limits.roomMetadataMinBytes, rearmBytes, rooms: check.rooms ?? [],
				});
			} else if (committed && !check.full && this.roomNotesAlerted && check.total < rearmBytes) {
				this.store.ops.setRoomNotesAlerted(false, now);
				this.roomNotesAlerted = false;
			}
		} catch (error) {
			console.warn(JSON.stringify({ event: "room_notes_alert_failed", message: error instanceof Error ? error.message : String(error) }));
		}
	}

	/** Counts a billed event toward the burn meter, then weighs it (maybeCheckBurn). */
	private noteBurn(kind: BurnKind, count = 1, refused = 0): void {
		const now = nowMs();
		// Every fetch, message and alarm passes here: repeats held over a finished window are written.
		this.refusals.flush(now);
		this.burn.note(kind, now, count, refused);
		this.maybeCheckBurn(now);
	}

	/**
	 * Weighs the burn meter at most every `checkEveryMs`, never while paused:
	 * an attack pauses the server (pauseForAttack); a heavy burn of mostly
	 * admitted traffic tells the admins at most once an hour. Never throws.
	 */
	private maybeCheckBurn(now: number): void {
		if (now - this.burnCheckedAt < BURN_POLICY.checkEveryMs) return;
		this.burnCheckedAt = now;
		try {
			if (this.pausedUntil(now)) return;
			const decision = this.burn.decide(now);
			if (decision.action === "pause" && this.config.attackPause) {
				this.pauseForAttack(decision.trigger, burnSummary(decision.window), now);
			} else if (decision.action !== "none" && now - this.burnAlertedAt >= BURN_POLICY.alertEveryMs) {
				this.burnAlertedAt = now;
				const summary = burnSummary(decision.window);
				console.warn(JSON.stringify({ event: "burn_alert", summary, attack: decision.action === "pause" }));
				recordMetric(this.runtimeEnv.METRICS, "burn", [summary], decision.window.usdPerHour);
				this.announce({ kind: "burn", summary, ...(decision.action === "pause" ? { paused: false as const } : {}) });
			}
		} catch (error) {
			console.warn(JSON.stringify({ event: "burn_check_failed", message: error instanceof Error ? error.message : String(error) }));
		}
	}

	/**
	 * The attack pause: refuses everything for a hold (30 minutes, doubling
	 * with each pause that UTC day), closes every connection, admins' too,
	 * turns on the edge stop held as long (setAttackStop: the budget guard
	 * keeps it on until then), and announces the `paused` tier. The record is
	 * kept in storage so a wake stays paused; an instance that cannot write it
	 * holds it in memory. The pause ends by itself; the guard lifts the edge
	 * stop once the hold has passed and the bill is under its cap.
	 */
	private pauseForAttack(trigger: AttackTrigger, summary: string, now: number): void {
		this.pausedUntil(now);
		const previous = this.attackPauseRecord;
		const day = utcDay(now);
		const count = previous?.day === day ? previous.count + 1 : 1;
		const hold = attackHoldMs(count);
		const record: AttackPause = { day, count, until: now + hold, trigger, summary };
		this.attackPauseRecord = record;
		try { this.store.admission.setAttackPause(JSON.stringify(record), now); } catch { /* held in memory for this instance */ }
		console.warn(JSON.stringify({ event: "attack_paused", trigger, summary, count, until: new Date(record.until).toISOString() }));
		recordMetric(this.runtimeEnv.METRICS, "attack", [trigger, summary], hold / 60_000);
		for (const peer of this.ctx.getWebSockets()) {
			const state = connectionAttachment(peer);
			if (state && !state.closing) this.closePolicy(peer as WebSocketConnection, state, 1013, ATTACK_CLOSE_REASON);
		}
		const env = this.runtimeEnv;
		this.ctx.waitUntil((async () => {
			let outcome: string;
			try { outcome = await setAttackStop(env, record.until, trigger, now); } catch { outcome = "rule_failed"; }
			// The object's own refusal still holds, but each request is still billed at the Worker.
			if (outcome !== "changed" && outcome !== "unchanged") this.announce({ kind: "edge_failed", outcome });
		})());
		this.evaluateTier(now);
	}

	/**
	 * Burn samples from an entry Worker isolate (sampleEntry): requests it
	 * answered without the object, scaled up, and how many it refused.
	 */
	noteEntrySamples(seen: number, refused: number): Promise<void> {
		this.stalls.event(() => this.awakeSnapshot());
		return this.stalls.track("handler", "rpc_samples", this.entrySamples(seen, refused));
	}

	private async entrySamples(seen: number, refused: number): Promise<void> {
		const bounded = (value: number) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 100_000_000) : 0;
		const now = nowMs();
		this.burn.note("rpc", now);
		this.burn.note("entry", now, bounded(seen), bounded(refused));
		this.maybeCheckBurn(now);
	}

	/** Posts a notice for the admins as the server's own work (ACTOR: no principal), after the event that raised it. */
	private announce(notice: TriggerNotice): void {
		this.ctx.waitUntil(ACTOR.run(() => [], () => notifyTrigger(notice, { admins: (text) => this.notifyAdmins(text) })));
	}

	/**
	 * Posts `text` in `general` as the admin user, mentioning every other
	 * user with the `admin` role (at most MAX_ALERT_ADMINS), and pushes it to
	 * them at once, attended or not, skipping the wait: a mention is how the
	 * protocol lets a server reach a phone (§4.9.3). Its storage work runs in
	 * Store.alert, so neither an exhausted budget nor closed accounting stops
	 * it. Called through notifyTrigger, which catches what this throws; the
	 * budget guard calls it over RPC, which the edge stop does not block.
	 */
	async notifyAdmins(text: string): Promise<void> {
		// Caught inside, so a failed alert never takes runMutation's way out of
		// an uncertain commit, closing every socket: under the edge stop, the
		// sockets already open are the only ones that still work.
		let failure: unknown;
		await this.runMutation(async () => {
			try {
				const now = nowMs();
				const admins = this.store.ops.alert(() => {
					const ensured = this.store.accounts.ensureAdmin({ userId: ADMIN_USER_ID, name: ADMIN_USER_NAME, now, ipKey: ALERT_IP_KEY });
					for (const record of ensured.broadcasts) this.broadcastRecord(record);
					return this.store.accounts.withRole("admin", MAX_ALERT_ADMINS, now).filter((userId) => userId !== ADMIN_USER_ID);
				});
				// The notice first, so a push's shortened text still shows it.
				const mentioned = admins.length ? `${text}\n\n${admins.map((userId) => `@${userId}`).join(" ")}` : text;
				const body = { text: mentioned, format: "markdown", ...(admins.length ? { mentions: admins } : {}) };
				const pushed = this.store.ops.alert(() => {
					const result = this.store.messages.mutate({
						userId: ADMIN_USER_ID, tier: "registered", ipKey: ALERT_IP_KEY, method: "message", now, system: true,
						params: { room_id: ROOM_ID, body }, identity: { user_id: ADMIN_USER_ID, name: ADMIN_USER_NAME, tier: "registered" },
					});
					for (const record of result.broadcasts) this.broadcastRecord(record);
					return !!result.message && admins.length > 0 && !!this.config.push && this.pushWake(result.message, new Map(admins.map((userId) => [userId, WAKE_SCOPES.mentions])), true);
				});
				// `pushed: false` with admins: none had a registration that a mute or `dnd` left.
				console.warn(JSON.stringify({ event: "admins_notified", admins: admins.length, pushed }));
				recordMetric(this.runtimeEnv.METRICS, "admins_notified", [pushed ? "pushed" : "not_pushed"], admins.length);
			} catch (error) {
				failure = error;
			}
		});
		if (failure !== undefined) throw failure;
	}

	/**
	 * Claims and sends one message's wake for `reasons` (see wakeFor).
	 * Whether that settled it: something was claimed, or an allowance is
	 * spent, so another message would not do.
	 */
	private pushWake(message: MessageSnapshot, reasons: ReadonlyMap<string, number>, alert = false): boolean {
		const vapid = this.config.push;
		const push = this.store.push;
		const policy = PUSH_POLICY;
		if (!vapid || !push || !policy) return true;
		const now = nowMs();
		const sender = message.from.user_id;
		const candidates: PushCandidate[] = [...reasons].map(([userId, reason]) => ({ userId, reasons: reason }));
		let claimed: ReturnType<Push["claim"]>;
		try {
			// PUSH_HOSTS as configured now: a registration made under a wider list
			// is passed over before it takes a wake or a push.
			const hosts = this.config.pushHosts;
			claimed = push.claim({ senderId: sender, roomId: message.room_id, candidates, allowed: (url) => pushEndpointError(url, hosts) === null, now, alert });
		} catch (error) {
			console.warn(JSON.stringify({ event: "push_claim_failed", reason: errorToProtocol(error).message }));
			return true;
		}
		if (claimed.skipped) console.warn(JSON.stringify({ event: "push_allowance_reached", skipped: claimed.skipped }));
		// Their `unread` counted up: the next time they come back zeroes it again.
		const counted = new Set(claimed.subscriptions.filter((subscription) => subscription.counted).map((subscription) => subscription.userId));
		for (const userId of counted) this.markUnreadOwed(userId, true);
		this.unreadClaims += counted.size;
		if (claimed.subscriptions.length) {
			const payloads = new Map<string, string>();
			const payloadFor = (subscription: ClaimedPush): string => {
				// A registration only its trigger `unread` selects gets the count without the message (§4.9.3).
				const countOnly = subscription.reasons === 0;
				const key = JSON.stringify([subscription.pushId ?? null, subscription.unread ?? null, countOnly]);
				let payload = payloads.get(key);
				if (payload === undefined) payloads.set(key, payload = countOnly ? unreadPayload(subscription.pushId, subscription.unread ?? 0) : pushPayload(message, subscription.pushId, subscription.unread));
				return payload;
			};
			// Mentions, replies and private rooms are messages for this user, so
			// `high`; one pushed only for `joined`, or with no message, is `normal` (§4.9.3).
			const sends = claimed.subscriptions.map((subscription) => ({
				subscription, payload: payloadFor(subscription), urgency: subscription.reasons === 0 || subscription.reasons === WAKE_SCOPES.joined ? "normal" as const : "high" as const,
				// A count alone replaces one not yet delivered (RFC 8030 Topic), so an older count never lands after it.
				...(subscription.reasons === 0 ? { topic: UNREAD_TOPIC } : {}),
			}));
			this.ctx.waitUntil(this.deliverPushes(push, sends, vapid, policy.ttlSeconds));
		}
		return claimed.subscriptions.length > 0 || claimed.skipped > 0;
	}

	/**
	 * Notes a change of a user's unread count that is not a message's
	 * (§4.9.2, trigger `unread`): the count zeroed as they came back, or,
	 * with `read`, their read cursor in a room they joined moved (§4.6),
	 * which the push carries (§4.9.3). Pushed to their registrations with
	 * the trigger whatever their attendance, mute or `dnd` (such a push
	 * carries no message; the read itself shows them back), and without the
	 * message wakes' wait. Coalesced per user: the first goes at once (after
	 * the frame that made it, so a read and the zeroing it caused go as
	 * one), and each next only once `unreadCoalesceSeconds` has passed since
	 * the last (`next`, kept on their connections, so hibernation does not
	 * reset it), with the count as it is then (servers MAY skip changes) and
	 * the latest read cursor of each room moved meanwhile: one push round a
	 * room, at most UNREAD_READS_PER_PUSH a time, the rest after the next
	 * wait; at most as many rooms wait as rounds are left today (and
	 * MAX_UNREAD_READS), the oldest going past that. Memory and attachments
	 * only, so a moved cursor costs no SQL; a user marked as holding no such
	 * registration, or whose pushes are spent for the day, is not even kept.
	 */
	private noteUnreadChange(userId: string, read?: { roomId: string; messageId: string }): void {
		const policy = PUSH_POLICY;
		if (!policy || !this.config.push || !this.store.push) return;
		const now = nowMs();
		let entry = this.unreadPushes.get(userId);
		if (!entry) {
			const mark = this.unreadMark(userId);
			if (mark.none) return;
			// The store's day can be ahead of this clock (Store effectiveNow), never behind: a spent day not past yet still stands.
			const today = mark.day !== undefined && mark.day >= utcDay(now);
			if (today && mark.left === 0) return;
			if (this.unreadPushes.size >= MAX_UNREAD_USERS) {
				// The longest waiting goes, its changes skipped: every entry here has a timer.
				const [oldest, dropped] = this.unreadPushes.entries().next().value!;
				clearTimeout(dropped.timer);
				this.unreadPushes.delete(oldest);
			}
			const cap = Math.min(MAX_UNREAD_READS, today && mark.left !== undefined ? mark.left : MAX_UNREAD_READS);
			this.unreadPushes.set(userId, entry = { next: mark.next ?? 0, reads: new Map(), cap });
		}
		if (read) {
			const waiting = entry.reads.get(read.roomId);
			// A cursor never goes back: another device's older one leaves the newer waiting.
			if (waiting === undefined || Number(read.messageId) > Number(waiting)) {
				entry.reads.delete(read.roomId);
				// Past what can still go today, the room waiting longest gives way.
				if (entry.reads.size >= Math.max(1, entry.cap)) entry.reads.delete(entry.reads.keys().next().value!);
				entry.reads.set(read.roomId, read.messageId);
			}
		}
		if (entry.timer === undefined) entry.timer = setTimeout(() => this.flushUnreadPushes(userId), Math.max(0, entry.next - now));
	}

	/**
	 * Pushes what waits for a user's `unread` registrations (noteUnreadChange):
	 * one round for each room whose read cursor waits, at most
	 * UNREAD_READS_PER_PUSH, each carrying `read`, or one round without it
	 * for a change of the count alone; each round goes to every registration
	 * with the trigger, with the count as it is now. Claimed and charged by
	 * Push.claimUnread (one reservation). Marks the user's connections
	 * (setUnreadMark) with when the next may go, the day's rounds left, or
	 * that they hold no such registration, so none of these costs SQL again
	 * until it changes. Never throws.
	 */
	private flushUnreadPushes(userId: string): void {
		const entry = this.unreadPushes.get(userId);
		if (!entry) return;
		entry.timer = undefined;
		const now = nowMs();
		const vapid = this.config.push;
		const push = this.store.push;
		const policy = PUSH_POLICY;
		if (!vapid || !push || !policy) {
			this.unreadPushes.delete(userId);
			return;
		}
		const rooms: Array<[string, string]> = [];
		for (const room of entry.reads) {
			if (rooms.length >= UNREAD_READS_PER_PUSH) break;
			rooms.push(room);
		}
		const asked = Math.max(1, rooms.length);
		let claim: UnreadPushClaim;
		try {
			const hosts = this.config.pushHosts;
			claim = push.claimUnread({ userId, rounds: asked, allowed: (url) => pushEndpointError(url, hosts) === null, now });
		} catch (error) {
			// Dropped, not retried: the next change pushes the count as it is then.
			console.warn(JSON.stringify({ event: "push_unread_claim_failed", reason: errorToProtocol(error).message }));
			this.unreadPushes.delete(userId);
			return;
		}
		if (!claim.holds) {
			this.setUnreadMark(userId, { ...this.unreadMark(userId), none: true });
			this.unreadPushes.delete(userId);
			return;
		}
		if (!claim.subscriptions.length) {
			this.unreadPushes.delete(userId);
			return;
		}
		const rounds = rooms.length ? rooms.slice(0, claim.rounds) : claim.rounds ? [undefined] : [];
		for (const room of rounds) if (room) entry.reads.delete(room[0]);
		const next = now + this.unreadCoalesceMs;
		this.setUnreadMark(userId, { next, ...(claim.day !== undefined ? { day: claim.day, left: claim.left ?? 0 } : {}) });
		entry.cap = claim.left ?? 0;
		if (claim.rounds < asked || (entry.reads.size && !claim.left)) {
			// An allowance is spent: what waits cannot go today.
			console.warn(JSON.stringify({ event: "push_unread_allowance_reached", rooms: entry.reads.size }));
			this.unreadPushes.delete(userId);
		} else if (entry.reads.size) {
			entry.next = next;
			entry.timer = setTimeout(() => this.flushUnreadPushes(userId), this.unreadCoalesceMs);
		} else this.unreadPushes.delete(userId);
		if (!rounds.length) return;
		// A count alone takes the place of one not yet delivered (RFC 8030 Topic), so a late older count never lands after a newer one.
		const sends = rounds.flatMap((room) => claim.subscriptions.map((subscription) => ({
			subscription, payload: unreadPayload(subscription.pushId, claim.unread, room && { room_id: room[0], read_message_id: room[1] }), urgency: "normal" as const,
			...(room ? {} : { topic: UNREAD_TOPIC }),
		})));
		this.ctx.waitUntil(this.deliverPushes(push, sends, vapid, policy.ttlSeconds));
	}

	/** A user's UnreadPushMark, from all their connections: the latest `next` and day, `none` if any says so. Attachments only. */
	private unreadMark(userId: string): UnreadPushMark {
		const mark: UnreadPushMark = {};
		for (const peer of this.connectionsOf(userId)) {
			const held = connectionAttachment(peer)?.unreadPush;
			if (!held) continue;
			if (held.next !== undefined) mark.next = Math.max(mark.next ?? 0, held.next);
			if (held.none) mark.none = true;
			if (held.day !== undefined && (mark.day === undefined || held.day > mark.day)) {
				mark.day = held.day;
				mark.left = held.left;
			} else if (held.day !== undefined && held.day === mark.day && held.left !== undefined) mark.left = Math.min(mark.left ?? held.left, held.left);
		}
		return mark;
	}

	/** Keeps `mark` on all of a user's connections (ConnectionAttachment.unreadPush), writing only those it changes. */
	private setUnreadMark(userId: string, mark: UnreadPushMark): void {
		const kept: UnreadPushMark = {
			...(mark.next !== undefined ? { next: mark.next } : {}), ...(mark.none ? { none: true as const } : {}),
			...(mark.day !== undefined ? { day: mark.day, left: mark.left ?? 0 } : {}),
		};
		const text = JSON.stringify(kept);
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state || JSON.stringify(state.unreadPush ?? {}) === text) continue;
			if (text === "{}") delete state.unreadPush;
			else state.unreadPush = kept;
			writeAttachment(peer, state);
		}
	}

	/**
	 * Sends each push at once, its payload built and charged when it was
	 * claimed, and forgets the registrations whose push service says they
	 * are gone (404 or 410) or refuses this server's key (403). Any other
	 * failure is logged, and the push is lost, not retried: given up at
	 * once, so the registration is `failing` with why (§4.9.1) until a push
	 * to it succeeds (Push.noteDeliveries, written only on a change). A
	 * registration sent several pushes (`unread` rounds) is noted once, by
	 * the last.
	 */
	private async deliverPushes(push: Push, sends: ReadonlyArray<{ subscription: PushSubscriptionRecord; payload: string; urgency: "normal" | "high"; topic?: string }>, vapid: VapidKeys, ttlSeconds: number): Promise<void> {
		const subscriptions = sends.map((send) => send.subscription);
		const outcomes = await this.stalls.track("push", "", Promise.allSettled(sends.map(({ subscription, payload, urgency, topic }) =>
			sendWebPush(subscription, payload, vapid, { ttlSeconds, urgency, nowMs: nowMs(), ...(topic ? { topic } : {}) }))));
		const gone: Array<{ userId: string; url: string; p256dh: string }> = [];
		const failing: Array<{ userId: string; url: string; p256dh: string; reason: string }> = [];
		const recovered: Array<{ userId: string; url: string; p256dh: string }> = [];
		outcomes.forEach((outcome, index) => {
			const { userId, url, p256dh, failure } = subscriptions[index];
			// Noted by the last push to it.
			if (subscriptions.some((other, at) => at > index && other.userId === userId && other.url === url)) return;
			const status = outcome.status === "fulfilled" ? outcome.value.status : 0;
			if (status >= 200 && status < 300) {
				if (failure) recovered.push({ userId, url, p256dh });
				return;
			}
			// 404 and 410: the subscription is gone (RFC 8030). 403: the push
			// service refuses this server's VAPID key for it, so it was made with
			// another one; the configuration check proves the key pair matches, so
			// no push to it will ever succeed. The client registers again on its
			// next connection, with a subscription for the current key.
			if (outcome.status === "fulfilled" && (outcome.value.gone || status === 403)) gone.push({ userId, url, p256dh });
			else {
				// `<subject>: <reason>`, so a program can split it (§4.9.1).
				const reason = status ? `delivery: HTTP ${status} from the push service` : "delivery: could not reach the push service";
				if (reason !== failure) failing.push({ userId, url, p256dh, reason });
			}
		});
		const sent = outcomes.filter((outcome) => outcome.status === "fulfilled" && outcome.value.status >= 200 && outcome.value.status < 300).length;
		const refused = outcomes.filter((outcome) => outcome.status === "fulfilled" && (outcome.value.gone || outcome.value.status === 403)).length;
		const failed = outcomes.length - sent - refused;
		if (failed) console.warn(JSON.stringify({ event: "push_delivery_failed", failed, sent: subscriptions.length }));
		for (const [outcome, count] of [["sent", sent], ["failed", failed], ["gone", refused]] as const) {
			if (count) recordMetric(this.runtimeEnv.METRICS, "push", [outcome], count);
		}
		try {
			if (gone.length) push.forgetSubscriptions(gone, nowMs());
		} catch { /* a failed delete is retried by nothing: the next push tries again */ }
		try {
			if (failing.length || recovered.length) push.noteDeliveries({ failed: failing, recovered }, nowMs());
		} catch { /* the state is kept by the next push that changes it */ }
	}

	/**
	 * `room_list` (§4.2.1): rooms matching the filters, in `joined` (every
	 * match, never truncated) and `not_joined` (visible rooms not joined:
	 * top-level ones, or with `parent_room_id` that room's threads), each most
	 * recently active first. `filter` (`joined`, `not_joined`, or `all`, the
	 * default) leaves out the other array; one it asks for is present even
	 * when empty. With `members: true`, each room carries its `members` and
	 * the result `users` (see membersOf); `user_id` then lists only that
	 * user, if they are a member (memberOf). `latest_log_id` is validated and
	 * ignored for the listing: guests' memberships are not logged, so a delta
	 * could miss their joins and leaves, and a result without `left` is a full
	 * listing. It is where a resuming client stood, so the removals `/purge`
	 * made since are told again after the result (§3.3.3). At most
	 * `roomListRequestsPerUserMinute` listings per user, except the first
	 * `filter: "joined"` listing after authentication.
	 */
	private async handleRoomList(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		const identity = identityOf(attachment);
		if (!identity) throw { name: "denied", message: "Authenticate before listing rooms" } satisfies ProtocolError;
		const params = request.params;
		const filter = params.filter ?? "all";
		if (filter !== "joined" && filter !== "not_joined" && filter !== "all") {
			throw { name: "invalid_params", message: "filter must be joined, not_joined, or all" } satisfies ProtocolError;
		}
		if (params.members !== undefined && typeof params.members !== "boolean") throw { name: "invalid_params", message: "members must be a boolean" } satisfies ProtocolError;
		const withMembers = params.members === true;
		const parent = optionalString(params, "parent_room_id");
		const roomId = optionalString(params, "room_id");
		const userId = optionalString(params, "user_id");
		asDecimalId(params.latest_log_id, "latest_log_id");
		const joinedIds = new Set(attachment.rooms ?? []);
		const result: ListingResult = {};
		if (filter !== "not_joined") result.joined = [];
		if (filter !== "joined") result.not_joined = [];
		const now = nowMs();
		// Unjoined top-level rooms: a user in every one has none, and the
		// answer needs no listing or listing allowance.
		const topLevel = () => this.restricted(attachment) ? this.lobby()!.ids : this.topLevelRoomIds(now);
		if (filter === "not_joined" && parent === undefined && roomId === undefined && topLevel().every((id) => joinedIds.has(id))) {
			if (withMembers) result.users = [];
			this.reply(socket, request, result);
			return;
		}
		const exempt = filter === "joined" && !attachment.listedJoined && parent === undefined && roomId === undefined;
		if (exempt) {
			attachment.listedJoined = true;
			writeAttachment(socket, attachment);
		} else {
			// ext:remote hook: a link lists at least LINK_LISTINGS_PER_MINUTE, as its mirror checks its rooms on each connection.
			const perMinute = this.remote && this.isLinkConnection(attachment) ? Math.max(LINK_LISTINGS_PER_MINUTE, this.config.limits.roomListRequestsPerUserMinute) : this.config.limits.roomListRequestsPerUserMinute;
			const retry = this.throttleRetry(identity.user_id, "room_list", perMinute, now);
			if (retry !== undefined) throw { name: "retry_after", message: "Room listing limited", data: { retry_after: retry, ...limitData("read") } } satisfies ProtocolError;
			// Counted before the storage read, so a listing of an unknown room counts too.
			this.takeThrottle(socket, identity.user_id, "room_list", Number.MAX_SAFE_INTEGER, now);
		}
		let candidates: RoomRecord[];
		if (roomId !== undefined) {
			const room = this.store.rooms.get(roomId, now);
			this.noteRoom(roomId, room);
			// A private room the user is not in is as unknown as one that does not exist.
			if (!room || !this.sees(attachment, roomId)) throw unknownRoom();
			candidates = [room];
		} else {
			// The public rooms, and the private ones the user is in: nobody else
			// sees those. A user the lobby holds sees only it and its threads.
			const restricted = this.restricted(attachment);
			const lobby = this.lobby();
			const shown = (room: RoomRecord) => !restricted || !!lobby?.holds(room);
			const listed = this.store.rooms.list(now);
			// Rooms the user isn't shown are noted too; those it is, below.
			for (const room of listed) if (!shown(room)) this.noteRoom(room.room_id, room);
			const rooms = listed.filter(shown);
			if (identity.tier === "registered" && !restricted) rooms.push(...this.store.rooms.privateOf(identity.user_id, now));
			// A parent is a top-level room, which the listing always names, so
			// it is found the same whatever the filter.
			if (parent !== undefined && !rooms.some((room) => room.room_id === parent)) throw unknownParentRoom();
			// `joined` is never truncated (§4.2.1): a joined thread past the ones
			// the listing names (the most recently active) is read by its room_id.
			if (filter !== "not_joined") {
				const named = new Set(rooms.map((room) => room.room_id));
				const unnamed = [...joinedIds].filter((id) => !named.has(id) && !isPrivateRoomId(id));
				if (unnamed.length) rooms.push(...this.store.rooms.byIds(unnamed, now).filter(shown));
			}
			for (const room of rooms) this.noteRoom(room.room_id, room);
			candidates = rooms.filter((room) => parent === undefined ? true : room.parent_room_id === parent);
		}
		const byActivity = (a: RoomRecord, b: RoomRecord) => Number(b.latest_log_id) - Number(a.latest_log_id) || Number(b.log_id) - Number(a.log_id);
		for (const room of candidates.sort(byActivity)) {
			if (joinedIds.has(room.room_id)) result.joined?.push({ ...room });
			// Without parent_room_id, unjoined threads are left to their parent's listing.
			else if (roomId !== undefined || parent !== undefined || room.parent_room_id === undefined) result.not_joined?.push({ ...room });
		}
		if (withMembers && userId !== undefined) {
			const users = new Map<string, PublicUser>();
			for (const room of [...(result.joined ?? []), ...(result.not_joined ?? [])]) {
				const member = this.memberOf(room.room_id, userId, socket);
				room.members = member ? [{ user_id: member.user_id }] : [];
				if (member) users.set(member.user_id, member);
			}
			result.users = [...users.values()];
		} else if (withMembers) {
			const listed = [...(result.joined ?? []), ...(result.not_joined ?? [])];
			const totals = new Map<string, number>();
			const members = this.membersOf(listed.map((room) => room.room_id), totals, socket);
			const users = new Map<string, PublicUser>();
			for (const room of listed) {
				const list = members.get(room.room_id) ?? [];
				room.members = list.map((member) => ({ user_id: member.user_id }));
				room.member_count = totals.get(room.room_id)!;
				for (const member of list) users.set(member.user_id, member);
			}
			result.users = sortedUsers(users.values());
		}
		this.reply(socket, request, this.boundedListing(result));
		// Resuming from a position: what `/purge` removed since, which no record
		// says, is told again as at the time (§3.3.3), after the listing. Only to
		// registered users: a guest, whom anyone can be, keeps no history to clean,
		// and needn't learn which ids were purged; nor a waiting account the lobby
		// holds, as nothing says whether it could see the user. Only on a
		// connection's first joined listing (`exempt`), where a client resumes:
		// listing again reads no more.
		if (exempt && attachment.tier === "registered" && typeof params.latest_log_id === "string") {
			let changes: ChangesSince = { removed: [], renamed: [], guests: [] };
			const removals = this.restricted(attachment) ? 0 : MAX_REMOVALS_RESENT;
			// Guests' changes into accounts in lobby mode only, under a limit of their own, so a lobby's sign-ups never
			// crowd an admin's `/rename`s out; in public mode, what it has always been told.
			const guests = this.lobby() ? MAX_GUEST_LINKS_RESENT : 0;
			try { changes = this.store.accounts.changesSince(Number(params.latest_log_id), removals, MAX_RENAMES_RESENT, guests); } catch { /* a refused read leaves them untold */ }
			for (const id of changes.removed) {
				if (id !== attachment.userId) this.deliverTo(socket, { method: "user", params: { new: {}, old: { user_id: id } } });
			}
			this.resendRenames(socket, attachment, [...changes.renamed, ...changes.guests]);
		} else if (exempt && attachment.tier === "registered" && this.lobby()) {
			// A first listing with no records kept, in lobby mode: each guest's
			// change into an account still kept (Accounts.noteGuestAccount), whose
			// records, unlike a `/rename`'s, keep the guest's id, so what it
			// posted in the lobby shows as the account's (§3.3.3), as resuming
			// tells it. The newest MAX_GUEST_LINKS_RESENT, read in their own
			// range, and only where the user shares a room with the account now
			// (resendRenames): measured in the cost profile, "lobby: room_list
			// (joined, first listing, guest links)".
			let linked: UserIdChange[] = [];
			try { linked = this.store.accounts.guestLinksSince(0, MAX_GUEST_LINKS_RESENT); } catch { /* a refused read leaves them untold */ }
			this.resendRenames(socket, attachment, linked);
		}
		if (result.joined?.length) this.sendReadCursors(socket, attachment, result.joined.map((room) => room.room_id));
	}

	/**
	 * Resuming from a position: each `user_id` change (`/rename`, `/merge-accounts`,
	 * a guest's new account in lobby mode)
	 * since (Accounts.changesSince), which the records a client kept do not show, is told again as at
	 * the time (§3.3.3), as `new` (the account it stands for now) with `old`,
	 * after the removals. Only where the user shares a room with that account
	 * now, as the change was told at the time: anyone else needn't learn that
	 * two accounts are one. A change whose account was removed since is told
	 * as a removal of the old id, whose records went with it, but a guest's,
	 * whose records stay. Newest first: at most MAX_RENAMES_RESENT `/rename`s,
	 * then at most MAX_GUEST_LINKS_RESENT guests' changes, but that of the
	 * guest this connection was (signedUpFrom), which it was told live.
	 */
	private resendRenames(socket: WebSocketConnection, attachment: ConnectionAttachment, renamed: ReadonlyArray<{ from: string; to: string | null }>): void {
		const mine = new Set(this.liveRoomsOf(attachment.userId!) ?? attachment.rooms ?? []);
		for (const { from, to } of renamed) {
			// The guest this connection was: told live as it made the account (guestLeaves).
			if (from === connectionAttachment(socket)?.signedUpFrom) continue;
			if (to === null) {
				// A guest's records are not the account's in storage, and stay when it is removed.
				if (!isGuestId(from)) this.deliverTo(socket, { method: "user", params: { new: {}, old: { user_id: from } } });
				continue;
			}
			let current: { user: PublicUser; rooms: string[] } | null = null;
			try { current = this.userOf(to, "complete"); } catch { continue; }
			if (!current || !current.rooms.some((roomId) => mine.has(roomId))) continue;
			this.deliverTo(socket, { method: "user", params: { new: this.remote ? this.withRemote(current.user) : current.user, old: { user_id: from } } });
		}
	}

	/**
	 * Keeps a listing near the history response cap: `joined` is never
	 * truncated, and its rooms' client fields are at most roomMetadataMinBytes
	 * each plus roomMetadataTotalBytes together, so past the cap `members`
	 * and `users` are left out and the rooms are sent whole, with how many are
	 * in each (`member_count`).
	 */
	private boundedListing(result: ListingResult): ListingResult {
		const limit = this.config.limits.historyMaxResponseBytes;
		const fits = () => utf8Bytes(jsonString(result)) + 1_024 <= limit;
		if (fits()) return result;
		const rooms = [...(result.joined ?? []), ...(result.not_joined ?? [])];
		for (const room of rooms) delete room.members;
		delete result.users;
		return result;
	}

	/**
	 * The commands this server provides (§4.1), each with who may run it
	 * and its handler: `everyone` (publicCommand), `registered` (registered
	 * users, bots included), `owners` (registered users other than bots, so
	 * a bot neither invites nor manages sign-ins; with `roles`, those holding
	 * one of them), or `admins` (the `APRON_ADMIN_TOKEN` user and those given
	 * the `admin` role). Kept in alphabetical order, the order `/help` and
	 * `ext:command_list` list them in, admins' marked "(admin-only)" by
	 * `/help`. Each lists its forms (CommandForm), a fixed word after its
	 * name, such as `/emoji add`, a form of its own: its hint, description,
	 * and the request fields its handler reads (`uses`) and fails without
	 * (`requires`), which `/help`, usage errors and `ext:command_list` show.
	 * A hint writes an existing user as `@user`. Each parses its words before
	 * it runs, and the dispatcher (dispatchCommand) checks who may run it, so
	 * no handler does; an admin command's handler gets the AdminCapability
	 * the privileged methods demand, and says what it acted on for the audit
	 * trail. A command's `user_id` may be written `@user_id`, as a client's
	 * mention sends it (Appendix A.3), and so may an admin command's one
	 * argument; a mistyped or wrong one is an error to show (`usageErrors:
	 * "reply"`), like an unknown command, not a policy violation.
	 */
	private static readonly commandTable = defineCommands<CommandScope>(({ adminCommand, ownerCommand, registeredCommand, publicCommand }) => [
		adminCommand({
			name: "admin", usageErrors: "reply",
			forms: [
				{ hint: "@user", description: "Make a registered user an admin" },
				{ words: "remove", hint: "@user", description: "Make a user no longer an admin" },
			],
			parse: ({ words, usage }) => {
				// `/admin remove <user_id>` takes one more word than `/admin <user_id>`.
				const remove = words[1] === "remove";
				arity(words, remove ? 2 : 1, usage);
				return { remove, userId: requiredUserId(words[remove ? 2 : 1], usage) };
			},
			audit: ({ remove, userId }) => ({ target: userId, action: remove ? "remove" : "grant" }),
			run: ({ cap, runtime, socket, request, roomId }, { remove, userId }) => runtime.grantAdmin(cap, socket, request, roomId, userId, remove),
		}),
		registeredCommand({
			name: "avatar", usageErrors: "violation",
			forms: [
				{ description: "Set your avatar from one attached image", uses: ["body.embeds"], requires: ["body.embeds"] },
				// Any owner may make a bot (/invite-bot), so every owner sees it; the handler checks the bot is theirs.
				{ words: "override", hint: "@user", description: "Set the avatar of a bot you own, or as an admin anyone's, from one attached image", uses: ["body.embeds"], requires: ["body.embeds"], offered: (_runtime, identity) => isOwner(identity) },
			],
			available: (runtime) => runtime.uploadsOn(),
			parse: ({ words, body, usage }) => {
				// `/avatar override <user_id>` takes two words, and `/avatar` none: a
				// mistyped word, such as `/avatar overide @bob`, would set one's own.
				const userId = words[1] === "override" ? (arity(words, 2, usage), requiredUserId(words[2], usage)) : (arity(words, 0, usage), undefined);
				if (!oneUploadEmbed(body.embeds)) throw usageError("Attach one image to /avatar as an upload embed");
				return { userId };
			},
			run: ({ runtime, socket, attachment, request }, { userId }) => runtime.startAvatar(socket, attachment, request, userId),
		}),
		publicCommand({
			name: "embed-append", usageErrors: "violation", posting: true,
			forms: [{ hint: "[<markdown>]", description: "Get a link to stream text into a message in this room, such as an LLM's reply, after the opening <markdown>; the message appears when the stream starts", uses: ["room_id", "reply_to"], requires: ["room_id"] }],
			available: (runtime) => runtime.liveTextOn(),
			parse: ({ text }) => liveOpening(text),
			run: ({ runtime, socket, attachment, request, roomId }, opening) => runtime.liveCommand(socket, attachment, request, roomId, "append", opening),
		}),
		publicCommand({
			name: "embed-terminal", usageErrors: "violation", posting: true,
			forms: [{ hint: "[<title>]", description: "Get a link to stream a terminal (80×40) into this room, such as a build; the message appears when the stream starts", uses: ["room_id", "reply_to"], requires: ["room_id"] }],
			available: (runtime) => runtime.liveTextOn(),
			parse: ({ text }) => liveOpening(text),
			run: ({ runtime, socket, attachment, request, roomId }, title) => runtime.liveCommand(socket, attachment, request, roomId, "terminal", title),
		}),
		ownerCommand({
			name: "emoji", usageErrors: "reply",
			forms: [
				// Refused while uploads are off; a removal still works.
				{ words: "add", hint: ":<name>:", description: "Add a custom emoji, or replace its image, from one attached image", uses: ["body.embeds"], requires: ["body.embeds"], offered: (runtime) => runtime.uploadsOn() },
				{ words: "remove", hint: ":<name>:", description: "Remove a custom emoji" },
			],
			roles: EMOJI_ROLES,
			available: (runtime) => !!runtime.config.uploads,
			parse: ({ words, body, usage }) => emojiArgs(words, body, usage),
			run: ({ grant, runtime, socket, attachment, request, roomId }, args) => runtime.emojiCommand(grant, socket, attachment, request, roomId, args),
		}),
		publicCommand({
			name: "help", usageErrors: "violation",
			forms: [{ description: "List the commands that you can use" }],
			parse: noArgs,
			run: (scope) => scope.runtime.sendHelp(scope),
		}),
		adminCommand({
			name: "history", usageErrors: "reply",
			forms: [
				{ words: "export", hint: "[<room_id>...]", description: "Back up history, or the rooms named, to the backup store" },
				{ words: "import", hint: "<key> [dry-run] [match|new] [renumber] [restart]", description: "Import a backup or archive (ARCHIVE.md, as written or through the codecs its name or metadata gives) from the backup store; running a failed import again finishes it, and restart abandons another file's" },
				{ words: "status", description: "Show where history is kept, and the state of each tier" },
			],
			parse: ({ words, usage }) => historyArgs(words, usage),
			audit: (args) => ({ action: args.action, target: args.action === "import" ? args.key : args.action === "export" ? args.roomIds.join(" ") : undefined }),
			run: ({ cap, runtime, socket, request, roomId }, args) => runtime.historyCommand(cap, socket, request, roomId, args),
		}),
		ownerCommand({
			name: "invite-bot", usageErrors: "reply",
			forms: [{ hint: "[<bot_user_id>]", description: "Get a sign-in token for your bot; a new one replaces the last. An admin or a mod may name another bot_ user_id, for another bot of theirs" }],
			// The words after the name, checked once the sender may name a bot at all (inviteBot).
			parse: ({ words }) => words.slice(1),
			run: ({ runtime, socket, attachment, request, roomId }, named) => runtime.inviteBot(socket, attachment, request, roomId, named),
		}),
		adminCommand({
			name: "invite-code", usageErrors: "reply",
			forms: [{ hint: "<uses>", description: `Get a token that signs up to <uses> new users (at most ${MAX_JOIN_USES}) for a week, replacing the last one; 0 revokes it` }],
			parse: ({ words, usage }) => {
				arity(words, 1, usage);
				return inviteUses(requiredArg(words[1], usage), MAX_JOIN_USES, usage);
			},
			audit: (uses) => ({ action: uses === 0 ? "revoke" : `mint ${uses}` }),
			run: ({ cap, runtime, socket, request, roomId }, uses) => runtime.invite(cap, socket, request, roomId, uses),
		}),
		ownerCommand({
			name: "invite-device", usageErrors: "reply",
			forms: [
				// Admin user signs in with APRON_ADMIN_TOKEN only, so it holds no device tokens.
				{ words: "add", hint: "[<id>]", description: "Get a token that signs in as you on another device", offered: (_runtime, identity) => identity.userId !== ADMIN_USER_ID },
				{ words: "list", description: "List the tokens that sign in as you on other devices" },
				{ words: "remove", hint: "<id>", description: "Revoke a token that signs in as you on another device", offered: (_runtime, identity) => identity.userId !== ADMIN_USER_ID },
			],
			parse: ({ words, usage }) => deviceArgs(words, usage),
			run: ({ runtime, socket, attachment, request, roomId }, args) => args.action === "list" ? runtime.listDevices(socket, attachment, request, roomId)
				: args.action === "add" ? runtime.inviteDevice(socket, attachment, request, roomId, args.id)
				: runtime.removeDevice(socket, attachment, request, roomId, args.id),
		}),
		adminCommand({
			name: "invite-reset", usageErrors: "reply",
			forms: [{ hint: "@user", description: "Sign a user out everywhere, remove every way they sign in, and get a new token for them" }],
			// A second leading `@` is taken off too, as this command always has.
			parse: ({ words, usage }) => {
				arity(words, 1, usage);
				return userIdArg(requiredArg(words[1], usage));
			},
			audit: (userId) => ({ target: userId }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, userId) => runtime.accounts.inviteReset(cap, runtime.adminRequest(socket, attachment, request, roomId), userId),
		}),
		adminCommand({
			name: "invite-token", usageErrors: "reply",
			forms: [{ hint: "<user_id>", description: "Create a user who signs in with a token, and get the token" }],
			// A second leading `@` is taken off too, as this command always has.
			parse: ({ words, usage }) => {
				arity(words, 1, usage);
				return issuableUserId(stripMention(requiredArg(words[1], usage)));
			},
			audit: (userId) => ({ target: userId }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, userId) => runtime.accounts.inviteToken(cap, runtime.adminRequest(socket, attachment, request, roomId), userId),
		}),
		adminCommand({
			name: "kick", usageErrors: "reply",
			forms: [{ hint: "@user", description: "Remove a user from this room", uses: ["room_id"], requires: ["room_id"] }],
			parse: ({ words, usage }) => {
				arity(words, 1, usage);
				return requiredUserId(words[1], usage);
			},
			audit: (userId) => ({ target: userId }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, userId) => runtime.kick(cap, socket, attachment, request, roomId, userId),
		}),
		ownerCommand({
			name: "lobby", usageErrors: "reply",
			forms: [{ hint: "[open|close]", description: "Show whether the Public Lobby is open to newcomers; open or close it" }],
			// Closing the lobby during a raid is moderation: admins and mods (LOBBY_MODERATOR_ROLES).
			roles: LOBBY_MODERATOR_ROLES,
			available: (runtime) => runtime.config.access === "lobby",
			parse: ({ words, usage }) => {
				if (words.length === 1) return {};
				arity(words, 1, usage);
				const set = lobbyState(words[1]);
				if (set === undefined) throw usageError(`Usage: ${usage}`);
				return { set };
			},
			audit: ({ set }) => ({ target: "lobby", action: set === undefined ? "show" : set ? "open" : "close" }),
			run: ({ grant, runtime, socket, request, roomId }, { set }) => runtime.lobbyCommand(grant, socket, request, roomId, set),
		}),
		ownerCommand({
			name: "logins", usageErrors: "reply",
			forms: [
				// Admin user signs in with APRON_ADMIN_TOKEN only, so it never holds a passkey or another sign-in.
				{ words: "list", description: "List the ways you sign in: passkeys, and Ethereum or Bluesky accounts", offered: (_runtime, identity) => identity.userId !== ADMIN_USER_ID },
				{ words: "remove", hint: "<n>", description: "Remove one of the ways you sign in, but not the last", offered: (_runtime, identity) => identity.userId !== ADMIN_USER_ID },
			],
			parse: ({ words, usage }) => loginsArgs(words, usage, true),
			run: ({ runtime, socket, attachment, request, roomId }, args) => runtime.loginsCommand(socket, attachment, request, roomId, args),
		}),
		adminCommand({
			name: "merge-accounts", usageErrors: "reply",
			forms: [{ hint: "@from @to", description: "Merge a registered user's account, bot, sign-ins and everything they posted into another's, which keeps its own name and roles: merge an account made by mistake into the one people know" }],
			parse: ({ words, usage }) => {
				arity(words, 2, usage);
				return { from: requiredUserId(words[1], usage), to: requiredUserId(words[2], usage) };
			},
			audit: ({ from, to }) => ({ target: `${from} -> ${to}` }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, { from, to }) => runtime.underHistoryLease({ kind: "rewrite" }, (lease) => runtime.accounts.merge(cap, lease, runtime.adminRequest(socket, attachment, request, roomId), from, to)),
		}),
		ownerCommand({
			// Deprecated for /logins, which it runs, saying so; offered to no one, so /help and the command list leave it out.
			name: "passkeys", usageErrors: "reply",
			forms: [
				{ description: "List the ways you sign in (now /logins list)", offered: () => false },
				{ words: "remove", hint: "<n>", description: "Remove one of the ways you sign in (now /logins remove)", offered: () => false },
			],
			parse: ({ words, usage }) => loginsArgs(words, usage, false),
			run: ({ runtime, socket, attachment, request, roomId }, args) => runtime.loginsCommand(socket, attachment, request, roomId, args, true),
		}),
		adminCommand({
			name: "purge", usageErrors: "reply",
			forms: [{ hint: "@user", description: "Disconnect a user and delete their account, bot, and everything they posted or uploaded" }],
			// A second leading `@` is taken off too, as this command always has.
			parse: ({ words, usage }) => {
				arity(words, 1, usage);
				return userIdArg(requiredArg(words[1], usage));
			},
			audit: (userId) => ({ target: userId }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, userId) => runtime.underHistoryLease({ kind: "rewrite" }, (lease) => runtime.accounts.purge(cap, lease, runtime.adminRequest(socket, attachment, request, roomId), userId)),
		}),
		adminCommand({
			name: "remote", usageErrors: "reply",
			forms: [
				{ words: "accept", description: "Get an invite for another server to connect here with, whose shared rooms this server then mirrors" },
				{ words: "connect", hint: "<invite>", description: "Mirror the room of an invite from /remote invite on another server, here in a new room" },
				{ words: "invite", description: "Share this room with another server: get the invite its admin runs /remote connect with", uses: ["room_id"], requires: ["room_id"] },
				{ words: "list", description: "Show the rooms this server shares, and those it mirrors" },
				{ words: "revoke", hint: "<address>", description: "Stop sharing with, and mirroring, the server at <address>" },
				{ words: "unshare", description: "Stop mirroring this room, or stop sharing it with every server", uses: ["room_id"], requires: ["room_id"] },
			],
			available: (runtime) => runtime.remote !== undefined,
			parse: ({ words, usage }) => remoteArgs(words, usage),
			audit: (args) => ({ action: args.action, ...("argument" in args && args.argument !== undefined && args.action !== "connect" ? { target: args.argument } : {}) }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, args) => runtime.remoteCommand(cap, socket, attachment, request, roomId, args),
		}),
		adminCommand({
			name: "rename", usageErrors: "reply",
			forms: [{ hint: "@user <new_user_id>", description: "Change a registered user's user_id" }],
			parse: ({ words, usage }) => {
				arity(words, 2, usage);
				const from = requiredUserId(words[1], usage);
				if (from === ADMIN_USER_ID) throw { name: "denied", message: "Admin user's user_id is fixed" } satisfies ProtocolError;
				return { from, to: issuableUserId(stripMention(words[2])) };
			},
			audit: ({ from, to }) => ({ target: `${from} -> ${to}` }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, { from, to }) => runtime.underHistoryLease({ kind: "rewrite" }, (lease) => runtime.accounts.rename(cap, lease, runtime.adminRequest(socket, attachment, request, roomId), from, to)),
		}),
		adminCommand({
			name: "role", usageErrors: "reply",
			forms: [{ hint: "@user [<role>]", description: "Show a user's roles, or give or take away one (admin, mod, threader and bot act as such; friend, like any role, raises their posting limits, and admin, mod and friend may use /emoji)" }],
			parse: ({ words, usage }) => {
				if (words.length !== 2 && words.length !== 3) throw usageError(`Usage: ${usage}`);
				return { userId: userIdArg(words[1]), ...(words.length === 3 ? { role: words[2].toLowerCase() } : {}) };
			},
			audit: ({ userId, role }) => ({ target: userId, action: role ?? "show" }),
			run: ({ cap, runtime, socket, request, roomId }, { userId, role }) => runtime.role(cap, socket, request, roomId, userId, role),
		}),
		adminCommand({
			name: "server", usageErrors: "reply",
			forms: [
				{ description: "Show this server's title, description, and avatar" },
				{ words: "avatar", description: "Set this server's avatar from one attached image, or without one clear it back to the deployment's", uses: ["body.embeds"] },
				{ words: "description", hint: "[<text>]", description: "Set this server's description, or without the text clear it back to the deployment's" },
				{ words: "title", hint: "[<text>]", description: "Set this server's title, or without the text clear it back to the deployment's" },
			],
			parse: ({ line, body, usage }, runtime) => serverArgs(line, body, runtime.config.limits, usage),
			audit: (args) => ({ action: args.field === "show" ? "show" : args.field === "avatar" ? (args.upload ? "avatar" : "avatar clear") : args.value === undefined ? `${args.field} clear` : args.field }),
			run: ({ cap, runtime, socket, attachment, request, roomId }, args) => runtime.serverCommand(cap, socket, attachment, request, roomId, args),
		}),
		adminCommand({
			name: "status", usageErrors: "violation",
			forms: [{ description: "Show today's Cloudflare usage and the server's budgets" }],
			parse: noArgs,
			audit: () => ({}),
			run: ({ cap, runtime, socket, request, roomId }) => runtime.sendStatus(cap, socket, request, roomId),
		}),
		adminCommand({
			name: "toggle", usageErrors: "reply",
			// The features this deployment configures (toggleFeatures), as its usage error names them.
			forms: [{ hint: (runtime) => runtime.toggleFeatures().join("|"), description: "Turn typing activity, uploads, user status (presence), users adding others to rooms (addmember), or live text (livetext: terminals and appends) off or on for everyone" }],
			parse: ({ words, usage }, runtime) => {
				arity(words, 1, usage);
				const word = requiredArg(words[1], usage);
				return oneOf(word, runtime.toggleFeatures(), `Usage: ${usage}`);
			},
			audit: (feature) => ({ target: feature }),
			run: ({ cap, runtime, socket, request, roomId }, feature) => runtime.toggle(cap, socket, request, roomId, feature),
		}),
		adminCommand({
			name: "users", usageErrors: "reply",
			forms: [
				{ words: "dormant", description: `List this room's dormant members (inactive for DORMANT_ACCOUNT_DAYS), longest dormant first, at most ${USERS_LIST_MAX}: how long, when last seen, and how each signs in`, uses: ["room_id"], requires: ["room_id"] },
				{ words: "online", description: `List this room's members connected now, at most ${USERS_LIST_MAX}: each connection's client, origin, sign-in and age`, uses: ["room_id"], requires: ["room_id"] },
			],
			parse: ({ words, usage }) => {
				arity(words, 1, usage);
				return oneOf(requiredArg(words[1], usage), ["dormant", "online"] as const, `Usage: ${usage}`);
			},
			audit: (action) => ({ action }),
			run: ({ cap, runtime, socket, request, roomId }, action) => action === "dormant" ? runtime.listDormant(cap, socket, request, roomId) : runtime.listOnline(cap, socket, request, roomId),
		}),
		ownerCommand({
			name: "webhook", usageErrors: "reply",
			forms: [
				{ description: "Show your bot's webhooks: where they call, their state, and why they last failed" },
				{ words: "add", hint: "<url> [mentions,replies,private,joined,reactions] [full|thin]", description: "Register a webhook for your bot, and show the endpoint_id it answers the verification with" },
				{ words: "pause", description: "Stop your bot's webhooks calling, keeping their settings" },
				{ words: "remove", description: "Remove your bot's webhooks" },
				{ words: "resume", description: "Let your bot's paused webhooks call again, once verified" },
			],
			available: (runtime) => !!runtime.store.webhooks && !!runtime.webhookSigning,
			parse: ({ words, usage }) => webhookArgs(words, usage),
			run: ({ runtime, socket, attachment, request, roomId }, args) => runtime.webhookCommand(socket, attachment, request, roomId, args),
		}),
		ownerCommand({
			name: "welcome", usageErrors: "reply",
			forms: [{ hint: "@user", description: "Let a guest or waiting account in the Public Lobby in: a waiting account becomes a member now, and a guest when it registers; the user mentioned, or the author of the message it replies to, if no user_id is given", uses: ["reply_to", "body.mentions"] }],
			roles: LOBBY_MODERATOR_ROLES,
			// In `private` too, for waiting accounts left from a lobby, which sign in only once welcomed.
			available: (runtime) => runtime.config.access !== "public",
			// The target, in order: the one user in `body.mentions`, else the
			// typed `user_id` (`@` allowed), else, in reply to a message, its
			// author (welcomeTarget).
			parse: ({ words, body }) => welcomeArgs(words, body),
			// In reply, the target is found only as it runs.
			audit: ({ userId }) => (userId ? { target: userId } : { action: "reply" }),
			run: ({ grant, runtime, socket, attachment, request, roomId }, args) => runtime.welcomeUser(grant, socket, attachment, request, roomId, args),
		}),
	]);

	/**
	 * `command` (§4.1): never logged, broadcast, or saved. The commands are
	 * commandTable's, each for its audience and roles, run by
	 * dispatchCommand; `/help` replies with a `~private` notice listing
	 * those the sender may run. An unknown command is an error the client
	 * shows; it is not a policy violation, since people mistype. A command
	 * without `room_id` is in the default room, except a form that requires
	 * one (`/kick`, live text), which the dispatcher refuses.
	 */
	private async handleCommand(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<void> {
		if (!identityOf(attachment)) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		const params = request.params;
		for (const name of ["message_id", "deleted"]) {
			if (params[name] !== undefined) throw { name: "invalid_params", message: `Commands do not take ${name}, send it as a message instead` } satisfies ProtocolError;
		}
		const named = optionalString(params, "room_id");
		const roomId = named ?? this.defaultRoom(attachment);
		const body = objectParam(params, "body");
		if (!body) throw { name: "invalid_params", message: "Command needs a body" } satisfies ProtocolError;
		const text = optionalString(body, "text") ?? "";
		if (!this.roomExists(roomId) || !this.sees(attachment, roomId)) throw unknownRoom();
		await dispatchCommand(ApronDemoServer.commandTable, { socket, attachment, request, roomId, runtime: this }, attachment, text, body, {
			fail: (error) => this.fail(socket, request, error),
			protocolOf: errorToProtocol,
			audit: this.audit,
			now: nowMs(),
			roomNamed: named !== undefined,
			assertPosts: () => this.assertMayWrite(attachment),
		});
	}

	/** `/help`: a `~private` notice listing the commands the sender may run now, each form on its own line, before the result (§1). */
	private sendHelp({ socket, attachment, request, roomId }: CommandScope): void {
		this.sendNotice(socket, roomId, helpText(this.commandsFor(attachment)));
		this.reply(socket, request, {});
	}

	/**
	 * `ext:command_list` (extension `ext:command_list`): the forms of the
	 * commands the sender may run on this connection, as `/help` lists them
	 * (commandsFor), each with its `name` and `description`, and its `hint`,
	 * `uses` and `requires` where it has them. Its params are ignored: the
	 * list is the same in every room.
	 */
	private handleCommandList(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): void {
		if (!identityOf(attachment)) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		this.reply(socket, request, { commands: commandList(this.commandsFor(attachment)) });
	}

	/** The commands offered now that this connection may run, for `/help` and `ext:command_list`: those that post only for those who may post. */
	private commandsFor(attachment: ConnectionAttachment): OfferedCommand[] {
		const posts = attachment.tier !== "anonymous" || this.config.guestPosting;
		const offered = ApronDemoServer.commandTable.listFor(attachment, this, posts);
		// A waiting account invites no bot, nor manages one's webhooks, until it is welcomed in.
		return this.restricted(attachment) ? offered.filter((command) => !command.forms.some((form) => form.name === "invite-bot" || form.name === "webhook")) : offered;
	}

	/** The features `/toggle` turns off and on here: uploads, presence and live text only where configured. */
	private toggleFeatures(): AdminToggle[] {
		return ["activity", ...(this.config.uploads ? ["uploads" as const] : []), ...(this.config.push ? ["presence" as const] : []), "addmember", ...(this.config.liveText ? ["livetext" as const] : [])];
	}

	/**
	 * An admin's `/toggle` of a feature, read once per wake and then kept in
	 * memory with every change: on, off, or undefined for the deployment's
	 * default. Throws when the store cannot read it now (an exhausted budget).
	 */
	private readToggle(feature: ToggleFeature): boolean | undefined {
		if (!this.toggles.has(feature)) {
			if (feature === "presence") {
				// With when it was last turned on (seenFloor), in the same read.
				const read = this.store.reads.presenceToggle(nowMs());
				this.presenceSince = read.since ?? 0;
				this.toggles.set(feature, read.on);
			} else {
				this.toggles.set(feature, this.store.server.toggle(feature, nowMs()));
			}
		}
		return this.toggles.get(feature);
	}

	/**
	 * A feature's toggle as readToggle reads it, or `unreadable` when it
	 * cannot be read now, which is not kept, so a later call reads it again.
	 * Every use of a toggle but `/toggle` itself comes through here and
	 * never throws: one that shows a feature (the `server` frame,
	 * `permissions`, the command list) leaves `unreadable` undefined, the
	 * deployment's default; one that allows something the store does not
	 * check itself (typing, adding members) passes false, so it fails
	 * closed. The store enforces the uploads and live text toggles itself.
	 */
	private toggled(feature: ToggleFeature, unreadable?: boolean): boolean | undefined {
		try {
			return this.readToggle(feature);
		} catch {
			return unreadable;
		}
	}

	/** Uploads: configured, and not turned off by an admin. */
	private uploadsOn(): boolean {
		return !!this.config.uploads && (this.toggled("uploads") ?? true);
	}

	/** Live text: configured, and the deployment's default (plan or `LIVE_TEXT`) unless an admin toggled it. */
	private liveTextOn(): boolean {
		return !!this.config.liveText && (this.toggled("livetext") ?? this.config.liveTextEnabled);
	}

	/** Activity (typing): the deployment's default (plan or `ACTIVITY`) unless an admin toggled it. */
	private activityOn(enforce = false): boolean {
		return this.toggled("activity", enforce ? false : undefined) ?? this.config.activityEnabled;
	}

	/** Registered users adding others to rooms (`room_join` with a `user_id`): on unless an admin turned it off. */
	private addMemberOn(enforce = false): boolean {
		return this.toggled("addmember", enforce ? false : undefined) ?? true;
	}

	/**
	 * `/toggle <feature>`: turns `activity` (typing), `addmember` (registered
	 * users adding others to rooms) or, where configured, `uploads` or
	 * `presence` (user status, which needs push) off or on for everyone, and
	 * tells the sender which with a `~private` notice before the result (§1). Kept across restarts; toggling back to the
	 * deployment's default forgets the override. New connections are offered
	 * the cap only while it is on. With activity off, typing is no longer
	 * relayed; with uploads off, new upload embeds and `/avatar` are
	 * `denied`, and writes already started still finish. With presence off,
	 * no one's status is shown to others, and connected clients are told to
	 * drop the ones they were shown (clearShownStatus); `me` `status` is
	 * still kept, in `you`, and `invisible` and `""` still hide the user from
	 * connected member listings, and mutes and `dnd` still silence pushes.
	 * Turned on, it starts from each user's status then, and each signed-in
	 * connection is sent the statuses others see as after a sign-in
	 * (sendShownStatus). With `addmember` toggled, connected registered
	 * users but admins and bots get `user` `you` with their new
	 * `permissions`.
	 */
	private toggle(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string, chosen: AdminToggle): void {
		assertAdmin(cap);
		// Flipped from what is stored, never from a default stood in for it: one that cannot be read refuses the command.
		this.readToggle(chosen);
		const on = !(chosen === "uploads" ? this.uploadsOn() : chosen === "presence" ? this.presenceMode() : chosen === "addmember" ? this.addMemberOn() : chosen === "livetext" ? this.liveTextOn() : this.activityOn());
		const fallback = chosen === "uploads" || chosen === "addmember" ? true : chosen === "presence" ? this.config.presence : chosen === "livetext" ? this.config.liveTextEnabled : this.config.activityEnabled;
		const override = on === fallback ? undefined : on;
		const now = nowMs();
		// Presence turned on: every user's shown status changes from `""`, so
		// each one shown `offline` from now has been since now (seenFloor).
		const since = chosen === "presence" && on ? now : undefined;
		this.store.server.setToggle(chosen, override, now, since);
		this.toggles.set(chosen, override);
		if (since !== undefined) this.presenceSince = since;
		// Registered users' `add_members` follows the toggle, but admins' and
		// bots' (permissions): the rest get `user` `you` with the new value.
		if (chosen === "addmember") {
			for (const ws of this.ctx.getWebSockets()) {
				const socket = ws as WebSocketConnection;
				const state = openSocket(socket) ? connectionAttachment(socket) : null;
				if (!state?.userId || state.tier !== "registered" || hasRole(state, "admin") || hasRole(state, "bot")) continue;
				this.deliverTo(socket, { method: "user", params: { you: { user_id: state.userId, ext: { permissions: this.permissions(state) } } } });
			}
		}
		// What was announced before is forgotten: it starts again from each
		// connected user's status now (flushPresence records it).
		if (chosen === "presence") {
			if (!on) this.clearShownStatus();
			this.resetPresence();
			if (on) {
				this.flushPresence();
				// Each signed-in connection was told `""` for everyone when presence
				// went off: it gets the statuses others see now, as after a sign-in.
				for (const ws of this.ctx.getWebSockets()) this.sendShownStatus(ws as WebSocketConnection);
			}
		}
		const notices: Record<AdminToggle, [string, string]> = {
			presence: [
				"Status is now **on**: others see who is online, idle, busy (`dnd`) or offline.",
				"Status is now **off**: no one's status is shown, and connected clients were told to clear the ones they were shown.",
			],
			activity: [
				"Activity is now **on**: typing is relayed, and new connections are offered it.",
				"Activity is now **off**: typing is no longer relayed, and new connections are not offered it.",
			],
			addmember: [
				"Adding members is now **on**: any registered user can add another to a room.",
				"Adding members is now **off**: only admins can add others to a room, and owners their bots.",
			],
			uploads: [
				"Uploads are now **on**.",
				"Uploads are now **off**: new attachments and avatars are refused, and new connections are not offered uploads.",
			],
			livetext: [
				"Live text is now **on**: terminals and appends can stream, and new connections are offered them.",
				"Live text is now **off**: new terminals and appends are refused, and new connections are not offered them. Texts already streaming finish.",
			],
		};
		this.sendNotice(socket, roomId, notices[chosen][on ? 0 : 1]);
		this.reply(socket, request, {});
	}

	/**
	 * `/lobby [open|close]` (admins and mods, `ACCESS=lobby`): alone, a
	 * `~private` notice saying whether the lobby is open; `open` and `close`
	 * set it (switchLobby), idempotently. The dispatcher audits each run
	 * (RoleSpec.audit).
	 */
	private lobbyCommand(grant: RoleCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string, set?: boolean): void {
		assertRoles(grant, LOBBY_MODERATOR_ROLES);
		if (set === undefined) {
			// Read from what is stored: one that cannot be read refuses the command.
			this.readToggle("lobby");
			const open = this.lobbyOpen();
			this.sendNotice(socket, roomId, this.lobbyRefused !== undefined
				? this.lobbyRefusedText(`Once it is, the Public Lobby is **${open ? "open" : "closed"}**; ${open ? "`/lobby close` closes it" : "`/lobby open` opens it"}.`)
				: open
					? "The Public Lobby is **open**: anyone may come in as a guest or make an account. `/lobby close` closes it."
					: "The Public Lobby is **closed**: no new guests or accounts; waiting accounts still see it. `/lobby open` opens it.");
			this.reply(socket, request, {});
			return;
		}
		this.switchLobby(socket, request, roomId, set);
	}

	/**
	 * Closes the lobby (`ACCESS=lobby`) or opens it again, for admins and
	 * mods: kept in `_meta` (`toggle:lobby`, `off` while closed; open is the
	 * default). While closed, nobody comes in by themselves: new connections
	 * get the `server` frame of `private` (no `guest` in `auth`, `token`
	 * alone in `signup`, nothing read from a room), guest sign-ins and new
	 * accounts are refused, and the guests connected now (welcomed ones too)
	 * get a `~private` notice and close with 1008. Waiting accounts still
	 * sign in and see the lobby, and members still see it. Every other
	 * connection gets a new `server` frame. The sender gets a `~private`
	 * notice before the result (§1).
	 */
	private switchLobby(socket: WebSocketConnection, request: RequestFrame, roomId: string, open: boolean): void {
		// Set from what is stored: one that cannot be read refuses the command.
		this.readToggle("lobby");
		const was = this.lobbyOpen();
		// `open` or `close` when it is so already changes nothing.
		if (open === was) {
			this.sendNotice(socket, roomId, this.lobbyRefused !== undefined
				? this.lobbyRefusedText(`Once it is, the Public Lobby is **${open ? "open" : "closed"}**, as it already was set.`)
				: `The Public Lobby is already **${open ? "open" : "closed"}**.`);
			this.reply(socket, request, {});
			return;
		}
		this.store.server.setToggle("lobby", open ? undefined : false, nowMs());
		this.toggles.set("lobby", open ? undefined : false);
		if (!open) {
			for (const ws of this.ctx.getWebSockets()) {
				const peer = ws as WebSocketConnection;
				const state = openSocket(peer) ? connectionAttachment(peer) : null;
				if (!state || state.closing || state.tier !== "anonymous") continue;
				this.deliverTo(peer, { method: "message", params: { from: { ...PRIVATE_IDENTITY }, body: { text: "The Public Lobby is closed.", format: "markdown" } } });
				// The connection error with no `id` (§1.1), so its client does not reconnect as a guest.
				this.send(peer, protocolError(undefined, { name: "denied", message: LOBBY_CLOSED }));
				this.closePolicy(peer, connectionAttachment(peer) ?? state, 1008, "The Public Lobby is closed");
			}
		}
		this.announceServer();
		this.sendNotice(socket, roomId, this.lobbyRefused !== undefined
			? this.lobbyRefusedText(`Once it is, the Public Lobby is **${open ? "open" : "closed"}**, as now set.`)
			: open
				? "The Public Lobby is now **open**: anyone may come in as a guest or make an account, and see it. What was posted there while it was closed is public again."
				: "The Public Lobby is now **closed**: no new guests or accounts, and the guests who were here were disconnected. Waiting accounts still see it, and can still be welcomed.");
		this.reply(socket, request, {});
	}

	/**
	 * What `/lobby` says while a LOBBY_ROOM the store refuses keeps newcomers
	 * out (lobbyRefused): that the lobby is unavailable, which open or closed
	 * does not change, and why; then `then`, what the setting does once the
	 * server's is fixed.
	 */
	private lobbyRefusedText(then: string): string {
		return `The Public Lobby is **unavailable** until the server's lobby setting is fixed: nobody new comes in, waiting accounts included, and members are served as ever. ${this.lobbyRefused}.\n\n${then}`;
	}

	/**
	 * `/welcome <user_id>` (`ACCESS=lobby` or `private`, admins and mods):
	 * lets in a user the lobby holds, or in `private` a waiting account left
	 * from a lobby, which nothing there makes and which signs in only once
	 * welcomed. A connected guest becomes welcomed (on its connection
	 * only, never stored): it gets `user` `you` with the role `welcomed`,
	 * then a `~private` notice, and those who share the lobby get `user`
	 * `new`; its next account on this connection is a member
	 * (passkeySignIn). A waiting account is let in at once (admitWaiting), and
	 * so is the one a guest made before it was welcomed, named by the guest
	 * (Accounts.guestAccount). A member is told about, and changes nothing;
	 * an unknown or departed user is `invalid_params`. The sender gets a `~private` notice before the
	 * result (§1).
	 */
	private async welcomeUser(grant: RoleCapability, socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, args: { userId?: UserIdArg }): Promise<void> {
		assertRoles(grant, LOBBY_MODERATOR_ROLES);
		const userId = args.userId ?? this.welcomeTarget(attachment, request);
		const welcomer = `@${attachment.userId!}`;
		if (isGuestId(userId)) {
			const peers = this.connectionsOf(userId);
			const states = peers.map((peer) => connectionAttachment(peer)).filter((state): state is ConnectionAttachment => !!state && state.tier === "anonymous");
			// A guest that made an account before it was welcomed (registering is
			// what its welcome text asks) is welcomed as that account, whether named
			// by its guest id or by the reply to what it posted as the guest.
			const account = states.length ? null : this.store.accounts.guestAccount(userId);
			if (account) return this.welcomeAccount(socket, attachment, request, roomId, account, welcomer, userId);
			if (!states.length) throw { name: "invalid_params", message: `Guest ${userId} is not connected; send them an invite link instead`.slice(0, 200) } satisfies ProtocolError;
			if (states.every((state) => state.lobby === "welcomed")) {
				this.sendNotice(socket, roomId, `@${userId} is welcomed already: they become a member when they register.`);
				this.reply(socket, request, {});
				return;
			}
			for (const peer of peers) {
				const state = connectionAttachment(peer);
				if (!state || state.tier !== "anonymous") continue;
				state.lobby = "welcomed";
				writeAttachment(peer, state);
			}
			const state = connectionAttachment(peers[0])!;
			// `you` to the guest, `new` with the role to those who share the lobby.
			this.announceUser(null, this.current(state), state.rooms ?? []);
			for (const peer of peers) {
				this.deliverTo(peer, { method: "message", params: { room_id: this.lobby()?.defaultRoom, from: { ...PRIVATE_IDENTITY }, body: {
					text: `${welcomer} welcomed you. Register to finish joining; until you do, closing this page ends your visit.`, format: "markdown",
				} } });
			}
			this.sendNotice(socket, roomId, `@${userId} is welcomed: they become a member when they register on that connection. If they leave first, send them an invite link instead.`);
			this.reply(socket, request, {});
			return;
		}
		await this.welcomeAccount(socket, attachment, request, roomId, userId, welcomer);
	}

	/**
	 * `/welcome` of an account (welcomeUser): a waiting one is let in
	 * (admitWaiting), a member is told about; `guestId` is the guest it was
	 * named by, which became it.
	 */
	private async welcomeAccount(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, userId: string, welcomer: string, guestId?: string): Promise<void> {
		const identity = this.store.accounts.get(userId);
		if (!identity) throw { name: "invalid_params", message: `${userId} is not a registered user`.slice(0, 200) } satisfies ProtocolError;
		const who = guestId === undefined ? `@${userId}` : `@${userId} (formerly @${guestId})`;
		if (!identity.waiting) {
			this.sendNotice(socket, roomId, `${who} is already a member.`);
			this.reply(socket, request, {});
			return;
		}
		// Another `/welcome` may have let it in meanwhile.
		const admitted = await this.admitWaiting(attachment, userId, welcomer);
		this.sendNotice(socket, roomId, admitted ? `${who} is now a member, and has joined general.` : `${who} is already a member.`);
		this.reply(socket, request, {});
	}

	/**
	 * `/welcome`'s target when its line names none (welcomeArgs): in reply
	 * to a message (`reply_to`), that message's author, if the sender may
	 * see it; else the usage error. The same order as the Go server's.
	 */
	private welcomeTarget(attachment: ConnectionAttachment, request: RequestFrame): UserIdArg {
		const replyTo = request.params.reply_to;
		const messageId = isObject(replyTo) && typeof replyTo.message_id === "string" && replyTo.message_id.length > 0 && replyTo.message_id.length <= 256 ? replyTo.message_id : undefined;
		const author = messageId === undefined ? null : this.store.messages.visibleAuthor(messageId, attachment.userId!, nowMs());
		if (!author) throw usageError(WELCOME_USAGE);
		return author as UserIdArg;
	}

	/**
	 * Lets a waiting account in (`/welcome`): it joins `general` (its logged
	 * membership charged to the welcomer), then its mark is cleared in one
	 * write. Each connection of it then gets, in the order the Go server
	 * and the protocol's recipe send them: `user` `you` (its roles without
	 * `waiting`), with those who share a room with it getting `user` `new`;
	 * its `server` frame, now a member's (announceUser); `room_update`
	 * `joined` for `general`; and a `~private` notice. Nothing reconnects:
	 * clients list the rooms it now sees when `general` arrives, as on any
	 * join. False when it was not waiting (another `/welcome` let it in).
	 */
	private async admitWaiting(welcomerState: ConnectionAttachment, userId: string, welcomer: string): Promise<boolean> {
		const general = this.store.rooms.get(ROOM_ID, nowMs());
		const totals = new Map<string, number>();
		const before = general ? this.membersOf([ROOM_ID], totals) : new Map<string, PublicUser[]>();
		let change: ReturnType<Store["rooms"]["changeMembership"]> | undefined;
		let admitted = false;
		await this.runMutation(async () => {
			// Joined first, while it still waits: a refused join leaves it
			// waiting, to be welcomed again, never a member outside `general`.
			if (general) {
				change = this.store.rooms.changeMembership({ userId, ipKey: welcomerState.ipKey, roomId: ROOM_ID, join: true, now: nowMs(), actorId: welcomerState.userId });
				if (change.membership) this.broadcastRecord(change.membership, userId);
			}
			admitted = this.store.accounts.admitWaiting(userId, nowMs());
		});
		if (!admitted) return false;
		// Its connections act as the member now: its roles and every room it is
		// in, `general` included, whether or not it was in it before.
		const identity = this.store.accounts.get(userId);
		const peers = this.connectionsOf(userId);
		for (const peer of peers) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			delete state.lobby;
			state.roles = identity?.roles ?? [];
			state.rooms = [...new Set([...(change?.rooms ?? identity?.rooms ?? state.rooms ?? []), ...(general ? [ROOM_ID] : [])])].slice(0, MAX_ATTACHED_ROOMS);
			writeAttachment(peer, state);
		}
		const state = peers.length ? connectionAttachment(peers[0]) : null;
		// Those who share a room with it see it without `waiting`, connected or not.
		const shown = state ? { user: this.current(state), rooms: state.rooms ?? [] } : this.currentOf(userId);
		if (shown) this.announceUser(null, shown.user, shown.rooms);
		if (!state) return true;
		const joiner = this.complete(state);
		if (general && joiner) this.sendToUser(userId, this.joinedUpdate(change?.room ?? general, before.get(ROOM_ID), joiner, totals.get(ROOM_ID), change?.membership));
		if (general && change?.changed) this.announceJoiner(userId, ROOM_ID);
		for (const peer of peers) {
			// In the lobby, where it was (`general` where there is none: `private`).
			this.deliverTo(peer, { method: "message", params: { room_id: this.lobby()?.defaultRoom ?? ROOM_ID, from: { ...PRIVATE_IDENTITY }, body: { text: `${welcomer} welcomed you in.`, format: "markdown" } } });
		}
		return true;
	}

	/**
	 * `/logins` (or `/logins list`): every way the sender signs in, numbered,
	 * with when each was added and last used: passkeys first, oldest first,
	 * then external sign-ins (an Ethereum address, a Bluesky account), so a
	 * passkey keeps the number `/passkeys` gave it. `/logins remove <n>`
	 * removes one, though never the last. Both answer with a `~private`
	 * notice before the result, and a removal is also told to the account's
	 * other connections, and to an email address it removed. Sessions a removed sign-in started go on, and renew, until
	 * they expire. `/passkeys` (`deprecated`) runs the same, saying so first.
	 */
	private loginsCommand(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, args: LoginsArgs, deprecated = false): void {
		const userId = attachment.userId!;
		const signIns = this.store.credentials.signIns(userId, nowMs());
		const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
		const note = deprecated ? ["`/passkeys` is now `/logins`, which lists every way you sign in.", ""] : [];
		if (args.remove === undefined) {
			const lines = signIns.length
				? ["Your sign-ins:", ...signIns.map((entry, index) => `${index + 1}. ${signInName(entry.credentialId)}, added ${day(entry.createdMs)}, last used ${day(entry.usedMs)}`)]
				: [`Your account has no way to sign in but this session. Add another way to sign in while signed in.`];
			this.sendNotice(socket, roomId, [...note, ...lines].join("\n"));
			this.reply(socket, request, {});
			return;
		}
		const chosen = signIns[args.remove - 1];
		if (!chosen) throw { name: "invalid_params", message: `You have ${signIns.length} sign-in${signIns.length === 1 ? "" : "s"}; see /logins` } satisfies ProtocolError;
		if (!this.store.credentials.removeSignIn({ userId, credentialId: chosen.credentialId, now: nowMs() })) throw { name: "invalid_params", message: "That sign-in is already gone; see /logins" } satisfies ProtocolError;
		// A device that held the removed sign-in must not keep getting the
		// user's messages by push; the user's other devices register again on
		// their next connection.
		this.store.push?.clearSubscriptions(userId, nowMs());
		this.tellRemovedEmails(userId, [chosen.credentialId], "removed");
		const text = `Removed ${signInName(chosen.credentialId, true)} from your account's sign-ins.`;
		for (const peer of this.connectionsOf(userId, socket)) {
			this.deliverTo(peer, { method: "message", params: { from: { ...PRIVATE_IDENTITY }, body: { text, format: "markdown" } } });
		}
		this.sendNotice(socket, roomId, [...note, text].join("\n"));
		this.reply(socket, request, {});
	}

	/**
	 * `/embed-terminal [<title>]` and `/embed-append [<markdown>]` (live text,
	 * §4.8.3): checks the policy, charges the post and the start, and answers
	 * with the write's `{embeds: [{embed_id, kind, write_url}]}`, after a
	 * `~private` notice with the URL in copy-paste recipes. Nothing is posted
	 * until the write arrives (liveWrite); one that never comes expires.
	 * `rest`, the command's text after its first word (liveOpening), is the
	 * terminal's plain title, or the append's opening markdown, newlines and
	 * all; a non-empty opening, its trailing whitespace trimmed, is followed
	 * by a paragraph break ("\n\n") so the streamed text starts a new
	 * paragraph.
	 */
	private async liveCommand(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, kind: LiveKind, rest: string): Promise<void> {
		const identity = identityOf(attachment);
		if (!identity) throw { name: "denied", message: "Authenticate first" } satisfies ProtocolError;
		this.assertMayWrite(attachment);
		const live = this.config.liveText!;
		// Offered only where live text is configured (liveTextOn), which is where the store has it.
		const liveText = this.store.liveText;
		if (!liveText) throw { name: "unsupported", message: "Live text is not available here" } satisfies ProtocolError;
		const replyTo = objectParam(request.params, "reply_to", false);
		const replyId = replyTo === undefined ? undefined : requiredString(replyTo, "message_id");
		await this.recoverLiveTexts();
		let entry: LiveEntry | undefined;
		await this.runMutation(async () => {
			entry = liveText.start({
				userId: identity.user_id, ipKey: attachment.ipKey, identity: { user_id: identity.user_id, ...(attachment.name ? { name: attachment.name } : {}) },
				kind, roomId, now: nowMs(),
				// A non-empty opening ends in a paragraph break, so the streamed text starts a new paragraph.
				...(kind === "terminal" ? { title: rest } : { text: rest.trimEnd() ? `${rest.trimEnd()}\n\n` : "" }),
				...(replyId !== undefined ? { replyTo: replyId } : {}),
			});
			const result = await this.withWriteUrls({ embeds: [liveResultEmbed(entry, live.policy)] });
			const writeUrl = (result.embeds as Array<{ write_url: string }>)[0].write_url;
			// The reply a command causes comes before its result (§1).
			this.sendNotice(socket, roomId, liveCommandNotice(kind, writeUrl, entry, live.policy));
			this.reply(socket, request, result);
		});
		if (entry && this.noteLiveDeadline(liveDeadline(entry))) await this.rescheduleAlarm();
	}

	/**
	 * Sets the alarm's live text deadline from the open texts as they are
	 * now (from memory after the first read), so a text that ended or
	 * started streaming leaves no alarm for a deadline it no longer has.
	 */
	private async refreshLiveDeadline(): Promise<void> {
		const liveText = this.store.liveText;
		if (!liveText) return;
		const entries = liveText.open(nowMs());
		const next = entries.length ? Math.min(...entries.map(liveDeadline)) : undefined;
		if (!this.deadlines.live.set(next)) return;
		await this.rescheduleAlarm();
	}

	/** Notes when an open live text falls due; true when that moves the alarm earlier. */
	private noteLiveDeadline(due: number): boolean {
		return this.deadlines.live.soonest(due);
	}

	/**
	 * Once per instance, before its first live text work: ends the texts a
	 * lost instance (evicted, or replaced by a deploy) left streaming, whose
	 * bytes went with it, and the writes that expired meanwhile, and learns
	 * when the next one falls due. One `_meta` read when there are none.
	 */
	private async recoverLiveTexts(): Promise<void> {
		if (!this.store.liveText) return;
		if (this.liveRecovered && !this.deadlines.live.passed(nowMs())) return;
		await this.expireLive(nowMs());
		this.liveRecovered = true;
		await this.rescheduleAlarm();
	}

	/** Ends the live texts that fell due or were lost (Store.expireLiveTexts), and closes their waiting readers. */
	private async expireLive(now: number): Promise<void> {
		const liveText = this.store.liveText;
		if (!liveText) return;
		await this.runMutation(async () => {
			// Read inside the mutation: a write claimed before it is streaming by now (liveWrite).
			const streaming = new Set<string>();
			for (const session of this.liveSessions.values()) if (session.phase === "streaming") streaming.add(session.entry.key);
			const expired = liveText.expire(streaming, now);
			await this.broadcastRecords(expired.broadcasts);
			for (const entry of expired.ended) {
				const session = this.liveSessions.get(entry.id);
				if (session?.phase === "waiting") this.forgetWaitingLive(session);
			}
			this.deadlines.live.set(expired.next);
		});
	}

	/** Stops a live text early: a save removed its embed, or its owner was purged. */
	private stopLiveText(key: string, reason: LiveEnd): void {
		for (const session of this.liveSessions.values()) {
			if (session.entry.key !== key) continue;
			if (session.phase === "streaming") session.stop.abort(reason);
			else this.forgetWaitingLive(session);
		}
	}

	/** Forgets the waiting sessions of a live text the store no longer holds open. */
	private forgetEndedLive(key: string): void {
		const liveText = this.store.liveText;
		if (!liveText) return;
		let open: ReadonlySet<string>;
		try {
			open = new Set(liveText.open(nowMs()).map((entry) => entry.key));
		} catch {
			return; // Unknown: the alarm's expiry ends them if their text went.
		}
		for (const session of this.liveSessions.values()) {
			if (session.phase === "waiting" && session.entry.key === key && !open.has(key)) this.forgetWaitingLive(session);
		}
	}

	/** Ends a live text's wait for its write: its readers are closed, and it is no longer held. */
	private forgetWaitingLive(session: Extract<LiveSession, { phase: "waiting" }>): void {
		session.readers.close();
		this.liveSessions.delete(session.entry.id);
	}

	/** Ends the live texts of purged users: their messages are gone, so nothing is published. */
	private async endLiveOf(userIds: readonly string[]): Promise<void> {
		const liveText = this.store.liveText;
		if (!liveText) return;
		const entries = liveText.open(nowMs()).filter((entry) => userIds.includes(entry.owner));
		for (const entry of entries) {
			const session = this.liveSessions.get(entry.id);
			if (session?.phase === "streaming") session.stop.abort("removed");
			else {
				await this.runMutation(async () => { liveText.finish(entry.key, null, nowMs()); });
				this.stopLiveText(entry.key, "removed");
			}
		}
	}

	/** A live text request the entry Worker forwarded (§4.8.3): a write's `PUT` or a reader's `GET`. */
	private async liveFetch(request: Request, path: string): Promise<Response> {
		const ipKey = trustedIpKey(request);
		if (!this.config.liveText || !ipKey) return liveAnswer(404, "Not found");
		return ACTOR.run(() => [ipPrincipal(ipKey)], () => this.liveRequest(request, path));
	}

	private async liveRequest(request: Request, path: string): Promise<Response> {
		const now = nowMs();
		this.accountUsage.noteActivity(now);
		if (this.accountUsage.stops(now)) {
			await request.body?.cancel().catch(() => undefined);
			return liveAnswer(503, "Server account capacity reached", 300_000);
		}
		try {
			await this.recoverLiveTexts();
			if (path.startsWith(LIVE_READ_PATH)) {
				const navigate = request.method === "GET" && request.headers.get("Sec-Fetch-Mode") === "navigate";
				return this.liveRead(path.slice(LIVE_READ_PATH.length), request.method === "HEAD", navigate, trustedIpKey(request) ?? undefined);
			}
			if (request.method !== "PUT" || !request.body) return liveAnswer(405, "Method not allowed");
			return await this.liveWrite(decodeURIComponent(path.slice(LIVE_WRITE_PATH.length)), request.body);
		} catch (error) {
			await request.body?.cancel().catch(() => undefined);
			return this.liveError(error);
		}
	}

	/** A refused live text request in plain text, with `Retry-After` where the refusal has one. */
	private liveError(error: unknown): Response {
		const protocol = errorToProtocol(error);
		const retry = typeof protocol.data?.retry_after === "number" ? protocol.data.retry_after * 1_000 : undefined;
		if (protocol.name === "retry_after") return liveAnswer(429, protocol.data?.reason === "daily_budget" ? "Daily server capacity reached" : protocol.message, retry);
		// The refusal metric keeps only the error's name: these messages may name users, ids or fields (noteRefusal).
		if (protocol.name === "denied" || protocol.name === "invalid_params" || protocol.name === "too_large") return remembered(liveAnswer(410, `This text can no longer be posted: ${protocol.message}`), protocol.name);
		return remembered(liveAnswer(503, protocol.message, retry ?? UNAVAILABLE_RETRY_MS), protocol.name);
	}

	/**
	 * A reader's `GET` of a live text's `url` (§4.8.3): what is kept, then
	 * every chunk as it arrives, from memory, until the text ends. A text a
	 * message announced whose write has not started yet has its readers wait
	 * for it. Each text has at most `readersPerText` readers at once, every
	 * text together `readers`, and one address `readersPerAddress`; an ended
	 * or unknown one is 404. A
	 * browser that opens a terminal's `url` as a page (`navigate`) goes to the
	 * terminal viewer instead, if there is one, with the `url` in
	 * the fragment, which never reaches the viewer's host (§4.8.5); that is
	 * no read.
	 */
	private liveRead(id: string, head: boolean, navigate = false, ipKey?: string): Response {
		const { policy, viewerUrl, publicOrigin } = this.config.liveText!;
		// Reached only where live text is configured (liveFetch), which is where the store has it.
		const liveText = this.store.liveText;
		if (!liveText) return liveAnswer(404, "Not found");
		let session = this.liveSessions.get(id);
		if (!session) {
			const entry = liveText.open(nowMs()).find((candidate) => candidate.id === id);
			if (!entry || entry.state !== "pending" || entry.messageId === undefined) return liveRefused(liveAnswer(404, "This live text has ended, or never existed"), "ended");
			session = { phase: "waiting", entry, readers: new LiveReaders() };
			this.liveSessions.set(id, session);
		}
		const viewer = session.entry.kind === "terminal" ? viewerUrl : undefined;
		if (viewer && navigate) {
			const fragment = new URLSearchParams({ stream: `${publicOrigin}/live/${id}` });
			return new Response(null, { status: 302, headers: { Location: `${viewer}#${fragment}`, "Cache-Control": "no-store", Vary: "Sec-Fetch-Mode" } });
		}
		const headers = liveTextHeaders();
		// Readers that fetch it get the text; a browser opening it as a page, the viewer.
		if (viewer) headers.set("Vary", "Sec-Fetch-Mode");
		if (head) return new Response(null, { headers });
		if (session.readers.size >= policy.readersPerText) return liveRefused(liveAnswer(429, "This live text has as many readers as it may have", 10_000), "readers");
		let readers = 0;
		let fromAddress = 0;
		for (const open of this.liveSessions.values()) {
			readers += open.readers.size;
			if (ipKey) fromAddress += open.readers.fromAddress(ipKey);
		}
		if (readers >= policy.readers) return liveRefused(liveAnswer(429, "Live text has as many readers as the server allows", 10_000), "readers");
		// This address's own limit: not marked, so the entry Worker never repeats it to others.
		if (fromAddress >= policy.readersPerAddress) return liveAnswer(429, "Too many live text readers from your address", 10_000);
		return new Response(session.readers.open(session.phase === "streaming" ? session.buffer.kept() : new Uint8Array(0), ipKey), { headers });
	}

	/**
	 * A live text's write (§4.8.3): claims it once (a command's message is
	 * posted now), then reads the streaming body into memory, sending each
	 * chunk to the readers, until the body ends, the writer goes, or a limit
	 * is reached: the owner's time (a one-shot timer, cleared at the end),
	 * `maxInputBytes`, or an append's kept bytes. Then it publishes what was
	 * kept once (endLiveText) and answers the writer.
	 */
	private async liveWrite(key: string, body: ReadableStream<Uint8Array>): Promise<Response> {
		// Reached only where live text is configured (liveFetch), which is where the store has it.
		const liveText = this.store.liveText;
		if (!liveText) return liveAnswer(404, "Not found");
		let claimed: ReturnType<LiveText["claim"]> = null;
		let streaming: Extract<LiveSession, { phase: "streaming" }> | undefined;
		await this.runMutation(async () => {
			try {
				claimed = liveText.claim(key, nowMs());
			} catch (error) {
				// A refused claim may end the text (Store.claimLiveText): its waiting readers go with it.
				this.forgetEndedLive(key);
				throw error;
			}
			if (!claimed) return;
			for (const record of claimed.broadcasts) this.broadcastRecord(record);
			// Streaming from its claim, in the same mutation, so an expiry queued behind it does not end it as lost,
			// and a stop that comes before the read loop below starts is kept until it does.
			const entry = claimed.entry;
			const waiting = this.liveSessions.get(entry.id);
			streaming = {
				phase: "streaming",
				entry,
				readers: waiting?.readers ?? new LiveReaders(),
				buffer: new LiveBuffer(entry.kind, entry.limit),
				stop: new AbortController(),
			};
			this.liveSessions.set(entry.id, streaming);
		});
		if (!claimed || !streaming) {
			await body.cancel().catch(() => undefined);
			return liveAnswer(409, "This write_url was already used or has expired");
		}
		const { entry, message } = claimed as NonNullable<ReturnType<LiveText["claim"]>>;
		// A command's message is new now: it wakes as a posted one does (§4.9).
		if (message) {
			this.dropWakes(entry.owner, message.room_id);
			this.dropHeld(entry.owner, message.room_id);
			if (this.store.accounts.exists(entry.owner)) this.wakeFor(message);
		}
		const session = streaming as Extract<LiveSession, { phase: "streaming" }>;
		const buffer = session.buffer;
		// The alarm ends it should this instance be lost meanwhile, and no longer waits for its write.
		await this.refreshLiveDeadline().catch(() => undefined);
		const reader = body.getReader();
		reader.closed.catch(() => undefined);
		const cancel = () => { reader.cancel().catch(() => undefined); };
		// A stop that came while the deadline was refreshed cancels at once: the signal kept it.
		if (session.stop.signal.aborted) cancel();
		else session.stop.signal.addEventListener("abort", cancel, { once: true });
		const timer = setTimeout(() => session.stop.abort("time"), Math.max(0, (entry.startedMs ?? nowMs()) + entry.maxMs - nowMs()));
		// An append takes no more input than it keeps, as before edits; a terminal, maxInputBytes.
		const maxInput = liveInputLimit(entry, this.config.liveText!.policy);
		try {
			while (!session.stop.signal.aborted) {
				const { done, value } = await reader.read();
				if (done || session.stop.signal.aborted) break;
				const room = maxInput - buffer.received;
				const pushed = buffer.push(value.length > room ? value.subarray(0, room) : value);
				session.readers.send(pushed.send);
				if (pushed.full || buffer.received >= maxInput) session.stop.abort("size");
			}
		} catch {
			session.stop.abort("disconnected");
		} finally {
			clearTimeout(timer);
		}
		session.stop.abort("complete");
		cancel();
		return this.endLiveText(session, liveStopped(session)!);
	}

	/**
	 * Ends a streaming text exactly once (§4.8.3): publishes what it kept
	 * (Store.finishLiveText; nothing after a save that removed it), ends its
	 * readers, and tells the writer why it ended, after the snapshot.
	 */
	private async endLiveText(session: Extract<LiveSession, { phase: "streaming" }>, end: LiveEnd): Promise<Response> {
		const entry = session.entry;
		// An append's last incomplete character, if any, reads as U+FFFD, for its readers too;
		// cut at the input limit, it is dropped, so the text ends at a whole character (§4.8.5).
		session.readers.send(session.buffer.end(end === "size"));
		const kept = session.buffer.kept();
		// A terminal's output goes to R2, where uploads are on, and the snapshot
		// refers to it: SQLite keeps a few bytes, not the output (TerminalStored).
		const stored = entry.kind === "terminal" ? await this.storeTerminalOutput(kept, entry.limit) : undefined;
		let published = false;
		let used = false;
		try {
			await this.runMutation(async () => {
				const liveText = this.store.liveText;
				if (!liveText) throw new Error("live text is not configured");
				const finished = liveText.finish(entry.key, kept, nowMs(), stored);
				used = !!finished.stored;
				await this.broadcastRecords(finished.broadcasts);
				published = !!finished.entry;
			});
		} catch {
			// Left open: the alarm ends it, without what was kept.
			end = "unavailable";
		}
		// Not referred to (the embed was removed, or the store kept it inline): not kept.
		if (stored && !used) {
			this.deleteMedia([stored.key]);
			this.terminalOutputs.delete(stored.key);
		}
		session.readers.close();
		this.liveSessions.delete(entry.id);
		// No alarm is left for this text's deadline.
		if (end !== "unavailable") await this.refreshLiveDeadline().catch(() => undefined);
		const policy = this.config.liveText!.policy;
		const messages: Record<LiveEnd, string> = {
			complete: "Done: the text is posted.",
			time: `Stopped at the ${Math.round(entry.maxMs / 1_000)}-second limit; what was kept is posted.`,
			size: entry.kind === "append"
				? `Stopped at the ${byteSize(entry.limit)} limit; what was kept is posted.`
				: `Stopped at the ${byteSize(policy.maxInputBytes)} limit; the last ${byteSize(entry.limit)} is posted.`,
			disconnected: "The write was interrupted; what arrived is posted.",
			removed: "Stopped: the message or its embed was removed.",
			unavailable: "Server storage is unavailable; the text could not be posted.",
		};
		if (end === "unavailable") return liveAnswer(503, messages.unavailable, UNAVAILABLE_RETRY_MS);
		return liveAnswer(200, published || end === "removed" ? messages[end] : messages.removed);
	}

	/**
	 * Writes a finished terminal's output (terminalOutput of what it kept) to
	 * R2 as an attached file's kind, and remembers it for the broadcast that
	 * follows; undefined, keeping it inline, without uploads, with nothing
	 * kept, or when R2 fails.
	 */
	private async storeTerminalOutput(kept: Uint8Array, limit: number): Promise<TerminalStored | undefined> {
		const media = this.runtimeEnv.MEDIA;
		const uploads = this.store.uploads;
		if (!uploads || !media) return undefined;
		const output = terminalOutput(keepLast(kept, limit));
		if (!output) return undefined;
		const key = uploads.terminalOutputKey();
		try {
			await this.stalls.track("r2", "put", media.put(key, output, {
				httpMetadata: { contentType: "text/plain; charset=utf-8", cacheControl: "public, max-age=604800, immutable" },
			}));
		} catch {
			return undefined;
		}
		this.rememberOutput(key, output);
		return { key, output };
	}

	/**
	 * `/avatar` with one `upload` embed (§4.8.7): the result carries the
	 * embed's `write_url`, and the image becomes the sender's avatar when the
	 * write finishes (finishUpload). `/avatar override <user_id>` makes it
	 * the avatar of `target` instead: any user's for an admin, and a bot's
	 * for its owner (assertMayOverrideAvatar). The upload counts against the
	 * sender's daily uploads, and belongs to `target`, as their own would.
	 */
	private async startAvatar(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, target?: UserIdArg): Promise<void> {
		// Offered only where uploads are configured (uploadsOn), which is where the store has them.
		const uploads = this.store.uploads;
		if (!uploads) throw { name: "unsupported", message: "Uploads are not available here" } satisfies ProtocolError;
		if (target !== undefined) this.assertMayOverrideAvatar(attachment, target);
		let started = false;
		await this.runMutation(async () => {
			const upload = uploads.startAvatar({ userId: attachment.userId!, ...(target !== undefined ? { forUserId: target } : {}), now: nowMs() });
			this.reply(socket, request, await this.withWriteUrls({ embeds: [uploadResultEmbed(upload)] }));
			started = this.afterUploads({ uploads: [upload] });
		});
		if (started) await this.rescheduleAlarm();
	}

	/**
	 * Refuses `/avatar override <user_id>` unless the sender is an admin, or
	 * an owner (not a bot) and `target` a bot they own: their own
	 * `bot_<user_id>`, or another a mod named for them (/invite-bot).
	 */
	private assertMayOverrideAvatar(attachment: ConnectionAttachment, target: string): void {
		if (this.mayOverrideAvatar(attachment, target)) return;
		throw { name: "denied", message: "Only an admin, or the owner of a bot, can set another user's avatar" } satisfies ProtocolError;
	}

	/** Whether `identity` may set `target`'s avatar with `/avatar override`: their own, as `/avatar` does; an admin anyone's; an owner a bot they own. */
	private mayOverrideAvatar(identity: CommandIdentity, target: string): boolean {
		if (target === identity.userId || isAdmin(identity)) return true;
		return isOwner(identity) && isBotId(target) && this.store.accounts.botOwner(target) === identity.userId;
	}

	/**
	 * `/emoji add :name:` with one `upload` embed, and `/emoji remove :name:`
	 * (extension `ext:emoji`, its suggested convention), for registered users
	 * holding one of EMOJI_ROLES (`admin`, `mod`, `friend`), not bots. An add's
	 * result carries the embed's `write_url`, and the image becomes the key's
	 * when the write finishes (finishEmoji), replacing an image the key had.
	 * A removal answers with a `~private` notice before the result (§1). Either
	 * change publishes a new catalog (publishEmoji).
	 */
	private async emojiCommand(grant: RoleCapability, socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, { action, key }: EmojiArgs): Promise<void> {
		assertRoles(grant, EMOJI_ROLES);
		if (action === "add") {
			// Offered only where uploads are configured, which is where the store has them.
			const uploads = this.store.uploads;
			if (!uploads) throw { name: "unsupported", message: "Uploads are not available here" } satisfies ProtocolError;
			let started = false;
			await this.runMutation(async () => {
				const upload = uploads.startEmoji({ userId: attachment.userId!, key, now: nowMs() });
				this.reply(socket, request, await this.withWriteUrls({ embeds: [uploadResultEmbed(upload)] }));
				started = this.afterUploads({ uploads: [upload] });
			});
			if (started) await this.rescheduleAlarm();
			return;
		}
		let outcome: "removed" | "unknown" | "failed" = "unknown";
		await this.runMutation(async () => {
			const draft = this.store.server.emojiDraft({ remove: key }, nowMs());
			if (draft) outcome = await this.publishEmoji(draft) ? "removed" : "failed";
		});
		if (outcome === "unknown") throw { name: "invalid_params", message: `${key} is not a custom emoji here` } satisfies ProtocolError;
		if (outcome === "failed") throw { name: "retry_after", message: "Storage is unavailable", data: { retry_after: 10 } } satisfies ProtocolError;
		this.sendNotice(socket, roomId, `Removed the custom emoji \`${key}\`.`);
		this.reply(socket, request, {});
	}

	/**
	 * `/server` (§4.1, its suggested convention), for admins: alone, a
	 * `~private` notice showing the server's `title`, `description` and
	 * `avatar` (§3.1) and where each comes from. `/server title <text>` and
	 * `/server description <text>` set one, with the rules of `SERVER_TITLE`
	 * and `SERVER_DESCRIPTION`; without the text they clear the stored value,
	 * so the deployment's variable applies again. `/server avatar` with one
	 * `upload` embed answers with its `write_url`, and the image becomes the
	 * server's avatar when the write finishes (finishEmoji); alone, it clears
	 * the avatar and deletes its image. A set or clear answers with a
	 * `~private` notice before the result (§1), and a change sends every
	 * connection a new `server` frame (announceServer).
	 */
	private async serverCommand(cap: AdminCapability, socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, args: ServerArgs): Promise<void> {
		assertAdmin(cap);
		if (args.field === "show") {
			this.sendNotice(socket, roomId, this.serverOverview());
			this.reply(socket, request, {});
			return;
		}
		if (args.field === "avatar") {
			if (args.upload) {
				let started = false;
				await this.runMutation(async () => {
					const upload = this.store.server.startAvatarUpload({ userId: attachment.userId!, now: nowMs() });
					this.reply(socket, request, await this.withWriteUrls({ embeds: [uploadResultEmbed(upload)] }));
					started = this.afterUploads({ uploads: [upload] });
				});
				if (started) await this.rescheduleAlarm();
				return;
			}
			let cleared: { changed: boolean; deletedUploads: string[] } = { changed: false, deletedUploads: [] };
			await this.runMutation(async () => {
				cleared = this.store.server.clearAvatar(nowMs());
			});
			this.deleteMedia(cleared.deletedUploads);
			if (cleared.changed) this.announceServer();
			this.sendNotice(socket, roomId, `${cleared.changed ? "Cleared the server's avatar." : "The server's avatar was not set with `/server avatar`."}\n\n${this.serverOverview()}`);
			this.reply(socket, request, {});
			return;
		}
		const chosen = args.field;
		const before = this.storedServerMetadata()[chosen];
		const next = args.value;
		if (next !== before) {
			await this.runMutation(async () => {
				this.store.server.setText(chosen, next, nowMs());
			});
			this.announceServer();
		}
		const done = next !== undefined ? `Set the server's ${chosen}.` : before !== undefined ? `Cleared the server's ${chosen}.` : `The server's ${chosen} was not set with \`/server ${chosen}\`.`;
		this.sendNotice(socket, roomId, `${done}\n\n${this.serverOverview()}`);
		this.reply(socket, request, {});
	}

	/**
	 * The server's `title`, `description` and `avatar` for `/server`, each
	 * with where it comes from: set with `/server`, a deployment variable, or
	 * neither.
	 */
	private serverOverview(): string {
		const stored = this.storedServerMetadata();
		const variables = { title: "SERVER_TITLE", description: "SERVER_DESCRIPTION", avatar: "SERVER_AVATAR" } as const;
		const shown = (field: keyof typeof variables, value: string): string => {
			// CommonMark, quoted in the list item as clients will show it.
			if (field === "description") return `\n${value.split("\n").map((text) => `  > ${text}`).join("\n")}`;
			if (field === "avatar") return value.startsWith("data:") ? ` a \`data:\` image of ${value.length} characters` : ` <${value}>`;
			// A plain name: shown as written, not as CommonMark.
			return ` ${value.replace(/[\\`*_{}[\]()#+\-.!|<>~&]/g, "\\$&")}`;
		};
		const general = this.generalDescription()?.trim();
		const lines = (["title", "description", "avatar"] as const).map((field) => {
			const own = stored[field] ?? this.config.server[field];
			const value = own ?? (field === "description" ? roomServerDescription(general) : undefined);
			const source = stored[field] !== undefined ? `set with \`/server ${field}\`` : own !== undefined ? `from \`${variables[field]}\`` : `from the default room \`${ROOM_ID}\`'s description`;
			if (value !== undefined) return `- **${field}** (${source}):${shown(field, value)}`;
			const why = field === "title" ? " (clients show the server's address)" : field === "description" && general ? ` (\`${ROOM_ID}\`'s description is longer than ${MAX_SERVER_DESCRIPTION_BYTES} bytes or holds control characters, so it is left out)` : "";
			return `- **${field}**: none${why}`;
		});
		return ["This server's title, description and avatar, as clients show it:", ...lines].join("\n");
	}

	/**
	 * Makes an emoji edit's catalog current (extension `ext:emoji`), inside
	 * runMutation so no other edit interleaves: its JSON is written to R2
	 * first, at a key named by its hash, so `catalog_url` never refers to a
	 * missing object; then the edit commits (Store.commitEmoji), the images
	 * and the catalog it releases are deleted, and every connection gets a
	 * new `server` frame with the new `catalog_url` (announceServer). Returns
	 * whether it applied.
	 */
	private async publishEmoji(draft: EmojiDraft): Promise<boolean> {
		const media = this.runtimeEnv.MEDIA;
		if (!media) return false;
		if (draft.key) {
			try {
				await this.stalls.track("r2", "put", media.put(draft.key, draft.json, { httpMetadata: { contentType: "application/json", cacheControl: "public, max-age=31536000, immutable" } }));
			} catch {
				return false;
			}
		}
		// A draft that no longer applies leaves its JSON in R2: the catalog it
		// was made from cannot change meanwhile, so it does not happen.
		const committed = this.store.server.commitEmoji(draft, nowMs());
		if (!committed.applied) return false;
		this.deleteMedia(committed.deletedUploads);
		this.announceServer();
		return true;
	}

	/**
	 * Sends every open connection a new `server` frame (§3.1), which fully
	 * replaces the one it had: after the custom emoji catalog, or the
	 * server's title, description or avatar (`/server`), changed. One
	 * frame is built for each origin, trigger list and kind (frameKind),
	 * since the frame depends on them.
	 */
	private announceServer(): void {
		const frames = new Map<string, Record<string, unknown>>();
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			const state = connectionAttachment(socket);
			// An owner's connection (ext:remote) is the owner's to send `server` frames on, not this server's.
			if (!state || state.closing || state.ownerLink !== undefined) continue;
			const origin = state.origin ?? null;
			const joined = this.wakesJoined(state);
			const view = this.viewOf(state);
			// The frame differs between views only by its kind (frameKind): one for everyone in `public`.
			const kind = this.frameKind(view);
			const cacheKey = `${joined ? 1 : 0} ${kind} ${originOfEndpoint(state.endpoint) ?? ""} ${origin ?? ""}`;
			let frame = frames.get(cacheKey);
			if (!frame) {
				frame = this.serverAnnouncement(origin, state.endpoint, joined, view);
				frames.set(cacheKey, frame);
			}
			this.sendServer(socket, state, frame, joined, kind);
		}
	}

	/**
	 * Whether a connection's user may be woken by push for trigger
	 * `joined` (§4.9.2), so its `server` frame lists it: where push is on,
	 * a registered user holding one of JOINED_WAKE_ROLES but an owner's bot
	 * (the store checks the same at registration and when it wakes).
	 */
	private wakesJoined(state: ConnectionAttachment): boolean {
		return !!this.config.push && !isBotId(state.userId) && JOINED_WAKE_ROLES.some((role) => hasRole(state, role));
	}

	/** Sends a connection a `server` frame that lists `joined` or not, and keeps which on its attachment. */
	private sendServer(socket: WebSocketConnection, state: ConnectionAttachment, frame: Record<string, unknown>, joined: boolean, kind: string): void {
		const sent = this.sentKind(state);
		if (!this.send(socket, frame) || (joined === (state.wakeJoined === true) && kind === sent)) return;
		if (joined) state.wakeJoined = true;
		else delete state.wakeJoined;
		// `full`, the one frame of `public`, is not kept.
		if (kind === "full") delete state.sv;
		else state.sv = kind;
		writeAttachment(socket, state);
	}

	/** The kind of `server` frame (frameKind) a connection was last sent: as kept, else the one it opened with. */
	private sentKind(state: ConnectionAttachment): string {
		return state.sv ?? "full";
	}

	/**
	 * After a sign-in or a role change: a new `server` frame for a connection
	 * whose triggers changed (wakesJoined), so its clients offer `joined`
	 * exactly while it works. Other connections get nothing.
	 */
	private syncServer(socket: WebSocketConnection): void {
		const state = connectionAttachment(socket);
		if (!state || state.closing) return;
		const joined = this.wakesJoined(state);
		const view = this.viewOf(state);
		const kind = this.frameKind(view);
		if (joined === (state.wakeJoined === true) && kind === this.sentKind(state)) return;
		this.sendServer(socket, state, this.serverAnnouncement(state.origin ?? null, state.endpoint, joined, view), joined, kind);
	}

	/** An admin command's sender, for AccountAdmin. */
	private adminRequest(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string): AdminRequest {
		return { socket, request, roomId, userId: attachment.userId!, ipKey: attachment.ipKey, ...(attachment.endpoint !== undefined ? { endpoint: attachment.endpoint } : {}) };
	}

	/** What AccountAdmin reaches of this object. */
	private accountAdminHost(): AccountAdminHost {
		return {
			store: this.store,
			tokens: this.tokens,
			withSessionLock: (fn) => this.withSessionLock(fn),
			runMutation: (fn) => this.runMutation(fn),
			broadcastRecord: (record) => this.broadcastRecord(record),
			reply: (socket, request, result) => this.reply(socket as WebSocketConnection, request, result),
			notice: (socket, roomId, text) => this.sendNotice(socket as WebSocketConnection, roomId, text),
			tokenLink: (socket, token, lead, fallback, code) => this.tokenLink(socket as WebSocketConnection, token, lead, fallback, code),
			endpointOf: (socket) => connectionAttachment(socket as WebSocketConnection)?.endpoint,
			connected: (userId) => this.connectionsOf(userId).length > 0,
			closeConnectionsOf: (userId, reason) => {
				for (const peer of this.connectionsOf(userId)) {
					const state = connectionAttachment(peer);
					if (state) this.closePolicy(peer, state, 1008, reason);
				}
			},
			liveRoomsOf: (userId) => this.liveRoomsOf(userId),
			removeIfEmpty: (roomId) => this.removeIfEmpty(roomId),
			deleteMedia: (keys) => this.deleteMedia(keys),
			historySoon: () => { if (this.history) this.historySoon(); },
			endLiveOf: (userIds) => this.endLiveOf(userIds),
			announceRemoved: (userId, rooms) => this.announceRemoved(userId, rooms),
			announceUser: (user, rooms, old) => this.announceUser(null, user, rooms, old),
			moveUserState: (from, to, profile) => this.moveUserState(from, to, profile),
			socketsOf: (userId) => this.connectionsOf(userId),
			closeSockets: (sockets, reason) => {
				for (const peer of sockets as WebSocketConnection[]) {
					const state = connectionAttachment(peer);
					if (state) this.closePolicy(peer, state, 1008, reason);
				}
			},
			gainRooms: (userId, gained, rooms) => this.gainRooms(userId, gained, rooms),
			rolesOf: (userId) => this.userOf(userId, "current")?.user.roles ?? [],
			settleTokenMovesLocked: (force) => this.settleTokenMovesLocked(force),
			tokenMovesOwed: () => { this.tokenMovesOwed = undefined; },
			fixedUserId: (userId) => isRemoteForm(userId) || this.remote?.linkServer(userId) !== undefined,
		};
	}

	/**
	 * Rooms `/merge-accounts` made `userId` a member of, taking over the
	 * merged account's memberships: no membership record is logged (the
	 * merged account's join, rewritten, is theirs), and those in the room are
	 * told by the merge's `user` `old`. Their connections now list `rooms`,
	 * and get each room as a join gives it (§4.2.3); a bot with none, at its
	 * webhooks.
	 */
	private gainRooms(userId: string, gained: readonly string[], rooms: readonly string[]): void {
		this.setRooms(userId, rooms);
		if (!gained.length) return;
		const now = nowMs();
		const totals = new Map<string, number>();
		const before = this.membersOf(gained, totals);
		const peer = this.connectionsOf(userId)[0];
		const state = peer ? connectionAttachment(peer) : null;
		let joiner = state ? this.complete(state) : null;
		const hooked = !joiner && !!this.store.webhooks?.of(userId).length;
		if (hooked) {
			const stored = this.store.accounts.get(userId);
			if (stored) joiner = { user_id: userId, name: stored.name, roles: this.storedRoles(stored), ...(stored.ext ? { ext: stored.ext } : {}) };
		}
		if (!joiner) return;
		for (const roomId of gained) {
			// A waiting account sees none outside the lobby, though the merged one was in it.
			if (state && !this.sees(state, roomId)) continue;
			const room = this.store.rooms.get(roomId, now);
			if (!room) continue;
			const update = this.joinedUpdate(room, before.get(roomId), joiner, totals.get(roomId));
			if (hooked) this.webhookRoomChange(userId, update);
			else this.sendToUser(userId, update);
		}
	}

	/**
	 * Tells every connection but the user's own that `/purge` removed them and
	 * what they left (§3.3.3): `new` of `{}`, and `old` with only the user_id.
	 * Not logged. Not only those in their rooms now: what they left in rooms
	 * they had left, or that a move took elsewhere, went too. But a user the
	 * lobby holds is told only when one of `rooms`, those the removed user was
	 * in, is the lobby or one of its threads: it learns of nobody it couldn't
	 * see (it is told of nobody when they are unknown).
	 */
	private announceRemoved(userId: string, rooms: readonly string[]): void {
		const frame = { method: "user", params: { new: {}, old: { user_id: userId } } };
		// A user the lobby holds learns only of someone it could see: one in the lobby or its threads.
		let seen: boolean | undefined;
		const lobbySees = () => seen ??= rooms.some((roomId) => this.inLobby(roomId));
		for (const peer of this.ctx.getWebSockets()) {
			const state = connectionAttachment(peer);
			if (!state?.userId || state.userId === userId || state.userId === BOT_ID_PREFIX + userId) continue;
			if (this.restricted(state) && !lobbySees()) continue;
			this.deliverTo(peer as WebSocketConnection, frame);
		}
	}

	/**
	 * The account upkeep, asked hourly: records that connected users are
	 * active, so a connection longer than `DORMANT_ACCOUNT_DAYS` does not
	 * leave them dormant, and removes accounts dormant for
	 * `DELETE_AFTER_DORMANT_DAYS` (Store.pruneDormantIdentities; never one
	 * connected now, the store pacing its runs within a day), revoking their
	 * tokens. Once a UTC day per instance it marks accounts dormant
	 * (Store.markDormant), frees retired `user_id`s, only after revoking
	 * every token of each and its bot, so none can sign in to a later account
	 * under the id (Store.dueRetiredUserIds), and clears mutes that ran out
	 * (Store.clearExpiredMutes). It comes back soon while a full batch left
	 * more.
	 */
	private async upkeepAccounts(now: number): Promise<void> {
		const connected = new Set<string>();
		const signedIn = new Set<string>();
		for (const peer of this.ctx.getWebSockets()) {
			const state = connectionAttachment(peer);
			if (!state?.userId) continue;
			connected.add(state.userId);
			if (state.tier === "registered") signedIn.add(state.userId);
		}
		this.upkeepAt = now + 3_600_000;
		for (const userId of signedIn) this.store.accounts.noteActive(userId, now);
		try {
			// One synchronous transaction: nothing interleaves with it.
			const result = this.store.accounts.pruneDormant(now, connected);
			if (result.more) {
				this.upkeepAt = now;
				this.maintenanceSoon(now);
			}
			if (result.pruned.length) {
				// A token move owed into a pruned account finishes first, so the revoke reaches it.
				await this.withSessionLock(() => this.settleTokenMovesLocked());
				await this.tokens.forget(result.pruned, "maintenance");
			}
		} catch { /* retried in an hour; tokens are revoked again before an id is freed */ }
		const day = utcDay(now);
		if (this.upkeepDay === day) return;
		let done = true;
		try {
			// A full batch: more may be due, marked in the next run rather than tomorrow's.
			if (this.store.accounts.markDormant(now, connected).more) {
				done = false;
				this.upkeepAt = now;
				this.maintenanceSoon(now);
			}
		} catch (error) {
			// Refused by the day's maintenance budget: tomorrow's pass resumes from its
			// cursor, rather than every hour reading a window it cannot write.
			if (!(error instanceof StoreError && error.code === "retry_after")) done = false;
		}
		try {
			const due = this.store.accounts.dueRetiredIds(now);
			if (due.length) {
				// Revoke first: a failure leaves the ids retired, retried next time. A token move
				// owed into one finishes before, so none lands on whoever is given the id next.
				await this.withSessionLock(() => this.settleTokenMovesLocked());
				await this.tokens.forget([...due, ...due.filter((userId) => !isBotId(userId)).map((userId) => BOT_ID_PREFIX + userId)], "maintenance");
				this.store.accounts.freeRetiredIds(due, now);
			}
			// A full batch of either: more are due, freed in the next run rather than tomorrow's.
			if (due.length >= RETIRED_SWEEP_BATCH || this.store.accounts.moreChangesDue()) {
				done = false;
				this.upkeepAt = now;
				this.maintenanceSoon(now);
			}
		} catch { done = false; }
		try { this.store.accounts.clearExpiredMutes(now); } catch { done = false; }
		if (done) this.upkeepDay = day;
	}

	/** Runs the alarm's maintenance again shortly: batched work left more behind. */
	private maintenanceSoon(now: number): void {
		this.deadlines.maintenance.soonest(now + 1_000);
	}

	/**
	 * Runs history upkeep (runHistory) on an alarm in a second, for a
	 * `/purge` or `/rename` the tiers below have to apply; history pages
	 * that read them apply it meanwhile (HistoryChain.read).
	 */
	private historySoon(): void {
		this.historySchedule.request();
		this.maintenanceSoon(nowMs());
		this.ctx.waitUntil(this.rescheduleAlarm().catch(() => undefined));
	}

	/**
	 * Runs `fn` under a history lease for `holder`, refusing (as `invalid_params`)
	 * while what it excludes runs (src/history/schedule.ts); on release, a
	 * cycle that waited for it is asked for.
	 */
	private async underHistoryLease<H extends HistoryHolder, R>(holder: H, fn: (lease: HistoryLease<H>) => Promise<R>): Promise<R> {
		const lease = this.historySchedule.acquire(holder);
		if (isRefusal(lease)) throw { name: "invalid_params", message: refusalMessage(lease) } satisfies ProtocolError;
		// The schedule's lease lives in memory; an import's journal outlives a restart. An
		// unfinished import resumed later would write back what a /purge or /rename removed.
		if (holder.kind === "rewrite") {
			let pending: boolean;
			try {
				pending = this.store.history.importJournal() !== undefined;
			} catch (error) {
				lease.release();
				throw error;
			}
			if (pending) {
				lease.release();
				throw { name: "invalid_params", message: "Unfinished history import is pending: run its `/history import <key>` again to finish it, or `/history import <key> restart` to abandon it; /purge and /rename wait until then" } satisfies ProtocolError;
			}
		}
		try {
			return await fn(lease);
		} finally {
			if (lease.release().cycleSoon) {
				this.maintenanceSoon(nowMs());
				this.ctx.waitUntil(this.rescheduleAlarm().catch(() => undefined));
			}
		}
	}

	/**
	 * `lead` and a link that brings `token` to any Apron app (Appendix A.4),
	 * for the WebSocket URL this connection reached, as one line of a notice;
	 * none when that URL isn't known. With `code`, the link is written as
	 * code: one for sending on, which opened here would sign this app in
	 * with someone else's token.
	 */
	private tokenLink(socket: WebSocketConnection, token: string, lead: string, fallback?: string, code = false): string[] {
		const endpoint = connectionAttachment(socket)?.endpoint ?? fallback;
		if (!endpoint) return [];
		const link = apronLink(endpoint, { token });
		return [code ? `${lead}: \`${link}\`` : `${lead}: <${link}>`];
	}

	/**
	 * A connection's user as a current object (§3.3): `you`, `new`, and room
	 * `users`. A registered user's carries `roles`, `[]` when the user has none
	 * (§3.3: an empty value means cleared), so any current object clears a
	 * role the user lost, even for a client that missed the `user`
	 * notification. Guests carry no `roles`, but in lobby mode, where they
	 * carry `["guest"]` (factsOf).
	 */
	private current(attachment: ConnectionAttachment): PublicUser | null {
		const facts = this.factsOf(attachment);
		return facts && userObject(facts, "current");
	}

	/**
	 * A connection's user as a complete object (§3.3), as `you` in results
	 * and room `users` carry it: its current object with the user's whole
	 * `ext` (§4.13), from the attachment. Notifications of a change carry
	 * only the `ext` keys it changed, so they use current.
	 */
	private complete(attachment: ConnectionAttachment): PublicUser | null {
		const facts = this.factsOf(attachment);
		return facts && userObject(facts, "complete");
	}

	/**
	 * A connection's user as UserFacts (attachmentFacts), with the lobby's
	 * computed roles, never stored nor granted: `waiting` on a waiting
	 * account, and in lobby mode only, `guest` on a guest, with `welcomed`
	 * beside it once an admin or mod welcomed it. Outside lobby mode a
	 * guest's objects carry no `roles`, as before there were access modes.
	 */
	private factsOf(attachment: ConnectionAttachment): UserFacts | null {
		const facts = attachmentFacts(attachment);
		if (!facts) return facts;
		if (attachment.tier === "registered") return this.restricted(attachment) ? { ...facts, roles: [...(attachment.roles ?? []), WAITING_TIER] } : facts;
		if (this.config.access !== "lobby") return facts;
		return { ...facts, roles: attachment.lobby === "welcomed" ? [GUEST_ROLE, "welcomed"] : [GUEST_ROLE] };
	}

	/**
	 * A user's object at `detail` (UserDetail) whether or not they are
	 * connected, with the rooms they are in: from a live connection, guests
	 * included, else a registered user's stored identity (one read). Null
	 * for an unknown user.
	 */
	private userOf(userId: string, detail: UserDetail): { user: PublicUser; rooms: string[] } | null {
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			const facts = state && !state.closing && state.userId === userId ? this.factsOf(state) : null;
			if (facts) return { user: userObject(facts, detail), rooms: this.liveRoomsOf(userId) ?? state!.rooms ?? [] };
		}
		if (isGuestId(userId)) return null;
		const stored = this.store.accounts.get(userId);
		return stored ? { user: userObject(storedFacts({ ...stored, roles: this.storedRoles(stored) }), detail), rooms: stored.rooms } : null;
	}

	/**
	 * The roles a stored account shows (§3.3): its stored ones, and the
	 * computed `waiting` for a waiting account while the server is not
	 * public, as its connections and the store's listings show it.
	 */
	private storedRoles(stored: Pick<StoredIdentity, "roles" | "waiting">): string[] {
		return stored.waiting && this.config.access !== "public" ? [...stored.roles, WAITING_TIER] : stored.roles;
	}

	/** A registered user's current object (§3.3) whether or not they are connected (userOf). */
	private currentOf(userId: string): { user: PublicUser; rooms: string[] } | null {
		return this.userOf(userId, "current");
	}

	/**
	 * What an archive's header says of this server (ARCHIVE.md §2): its
	 * WebSocket URL, from PUBLIC_ORIGIN or else its host (serverHost), and
	 * the origins its media loads from.
	 */
	private archiveHeader(): { server: string; media: string[] } {
		const origin = this.config.uploads?.publicOrigin || this.config.liveText?.publicOrigin || `https://${this.config.serverHost}`;
		const host = new URL(origin).host;
		const media = [...new Set([origin, ...(this.config.uploads?.mediaOrigin ? [this.config.uploads.mediaOrigin] : [])])];
		return { server: `wss://${host}/`, media };
	}

	/** Exported records as clients get them: terminal output kept in R2 put back, its internal reference never written. */
	private async exportRecords(records: ChatRecord[]): Promise<PublicRecord[]> {
		const values = records.map(refsOf);
		const held = values.filter((value) => value !== undefined);
		if (held.length) await this.loadTerminalOutputs(held);
		return asPublic(records.map((record, index) => {
			const value = values[index];
			return value ? { ...record, record_json: JSON.stringify(withTerminalOutputs(value, (key) => this.cachedOutput(key))) } : record;
		}));
	}

	/** The chain exports and imports go through: the history chain, or SQLite alone. */
	private archiveChain(): HistoryChain {
		return archiveChain(this.history, { store: this.store.history, limits: this.config.limits, clock: { now: nowMs } });
	}

	/** Where `/history export` writes backups and `/history import` reads them: the history blob store (HISTORY_BLOB), through HISTORY_CODECS. */
	private backupStore(): BackupStore {
		const store = blobStoreOf(this.runtimeEnv);
		if (!store) throw { name: "invalid_params", message: "No backup store: bind an R2 bucket as HISTORY_BLOB (docs/configuration.md, Backups and imports)" } satisfies ProtocolError;
		return new BackupStore(store, HISTORY_CODECS);
	}

	/** Writes one backup of `kind` with the configured settings (writeBackup). */
	private writeBackup(backups: BackupStore, kind: BackupKind, roomIds: readonly string[] = []): ReturnType<typeof writeBackup> {
		return writeBackup(this.archiveChain(), this.store.history.export(), backups, this.config.backups, kind, {
			server: this.config.serverHost, clock: { now: nowMs }, ...(roomIds.length ? { roomIds: [...roomIds] } : {}),
			header: this.archiveHeader(), prepare: (records) => this.exportRecords(records),
		});
	}

	/**
	 * `/history`: `status` shows each tier, its state and what holds of the
	 * invariants; `export [<room_id>...]` writes a backup to the backup store
	 * and names its key; `import <key> [dry-run] [match|new] [renumber]` reads
	 * a backup or an ARCHIVE.md file from it (decoded through the codecs it
	 * names) and reports what it added, or would.
	 */
	private async historyCommand(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string, args: HistoryArgs): Promise<void> {
		assertAdmin(cap);
		const now = nowMs();
		const done = (text: string) => {
			this.sendNotice(socket, roomId, text);
			this.reply(socket, request, {});
		};
		if (args.action === "export" || args.action === "import") {
			await this.underHistoryLease({ kind: "job", job: args.action }, () => this.historyJob(cap, args, done));
			return;
		}
		switch (args.action) {
			case "status":
				done([...await this.historyStatus(now), ...await detailLines(this.archiveChain())].join("\n"));
				return;
		}
	}

	/** `/history export` and `/history import` (historyCommand), one at a time. */
	private async historyJob(cap: AdminCapability, args: Extract<HistoryArgs, { action: "export" | "import" }>, done: (text: string) => void): Promise<void> {
		assertAdmin(cap);
		// Without D1, an export would miss what it holds, and an import would place records wrongly.
		const off = await this.d1Missing();
		if (off) throw { name: "invalid_params", message: off === "unbound" ? `History tier ${D1_TIER} (D1) holds history but HISTORY_D1 is unbound in this deploy: exports and imports wait until it is bound` : `History tier ${D1_TIER} (D1) holds history but LIMIT_HISTORY_D1_RECORDS is 0 in this deploy: exports and imports wait until it is above 0` } satisfies ProtocolError;
		switch (args.action) {
			case "export": {
				const store = this.backupStore();
				let result: Awaited<ReturnType<typeof writeBackup>>;
				try {
					result = await this.writeBackup(store, "manual", args.roomIds);
				} catch (error) {
					// A failing store: said plainly; an upload begun is aborted.
					throw { name: "invalid_params", message: error instanceof Error ? error.message : String(error) } satisfies ProtocolError;
				}
				const truncated = result.truncated.length
					? `\nMembers truncated in ${result.truncated.length} rooms (${result.truncated.map((room) => `\`${room.room_id}\` ${room.kept} of ${room.members}`).join(", ")}): a listing carries at most ${MAX_LISTING_MEMBERS} members.`
					: "";
				done(`Backed up ${result.rooms} rooms, ${result.users} users and ${result.records} records to \`${result.key}\`.${truncated}${importableWarning(result.records, result.decodedBytes)}`);
				return;
			}
			case "import": {
				const key = args.key;
				const backups = this.backupStore();
				let report: ImportReport;
				try {
					// Read twice as a stream, bounded stored and decoded (a small file may decode to a great deal), and by its records (MAX_IMPORT_RECORDS).
					const opened = await backups.source(key, MAX_IMPORT_BYTES);
					if (!opened) throw new Error(`No backup ${key}`);
					report = await importArchive(this.archiveChain(), this.store.history.restore(), opened.source, {
						clock: { now: nowMs }, server: this.archiveHeader().server, dryRun: args.dryRun,
						// Only an authenticating codec, read to the end, makes a file this server's own.
						provenance: opened.provenance,
						users: args.users ?? "auto",
						ids: args.renumber ? "renumber" : "original",
						restart: args.restart,
					});
				} catch (error) {
					// A damaged backup, an unknown codec or an unreadable file: said plainly, nothing written. A failure
					// while writing (a day's budget spent, say) leaves the journal: the same command goes on from where it got.
					throw { name: "invalid_params", message: error instanceof Error ? error.message : String(error) } satisfies ProtocolError;
				}
				done(importNotice(report));
				if (!report.dryRun && report.roomsAdded.length) {
					try { this.announceUpdated(this.store.rooms.list(nowMs(), { withPrivate: true })); } catch { /* listed on the next room_list */ }
				}
				return;
			}
		}
	}

	/**
	 * The scheduled backup (BACKUP_EVERY), on a full alarm: once its interval
	 * has passed since the last, it writes one. A failure is logged and tried
	 * again on the next interval's alarm; never throws.
	 */
	private async runScheduledBackup(now: number): Promise<void> {
		const everySeconds = this.config.backups.everySeconds;
		if (everySeconds === undefined || this.historySchedule.holder !== undefined) return;
		try {
			const last = this.store.history.metaNumber(META_SCHEDULED_BACKUP, now);
			if (now < last + everySeconds * 1_000) return;
			const blobs = blobStoreOf(this.runtimeEnv);
			const store = blobs && new BackupStore(blobs, HISTORY_CODECS);
			const missing = await this.d1Missing();
			if (!store || missing) {
				// Said once a wake: a backup that silently never runs is no backup.
				if (!this.backupUnboundWarned) {
					this.backupUnboundWarned = true;
					console.warn(JSON.stringify({ event: "history_export_unbound", reason: store ? `the D1 history tier is off (${missing === "unbound" ? "HISTORY_D1 unbound" : "LIMIT_HISTORY_D1_RECORDS is 0"})` : "no backup store: bind HISTORY_BLOB" }));
				}
				return;
			}
			// Noted first: a failing backup waits its interval rather than retrying on every alarm.
			this.store.history.setMeta(META_SCHEDULED_BACKUP, String(now), now);
			const result = await this.underHistoryLease({ kind: "job", job: "backup" }, () => this.writeBackup(store, "scheduled"));
			console.log(JSON.stringify({ event: "history_export", key: result.key, records: result.records, decoded_bytes: result.decodedBytes, deleted: result.deleted.length }));
			if (result.records > MAX_IMPORT_RECORDS || result.decodedBytes > MAX_IMPORT_BYTES) {
				console.warn(JSON.stringify({ event: "history_export_unimportable", key: result.key, records: result.records, decoded_bytes: result.decodedBytes, max_import_records: MAX_IMPORT_RECORDS, max_import_bytes: MAX_IMPORT_BYTES }));
			}
		} catch (error) {
			console.warn(JSON.stringify({ event: "history_export_failed", message: error instanceof Error ? error.message : String(error) }));
		}
	}

	/** Sends one connection a `~private` markdown notice in a room (Appendix A.1). */
	private sendNotice(socket: WebSocketConnection, roomId: string, text: string): void {
		this.send(socket, { method: "message", params: { room_id: roomId, from: { ...PRIVATE_IDENTITY }, body: { text, format: "markdown" } } });
	}

	/**
	 * `/admin <user_id>`: gives a registered user (not a bot or guest) the
	 * `admin` role; `/admin remove <user_id>` takes it away (not from `admin`
	 * itself). The sender gets a `~private` notice before the result (§1).
	 */
	private grantAdmin(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string, userId: UserIdArg, remove: boolean): void {
		assertAdmin(cap);
		const { changed, who } = this.changeRole(cap, userId, "admin", !remove);
		const text = remove
			? (changed ? `${who} is no longer an admin.` : `${who} was not an admin.`)
			: (changed ? `${who} is now an admin.` : `${who} is already an admin.`);
		this.sendNotice(socket, roomId, text);
		this.reply(socket, request, {});
	}

	/**
	 * `/role <user_id>`: tells the sender a user's roles. `/role <user_id>
	 * <role>` gives them the role, or takes it away when they have it. Any
	 * role name is a label shown in `roles` (§3.3); `admin` also lets them run
	 * the admin commands, `mod` and `threader` let them move other users'
	 * messages (as `admin` does), `admin` and `mod` let them create top-level
	 * rooms, `admin`, `mod` and `friend` let them use `/emoji` (EMOJI_ROLES),
	 * and `bot` makes them a bot. Any role but `unclaimed` puts their posts
	 * under the trusted limits. The sender gets a
	 * `~private` notice before the result (§1).
	 */
	private role(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string, userId: UserIdArg, role?: string): void {
		assertAdmin(cap);
		if (role === undefined) {
			const identity = userId.startsWith("guest_") ? null : this.store.accounts.get(userId);
			if (!identity) throw { name: "invalid_params", message: `${userId} is not a registered user`.slice(0, 200) } satisfies ProtocolError;
			const who = `**${identity.name || userId}** (\`${userId}\`)`;
			const roles = this.storedRoles(identity);
			this.sendNotice(socket, roomId, roles.length ? `${who} has the roles ${roles.map((role) => `\`${role}\``).join(", ")}.` : `${who} has no roles.`);
			this.reply(socket, request, {});
			return;
		}
		const { changed, on, who } = this.changeRole(cap, userId, role);
		const text = on
			? (changed ? `${who} now has the role \`${role}\`.` : `${who} already has the role \`${role}\`.`)
			: (changed ? `${who} no longer has the role \`${role}\`.` : `${who} did not have the role \`${role}\`.`);
		this.sendNotice(socket, roomId, text);
		this.reply(socket, request, {});
	}

	/**
	 * Gives a user a role, takes it away, or toggles it (Store.setRole). On a
	 * change the user's connections keep the new roles, and it is announced:
	 * a role change is a profile change (§3.3), `user` `you` to the user's
	 * connections and `new` to those who share a room with them, with
	 * `roles: []` when the last role went.
	 */
	private changeRole(cap: AdminCapability, userId: string, role: string, on?: boolean): { changed: boolean; on: boolean; who: string } {
		assertAdmin(cap);
		const result = this.store.accounts.setRole({ userId, role, on, now: nowMs() });
		const who = `**${result.name || userId}** (\`${userId}\`)`;
		if (result.changed) {
			for (const peer of this.connectionsOf(userId)) {
				const state = connectionAttachment(peer);
				if (!state) continue;
				state.roles = result.roles;
				writeAttachment(peer, state);
			}
			const current = this.currentOf(userId);
			if (current) this.announceUser(null, current.user, current.rooms);
		}
		return { changed: result.changed, on: result.on, who };
	}

	/**
	 * `/kick <user_id>`: removes a user from the room of the command, as if
	 * they had left it (§4.2.2): a registered user's leave is stored and
	 * logged, its membership going to the room's members, and a guest's
	 * leaves its connections. Either way the user's connections get
	 * `room_update` `left`; they may join again. The limits charged are the
	 * admin's. The sender gets a `~private` notice before the result (§1).
	 */
	private async kick(cap: AdminCapability, socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, userId: UserIdArg): Promise<void> {
		assertAdmin(cap);
		if (userId === attachment.userId) throw { name: "denied", message: "You can't kick yourself; leave the room instead" } satisfies ProtocolError;
		// Thrown after the mutation: runMutation treats any other error as fatal.
		if (!await this.removeMember(attachment, roomId, userId)) throw { name: "invalid_params", message: `${userId} is not in this room`.slice(0, 200) } satisfies ProtocolError;
		this.sendNotice(socket, roomId, `Removed \`${userId}\` from this room.`);
		this.reply(socket, request, {});
	}

	/**
	 * Removes another user from a room, as if they had left it (§4.2.2), for
	 * `/kick` and `room_leave` with a `user_id`: a registered user's leave is
	 * stored and logged, charged to the remover's posting limits, and its
	 * membership goes to the room's members; a connected guest's leaves its
	 * connections. Either way the user's connections get `room_update`
	 * `left`. Returns whether the user was in the room. `attachment` is the
	 * remover's connection, or for the idle bot sweep a limiter key alone.
	 */
	private async removeMember(attachment: { ipKey: string; userId?: string; origin?: string }, roomId: string, userId: string): Promise<boolean> {
		if (!this.store.accounts.exists(userId)) {
			// A guest's rooms live in its connections only.
			const rooms = this.liveRoomsOf(userId);
			if (!rooms?.includes(roomId)) return false;
			this.setRooms(userId, rooms.filter((id) => id !== roomId));
			this.sendToUser(userId, roomUpdate("left", { room_id: roomId }));
			this.removeIfEmpty(roomId);
			// Logged as its own leave of the lobby is.
			for (const peer of this.connectionsOf(userId)) {
				const state = connectionAttachment(peer);
				if (state) await this.guestLobbyChange(peer, state, roomId, false);
			}
			return true;
		}
		let changed = false;
		await this.runMutation(async () => {
			const change = this.store.rooms.changeMembership({ userId, ipKey: attachment.ipKey, roomId, join: false, now: nowMs(), actorId: attachment.userId });
			if (!change.changed) return;
			changed = true;
			if (change.membership) this.broadcastRecord(change.membership, userId);
			this.setRooms(userId, change.rooms);
			this.sendToUser(userId, leftUpdate(roomId, change.membership));
			this.noteLeft(attachment.ipKey === BOT_SWEEP_KEY ? "bot_sweep" : "removed", roomId, userId, attachment, change.membership);
			this.removeIfEmpty(roomId);
		});
		return changed;
	}

	// ─────────────── extension ext:remote (src/remote/): the hooks' other ends ───────────────

	/**
	 * ext:remote hook (dispatch), only while the feature is on: a link's
	 * webhook and act-as requests (actAs), and a local user's `message`,
	 * `reactions` or `room_set` in a mirror room, which the mirror sends to
	 * the room's owner (Federation.forward). True when handled here.
	 */
	private async remoteRequest(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame): Promise<boolean> {
		const remote = this.remote!;
		const server = attachment.tier === "registered" && this.isLinkConnection(attachment) ? remote.linkServer(attachment.userId) : undefined;
		if (server !== undefined) {
			if (request.method === "push_register" && request.params.kind === "webhook" && this.store.webhooks && this.webhookSigning) {
				await this.handleLinkWebhook(this.store.webhooks, socket, attachment, request, server);
				return true;
			}
			return this.actAs(socket, attachment, request, attachment.userId!, server);
		}
		if (!identityOf(attachment) || (request.method !== "message" && request.method !== "reactions" && request.method !== "room_set")) return false;
		return remote.forward(socket, attachment as FederationClient, request, (userId) => this.store.accounts.get(userId)?.roles.some((role) => role === "admin" || role === "mod") ?? false);
	}

	/**
	 * An owner's sign-in on a connection it opened (extension `ext:remote`,
	 * the recipe's Link connections), with a token this server keeps for it
	 * and its own address in `ext.remote.server` (Federation.ownerSignIn):
	 * answered with `you`, the owner as this server knows it, with no
	 * account. This server then sends nothing more until the owner's
	 * `server` frame, after which it is the link's client on the connection
	 * (ownerFrame).
	 */
	private handleOwnerSignIn(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string): void {
		if (attachment.tier !== "pending" || attachment.ownerLink !== undefined) throw { name: "denied", message: "You are already signed in, reconnect to switch accounts" } satisfies ProtocolError;
		const { server, you } = this.remote!.ownerSignIn(token, request.params);
		const current = connectionAttachment(socket) ?? attachment;
		current.ownerLink = server;
		current.authScheme = "token";
		writeAttachment(socket, current);
		this.reply(socket, request, { you });
		console.log(JSON.stringify({ event: "remote_owner_signed_in", server }));
	}

	/**
	 * ext:remote hook (socketMessage): a frame on an owner's connection
	 * (ConnectionAttachment.ownerLink), where this server is the link's
	 * client: Federation's, past every limit of a user's connection, as a
	 * connection this server dialed is.
	 */
	private ownerFrame(socket: WebSocketConnection, attachment: ConnectionAttachment, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== "string" || !this.remote) {
			this.closePolicy(socket, attachment, 1003, typeof message !== "string" ? "Binary application frames are not supported" : "This server no longer mirrors other servers' rooms");
			return Promise.resolve();
		}
		return this.remote.ownerFrame(socket, attachment.connId, attachment.ownerLink!, message, attachment.ownerReady === true);
	}

	/**
	 * A link's webhook (extension `ext:remote`): `push_register` kind
	 * `webhook` with the trigger `records` and the mode `thin`, whose `url`
	 * is `https`, or `http` on a loopback host, on the host and port of the
	 * link's server (linkWebhookUrlError). Verified, then called, as any
	 * webhook, for every record of the link's rooms (remoteDelivered), with
	 * no `token` in its calls.
	 */
	private async handleLinkWebhook(webhooks: Webhooks, socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, server: string): Promise<void> {
		const params = request.params;
		const sent = requiredString(params, "url");
		if (utf8Bytes(sent) > MAX_PUSH_URL_BYTES) throw { name: "too_large", message: `url is at most ${MAX_PUSH_URL_BYTES} bytes` } satisfies ProtocolError;
		const triggers = params.triggers;
		if (triggers !== undefined && (!Array.isArray(triggers) || triggers.some((entry) => typeof entry !== "string"))) throw { name: "invalid_params", message: "triggers must be an array of trigger names" } satisfies ProtocolError;
		if (!Array.isArray(triggers) || !triggers.includes("records")) throw { name: "invalid_params", message: "Link webhooks must have the trigger records" } satisfies ProtocolError;
		if (params.mode !== "thin") throw { name: "invalid_params", message: "Link webhooks must have the mode thin" } satisfies ProtocolError;
		const problem = linkWebhookUrlError(sent, server);
		if (problem) throw { name: "invalid_params", message: problem } satisfies ProtocolError;
		const url = new URL(sent).href;
		const endpoint = attachment.endpoint ?? `wss://${this.config.serverHost}/`;
		const { hook, verify } = webhooks.register({ userId: attachment.userId!, url, server: endpoint, triggers: RECORDS_TRIGGER, mode: "thin", endpointId: newWebhookId("wh_"), now: nowMs() });
		this.store.push?.remove({ userId: attachment.userId!, url, now: nowMs() });
		this.reply(socket, request, webhookResult(hook));
		this.startWebhook(hook, verify);
	}

	/**
	 * ext:remote hook, for each delivery (deliver): a link's webhook is
	 * called for every record of the rooms the link is in (trigger
	 * `records`), and a membership record goes to Federation.onRecord. No
	 * SQL while no link holds a webhook.
	 */
	private remoteDelivered(value: unknown, rooms: readonly string[]): void {
		if (!isObject(value) || !isObject(value.params)) return;
		const params = value.params;
		const records: Array<{ room_id: string; log_id: string }> = [];
		if ((value.method === "message" || value.method === "reactions") && typeof params.log_id === "string") {
			for (const roomId of rooms) records.push({ room_id: roomId, log_id: params.log_id });
		} else if (value.method === "room_update") {
			for (const record of Array.isArray(params.memberships) ? params.memberships : []) {
				if (!isObject(record) || typeof record.room_id !== "string" || typeof record.log_id !== "string") continue;
				records.push({ room_id: record.room_id, log_id: record.log_id });
				try {
					this.remote!.onRecord({ method: "membership", params: record });
				} catch (error) {
					console.warn(JSON.stringify({ event: "remote_membership_hook_failed", reason: errorToProtocol(error).message }));
				}
			}
			for (const room of Array.isArray(params.updated) ? params.updated : []) {
				if (isObject(room) && typeof room.room_id === "string" && typeof room.log_id === "string") records.push({ room_id: room.room_id, log_id: typeof room.latest_log_id === "string" ? room.latest_log_id : room.log_id });
			}
		}
		if (!records.length || !this.store.webhooks || !this.webhookSigning) return;
		let hooks: WebhookRecord[];
		try {
			hooks = this.store.webhooks.all().filter((hook) => (hook.triggers & RECORDS_TRIGGER) !== 0);
		} catch {
			return;
		}
		for (const hook of hooks) {
			const linkRooms = this.remote!.linkRooms(hook.userId);
			for (const record of records) {
				if (!linkRooms.has(record.room_id)) continue;
				if (!webhookCallable(hook)) {
					this.webhookQueue(hook.endpointId).gap = true;
					continue;
				}
				this.queueWebhook(hook, { record });
			}
		}
	}

	/**
	 * A link's act-as request (extension `ext:remote`): from a link bound to
	 * `server`, a `message`, `reactions`, `me`, `room_join`, `room_leave` or
	 * `room_set` whose `params.ext.remote.user_id` names a user runs as that
	 * remote user (made on first use): of `server`, or with
	 * `ext.remote.server` too, of that server, which the link relays (`via`
	 * the link). Its result and records reach the link's connection as
	 * usual, each record before the result. False for any other request,
	 * which runs as the link itself; a link's own `room_set` is `denied`.
	 *
	 * `ext.remote.name`, the user's name on the mirror, which a mirror sends
	 * with each request: a new remote user takes it, and one whose name
	 * differs is renamed first, as by a `me` with it (remoteRename). It never
	 * fails the request: cut to the name limits, and left out where a rename
	 * is refused; one that is no string, or empty, is none. A `me`'s own
	 * `name` wins over it. The request is handled without it, so a resend is
	 * the same request however the name changed meanwhile.
	 */
	private async actAs(socket: WebSocketConnection, attachment: ConnectionAttachment, original: RequestFrame, link: string, server: string): Promise<boolean> {
		const method = original.method;
		if (method !== "message" && method !== "reactions" && method !== "me" && method !== "room_leave" && method !== "room_set" && method !== "room_join") return false;
		const target = actAsTarget(original.params);
		if (target === undefined) {
			if (method === "room_set") throw { name: "denied", message: "Links make and save threads as their remote users, not with their own room_set" } satisfies ProtocolError;
			return false;
		}
		const problem = remoteIdError(target.userId);
		if (problem) throw { name: "invalid_params", message: problem } satisfies ProtocolError;
		const params = withoutRemoteName(original.params);
		const request: RequestFrame = params === original.params ? original : { ...original, params };
		// The name the user is renamed to first, cleaned as a stored name is: not a `me`'s that names the user itself.
		const renameTo = target.name === undefined || (method === "me" && params.name !== undefined) ? undefined : storedName(target.name, this.config.limits) || undefined;
		this.assertMayWrite(attachment);
		let origin = server;
		let via: string | undefined;
		if (target.server !== undefined) {
			const named = normalizeAddress(target.server);
			if (!named) throw { name: "invalid_params", message: "ext.remote.server must be an address" } satisfies ProtocolError;
			if (named !== server) {
				if (named === this.config.remoteSelf) throw { name: "denied", message: "This server's own users act as themselves" } satisfies ProtocolError;
				// The direct path wins: a relayed user of a server this server links to itself is refused.
				if (Object.values(this.store.remote!.links()).some((entry) => sameAddress(entry.server, named))) throw { name: "denied", message: `This server links to ${named} itself` } satisfies ProtocolError;
				origin = named;
				via = server;
			}
		}
		const remote: Record<string, unknown> = { server: origin, user_id: target.userId, ...(via ? { via } : {}) };
		const store = this.store.remote!;
		const operation = { method, params: request.params };
		// A resend of a request this remote user made already (§1.2), kept in SQL across restarts: its result, and nothing new.
		const resent = (userId: string) => request.id !== undefined && method !== "me" ? store.accepted(userId, request.id, operation) : undefined;
		const replayed = (accepted: ReturnType<typeof resent>) => {
			if (!accepted) return false;
			if (!accepted.same) throw { name: "invalid_params", message: "This request ID was already used for another request" } satisfies ProtocolError;
			this.reply(socket, request, accepted.result);
			return true;
		};
		if (method === "room_leave") {
			const known = store.user(origin, target.userId);
			const mine = known && (known.via ?? known.server) === server ? known : undefined;
			// Renamed first, a resend too: the name is the user's now, not part of the request.
			if (mine && renameTo !== undefined) await this.remoteRename(attachment, mine.userId, link, renameTo);
			if (mine && replayed(resent(mine.userId))) return true;
			const roomId = requiredString(request.params, "room_id");
			this.assertLinkIn(socket, attachment, roomId);
			await this.runMutation(async () => {
				if (mine) {
					this.changeMemberNow({ userId: mine.userId, roomId, join: false, ipKey: attachment.ipKey, link });
					// Kept, as a mutation's is, so that a resend after a later join does not leave again.
					if (request.id !== undefined) store.accept(mine.userId, request.id, operation, {});
				}
				this.reply(socket, request, {});
			});
			return true;
		}
		if (!authorityFitsRemote(origin)) throw { name: "invalid_params", message: `Host of ${origin} cannot end a user_id` } satisfies ProtocolError;
		const candidates = remoteUserIdCandidates(target.userId, origin);
		// No remote user is made for a request that would change nothing, or that is refused before it would run.
		if (!store.user(origin, target.userId) && this.actAsNobody(socket, attachment, request, remote, candidates, renameTo)) return true;
		const ensured = this.store.remote!.ensureUser({
			server: origin, remoteId: target.userId, ...(via ? { via } : {}), name: renameTo ?? storedName(target.userId, this.config.limits), now: nowMs(), ipKey: attachment.ipKey,
			candidates, link,
		});
		const userId = ensured.user.userId;
		if (ensured.changed) this.announceUser(null, this.userOf(userId, "complete")?.user ?? null, this.store.accounts.get(userId)?.rooms ?? []);
		const accepted = ensured.created ? undefined : resent(userId);
		const name = !ensured.created && renameTo !== undefined && !sameName(renameTo, ensured.name) ? await this.remoteRename(attachment, userId, link, renameTo) : ensured.name;
		if (method === "room_join" && replayed(accepted)) return true;
		const actor: ActAs = { identity: { user_id: userId, ...(name ? { name } : {}), tier: "registered" }, link, remote, ...(accepted ? { replay: true } : {}) };
		if (method === "message") await this.handleMessage(socket, attachment, request, actor);
		else if (method === "reactions") await this.handleReactions(socket, attachment, request, actor);
		else if (method === "room_set") await this.remoteRoomSet(socket, attachment, request, actor);
		else if (method === "room_join") {
			await this.remoteJoins(socket, attachment, actor, requiredString(request.params, "room_id"));
			// Kept, as a mutation's is, so that a resend after a later leave does not join again.
			if (request.id !== undefined) store.accept(userId, request.id, operation, {});
			this.reply(socket, request, {});
		} else await this.remoteMe(socket, attachment, request, actor);
		return true;
	}

	/**
	 * Renames a link's remote user to the `ext.remote.name` of its request
	 * (actAs), as its `me` would: a logged profile change charged at its
	 * link's limits, announced as `user` `new` to those who share a room
	 * with it, the link's connection included. One refused (a limit, say) is
	 * left out, and the request goes on. The user's name after.
	 */
	private async remoteRename(attachment: ConnectionAttachment, userId: string, link: string, name: CleanName): Promise<CleanName | undefined> {
		try {
			await this.runMutation(async () => {
				const before = this.store.accounts.get(userId);
				if (!before || sameName(before.name, name)) return;
				this.store.messages.commit({
					userId, ipKey: attachment.ipKey, method: "me", now: nowMs(), params: { name },
					identity: { user_id: userId, ...(before.name ? { name: before.name } : {}), tier: "registered" }, remote: { link },
				});
				const after = this.store.accounts.get(userId);
				if (after && !sameName(after.name, before.name)) this.announceUser(null, { user_id: userId, name: after.name ?? "", roles: after.roles }, after.rooms);
			});
		} catch (error) {
			if (!(error instanceof StoreError) || error.code === "internal_error") throw error;
			console.warn(JSON.stringify({ event: "remote_name_left_out", user_id: userId, error: error.message }));
		}
		return this.store.accounts.get(userId)?.name;
	}

	/**
	 * A link's act-as request for a remote user that does not exist yet
	 * (ext:remote): checks what it can before one is made, so that a request
	 * which would change nothing, or would be refused, makes none. A `me`
	 * that changes nothing is answered with the `user_id` the user would
	 * take (true: answered); so is a reactions set that is empty, in a room
	 * the link is in. A save or a delete of a message is no new user's to
	 * make: refused, as an author's check refuses it. A new message, a
	 * reactions set, a `room_join` or a `room_set` is checked as far as no
	 * user is needed (the room, the body, the set). False: go on and make it.
	 */
	private actAsNobody(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, remote: Record<string, unknown>, candidates: readonly string[], sentName?: CleanName): boolean {
		const store = this.store.remote!;
		const params = request.params;
		switch (request.method) {
			case "me": {
				const change = this.remoteProfileChange(params);
				// A new remote user is named as its exact ID, as a stored name, until a `me` names it otherwise.
				const name = storedName(String(remote.user_id), this.config.limits);
				if ((change.name !== undefined && !sameName(change.name, name)) || (sentName !== undefined && !sameName(sentName, name)) || change.ext) return false;
				this.reply(socket, request, { you: { user_id: store.freeUserId(candidates), name, roles: [], ext: { remote } } });
				return true;
			}
			case "message": {
				const messageId = optionalString(params, "message_id");
				if (messageId !== undefined) {
					const message = store.message(messageId);
					if (!message || !this.sees(connectionAttachment(socket) ?? attachment, message.roomId)) throw this.store.messages.unknownMessage(messageId);
					throw { name: "denied", message: params.deleted === true ? "Only the original author may delete this message" : "Only the original author may edit this message" } satisfies ProtocolError;
				}
				if (params.body === undefined) throw { name: "invalid_params", message: "New message needs a body" } satisfies ProtocolError;
				objectParam(params, "body");
				this.assertLinkIn(socket, attachment, optionalString(params, "room_id") ?? ROOM_ID);
				store.checkWrite("message", params);
				return false;
			}
			case "reactions": {
				const messageId = requiredString(params, "message_id");
				const message = store.message(messageId);
				if (!message || !this.sees(connectionAttachment(socket) ?? attachment, message.roomId)) throw this.store.messages.unknownMessage(messageId);
				this.assertLinkIn(socket, attachment, message.roomId);
				if (!store.checkWrite("reactions", params).empty) return false;
				this.reply(socket, request, {});
				return true;
			}
			case "room_join":
				this.assertLinkIn(socket, attachment, requiredString(params, "room_id"));
				return false;
			case "room_set":
				this.remoteRoomSetChecks(socket, attachment, params, String(remote.server));
				return false;
			default:
				return false;
		}
	}

	/**
	 * A link acts only in the rooms it has joined, threads included
	 * (ext:remote; it joins each thread of its rooms, so a thread it is not
	 * in is one it left). A room it cannot see is unknown (`invalid_params`,
	 * no data: its ID tells nothing), and any other is `denied` with
	 * `not_joined`.
	 */
	private assertLinkIn(socket: WebSocketConnection, attachment: ConnectionAttachment, roomId: string): void {
		const current = connectionAttachment(socket) ?? attachment;
		if (!this.roomExists(roomId) || !this.sees(current, roomId)) throw unknownRoom();
		if (!(current.rooms ?? []).includes(roomId)) throw { name: "denied", message: "This link is not in that room, so its remote users may not act there", data: NOT_JOINED } satisfies ProtocolError;
	}

	/**
	 * Joins a link's remote user (ext:remote) to the room it writes in, a
	 * logged membership charged to it at its link's limits, unless it is in
	 * it already: only in a room the link is in (assertLinkIn). One that
	 * left by itself joins again; one another user removed is `denied` with
	 * `removed`, until someone adds it back.
	 */
	private async remoteJoins(socket: WebSocketConnection, attachment: ConnectionAttachment, actor: ActAs, roomId: string): Promise<void> {
		this.assertLinkIn(socket, attachment, roomId);
		const userId = actor.identity.user_id;
		if (this.store.rooms.member(roomId, userId, nowMs())) return;
		if (this.store.remote!.left(userId, roomId)) throw { name: "denied", message: `This remote user was removed from room "${roomId}"`.slice(0, 200), data: { ext: { remote: "removed" } } } satisfies ProtocolError;
		// The link sees the room for it (a private room is joined only through a member).
		await this.runMutation(async () => { this.changeMemberNow({ userId, roomId, join: true, ipKey: attachment.ipKey, actorId: actor.link, link: actor.link }); });
	}

	/**
	 * A link's act-as `room_set` (ext:remote): creates or saves a thread of a
	 * room the link has joined, as the remote user, and nothing else. A new
	 * thread is one every member of its room sees (`private` is ignored), and
	 * the links in its room join it before the result. Remote users count
	 * toward the thread limits like anyone; a link's may hold at most
	 * MAX_REMOTE_THREADS live threads, so one partner cannot take every slot.
	 */
	private async remoteRoomSet(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, actor: ActAs): Promise<void> {
		const params = Object.fromEntries(Object.entries(request.params).filter(([key]) => key !== "private" && key !== "ext"));
		const roomId = optionalString(params, "room_id");
		const parentId = roomId === undefined ? optionalString(params, "parent_room_id") : this.store.rooms.get(roomId, nowMs())?.parent_room_id;
		// A resend's result is the store's alone (§1.2): none of the checks or the join before it.
		if (!actor.replay) {
			this.remoteRoomSetChecks(socket, attachment, params, String(actor.remote.server));
			if (roomId === undefined && parentId !== undefined) await this.remoteJoins(socket, attachment, actor, parentId);
		}
		await this.runMutation(async () => {
			const threadRemote = roomId === undefined && parentId !== undefined && !actor.replay ? this.remote!.threadRemote(parentId) : undefined;
			const result = this.store.messages.mutate({
				userId: actor.identity.user_id, tier: "registered", ipKey: attachment.ipKey, requestId: request.id, method: "room_set", now: nowMs(),
				params, identity: actor.identity, remote: { user: actor.remote, link: actor.link, ...(threadRemote ? { room: threadRemote } : {}) },
			});
			const room = result.room;
			const parent = parentId ?? room?.parent_room_id;
			if (room && !result.deduplicated && parent !== undefined) {
				this.noteRoom(room.room_id, room);
				this.deliver(roomUpdate("updated", room), [room.room_id, parent]);
				if (result.membership) this.broadcastRecord(result.membership);
				// The links in the room join its new thread before the result, so its records reach them from the first.
				if (result.created) this.remote!.threadCreated(room.room_id, parent);
			}
			this.reply(socket, request, result.result);
		});
	}

	/**
	 * What a link's act-as `room_set` must pass before it runs (ext:remote):
	 * a thread of a room the link is in, or a new one there, within the
	 * threads that remote users of the server may hold (MAX_REMOTE_THREADS).
	 */
	private remoteRoomSetChecks(socket: WebSocketConnection, attachment: ConnectionAttachment, params: Record<string, unknown>, server: string): void {
		const roomId = optionalString(params, "room_id");
		const parentId = roomId === undefined ? optionalString(params, "parent_room_id") : this.store.rooms.get(roomId, nowMs())?.parent_room_id;
		if (roomId !== undefined && !this.roomExists(roomId)) throw unknownRoom();
		if (parentId === undefined) throw { name: "denied", message: "Remote users of a link may only create and save threads" } satisfies ProtocolError;
		this.assertLinkIn(socket, attachment, parentId);
		if (roomId !== undefined) this.assertLinkIn(socket, attachment, roomId);
		if (roomId === undefined) {
			const authority = addressAuthority(server);
			if (this.store.remote!.threadsMadeBy(authority) >= MAX_REMOTE_THREADS) throw { name: "denied", message: `Remote users of ${authority} make at most ${MAX_REMOTE_THREADS} threads here at once` } satisfies ProtocolError;
		}
	}

	/**
	 * A link's act-as `me`'s `name`, checked and then cleaned as the store
	 * keeps it (so it compares equal to the stored one it names), and `ext`
	 * (but `remote`, the server's); `avatar` and `status` are ignored.
	 */
	private remoteProfileChange(params: Record<string, unknown>): { name?: CleanName; ext?: Record<string, unknown> } {
		const name = optionalString(params, "name");
		optionalString(params, "avatar");
		optionalString(params, "status");
		const ext = withoutRemoteExt(clientUserExt(objectParam(params, "ext", false)));
		if (name !== undefined) {
			const { maxNameCodePoints, maxNameBytes } = this.config.limits;
			if (utf8Bytes(name) > maxNameBytes) throw { name: "too_large", message: "name is too large" } satisfies ProtocolError;
			if ([...name].length > maxNameCodePoints) throw { name: "too_large", message: "name is too long" } satisfies ProtocolError;
		}
		return { ...(name !== undefined ? { name: cleanName(name) } : {}), ...(ext && Object.keys(ext).length ? { ext } : {}) };
	}

	/**
	 * A link's act-as `me` (ext:remote): sets the remote user's `name` and
	 * `ext` (but `remote`, the server's), charged at its link's limits;
	 * `avatar` and `status` are ignored. The result's `you` is the remote
	 * user; a change goes first to those who share a room with it, the
	 * link's connection included, as `user` `new`.
	 */
	private async remoteMe(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, actor: ActAs): Promise<void> {
		const userId = actor.identity.user_id;
		const { name, ext } = this.remoteProfileChange(request.params);
		const you = () => this.userOf(userId, "complete")?.user ?? { user_id: userId, roles: [] };
		const before = this.store.accounts.get(userId);
		if ((name === undefined || sameName(name, before?.name)) && !(ext && Object.keys(ext).length)) {
			this.reply(socket, request, { you: this.withRemote(you()) });
			return;
		}
		await this.runMutation(async () => {
			const result = this.store.messages.commit({
				userId, ipKey: attachment.ipKey, requestId: request.id, method: "me", now: nowMs(),
				params: { ...(name !== undefined ? { name } : {}), ...(ext ? { ext } : {}) }, identity: actor.identity, remote: { link: actor.link },
			});
			const after = this.store.accounts.get(userId);
			const changed = result.profile?.changed;
			// The change comes before the result on the link's connection, which shares the rooms (§1).
			if (!result.deduplicated && after && ((name !== undefined && !sameName(name, before?.name)) || changed)) {
				this.announceUser(null, { user_id: userId, name: after.name ?? "", roles: after.roles, ...(changed ? { ext: changed } : {}) }, after.rooms);
			}
			this.reply(socket, request, { you: this.withRemote(you()) });
		});
	}

	/**
	 * A join or leave with every delivery a join or leave makes, within a
	 * mutation the caller runs (ext:remote): the membership to the room's
	 * members, and the user's connections (or a bot's webhook) the room
	 * with its members, or `left`. `actorId` makes it someone else's change
	 * (charged to them; a remote user's leave so is a removal), `link` a
	 * link's remote user's own (charged at its link's limits), `system` the
	 * server's. False when nothing changed.
	 */
	private changeMemberNow(change: MemberChange & { link?: string }): boolean {
		const room = this.store.rooms.get(change.roomId, nowMs());
		if (!room) throw unknownRoom();
		const totals = new Map<string, number>();
		// The room's members, read only for a joiner who is sent them (a connection, or a bot's webhook):
		// a mirror's or a link's remote user has neither, and a read of every member would make each join cost the room's size.
		const listed = change.join && (this.connectionsOf(change.userId).length > 0 || (this.store.webhooks?.of(change.userId).length ?? 0) > 0);
		const before = listed ? this.membersOf([change.roomId], totals) : new Map<string, PublicUser[]>();
		const result = this.store.rooms.changeMembership({
			userId: change.userId, ipKey: change.ipKey, roomId: change.roomId, join: change.join, now: nowMs(),
			...(change.actorId !== undefined ? { actorId: change.actorId } : {}), ...(change.link !== undefined ? { link: change.link } : {}), ...(change.system ? { system: true } : {}),
		});
		if (!result.changed) return false;
		this.noteRoom(change.roomId, true);
		this.setRooms(change.userId, result.rooms);
		if (result.membership) this.broadcastRecord(result.membership, change.userId);
		if (change.join) {
			const peer = this.connectionsOf(change.userId)[0];
			const state = peer ? connectionAttachment(peer) : null;
			const joiner = state ? this.complete(state) : null;
			if (joiner) this.sendToUser(change.userId, this.joinedUpdate(result.room ?? room, before!.get(change.roomId), joiner, totals.get(change.roomId), result.membership));
			else if (this.store.webhooks?.of(change.userId).length) {
				const stored = this.store.accounts.get(change.userId);
				if (stored) this.webhookRoomChange(change.userId, this.joinedUpdate(result.room ?? room, before!.get(change.roomId), { user_id: change.userId, name: stored.name, roles: this.storedRoles(stored), ...(stored.ext ? { ext: stored.ext } : {}) }, totals.get(change.roomId), result.membership));
			}
			this.announceJoiner(change.userId, change.roomId);
		} else {
			this.sendToUser(change.userId, leftUpdate(change.roomId, result.membership));
			this.removeIfEmpty(change.roomId);
		}
		return true;
	}

	/** What federation (src/remote/federation.ts) uses of this object. */
	private federationHost(self: string): FederationHost {
		return {
			store: this.store,
			self,
			lingerMs: this.config.remoteLingerMs,
			storage: this.ctx.storage,
			runMutation: (fn) => this.runMutation(fn),
			broadcastRecord: (record, exceptUser) => this.broadcastRecord(record, exceptUser),
			roomChanged: (room) => {
				this.noteRoom(room.room_id, room);
				this.deliver(roomUpdate("updated", room), [room.room_id, ...(room.parent_room_id !== undefined ? [room.parent_room_id] : [])]);
			},
			roomCreated: (userId, room, membership) => {
				this.noteRoom(room.room_id, room);
				if (room.parent_room_id === undefined && !room.private) this.topLevelRooms?.push(room.room_id);
				this.setRooms(userId, [...(this.liveRoomsOf(userId) ?? []), room.room_id]);
				const peer = this.connectionsOf(userId)[0];
				const state = peer ? connectionAttachment(peer) : null;
				const creator = state ? this.complete(state) : null;
				if (creator) this.sendToUser(userId, this.joinedUpdate(room, [creator], undefined, undefined, membership));
				if (membership) this.broadcastRecord(membership, userId);
			},
			changeMemberNow: (change) => this.changeMemberNow(change),
			remoteUsersLeft: (leaves, rooms) => {
				// A remote user has no connection, nor webhook, to tell: its leaves go to the rooms' other members.
				for (const leave of leaves) this.broadcastRecord(leave);
				for (const roomId of rooms) {
					this.noteRoom(roomId, true);
					this.removeIfEmpty(roomId);
				}
			},
			reply: (socket, request, result) => this.reply(socket as WebSocketConnection, request, result),
			notice: (socket, roomId, text) => this.sendNotice(socket as WebSocketConnection, roomId, text),
			userChanged: (userId) => {
				const current = this.userOf(userId, "complete");
				if (current) this.announceUser(null, current.user, current.rooms);
			},
			mintLinkToken: (linkId) => this.mintLinkToken(linkId),
			mintLinkInvite: (roomId, by) => this.mintLinkInvite(roomId, by),
			forgetLinkTokens: (linkId) => this.forgetLinkTokens(linkId),
			forgetWebhooks: (userId) => {
				const webhooks = this.store.webhooks;
				if (!webhooks) return;
				let removed = false;
				for (const hook of webhooks.of(userId)) removed = webhooks.forget({ userId, endpointId: hook.endpointId, now: nowMs() }) || removed;
				if (removed) this.webhookRemoved(userId);
			},
			closeConnectionsOf: (userId, reason) => {
				for (const peer of this.connectionsOf(userId)) {
					const state = connectionAttachment(peer);
					if (state) this.closePolicy(peer, state, 1008, reason);
				}
			},
			wakeAt: async (at) => {
				if (this.deadlines.remote.soonest(at)) await this.rescheduleAlarm();
			},
			// A copy sends pushes like any message (§4.9).
			pushFor: (message) => this.wakeFor(message),
			// A copied reaction set calls webhooks like any (§4.9.2 `reactions`).
			reactionsFor: (change) => this.webhookForReactions(change),
			// Nothing is dialed while the server is paused or out of capacity.
			mayDial: () => {
				const now = nowMs();
				return !this.pausedUntil(now) && !this.accountUsage.stops(now);
			},
			// A mirror user's reply to a copy that left this SQLite: its original, from the copy's `ext.remote` below.
			ownerSockets: () => this.ctx.getWebSockets().flatMap((ws) => {
				const socket = ws as WebSocketConnection;
				const state = openSocket(socket) ? connectionAttachment(socket) : null;
				return state && !state.closing && state.ownerLink !== undefined ? [{ socket, id: state.connId, server: state.ownerLink, ready: state.ownerReady === true }] : [];
			}),
			ownerReady: (socket) => {
				const state = connectionAttachment(socket as WebSocketConnection);
				if (!state || state.ownerReady) return;
				state.ownerReady = true;
				writeAttachment(socket as WebSocketConnection, state);
			},
			closeSocket: (socket, code, reason) => {
				const ws = socket as WebSocketConnection;
				const state = connectionAttachment(ws);
				const closed = !state || state.closing === true;
				if (state && !closed) {
					state.closing = true;
					writeAttachment(ws, state);
				}
				try { ws.close(code, reason.slice(0, 120)); } catch { /* already closed */ }
				if (!closed) this.connectionGone(state);
			},
			noticeUser: (userId, roomId, text) => {
				for (const peer of this.connectionsOf(userId)) this.sendNotice(peer, roomId, text);
			},
			olderOriginal: async (client, messageId) => {
				if (!client.userId) return undefined;
				const read = await this.olderMessage({ messageId, userId: client.userId, ipKey: client.ipKey, guest: client.tier !== "registered", now: nowMs() });
				const remote = isObject(read?.snapshot.ext) ? read.snapshot.ext.remote : undefined;
				return isObject(remote) && typeof remote.server === "string" && typeof remote.message_id === "string" ? { server: remote.server, originalId: remote.message_id } : undefined;
			},
		};
	}

	/**
	 * Mints a new token for a link (ext:remote), one more for each invite:
	 * an invite token (`apron_invite_…`, as `/invite-token`'s) that signs in
	 * as the link. Each link keeps its last MAX_LINK_TOKENS, listed under
	 * LINK_TOKENS_KEY_PREFIX so `/remote revoke` finds them all.
	 */
	private async mintLinkToken(linkId: string): Promise<string> {
		const token = INVITE_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const key = INVITE_TOKEN_KEY_PREFIX + await sha256Hex(token);
		await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: 4 }, async () => {
			const listed = await this.ctx.storage.get<string[]>(LINK_TOKENS_KEY_PREFIX + linkId);
			const keys = [...(Array.isArray(listed) ? listed : []), key];
			const dropped = keys.splice(0, Math.max(0, keys.length - MAX_LINK_TOKENS));
			if (dropped.length) await this.ctx.storage.delete(dropped);
			await this.ctx.storage.put<StoredInviteToken>(key, { v: 1, userId: linkId });
			await this.ctx.storage.put(LINK_TOKENS_KEY_PREFIX + linkId, keys);
		}));
		return token;
	}

	/**
	 * Mints the token of an invite of `/remote invite` without an address
	 * (ext:remote): an invite token (`apron_invite_…`) kept under
	 * LINK_INVITE_KEY_PREFIX with the room and the admin, which becomes a
	 * token of the link it binds at its first sign-in (claimLinkInvite). At
	 * most MAX_LINK_INVITES are kept unused, the oldest going first.
	 */
	private async mintLinkInvite(roomId: string, by: string): Promise<string> {
		const token = INVITE_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const key = LINK_INVITE_KEY_PREFIX + await sha256Hex(token);
		await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: 4 }, async () => {
			const listed = await this.ctx.storage.get<string[]>(LINK_INVITES_KEY);
			const keys = [...(Array.isArray(listed) ? listed : []), key];
			const dropped = keys.splice(0, Math.max(0, keys.length - MAX_LINK_INVITES));
			if (dropped.length) await this.ctx.storage.delete(dropped);
			await this.ctx.storage.put<StoredLinkInvite>(key, { v: 1, room: roomId, by, at: nowMs() });
			await this.ctx.storage.put(LINK_INVITES_KEY, keys);
		}));
		return token;
	}

	/**
	 * Takes the invite of `/remote invite` that `token` is, if any, under the
	 * session lock (ext:remote): it is deleted, so that two first sign-ins
	 * can't both bind it, and put back by restoreLinkInvite if binding fails.
	 */
	private async claimLinkInvite(token: string): Promise<{ key: string; invite: StoredLinkInvite } | undefined> {
		const key = LINK_INVITE_KEY_PREFIX + await sha256Hex(token);
		const invite = await this.store.meter.foreground({ reads: 1 }, () => this.ctx.storage.get<StoredLinkInvite>(key));
		if (!invite || invite.v !== 1 || typeof invite.room !== "string" || typeof invite.by !== "string") return undefined;
		await this.store.meter.foreground({ reads: 1, writes: 2 }, async () => {
			await this.ctx.storage.delete(key);
			const listed = await this.ctx.storage.get<string[]>(LINK_INVITES_KEY);
			if (Array.isArray(listed)) await this.ctx.storage.put(LINK_INVITES_KEY, listed.filter((other) => other !== key));
		});
		return { key, invite };
	}

	/**
	 * The first sign-in with an invite of `/remote invite` without an address
	 * (ext:remote): Federation.bindInvite makes or finds the link for the
	 * address the mirror states, and joins it to the invite's room; the
	 * token then becomes one of the link's (as mintLinkToken keeps them), and
	 * signs in as it. A refusal puts the invite back.
	 */
	private async bindLinkInvite(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, token: string, claimed: { key: string; invite: StoredLinkInvite }): Promise<void> {
		let linkId: string;
		try {
			linkId = await this.remote!.bindInvite(claimed.invite, request.params, attachment.ipKey);
		} catch (error) {
			await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: 2 }, async () => {
				await this.ctx.storage.put(claimed.key, claimed.invite);
				const listed = await this.ctx.storage.get<string[]>(LINK_INVITES_KEY);
				await this.ctx.storage.put(LINK_INVITES_KEY, [...(Array.isArray(listed) ? listed : []), claimed.key].slice(-MAX_LINK_INVITES));
			})).catch(() => undefined);
			throw error;
		}
		const key = INVITE_TOKEN_KEY_PREFIX + await sha256Hex(token);
		await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: 3 }, async () => {
			const listed = await this.ctx.storage.get<string[]>(LINK_TOKENS_KEY_PREFIX + linkId);
			const keys = [...(Array.isArray(listed) ? listed : []), key];
			const dropped = keys.splice(0, Math.max(0, keys.length - MAX_LINK_TOKENS));
			if (dropped.length) await this.ctx.storage.delete(dropped);
			await this.ctx.storage.put<StoredInviteToken>(key, { v: 1, userId: linkId });
			await this.ctx.storage.put(LINK_TOKENS_KEY_PREFIX + linkId, keys);
		}));
		await this.handleInviteToken(socket, attachment, request, token);
	}

	/** Revokes every token of a link (mintLinkToken), and any other token it holds. */
	private async forgetLinkTokens(linkId: string): Promise<void> {
		await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: MAX_LINK_TOKENS + 1 }, async () => {
			const listed = await this.ctx.storage.get<string[]>(LINK_TOKENS_KEY_PREFIX + linkId);
			if (Array.isArray(listed) && listed.length) await this.ctx.storage.delete(listed);
			await this.ctx.storage.delete(LINK_TOKENS_KEY_PREFIX + linkId);
		}));
		await this.tokens.forget([linkId]);
	}

	/** `/remote` (admins; extension `ext:remote`): its forms, Federation's. */
	private async remoteCommand(cap: AdminCapability, socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, args: RemoteArgs): Promise<void> {
		assertAdmin(cap);
		const remote = this.remote!;
		const client = attachment as FederationClient;
		if (args.action === "invite") {
			// The lobby is never shared (ACCESS=lobby): it holds guests and waiting accounts, and links and remote users don't join it (Store.changeMembership).
			if (this.inLobby(roomId)) throw { name: "denied", message: LOBBY_NOT_SHARED } satisfies ProtocolError;
			return remote.invite(socket, client, request, roomId, args.argument);
		}
		if (args.action === "connect") return remote.connect(socket, client, request, args.argument);
		if (args.action === "accept") return remote.accept(socket, client, request, roomId);
		if (args.action === "unshare") return remote.unshare(socket, client, request, roomId);
		if (args.action === "revoke") return remote.revoke(socket, request, roomId, args.argument);
		remote.list(socket, request, roomId);
	}

	/** Marks an account whose only role is `bot` active (Store.markBotActive), at most every BOT_ACTIVE_WRITE_MS. */
	private noteBotActive(userId: string, roles: readonly string[]): void {
		if (roles.length !== 1 || roles[0] !== "bot") return;
		const now = nowMs();
		if (now - (this.botActiveAt.get(userId) ?? 0) < BOT_ACTIVE_WRITE_MS) return;
		try {
			this.store.accounts.markBotActive(userId, now);
			this.botActiveAt.set(userId, now);
		} catch { /* the next sign-in or post tries again */ }
	}

	/**
	 * Signs out an idle bot (Store.idleBots) for good: closes its
	 * connections, takes it out of each of its rooms as if it left them, and
	 * revokes its tokens. Its account and everything it posted stay. Marked
	 * signed out last, so a failure part way is finished by the next sweep.
	 */
	private async expireBot(userId: string): Promise<void> {
		const days = Math.round(botIdleMs(this.config.dormantAccountDays) / 86_400_000);
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (state) this.closePolicy(peer, state, 1008, `Signed out after ${days} ${days === 1 ? "day" : "days"} without signing in or posting`);
		}
		for (const roomId of this.store.accounts.get(userId)?.rooms ?? []) await this.removeMember({ ipKey: BOT_SWEEP_KEY }, roomId, userId);
		// A token a move still owes this bot is revoked with its own.
		await this.withSessionLock(() => this.settleTokenMovesLocked());
		await this.tokens.forget([userId]);
		this.store.accounts.markBotSignedOut(userId);
		console.log(JSON.stringify({ event: "idle_bot_signed_out", user_id: userId }));
	}

	/**
	 * Moves everything this object keeps for a user under their `user_id`
	 * to another (`/rename`, `/merge-accounts`): the one place a user's state
	 * on this object is re-keyed, so neither leaves any of it behind under
	 * the retired id. That is their connections' identity (for a merge,
	 * with `to`'s profile and roles); their status (when
	 * it was announced, a departure being waited out, and changes others are
	 * owed of it); typing; the wakes waiting to push to them; and the per-user
	 * rate limits and bot activity, so neither resets them. Where `to` has
	 * state of its own (a merge) the two combine: the later time, the union of
	 * events, and `to`'s status, which its own connections decide. For a
	 * rename, `to` has none, and everything simply moves.
	 */
	private moveUserState(from: string, to: string, profile?: { name?: CleanName; avatar?: string; roles: string[]; ext?: Record<string, unknown> }): void {
		for (const peer of this.connectionsOf(from)) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			state.userId = to;
			if (profile) {
				state.name = profile.name;
				setAvatar(state, profile.avatar);
				state.roles = profile.roles;
				setExt(state, profile.ext);
			}
			writeAttachment(peer, state);
		}
		const toConnected = this.connectionsOf(to).length > 0;
		const announced = this.announcedAt.get(from);
		this.announcedAt.delete(from);
		if (announced !== undefined && !((this.announcedAt.get(to) ?? -Infinity) >= announced)) this.noteAnnounced(to, announced);
		// A departure is `to`'s only while it has no connection of its own.
		if (this.departed.delete(from) && !toConnected) this.departed.add(to);
		for (const [key, until] of [...this.typingUntil]) {
			if (!key.startsWith(typingKey(from, ""))) continue;
			this.typingUntil.delete(key);
			const moved = typingKey(to, key.slice(typingKey(from, "").length));
			this.typingUntil.set(moved, Math.max(until, this.typingUntil.get(moved) ?? 0));
		}
		for (const ws of this.ctx.getWebSockets()) {
			const state = connectionAttachment(ws as WebSocketConnection);
			if (!state?.owed?.some(([id]) => id === from)) continue;
			// A change owed of `from` becomes `to`'s, unless one of `to`'s is owed already or `to` is
			// connected, whose current status the announcement of the change carries (announceUser).
			const keep = !toConnected && !state.owed.some(([id]) => id === to);
			state.owed = state.owed.flatMap((entry) => entry[0] !== from ? [entry] : keep ? [[to, ...entry.slice(1)] as OwedStatus] : []);
			writeAttachment(ws as WebSocketConnection, state);
		}
		for (const wake of this.pendingWakes) {
			const reasons = wake.reasons.get(from);
			if (reasons === undefined) continue;
			wake.reasons.delete(from);
			wake.reasons.set(to, (wake.reasons.get(to) ?? 0) | reasons);
		}
		// An `unread` push waiting for `from` is skipped (servers MAY skip them): its registrations moved or went.
		const unread = this.unreadPushes.get(from);
		if (unread) {
			clearTimeout(unread.timer);
			this.unreadPushes.delete(from);
		}
		this.statusChanges.move(from, to);
		this.pushRegisters.move(from, to);
		const active = this.botActiveAt.get(from);
		if (active !== undefined) {
			this.botActiveAt.delete(from);
			this.botActiveAt.set(to, Math.max(active, this.botActiveAt.get(to) ?? 0));
		}
	}

	/**
	 * `/status`: a `~private` notice to the sender, in CommonMark lists (no
	 * tables, which strict CommonMark clients do not render), with today's Cloudflare
	 * account usage against the selected plan's daily allowance (refreshed now
	 * when account analytics are configured, at most once a minute), and the
	 * object's own daily reservations against their budgets.
	 */
	private async sendStatus(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string): Promise<void> {
		assertAdmin(cap);
		const now = nowMs();
		// Read alongside the usage refresh; left out where it is not configured.
		const active = activeUsersConfigured(this.runtimeEnv) ? this.activeUsersStatus(now) : undefined;
		await this.accountUsage.refresh(now, true);
		const { budget, identities, databaseBytes, counts } = this.store.ops.status(now);
		const pruned = this.store.accounts.dormantPruned(now);
		const limits = this.config.limits;
		const count = (value: number) => Math.round(value).toLocaleString("en-US");
		const share = (used: number, limit: number) => `${count(used)} / ${count(limit)} (${limit > 0 ? Math.round((100 * used) / limit) : 0}%)`;
		const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
		const utc = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
		const lines: string[] = [];
		// Why the server refuses work, first: the tier, its reasons, and every
		// stop that is not a quota (Store.accountingGuard).
		const tier = this.currentTier(now);
		const guard = this.store.ops.accountingGuard(now);
		const shown = tier.tier ?? this.announcedTier?.tier ?? "open";
		lines.push(`**State: ${TIER_LABEL[shown]}**${tier.reasons.length ? `: ${tier.reasons.join("; ")}` : ""}`);
		if (this.store.ops.accountingStatus().uncertain) lines.push("- **Storage failing**: a budget write failed; work is refused until one succeeds");
		for (const [operation, until] of Object.entries(guard.breakers)) lines.push(`- **Paused action** \`${operation}\` until ${utc(until)}: it overran its storage reservation 3 times within an hour, or once by far`);
		lines.push(`- Storage overruns today: ${guard.overruns} (each charged and logged)`);
		const trips = this.store.admission.throttleTrips(now);
		lines.push(`- Throttles tripped in the last 24 hours: ${trips.length ? trips.map(([trigger, times]) => `\`${trigger}\` ${times}`).join(", ") : "none"}`);
		if (!this.config.admission) lines.push("- `ADMISSION` is false: new connections are refused");
		lines.push("");
		const usage = this.accountUsage.snapshot;
		const daily = ACCOUNT_USAGE_POLICY.daily;
		if (usage) {
			const stopping = this.accountUsage.stops(now);
			const reached = stopping ? snapshotReasons(usage) : [];
			const cap = this.config.billCap;
			const bill = cap ? snapshotBill(usage) : null;
			const stopLine = cap ? `stops past ${usd(cap.dayUsd)} of overage in a UTC day or ${usd(cap.monthUsd)} in a month` : `stops at ${Math.round(ACCOUNT_USAGE_POLICY.stopRatio * 100)}% of a daily share`;
			lines.push(`**Cloudflare account, ${usage.day}** (sampled ${utc(usage.sampledAt)}; ${stopLine}${stopping ? `; **stopped**: ${reached.join(", ")}` : ""})`, "");
			if (cap && bill) {
				lines.push(
					`- Estimated bill for ${usage.month?.month ?? usage.day.slice(0, 7)}: ${usd(PRICES.baseUsd + bill.monthUsd)} (${usd(PRICES.baseUsd)} plan + ${usd(bill.monthUsd)} overage${bill.items.length ? `: ${bill.items.map(([field, amount]) => `${PRICED_LABEL[field]} ${usd(amount)}`).join(", ")}` : ""})`,
					`- Overage added today: ${usd(bill.dayUsd)} of ${usd(cap.dayUsd)}`,
					`- Overage this month: ${usd(bill.monthUsd)} of ${usd(cap.monthUsd)}`,
					"",
				);
			}
			lines.push(
				`Used / ${PLAN.name} daily ${cap ? "share of the month's inclusion (past it is billed, not stopped)" : "allowance"}:`,
				`- Worker requests: ${share(usage.workerRequests, daily.workerRequests)}`,
				`- Durable Object requests: ${share(usage.durableObjectRequests, daily.durableObjectRequests)}`,
				`- Durable Object duration (GB-s): ${share(usage.durableObjectDurationGbSeconds, daily.durableObjectDurationGbSeconds)}`,
				`- SQL rows read: ${share(usage.sqlRowsRead, daily.sqlRowsRead)}`,
				`- SQL rows written: ${share(usage.sqlRowsWritten, daily.sqlRowsWritten)}`,
				`- Stored: ${mib(usage.storedBytes)} / ${mib(ACCOUNT_USAGE_POLICY.storedBytes)}`,
			);
			const r2 = ACCOUNT_USAGE_POLICY.r2;
			if (r2 && usage.r2) {
				lines.push(
					`- R2 Class A operations: ${share(usage.r2.classAOperations, r2.classAOperationsMonthly / 31)}`,
					`- R2 Class B operations: ${share(usage.r2.classBOperations, r2.classBOperationsMonthly / 31)}`,
					`- R2 stored: ${mib(usage.r2.storedBytes)} / ${mib(r2.storedBytes)}`,
				);
			}
			const monthly = ACCOUNT_USAGE_POLICY.monthly;
			if (monthly && usage.month) {
				const month = usage.month;
				lines.push(
					"",
					cap ? `**${month.month}**, used / ${PLAN.name} monthly inclusion:` : `**${month.month}**, used / ${PLAN.name} monthly allowance (stops at ${Math.round((ACCOUNT_USAGE_POLICY.monthlyStopRatio ?? ACCOUNT_USAGE_POLICY.stopRatio) * 100)}%):`,
					`- Worker requests: ${share(month.workerRequests, monthly.workerRequests)}`,
					`- Worker CPU (ms): ${share(month.workerCpuMs, monthly.workerCpuMs)}`,
					`- Durable Object requests: ${share(month.durableObjectRequests, monthly.durableObjectRequests)}`,
					`- Durable Object duration (GB-s): ${share(month.durableObjectDurationGbSeconds, monthly.durableObjectDurationGbSeconds)}`,
					`- SQL rows read: ${share(month.sqlRowsRead, monthly.sqlRowsRead)}`,
					`- SQL rows written: ${share(month.sqlRowsWritten, monthly.sqlRowsWritten)}`,
					`- Log bytes (estimated): ${share(month.logBytes, monthly.logBytes)}`,
				);
				if (r2 && month.r2) {
					lines.push(
						`- R2 Class A operations: ${share(month.r2.classAOperations, r2.classAOperationsMonthly)}`,
						`- R2 Class B operations: ${share(month.r2.classBOperations, r2.classBOperationsMonthly)}`,
					);
				}
			}
		} else {
			lines.push("**Cloudflare account**: no usage sample; set `ACCOUNT_ID` and `ACCOUNT_ANALYTICS_TOKEN` to read it.");
		}
		// A plan that bills past its allowances relies on the budget guard.
		if (ACCOUNT_USAGE_POLICY.monthly) lines.push("", await this.edgeStopLine());
		lines.push(
			"",
			`**Server budgets, ${budget.day}** (used / the ceiling that refuses work; ${DEGRADE_SHARE * 100}% degrades)`,
			"",
			`- Foreground SQL rows read: ${share(budget.foreground_reads, limits.foregroundReadsPerDay)}`,
			`- Foreground SQL rows written: ${share(budget.foreground_writes, limits.foregroundWritesPerDay)}`,
			`- Maintenance SQL rows read / written: ${count(budget.maintenance_reads)} / ${count(budget.maintenance_writes)}`,
			`- Frames: ${share(counts.frames, limits.processedFramesPerDay)}`,
			`- Connection admissions: ${share(counts.admissions, limits.connectionAdmissionsPerDay)}`,
			`- Posts: ${share(counts.posts, limits.globalPostsPerDay)}`,
			`- Registrations: ${share(budget.registrations, limits.registrationsPerDay)}`,
			...(this.store.push && PUSH_POLICY ? [`- Pushes: ${share(this.store.push.sentToday(now), PUSH_POLICY.pushesPerDay)}`] : []),
			`- Registered users: ${share(identities, limits.registeredAccounts)}${pruned.total ? ` (dormant accounts removed: ${count(pruned.today)} today, ${count(pruned.total)} in all)` : ""}`,
			...(active ? [await active] : []),
			...this.roomCountLines(now),
			`- Open connections: ${share(this.ctx.getWebSockets().length, limits.openConnections)}`,
			`- Database: ${databaseBytes === null ? "unknown" : mib(databaseBytes)} / ${mib(limits.databaseHardTargetBytes)}`,
			...await this.historyStatus(now),
		);
		this.sendNotice(socket, roomId, lines.join("\n"));
		this.reply(socket, request, {});
	}

	/**
	 * `/status`'s room lines: the public rooms and threads, and the private
	 * rooms, started within roomCreationWindowSeconds (what the caps count),
	 * and the older ones kept besides.
	 */
	private roomCountLines(now: number): string[] {
		const limits = this.config.limits;
		const rooms = this.store.rooms.counts(now);
		const window = limits.roomCreationWindowSeconds > 0 ? ` started in ${Math.round(limits.roomCreationWindowSeconds / 86_400)} days` : "";
		const older = (n: number) => (n ? `, ${n.toLocaleString("en-US")} older` : "");
		return [
			`- Rooms and threads: ${rooms.public.recent.toLocaleString("en-US")} / ${limits.threads.toLocaleString("en-US")}${window}${older(rooms.public.older)}`,
			...(limits.privateRooms > 0 ? [`- Private rooms: ${rooms.private.recent.toLocaleString("en-US")} / ${limits.privateRooms.toLocaleString("en-US")}${window}${older(rooms.private.older)}`] : []),
		];
	}

	/**
	 * `/status`'s history lines: the records each tier holds (that only it
	 * serves) against its limit, with what cleanup keeps of it, and a copy
	 * that has stalled. Without tiers below, SQLite's alone, and why. Never
	 * throws; the tiers below give up after 5 seconds.
	 */
	private async historyStatus(now: number): Promise<string[]> {
		const d1Off = await this.d1Missing();
		return statusLines({ limits: this.config.limits, hotRecords: () => this.store.history.hotRecords(now), ...(this.history ? { chain: this.history } : {}), ...(d1Off ? { d1Off } : {}) });
	}

	/** `/status`'s active users line (src/active-users.ts): never throws, and gives up after 5 seconds. */
	private async activeUsersStatus(now: number): Promise<string> {
		try {
			return activeUsersLine(await this.stalls.track("analytics", "active", fetchActiveUsers(this.runtimeEnv, now, fetch, AbortSignal.timeout(5_000))));
		} catch (error) {
			return activeUsersLine(error instanceof Error ? error : new Error(String(error)));
		}
	}

	/**
	 * `/status`'s line on the budget guard's edge stop rule, read (never
	 * changed) with the guard's own zone and token, so a guard that cannot
	 * work shows here rather than only in sampled logs.
	 */
	private async edgeStopLine(): Promise<string> {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 5_000);
		try {
			const edge = await readEdgeStop(this.runtimeEnv, fetch, controller.signal);
			const rule = `**Edge stop** (\`${EDGE_STOP_RULE_REF}\`)`;
			switch (edge.state) {
				case "on": {
					const since = Date.parse(edge.updatedAt ?? "");
					const held = edge.holdUntil && edge.holdUntil > Date.now() ? `; attack hold until ${new Date(edge.holdUntil).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
					return `${rule}: **on**, blocking new requests${Number.isFinite(since) ? ` since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}${held}`;
				}
				case "off": return `${rule}: off; the guard's token can reach it`;
				case "unconfigured": return `${rule}: **not working**: \`ZONE_ID\` or \`EDGE_STOP_TOKEN\` is not set, so nothing stops billed traffic at the edge`;
				case "rule_missing": return `${rule}: **not working**: the zone has no such rule`;
				case "unreadable": return `${rule}: **not working**: it can't be read (${edge.message})`;
			}
		} finally {
			clearTimeout(timeout);
		}
	}

	/**
	 * `/invite-device add [<id>]`: mints a bearer token that signs in as the
	 * sender from another device, from any origin, kept under `id`, or the
	 * first free `device_<n>` when none is given. A user holds at most
	 * MAX_DEVICE_TOKENS; the same id again replaces its token, and the
	 * user's other connections that signed in with the old one close. The
	 * token goes to this connection only, in a `~private` notice before the
	 * result (§1). It does not expire; `/invite-device remove`,
	 * `/invite-reset` and `/purge` revoke it, and `/rename` moves it.
	 */
	private async inviteDevice(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, requested: string | undefined): Promise<void> {
		const userId = attachment.userId!;
		// A token would outlive APRON_ADMIN_TOKEN, as a passkey would.
		if (userId === ADMIN_USER_ID) throw { name: "denied", message: "Admin user signs in with APRON_ADMIN_TOKEN only (use /admin to make more)" } satisfies ProtocolError;
		checkDeviceId(requested);
		const token = DEVICE_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const key = DEVICE_TOKEN_KEY_PREFIX + await sha256Hex(token);
		const pointerKey = DEVICES_KEY_PREFIX + userId;
		const now = nowMs();
		const { id, previous } = await this.withSessionLock(async () => { await this.settleTokenMovesLocked(); return this.store.meter.foreground({ reads: 1, writes: 3 }, async () => {
			// A `/rename` or `/purge` of the user may have run since this command
			// began; a token for the old `user_id` would never sign in, and the
			// connections it replaces would not be found under it.
			if (!this.store.accounts.exists(userId)) throw { name: "denied", message: "Your account changed; reconnect and try again" } satisfies ProtocolError;
			const devices = storedDevices(await this.ctx.storage.get<StoredDevices>(pointerKey));
			let id = requested;
			for (let n = 1; id === undefined; n++) {
				if (!devices.some((device) => device.name === `device_${n}`)) id = `device_${n}`;
			}
			const previous = devices.find((device) => device.name === id);
			if (!previous && devices.length >= MAX_DEVICE_TOKENS) {
				const ids = devices.map((device) => `\`${device.name}\``).join(", ");
				throw { name: "denied", message: `You have ${MAX_DEVICE_TOKENS} device tokens (${ids}); run /invite-device add with one of those ids to replace its token, or /invite-device remove to revoke one` } satisfies ProtocolError;
			}
			// Revoke first: a failure between the writes leaves no token, never two.
			if (previous) await this.ctx.storage.delete(previous.tokenKey);
			await this.ctx.storage.put<StoredDeviceToken>(key, { v: 1, userId, device: id, createdMs: now });
			await this.ctx.storage.put<StoredDevices>(pointerKey, { v: 1, devices: [...devices.filter((device) => device !== previous), { name: id, tokenKey: key }] });
			return { id, previous: previous?.tokenKey };
		}); });
		const replaced = previous !== undefined;
		// The asking connection stays open even if it signed in with the old
		// token: it is where the new one goes, so it now counts as signed in
		// with that, which a later replacement or removal closes.
		if (previous) {
			this.closeRevoked(userId, [previous], "Device token replaced; sign in with the new one", socket);
			const state = connectionAttachment(socket);
			if (state?.credential === previous) {
				state.credential = key;
				writeAttachment(socket, state);
			}
		}
		this.sendNotice(socket, roomId, [
			`This token signs in as you (\`${userId}\`) on your device **${id}**${replaced ? ", and replaces its earlier token" : ""}. It does not expire, and anyone who has it can sign in as you, so keep it secret. \`/invite-device add ${id}\` again replaces it, and \`/invite-device remove ${id}\` revokes it.`,
			"```\n" + token + "\n```",
			...this.tokenLink(socket, token, `Or open this link on **${id}**, which signs you in there with any Apron app`),
			`To sign in, authenticate with the token scheme: \`{"method": "auth", "params": {"scheme": "token", "token": "${token}"}}\``,
		].join("\n\n"));
		this.reply(socket, request, {});
	}

	/**
	 * `/invite-device remove <id>`: revokes the sender's device token kept
	 * under `id`, closing the user's connections that signed in with it, and
	 * answers with a `~private` notice before the result (§1). The asking
	 * connection closes too, after the result, if it signed in with it.
	 */
	private async removeDevice(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, id: string): Promise<void> {
		const userId = attachment.userId!;
		if (userId === ADMIN_USER_ID) throw { name: "denied", message: "Admin user signs in with APRON_ADMIN_TOKEN only (use /admin to make more)" } satisfies ProtocolError;
		checkDeviceId(id);
		const pointerKey = DEVICES_KEY_PREFIX + userId;
		const removed = await this.withSessionLock(() => this.store.meter.foreground({ reads: 1, writes: 2 }, async () => {
			if (!this.store.accounts.exists(userId)) throw { name: "denied", message: "Your account changed; reconnect and try again" } satisfies ProtocolError;
			const devices = storedDevices(await this.ctx.storage.get<StoredDevices>(pointerKey));
			const previous = devices.find((device) => device.name === id);
			if (!previous) {
				const ids = devices.map((device) => `\`${device.name}\``).join(", ");
				throw { name: "invalid_params", message: devices.length ? `You have no device token with the id ${id}; yours are ${ids}` : "You have no device tokens; get one with /invite-device add" } satisfies ProtocolError;
			}
			await this.ctx.storage.delete(previous.tokenKey);
			const rest = devices.filter((device) => device !== previous);
			if (rest.length) await this.ctx.storage.put<StoredDevices>(pointerKey, { v: 1, devices: rest });
			else await this.ctx.storage.delete(pointerKey);
			return previous.tokenKey;
		}));
		this.closeRevoked(userId, [removed], "Device token revoked", socket);
		this.sendNotice(socket, roomId, `Revoked the device token for **${id}**.`);
		this.reply(socket, request, {});
		const state = connectionAttachment(socket);
		if (state?.credential === removed) this.closePolicy(socket, state, 1008, "Device token revoked");
	}

	/**
	 * `/users dormant`: the room's dormant members (Store.dormantMembers), one
	 * a line, in `~private` notices of at most USERS_NOTICE_BYTES: how long
	 * each has been dormant, when last seen (what dormancy reads), and how
	 * each signs in: passkeys and external accounts, an `/invite-token`
	 * token (an expired one-time reset token is not one), and `/invite-device`
	 * tokens (two key-value reads each, and with idleAccountSeconds set one
	 * each device token, to leave out those unused too long to sign in). Names are flattened to one line and
	 * their markdown escaped, so no name adds or disguises a line. Read-only;
	 * reads every membership of the room, so admins only.
	 */
	private async listDormant(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string): Promise<void> {
		assertAdmin(cap);
		if (this.config.dormantAccountDays <= 0) {
			this.sendNotice(socket, roomId, "Dormancy is off on this server: set DORMANT_ACCOUNT_DAYS to turn it on.");
			this.reply(socket, request, {});
			return;
		}
		const now = nowMs();
		const { members, total } = this.store.rooms.dormantMembers(roomId, USERS_LIST_MAX, now);
		if (!members.length) {
			this.sendNotice(socket, roomId, "No one in this room is dormant.");
			this.reply(socket, request, {});
			return;
		}
		// Token sign-ins live in key-value storage: each member's invite pointer and device list.
		const tokens = new Map<string, unknown>();
		const keys = members.flatMap((member) => [INVITE_KEY_PREFIX + member.user_id, DEVICES_KEY_PREFIX + member.user_id]);
		for (let start = 0; start < keys.length; start += KV_GET_BATCH) {
			const batch = keys.slice(start, start + KV_GET_BATCH);
			const found = await this.store.meter.foreground({ reads: batch.length }, () => this.ctx.storage.get(batch));
			for (const [key, value] of found) tokens.set(key, value);
		}
		// With idleAccountSeconds set, a device token unused that long no longer
		// signs in (handleDeviceToken): read each one's last use to leave it out.
		const idleDevices = new Set<string>();
		const idleMs = this.config.limits.idleAccountSeconds * 1_000;
		if (idleMs > 0) {
			const deviceKeys = members.flatMap((member) => storedDevices(tokens.get(DEVICES_KEY_PREFIX + member.user_id) as StoredDevices | undefined).map((device) => device.tokenKey));
			for (let start = 0; start < deviceKeys.length; start += KV_GET_BATCH) {
				const batch = deviceKeys.slice(start, start + KV_GET_BATCH);
				const found = await this.store.meter.foreground({ reads: batch.length }, () => this.ctx.storage.get<StoredDeviceToken>(batch));
				for (const key of batch) {
					const token = found.get(key);
					const last = token?.usedMs ?? token?.createdMs;
					if (!token || (last !== undefined && now - last > idleMs)) idleDevices.add(key);
				}
			}
		}
		const days = (ms: number) => {
			const count = Math.max(0, Math.floor((now - ms) / 86_400_000));
			return `${count} day${count === 1 ? "" : "s"}`;
		};
		const lines = members.map((member) => {
			const auth = [
				...member.credential_ids.map((id) => {
					if (!isExternalCredentialId(id)) return "passkey";
					const kind = externalSubject(id)?.kind;
					return kind ? `external (${kind})` : "external";
				}),
				...(inviteSignsIn(tokens.get(INVITE_KEY_PREFIX + member.user_id) as StoredInvitePointer | undefined, now) ? ["token"] : []),
				...storedDevices(tokens.get(DEVICES_KEY_PREFIX + member.user_id) as StoredDevices | undefined).filter((device) => !idleDevices.has(device.tokenKey)).map(() => "device"),
			];
			return `- ${plainMarkdown(member.name || member.user_id)} (\`@${member.user_id}\`): dormant ${days(member.dormant_ms)}, seen ${days(member.active_ms)} ago, auth: ${auth.length ? auth.join(", ") : "none"}`;
		});
		const header = `**${total} dormant member${total === 1 ? "" : "s"} in this room**, longest dormant first:`;
		// A paragraph of its own, not a continuation of the last member's line.
		const more = total > members.length ? ["", `…and ${total - members.length} more not listed.`] : [];
		let notice: string[] = [];
		let bytes = 0;
		for (const line of [header, ...lines, ...more]) {
			const size = utf8Bytes(line);
			if (notice.length && bytes + 1 + size > USERS_NOTICE_BYTES) {
				this.sendNotice(socket, roomId, notice.join("\n"));
				notice = [];
				bytes = 0;
			}
			bytes += (notice.length ? 1 : 0) + size;
			notice.push(line);
		}
		this.sendNotice(socket, roomId, notice.join("\n"));
		this.reply(socket, request, {});
	}

	/**
	 * `/users online`: the room's members connected now (each connection's
	 * joined rooms, as delivery reads them), by user_id, at most
	 * USERS_LIST_MAX, each with their kind and roles, and a line for each of
	 * their device tokens' names and how many live push registrations and
	 * webhooks they hold, and a line for each of their connections, oldest
	 * first: the `agent` its sign-in named, its `Origin`, how it signed in
	 * (signInLabel, naming its device token), how long ago it opened and
	 * last sent a request (lastFrameAt), and `idle` while unattended (§4.5). In `~private`
	 * notices of at most USERS_NOTICE_BYTES; client strings and names are
	 * flattened and their markdown escaped. Reads the connections'
	 * attachments, and for the registered users listed one key-value entry
	 * each (their devices) and their push registrations, as the command's
	 * (foreground) reads; writes nothing.
	 */
	private async listOnline(cap: AdminCapability, socket: WebSocketConnection, request: RequestFrame, roomId: string): Promise<void> {
		assertAdmin(cap);
		const now = nowMs();
		const byUser = new Map<string, ConnectionAttachment[]>();
		for (const peer of this.ctx.getWebSockets()) {
			const state = connectionAttachment(peer as WebSocketConnection);
			if (!state || state.closing || this.isStale(peer as WebSocketConnection, now)) continue;
			if (state.tier === "pending" || !state.userId || !state.rooms?.includes(roomId)) continue;
			const held = byUser.get(state.userId);
			if (held) held.push(state);
			else byUser.set(state.userId, [state]);
		}
		const userIds = [...byUser.keys()].sort();
		let connections = 0;
		for (const states of byUser.values()) connections += states.length;
		const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
		const ago = (ms: number) => {
			const seconds = Math.max(0, Math.floor((now - ms) / 1_000));
			const [days, hours, minutes] = [Math.floor(seconds / 86_400), Math.floor(seconds / 3_600) % 24, Math.floor(seconds / 60) % 60];
			return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m` : `${seconds}s`;
		};
		if (!userIds.length) {
			this.sendNotice(socket, roomId, "No one in this room is online.");
			this.reply(socket, request, {});
			return;
		}
		const listed = userIds.slice(0, USERS_LIST_MAX);
		// Guests have no devices or push registrations: only registered users are read.
		const registered = listed.filter((userId) => byUser.get(userId)![0].tier === "registered");
		const devices = new Map<string, StoredDevices["devices"]>();
		const keys = registered.map((userId) => DEVICES_KEY_PREFIX + userId);
		for (let start = 0; start < keys.length; start += KV_GET_BATCH) {
			const batch = keys.slice(start, start + KV_GET_BATCH);
			const found = await this.store.meter.foreground({ reads: batch.length }, () => this.ctx.storage.get<StoredDevices>(batch));
			for (const [key, value] of found) devices.set(key.slice(DEVICES_KEY_PREFIX.length), storedDevices(value));
		}
		const pushes = this.store.push?.counts(registered, nowMs()) ?? new Map<string, number>();
		const lines = [`**${plural(userIds.length, "member")} of this room online**, ${plural(connections, "connection")}:`];
		for (const userId of listed) {
			const states = byUser.get(userId)!.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
			const first = states[0];
			const held = devices.get(userId) ?? [];
			const webhooks = this.store.webhooks?.of(userId).length ?? 0;
			const roles = this.current(first)?.roles ?? [];
			const about = [
				// The computed ones, `guest` (in lobby mode) and `waiting`, among them; a guest is one in every mode.
				...(first.tier === "anonymous" && !roles.includes(GUEST_ROLE) ? [GUEST_ROLE] : []),
				...roles.map(plainMarkdown),
				...(held.length ? [`devices: ${held.map((device) => plainMarkdown(device.name)).join(", ")}`] : []),
				...(pushes.get(userId) ? [`push: ${pushes.get(userId)}`] : []),
				...(webhooks ? [`webhooks: ${webhooks}`] : []),
			];
			lines.push(`- ${plainMarkdown(first.name || userId)} (\`@${userId}\`)${about.length ? `, ${about.join(", ")}` : ""}`);
			for (const state of states) {
				const device = state.credential?.startsWith("device-token:") ? held.find((entry) => entry.tokenKey === state.credential)?.name : undefined;
				const method = signInLabel(state);
				const origin = clientString(state.origin, MAX_SHOWN_ORIGIN_BYTES);
				const parts = [
					state.agent ? `agent: ${codeSpan(state.agent)}` : "no agent",
					...(origin ? [`from ${codeSpan(origin)}`] : []),
					...(method ? [`via ${method}${device ? ` (${plainMarkdown(device)})` : ""}`] : []),
					...(state.openedAt ? [`connected ${ago(state.openedAt)} ago`] : []),
					...(state.lastFrameAt ? [`last request ${ago(state.lastFrameAt)} ago`] : []),
					...(state.idle ? ["idle"] : []),
				];
				lines.push(`  - ${parts.join(", ")}`);
			}
		}
		// A paragraph of its own, not a continuation of the last connection's line.
		if (userIds.length > USERS_LIST_MAX) lines.push("", `…and ${userIds.length - USERS_LIST_MAX} more not listed.`);
		let notice: string[] = [];
		let bytes = 0;
		for (const line of lines) {
			const size = utf8Bytes(line);
			if (notice.length && bytes + 1 + size > USERS_NOTICE_BYTES) {
				this.sendNotice(socket, roomId, notice.join("\n"));
				notice = [];
				bytes = 0;
			}
			bytes += (notice.length ? 1 : 0) + size;
			notice.push(line);
		}
		this.sendNotice(socket, roomId, notice.join("\n"));
		this.reply(socket, request, {});
	}

	/**
	 * `/invite-device list`: the sender's device tokens, oldest first, with
	 * when each was minted and last signed in (by UTC day), in a `~private`
	 * notice before the result (§1).
	 */
	private async listDevices(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string): Promise<void> {
		const userId = attachment.userId!;
		const listed = await this.withSessionLock(() => this.store.meter.foreground({ reads: 1 + MAX_DEVICE_TOKENS }, async () => {
			const devices = storedDevices(await this.ctx.storage.get<StoredDevices>(DEVICES_KEY_PREFIX + userId));
			const tokens = devices.length ? await this.ctx.storage.get<StoredDeviceToken>(devices.map((device) => device.tokenKey)) : new Map<string, StoredDeviceToken>();
			return devices.map((device) => ({ id: device.name, token: tokens.get(device.tokenKey) }));
		}));
		const day = (ms: unknown) => Number.isSafeInteger(ms) ? utcDay(ms as number) : undefined;
		this.sendNotice(socket, roomId, listed.length
			? ["Your device tokens:", ...listed.map(({ id, token }) => {
				const created = day(token?.createdMs);
				const used = day(token?.usedMs);
				return `- \`${id}\`${created ? `, added ${created}` : ""}, ${used ? `last used ${used}` : "never used"}`;
			})].join("\n")
			: "You have no device tokens; get one with `/invite-device add`.");
		this.reply(socket, request, {});
	}

	/**
	 * After a user's credentials are revoked (their storage keys deleted):
	 * closes the user's connections that signed in with one of them, all but
	 * `except`, by the key each connection keeps (ConnectionAttachment.credential),
	 * and deletes the user's push registrations, since a device that held one
	 * should not keep getting their messages; their other devices register
	 * again on their next connection. The connections close first, so a push
	 * clear refused by the budget cannot leave them open.
	 */
	private closeRevoked(userId: string, keys: readonly string[], reason: string, except?: WebSocketConnection): void {
		for (const peer of this.connectionsOf(userId, except)) {
			const state = connectionAttachment(peer);
			if (state?.credential && keys.includes(state.credential)) this.closePolicy(peer, state, 1008, reason);
		}
		this.store.push?.clearSubscriptions(userId, nowMs());
	}

	/**
	 * `/invite-bot [<bot_user_id>]`: creates the sender's bot, `bot_<user_id>`
	 * named after the sender, or renames it after the sender's current name,
	 * and mints its bearer token. A sender holding one of BOT_INVITER_ROLES
	 * may name another bot ID instead (`requested`): a new one is theirs,
	 * named its `user_id`; one of theirs keeps its name; one whose owner is
	 * gone becomes theirs. Anyone else naming one is `denied`. The store
	 * keeps who owns each bot, and refuses another owner's (registerBot).
	 * The token replaces the last one, whose connections close. It goes to
	 * this connection only, in a `~private` notice (Appendix A.1), before the
	 * result (§1).
	 */
	private async inviteBot(socket: WebSocketConnection, attachment: ConnectionAttachment, request: RequestFrame, roomId: string, named: readonly string[]): Promise<void> {
		const ownerId = attachment.userId!;
		const inviter = BOT_INVITER_ROLES.some((role) => hasRole(attachment, role));
		// Any argument at all is a mod's, refused before its shape is.
		if (named.length && !inviter) {
			throw { name: "denied", message: `/invite-bot <bot_user_id> needs one of the roles ${BOT_INVITER_ROLES.join(", ")}` } satisfies ProtocolError;
		}
		if (named.length > 1) throw usageError("Usage: /invite-bot [<bot_user_id>]");
		const requested: BotIdArg | undefined = named.length ? botIdArg(named[0]) : undefined;
		const botId = requested ?? BOT_ID_PREFIX + ownerId;
		const custom = botId !== BOT_ID_PREFIX + ownerId;
		const name = custom ? fitName(cleanName(botId), this.config.limits) : botName(attachment.name || ownerId, this.config.limits);
		let bot!: ReturnType<Accounts["registerBot"]>;
		await this.runMutation(async () => {
			bot = this.store.accounts.registerBot({ ownerId, botId, name, now: nowMs(), ipKey: attachment.ipKey, custom, adopt: inviter });
			// A new bot's logged join of `general` goes to its members (§4.2.2).
			for (const record of bot.broadcasts) this.broadcastRecord(record);
		});
		const token = await this.issueBotToken(botId, ownerId);
		// The old token is revoked: whatever ran with it loses its connections,
		// then the bot's pushes too, so a push clear refused by the budget
		// cannot leave them open.
		for (const peer of this.connectionsOf(botId)) {
			const state = connectionAttachment(peer);
			if (state) this.closePolicy(peer, state, 1008, "Bot token replaced; sign in with the new one");
		}
		this.store.push?.clearSubscriptions(botId, nowMs());
		// Those who share a room with the bot see its new name (§3.3).
		if (bot.renamed) {
			const stored = this.store.accounts.get(botId);
			this.announceUser(socket, { user_id: botId, name: bot.name, roles: stored?.roles ?? ["bot"] }, stored?.rooms ?? []);
		}
		const endpoint = connectionAttachment(socket)?.endpoint ?? attachment.endpoint ?? "this server's WebSocket URL";
		this.send(socket, {
			method: "message",
			params: {
				room_id: roomId,
				from: { ...PRIVATE_IDENTITY },
				body: {
					text: [
						`Your bot signs in as **${bot.name}** (\`${botId}\`) with this token. It replaces any earlier one, and anyone who has it can post as your bot, so keep it secret.`,
						"```\n" + token + "\n```",
						"If you're using an LLM, you can give it these instructions:",
						"```\n" + [
							`Read ${PROTOCOL_URL}`,
							`Connect to ${endpoint}`,
							`Auth using token scheme with this token: "${token}"`,
							"Say hello when you join and listen for messages, reply to messages that mention you",
						].join("\n") + "\n```",
					].join("\n\n"),
					format: "markdown",
				},
			},
		});
		this.reply(socket, request, {});
	}

	/**
	 * Each room's members as `room_list` and `room_update` `joined` carry them
	 * (§4.2.1), in `user_id` order with their current objects: the registered
	 * members stored with the room, at most `roomListMembersPerRoom` per room,
	 * less the dormant ones (`dormantAccountMs`) outside private rooms, and every connected
	 * user who has joined it, guests included, whose memberships live in
	 * their connections. `totals` gets each room's
	 * `member_count` (§4.2.1): those listed, and any that leaves out. Where capability
	 * `status` is advertised, each carries its `status` (withStatus); with
	 * presence on, the stored members are read with the status they chose. `lister`: the connection the listing
	 * is for (see withStatus).
	 */
	private membersOf(roomIds: readonly string[], totals?: Map<string, number>, lister?: WebSocketConnection): Map<string, PublicUser[]> {
		const counts = new Map<string, number>();
		const mode = this.presenceMode();
		const stored = this.store.rooms.members(roomIds, this.config.limits.roomListMembersPerRoom, nowMs(), counts, mode, true);
		const connected = this.connectedMembers();
		const members = new Map<string, PublicUser[]>();
		const statuses = new Map<string, StoredStatus>();
		for (const roomId of new Set(roomIds)) {
			const users = new Map<string, PublicUser>();
			for (const { choice, seen, ...member } of stored.get(roomId) ?? []) {
				users.set(member.user_id, member);
				if (choice !== undefined) statuses.set(member.user_id, { choice, ...(seen !== undefined ? { seen } : {}) });
			}
			for (const member of connected.get(roomId) ?? []) if (!users.has(member.user_id)) users.set(member.user_id, member);
			members.set(roomId, sortedUsers(users.values()));
			// A room past `roomListMembersPerRoom` registered members, or with dormant
			// ones, lists only some of them: the total is every stored member and
			// every connected guest.
			const registered = counts.get(roomId);
			if (registered === undefined) totals?.set(roomId, users.size);
			else if (totals) {
				const guests = (connected.get(roomId) ?? []).filter((member) => member.user_id.startsWith("guest_")).length;
				totals.set(roomId, Math.max(users.size, registered + guests));
			}
		}
		if (!this.config.push) return members;
		// Each listed user once, with the status every room shows them with.
		const unique = new Map<string, PublicUser>();
		for (const list of members.values()) for (const user of list) unique.set(user.user_id, user);
		const shown = new Map(this.withStatus([...unique.values()], statuses, lister).map((user) => [user.user_id, user]));
		for (const [roomId, list] of members) members.set(roomId, list.map((user) => shown.get(user.user_id) ?? user));
		return members;
	}

	/**
	 * One member of a room, as membersOf lists them, for `room_list` with
	 * `user_id` (§4.2.1): a registered member stored with the room, or a
	 * connected one, guests included. Undefined when they aren't a member.
	 */
	private memberOf(roomId: string, userId: string, lister?: WebSocketConnection): PublicUser | undefined {
		const stored = this.store.rooms.member(roomId, userId, nowMs(), this.presenceMode());
		const statuses = new Map<string, StoredStatus>();
		let member: PublicUser | undefined;
		if (stored) {
			const { choice, seen, ...user } = stored;
			member = user;
			if (choice !== undefined) statuses.set(user.user_id, { choice, ...(seen !== undefined ? { seen } : {}) });
		} else {
			member = this.connectedMembers().get(roomId)?.find((user) => user.user_id === userId);
		}
		return member && this.withStatus([member], statuses, lister)[0];
	}

	/**
	 * A `room_update` `joined` for one room (§4.2.3): its record with its
	 * `members` as bare `{user_id}`, and `users`, their current objects.
	 * `joiner` is added to the members read before the join, and to `total`,
	 * their `member_count`, which may be more than them; without it, they are all.
	 */
	private joinedUpdate(room: RoomRecord, members: readonly PublicUser[] = [], joiner?: PublicUser, total?: number, membership?: Broadcast): Record<string, unknown> {
		const users = new Map(members.map((member) => [member.user_id, member]));
		const count = total === undefined ? 0 : total + (joiner && !users.has(joiner.user_id) ? 1 : 0);
		if (joiner) users.set(joiner.user_id, joiner);
		// Members not listed by membersOf (the joiner, a thread's creator) are
		// connected: their status is what others were told.
		const unlisted = [...users.values()].filter((user) => user.status === undefined);
		for (const user of this.withStatus(unlisted, new Map())) users.set(user.user_id, user);
		const sorted = sortedUsers(users.values());
		const listed: ListedRoom = { ...room, members: sorted.map((member) => ({ user_id: member.user_id })), member_count: Math.max(count, sorted.length) };
		return { method: "room_update", params: { joined: [listed], ...(membership ? { memberships: [membership.params] } : {}), users: sorted } };
	}

	/** Each room's members connected now: users who have joined it, one entry each. */
	private connectedMembers(): Map<string, PublicUser[]> {
		this.closeStale(nowMs());
		// Kept whenever `status` is advertised, a status that hides being
		// connected (`invisible`, or `""`, none) does so with presence off too.
		const hidden = !!this.config.push;
		const members = new Map<string, Map<string, PublicUser>>();
		for (const peer of this.ctx.getWebSockets()) {
			const state = connectionAttachment(peer as WebSocketConnection);
			const identity = state && !state.closing ? this.complete(state) : null;
			if (!identity) continue;
			// Listed past the page of stored members only because connected, a
			// user whose status hides it would show they are: a registered one is
			// listed as stored, and a guest, never stored, not at all.
			if (hidden && (state!.choice === "invisible" || state!.choice === "")) continue;
			for (const roomId of state!.rooms ?? []) {
				let listed = members.get(roomId);
				if (!listed) members.set(roomId, listed = new Map());
				listed.set(identity.user_id, identity);
			}
		}
		return new Map([...members].map(([roomId, listed]) => [roomId, [...listed.values()]]));
	}

	/**
	 * Whether a connection's peer has gone quiet (staleAfter). The runtime
	 * cannot ping, so a peer that vanished without a close frame (sleep, a
	 * network change) otherwise stays connected until the edge gives up on
	 * it, which can take until the object restarts.
	 */
	private isStale(socket: WebSocket, now: number): boolean {
		return this.staleAfter(socket, now) !== undefined;
	}

	/**
	 * The timeout a connection outlasted, in seconds, if it is stale, else
	 * undefined: `pingTimeoutSeconds` with no ping or frame once it has
	 * pinged, `unpingedTimeoutSeconds` with no frame since it opened if it
	 * never has.
	 */
	private staleAfter(socket: WebSocket, now: number): number | undefined {
		const { pingTimeoutSeconds, unpingedTimeoutSeconds } = this.config.limits;
		const attachment = connectionAttachment(socket as WebSocketConnection);
		// An owner's connection (ext:remote) is quiet for as long as its rooms are: this server, its client, sleeps on it, and the owner keeps it open or closes it.
		if (attachment?.ownerLink !== undefined) return undefined;
		const frames = attachment?.frameTimes ?? [];
		const framed = frames[frames.length - 1] ?? 0;
		const pinged = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime();
		if (pinged !== undefined) return Math.max(pinged, framed) <= now - pingTimeoutSeconds * 1_000 ? pingTimeoutSeconds : undefined;
		// An attachment from before openedAt: its auth deadline, a little after it opened.
		const opened = attachment?.openedAt ?? attachment?.authDeadline ?? now;
		return Math.max(opened, framed) <= now - unpingedTimeoutSeconds * 1_000 ? unpingedTimeoutSeconds : undefined;
	}

	/**
	 * Closes stale connections. One that never pinged is told why first, in
	 * a `~private` notice to it alone, so a client that has not implemented
	 * the ping learns it should; one that pings already knows. Nothing
	 * schedules this: it runs where a stale peer would be seen, before
	 * `members` are listed and before admission. `live`, a socket whose frame
	 * is being handled, has just been heard from though its frame time is not
	 * recorded yet, so it is never closed.
	 */
	private closeStale(now: number, live?: WebSocket): void {
		const sockets = this.ctx.getWebSockets();
		let closed = 0;
		let unpinged = 0;
		let unpingedClosed = 0;
		const unpingedOrigins = new Set<string>();
		for (const ws of sockets) {
			const neverPinged = !this.ctx.getWebSocketAutoResponseTimestamp(ws);
			if (neverPinged) unpinged++;
			if (ws === live) continue;
			const socket = ws as WebSocketConnection;
			const attachment = connectionAttachment(socket);
			if (!attachment || attachment.closing) continue;
			const after = this.staleAfter(socket, now);
			if (after === undefined) continue;
			// A send that fails has closed the socket itself (closePolicy).
			if (neverPinged && !this.send(socket, { method: "message", params: { from: { ...PRIVATE_IDENTITY }, body: { text: `Did not receive \`{"method":"ping"}\` in ${spokenSeconds(after)}, closing stale connection.`, format: "markdown" } } })) continue;
			attachment.closing = true;
			writeAttachment(socket, attachment);
			try { socket.close(1001, "Connection idle; reconnect to recover"); } catch { /* already closed */ }
			this.connectionGone(attachment);
			closed++;
			recordMetric(this.runtimeEnv.METRICS, "stale_close", [neverPinged ? "unpinged" : "pinged", attachment.origin ?? "none"]);
			if (neverPinged) {
				unpingedClosed++;
				if (unpingedOrigins.size < 8) unpingedOrigins.add(attachment.origin ?? "none");
			}
		}
		// Shows in Workers Logs whether vanished peers are being found, and how
		// many connections never ping (by origin; "none" for native clients).
		if (closed) console.log(JSON.stringify({ event: "stale_connections_closed", closed, sockets: sockets.length, unpinged, unpinged_closed: unpingedClosed, unpinged_origins: [...unpingedOrigins] }));
	}

	/**
	 * Sends an identity change (§3.3), `user` a current object (with `roles`
	 * for a registered user): `you` to the user's other connections,
	 * and `new` (with `old` when the `user_id` changed) to the connections of
	 * everyone else who shares one of `rooms` with the user. Joins and leaves
	 * are memberships, never `user` notifications (§4.2.2).
	 */
	private announceUser(origin: WebSocketConnection | null, user: PublicUser | null, rooms: readonly string[], old?: { user_id: string; name?: CleanName } | null): void {
		if (!user) return;
		// ext:remote hook: a link's or remote user's every user object carries its `remote`, a change of name alone included.
		const identity = this.remote ? this.withRemote(user) : user;
		const shared = new Set(rooms);
		// A new `user_id` (/rename) is a user others have not seen: it carries
		// the status they were shown under the old one. A profile change leaves
		// `status` out, so clients keep theirs (§4.5).
		const snapshot = old && old.user_id !== identity.user_id && this.presenceMode() ? this.presenceSnapshot(nowMs()) : undefined;
		const renamed = snapshot?.shown.get(identity.user_id);
		const others = renamed !== undefined ? { ...identity, ...shownFields(renamed, snapshot!.seen.get(identity.user_id)) } : identity;
		for (const peer of this.ctx.getWebSockets()) {
			const socket = peer as WebSocketConnection;
			if (socket === origin) continue;
			const state = connectionAttachment(socket);
			if (!state) continue;
			// The user's own connections get `you`, with their permissions and the
			// status they chose (§4.5).
			if (state.userId === identity.user_id) {
				this.deliverTo(socket, { method: "user", params: { you: { ...this.withPermissions(identity, state), ...this.ownStatus(state) } } });
				// A role change may change the triggers it is offered.
				this.syncServer(socket);
				// `you` carries no `old` (§3.3.3): the change of `user_id` comes as everyone else gets it, so the
				// user's own clients, too, show what was logged under the old id as theirs (a merge into them, a rename).
				if (old && old.user_id !== identity.user_id) this.deliverTo(socket, { method: "user", params: { new: identity, old } });
			} else if (state.rooms?.some((id) => shared.has(id))) this.deliverTo(socket, { method: "user", params: { new: others, ...(old ? { old } : {}) } });
		}
	}

	/**
	 * Whether a connection is signed in as a link (extension `ext:remote`):
	 * its user is a link account (`_meta` `remote_links`), which the server
	 * alone makes. Its `ext.remote`, a server and no user, only spares
	 * everyone else the lookup: a client could write one before the server
	 * kept `ext.remote` to itself.
	 */
	private isLinkConnection(attachment: ConnectionAttachment): boolean {
		return attachment.tier === "registered" && isLinkUser({ ext: attachment.ext }) && this.remote?.linkServer(attachment.userId) !== undefined;
	}

	/**
	 * A user object with the `remote` the server sets on a link or remote
	 * user (ext:remote) where it lacks it, such as a change's `ext` that
	 * holds only the keys that changed. Anyone else's is as it is.
	 */
	private withRemote(user: PublicUser): PublicUser {
		if (user.ext?.remote !== undefined) return user;
		const server = this.remote?.linkServer(user.user_id);
		const remote = server !== undefined ? { server } : isRemoteForm(user.user_id) ? this.store.accounts.get(user.user_id)?.ext?.remote : undefined;
		return remote === undefined ? user : { ...user, ext: { ...user.ext, remote } };
	}

	/** Authenticated, open connections of one user. */
	private connectionsOf(userId: string, except?: WebSocketConnection): WebSocketConnection[] {
		return this.ctx.getWebSockets().filter((peer) => {
			if (peer === except || !openSocket(peer)) return false;
			const state = connectionAttachment(peer as WebSocketConnection);
			return !!state && !state.closing && state.userId === userId && (state.tier === "anonymous" || state.tier === "registered");
		}) as WebSocketConnection[];
	}

	/** The rooms a user's other live connections have joined, if any is connected. */
	private liveRoomsOf(userId: string, except?: WebSocketConnection): string[] | undefined {
		for (const peer of this.connectionsOf(userId, except)) {
			const rooms = connectionAttachment(peer)?.rooms;
			if (rooms) return [...rooms];
		}
		return undefined;
	}

	/** Sets a user's joined rooms on every one of their connections. */
	private setRooms(userId: string, rooms: readonly string[]): void {
		const unique = [...new Set(rooms)].slice(0, MAX_ATTACHED_ROOMS);
		for (const peer of this.connectionsOf(userId)) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			// The lobby holds this user: memberships kept from another mode stay stored, undelivered.
			state.rooms = this.restricted(state) ? unique.filter((id) => this.sees({ ...state, rooms: unique }, id)) : [...unique];
			writeAttachment(peer, state);
		}
	}

	/** Sends a frame to every connection of one user. */
	private sendToUser(userId: string, value: unknown): void {
		const peers = this.connectionsOf(userId);
		for (const peer of peers) this.deliverTo(peer, value);
		// A bot also hears of its rooms' changes through its webhook (§4.9.4), connected or not.
		this.webhookRoomChange(userId, value);
	}

	/**
	 * After a leave or a `/purge`, removes the thread when nobody is in it any
	 * more, whatever messages it holds (Store.removeEmptyThread): no open
	 * connection has it among its rooms, a guest's included (one closing, as
	 * a purged user's are, counts for nothing), and no registered member is
	 * stored. Everyone has left it, so nobody is told. The leave stands
	 * whatever happens here: a thread the store cannot remove for now expires
	 * with its log as before.
	 */
	private removeIfEmpty(roomId: string): void {
		if (roomId === ROOM_ID) return;
		// ext:remote hook: a mirror thread stays while its owner's thread goes on, whoever is in it here.
		if (this.remote?.mirrorOf(roomId)) return;
		if (this.ctx.getWebSockets().some((ws) => {
			const state = connectionAttachment(ws as WebSocketConnection);
			return !!state && !state.closing && !!state.rooms?.includes(roomId);
		})) return;
		try {
			if (this.store.rooms.removeEmptyThread(roomId, nowMs())) this.noteRoom(roomId, false);
		} catch { /* kept until its log expires */ }
	}

	/**
	 * Removed thread rooms (their entire log expired): their members leave
	 * them and are told with `room_update` `left` (§4.2.3).
	 */
	private removeRooms(roomIds: readonly string[]): void {
		const removed = new Set(roomIds);
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			const state = connectionAttachment(socket);
			if (!state?.rooms?.some((id) => removed.has(id))) continue;
			const left = state.rooms.filter((id) => removed.has(id));
			state.rooms = state.rooms.filter((id) => !removed.has(id));
			writeAttachment(socket, state);
			this.deliverTo(socket, { method: "room_update", params: { left: left.map((room_id) => ({ room_id })) } });
		}
	}

	/**
	 * Rooms whose delivery fields changed, such as a raised `history_log_id`,
	 * as `room_update` `updated` to the members of each room and of its parent.
	 */
	private announceUpdated(rooms: readonly RoomRecord[]): void {
		if (!rooms.length) return;
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			const joined = new Set(connectionAttachment(socket)?.rooms ?? []);
			const relevant = rooms.filter((room) => joined.has(room.room_id) || (room.parent_room_id !== undefined && joined.has(room.parent_room_id)));
			if (relevant.length) this.deliverTo(socket, { method: "room_update", params: { updated: relevant } });
		}
	}

	/** The top-level rooms' IDs: `general` and those an admin or mod created, read once (Store.topLevelRoomIds). */
	private topLevelRoomIds(now: number): readonly string[] {
		return this.topLevelRooms ??= this.store.rooms.topLevelIds(now);
	}

	/**
	 * Notes whether a room exists: `room` its record (whose parent is kept
	 * for roomParent: a thread's never changes), true when it exists, or
	 * null or false when it does not.
	 */
	private noteRoom(roomId: string, room: RoomRecord | boolean | null): void {
		const known = this.knownRooms.get(roomId);
		this.knownRooms.delete(roomId);
		// The rooms table is capped; unknown IDs are bounded by the same size.
		if (this.knownRooms.size >= 2 * (this.config.limits.threads + 1 + this.config.limits.privateRooms)) this.knownRooms.delete(this.knownRooms.keys().next().value!);
		const parent = typeof room === "object" && room !== null ? room.parent_room_id ?? null : undefined;
		this.knownRooms.set(roomId, parent !== undefined ? parent : room === true && known !== undefined && known !== false ? known : !!room);
	}

	/**
	 * Whether a connection's user may see `roomId` (§5.3), whether or not it
	 * exists: a private room only while they are in it, and while the lobby
	 * holds them (restricted: a guest or a waiting account, `ACCESS=lobby`)
	 * only the lobby and its threads (inLobby, one bounded read per
	 * unknown room). Every path that names a room asks this, and one it may
	 * not see is answered as a room that does not exist.
	 */
	private sees(attachment: ConnectionAttachment, roomId: string): boolean {
		if (isPrivateRoomId(roomId) && !(attachment.rooms ?? []).includes(roomId)) return false;
		if (!this.restricted(attachment)) return true;
		return this.inLobby(roomId);
	}

	/** Whether a room is one of the lobby's or a thread of one (LobbyRooms.holds), by its `room_id`; false without a lobby. */
	private inLobby(roomId: string): boolean {
		const lobby = this.lobby();
		return !!lobby && (lobby.has(roomId) || lobby.has(this.roomParent(roomId)));
	}

	/** A room's parent (null for a top-level room), from knownRooms or one read. Undefined for an unknown room. */
	private roomParent(roomId: string): string | null | undefined {
		const known = this.knownRooms.get(roomId);
		if (known === false) return undefined;
		if (known !== undefined && known !== true) return known;
		let room: RoomRecord | null;
		try {
			room = this.store.rooms.get(roomId, nowMs());
		} catch {
			return undefined;
		}
		this.noteRoom(roomId, room);
		return room ? room.parent_room_id ?? null : undefined;
	}

	/**
	 * Whether `botId` is a bot whose owner (Accounts.botOwner) waits to be
	 * let in (`ACCESS=lobby` or `private`; a bot made while another mode
	 * ignored the mark): a bot acts for its owner, so it signs in with
	 * neither its token nor a webhook call's, and its webhooks are not
	 * called (callWebhook), until the owner is welcomed. No read in `public`,
	 * nor for a user made a bot with `/role … bot`; else the owner's and the
	 * owner's identity reads.
	 */
	private ownerWaiting(botId: string): boolean {
		if (this.config.access === "public" || !isBotId(botId)) return false;
		const owner = this.store.accounts.botOwner(botId);
		return !!owner && this.store.accounts.get(owner)?.waiting === true;
	}

	/** The rooms newcomers see while the server has a lobby (`ACCESS=lobby`), else undefined. */
	private lobby(): LobbyRooms | undefined {
		return this.config.access === "lobby" ? this.config.lobbyRooms : undefined;
	}

	/** Whether the lobby is open (`ACCESS=lobby` and not closed with `/lobby close`). */
	private lobbyOpen(): boolean {
		// Fails closed: a toggle that cannot be read now keeps newcomers out.
		return this.config.access === "lobby" && (this.toggled("lobby", false) ?? true);
	}

	/**
	 * Whether people may come in by themselves: as guests, or by making an
	 * account (a passkey, `email`, or `external`). In `public`, always; in `lobby`,
	 * while it is open; in `private`, never: only invite links let people in.
	 */
	private selfSignUp(): boolean {
		return this.config.access === "public" || (this.lobbyOpen() && this.lobbyRefused === undefined);
	}

	/**
	 * Where an account that someone makes themselves (§4.10) starts, by any
	 * scheme: the one place that decides it. Throws where only invite links
	 * let people in. In the lobby the account waits there, unless `on`, the
	 * connection it is made on, is a guest's that an admin or mod welcomed:
	 * then it is a member, who starts in `general` too. A guest's account
	 * keeps the rooms the guest had joined.
	 */
	private newAccountPlace(on?: ConnectionAttachment): { waiting: boolean; rooms?: string[] } {
		if (!this.selfSignUp()) throw { name: "denied", message: this.closedRefusal() } satisfies ProtocolError;
		const guest = on?.tier === "anonymous" ? on : undefined;
		const lobby = this.lobby();
		if (!lobby) return { waiting: false, ...(guest?.rooms ? { rooms: guest.rooms } : {}) };
		if (guest?.lobby === "welcomed") return { waiting: false, rooms: [...(guest.rooms ?? []), ...DEFAULT_JOINED_ROOMS] };
		return { waiting: true, rooms: guest?.rooms ?? [lobby.defaultRoom] };
	}

	/** The refusal of a guest or a sign-up where selfSignUp says no. */
	private closedRefusal(): string {
		if (this.config.access === "private") return INVITE_ONLY;
		return this.lobbyRefused === undefined ? LOBBY_CLOSED : LOBBY_UNAVAILABLE;
	}

	/**
	 * Whether the lobby holds a connection's user (`ACCESS=lobby`): a guest,
	 * welcomed or not, or a waiting account. Such a user sees only the lobby
	 * and its threads (sees).
	 */
	private restricted(attachment: Pick<ConnectionAttachment, "tier" | "lobby">): boolean {
		return this.config.access === "lobby" && (attachment.tier === "anonymous" || attachment.lobby === "waiting");
	}

	/**
	 * A guest's join or leave of a room of the lobby (`ACCESS=lobby`),
	 * logged as a membership record (Store.logGuestMembership) and delivered
	 * to the room's other members, so they see who is there (§4.2.2: guests'
	 * memberships elsewhere, the lobby's threads included, stay out of the
	 * log, so another room changes nothing). A join when the guest
	 * signs in (it starts there: `charged` as one post, as its own
	 * `room_join` is) or joins it again; a leave when it leaves it, its
	 * connection closes, or it signs in, to an existing account or a new one
	 * (guestLobbyGone). Only a logged join gets a logged leave, once: the
	 * connection's attachment marks the room (`lobbyLogged`), from before the
	 * commit, so a leave that comes meanwhile is logged after it. Committed
	 * in the mutation queue, so deliveries keep log order; a refusal (a
	 * posting limit, an exhausted budget) is logged and changes nothing
	 * else, and a refused join is unmarked. `socket` is the guest's
	 * connection while it stays open, else null.
	 */
	private async guestLobbyChange(socket: WebSocketConnection | null, state: ConnectionAttachment, roomId: string, joined: boolean, charged = false): Promise<void> {
		const userId = state.userId;
		if (!this.lobby()?.has(roomId) || state.tier !== "anonymous" || !userId) return;
		const logged = !!state.lobbyLogged?.includes(roomId);
		if (joined ? logged || !(state.rooms ?? []).includes(roomId) : !logged) return;
		this.markLobbyLogged(socket, state, roomId, joined);
		try {
			await this.runMutation(async () => {
				let record: Broadcast | null;
				try {
					record = this.store.rooms.logGuestMembership({ roomId, userId, name: state.name, joined, now: nowMs(), ...(charged ? { ipKey: state.ipKey } : {}) });
				} catch (error) {
					console.warn(JSON.stringify({ event: "lobby_guest_membership_failed", reason: errorToProtocol(error).message }));
					if (joined) this.markLobbyLogged(socket, state, roomId, false);
					return;
				}
				if (record) this.broadcastRecord(record, userId);
			});
		} catch { /* logged above */ }
	}

	/** A guest that is gone, with its connection or into an account, leaves each room of the lobby that logs it (guestLobbyChange). */
	private async guestLobbyGone(state: ConnectionAttachment): Promise<void> {
		for (const roomId of [...(state.lobbyLogged ?? [])]) await this.guestLobbyChange(null, state, roomId, false);
	}

	/** Marks or unmarks a guest's logged join of a room of the lobby (`lobbyLogged`) on `state` and, while it is open, on its connection. */
	private markLobbyLogged(socket: WebSocketConnection | null, state: ConnectionAttachment, roomId: string, logged: boolean): void {
		const mark = (on: ConnectionAttachment) => {
			const rooms = (on.lobbyLogged ?? []).filter((id) => id !== roomId);
			if (logged) rooms.push(roomId);
			if (rooms.length) on.lobbyLogged = rooms;
			else delete on.lobbyLogged;
		};
		mark(state);
		const latest = socket ? connectionAttachment(socket) : null;
		if (!socket || !latest || latest === state || latest.userId !== state.userId || latest.tier !== "anonymous") return;
		mark(latest);
		writeAttachment(socket, latest);
	}

	/** The room a request without `room_id` is in (§3.5): `general`, or the lobby's default room for a user the lobby holds. */
	private defaultRoom(attachment: ConnectionAttachment): string {
		return this.restricted(attachment) ? this.lobby()!.defaultRoom : ROOM_ID;
	}

	/**
	 * Tells the store about the access mode (Lifecycle.setAccess) and, in
	 * `lobby` unless `ensure` is false, makes the lobby's rooms that are
	 * missing. The constructor only tells the store, and checks the rooms
	 * (checkLobbyRooms); the first request after a start or wake makes sure
	 * of them, and a refused write (an exhausted budget) is tried again
	 * at the next. A LOBBY_ROOM the store refuses (Rooms.lobbyRefusal) is
	 * logged as an error, and keeps newcomers out (lobbyRefused) while
	 * members are served as ever: past the lobby room limit, which bounds
	 * the top-level rooms, or a mirror of another server's room, until the
	 * setting is fixed; shared with other servers while the server was
	 * public, until its links have left (unshareLobby), as the Go server
	 * unshares it at start. Never does it show newcomers another room.
	 */
	private applyAccess(ensure = true): void {
		const lobby = this.lobby();
		this.store.lifecycle.setAccess({ lobby: lobby ?? null, waitingRefused: this.config.access === "private" });
		if (!lobby || this.lobbyReady || !ensure) return;
		try {
			let refused: string | undefined;
			for (const roomId of lobby.ids) {
				let made: RoomRecord | null;
				try {
					made = this.store.rooms.ensureLobby(roomId, nowMs());
				} catch (error) {
					if (!(error instanceof StoreError && error.data?.reason === "lobby_room")) throw error;
					refused ??= error.message;
					// Once per start: links that did not leave leave it refused.
					if (error.data.refusal === "shared" && !this.lobbyUnshared.has(roomId)) {
						this.lobbyUnshared.add(roomId);
						this.lobbyUnsharing = this.unshareLobby(roomId, this.lobbyUnsharing);
					} else console.error(JSON.stringify({ event: "lobby_room_refused", room_id: roomId, reason: error.message }));
					continue;
				}
				this.noteRoom(roomId, true);
				this.topLevelRooms = undefined;
				if (made) console.log(JSON.stringify({ event: "lobby_room_created", room_id: roomId }));
			}
			this.lobbyRefused = refused;
			this.lobbyReady = true;
		} catch (error) {
			console.warn(JSON.stringify({ event: "lobby_room_failed", reason: errorToProtocol(error).message }));
		}
	}

	/**
	 * At the start (`ACCESS=lobby`): a LOBBY_ROOM the store refuses
	 * (Rooms.lobbyRefusal) keeps newcomers out (lobbyRefused) from the first
	 * event; the first request's applyAccess logs it, and unshares one shared
	 * while the server was public. A read the budget refuses now is left to
	 * that.
	 */
	private checkLobbyRooms(): void {
		try {
			for (const roomId of this.config.lobbyRooms.ids) this.lobbyRefused ??= this.store.rooms.lobbyRefusal(roomId, nowMs())?.message;
		} catch { /* checked again by applyAccess */ }
	}

	/**
	 * A lobby room shared with other servers while the server was public
	 * (`ext.remote.links`; applyAccess): each link leaves it and its threads,
	 * a logged leave of the server's own (as `/remote unshare` there), which
	 * tells its mirror the room no longer mirrors it, and the rooms drop the
	 * links; then the lobby is made sure of again, and takes newcomers if
	 * nothing else refuses it. Logged. A step that fails leaves the lobby
	 * refused until the next start tries again.
	 */
	private async unshareLobby(roomId: string, before: Promise<void> | undefined): Promise<void> {
		await before;
		try {
			const members = this.store.rooms.lobbyLinks(roomId, nowMs());
			for (const member of members) {
				await this.runMutation(async () => { this.changeMemberNow({ userId: member.userId, roomId: member.roomId, join: false, ipKey: LOBBY_UNSHARE_IP_KEY, system: true }); });
			}
			const rooms = [...new Set([roomId, ...members.map((member) => member.roomId)])];
			for (const room of rooms) await this.dropLinks(room);
			console.warn(JSON.stringify({ event: "lobby_room_unshared", room_id: roomId, links: [...new Set(members.map((member) => member.userId))] }));
		} catch (error) {
			console.error(JSON.stringify({ event: "lobby_room_refused", room_id: roomId, reason: `Could not unshare it: ${errorToProtocol(error).message}` }));
		}
		this.lobbyReady = false;
		this.applyAccess();
	}

	/**
	 * Takes `links` out of a room's `ext.remote` (unshareLobby), a server
	 * save logged as a room record, as federation's syncLinks does once
	 * no link is in it; nothing when it has none.
	 */
	private async dropLinks(roomId: string): Promise<void> {
		await this.runMutation(async () => {
			const room = this.store.rooms.get(roomId, nowMs());
			const current = room ? remoteOf(room) : undefined;
			if (!room || !Array.isArray(current?.links) || !current.links.length) return;
			const { links: _links, ...rest } = current;
			void _links;
			const result = this.store.messages.mutate({
				userId: "~room", ipKey: LOBBY_UNSHARE_IP_KEY, method: "room_set", now: nowMs(), system: true,
				params: { room_id: roomId }, identity: { user_id: "~room" },
				remote: { room: Object.keys(rest).length ? rest : null },
			});
			if (result.room) {
				this.noteRoom(result.room.room_id, result.room);
				this.deliver(roomUpdate("updated", result.room), [result.room.room_id, ...(result.room.parent_room_id !== undefined ? [result.room.parent_room_id] : [])]);
			}
		});
	}

	/** Whether a room exists, from the cache or one bounded lookup. */
	private roomExists(roomId: string): boolean {
		const known = this.knownRooms.get(roomId);
		if (known !== undefined) return known !== false;
		const room = this.store.rooms.get(roomId, nowMs());
		this.noteRoom(roomId, room);
		return room !== null;
	}

	/** Events of one type from a user's connections within the window. */
	private throttleEvents(userId: string, type: ThrottledType, now: number): number[] {
		const events: number[] = [];
		for (const peer of this.ctx.getWebSockets()) {
			const state = connectionAttachment(peer as WebSocketConnection);
			if (state?.userId !== userId) continue;
			for (const at of state.throttles?.[type] ?? []) if (at > now - THROTTLE_WINDOW_MS) events.push(at);
		}
		return events.sort((a, b) => a - b);
	}

	/** Seconds until the user may send one more of this type, or undefined when they may now. */
	private throttleRetry(userId: string, type: ThrottledType, limit: number, now: number): number | undefined {
		const events = this.throttleEvents(userId, type, now);
		if (events.length < limit) return undefined;
		return Math.max(1, Math.ceil((events[events.length - limit] + THROTTLE_WINDOW_MS - now) / 1_000));
	}

	/** Counts one event against the user's per-type limit; false when the limit is reached. */
	private takeThrottle(socket: WebSocketConnection, userId: string, type: ThrottledType, limit: number, now: number): boolean {
		if (this.throttleRetry(userId, type, limit, now) !== undefined) return false;
		const state = connectionAttachment(socket);
		if (!state) return false;
		const events = (state.throttles?.[type] ?? []).filter((at) => at > now - THROTTLE_WINDOW_MS);
		state.throttles = { ...state.throttles, [type]: [...events, now].slice(-MAX_TYPE_THROTTLE_PER_MINUTE) };
		writeAttachment(socket, state);
		return true;
	}

	/**
	 * Tells a throttled sender, once per window per user, with a `~private`
	 * notice (Appendix A.1) in the room they were active in. It goes to that
	 * connection only, is never logged, and carries no message_id or log_id.
	 */
	private noticeThrottled(socket: WebSocketConnection, userId: string, type: ThrottledType, roomId: string, now: number, text: string): void {
		for (const peer of this.ctx.getWebSockets()) {
			const state = connectionAttachment(peer as WebSocketConnection);
			if (state?.userId === userId && (state.notices?.[type] ?? 0) > now - THROTTLE_WINDOW_MS) return;
		}
		const state = connectionAttachment(socket);
		if (!state) return;
		state.notices = { ...state.notices, [type]: now };
		writeAttachment(socket, state);
		this.deliverTo(socket, {
			method: "message",
			params: { room_id: roomId, from: { ...PRIVATE_IDENTITY }, body: { text, format: "plain" } },
		});
	}

	private async runMutation(fn: () => Promise<void>): Promise<void> {
		const prior = this.mutationTail;
		let release!: () => void;
		this.mutationTail = new Promise<void>((resolve) => { release = resolve; });
		// Time spent behind earlier changes, then this one's own (it awaits only R2 and signing).
		await this.stalls.track("queue", "", prior);
		try { await this.stalls.track("mutation", "", fn()); }
		catch (error) {
			if (!(error instanceof StoreError) || error.code === "internal_error") {
				// A platform/accounting failure may make commit visibility uncertain.
				// Force recovery so no recipient can silently skip a durable record.
				for (const peer of this.ctx.getWebSockets()) {
					const state = connectionAttachment(peer);
					if (state) this.closePolicy(peer, state, 1011, "Delivery interrupted; reconnect to recover");
				}
			}
			throw error;
		} finally { release(); }
	}

	/**
	 * A result with each new upload's `write_url` (§4.8.3) signed in place of
	 * the `write` the store keeps, so a retry signs the same URL.
	 */
	private async withWriteUrls(result: Record<string, unknown>): Promise<Record<string, unknown>> {
		// Uploads and live text sign with the same key, and both write on the public origin.
		const uploads = this.config.uploads ?? this.config.liveText;
		if (!uploads || !Array.isArray(result.embeds)) return result;
		const embeds = await Promise.all(result.embeds.map(async (embed: unknown) => {
			if (!embed || typeof embed !== "object") return embed;
			const { write, ...rest } = embed as Record<string, unknown>;
			const grant = write as { key?: unknown; max_bytes?: unknown; expires_ms?: unknown } | undefined;
			if (!grant || typeof grant.key !== "string" || typeof grant.max_bytes !== "number" || typeof grant.expires_ms !== "number") return embed;
			const token = await signUploadToken(uploads.signingKey, { key: grant.key, maxBytes: grant.max_bytes, expiresMs: grant.expires_ms });
			return { ...rest, write_url: `${uploads.publicOrigin}/w/${token}` };
		}));
		return { ...result, embeds };
	}

	/** Deletes the R2 objects an operation released and notes new write deadlines; returns whether any upload started. */
	private afterUploads(result: Pick<StoreMutationResult, "uploads" | "deletedUploads">): boolean {
		this.deleteMedia(result.deletedUploads ?? []);
		let started = false;
		for (const upload of result.uploads ?? []) {
			this.deadlines.uploads.soonest(upload.writeExpiresMs + UPLOAD_WRITE_GRACE_MS);
			started = true;
		}
		return started;
	}

	/** Deletes R2 objects after the response; a failure leaves them to the bucket's lifecycle rules. */
	private deleteMedia(keys: readonly string[]): void {
		const media = this.runtimeEnv.MEDIA;
		if (!media || !keys.length) return;
		for (let start = 0; start < keys.length; start += 1_000) {
			this.ctx.waitUntil(this.stalls.track("r2", "delete", media.delete(keys.slice(start, start + 1_000))).catch(() => undefined));
		}
	}

	/**
	 * Writes a signed-in user's avatar again when it nears its expiry, which
	 * restarts the bucket's lifecycle clock for it: an avatar lasts while its
	 * owner keeps signing in. One whose object is already gone is removed.
	 */
	private refreshAvatar(userId: string): void {
		const media = this.runtimeEnv.MEDIA;
		const uploads = this.store.uploads;
		if (!uploads || !media) return;
		this.ctx.waitUntil((async () => {
			const key = uploads.avatarRefreshDue(userId, nowMs());
			if (!key) return;
			const object = await this.stalls.track("r2", "get", media.get(key));
			if (!object) {
				const cleared = uploads.clearAvatar({ userId, now: nowMs() });
				// This runs at sign-in: telling others of an invisible user's
				// avatar would tell them the user just connected (§4.5). Their
				// own connections still get `you`; others see the removal in
				// their next listing.
				const hidden = this.connectionsOf(userId).some((peer) => connectionAttachment(peer)?.choice === "invisible");
				if (cleared.changed) this.announceAvatar(userId, "", !hidden);
				return;
			}
			// With today's cache header: one stored before it changed takes it now. Only over what was read, so one
			// replaced or removed meanwhile isn't brought back.
			await this.stalls.track("r2", "put", (async () => media.put(key, await object.arrayBuffer(), { httpMetadata: { ...object.httpMetadata, cacheControl: AVATAR_CACHE_CONTROL }, onlyIf: { etagMatches: object.etag } }))());
			uploads.renewAvatar({ userId, key, now: nowMs() });
		})().catch(() => undefined));
	}

	/**
	 * A user's avatar changed (§4.8.7): their connections keep it, they get
	 * `user` `you`, and those who share a room with them `user` `new`. An empty
	 * `avatar` announces a removed one.
	 */
	private announceAvatar(userId: string, avatar: string, others = true): void {
		const connections = this.connectionsOf(userId);
		for (const peer of connections) {
			const state = connectionAttachment(peer);
			if (!state) continue;
			setAvatar(state, avatar);
			writeAttachment(peer, state);
		}
		if (!others) {
			for (const peer of connections) {
				const state = connectionAttachment(peer);
				const you = state ? this.you(state) : null;
				if (you) this.deliverTo(peer, { method: "user", params: { you: { ...you, avatar } } });
			}
			return;
		}
		const connected = connections.length ? connectionAttachment(connections[0]) : null;
		const stored = connected ? null : this.store.accounts.get(userId);
		const name = connected?.name ?? stored?.name;
		const rooms = this.liveRoomsOf(userId) ?? stored?.rooms ?? [];
		// The computed ones too: a waiting account's `roles` without `waiting` would say it was let in.
		const roles = (connected ? this.current(connected)?.roles : stored && this.storedRoles(stored)) ?? [];
		this.announceUser(null, { user_id: userId, ...(name ? { name } : {}), avatar, roles }, rooms);
	}

	/**
	 * Called by the entry Worker before it stores a write (§4.8.3): whether
	 * this upload is waiting for one. Only one request may write it.
	 */
	async claimUpload(key: string): Promise<boolean | "closed"> {
		this.stalls.event(() => this.awakeSnapshot());
		const uploads = this.store.uploads;
		return !!uploads && this.asUploadOwner(uploads, key, () => uploads.claim(key, nowMs()));
	}

	/**
	 * Runs an upload write's storage work as the user who owns it (ACTOR),
	 * so an overrun there pauses them rather than the server: who started it,
	 * except for `/avatar override`, whose upload is its target's. The
	 * server's own uploads (its avatar, custom emoji) have no user and run as
	 * the server.
	 */
	private asUploadOwner<T>(uploads: Uploads, key: string, fn: () => T): T {
		let owner: string | undefined;
		try { owner = uploads.owner(key, nowMs()); } catch { /* fn meets the same refusal */ }
		return ACTOR.run(() => (owner && !owner.startsWith("~") ? [userPrincipal(owner)] : []), fn);
	}

	/**
	 * Called by the entry Worker when a claimed write finished or failed
	 * (§4.8.3). A file's message gets its new snapshot; an avatar becomes its
	 * owner's. Returns whether the write was accepted; if not, the Worker
	 * deletes what it stored.
	 */
	finishUpload(write: UploadWrite): Promise<boolean> {
		this.stalls.event(() => this.awakeSnapshot());
		return this.stalls.track("handler", "rpc_upload", this.uploadFinished(write));
	}

	private async uploadFinished(write: UploadWrite): Promise<boolean> {
		const uploads = this.store.uploads;
		if (!uploads) return false;
		if (write.key.startsWith("e/")) return this.finishEmoji(uploads, write);
		let finished: UploadFinish = { accepted: false, broadcasts: [], deletedUploads: [] };
		await this.asUploadOwner(uploads, write.key, () => this.runMutation(async () => {
			finished = uploads.finish(write, nowMs());
			await this.broadcastRecords(finished.broadcasts);
		}));
		this.deleteMedia(finished.deletedUploads);
		if (finished.avatar) this.announceAvatar(finished.avatar.userId, finished.avatar.url);
		return finished.accepted;
	}

	/**
	 * A finished `e/` write. A custom emoji's (`/emoji add`) image becomes its
	 * key's in a new catalog (publishEmoji). One that cannot, such as one
	 * that came too late, is not an image, or found R2 unavailable for the
	 * catalog, is released, and the Worker deletes what it stored. The
	 * server's avatar (`/server avatar`), kept under `e/` too, is no custom
	 * emoji (emojiDraft): it finishes as any other upload, and becomes the
	 * server's `avatar` in a new `server` frame for every connection.
	 */
	private async finishEmoji(uploads: Uploads, write: UploadWrite): Promise<boolean> {
		let accepted = false;
		let released: string[] = [];
		let serverAvatar: string | undefined;
		await this.runMutation(async () => {
			const draft = this.store.server.emojiDraft({ add: write }, nowMs());
			accepted = !!draft && await this.publishEmoji(draft);
			if (accepted) return;
			// Without a draft, the write may be the server's avatar's: the store
			// finishes that one, and fails a custom emoji's as above.
			const finished = uploads.finish(draft ? { key: write.key, ok: false } : write, nowMs());
			accepted = finished.accepted;
			serverAvatar = finished.serverAvatar;
			released = finished.deletedUploads;
		});
		this.deleteMedia(released);
		if (serverAvatar) this.announceServer();
		return accepted;
	}

	/**
	 * Delivers one committed record to the members of the rooms it belongs to
	 * (§3.4): a moved message's snapshot reaches both rooms' members in one
	 * frame, once per connection. A membership record goes in `room_update`
	 * `memberships` (§4.2.3); with `exceptUser`, not to that user's
	 * connections, which get it together with their `joined` or `left`.
	 */
	private broadcastRecord(record: Broadcast, exceptUser?: string): void {
		this.deliver(recordFrame(this.withOutputs(record)), record.rooms, exceptUser === undefined ? undefined : (state) => state.userId !== exceptUser);
	}

	/**
	 * Broadcasts records in order (broadcastRecord) once the terminal outputs
	 * they refer to are read from R2 (loadTerminalOutputs). Awaited inside
	 * runMutation, so no other change's records come between.
	 */
	private async broadcastRecords(records: readonly Broadcast[]): Promise<void> {
		await this.loadTerminalOutputs(records.map((record) => record.params));
		for (const record of records) this.broadcastRecord(record);
	}

	/** A record with its stored terminal outputs put back from the cache, or left out where not read (withTerminalOutputs). */
	private withOutputs<T extends { params: Record<string, unknown> }>(record: T): T {
		if (!hasOutputRef(record.params)) return record;
		return { ...record, params: withTerminalOutputs(record.params, (key) => this.cachedOutput(key)) };
	}

	private cachedOutput(key: string): string | undefined {
		const output = this.terminalOutputs.get(key);
		if (output === undefined) return undefined;
		// Most recently used last.
		this.terminalOutputs.delete(key);
		this.terminalOutputs.set(key, output);
		return output;
	}

	private rememberOutput(key: string, output: string): void {
		if (this.terminalOutputs.has(key)) return;
		this.terminalOutputs.set(key, output);
		this.terminalOutputCacheBytes += output.length;
		for (const [oldest, kept] of this.terminalOutputs) {
			if (this.terminalOutputCacheBytes <= TERMINAL_OUTPUT_CACHE_BYTES) break;
			this.terminalOutputs.delete(oldest);
			this.terminalOutputCacheBytes -= kept.length;
		}
	}

	/**
	 * Reads from R2 the stored terminal outputs `records` refer to that the
	 * cache lacks, all at once. One that cannot be read (gone with its
	 * lifecycle, or R2 unavailable) is left out of what is sent.
	 */
	private async loadTerminalOutputs(records: readonly unknown[]): Promise<void> {
		const media = this.runtimeEnv.MEDIA;
		const missing = [...new Set(records.flatMap(terminalOutputKeys))].filter((key) => !this.terminalOutputs.has(key));
		if (!media || !missing.length) return;
		await Promise.all(missing.map(async (key) => {
			try {
				const object = await this.stalls.track("r2", "get", media.get(key));
				if (object) this.rememberOutput(key, await object.text());
			} catch { /* sent without it */ }
		}));
	}

	/**
	 * A record a sign-in on `socket` committed, such as the new identity's
	 * logged join: the room's other members get it now, and `socket` after
	 * its `auth` result (§3.2), whether or not it was a member before.
	 */
	private broadcastHeld(socket: WebSocketConnection, record: Broadcast): void {
		const frame = recordFrame(this.withOutputs(record));
		this.deliver(frame, record.rooms, undefined, socket);
		const held = this.held.get(socket);
		if (held) held.push(frame);
		else this.deliverTo(socket, frame);
	}

	/**
	 * Holds what is delivered to `socket` until releaseDeliveries, so a
	 * sign-in's notifications follow its `auth` result (§3.2) while the
	 * connection's order is kept.
	 */
	private holdDeliveries(socket: WebSocketConnection): void {
		if (!this.held.has(socket)) this.held.set(socket, []);
	}

	/** Sends what holdDeliveries held, in order, to the connection as it is now. */
	private releaseDeliveries(socket: WebSocketConnection): void {
		const held = this.held.get(socket);
		if (!held) return;
		this.held.delete(socket);
		for (const frame of held) this.deliverTo(socket, frame);
	}

	/**
	 * Sends to every authenticated connection whose user has joined one of
	 * `rooms` and passes `filter`, except `except`.
	 */
	private deliver(value: unknown, rooms: readonly string[], filter?: (state: ConnectionAttachment) => boolean, except?: WebSocketConnection): void {
		// ext:remote hook: each record of a room calls its links' webhooks, and the link's and a mirror's memberships move what is shared.
		if (this.remote) this.remoteDelivered(value, rooms);
		for (const ws of this.ctx.getWebSockets()) {
			const socket = ws as WebSocketConnection;
			if (socket === except) continue;
			const state = connectionAttachment(socket);
			if (!state?.rooms?.some((id) => rooms.includes(id)) || (filter && !filter(state))) continue;
			this.deliverTo(socket, value);
		}
	}

	/** Sends to one connection if it is authenticated; a failed send closes it so its client recovers. */
	private deliverTo(socket: WebSocketConnection, value: unknown): void {
		const attachment = connectionAttachment(socket);
		if (!attachment || attachment.closing) return;
		const held = this.held.get(socket);
		if (held) {
			// Bounded: a sign-in holds for one verification or key-value round
			// trip. Past the bound the connection recovers by reconnecting.
			if (held.length < MAX_HELD_FRAMES) held.push(value);
			else {
				this.held.delete(socket);
				attachment.closing = true;
				writeAttachment(socket, attachment);
				try { socket.close(1011, "Delivery interrupted; reconnect to recover"); } catch { /* closed */ }
				this.connectionGone(attachment);
			}
			return;
		}
		if (attachment.tier !== "anonymous" && attachment.tier !== "registered") return;
		if (!this.send(socket, value)) {
			const latest = connectionAttachment(socket) ?? attachment;
			if (latest.closing) return;
			latest.closing = true;
			writeAttachment(socket, latest);
			try { socket.close(1011, "Delivery failed; reconnect to recover"); } catch { /* closed */ }
			this.connectionGone(latest);
		}
	}

	private recordViolation(socket: WebSocketConnection, error: ProtocolError): void {
		if (!["parse_error", "invalid_request", "invalid_params", "too_large"].includes(error.name)) return;
		const state = connectionAttachment(socket);
		if (!state || state.closing) return;
		// A link relays other servers' content, whose refusals are not its own misbehavior: only malformed frames count (ext:remote).
		if ((error.name === "invalid_params" || error.name === "too_large") && this.remote && this.isLinkConnection(state)) return;
		// The lobby answers every room outside it as one that does not exist, and its messages likewise (store-error.ts,
		// unknownRoom), so a client it holds gets that for every room it knew before or follows a link to: no misbehavior.
		// Not counted, whether or not the room exists, so that counting can't tell a hidden room from a missing one.
		if (this.restricted(state) && error.unknown) return;
		state.policyViolations = [...state.policyViolations.filter(time => time > nowMs() - 60_000), nowMs()];
		if (state.policyViolations.length >= this.config.limits.policyViolationsBeforeClose) this.closePolicy(socket, state, 1008, "Repeated policy violations");
		else writeAttachment(socket, state);
	}

	private rescheduleAlarm(): Promise<void> {
		const task = this.alarmTail.catch(() => undefined).then(async () => {
			let deadline: number | undefined;
			const consider = (at: number | undefined) => {
				if (at !== undefined && Number.isFinite(at)) deadline = deadline === undefined ? at : Math.min(deadline, at);
			};
			for (const socket of this.ctx.getWebSockets()) {
				const state = connectionAttachment(socket);
				if (state) for (const [, at] of connectionDeadlines(state)) consider(at);
			}
			for (const due of Object.values(this.deadlines)) consider(due.at);
			// The end of an attack pause, so the change back is announced then, not at the next event.
			consider(this.pausedUntil(nowMs()) || undefined);
			await this.store.lifecycle.scheduleAlarm(deadline, nowMs());
			this.alarmKnown = true;
		});
		this.alarmTail = task;
		// A failed alarm setup remains recoverable on the next admitted activity.
		return task.catch(() => {
			this.alarmKnown = false;
			this.alarmFailures++;
			if ((this.alarmFailures & (this.alarmFailures - 1)) === 0) console.warn(JSON.stringify({ event: "alarm_setup_failed", count: this.alarmFailures }));
		});
	}
}
