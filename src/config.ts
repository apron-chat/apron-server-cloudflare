import { loadLegacyRpId } from "./legacy-passkeys.ts";
import * as budget from "./budget.ts";
import { DEFAULT_FEATURES, DEFAULT_LIMITS, EMAIL_POLICY, LIVE_TEXT_POLICY, MAX_PUSH_CANDIDATES, MAX_PUSHES_PER_MESSAGE, MAX_STATUS_DELAY_SECONDS, MAX_TYPE_THROTTLE_PER_MINUTE, PUSH_POLICY, UPLOAD_POLICY, type EmailPolicy, type Limits, type LiveTextPolicy, type PushPolicy } from "./budget.ts";
import { LobbyRooms } from "./lobby-rooms.ts";
import { DEFAULT_EMAIL_LINK_URL, normalizeEmail } from "./email.ts";
import { billCap, type BillCap } from "./pricing.ts";
import { parseWebhookSigningKeys } from "./webhook.ts";
import { normalizeServerAddress } from "./remote/address.ts";
import { base64UrlDecode, P256_PRIVATE_KEY_BYTES, P256_PUBLIC_KEY_BYTES, vapidKeysMatch, type VapidKeys } from "./webpush.ts";
import type { BackupSettings } from "./history/exports.ts";
export { DEFAULT_LIMITS } from "./budget.ts";

export interface RuntimeConfig {
	limits: Limits;
	/**
	 * Backups of history, to HISTORY_BLOB under `backups/`:
	 * `BACKUP_EVERY` (a duration; unset or empty, on demand only),
	 * `BACKUP_KEEP` (files kept of each kind, default 14),
	 * and `BACKUP_PRIVATE_ROOMS` (default true). Backups are gzip-compressed,
	 * not encrypted (src/history/exports.ts).
	 */
	backups: BackupSettings;
	/** Browser origins that may connect (`ALLOWED_ORIGINS`): `["*"]`, the default, for any. */
	allowedOrigins: readonly string[];
	rpId: string;
	/**
	 * A previous RP ID (`AUTH_PASSKEY_LEGACY_RP_ID`), a domain `rpId` is under, that
	 * passkeys were made for before: the passkey page still signs in with
	 * them, and offers a passkey for `rpId` after (src/legacy-passkeys.ts).
	 */
	legacyRpId?: string;
	/**
	 * Origins whose clients run passkey ceremonies themselves and resume
	 * their sessions (`AUTH_PASSKEY_RP_ORIGINS`); empty, every client signs in
	 * through the passkey page, where the host serves it.
	 */
	rpOrigins: readonly string[];
	rpName: string;
	/**
	 * Where a browser that opens the server's address as a page is sent
	 * (`CLIENT_URL`, else DEFAULT_CLIENT_URL, where the visitor picks an Apron
	 * app), with the server's address in the fragment (src/index.ts,
	 * rootRedirect). Undefined where `CLIENT_URL` is empty: that page is a 404.
	 */
	clientUrl?: string;
	/**
	 * This server's own host name, which names what it keeps in shared
	 * storage (history chunks under `history/<host>/`, backups as
	 * `backups/<host>-…`): `PUBLIC_ORIGIN`'s host, else `rpId`. Never a
	 * parent domain other servers may share.
	 */
	serverHost: string;
	/**
	 * What the `server` frame shows people about this server (§3.1), as the
	 * deployment sets it: a plain `title` (`SERVER_TITLE`), a short CommonMark
	 * `description` (`SERVER_DESCRIPTION`), and an `avatar` image URL
	 * (`SERVER_AVATAR`), each else none. An empty variable leaves its field
	 * out. An admin's `/server` overrides each (ApronDemoServer.serverMetadata).
	 */
	server: ServerMetadata;
	/** Admit new connections; `ADMISSION=false` refuses them in the entry Worker with 503 before the limiter or object. */
	admission: boolean;
	/** Advertise and relay typing (cap `activity`); `ACTIVITY` overrides the plan's default. */
	activityEnabled: boolean;
	/** Let guests post, react, join and leave rooms, and create threads; `GUEST_POSTING` overrides the plan's default (on with `access` `lobby`, where guests post in the lobby only). Off, guests only read. Always off with `access` `private`, which has no guests. */
	guestPosting: boolean;
	/**
	 * Who may see the server before an admin or mod lets them in (`ACCESS`,
	 * default `public`): `public`, everyone, as guests or accounts;
	 * `lobby`, newcomers (guests, and accounts they make themselves, which
	 * wait) see only the lobby (`lobbyRooms`) until welcomed with
	 * `/welcome`; `private`, nobody but members, who join through invite
	 * links (`/invite-code`, `/invite-token`).
	 */
	access: AccessMode;
	/** The rooms newcomers see (`LOBBY_ROOM`, default `lobby`, names the one there is); used only with `access` `lobby`. */
	lobbyRooms: LobbyRooms;
	/**
	 * User `status` shown to others (§4.5). `PRESENCE` overrides the plan's
	 * default. It needs push, as capability `status` does.
	 */
	presence: boolean;
	/**
	 * Passkeys (`webauthn`, protocol §4.10): in clients on
	 * `AUTH_PASSKEY_RP_ORIGINS`, on the passkey page, and on
	 * `/oauth/authorize`. `AUTH_PASSKEY`, default on. Off, no passkey signs
	 * in or is made, and `external` signs in only with its other ways.
	 */
	passkeys: boolean;
	/**
	 * The passkey page (`/passkey`, protocol §4.10.1): a `webauthn`
	 * begin carries `external` with its URL, so clients that cannot use the RP
	 * ID sign in with a passkey on the server's own origin. Served only on a
	 * host that is the RP ID or under it. `AUTH_PASSKEY_PAGE`, default on;
	 * off with `AUTH_PASSKEY`. `/oauth/authorize` offers a passkey only with it.
	 */
	passkeyPage: boolean;
	/**
	 * Whether the passkey page tells the device to drop a passkey that no
	 * account here has, and no unredeemed code is about to give one
	 * (WebAuthn's signalUnknownCredential), saying the passkey isn't for an
	 * account here. Off, such a login gets the page's usual error, the same
	 * as a known passkey that fails: the distinct answer tells anyone who
	 * posts a made-up assertion whether a credential ID is registered, which
	 * is worth it only for the signal. Only for a server whose storage holds
	 * every passkey of its RP ID: Previews share one RP ID, each with its
	 * own storage, so it stays off there. `AUTH_PASSKEY_SIGNAL_UNKNOWN`, default
	 * off.
	 *
	 * FIXME: keep off until Apple fixes https://bugs.webkit.org/show_bug.cgi?id=302624
	 * and https://bugs.webkit.org/show_bug.cgi?id=322267 (signalUnknownCredential
	 * can delete other accounts' passkeys on iOS/macOS 26). Check again on
	 * 2027-02-16. Turn on only where this server is the sole user of its RP ID.
	 */
	signalUnknownPasskeys: boolean;
	/**
	 * The `external` scheme (protocol §4.12), with this server as its own
	 * authorization server: `/oauth/authorize` signs in with a passkey, and
	 * `/.well-known/oauth-authorization-server` and `/oauth/token` are
	 * served. For clients that implement only `external`, on a host that is
	 * the RP ID or under it. `AUTH_EXTERNAL`, default off; it needs a way to
	 * sign in: the passkey page, `AUTH_SIWE` or `AUTH_BLUESKY`.
	 */
	externalSignIn: boolean;
	/**
	 * Sign-In with Ethereum (EIP-4361) on `/oauth/authorize`, beside the
	 * passkey: a browser wallet signs a message, and its address is the
	 * account's sign-in. `AUTH_SIWE`, default off; needs AUTH_EXTERNAL.
	 */
	siweSignIn: boolean;
	/**
	 * An Ethereum mainnet JSON-RPC endpoint (`AUTH_SIWE_ETH_RPC_URL`, `https`), for a
	 * new account's name from the address's ENS name, and for contract
	 * wallets' signatures (EIP-1271) on chain 1. Unset, neither: wallets with
	 * a key (EOAs) still sign in. Set it as a secret where its URL holds a key.
	 */
	ethRpcUrl?: string;
	/**
	 * A WalletConnect (Reown) project ID (`AUTH_SIWE_WALLETCONNECT_PROJECT_ID`,
	 * 32 hex digits), with which "Continue with Ethereum" also reaches a
	 * wallet on another device or in an app, through WalletConnect's relay:
	 * where the browser has no wallet, and as a choice beside the ones it has.
	 * Unset, browser wallets only. Public: the page sends it to the relay.
	 */
	walletConnectProjectId?: string;
	/**
	 * Sign in with Bluesky, or any AT Protocol account, on `/oauth/authorize`
	 * (AT Protocol OAuth, scope `atproto`): its DID is the account's sign-in.
	 * `AUTH_BLUESKY`, default off; needs AUTH_EXTERNAL, and an `https`
	 * host, as AT Protocol clients do.
	 */
	blueskySignIn: boolean;
	/**
	 * Email sign-in (protocol §4.11, scheme `email`): on where
	 * `AUTH_EMAIL_FROM` is set, which needs the `EMAIL` send_email binding,
	 * `AUTH_EMAIL_SERVER`, and a plan with an email policy.
	 */
	email?: EmailConfig;
	/**
	 * A fixed bearer token that signs in as the admin user
	 * (`APRON_ADMIN_TOKEN`), who can run the admin commands. Set it as a
	 * secret, never in source. Unset, no such token exists.
	 */
	adminToken?: string;
	/**
	 * This server's own address as other servers dial it (`REMOTE_SELF`,
	 * extension `ext:remote`, src/remote/): the `server` of its `/remote`
	 * invites, the address a mirror checks its link is bound to, and the
	 * origin of its webhooks. Unset, the extension is off.
	 */
	remoteSelf?: string;
	/** How long a mirror's connection to an owner stays open with nothing to do (`REMOTE_LINGER_MS`, default 30000). */
	remoteLingerMs: number;
	/**
	 * How many new messages each mirror of this server's rooms may post here
	 * a minute, as all its remote users together, beyond each user's own
	 * limit (`REMOTE_MIRROR_MESSAGES`, default 600; 0 for no such bound).
	 */
	remoteMirrorMessages: number;
	/**
	 * How many remote users each server this server links to, or whose rooms
	 * it mirrors, may have here (`REMOTE_USERS`, default 10000); all servers'
	 * together are at most the accounts cap, a pool apart from the accounts.
	 */
	remoteUsers: number;
	/** How many new remote users each link may make here a minute (`REMOTE_NEW_USERS`, default 60; 0 for no such bound). */
	remoteNewUsers: number;
	/**
	 * Uploads (protocol §4.8.3, cap `embed:upload`), on when the plan has an
	 * upload policy and the deployment sets `MEDIA_ORIGIN`, `PUBLIC_ORIGIN`,
	 * the `UPLOAD_SIGNING_KEY` secret, and the `MEDIA` R2 binding.
	 */
	uploads?: UploadConfig;
	/**
	 * Live text (protocol §4.8.3, caps `embed:terminal` and `embed:append`),
	 * configured when the plan has a live text policy and the deployment sets
	 * `PUBLIC_ORIGIN` and the `UPLOAD_SIGNING_KEY` secret, which signs every
	 * `write_url`. No R2 is needed: the text lives in the Durable Object.
	 */
	liveText?: LiveTextConfig;
	/**
	 * Whether live text is on while configured: the plan's default, or
	 * `LIVE_TEXT`. An admin's `/toggle livetext` overrides it.
	 */
	liveTextEnabled: boolean;
	/**
	 * Whether the attack pause may pause the server (src/burn.ts):
	 * `ATTACK_PAUSE`, on unless `false`. Off, what would pause only alerts the
	 * admins, a pause in force ends, and the budget guard ignores its hold.
	 */
	attackPause: boolean;
	/**
	 * Web Push (protocol §4.9, push kind `webpush`), on when the plan has a
	 * push policy and the deployment sets `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`,
	 * and the `VAPID_PRIVATE_KEY` secret.
	 */
	push?: VapidKeys;
	/**
	 * The push services endpoints may name (`PUSH_HOSTS`, plus
	 * `PUSH_HOSTS_EXTRA`): exact hosts, or
	 * `*.host` for its subdomains; `"*"` allows any public host.
	 */
	pushHosts: readonly string[] | "*";
	/**
	 * How long a message's wake waits before it pushes, in seconds: the
	 * plan's `push.delaySeconds`, or `PUSH_DELAY_SECONDS` (0 pushes at once).
	 */
	pushDelaySeconds: number;
	/**
	 * Days without activity after which a registered account is dormant
	 * (`DORMANT_ACCOUNT_DAYS`): left out of member listings, except in private
	 * rooms, until it signs in again (Store.markDormant, Store.roomMembers). 0, the default,
	 * turns dormancy off. Push registrations last as long (pushExpiryDays).
	 */
	dormantAccountDays: number;
	/**
	 * Days an account may stay dormant before the daily upkeep deletes it
	 * (`DELETE_AFTER_DORMANT_DAYS`; Store.pruneDormantIdentities). 0, the
	 * default, never deletes. Needs `DORMANT_ACCOUNT_DAYS`.
	 */
	deleteAfterDormantDays: number;
	/**
	 * Push kind `webhook` (protocol §4.9.4), on when the deployment sets the
	 * `WEBHOOK_SIGNING_KEY` secret: its `whsk_` Ed25519 keys, current first,
	 * which sign every call (src/webhook.ts). Bots only (SPEC section 4.4).
	 */
	webhook?: { signingKeys: readonly string[] };
	/**
	 * Local development only (`WEBHOOK_DEV_URLS`): URL prefixes on a loopback
	 * host (`localhost`, `127.0.0.1`, `[::1]`), `http` or `https` with any
	 * port, that a webhook `url` may start with in place of a public `https`
	 * URL, so a bot running next to `wrangler dev` can be called. Empty by
	 * default; a prefix on any other host fails the configuration check, so
	 * it never opens a deployment to its own network.
	 */
	webhookDevUrls: readonly string[];
	/**
	 * The hosts whose media a client-built `og` may keep (`OG_MEDIA_HOSTS`,
	 * plus `OG_MEDIA_HOSTS_EXTRA`):
	 * exact hosts, or `*.host` for its subdomains; `"*"` allows any host, and
	 * an empty list keeps no remote media.
	 */
	ogMediaHosts: readonly string[] | "*";
	/**
	 * The overage in dollars the server may run up before the account stop
	 * (`BILL_CAP_DAY`, `BILL_CAP_MONTH`, else the plan's `billCap`); null on
	 * a plan that fails closed at its allowances.
	 */
	billCap: BillCap | null;
}

