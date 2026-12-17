/*
 * Bearer tokens kept in the object's key-value storage, beside passkey
 * sessions: bot tokens (`/invite-bot`), invite tokens (`/invite-token`,
 * `/invite-reset`) and device tokens (`/invite-device`). Each is stored only
 * as its SHA-256 (`<kind>-token:<hex>`), with a pointer per user or bot to
 * its current ones, so they can be revoked. TokenStore holds what the
 * account commands do to them as a whole: revoke a user's (`/purge`, idle
 * pruning), and move them to another account (`/rename`, `/merge-accounts`).
 */

import type { Meter } from "./store";
import { BOT_ID_PREFIX } from "./user-ids";

/** Device tokens one user may hold at once, each under its own id. */
export const MAX_DEVICE_TOKENS = 5;

/** Bot tokens start with this, so `auth` tells them from passkey session tokens without a storage read. */
export const BOT_TOKEN_PREFIX = "apron_bot_";
/** Key prefix for bot tokens in key-value storage, by the token's SHA-256 like sessions. */
export const BOT_TOKEN_KEY_PREFIX = "bot-token:";
/** Key prefix for each bot's current token key, so a new `/invite-bot` revokes the last token. */
export const BOT_KEY_PREFIX = "bot:";
/** Invite tokens (`/invite-token`): what they look like, their hashed keys, and each user's pointer to theirs. */
export const INVITE_TOKEN_PREFIX = "apron_invite_";
export const INVITE_TOKEN_KEY_PREFIX = "invite-token:";
export const INVITE_KEY_PREFIX = "invite:";
/** Device tokens (`/invite-device`): what they look like, their hashed keys, and each user's pointer to theirs. */
export const DEVICE_TOKEN_PREFIX = "apron_device_";
export const DEVICE_TOKEN_KEY_PREFIX = "device-token:";
export const DEVICES_KEY_PREFIX = "devices:";
/** A device id: 1 to 32 letters, digits, `_`, `.` or `-`, starting with a letter or digit. */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
/** A credential's storage key, as a connection keeps it (ConnectionAttachment.credential): its prefix and a SHA-256. */
export const CREDENTIAL_KEY_PATTERN = /^(session|bot-token|invite-token|device-token):[0-9a-f]{64}$/;
/**
 * Key prefix for the time of a user's last `/invite-reset`, which ends the
 * passkey sessions issued before sessions carried their user handle.
 */
export const AUTH_RESET_KEY_PREFIX = "auth-reset:";

/**
 * A bot's bearer token (`/invite-bot`), stored under its SHA-256. Unlike a
 * passkey session it is bound to no origin, since bots are not browsers, and
 * does not expire: the owner's next `/invite-bot` replaces it.
 */
export interface StoredBotToken {
	v: 1;
	botId: string;
	ownerId: string;
}

/** A bot's current token, by key, so the next invite can revoke it. */
export interface StoredBot {
	v: 1;
	tokenKey: string;
}

/**
 * An invite token (`/invite-token`), stored only as its SHA-256 under
 * INVITE_TOKEN_KEY_PREFIX: the registered user it signs in as. The user's
 * INVITE_KEY_PREFIX entry is a StoredInvitePointer back to it. One
 * `/invite-reset` mints has an `expiresMs`: it signs in once before then,
 * and the sign-in replaces it with the user's own token that does not
 * expire (handleInviteToken).
 */
export interface StoredInviteToken {
	v: 1;
	userId: string;
	expiresMs?: number;
}

/**
 * A user's pointer to their invite token, so the next one revokes it. It
 * repeats a one-time token's `expiresMs`, so `/rename` moves the token
 * without reading it.
 */
export interface StoredInvitePointer extends StoredBot {
	expiresMs?: number;
}

/**
 * A device token (`/invite-device`), stored only as its SHA-256 under
 * DEVICE_TOKEN_KEY_PREFIX: the registered user it signs in as, and the
 * device id it was minted under.
 */
export interface StoredDeviceToken {
	v: 1;
	userId: string;
	device: string;
	/** When it was minted; tokens minted before this was stored have none. */
	createdMs?: number;
	/** When it last signed in, updated at most once a UTC day; none if never. */
	usedMs?: number;
}

