/**
 * Addresses, remote users' IDs, invites and request IDs of extension
 * `ext:remote` (recipes/trusted_federation.md, "Draft extension:
 * ext:remote"): pure functions, no storage, shared by the owner's side
 * (owner.ts) and the mirror's (mirror.ts).
 */

// @ts-expect-error Workers' nodejs_compat runtime supplies this module; the
// worker type package intentionally omits Node's full module declarations.
import { createHash } from "node:crypto";

/** The longest address kept, in characters. */
const MAX_ADDRESS_CHARS = 256;
/** The longest exact remote user ID (`ext.remote.user_id`), in UTF-8 bytes. */
const MAX_REMOTE_ID_BYTES = 256;
/** The longest request `id` a mirror sends, in UTF-8 bytes (the recipe's suggested convention). */
const MAX_REQUEST_ID_BYTES = 128;

const encoder = new TextEncoder();

/**
 * An address (§1) normalized as `ext:remote` normalizes it: the scheme and
 * the host lowercased, the port and the path kept as written (a default
 * port too: an address with one is another address). Absolute, with a host,
 * and without user information, a query, a fragment, whitespace or control
 * characters. Any scheme (a bridged network's address is a URI such as
 * `ircs://irc.libera.chat:6697`); undefined when it is not one.
 */
export function normalizeAddress(value: string): string | undefined {
	if (value.length === 0 || value.length > MAX_ADDRESS_CHARS || /[\s\p{Cc}?#]/u.test(value)) return undefined;
	const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]+)(\/.*)?$/.exec(value);
	if (!match) return undefined;
	const [, scheme, authority, path = ""] = match;
	if (authority.includes("@")) return undefined;
	const hostPort = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._~%!$&'()*+,;=-]+)(?::(\d{1,5}))?$/.exec(authority);
	if (!hostPort || (hostPort[2] !== undefined && Number(hostPort[2]) > 65_535)) return undefined;
	return `${scheme.toLowerCase()}://${hostPort[1].toLowerCase()}${hostPort[2] !== undefined ? `:${hostPort[2]}` : ""}${path}`;
}

/** A server address a link is bound to, or REMOTE_SELF: a normalized `ws` or `wss` address (normalizeAddress), else undefined. */
export function normalizeServerAddress(value: string): string | undefined {
	const normalized = normalizeAddress(value);
	return normalized !== undefined && /^wss?:\/\//.test(normalized) ? normalized : undefined;
}

/** Whether two addresses are the same once normalized; false when either is not one. */
export function sameAddress(a: unknown, b: unknown): boolean {
	if (typeof a !== "string" || typeof b !== "string") return false;
	const left = normalizeAddress(a);
	return left !== undefined && left === normalizeAddress(b);
}

/** The host of an address, with its port if it has one, lowercased: what ends its users' `user_id`s here. */
export function addressAuthority(address: string): string {
	return /^[a-z][a-z0-9+.-]*:\/\/([^/]+)/i.exec(address)?.[1]?.toLowerCase() ?? address.toLowerCase();
}

/**
 * The host and port an address is reached at over HTTP, for comparing a
 * link's webhook `url` with its server (the recipe: `wss` and `https` on
 * 443 by default, `ws` and `http` on 80): `host:port`, lowercased.
 */
function httpHostPort(url: string): string | undefined {
	const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)/i.exec(url);
	if (!match) return undefined;
	const scheme = match[1].toLowerCase();
	const authority = match[2].toLowerCase();
	if (authority.includes("@")) return undefined;
	const port = /:(\d{1,5})$/.exec(authority);
	const host = port ? authority.slice(0, -port[0].length) : authority;
	const defaultPort = scheme === "wss" || scheme === "https" ? "443" : scheme === "ws" || scheme === "http" ? "80" : undefined;
	const effective = port?.[1] ?? defaultPort;
	return effective === undefined ? undefined : `${host}:${Number(effective)}`;
}

/** Whether a host is a loopback one (development): `localhost`, `127.x.x.x`, `[::1]`. */
function loopbackHost(host: string): boolean {
	const bare = host.toLowerCase();
	return bare === "localhost" || bare === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare);
}

/**
 * Why a link's webhook `url` is refused, or null when it may be one: `https`,
 * or `http` on a loopback host, on the host and port of the link's server
 * (otherwise a link could make this server send requests elsewhere), with
 * no user information or fragment.
 */
export function linkWebhookUrlError(url: string, linkServer: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return "url must be an absolute URL";
	}
	if (parsed.username || parsed.password || parsed.hash) return "url must have no user information or fragment";
	if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopbackHost(parsed.hostname))) return "Link webhook url must be https, or http on a loopback host";
	const want = httpHostPort(linkServer);
	if (want === undefined || httpHostPort(url) !== want) return `Link webhook url must be on the host and port of its server, ${want ?? addressAuthority(linkServer)}`;
	return null;
}