/** The browsers' own push services, allowed when `PUSH_HOSTS` is unset. */
export const DEFAULT_PUSH_HOSTS: readonly string[] = [
	"fcm.googleapis.com",
	"*.push.services.mozilla.com",
	"web.push.apple.com",
	"*.push.apple.com",
	"*.notify.windows.com",
];

/**
 * Whether a host list (`PUSH_HOSTS`, `OG_MEDIA_HOSTS`) allows `host`
 * (lowercase, no trailing dot): an exact entry, or a `*.host` entry for its
 * subdomains only. Defined with the `og` rules that use it (content/embeds.ts).
 */
export { hostListAllowed } from "./content/embeds.ts";
import { hostListAllowed } from "./content/embeds.ts";

/** The server's access mode (`ACCESS`): see RuntimeConfig.access. */
export type AccessMode = "public" | "lobby" | "private";

/** The lobby room's default `room_id` (`LOBBY_ROOM`). */
export const DEFAULT_LOBBY_ROOM = "lobby";

/**
 * A `LOBBY_ROOM`: 1 to 32 lowercase letters, digits, `_` or `-`, starting
 * with a letter, so it can never be a thread's or created room's (decimal
 * log IDs), `general`, or a private room's (`private_…`).
 */
const LOBBY_ROOM_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * The access mode and lobby room from `ACCESS` and `LOBBY_ROOM`, validated
 * (RuntimeConfig.access). `LOBBY_ROOM` is read only with `ACCESS=lobby`,
 * the one mode that uses it.
 */
function loadAccess(env: EnvLike): { access: AccessMode; lobbyRooms: LobbyRooms } {
	const raw = env.ACCESS === undefined || env.ACCESS === "" ? "public" : String(env.ACCESS).trim().toLowerCase();
	if (raw !== "public" && raw !== "lobby" && raw !== "private") throw new ConfigError("ACCESS must be public, lobby or private");
	if (raw !== "lobby") return { access: raw, lobbyRooms: new LobbyRooms(DEFAULT_LOBBY_ROOM) };
	const lobbyRoom = env.LOBBY_ROOM === undefined || env.LOBBY_ROOM === "" ? DEFAULT_LOBBY_ROOM : String(env.LOBBY_ROOM).trim();
	if (!LOBBY_ROOM_PATTERN.test(lobbyRoom) || lobbyRoom === "general" || lobbyRoom.startsWith("private")) {
		throw new ConfigError("LOBBY_ROOM must be 1 to 32 lowercase letters, digits, _ or -, starting with a letter, and not general or private…");
	}
	return { access: raw, lobbyRooms: new LobbyRooms(lobbyRoom) };
}

/** Whether `PUSH_HOSTS` allows an endpoint host (lowercase, no trailing dot). */
export function pushHostAllowed(hosts: RuntimeConfig["pushHosts"], host: string): boolean {
	return hostListAllowed(hosts, host);
}

/**
 * Media hosts a client-built `og` may point at when `OG_MEDIA_HOSTS` is
 * unset: big platforms' own image CDNs, where whoever posts a link cannot
 * read the access logs (so viewers' fetches tell them nothing) and which do
 * not redirect elsewhere. Not their main sites, and no shared hosting where
 * anyone can run a server.
 */
export const DEFAULT_OG_MEDIA_HOSTS: readonly string[] = [
	// YouTube thumbnails and channel avatars
	"i.ytimg.com",
	"img.youtube.com",
	"yt3.ggpht.com",
	"yt3.googleusercontent.com",
	// Vimeo
	"i.vimeocdn.com",
	// GitHub
	"opengraph.githubassets.com",
	"repository-images.githubusercontent.com",
	"avatars.githubusercontent.com",
	// X/Twitter
	"pbs.twimg.com",
	// Bluesky
	"cdn.bsky.app",
	// Reddit
	"i.redd.it",
	"preview.redd.it",
	"external-preview.redd.it",
	// Wikipedia and Wikimedia Commons
	"upload.wikimedia.org",
	// Imgur
	"i.imgur.com",
	// Twitch
	"static-cdn.jtvnw.net",
	// Substack
	"substackcdn.com",
];

export interface ServerMetadata {
	title?: string;
	description?: string;
	avatar?: string;
}

/** The longest server `description` (`SERVER_DESCRIPTION`, `/server description`), in UTF-8 bytes: a few words, sent in every `server` frame. */
export const MAX_SERVER_DESCRIPTION_BYTES = 500;
/** The longest `SERVER_AVATAR`, in characters: an https URL, or a small `data:` image. */
const MAX_SERVER_AVATAR_CHARS = 8_192;

interface LiveTextConfig {
	/**
	 * The plan's live text policy, with any `LIVE_TEXT_<KEY>` variable
	 * (such as `LIVE_TEXT_MAX_SECONDS`) in place of its value, within the
	 * calibrated bounds (validateLiveTextPolicy).
	 */
	policy: LiveTextPolicy;
	/** This Worker's public origin, where `write_url`s and live `url`s point. */
	publicOrigin: string;
	/** Signs `write_url` tokens (upload-token.ts); at least 32 characters. */
	signingKey: string;
	/**
	 * A page that shows a terminal's live text (`TERMINAL_VIEWER_URL`,
	 * https://terminal.apron.chat/ unless set; empty for none): a browser
	 * that opens a terminal's `url` as a page goes there, with the `url` in
	 * the fragment, which never reaches the viewer's host (protocol §4.8.5).
	 */
	viewerUrl?: string;
}

interface UploadConfig {
	/** Where the bucket serves objects, such as `https://media.apron.chat`. */
	mediaOrigin: string;
	/** This Worker's public origin, where `write_url`s point. */
	publicOrigin: string;
	/** Signs `write_url` tokens (upload-token.ts); at least 32 characters. */
	signingKey: string;
	/**
	 * Whether attachments may be text (src/text.ts): only where every stored
	 * file is served with `X-Content-Type-Options: nosniff`, so that no page
	 * can load an uploaded text as a script. The Worker serves its own media
	 * origin so (MEDIA_ORIGIN equal to PUBLIC_ORIGIN); a bucket's own domain
	 * does only once the `apron_media_nosniff` edge rule is on, which the
	 * deployment states with `MEDIA_NOSNIFF`.
	 */
	textFiles: boolean;
}

/**
 * Why a value cannot be `APRON_ADMIN_TOKEN`, or null when it can: 24 to 256
 * letters, digits, - or _, and not a bot or invite token.
 */
function adminTokenError(token: string): string | null {
	if (!/^[A-Za-z0-9_-]{24,256}$/.test(token)) return "APRON_ADMIN_TOKEN must be 24 to 256 letters, digits, - or _";
	if (["apron_bot_", "apron_invite_", "apron_join_", "apron_device_", "apron_session_", "apron_email_"].some((prefix) => token.startsWith(prefix))) return "APRON_ADMIN_TOKEN must not start with apron_bot_, apron_invite_, apron_join_, apron_device_, apron_session_, or apron_email_";
	return null;
}

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