/** A user's last `/invite-reset`, under AUTH_RESET_KEY_PREFIX. */
export interface StoredAuthReset {
	v: 1;
	resetMs: number;
}

/**
 * A user's device tokens, under DEVICES_KEY_PREFIX: each device id (as
 * `name`, its stored field) with its token's key, oldest first, so an id
 * again can revoke its token. A list, not an object keyed by id, so no id
 * can be `__proto__`. An entry's key is a device token's, or an invite
 * token's that `/merge-accounts` brought from another account that held
 * one when this account held its own (TokenStore.move): every token but
 * the user's own invite token is listed here, so each can be revoked.
 */
export interface StoredDevices {
	v: 1;
	devices: Array<{ name: string; tokenKey: string }>;
}

/** A user's device tokens as stored (StoredDevices), dropping anything malformed. */
export function storedDevices(stored: StoredDevices | undefined): StoredDevices["devices"] {
	if (stored?.v !== 1 || !Array.isArray(stored.devices)) return [];
	return stored.devices.filter((device) => typeof device?.name === "string" && typeof device.tokenKey === "string");
}


/** Base64url without padding. */
export function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A token's SHA-256, in hex: what its storage key holds after the kind's prefix. */
export async function sha256Hex(token: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A new invite token (`apron_invite_` and 43 base64url characters) and the key it is stored under. */
export async function newInviteToken(): Promise<{ token: string; key: string }> {
	const token = INVITE_TOKEN_PREFIX + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	return { token, key: INVITE_TOKEN_KEY_PREFIX + await sha256Hex(token) };
}

/** What TokenStore needs of the runtime. */
export interface TokenHost {
	readonly storage: DurableObjectStorage;
	readonly meter: Meter;
	/** Runs `fn` under the session lock, which every sign-in and token change takes (not reentrant). */
	lock<T>(fn: () => Promise<T>): Promise<T>;
}

/** What a move of one account's tokens to another revoked, by kind, for the admin's notice. */
export interface TokenMoveReport {
	/** A one-time invite token from `/invite-reset`, when the other account had an invite token of its own. */
	oneTimeInvite: boolean;
	/** A bot token, when the other bot had a token of its own. */
	botToken: boolean;
}

/** The device ids a moved token takes, as `free` names them: `name`, else `name-2`, `name-3`, … within DEVICE_ID_PATTERN. */
export function freeDeviceId(name: string, taken: ReadonlySet<string>): string {
	if (!taken.has(name)) return name;
	for (let n = 2; ; n++) {
		const suffix = `-${n}`;
		const candidate = name.slice(0, 32 - suffix.length) + suffix;
		if (!taken.has(candidate)) return candidate;
	}
}

/** The device id a merged invite token is listed under: `invite-` and the account it came from, cut to fit. */
export function mergedInviteDeviceId(from: string): string {
	return `invite-${from}`.slice(0, 32).replace(/[^A-Za-z0-9_.-]/g, "_");
}

/** A user's invite pointer as stored, or undefined when it is missing or malformed. */
function invitePointer(stored: StoredInvitePointer | undefined): StoredInvitePointer | undefined {
	return stored?.v === 1 && typeof stored.tokenKey === "string" ? stored : undefined;
}

/** Whether a user's invite pointer, as stored, names a token that still signs in: well formed, and not a one-time token that has expired. */
export function inviteSignsIn(stored: StoredInvitePointer | undefined, now: number): boolean {
	// As its sign-in judges it: any `expiresMs` makes it a one-time token, live only before then.
	const pointer = invitePointer(stored);
	return pointer !== undefined && (pointer.expiresMs === undefined || pointer.expiresMs > now);
}

/** A bot's pointer to its token, if well formed. */
function botPointer(stored: StoredBot | undefined): StoredBot | undefined {
	return stored?.v === 1 && typeof stored.tokenKey === "string" ? stored : undefined;
}

/** Whether an invite pointer names a one-time token that has expired. */
function expired(pointer: StoredInvitePointer, now: number): boolean {
	return typeof pointer.expiresMs === "number" && !(pointer.expiresMs > now);
}

/**
 * The account commands' work on bearer tokens. Methods named `…Locked`
 * expect the caller to hold the session lock (TokenHost.lock); the others
 * take it themselves.
 */
export class TokenStore {
	constructor(private readonly host: TokenHost) {}

	/** Deletes one device token and its entry in its user's list (an expired one); never throws. */
	async forgetDevice(userId: string, tokenKey: string): Promise<void> {
		const { storage } = this.host;
		try {
			await this.host.meter.foreground({ reads: 1, writes: 2 }, async () => {
				await storage.delete(tokenKey);
				const devices = storedDevices(await storage.get<StoredDevices>(DEVICES_KEY_PREFIX + userId));
				const kept = devices.filter((device) => device.tokenKey !== tokenKey);
				if (kept.length === devices.length) return;
				if (kept.length) await storage.put<StoredDevices>(DEVICES_KEY_PREFIX + userId, { v: 1, devices: kept });
				else await storage.delete(DEVICES_KEY_PREFIX + userId);
			});
		} catch { /* the token is refused all the same */ }
	}

	/** Revokes bot, invite and device tokens, so purged users cannot sign in again; upkeep charges it as maintenance. */
	async forget(userIds: readonly string[], kind: "foreground" | "maintenance" = "foreground"): Promise<void> {
		if (!userIds.length) return;
		const { storage } = this.host;
		await this.host.lock(() => this.host.meter[kind]({ reads: 3 * userIds.length, writes: (5 + MAX_DEVICE_TOKENS) * userIds.length }, async () => {
			for (const userId of userIds) {
				for (const pointer of [BOT_KEY_PREFIX + userId, INVITE_KEY_PREFIX + userId]) {
					const stored = await storage.get<StoredBot>(pointer);
					if (stored?.v !== 1 || typeof stored.tokenKey !== "string") continue;
					await storage.delete(stored.tokenKey);
					await storage.delete(pointer);
				}
				const devices = storedDevices(await storage.get<StoredDevices>(DEVICES_KEY_PREFIX + userId));
				if (!devices.length) continue;
				await storage.delete(devices.map((device) => device.tokenKey));
				await storage.delete(DEVICES_KEY_PREFIX + userId);
			}
		}));
	}

	/** `/invite-token`: stores a new user's invite token (newInviteToken), which does not expire, and their pointer to it. */
	async createInvite(userId: string, key: string): Promise<void> {
		const { storage } = this.host;
		await this.host.lock(() => this.host.meter.foreground({ writes: 2 }, async () => {
			await storage.put<StoredInviteToken>(key, { v: 1, userId });
			await storage.put<StoredBot>(INVITE_KEY_PREFIX + userId, { v: 1, tokenKey: key });
		}));
	}

	/**
	 * `/invite-reset`'s tokens: revokes the user's invite and device tokens,
	 * marks when (AUTH_RESET_KEY_PREFIX, which ends the sessions from before
	 * sessions carried their user handle), and stores a one-time invite
	 * token (`key`) good until `expiresMs`. The tokens go first: a failure
	 * after them leaves no way in but the sign-ins, which the admin's next
	 * try removes. Caller holds the lock.
	 */
	async resetLocked(userId: string, key: string, expiresMs: number, now: number): Promise<void> {
		const { storage } = this.host;
		await this.host.meter.foreground({ reads: 2, writes: MAX_DEVICE_TOKENS + 5 }, async () => {
			const invite = await storage.get<StoredBot>(INVITE_KEY_PREFIX + userId);
			const devices = storedDevices(await storage.get<StoredDevices>(DEVICES_KEY_PREFIX + userId));
			const revoked = [...(invite?.v === 1 && typeof invite.tokenKey === "string" ? [invite.tokenKey] : []), ...devices.map((device) => device.tokenKey)];
			if (revoked.length) await storage.delete(revoked);
			if (devices.length) await storage.delete(DEVICES_KEY_PREFIX + userId);
			await storage.put<StoredAuthReset>(AUTH_RESET_KEY_PREFIX + userId, { v: 1, resetMs: now });
			await storage.put<StoredInviteToken>(key, { v: 1, userId, expiresMs });
			await storage.put<StoredInvitePointer>(INVITE_KEY_PREFIX + userId, { v: 1, tokenKey: key, expiresMs });
		});
	}

	/**
	 * How many device tokens `to` would list once `from`'s move to it
	 * (moveLocked): both lists, and `from`'s invite token when it joins them
	 * (one that does not expire, while `to` holds a live one of its own).
	 * Caller holds the lock, so no sign-in changes the count before the move.
	 */
	async devicesAfterMoveLocked(from: string, to: string, now: number): Promise<number> {
		const { storage } = this.host;
		return this.host.meter.foreground({ reads: 4 }, async () => {
			const read = await storage.get<StoredDevices | StoredInvitePointer>([DEVICES_KEY_PREFIX + from, DEVICES_KEY_PREFIX + to, INVITE_KEY_PREFIX + from, INVITE_KEY_PREFIX + to]);
			const fromInvite = invitePointer(read.get(INVITE_KEY_PREFIX + from) as StoredInvitePointer | undefined);
			const toInvite = invitePointer(read.get(INVITE_KEY_PREFIX + to) as StoredInvitePointer | undefined);
			const listed = fromInvite && fromInvite.expiresMs === undefined && toInvite && !expired(toInvite, now) ? 1 : 0;
			return storedDevices(read.get(DEVICES_KEY_PREFIX + from) as StoredDevices | undefined).length +
				storedDevices(read.get(DEVICES_KEY_PREFIX + to) as StoredDevices | undefined).length + listed;
		});
	}

	/**
	 * Points every token that signs in as `from` at `to` (`/rename`, where
	 * `to` is new, and `/merge-accounts`, where it may hold tokens of its
	 * own). Each token keeps working, but for these, which would break an
	 * invariant (one pointer per user or bot, so the next one revokes it):
	 * - Invite token: moves to `to` when `to` has none (an expired one-time
	 *   token is dropped, either side's). Otherwise one that does not expire
	 *   is listed with `to`'s device tokens (mergedInviteDeviceId), and a
	 *   one-time token is revoked: spending it would replace `to`'s pointer.
	 * - Device tokens: listed with `to`'s, keeping when each was minted and
	 *   last used, under a free id (freeDeviceId) where `to` uses theirs.
	 * - Bot token: moves to `to` (a bot) when it has none, else it is
	 *   revoked: a bot has one token, which its owner replaces.
	 * A pointer whose token is gone (a revoke cut short) is dropped, never
	 * its token put back. Its writes commit as one, and running it again
	 * after it ran changes nothing, so an owed move (Store accounts.tokenMoves)
	 * is finished by running it again. The caller holds the lock, and checked
	 * the device count (devicesAfterMoveLocked) against MAX_DEVICE_TOKENS.
	 */
	async moveLocked(from: string, to: string, now: number): Promise<TokenMoveReport> {
		const { storage } = this.host;
		const report: TokenMoveReport = { oneTimeInvite: false, botToken: false };
		await this.host.meter.foreground({ reads: 8 + 2 * MAX_DEVICE_TOKENS, writes: 2 * MAX_DEVICE_TOKENS + 12 }, async () => {
			const keys = [INVITE_KEY_PREFIX + from, INVITE_KEY_PREFIX + to, DEVICES_KEY_PREFIX + from, DEVICES_KEY_PREFIX + to, BOT_KEY_PREFIX + from, BOT_KEY_PREFIX + to];
			const read = await storage.get<StoredInvitePointer | StoredDevices | StoredBot>(keys);
			let fromInvite = invitePointer(read.get(INVITE_KEY_PREFIX + from) as StoredInvitePointer | undefined);
			let toInvite = invitePointer(read.get(INVITE_KEY_PREFIX + to) as StoredInvitePointer | undefined);
			const fromDevices = storedDevices(read.get(DEVICES_KEY_PREFIX + from) as StoredDevices | undefined);
			const toDevices = storedDevices(read.get(DEVICES_KEY_PREFIX + to) as StoredDevices | undefined);
			const fromBot = botPointer(read.get(BOT_KEY_PREFIX + from) as StoredBot | undefined);
			const toBot = botPointer(read.get(BOT_KEY_PREFIX + to) as StoredBot | undefined);
			// The tokens `from`'s pointers name, so none that is gone comes back.
			const named = [...fromInvite ? [fromInvite.tokenKey] : [], ...fromDevices.map((device) => device.tokenKey), ...fromBot ? [fromBot.tokenKey] : []];
			const tokens = named.length ? await storage.get<StoredDeviceToken | StoredInviteToken | StoredBotToken>(named) : new Map<string, never>();
			const remove = new Set<string>([INVITE_KEY_PREFIX + from, DEVICES_KEY_PREFIX + from, BOT_KEY_PREFIX + from]);
			// `from`'s last /invite-reset ended sessions of an ID that is retired now.
			remove.add(AUTH_RESET_KEY_PREFIX + from);
			const put: Record<string, unknown> = {};
			// An expired one-time token is dropped, not moved, since its sign-in may have dropped it already.
			if (fromInvite && (expired(fromInvite, now) || !tokens.has(fromInvite.tokenKey))) {
				remove.add(fromInvite.tokenKey);
				fromInvite = undefined;
			}
			// One already moved (an owed move run again) is `to`'s own.
			if (fromInvite && toInvite?.tokenKey === fromInvite.tokenKey) fromInvite = undefined;
			if (toInvite && expired(toInvite, now)) {
				remove.add(toInvite.tokenKey);
				// `from`'s takes its place below, or it goes.
				if (!fromInvite) remove.add(INVITE_KEY_PREFIX + to);
				toInvite = undefined;
			}
			const devices = [...toDevices];
			const taken = new Set(toDevices.map((device) => device.name));
			const held = new Set(toDevices.map((device) => device.tokenKey));
			for (const device of fromDevices) {
				if (held.has(device.tokenKey)) continue;
				const stored = tokens.get(device.tokenKey);
				if (!stored) continue;
				const name = freeDeviceId(device.name, taken);
				taken.add(name);
				held.add(device.tokenKey);
				devices.push({ name, tokenKey: device.tokenKey });
				// Each token keeps when it was minted and last used; an invite token listed here keeps its own shape.
				put[device.tokenKey] = device.tokenKey.startsWith(INVITE_TOKEN_KEY_PREFIX)
					? { v: 1, userId: to } satisfies StoredInviteToken
					: { ...stored as StoredDeviceToken, v: 1, userId: to, device: name } satisfies StoredDeviceToken;
			}
			if (fromInvite) {
				if (!toInvite) {
					// A one-time token keeps its expiry, which the pointer repeats.
					put[fromInvite.tokenKey] = { v: 1, userId: to, ...(typeof fromInvite.expiresMs === "number" ? { expiresMs: fromInvite.expiresMs } : {}) } satisfies StoredInviteToken;
					put[INVITE_KEY_PREFIX + to] = fromInvite;
				} else if (fromInvite.expiresMs !== undefined) {
					remove.add(fromInvite.tokenKey);
					report.oneTimeInvite = true;
				} else if (!held.has(fromInvite.tokenKey)) {
					const name = freeDeviceId(mergedInviteDeviceId(from), taken);
					taken.add(name);
					put[fromInvite.tokenKey] = { v: 1, userId: to } satisfies StoredInviteToken;
					devices.push({ name, tokenKey: fromInvite.tokenKey });
				}
			}
			if (devices.length !== toDevices.length) put[DEVICES_KEY_PREFIX + to] = { v: 1, devices } satisfies StoredDevices;
			if (fromBot && fromBot.tokenKey !== toBot?.tokenKey) {
				if (!tokens.has(fromBot.tokenKey)) {
					// Revoked already.
				} else if (toBot) {
					remove.add(fromBot.tokenKey);
					report.botToken = true;
				} else {
					put[fromBot.tokenKey] = { v: 1, botId: to, ownerId: to.slice(BOT_ID_PREFIX.length) } satisfies StoredBotToken;
					put[BOT_KEY_PREFIX + to] = fromBot;
				}
			}
			// A key written here is never also deleted.
			for (const key of Object.keys(put)) remove.delete(key);
			// No await between them, so they commit together.
			const written = Object.keys(put).length ? storage.put(put) : Promise.resolve();
			const deleted = storage.delete([...remove]);
			await Promise.all([written, deleted]);
		});
		return report;
	}
}