/** Whether an exact remote user ID may be one: 1 to MAX_REMOTE_ID_BYTES bytes, no control characters, not a system identity's. */
export function remoteIdError(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0) return "ext.remote.user_id must be a non-empty string";
	if (encoder.encode(value).length > MAX_REMOTE_ID_BYTES) return `ext.remote.user_id is at most ${MAX_REMOTE_ID_BYTES} bytes`;
	if (/\p{Cc}/u.test(value)) return "ext.remote.user_id must not contain control characters";
	if (value.startsWith("~")) return "ext.remote.user_id refers to a system identity";
	return undefined;
}

/**
 * The part of a remote user's `user_id` before the `@`, from its exact ID
 * (the recipe; as Go's server derives it, so that both derive the same
 * one): the ID, case kept, with each character Appendix A.3 does not let
 * an ID hold as `_`, and a first character that may not start one too.
 */
function remoteLocalPart(exact: string): string {
	let out = "";
	for (const char of exact) {
		const ok = /^[A-Za-z0-9_]$/.test(char) || (out.length > 0 && /^[.+:-]$/.test(char));
		out += ok ? char : "_";
	}
	return out;
}

/** Whether a host and port may end a `user_id` that a mention holds (Appendix A.3): not an IPv6 literal, say. */
export function authorityFitsId(authority: string): boolean {
	return /^[a-z0-9_.+:-]*[a-z0-9]$/.test(authority);
}

/** The base32 characters of an exact remote ID's SHA-256 that its `user_id` ends with when it needs them (remoteUserIdCandidate): 30 bits. */
const REMOTE_HASH_CHARS = 6;
/** RFC 4648's base32 alphabet, lowercased. */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * The hash that tells apart the `user_id`s of remote users whose exact IDs
 * a `user_id` does not hold as they are: the first REMOTE_HASH_CHARS
 * characters of the lowercase base32 (RFC 4648, without padding) of the
 * SHA-256 of the exact ID's UTF-8 bytes, as Go's `aprond` derives it
 * (`remoteHash`): `foo[bar` is `aahtrx`.
 */