type EnvLike = {
	BILL_CAP_DAY?: string;
	BILL_CAP_MONTH?: string;
	ALLOWED_ORIGINS?: string;
	CLIENT_URL?: string;
	AUTH_PASSKEY_RP_ID?: string;
	AUTH_PASSKEY_LEGACY_RP_ID?: string;
	AUTH_PASSKEY_RP_ORIGINS?: string;
	AUTH_PASSKEY_RP_NAME?: string;
	SERVER_TITLE?: string;
	SERVER_DESCRIPTION?: string;
	SERVER_AVATAR?: string;
	ADMISSION?: string;
	ACTIVITY?: string;
	GUEST_POSTING?: string;
	ACCESS?: string;
	LOBBY_ROOM?: string;
	PRESENCE?: string;
	AUTH_PASSKEY?: string;
	AUTH_PASSKEY_PAGE?: string;
	AUTH_PASSKEY_SIGNAL_UNKNOWN?: string;
	AUTH_EXTERNAL?: string;
	AUTH_SIWE?: string;
	AUTH_SIWE_ETH_RPC_URL?: string;
	AUTH_SIWE_WALLETCONNECT_PROJECT_ID?: string;
	AUTH_BLUESKY?: string;
	EMAIL?: unknown;
	AUTH_EMAIL_FROM?: string;
	AUTH_EMAIL_SERVER?: string;
	AUTH_EMAIL_LINK_URL?: string;
	LIVE_TEXT?: string;
	TERMINAL_VIEWER_URL?: string;
	ATTACK_PAUSE?: string;
	APRON_ADMIN_TOKEN?: string;
	REMOTE_SELF?: string;
	REMOTE_LINGER_MS?: string;
	REMOTE_MIRROR_MESSAGES?: string;
	REMOTE_USERS?: string;
	REMOTE_NEW_USERS?: string;
	MEDIA_ORIGIN?: string;
	MEDIA_NOSNIFF?: string;
	PUBLIC_ORIGIN?: string;
	UPLOAD_SIGNING_KEY?: string;
	MEDIA?: unknown;
	VAPID_PUBLIC_KEY?: string;
	VAPID_PRIVATE_KEY?: string;
	VAPID_SUBJECT?: string;
	PUSH_HOSTS?: string;
	PUSH_HOSTS_EXTRA?: string;
	PUSH_DELAY_SECONDS?: string;
	DORMANT_ACCOUNT_DAYS?: string;
	DELETE_AFTER_DORMANT_DAYS?: string;
	WEBHOOK_SIGNING_KEY?: string;
	WEBHOOK_DEV_URLS?: string;
	OG_MEDIA_HOSTS?: string;
	OG_MEDIA_HOSTS_EXTRA?: string;
	BACKUP_EVERY?: string;
	BACKUP_KEEP?: string;
	BACKUP_PRIVATE_ROOMS?: string;
	ENVIRONMENT?: string;
	NODE_ENV?: string;
};

/** The local web client and `wrangler dev`, passkey origins in development and the tests. */
const LOCAL_CLIENT_ORIGINS = ["http://localhost:5173", "http://localhost:8787"];

function splitList(value: string | undefined, fallback: readonly string[]): string[] {
	const values = (value ?? fallback.join(","))
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return [...new Set(values)];
}

function validOrigin(origin: string): boolean {
	try {
		const parsed = new URL(origin);
		return origin === parsed.origin &&
			(parsed.protocol === "http:" || parsed.protocol === "https:") &&
			(parsed.protocol === "https:" || parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]") &&
			parsed.username === "" && parsed.password === "" && parsed.pathname === "/" &&
			parsed.search === "" && parsed.hash === "";
	} catch {
		return false;
	}
}

/**
 * This server's host name (RuntimeConfig.serverHost): `PUBLIC_ORIGIN`'s,
 * else `rpId`. A `PUBLIC_ORIGIN` that is not an exact origin is left to
 * uploads and live text, which refuse it where they are configured, as
 * before it named anything else.
 */
function loadServerHost(publicOrigin: string | undefined, rpId: string): string {
	const origin = String(publicOrigin ?? "").trim();
	return origin && validOrigin(origin) ? new URL(origin).hostname : rpId;
}

/** The environment variable spelling of a camelCase limit name. */
function envName(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase();
}

/** Limits where 0 turns the bound off (docs/configuration.md, History retention; idleAccountSeconds, device tokens); every other limit is positive. */
const OPTIONAL_LIMITS: ReadonlySet<string> = new Set<keyof Limits>(["historyHotRecords", "historyMaxAgeSeconds", "historyD1Records", "historyColdRecords", "roomCreationWindowSeconds", "idleAccountSeconds"]);

function limitError(name: string): ConfigError {
	return new ConfigError(`${name} must be a ${OPTIONAL_LIMITS.has(name) ? "non-negative" : "positive"} safe integer`);
}

function validLimitValue(name: string, value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && (value > 0 || (value === 0 && OPTIONAL_LIMITS.has(name)));
}

/**
 * Limits renamed in November 2026, old key to new. A deployment still setting
 * one by its old name (`LIMIT_<OLD>`, or bare as the room metadata limits
 * were) is refused with the new name, rather than its value being ignored.
 */
const RENAMED_LIMITS: Readonly<Record<string, keyof Limits>> = {
	threadLimit: "threads",
	privateRoomLimit: "privateRooms",
	roomMetadataLimit: "roomMetadataBytes",
	roomMetadataMinLimit: "roomMetadataMinBytes",
	roomMetadataTotalLimit: "roomMetadataTotalBytes",
	historyDefaultLimit: "historyPageSize",
	historyMaxLimit: "historyMaxPageSize",
	retentionRecords: "historyHotRecords",
	retentionSeconds: "historyMaxAgeSeconds",
	anonymousPostsPerMinute: "guestPostsPerMinute",
	anonymousPostsPerDay: "guestPostsPerDay",
	anonymousConnectionsPerIp: "guestConnectionsPerIp",
	registeredIdentityCount: "registeredAccounts",
	limiterRecordCap: "limiterRecords",
	cleanupSeconds: "cleanupIntervalSeconds",
	unauthenticatedTimeoutSeconds: "authTimeoutSeconds",
	repeatedPolicyViolations: "policyViolationsBeforeClose",
	roomListMembers: "roomListMembersPerRoom",
};

/**
 * Refuses variables this version no longer reads: a renamed limit or switch
 * by its old name, and a limit set without its `LIMIT_` prefix (bare, or by
 * its camelCase key), which earlier versions also took.
 */
function assertCurrentNames(env: EnvLike): void {
	const values = env as EnvLike & Record<string, unknown>;
	// Empty is unset, as parsePositiveInt reads a limit.
	const set = (name: string) => values[name] !== undefined && values[name] !== "";
	for (const [old, renamed] of Object.entries(RENAMED_LIMITS)) {
		for (const name of [`LIMIT_${envName(old)}`, envName(old), old]) {
			if (set(name)) throw new ConfigError(`${name} was renamed to LIMIT_${envName(renamed)} (docs/configuration.md)`);
		}
	}
	if (set("LIMIT_KEPT_ACTIVE_ACCOUNTS")) throw new ConfigError("LIMIT_KEPT_ACTIVE_ACCOUNTS was removed: idle accounts are no longer deleted, only dormant ones, with DELETE_AFTER_DORMANT_DAYS (docs/configuration.md)");
	if (set("ADMISSION_OFF")) throw new ConfigError("ADMISSION_OFF was renamed to ADMISSION, which is true unless set to false: ADMISSION_OFF=true is now ADMISSION=false");
	for (const key of Object.keys(DEFAULT_LIMITS)) {
		for (const name of [envName(key), key]) {
			if (set(name)) throw new ConfigError(`${name} must be set as LIMIT_${envName(key)}`);
		}
	}
}

function parsePositiveInt(env: EnvLike, name: string, fallback: number): number {
	const values = env as EnvLike & Record<string, unknown>;
	const raw = values[`LIMIT_${envName(name)}`];
	if (raw === undefined || raw === "") return fallback;
	const value = typeof raw === "number" ? raw : Number(raw);
	if (!validLimitValue(name, value)) throw limitError(name);
	return value;
}

function parseSwitch(raw: string | undefined, name: string, fallback: boolean): boolean {
	if (raw === undefined || raw === "") return fallback;
	const value = String(raw).toLowerCase();
	if (value !== "true" && value !== "false") throw new ConfigError(`${name} must be true or false`);
	return value === "true";
}