function remoteHash(exact: string): string {
	const digest: Uint8Array = createHash("sha256").update(exact, "utf8").digest();
	let out = "";
	let bits = 0;
	let value = 0;
	for (const byte of digest) {
		value = ((value << 8) | byte) & 0xffff;
		bits += 8;
		while (bits >= 5 && out.length < REMOTE_HASH_CHARS) {
			out += BASE32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
		if (out.length === REMOTE_HASH_CHARS) break;
	}
	return out;
}

/**
 * The `user_id` candidate `n` (from 1) of a remote user whose exact ID is
 * `exact` on the server at `address`, the same whenever it is made, so that
 * one made again (after its server's link ended and a new one began, or an
 * owner that keeps remote users in memory alone lost it) takes the one it
 * had, as Go's `aprond` derives it:
 *
 * - `<exact>@<host[:port]>` when the exact ID is a local part as it is
 *   (Appendix A.3: letters, digits, `_ . + : -`, starting with a letter,
 *   a digit or `_`): `bob@chat.example`;
 * - otherwise, and as candidate 2 of one whose own is taken,
 *   `<local part>-<hash>@<host[:port]>`, the local part (remoteLocalPart)
 *   cut so that it and the hash fit MAX_REMOTE_ID_BYTES, and the hash
 *   remoteHash's: `foo[bar` is `foo_bar-aahtrx@chat.example`.
 *
 * Undefined past those: a remote user none of whose candidates is free
 * is refused. A plain one is taken only by another exact ID equal to it
 * ignoring case (as only a bridge's network makes: `Alice` and `alice`;
 * the one made second takes the hashed form), or by a remote user made
 * before this scheme, which keeps its own.
 */
export function remoteUserIdCandidate(exact: string, address: string, n: number): string | undefined {
	const local = remoteLocalPart(exact);
	const plain = local === exact;
	if (plain && n === 1) return `${exact}@${addressAuthority(address)}`;
	if (n !== (plain ? 2 : 1)) return undefined;
	const suffix = `-${remoteHash(exact)}`;
	// The local part is ASCII (remoteLocalPart), a byte a character.
	return `${local.slice(0, MAX_REMOTE_ID_BYTES - suffix.length)}${suffix}@${addressAuthority(address)}`;
}

/** Whether a `user_id` has the form of a remote user's (an `@`, which no local `user_id` here has). */
export function isRemoteForm(userId: string): boolean {
	return userId.includes("@");
}

/** A `user.ext.remote`, `message.ext.remote` or `room.ext.remote` (the recipe's Remote class). */
export interface Remote {
	server?: string;
	via?: string;
	user_id?: string;
	room_id?: string;
	message_id?: string;
	at?: string;
	links?: string[];
}

/** The `remote` of an object's `ext`, when it is an object; undefined otherwise. */
export function remoteOf(holder: unknown): Remote | undefined {
	if (!holder || typeof holder !== "object") return undefined;
	const ext = (holder as Record<string, unknown>).ext;
	if (!ext || typeof ext !== "object" || Array.isArray(ext)) return undefined;
	const remote = (ext as Record<string, unknown>).remote;
	return remote && typeof remote === "object" && !Array.isArray(remote) ? remote as Remote : undefined;
}

/** Whether a user object is a link's: its `ext.remote` names a server and no user. */
export function isLinkUser(user: unknown): boolean {
	const remote = remoteOf(user);
	return typeof remote?.server === "string" && remote.user_id === undefined;
}

/**
 * What an act-as request names in `params.ext.remote` (from a link): the
 * exact `user_id`, and `server` for a user the link relays. Undefined
 * without `ext.remote.user_id`; a `user_id` present but not a string is
 * the empty string, which remoteIdError refuses.
 */
export function actAsTarget(params: Record<string, unknown>): { userId: string; server?: string; name?: string } | undefined {
	const remote = remoteOf(params) as Record<string, unknown> | undefined;
	if (!remote || !Object.hasOwn(remote, "user_id")) return undefined;
	const userId = typeof remote.user_id === "string" ? remote.user_id : "";
	// A name that is no string, or empty, is none: it never fails the request.
	const name = typeof remote.name === "string" && remote.name ? remote.name : undefined;
	return { userId, ...(typeof remote.server === "string" ? { server: remote.server } : {}), ...(name !== undefined ? { name } : {}) };
}

/**
 * A link's request params without `ext.remote.name` (the remote user's
 * name, which the act-as applies first): what the request itself is, for
 * its checks and its resends' sameness, however the name changed between.
 */
export function withoutRemoteName(params: Record<string, unknown>): Record<string, unknown> {
	const remote = remoteOf(params) as Record<string, unknown> | undefined;
	if (!remote || !Object.hasOwn(remote, "name")) return params;
	const { name: _name, ...rest } = remote;
	return { ...params, ext: { ...(params.ext as Record<string, unknown>), remote: rest } };
}

/**
 * The keys of an invite (Appendix A.4) that `/remote invite` writes:
 * `server` (normalized), `room` and `token`, from either form of a link
 * (`https://link.apron.chat/#…` or `apron:?…`), with or without the
 * backticks of a code span. Undefined unless all three are there.
 */
export function parseInvite(link: string): { server: string; room: string; token: string } | undefined {
	const trimmed = link.trim().replace(/^<|>$/g, "").replace(/^`+|`+$/g, "");
	const keys = trimmed.startsWith("https://link.apron.chat/#") ? trimmed.slice("https://link.apron.chat/#".length)
		: trimmed.startsWith("apron:?") ? trimmed.slice("apron:?".length) : undefined;
	if (keys === undefined || keys.length > 2048) return undefined;
	const params = new URLSearchParams(keys);
	const server = normalizeServerAddress(params.get("server") ?? "");
	const room = params.get("room") ?? "";
	const token = params.get("token") ?? "";
	if (!server || !room || !token || /[\s\p{Cc}]/u.test(room + token)) return undefined;
	return { server, room, token };
}

/**
 * A request `id` for the owner within MAX_REQUEST_ID_BYTES: `raw` itself
 * (`<user_id>:<id>`), or past that `h:` and its SHA-256 in hex, which a
 * resend of the same `raw` repeats, so the owner takes it for a duplicate.
 */
export async function requestId(raw: string): Promise<string> {
	const bytes = encoder.encode(raw);
	if (bytes.length <= MAX_REQUEST_ID_BYTES) return raw;
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return "h:" + [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The key of the URL an owner calls a mirror's webhook at, one per owner: 96 bits of the SHA-256 of its address, base64url. */
export async function wakeKey(owner: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(owner)));
	return btoa(String.fromCharCode(...digest.subarray(0, 12))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The origin a mirror serves its webhooks at for its own address: `https` for `wss`, `http` for `ws`, on its host and port. */
export function wakeOrigin(self: string): string {
	return self.replace(/^ws/i, "http").replace(/^(https?:\/\/[^/]+).*$/i, "$1");
}