function validateLimits(limits: Limits): void {
	const fail = (message: string): never => { throw new ConfigError(message); };

	// Parser, serializer, and attachment bounds are coupled.  Keeping these
	// relationships here prevents a lower-level store or a socket handler from
	// receiving a combination that can accept data it cannot carry safely.
	if (limits.maxFrameBytes > budget.MAX_FRAME_BYTES) fail("maxFrameBytes cannot exceed the demo frame policy");
	if (limits.maxTextBytes > budget.MAX_TEXT_BYTES || limits.maxTextBytes > limits.maxFrameBytes || limits.maxTextBytes > limits.maxSnapshotBytes) {
		fail("text payload exceeds the frame or snapshot policy");
	}
	if (limits.maxSnapshotBytes > budget.MAX_SNAPSHOT_BYTES || limits.maxSnapshotBytes > limits.maxFrameBytes) {
		fail("snapshot payload exceeds the frame policy");
	}
	if (limits.maxJsonDepth > budget.MAX_JSON_DEPTH || limits.maxJsonNodes > budget.MAX_JSON_NODES || limits.maxRequestIdBytes > budget.MAX_REQUEST_ID_BYTES) {
		fail("JSON policy exceeds calibrated bounds");
	}
	if (limits.maxRequestIdBytes > limits.maxFrameBytes || limits.maxNameCodePoints > budget.MAX_NAME_CODE_POINTS || limits.maxNameBytes > budget.MAX_NAME_BYTES) {
		fail("metadata policy exceeds calibrated bounds");
	}
	if (limits.maxNameBytes > limits.maxSnapshotBytes || limits.maxEmbeds > budget.MAX_EMBEDS) {
		fail("message metadata cannot fit the snapshot policy");
	}
	if (limits.maxCredentialBytes > budget.MAX_CREDENTIAL_BYTES || limits.maxCredentialBytes > limits.maxFrameBytes || limits.maxChallengeBytes > budget.MAX_CHALLENGE_BYTES || limits.maxChallengeBytes > limits.maxFrameBytes) {
		fail("authentication payload exceeds the frame policy");
	}

	if (limits.historyMaxPageSize > budget.MAX_HISTORY_LIMIT || limits.historyPageSize > limits.historyMaxPageSize) {
		fail("history default exceeds the bounded history maximum");
	}
	if (limits.historyMaxResponseBytes > budget.MAX_HISTORY_RESPONSE_BYTES || limits.maxSnapshotBytes + 1024 > limits.historyMaxResponseBytes) {
		fail("history response cap cannot contain one snapshot");
	}
	if (limits.guestHistoryDepth > budget.MAX_GUEST_HISTORY_DEPTH) {
		fail("guest history depth exceeds the calibrated read bound");
	}
	if (limits.concurrentHistoryPerConnection > budget.MAX_CONCURRENT_HISTORY) {
		fail("concurrent history is limited to one request per connection");
	}
	if (limits.historyBurstPerUser > limits.historyBurstPerIp || limits.historyRequestsPerUserMinute > limits.historyRequestsPerIpMinute ||
			limits.historyRequestsPerUserDay > limits.historyRequestsPerIpDay || limits.historyRequestsPerIpDay > limits.historyRequestsPerDay) {
		fail("a user's history allowance cannot exceed its IP's, nor an IP's the server's");
	}

	if (limits.pendingFramesPerConnection > budget.MAX_PENDING_FRAMES || limits.pendingBytesPerConnection > budget.MAX_PENDING_BYTES) {
		fail("socket pending-work policy exceeds calibrated bounds");
	}
	// The byte budget must hold at least two maximum-size frames. Past that the
	// two bounds work together: small frames pipeline up to the frame count,
	// large ones up to the bytes, whichever is reached first.
	if (limits.pendingBytesPerConnection < 2 * limits.maxFrameBytes) {
		fail("pending socket budget cannot hold its configured frames");
	}
	// Every connection's `auth` is an attempt: an address must be able to sign in all it may hold.
	if (limits.authAttemptsPerIpMinute < limits.connectionsPerIp) {
		fail("authAttemptsPerIpMinute must allow every connection an address may hold to sign in");
	}
	if (limits.openConnections > budget.MAX_OPEN_CONNECTIONS || limits.openConnections * limits.pendingBytesPerConnection > budget.MAX_SOCKET_QUEUE_ALLOCATION) {
		fail("socket queues exceed the demo memory allocation");
	}

	if (limits.idleAccountSeconds !== 0 && limits.idleAccountSeconds < 86_400) fail("idleAccountSeconds must be 0 (never) or at least a day");
	if (limits.registeredAccounts > budget.MAX_REGISTERED_IDENTITIES || limits.limiterRecords > budget.MAX_LIMITER_RECORDS) {
		fail("identity or limiter records exceed the calibrated bound");
	}
	if (limits.guestConnectionsPerIp > limits.connectionsPerIp || limits.connectionsPerIp > limits.openConnections || limits.registeredConnectionsPerUser > limits.openConnections) {
		fail("connection limits exceed their enclosing scope");
	}
	if (limits.connectionAdmissionsPerIpMinute > limits.connectionAdmissionsPerDay) {
		fail("connection admission minute limit exceeds its daily limit");
	}

	if (limits.framesPerConnectionMinute > budget.MAX_CONNECTION_FRAME_RATE || limits.framesPerConnectionMinute > limits.framesPerIpMinute || limits.framesPerIpMinute > limits.processedFramesPerDay || limits.processedFramesPerDay > budget.MAX_PROCESSED_FRAMES || limits.policyViolationsBeforeClose > limits.framesPerConnectionMinute) {
		fail("connection attachment counters exceed bounded policy");
	}
	if (limits.framesPerIpMinute > limits.globalFramesPerMinute || limits.globalFramesPerMinute > budget.MAX_GLOBAL_FRAMES_PER_MINUTE || limits.globalFramesPerMinute > limits.processedFramesPerDay) {
		fail("the server-wide frame minute limit must hold one IP's allowance and fit the daily frame budget");
	}
	if (limits.activityBroadcastsPerUserMinute > budget.MAX_TYPE_THROTTLE_PER_MINUTE || limits.roomListRequestsPerUserMinute > budget.MAX_TYPE_THROTTLE_PER_MINUTE) {
		fail("per-type throttles exceed their attachment bound");
	}
	if (limits.frameLease > budget.MAX_FRAME_LEASE || limits.frameLease > limits.framesPerConnectionMinute || limits.frameLease * limits.guestConnectionsPerIp > limits.framesPerIpMinute) {
		fail("frame blocks exceed the per-connection or per-IP frame policy");
	}
	if (limits.roomListMembersPerRoom > budget.MAX_ROOM_LIST_MEMBERS) {
		fail("room_list members exceed the calibrated bound");
	}
	if (limits.presenceAlarmSeconds > MAX_STATUS_DELAY_SECONDS || limits.guestPresenceAlarmSeconds > MAX_STATUS_DELAY_SECONDS ||
		limits.guestPresenceAlarmSeconds % limits.presenceAlarmSeconds !== 0) {
		fail("presence alarm rounding must be at most a minute, the guests' a multiple of the users'");
	}
	if (limits.statusCoalesceSeconds > MAX_STATUS_DELAY_SECONDS || limits.offlineGraceSeconds > MAX_STATUS_DELAY_SECONDS) {
		fail(`status changes may wait at most ${MAX_STATUS_DELAY_SECONDS} seconds`);
	}
	if (limits.guestNumberBlock > budget.MAX_GUEST_NUMBER_BLOCK) {
		fail("guest number blocks exceed the calibrated bound");
	}
	if (limits.pingTimeoutSeconds < 2 * limits.pingSeconds) {
		fail("the ping timeout must outlast a missed ping");
	}
	if (limits.unpingedTimeoutSeconds < limits.pingTimeoutSeconds) {
		fail("the timeout for connections that never pinged must outlast the ping timeout");
	}
	if (limits.globalPostsPerMinute > budget.MAX_GLOBAL_POSTS_PER_MINUTE || limits.globalPostsPerDay > budget.MAX_GLOBAL_POSTS_PER_DAY || limits.globalPostsPerMinute > limits.globalPostsPerDay) {
		fail("global posting policy exceeds the demo ceiling");
	}
	if (limits.guestPostsPerMinute > limits.guestPostsPerDay || limits.registeredPostsPerMinute > limits.registeredPostsPerDay || limits.ipPostsPerMinute > limits.ipPostsPerDay || limits.trustedPostsPerMinute > limits.trustedPostsPerDay) {
		fail("posting minute limit exceeds its daily limit");
	}
	if (limits.trustedPostsPerMinute < limits.registeredPostsPerMinute || limits.trustedPostsPerDay < limits.registeredPostsPerDay) {
		fail("trusted posting limits must be at least the registered ones");
	}
	if (limits.registrationsPerIpDay > limits.registrationsPerDay || limits.registrationsPerDay > budget.MAX_REGISTRATIONS_PER_DAY) {
		fail("registration policy exceeds the demo ceiling");
	}

	if (limits.databaseResumeLowWaterBytes >= limits.databaseHighWaterBytes || limits.databaseHighWaterBytes >= limits.databaseHardTargetBytes) {
		fail("database watermarks must be low < high < hard target");
	}
	if (limits.databaseHighWaterBytes > budget.MAX_DATABASE_HIGH_WATER_BYTES || limits.databaseHardTargetBytes > budget.MAX_DATABASE_HARD_TARGET_BYTES) {
		fail("resource ceilings exceed the demo allocation");
	}
	if (limits.historyHotRecords === 0 && limits.historyMaxAgeSeconds === 0) fail("historyHotRecords or historyMaxAgeSeconds must be set");
	if (limits.historyHotRecords > budget.MAX_RETENTION_RECORDS) fail("historyHotRecords exceeds the calibrated bound");
	if (limits.historyD1Records > budget.MAX_HISTORY_D1_RECORDS) fail("historyD1Records exceeds the calibrated bound");
	if (limits.cleanupThresholdPercent > 100) fail("cleanupThresholdPercent is a share of the limits, at most 100");
	if (limits.historyMaxAgeSeconds > 0 && limits.historyMaxAgeSeconds < limits.cleanupIntervalSeconds) fail("historyMaxAgeSeconds must be at least one cleanup interval");
	// Cleanup at the storage watermark moves what is past the count down: the
	// records it keeps, even every one a largest snapshot (twice that, for
	// their indexes and state rows), must fit under the watermark that
	// resumes posting, or a flood could hold posting off with records the
	// count keeps.
	if (limits.historyHotRecords > 0 && limits.historyHotRecords * limits.maxSnapshotBytes * 2 > limits.databaseResumeLowWaterBytes) {
		fail("historyHotRecords of the largest snapshots must fit under databaseResumeLowWaterBytes");
	}
	if (!Number.isSafeInteger(limits.sessionTtlSeconds) || limits.sessionTtlSeconds <= 0 || limits.sessionTtlSeconds > 30 * 24 * 60 * 60) {
		fail("session lifetime must be between one second and thirty days");
	}
	if (limits.cleanupBatch > budget.MAX_CLEANUP_BATCH || limits.roomMetadataBytes > budget.MAX_ROOM_METADATA_LIMIT) {
		fail("metadata or cleanup exceeds calibrated bounds");
	}
	// A room_set carries the fields in one frame, with its envelope.
	if (limits.roomMetadataBytes + 1024 > limits.maxFrameBytes) fail("roomMetadataBytes must fit one frame");
	if (limits.roomMetadataMinBytes > limits.roomMetadataBytes) fail("roomMetadataMinBytes cannot exceed roomMetadataBytes");
	// One room filled to its limit fits the total.
	if (limits.roomMetadataTotalBytes > budget.MAX_ROOM_METADATA_TOTAL_LIMIT || limits.roomMetadataTotalBytes < limits.roomMetadataBytes - limits.roomMetadataMinBytes) {
		fail("roomMetadataTotalBytes must be between roomMetadataBytes less roomMetadataMinBytes and the calibrated ceiling");
	}
	// The thread limit has no fixed ceiling: the listing it sizes must fit (budget.ts).
	if (budget.roomListingWorstBytes(limits) > budget.MAX_ROOM_LISTING_BYTES) {
		fail("threads (the thread limit) is too large for a room listing with these room metadata limits; lower it, roomMetadataMinBytes or roomMetadataTotalBytes");
	}
	if (!Number.isSafeInteger(limits.threadsPerUser) || limits.threadsPerUser < 1 || limits.threadsPerUser > limits.threads) {
		fail("threadsPerUser must be between 1 and the thread limit (threads)");
	}
	if (!Number.isSafeInteger(limits.privateRooms) || limits.privateRooms < 1 || limits.privateRooms > budget.MAX_PRIVATE_ROOM_LIMIT) {
		fail("privateRooms must be between 1 and the calibrated private room ceiling");
	}
	if (!Number.isSafeInteger(limits.privateMembershipsPerUser) || limits.privateMembershipsPerUser < 1 || limits.privateMembershipsPerUser > budget.MAX_PRIVATE_MEMBERSHIPS_PER_USER) {
		fail("privateMembershipsPerUser must be between 1 and the calibrated per-user ceiling");
	}
	if (!Number.isSafeInteger(limits.privateRoomsPerUser) || limits.privateRoomsPerUser < 1 || limits.privateRoomsPerUser > limits.privateMembershipsPerUser) {
		fail("privateRoomsPerUser must be between 1 and privateMembershipsPerUser");
	}
	if (limits.reactionUsersPerMessage > budget.MAX_REACTION_USERS_PER_MESSAGE || limits.reactionEmojisPerUser > budget.MAX_REACTION_EMOJIS_PER_USER) {
		fail("reaction policy exceeds calibrated bounds");
	}
	// A moved message carries every reaction set in one logged record, which
	// must still fit one history response (escaped emoji and names included).
	if (limits.reactionUsersPerMessage * (2 * budget.MAX_EMOJI_BYTES * limits.reactionEmojisPerUser + 2 * limits.maxNameBytes + 256) + 1024 > limits.historyMaxResponseBytes) {
		fail("a moved message's reaction record cannot fit one history response");
	}
	if (limits.sqlWritesPerDay > budget.MAX_SQL_WRITES || limits.sqlReadsPerDay > budget.MAX_SQL_READS) {
		fail("SQL ceilings exceed the demo allocation");
	}
	if (limits.maintenanceReadsPerDay < budget.BOOTSTRAP_ROW_RESERVATION + budget.MAINTENANCE_CONTROL_RESERVE || limits.maintenanceWritesPerDay < budget.BOOTSTRAP_ROW_RESERVATION + budget.MAINTENANCE_CONTROL_RESERVE) {
		fail("maintenance budgets must cover bootstrap and the control reserve");
	}
	if (limits.foregroundReadsPerDay + limits.maintenanceReadsPerDay > limits.sqlReadsPerDay || limits.foregroundWritesPerDay + limits.maintenanceWritesPerDay > limits.sqlWritesPerDay) {
		fail("foreground and maintenance budgets exceed SQL daily ceilings");
	}
}

/**
 * Parsed configurations by environment object, so an isolate parses its
 * deployment once: the parse checks every variable and signs and verifies
 * with the VAPID keys, most of the CPU of a request the Worker answers
 * without the object (a refusal, a probe, a bad write_url). Keyed by the
 * object's identity, so another object parses again, and overrides, which
 * tests pass, never cache. A parse that throws caches nothing.
 */
const parsedConfigs = new WeakMap<object, RuntimeConfig>();

/** Load and validate immutable deployment policy before accepting a socket. */
/** Sign-in variables that moved under `AUTH_`, so that the old names are refused rather than ignored. */
const RENAMED_VARIABLES: ReadonlyArray<readonly [string, string]> = [
	["EXTERNAL_SIGN_IN", "AUTH_EXTERNAL"],
	["SIWE_SIGN_IN", "AUTH_SIWE"],
	["ETH_RPC_URL", "AUTH_SIWE_ETH_RPC_URL"],
	["BLUESKY_SIGN_IN", "AUTH_BLUESKY"],
	["PASSKEY_PAGE", "AUTH_PASSKEY_PAGE"],
	["RP_ID", "AUTH_PASSKEY_RP_ID"],
	["LEGACY_RP_ID", "AUTH_PASSKEY_LEGACY_RP_ID"],
	["RP_ORIGINS", "AUTH_PASSKEY_RP_ORIGINS"],
	["RP_NAME", "AUTH_PASSKEY_RP_NAME"],
	["SIGNAL_UNKNOWN_PASSKEYS", "AUTH_PASSKEY_SIGNAL_UNKNOWN"],
];

export function loadConfig(env: EnvLike, overrides: Partial<Limits> = {}): RuntimeConfig {
	if (Object.keys(overrides).length || typeof env !== "object" || env === null) return buildConfig(env, overrides);
	const cached = parsedConfigs.get(env);
	if (cached) return cached;
	const config = buildConfig(env, overrides);
	parsedConfigs.set(env, config);
	return config;
}

function buildConfig(env: EnvLike, overrides: Partial<Limits>): RuntimeConfig {
	assertCurrentNames(env);
	const limits = { ...DEFAULT_LIMITS } as Limits;
	for (const key of Object.keys(limits) as (keyof Limits)[]) {
		limits[key] = parsePositiveInt(env, key, limits[key]);
	}
	// A variable under its old name would silently leave the default in force.
	for (const [name, renamed] of RENAMED_VARIABLES) {
		if (Object.hasOwn(env, name)) throw new ConfigError(`${name} is now ${renamed} (docs/configuration.md)`);
	}
	// A misspelled override would silently leave the default in force.
	const limitNames = new Set(Object.keys(limits).map((key) => `LIMIT_${envName(key)}`));
	for (const name of Object.keys(env)) {
		if (name.startsWith("LIMIT_") && !limitNames.has(name)) throw new ConfigError(`${name} is not a limit (docs/configuration.md)`);
	}
	Object.assign(limits, overrides);
	for (const [key, value] of Object.entries(limits)) {
		if (!validLimitValue(key, value)) throw limitError(key);
	}
	validateLimits(limits);

	const passkeys = parseSwitch(env.AUTH_PASSKEY, "AUTH_PASSKEY", true);
	// Any web client connects unless the deployment lists its own: nothing
	// authenticates by cookie, and quotas count addresses, not origins.
	const allowedOrigins = splitList(env.ALLOWED_ORIGINS, ["*"]);
	const allowAnyOrigin = allowedOrigins.length === 1 && allowedOrigins[0] === "*";
	if (!allowAnyOrigin && (allowedOrigins.length === 0 || allowedOrigins.some((origin) => !validOrigin(origin)))) {
		throw new ConfigError("ALLOWED_ORIGINS must contain exact HTTP(S) origins or a standalone *");
	}
	// Passkeys in the client only on origins the deployment names: by default
	// its ALLOWED_ORIGINS list, the local clients in development, else none,
	// and every client signs in through the passkey page. Without passkeys,
	// no client runs a ceremony.
	const developmentDefaults = String(env.ENVIRONMENT ?? "").toLowerCase() === "development" || String(env.NODE_ENV ?? "").toLowerCase() === "test";
	const rpDefault = !allowAnyOrigin ? allowedOrigins : developmentDefaults ? LOCAL_CLIENT_ORIGINS : [];
	const rpOrigins = passkeys ? splitList(env.AUTH_PASSKEY_RP_ORIGINS, rpDefault) : [];
	// URL parsing takes `*` as a host character, so a would-be wildcard such
	// as https://*.example.com is refused here rather than matching nothing.
	if (rpOrigins.some((origin) => !validOrigin(origin) || origin.includes("*"))) {
		throw new ConfigError("AUTH_PASSKEY_RP_ORIGINS must contain exact HTTP(S) origins");
	}
	if (!allowAnyOrigin && rpOrigins.some((origin) => !allowedOrigins.includes(origin))) throw new ConfigError("AUTH_PASSKEY_RP_ORIGINS must be a subset of ALLOWED_ORIGINS");
	const rpId = (env.AUTH_PASSKEY_RP_ID === undefined ? "localhost" : String(env.AUTH_PASSKEY_RP_ID)).trim().toLowerCase();
	if (!rpId || rpId.includes("://") || rpId.includes("/") || rpId.includes(" ")) throw new ConfigError("AUTH_PASSKEY_RP_ID must be a host name");
	// An origin outside AUTH_PASSKEY_RP_ID is a WebAuthn related origin: browsers allow it
	// where https://<AUTH_PASSKEY_RP_ID>/.well-known/webauthn lists it, which the Worker
	// answers when it serves AUTH_PASSKEY_RP_ID's host (handleRelatedOrigins).
	const admission = parseSwitch(env.ADMISSION, "ADMISSION", true);
	const activityEnabled = parseSwitch(env.ACTIVITY, "ACTIVITY", DEFAULT_FEATURES.activity);
	const { access, lobbyRooms } = loadAccess(env);
	// In a lobby guests post there unless GUEST_POSTING says not; a private
	// server has no guests, so it means nothing there.
	const guestPosting = access !== "private" && parseSwitch(env.GUEST_POSTING, "GUEST_POSTING", access === "lobby" || DEFAULT_FEATURES.guestPosting);
	const presence = parseSwitch(env.PRESENCE, "PRESENCE", DEFAULT_FEATURES.presence);
	const passkeyPageSwitch = parseSwitch(env.AUTH_PASSKEY_PAGE, "AUTH_PASSKEY_PAGE", passkeys);
	if (passkeyPageSwitch && !passkeys) throw new ConfigError("AUTH_PASSKEY_PAGE needs AUTH_PASSKEY");
	const passkeyPage = passkeys && passkeyPageSwitch;
	// Passkeys need somewhere to run: in clients on AUTH_PASSKEY_RP_ORIGINS, or on
	// the passkey page under a real RP ID, else they would be on and never offered.
	if (passkeys && !passkeyPage && rpOrigins.length === 0) throw new ConfigError("AUTH_PASSKEY needs AUTH_PASSKEY_RP_ORIGINS or AUTH_PASSKEY_PAGE, or set AUTH_PASSKEY to false");
	if (passkeys && !developmentDefaults && env.AUTH_PASSKEY_RP_ID === undefined) throw new ConfigError("AUTH_PASSKEY_RP_ID must be set outside development, to the server's host, or set AUTH_PASSKEY to false");
	const signalUnknownPasskeys = parseSwitch(env.AUTH_PASSKEY_SIGNAL_UNKNOWN, "AUTH_PASSKEY_SIGNAL_UNKNOWN", false);
	const externalSignIn = parseSwitch(env.AUTH_EXTERNAL, "AUTH_EXTERNAL", false);
	const siweSignIn = parseSwitch(env.AUTH_SIWE, "AUTH_SIWE", false);
	if (siweSignIn && !externalSignIn) throw new ConfigError("AUTH_SIWE needs AUTH_EXTERNAL, whose page offers it");
	const blueskySignIn = parseSwitch(env.AUTH_BLUESKY, "AUTH_BLUESKY", false);
	if (blueskySignIn && !externalSignIn) throw new ConfigError("AUTH_BLUESKY needs AUTH_EXTERNAL, whose page offers it");
	if (externalSignIn && !passkeyPage && !siweSignIn && !blueskySignIn) throw new ConfigError("AUTH_EXTERNAL needs a way to sign in on its page: AUTH_PASSKEY_PAGE, AUTH_SIWE or AUTH_BLUESKY");
	const ethRpcUrl = env.AUTH_SIWE_ETH_RPC_URL === undefined || env.AUTH_SIWE_ETH_RPC_URL === "" ? undefined : String(env.AUTH_SIWE_ETH_RPC_URL);
	if (ethRpcUrl !== undefined && !/^https:\/\/[^\s/]+(\/\S*)?$/.test(ethRpcUrl)) throw new ConfigError("AUTH_SIWE_ETH_RPC_URL must be an https URL");
	const walletConnectProjectId = env.AUTH_SIWE_WALLETCONNECT_PROJECT_ID === undefined || env.AUTH_SIWE_WALLETCONNECT_PROJECT_ID === "" ? undefined : String(env.AUTH_SIWE_WALLETCONNECT_PROJECT_ID);
	if (walletConnectProjectId !== undefined && !/^[0-9a-f]{32}$/.test(walletConnectProjectId)) throw new ConfigError("AUTH_SIWE_WALLETCONNECT_PROJECT_ID must be a WalletConnect project ID: 32 lowercase hex digits");
	const email = loadEmail(env);
	const { legacyRpId, error: legacyRpIdError } = loadLegacyRpId(env.AUTH_PASSKEY_LEGACY_RP_ID, rpId, passkeyPage);
	if (legacyRpIdError) throw new ConfigError(legacyRpIdError);
	const serverHost = loadServerHost(env.PUBLIC_ORIGIN, rpId);
	const clientUrl = loadClientUrl(env.CLIENT_URL);
	const adminToken = env.APRON_ADMIN_TOKEN === undefined || env.APRON_ADMIN_TOKEN === "" ? undefined : String(env.APRON_ADMIN_TOKEN);
	const adminTokenProblem = adminToken === undefined ? null : adminTokenError(adminToken);
	if (adminTokenProblem) throw new ConfigError(adminTokenProblem);
	const remoteSelf = env.REMOTE_SELF === undefined || env.REMOTE_SELF === "" ? undefined : normalizeServerAddress(String(env.REMOTE_SELF));
	if (env.REMOTE_SELF !== undefined && env.REMOTE_SELF !== "" && remoteSelf === undefined) throw new ConfigError("REMOTE_SELF must be a ws:// or wss:// address, such as wss://chat.example/ws");
	const remoteLingerMs = env.REMOTE_LINGER_MS === undefined || env.REMOTE_LINGER_MS === "" ? 30_000 : Number(env.REMOTE_LINGER_MS);
	if (!Number.isSafeInteger(remoteLingerMs) || remoteLingerMs < 0 || remoteLingerMs > 600_000) throw new ConfigError("REMOTE_LINGER_MS must be 0 to 600000");
	const remoteMirrorMessages = env.REMOTE_MIRROR_MESSAGES === undefined || env.REMOTE_MIRROR_MESSAGES === "" ? 600 : Number(env.REMOTE_MIRROR_MESSAGES);
	if (!Number.isSafeInteger(remoteMirrorMessages) || remoteMirrorMessages < 0 || remoteMirrorMessages > 1_000_000) throw new ConfigError("REMOTE_MIRROR_MESSAGES must be 0 to 1000000");
	const remoteUsers = env.REMOTE_USERS === undefined || env.REMOTE_USERS === "" ? 10_000 : Number(env.REMOTE_USERS);
	if (!Number.isSafeInteger(remoteUsers) || remoteUsers < 0 || remoteUsers > 1_000_000) throw new ConfigError("REMOTE_USERS must be 0 to 1000000");
	const remoteNewUsers = env.REMOTE_NEW_USERS === undefined || env.REMOTE_NEW_USERS === "" ? 60 : Number(env.REMOTE_NEW_USERS);
	if (!Number.isSafeInteger(remoteNewUsers) || remoteNewUsers < 0 || remoteNewUsers > 1_000_000) throw new ConfigError("REMOTE_NEW_USERS must be 0 to 1000000");
	const uploads = loadUploads(env);
	const liveText = loadLiveText(env, limits);
	const liveTextEnabled = parseSwitch(env.LIVE_TEXT, "LIVE_TEXT", DEFAULT_FEATURES.liveText);
	const attackPause = parseSwitch(env.ATTACK_PAUSE, "ATTACK_PAUSE", true);
	if (PUSH_POLICY) validatePushPolicy(PUSH_POLICY);
	const push = loadPush(env);
	const pushHosts = withExtraHosts(loadPushHosts(env.PUSH_HOSTS), env.PUSH_HOSTS_EXTRA, "PUSH_HOSTS_EXTRA");
	const pushDelaySeconds = loadPushDelay(env.PUSH_DELAY_SECONDS);
	const dormantAccountDays = loadDays(env.DORMANT_ACCOUNT_DAYS, "DORMANT_ACCOUNT_DAYS");
	const deleteAfterDormantDays = loadDays(env.DELETE_AFTER_DORMANT_DAYS, "DELETE_AFTER_DORMANT_DAYS");
	if (deleteAfterDormantDays > 0 && dormantAccountDays === 0) throw new ConfigError("DELETE_AFTER_DORMANT_DAYS needs DORMANT_ACCOUNT_DAYS: only dormant accounts are deleted");
	const webhook = loadWebhook(env.WEBHOOK_SIGNING_KEY);
	const webhookDevUrls = loadWebhookDevUrls(env.WEBHOOK_DEV_URLS);
	const ogMediaHosts = withExtraHosts(loadOgMediaHosts(env.OG_MEDIA_HOSTS), env.OG_MEDIA_HOSTS_EXTRA, "OG_MEDIA_HOSTS_EXTRA");
	const rpName = String(env.AUTH_PASSKEY_RP_NAME ?? "Apron Demo");
	if (!rpName.trim() || [...rpName].length > limits.maxNameCodePoints || new TextEncoder().encode(rpName).byteLength > limits.maxNameBytes) {
		throw new ConfigError("AUTH_PASSKEY_RP_NAME exceeds the configured display-name policy");
	}
	const server = loadServerMetadata(env, limits);
	const backups = loadBackups(env);
	let cap: BillCap | null;
	try {
		cap = billCap({ BILL_CAP_DAY: env.BILL_CAP_DAY === undefined ? undefined : String(env.BILL_CAP_DAY), BILL_CAP_MONTH: env.BILL_CAP_MONTH === undefined ? undefined : String(env.BILL_CAP_MONTH) });
	} catch (error) {
		throw new ConfigError((error as Error).message);
	}
	return {
		limits,
		backups,
		allowedOrigins,
		rpId,
		...(legacyRpId ? { legacyRpId } : {}),
		rpOrigins,
		rpName,
		...(clientUrl ? { clientUrl } : {}),
		serverHost,
		server,
		admission,
		activityEnabled,
		guestPosting,
		access,
		lobbyRooms,
		presence,
		passkeys,
		passkeyPage,
		signalUnknownPasskeys,
		externalSignIn,
		siweSignIn,
		...(ethRpcUrl !== undefined ? { ethRpcUrl } : {}),
		...(walletConnectProjectId !== undefined ? { walletConnectProjectId } : {}),
		blueskySignIn,
		...(email ? { email } : {}),
		...(adminToken !== undefined ? { adminToken } : {}),
		...(remoteSelf !== undefined ? { remoteSelf } : {}),
		remoteLingerMs,
		remoteMirrorMessages,
		remoteUsers,
		remoteNewUsers,
		...(uploads ? { uploads } : {}),
		...(liveText ? { liveText } : {}),
		liveTextEnabled,
		...(push ? { push } : {}),
		pushHosts,
		pushDelaySeconds,
		dormantAccountDays,
		deleteAfterDormantDays,
		...(webhook ? { webhook } : {}),
		webhookDevUrls,
		ogMediaHosts,
		billCap: cap,
		attackPause,
	};
}

/**
 * Whether a server `title` (§3.1), trimmed, is a plain name within the
 * display-name policy: one line, at most `maxNameCodePoints` code points and
 * `maxNameBytes` bytes. `SERVER_TITLE` and `/server title` both follow it.
 */
export function validServerTitle(title: string, limits: Limits): boolean {
	// eslint-disable-next-line no-control-regex
	return !/[\u0000-\u001f\u007f]/.test(title) && [...title].length <= limits.maxNameCodePoints && new TextEncoder().encode(title).byteLength <= limits.maxNameBytes;
}

/**
 * Whether a server `description` (§3.1), trimmed, is short CommonMark: text
 * whose only control character is a line feed, at most
 * MAX_SERVER_DESCRIPTION_BYTES. `SERVER_DESCRIPTION` and `/server
 * description` both follow it.
 */
export function validServerDescription(description: string): boolean {
	// eslint-disable-next-line no-control-regex
	return !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(description) && new TextEncoder().encode(description).byteLength <= MAX_SERVER_DESCRIPTION_BYTES;
}

/**
 * `SERVER_TITLE`, `SERVER_DESCRIPTION` and `SERVER_AVATAR` (§3.1): unset or
 * empty, the field is left out (`AUTH_PASSKEY_RP_NAME` names the server only to WebAuthn).
 * The title is a plain name within the display-name policy, the description
 * short CommonMark, and the avatar an `https:` URL or a
 * `data:image/{png,jpeg,gif,webp};base64,` URL (§4.8.7).
 */
function loadServerMetadata(env: EnvLike, limits: Limits): ServerMetadata {
	const title = (env.SERVER_TITLE ?? "").trim();
	const description = (env.SERVER_DESCRIPTION ?? "").trim();
	const avatar = (env.SERVER_AVATAR ?? "").trim();
	if (!validServerTitle(title, limits)) throw new ConfigError("SERVER_TITLE must be a plain name within the display-name policy");
	if (!validServerDescription(description)) throw new ConfigError(`SERVER_DESCRIPTION must be at most ${MAX_SERVER_DESCRIPTION_BYTES} bytes of text`);
	if (avatar && (avatar.length > MAX_SERVER_AVATAR_CHARS || !(validHttpsUrl(avatar) || /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(avatar)))) {
		throw new ConfigError("SERVER_AVATAR must be an https: URL or a small data:image/{png,jpeg,gif,webp};base64, URL");
	}
	return { ...(title ? { title } : {}), ...(description ? { description } : {}), ...(avatar ? { avatar } : {}) };
}

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3_600, d: 86_400 };

/** The backup vars (RuntimeConfig.backups), validated: a typo fails the deploy's check, not the first backup. */
function loadBackups(env: EnvLike): BackupSettings {
	const every = String(env.BACKUP_EVERY ?? "").trim();
	const match = /^(\d+)([smhd])$/i.exec(every);
	const everySeconds = match ? Number(match[1]) * DURATION_UNITS[match[2].toLowerCase()] : undefined;
	if (every && (everySeconds === undefined || everySeconds <= 0 || !Number.isSafeInteger(everySeconds))) {
		throw new ConfigError('BACKUP_EVERY must be a duration such as "1d" or "6h", or empty for backups on demand only');
	}
	const keepText = String(env.BACKUP_KEEP ?? "").trim();
	const keep = keepText === "" ? 14 : Number(keepText);
	if (!Number.isSafeInteger(keep) || keep < 1 || keep > 1_000) throw new ConfigError("BACKUP_KEEP must be a whole number from 1 to 1000");
	return {
		...(everySeconds !== undefined ? { everySeconds } : {}),
		keep,
		privateRooms: parseSwitch(env.BACKUP_PRIVATE_ROOMS, "BACKUP_PRIVATE_ROOMS", true),
	};
}

/** Upload settings, when the plan and the deployment both provide them; malformed ones fail the configuration check. */
function loadUploads(env: EnvLike): UploadConfig | undefined {
	const mediaOrigin = env.MEDIA_ORIGIN?.trim() ?? "";
	const publicOrigin = env.PUBLIC_ORIGIN?.trim() ?? "";
	const signingKey = env.UPLOAD_SIGNING_KEY ?? "";
	if (!UPLOAD_POLICY || !env.MEDIA || !mediaOrigin || !publicOrigin || !signingKey) return undefined;
	if (!validOrigin(mediaOrigin)) throw new ConfigError("MEDIA_ORIGIN must be an exact HTTP(S) origin");
	if (!validOrigin(publicOrigin)) throw new ConfigError("PUBLIC_ORIGIN must be an exact HTTP(S) origin");
	if (signingKey.length < 32) throw new ConfigError("UPLOAD_SIGNING_KEY must be at least 32 characters");
	// Parsed even where it isn't needed, so a malformed value fails the configuration check.
	const nosniff = parseSwitch(env.MEDIA_NOSNIFF, "MEDIA_NOSNIFF", false);
	const textFiles = mediaOrigin === publicOrigin || nosniff;
	return { mediaOrigin, publicOrigin, signingKey, textFiles };
}

/** Email sign-in settings (RuntimeConfig.email). */
export interface EmailConfig {
	/** The plan's email policy, with any `AUTH_EMAIL_<KEY>` variable in place of its value. */
	policy: EmailPolicy;
	/** The address emails come from (`AUTH_EMAIL_FROM`), on a domain onboarded to Email Sending. */
	from: string;
	/**
	 * The page sign-in links open (`AUTH_EMAIL_LINK_URL`, else
	 * https://link.apron.chat/, the protocol's universal link, which opens in
	 * whichever Apron client the user has), with the token, `state` and
	 * server in its fragment (§4.11.2).
	 */
	linkUrl: string;
	/**
	 * The server's address that emails and links name (`AUTH_EMAIL_SERVER`,
	 * as clients connect to it): from configuration, never from a request
	 * (§4.11.2), whose path would let whoever proposes write in the email.
	 */
	server: string;
}

/** The `AUTH_EMAIL_` variables that are not policy values. */
const EMAIL_SETTINGS: ReadonlySet<string> = new Set(["AUTH_EMAIL_FROM", "AUTH_EMAIL_SERVER", "AUTH_EMAIL_LINK_URL"]);

/**
 * Email sign-in settings, where the deployment sets `AUTH_EMAIL_FROM`;
 * without it, none. With it, the rest must be there and well formed, or the
 * configuration check fails, so email is never quietly off.
 */
function loadEmail(env: EnvLike): EmailConfig | undefined {
	const values = env as EnvLike & Record<string, unknown>;
	const policy = { ...EMAIL_POLICY } as EmailPolicy;
	const names = new Map((Object.keys(policy) as (keyof EmailPolicy)[]).map((key) => [`AUTH_EMAIL_${envName(key)}`, key]));
	for (const [name, raw] of Object.entries(values)) {
		if (!name.startsWith("AUTH_EMAIL_") || EMAIL_SETTINGS.has(name)) continue;
		const key = names.get(name);
		if (!key) throw new ConfigError(`${name} is not an email setting (docs/configuration.md)`);
		if (raw === undefined || raw === "") continue;
		const value = Number(raw);
		if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive safe integer`);
		policy[key] = value;
	}
	const sender = env.AUTH_EMAIL_FROM?.trim();
	if (!sender) return undefined;
	if (!EMAIL_POLICY) throw new ConfigError("AUTH_EMAIL_FROM needs the Workers Paid plan (src/budget.ts), which can send email");
	if (!env.EMAIL) throw new ConfigError("AUTH_EMAIL_FROM needs the EMAIL send_email binding");
	validateEmailPolicy(policy);
	const from = normalizeEmail(sender);
	if (!from) throw new ConfigError("AUTH_EMAIL_FROM must be a plain email address, such as login@example.com");
	// Stated, not derived: clients drop a link whose `server` isn't the
	// address they connected to (§4.11.2), so a wrong guess would quietly
	// break every link.
	const server = parsedUrl(env.AUTH_EMAIL_SERVER?.trim() ?? "");
	if (!server || (server.protocol !== "wss:" && server.protocol !== "ws:") || server.username || server.password || server.hash) {
		throw new ConfigError("AUTH_EMAIL_FROM needs AUTH_EMAIL_SERVER, the ws:// or wss:// address clients connect to, which emails and links name");
	}
	const link = parsedUrl(env.AUTH_EMAIL_LINK_URL?.trim() || DEFAULT_EMAIL_LINK_URL);
	const loopback = link !== undefined && ["localhost", "127.0.0.1", "[::1]"].includes(link.hostname);
	if (!link || !(link.protocol === "https:" || (link.protocol === "http:" && loopback)) || link.username || link.password) {
		throw new ConfigError("AUTH_EMAIL_LINK_URL must be an https URL (http only on a loopback host)");
	}
	return { policy, from, linkUrl: `${link.origin}${link.pathname}${link.search}`, server: server.href };
}

/** `value` as a URL, or undefined for one that isn't. */
function parsedUrl(value: string): URL | undefined {
	try { return new URL(value); } catch { return undefined; }
}

/** Throws unless the email policy is within its calibrated bounds. */
function validateEmailPolicy(policy: EmailPolicy): void {
	if (policy.sendsPerIpDay > policy.sendsPerDay || policy.sendsPerAddressDay > policy.sendsPerDay) throw new ConfigError("AUTH_EMAIL_SENDS_PER_IP_DAY and AUTH_EMAIL_SENDS_PER_ADDRESS_DAY must be at most AUTH_EMAIL_SENDS_PER_DAY");
	// §4.11.1: a proposal expires within minutes, and a few failures cancel it.
	if (policy.proposalSeconds > 30 * 60) throw new ConfigError("AUTH_EMAIL_PROPOSAL_SECONDS must be at most 1800 (30 minutes)");
	if (policy.maxFailures > 10) throw new ConfigError("AUTH_EMAIL_MAX_FAILURES must be at most 10");
	// An account's passkeys and other sign-ins share MAX_PASSKEYS_PER_USER.
	if (policy.addressesPerUser > 5) throw new ConfigError("AUTH_EMAIL_ADDRESSES_PER_USER must be at most 5");
}

/**
 * Live text settings, when the plan has a live text policy and the
 * deployment sets `PUBLIC_ORIGIN` and `UPLOAD_SIGNING_KEY`; malformed ones
 * fail the configuration check.
 */
function loadLiveText(env: EnvLike, limits: Limits): LiveTextConfig | undefined {
	if (!LIVE_TEXT_POLICY) return undefined;
	const policy = { ...LIVE_TEXT_POLICY } as LiveTextPolicy;
	const values = env as EnvLike & Record<string, unknown>;
	for (const key of Object.keys(policy) as (keyof LiveTextPolicy)[]) {
		const name = `LIVE_TEXT_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
		const raw = values[name];
		if (raw === undefined || raw === "") continue;
		const value = typeof raw === "number" ? raw : Number(raw);
		if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive safe integer`);
		policy[key] = value;
	}
	const policyNames = new Set(Object.keys(policy).map((key) => `LIVE_TEXT_${envName(key)}`));
	for (const name of Object.keys(values)) {
		if (name.startsWith("LIVE_TEXT_") && !policyNames.has(name)) throw new ConfigError(`${name} is not a live text limit (docs/configuration.md)`);
	}
	validateLiveTextPolicy(policy, limits);
	const publicOrigin = env.PUBLIC_ORIGIN?.trim() ?? "";
	const signingKey = env.UPLOAD_SIGNING_KEY ?? "";
	if (!publicOrigin || !signingKey) return undefined;
	if (!validOrigin(publicOrigin)) throw new ConfigError("PUBLIC_ORIGIN must be an exact HTTP(S) origin");
	if (signingKey.length < 32) throw new ConfigError("UPLOAD_SIGNING_KEY must be at least 32 characters");
	let viewerUrl = terminalViewerUrl(env.TERMINAL_VIEWER_URL);
	// The viewer reads only https, so an http origin (such as `wrangler dev`)
	// serves its terminals' text to browsers too, unless the viewer is http.
	if (viewerUrl?.startsWith("https:") && !publicOrigin.startsWith("https:")) viewerUrl = undefined;
	return { policy, publicOrigin, signingKey, viewerUrl };
}

/** Apron's stand-alone terminal viewer, where a browser opening a terminal's `url` goes unless `TERMINAL_VIEWER_URL` says otherwise. */
export const DEFAULT_TERMINAL_VIEWER_URL = "https://terminal.apron.chat/";

/**
 * The terminal viewer from `TERMINAL_VIEWER_URL`: the default when unset,
 * none when empty, else an http(s) URL without a fragment or user info.
 */
function terminalViewerUrl(raw: string | undefined): string | undefined {
	if (raw === undefined) return DEFAULT_TERMINAL_VIEWER_URL;
	const value = raw.trim();
	if (!value) return undefined;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ConfigError("TERMINAL_VIEWER_URL must be an http(s) URL, or empty for none");
	}
	if ((url.protocol !== "https:" && url.protocol !== "http:") || value.includes("#") || url.username || url.password) {
		throw new ConfigError("TERMINAL_VIEWER_URL must be an http(s) URL without a fragment or user info, or empty for none");
	}
	return value;
}

/**
 * Throws unless the plan's live text policy is within its calibrated bounds
 * (budget.ts): the owner's 120 and 300 seconds, an append within the
 * message text limit, and in-memory state the one object can hold.
 */
export function validateLiveTextPolicy(policy: LiveTextPolicy, limits: Pick<Limits, "maxTextBytes">): void {
	for (const [key, value] of Object.entries(policy)) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`liveText.${key} must be a positive safe integer`);
	}
	if (policy.maxSeconds > budget.MAX_LIVE_TEXT_SECONDS) throw new ConfigError(`liveText.maxSeconds must be at most ${budget.MAX_LIVE_TEXT_SECONDS}`);
	if (policy.moderatorMaxSeconds > budget.MAX_LIVE_TEXT_MODERATOR_SECONDS || policy.moderatorMaxSeconds < policy.maxSeconds) {
		throw new ConfigError(`liveText.moderatorMaxSeconds must be maxSeconds to ${budget.MAX_LIVE_TEXT_MODERATOR_SECONDS}`);
	}
	if (policy.writeWindowSeconds > budget.MAX_LIVE_WRITE_WINDOW_SECONDS) throw new ConfigError(`liveText.writeWindowSeconds must be at most ${budget.MAX_LIVE_WRITE_WINDOW_SECONDS}`);
	if (policy.terminalKeepBytes > budget.MAX_TERMINAL_KEEP_BYTES) throw new ConfigError(`liveText.terminalKeepBytes must be at most ${budget.MAX_TERMINAL_KEEP_BYTES}`);
	if (policy.maxInputBytes > budget.MAX_LIVE_INPUT_BYTES || policy.maxInputBytes < policy.terminalKeepBytes) {
		throw new ConfigError(`liveText.maxInputBytes must be terminalKeepBytes to ${budget.MAX_LIVE_INPUT_BYTES}`);
	}
	if (policy.appendMaxBytes > limits.maxTextBytes) throw new ConfigError("liveText.appendMaxBytes must fit the message text limit (maxTextBytes)");
	if (policy.concurrent > budget.MAX_LIVE_TEXTS) throw new ConfigError(`liveText.concurrent must be at most ${budget.MAX_LIVE_TEXTS}`);
	if (policy.readersPerText > budget.MAX_LIVE_READERS_PER_TEXT) {
		throw new ConfigError(`liveText.readersPerText must be at most ${budget.MAX_LIVE_READERS_PER_TEXT}`);
	}
	if (policy.readersPerAddress > policy.readersPerText) {
		throw new ConfigError("liveText.readersPerAddress must be at most readersPerText");
	}
	if (policy.readers > budget.MAX_LIVE_READERS || policy.readers < policy.readersPerText) {
		throw new ConfigError(`liveText.readers must be readersPerText to ${budget.MAX_LIVE_READERS}`);
	}
	if (policy.startsPerDay > budget.MAX_LIVE_TEXTS_PER_DAY) throw new ConfigError(`liveText.startsPerDay must be at most ${budget.MAX_LIVE_TEXTS_PER_DAY}`);
	if (policy.startsPerUser > policy.startsPerIp || policy.startsPerUserDay > policy.startsPerDay || policy.startsPerUser > policy.startsPerUserDay) {
		throw new ConfigError("a user's live text allowance cannot exceed its IP's or the server's");
	}
	if (policy.startWindowMinutes > 24 * 60) throw new ConfigError("liveText.startWindowMinutes must be at most a day");
}

/** Throws unless the plan's push policy is within its calibrated bounds. */
export function validatePushPolicy(policy: PushPolicy): void {
	for (const [key, value] of Object.entries(policy)) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`push.${key} must be a positive safe integer`);
	}
	if (policy.wakesPerMessage * policy.subscriptionsPerUser > MAX_PUSHES_PER_MESSAGE) {
		throw new ConfigError(`one message may send at most ${MAX_PUSHES_PER_MESSAGE} pushes (wakesPerMessage times subscriptionsPerUser)`);
	}
	// RFC 8030 lets a push service cap TTL; four weeks is past any it keeps.
	if (policy.ttlSeconds > 28 * 86_400) throw new ConfigError("push.ttlSeconds must be at most four weeks");
	if (policy.wakesPerMessage > MAX_PUSH_CANDIDATES) throw new ConfigError(`push.wakesPerMessage must be at most ${MAX_PUSH_CANDIDATES}`);
	if (policy.pushesPerSenderDay > policy.pushesPerDay) throw new ConfigError("push.pushesPerSenderDay must fit pushesPerDay");
	if (policy.pushesPerRecipientDay > policy.pushesPerDay) throw new ConfigError("push.pushesPerRecipientDay must fit pushesPerDay");
	if (policy.joinedPushesPerRecipientDay > policy.pushesPerDay) throw new ConfigError("push.joinedPushesPerRecipientDay must fit pushesPerDay");
	if (policy.unreadPushesPerRecipientDay > policy.unreadPushesPerDay) throw new ConfigError("push.unreadPushesPerRecipientDay must fit unreadPushesPerDay");
	if (policy.unreadPushesPerDay * 2 > policy.pushesPerDay) throw new ConfigError("push.unreadPushesPerDay must be at most half of pushesPerDay");
	if (policy.mutesPerUserMinute > MAX_TYPE_THROTTLE_PER_MINUTE) throw new ConfigError(`push.mutesPerUserMinute must be at most ${MAX_TYPE_THROTTLE_PER_MINUTE}`);
	if (policy.registersPerUserMinute > MAX_TYPE_THROTTLE_PER_MINUTE) throw new ConfigError(`push.registersPerUserMinute must be at most ${MAX_TYPE_THROTTLE_PER_MINUTE}`);
	// The coalescing rows are deleted by cleanup once a day at the latest.
	if (policy.coalesceSeconds > 86_400) throw new ConfigError("push.coalesceSeconds must be at most a day");
	if (policy.joinedCoalesceSeconds < policy.coalesceSeconds || policy.joinedCoalesceSeconds > 86_400) {
		throw new ConfigError("push.joinedCoalesceSeconds must be coalesceSeconds to a day");
	}
	// The wait is an in-memory timer that keeps the object awake.
	if (policy.delaySeconds > MAX_STATUS_DELAY_SECONDS) throw new ConfigError(`push.delaySeconds must be at most ${MAX_STATUS_DELAY_SECONDS}`);
	if (policy.unreadCoalesceSeconds > MAX_STATUS_DELAY_SECONDS) throw new ConfigError(`push.unreadCoalesceSeconds must be at most ${MAX_STATUS_DELAY_SECONDS}`);
	// Registrations refresh at most daily, so a subscription needs a day at least.
	if (policy.pushExpiryDays < 2 || policy.pushExpiryDays > 90) throw new ConfigError("push.pushExpiryDays must be 2 to 90");
}

/**
 * VAPID keys, when the plan has push and the deployment sets all three;
 * malformed ones, or a private key that does not match the public one,
 * fail the configuration check.
 */
function loadPush(env: EnvLike): VapidKeys | undefined {
	const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
	const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
	const subject = env.VAPID_SUBJECT?.trim() ?? "";
	if (!PUSH_POLICY || !publicKey || !privateKey || !subject) return undefined;
	const point = /^[A-Za-z0-9_-]+$/.test(publicKey) ? base64UrlDecode(publicKey) : null;
	if (point?.byteLength !== P256_PUBLIC_KEY_BYTES || point[0] !== 0x04) throw new ConfigError("VAPID_PUBLIC_KEY must be an uncompressed P-256 public key, unpadded base64url");
	const scalar = /^[A-Za-z0-9_-]+$/.test(privateKey) ? base64UrlDecode(privateKey) : null;
	if (scalar?.byteLength !== P256_PRIVATE_KEY_BYTES) throw new ConfigError("VAPID_PRIVATE_KEY must be a 32-byte P-256 private key, unpadded base64url");
	if (!/^mailto:[^\s@]+@[^\s@]+$/.test(subject) && !validHttpsUrl(subject)) throw new ConfigError("VAPID_SUBJECT must be a mailto: address or an https: URL");
	if (!vapidKeysMatch(publicKey, privateKey)) throw new ConfigError("VAPID_PRIVATE_KEY does not match VAPID_PUBLIC_KEY");
	return { publicKey, privateKey, subject };
}

/**
 * Whether `entry` (lowercase) is a host list entry: a host name of at least
 * two labels, optionally after `*.`, that the URL parser reads back
 * unchanged, so it compares equal to a parsed URL's `hostname`. Anything
 * else the parser would rewrite or reject (a scheme, path, port,
 * credentials, an IPv4 spelling it normalizes, or a non-ASCII name) fails,
 * as do IPv6 literals, a trailing dot, and any other `*`.
 */
function hostListEntry(entry: string): boolean {
	const host = entry.startsWith("*.") ? entry.slice(2) : entry;
	// The parser keeps `*` in a host name, so only the leading `*.` may have one.
	if (!host.includes(".") || host.endsWith(".") || host.startsWith("[") || host.includes("*")) return false;
	try {
		return new URL(`https://${host}/`).hostname === host;
	} catch {
		return false;
	}
}

/** A host list's entries, lowercased: host names or `*.` suffixes, or a standalone `*`. */
function parseHostList(hosts: string[], name: string): readonly string[] | "*" {
	if (hosts.length === 1 && hosts[0] === "*") return "*";
	for (const host of hosts) {
		if (!hostListEntry(host)) throw new ConfigError(`${name} must list host names, *.host suffixes, or a standalone *`);
	}
	return hosts;
}

/** `PUSH_HOSTS`: comma-separated hosts or `*.` suffixes, or a standalone `*`; unset or empty, the browsers' services. */
function loadPushHosts(raw: string | undefined): RuntimeConfig["pushHosts"] {
	return parseHostList(splitList(raw === undefined || raw.trim() === "" ? undefined : raw.toLowerCase(), [...DEFAULT_PUSH_HOSTS]), "PUSH_HOSTS");
}

/**
 * `OG_MEDIA_HOSTS`: comma-separated hosts or `*.` suffixes, or a standalone
 * `*`; unset, DEFAULT_OG_MEDIA_HOSTS; empty, none (no remote `og` media).
 */
function loadOgMediaHosts(raw: string | undefined): RuntimeConfig["ogMediaHosts"] {
	if (raw === undefined) return DEFAULT_OG_MEDIA_HOSTS;
	if (raw.trim() === "") return [];
	return parseHostList(splitList(raw.toLowerCase(), []), "OG_MEDIA_HOSTS");
}

/**
 * `hosts` with the ones an `_EXTRA` variable (`PUSH_HOSTS_EXTRA`,
 * `OG_MEDIA_HOSTS_EXTRA`) adds, written like the list it extends: so a
 * deployment adds to the defaults, or to its own list, without copying them.
 * Unset or empty, `hosts` as they are; a standalone `*`, any host.
 */
function withExtraHosts(hosts: readonly string[] | "*", raw: string | undefined, name: string): readonly string[] | "*" {
	if (raw === undefined || raw.trim() === "") return hosts;
	const extra = parseHostList(splitList(raw.toLowerCase(), []), name);
	if (hosts === "*" || extra === "*") return "*";
	return [...new Set([...hosts, ...extra])];
}

/**
 * `WEBHOOK_SIGNING_KEY`: up to MAX_WEBHOOK_SIGNING_KEYS `whsk_` keys (a
 * 32-byte Ed25519 seed in base64 each), separated by spaces or commas, the
 * current one first; unset or empty, no webhooks.
 */
function loadWebhook(raw: string | undefined): RuntimeConfig["webhook"] {
	if (raw === undefined || raw.trim() === "") return undefined;
	try {
		return { signingKeys: parseWebhookSigningKeys(raw) };
	} catch (error) {
		throw new ConfigError((error as Error).message);
	}
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/**
 * The universal link page (Appendix A.4), where a visitor picks the Apron
 * app the server opens in: the default `CLIENT_URL`, so a deployment serves
 * no frontend of its own.
 */
export const DEFAULT_CLIENT_URL = "https://link.apron.chat/";

/**
 * `CLIENT_URL` (RuntimeConfig.clientUrl): unset, DEFAULT_CLIENT_URL; empty,
 * none. An https URL, or http on a loopback host for local development,
 * without user info or a fragment, which the redirect fills in.
 */
function loadClientUrl(raw: string | undefined): string | undefined {
	const value = (raw === undefined ? DEFAULT_CLIENT_URL : String(raw)).trim();
	if (value === "") return undefined;
	const url = parsedUrl(value);
	const loopback = url !== undefined && LOOPBACK_HOSTS.includes(url.hostname.toLowerCase());
	if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || value.includes("#")) {
		throw new ConfigError("CLIENT_URL must be an https URL (http only on a loopback host) without user info or a fragment, or empty for none");
	}
	return url.href;
}

/**
 * `WEBHOOK_DEV_URLS`: comma- or space-separated URL prefixes, each `http` or
 * `https` on a loopback host with a path that ends in `/`, for local
 * development; unset or empty, none.
 */
function loadWebhookDevUrls(raw: string | undefined): readonly string[] {
	const prefixes = (raw ?? "").split(/[\s,]+/).filter(Boolean);
	return prefixes.map((prefix) => {
		let url: URL;
		try {
			url = new URL(prefix);
		} catch {
			throw new ConfigError("WEBHOOK_DEV_URLS must list http or https URL prefixes on localhost, 127.0.0.1 or [::1]");
		}
		if ((url.protocol !== "http:" && url.protocol !== "https:") || !LOOPBACK_HOSTS.includes(url.hostname.toLowerCase()) ||
			url.username || url.password || url.search || url.hash || !url.pathname.endsWith("/")) {
			throw new ConfigError("WEBHOOK_DEV_URLS must list http or https URL prefixes on localhost, 127.0.0.1 or [::1], each ending in /");
		}
		return url.href;
	});
}

/** A whole number of days, at most MAX_ACCOUNT_DAYS (ten years); unset or empty, 0 (off). */
function loadDays(raw: string | undefined, name: string): number {
	const value = String(raw ?? "").trim();
	if (value === "") return 0;
	if (!/^\d+$/.test(value) || Number(value) > MAX_ACCOUNT_DAYS) throw new ConfigError(`${name} must be a whole number of days from 0 (off) to ${MAX_ACCOUNT_DAYS}`);
	return Number(value);
}

/** The most days DORMANT_ACCOUNT_DAYS and DELETE_AFTER_DORMANT_DAYS take. */
const MAX_ACCOUNT_DAYS = 3_650;

/**
 * How many days a Web Push registration lasts unless the client registers
 * it again (on each connection, protocol §4.9.3): as long as an account
 * takes to go dormant (`DORMANT_ACCOUNT_DAYS`), so an account that gets
 * mention pushes stays reachable by them until it is left out of member
 * listings, where it would be hard to mention, and no longer. At least 2,
 * as registrations renew at most daily. With dormancy off, the plan's
 * `push.pushExpiryDays`.
 */
export function pushExpiryDays(dormantAccountDays: number, policy: Pick<PushPolicy, "pushExpiryDays">): number {
	return dormantAccountDays > 0 ? Math.max(2, dormantAccountDays) : policy.pushExpiryDays;
}

/** `PUSH_DELAY_SECONDS`: whole seconds from 0 to MAX_STATUS_DELAY_SECONDS; unset or empty, the plan's `push.delaySeconds`. */
function loadPushDelay(raw: string | undefined): number {
	const value = raw?.trim() ?? "";
	if (value === "") return PUSH_POLICY?.delaySeconds ?? 0;
	if (!/^\d+$/.test(value) || Number(value) > MAX_STATUS_DELAY_SECONDS) {
		throw new ConfigError(`PUSH_DELAY_SECONDS must be a whole number of seconds from 0 to ${MAX_STATUS_DELAY_SECONDS}`);
	}
	return Number(value);
}

function validHttpsUrl(value: string): boolean {
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
}

export function isAllowedOrigin(config: RuntimeConfig, origin: string | null): boolean {
	return config.allowedOrigins.includes("*") || origin === null || config.allowedOrigins.includes(origin);
}
