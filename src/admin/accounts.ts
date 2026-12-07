/*
 * The admin commands that act on whole accounts: `/purge`, `/rename`,
 * `/merge-accounts`, `/invite-token` and `/invite-reset`. They run against the store and the
 * key-value tokens (src/tokens.ts) directly, and reach the object's
 * connections only through AccountAdminHost, as src/remote/federation.ts
 * does through FederationHost.
 */

import { type AdminCapability, assertAdmin } from "../commands/capability";
import type { IssuableUserId, UserIdArg } from "../commands/args";
import type { HistoryLease } from "../history/schedule";
import type { ProtocolError, RequestFrame } from "../protocol";
import { type Broadcast, type MovedIdentity, REPUBLISH_LIMIT, type Store } from "../store";
import { MAX_DEVICE_TOKENS, newInviteToken, type TokenMoveReport, type TokenStore } from "../tokens";
import { ADMIN_USER_ID, BOT_ID_PREFIX, isBotId } from "../user-ids";
import { apronLink } from "../protocol";

/** The lease `/purge`, `/rename` and `/merge-accounts` hold (HistorySchedule): no import runs beside them. */
export type RewriteLease = HistoryLease<{ kind: "rewrite" }>;

/** How long the one-time token `/invite-reset` mints may be used. */
export const RESET_TOKEN_TTL_MS = 7 * 86_400_000;

/** Said after a rename or merge whose token moves are still owed (AccountAdmin.settleAfterMove). */
const TOKENS_OWED = "\n\nSome tokens could not be moved yet: they move before any token signs in or is revoked";

/** A user object as `user` notifications carry it (§3.3). */
export interface AnnouncedUser {
	user_id: string;
	name?: string;
	avatar?: string;
	roles?: string[];
	ext?: Record<string, unknown>;
}

/** The admin's command: where it came from, and where its notice and result go. */
export interface AdminRequest {
	/** The admin's connection (opaque here). */
	readonly socket: unknown;
	readonly request: RequestFrame;
	/** The room the command was sent in, where its `~private` notice goes. */
	readonly roomId: string;
	/** The admin's `user_id`. */
	readonly userId: string;
	/** The admin's IP key, which a new account is charged to. */
	readonly ipKey: string;
	/** The WebSocket URL the admin's connection reached, for links (Appendix A.4). */
	readonly endpoint?: string;
}

/** What AccountAdmin needs of the object. */
export interface AccountAdminHost {
	readonly store: Store;
	readonly tokens: TokenStore;
	/** Runs `fn` under the session lock (TokenHost.lock). */
	withSessionLock<T>(fn: () => Promise<T>): Promise<T>;
	/** Runs `fn` in the object's mutation queue, so its records go out in order. */
	runMutation(fn: () => Promise<void>): Promise<void>;
	/** Delivers a committed record to its rooms' members. */
	broadcastRecord(record: Broadcast): void;
	/** Delivers committed records in order, once the terminal outputs they refer to are read. */
	broadcastRecords(records: readonly Broadcast[]): Promise<void>;
	reply(socket: unknown, request: RequestFrame, result: Record<string, unknown>): void;
	/** A `~private` notice to one connection (§1). */
	notice(socket: unknown, roomId: string, text: string): void;
	/** `lead` and a link that brings `token` to any Apron app, as notice lines; none without an endpoint (tokenLink). */
	tokenLink(socket: unknown, token: string, lead: string, fallback?: string, code?: boolean): string[];
	/** The WebSocket URL a connection reached, if known. */
	endpointOf(socket: unknown): string | undefined;
	/** Whether `userId` has a connection open. */
	connected(userId: string): boolean;
	/** Closes every connection of `userId` (1008, `reason`). */
	closeConnectionsOf(userId: string, reason: string): void;
	/** The rooms `userId`'s connections are in, or undefined when none is open. */
	liveRoomsOf(userId: string): string[] | undefined;
	/** Removes a thread nobody is in any more (index.ts removeIfEmpty). */
	removeIfEmpty(roomId: string): void;
	/** Deletes uploads' objects from R2 (best effort). */
	deleteMedia(keys: readonly string[]): void;
	/** Runs history upkeep soon, for the tiers below to apply a rewrite; nothing without tiers. */
	historySoon(): void;
	/** Ends the live texts of these users, publishing nothing. */
	endLiveOf(userIds: readonly string[]): Promise<void>;
	/** Tells every other connection the user was removed: `user` `{new: {}, old}` (§3.3.3). */
	announceRemoved(userId: string): void;
	/** Sends an identity change (§3.3) to the user's connections and those sharing one of `rooms`; `old` for a new `user_id`. */
	announceUser(user: AnnouncedUser, rooms: readonly string[], old?: { user_id: string; name?: string }): void;
	/**
	 * Moves what the object keeps in memory under `from` to `to` (index.ts
	 * moveUserState), its connections included. With `profile` (a merge),
	 * those connections take `to`'s name, avatar, roles and `ext`.
	 */
	moveUserState(from: string, to: string, profile?: { name?: string; avatar?: string; roles: string[]; ext?: Record<string, unknown> }): void;
	/** `userId`'s open connections (opaque here), to close after moveUserState has made them another's. */
	socketsOf(userId: string): unknown[];
	/** Closes these connections (1008, `reason`), as the user they are now. */
	closeSockets(sockets: readonly unknown[], reason: string): void;
	/**
	 * Tells `userId`'s connections (or a bot's webhook) of rooms a merge made
	 * them a member of, as a join does (`room_update` `joined`), with no
	 * membership record: their rooms are `rooms` from now on.
	 */
	gainRooms(userId: string, gained: readonly string[], rooms: readonly string[]): void;
	/**
	 * Under the session lock: finishes the token moves a rename or merge
	 * still owes (Store accounts.tokenMoves), `force` reading them even when
	 * none is known to be owed; what each revoked, by `from`.
	 */
	settleTokenMovesLocked(force?: boolean): Promise<Map<string, TokenMoveReport>>;
	/** Notes that a committed move owes token moves, so the next settle reads them whatever happens before it. */
	tokenMovesOwed(): void;
	/** Whether `userId` is a link's or a remote user's, whose `user_id` is fixed (ext:remote). */
	fixedUserId(userId: string): boolean;
}

/**
 * What a move republished (Store.move, `republished`), for the notice: the
 * messages and reaction sets logged again as `to`'s, which clients that
 * hold them as `from`'s take, and what it left as logged. Empty when the
 * account had nothing to republish or leave.
 */
function republishedLine(from: string, to: string, moved: MovedIdentity): string {
	const { messages, reactions, left } = moved.republished;
	const counted = (n: number, one: string) => n ? [`${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`] : [];
	const done = [...counted(messages, "message"), ...counted(reactions, "reaction set")];
	const kept = [...counted(left.messages, "message"), ...counted(left.reactions, "reaction set")];
	return [
		...done.length ? [`Republished ${done.join(" and ")} as \`${to}\`'s, so clients update their copies.`] : [],
		...kept.length ? [`Left ${kept.join(" and ")} as logged (older than recent history, or past ${REPUBLISH_LIMIT.toLocaleString("en-US")} a move): clients that hold copies show them as \`${to}\`'s if they follow user_id changes, or as \`${from}\`'s until they load them again.`] : [],
	].join(" ");
}

/** One move of a rename or merge (Store.move). */
type Pair = { from: string; to: string; into: "new" | "existing" | "either" };

/** Every `user_id` `/purge` takes: the user's, and their bot's when they are not one. */
function withBot(userId: string): string[] {
	return isBotId(userId) ? [userId] : [userId, BOT_ID_PREFIX + userId];
}

export class AccountAdmin {
	constructor(private readonly host: AccountAdminHost) {}

	/**
	 * `/purge <user_id>`: disconnects a user and their bot, then deletes them
	 * and everything they posted, reacted, or uploaded (Store.purgeUsers),
	 * with no new records: a `user` notification with `new: {}` tells every
	 * other connection to forget them and their records (§3.3.3).
	 * They may register a new passkey. The sender gets a `~private` notice
	 * before the result (§1). `lease`: an import must not run meanwhile (its
	 * later writes would put back what this removes).
	 */
	async purge(cap: AdminCapability, _lease: RewriteLease, admin: AdminRequest, userId: UserIdArg): Promise<void> {
		assertAdmin(cap);
		const { host } = this;
		const accounts = host.store.accounts;
		if (userId === admin.userId) throw { name: "denied", message: "You can't purge yourself" } satisfies ProtocolError;
		if (userId === ADMIN_USER_ID) throw { name: "denied", message: "Admin user can't be purged" } satisfies ProtocolError;
		const userIds = withBot(userId);
		const present = (id: string) => accounts.exists(id) || host.connected(id);
		// Purged before: nothing is logged under it since, so this only tells
		// every connection again, as a client that missed it may need.
		if (!present(userId) && accounts.removed(userId)) {
			const removed = userIds.filter((id) => !present(id) && accounts.removed(id));
			for (const id of [...removed, ...accounts.retiredInto(removed)]) host.announceRemoved(id);
			host.notice(admin.socket, admin.roomId, `Purged \`${userId}\` already: told every connection again.`);
			host.reply(admin.socket, admin.request, {});
			return;
		}
		// The idle prune retired it, keeping what it left: that goes now, and the
		// removal is announced as for any purge.
		const known = (id: string) => present(id) || accounts.purged(id);
		const retiredOnly = !present(userId);
		if (!known(userId)) {
			throw { name: "invalid_params", message: `${userId} is not a user here`.slice(0, 200) } satisfies ProtocolError;
		}
		// The rooms each is in, stored or on their connections, read before
		// those close: a thread the purge leaves nobody in is removed after it.
		const rooms = new Set(userIds.flatMap((id) => [...(host.liveRoomsOf(id) ?? []), ...(accounts.get(id)?.rooms ?? [])]));
		// Those of them that exist or were retired (a user may have no bot): only they are announced gone.
		const existing = userIds.filter(known);
		// And each id a rename or merge retired into them: what those moves rewrote to them goes too, and clients
		// that still hold it under the old id forget it (§3.3.3). Read before the purge, which leaves the markers,
		// so that once it commits nothing stops what follows it.
		const retiredInto = accounts.retiredInto(existing);
		for (const id of userIds) host.closeConnectionsOf(id, "Removed by an admin");
		let purged = { messages: 0, reactions: 0, deletedUploads: [] as string[] };
		await host.runMutation(async () => {
			// A retired id is checked again where nothing interleaves: the daily
			// sweep may have freed it meanwhile, and a new account taken it.
			if (retiredOnly && (accounts.exists(userId) || !accounts.purged(userId))) {
				throw { name: "invalid_params", message: `${userId} is not a user here`.slice(0, 200) } satisfies ProtocolError;
			}
			purged = accounts.purge({ userIds, now: Date.now() });
		});
		for (const id of [...existing, ...retiredInto]) host.announceRemoved(id);
		for (const roomId of rooms) host.removeIfEmpty(roomId);
		host.deleteMedia(purged.deletedUploads);
		// The tiers below purge what they hold on the next alarm, in a second.
		host.historySoon();
		// A text left open by a failure here ends at its time limit, publishing nothing.
		await host.endLiveOf(userIds).catch(() => undefined);
		// A token a rename or merge still owes them is revoked with theirs.
		await host.withSessionLock(() => host.settleTokenMovesLocked());
		await host.tokens.forget(userIds);
		// A sign-in that read the identity before the purge and finished after
		// the closes above would stay connected as a deleted user: close again.
		for (const id of userIds) host.closeConnectionsOf(id, "Removed by an admin");
		const uploads = purged.deletedUploads.length;
		host.notice(admin.socket, admin.roomId, `Purged \`${userId}\`: ${purged.messages} message${purged.messages === 1 ? "" : "s"}, ${purged.reactions} reaction set${purged.reactions === 1 ? "" : "s"}, ${uploads} upload${uploads === 1 ? "" : "s"}.`);
		host.reply(admin.socket, admin.request, {});
	}

	/**
	 * `/rename <old_user_id> <new_user_id>`: gives a registered user a new
	 * `user_id` (Store.move), retiring the old one, and their bot
	 * `bot_<old>` becomes `bot_<new>` with them. Their connections become the
	 * new identity and get `user` `you`, and those who share a room with
	 * them get `user` `new` with `old` (protocol §3.3). Their messages,
	 * reactions and membership changes are rewritten to the new `user_id`,
	 * and their newest messages and reaction sets republished as the new
	 * one's (moveAndFollow), for clients that hold them already. Their
	 * tokens move (TokenStore.moveLocked); a session for the old `user_id` is
	 * `denied`, and their passkeys sign in as the new one. A bot is renamed
	 * only with its owner.
	 */
	async rename(cap: AdminCapability, _lease: RewriteLease, admin: AdminRequest, from: UserIdArg, to: IssuableUserId): Promise<void> {
		assertAdmin(cap);
		const { host } = this;
		// A remote user's user_id is its server's user's, and a link's its binding's key (ext:remote).
		if (host.fixedUserId(from)) throw { name: "denied", message: "Links and remote users have a fixed user_id" } satisfies ProtocolError;
		if (isBotId(from)) throw { name: "denied", message: "Bots are renamed with their owner" } satisfies ProtocolError;
		const { pairs, moved, settled } = await host.withSessionLock(async () => {
			const { pairs, moved } = await this.moveAndFollow(() => this.pairs(from, to, "new"), undefined);
			return { pairs, moved, settled: await this.settleAfterMove() };
		});
		host.historySoon();
		host.deleteMedia(moved.flatMap((result) => result.deletedUploads));
		const bot = pairs.length > 1 ? ` and \`${pairs[0].from}\` to \`${pairs[0].to}\`` : "";
		host.notice(admin.socket, admin.roomId, [
			`Renamed \`${from}\` to \`${to}\`${bot}.`,
			...pairs.map((pair, index) => republishedLine(pair.from, pair.to, moved[index])).filter((line) => line !== "").reverse(),
		].join("\n\n") + (settled ? "" : TOKENS_OWED));
		host.reply(admin.socket, admin.request, {});
	}

	/**
	 * `/merge-accounts <from> <to>`: merges the registered account `from`
	 * into `to` (Store.move), retiring `from`: its passkeys, other sign-ins
	 * and tokens sign in as `to`, and its messages, reactions, memberships,
	 * rooms created, uploads, status and webhooks become `to`'s, as if `to`
	 * had sent and done them. `to` keeps its own name, avatar, roles and
	 * profile; the notice lists `from`'s roles, for the admin to give again.
	 * Their bots go with them: `bot_<from>` merges into `bot_<to>`, or
	 * becomes it when `to` has none. Bots merge only into bots of their kind
	 * (an owner's bot into an owner's bot), and people into people.
	 *
	 * `from`'s connections close (their sessions are for a retired
	 * `user_id`), and those who share a room with either get `user` `new`,
	 * `to` whole, with `old` `from` (§3.3.3), so clients show `from`'s posts
	 * as `to`'s. `to`'s connections get `room_update` `joined` for each room
	 * only `from` was in. An admin may merge their own account away: their
	 * connection closes after the result.
	 *
	 * A merge that would take `to` past a cap (sign-ins, device tokens,
	 * rooms, mutes, webhooks, uploads), or of two accounts that both have a
	 * live text open, is refused, changing nothing.
	 */
	async merge(cap: AdminCapability, _lease: RewriteLease, admin: AdminRequest, from: UserIdArg, to: UserIdArg): Promise<void> {
		assertAdmin(cap);
		const { host } = this;
		if (from === to) throw { name: "invalid_params", message: "Accounts can't be merged into themselves" } satisfies ProtocolError;
		if (from === ADMIN_USER_ID || to === ADMIN_USER_ID) throw { name: "denied", message: "Admin user can't be merged" } satisfies ProtocolError;
		if (host.fixedUserId(from) || host.fixedUserId(to)) throw { name: "denied", message: "Links and remote users can't be merged" } satisfies ProtocolError;
		if (isBotId(from) !== isBotId(to)) throw { name: "denied", message: "Bots merge only into bots of their kind, and people only into people" } satisfies ProtocolError;
		const self = admin.userId === from ? admin.socket : undefined;
		let committed = false;
		try {
			const { pairs, moved, reports } = await host.withSessionLock(async () => {
				await host.settleTokenMovesLocked();
				// Under the lock, so no token is minted between the count and the move. An owner's
				// bot holds no device tokens (/invite-device), so only the accounts named are counted.
				const devices = await host.tokens.devicesAfterMoveLocked(from, to, Date.now());
				if (devices > MAX_DEVICE_TOKENS) {
					throw { name: "denied", message: `Users can hold at most ${MAX_DEVICE_TOKENS} device tokens: merging ${from} into ${to} would make ${devices}`.slice(0, 200) } satisfies ProtocolError;
				}
				const { pairs, moved } = await this.moveAndFollow(() => this.pairs(from, to, "existing"), self, () => { committed = true; });
				return { pairs, moved, reports: await this.settleAfterMove() };
			});
			host.historySoon();
			host.deleteMedia(moved.flatMap((result) => result.deletedUploads));
			const lines = pairs.map((pair, index) => {
				const result = moved[index];
				const what = result.merged ? `Merged \`${pair.from}\` into \`${pair.to}\`.` : `Moved \`${pair.from}\` to \`${pair.to}\`.`;
				const roles = result.merged && result.fromRoles.length ? ` \`${pair.from}\` had the roles ${result.fromRoles.map((role) => `\`${role}\``).join(", ")}; \`${pair.to}\` keeps its own.` : "";
				const revoked = [
					...reports?.get(pair.from)?.oneTimeInvite ? [`its unused reset token (\`${pair.to}\` has an invite token)`] : [],
					...reports?.get(pair.from)?.botToken ? [`its bot token (\`${pair.to}\` has one; its owner can replace it with /invite-bot)`] : [],
				];
				const republished = republishedLine(pair.from, pair.to, result);
				return `${what}${roles}${revoked.length ? ` Revoked ${revoked.join(" and ")}.` : ""}${republished ? ` ${republished}` : ""}`;
			}).reverse();
			host.notice(admin.socket, admin.roomId, lines.join("\n\n") + (reports ? "" : TOKENS_OWED));
			host.reply(admin.socket, admin.request, {});
		} finally {
			// Once moved, the admin's own connection is for a retired user_id: it closes even when what follows fails.
			if (self && committed) host.closeSockets([self], "Merged into another account by an admin");
		}
	}

	/**
	 * In the mutation queue, where nothing interleaves: finds the moves
	 * (`pairsOf`, so a bot made meanwhile moves too), commits them
	 * (Store.move) and follows each (follow) with no await between, so
	 * nothing on this object acts as a retired user_id; then delivers what
	 * they republished, after the `user` frames that tell clients of the
	 * change, in log order with everyone else's records. They go out even
	 * when following failed, whose error is then the command's: they are
	 * committed. A refusal before the commit is the command's too, not the
	 * queue's (which would close every connection).
	 */
	private async moveAndFollow(pairsOf: () => Pair[], keep: unknown, committed?: () => void): Promise<{ pairs: Pair[]; moved: MovedIdentity[] }> {
		const { host } = this;
		let pairs: Pair[] = [];
		let moved: MovedIdentity[] = [];
		let failed: { error: unknown } | undefined;
		await host.runMutation(async () => {
			try {
				pairs = pairsOf();
			} catch (error) {
				failed = { error };
				return;
			}
			moved = host.store.accounts.move({ moves: pairs, now: Date.now() });
			committed?.();
			host.tokenMovesOwed();
			try {
				for (const [index, pair] of pairs.entries()) this.follow(pair.from, pair.to, moved[index], keep);
			} catch (error) {
				failed = { error };
			}
			await host.broadcastRecords(moved.flatMap((result) => result.broadcasts));
		});
		if (failed) throw failed.error;
		return { pairs, moved };
	}

	/**
	 * Finishes the token moves a committed move owes (the store owes them from
	 * its commit on). The move stands whatever happens here: a failure leaves
	 * them owed, finished at the next token sign-in or revoke, and returns
	 * undefined rather than failing a command that took effect.
	 */
	private async settleAfterMove(): Promise<Map<string, TokenMoveReport> | undefined> {
		try {
			return await this.host.settleTokenMovesLocked(true);
		} catch (error) {
			console.warn(JSON.stringify({ event: "token_moves_owed", error: error instanceof Error ? error.message : String(error) }));
			return undefined;
		}
	}

	/**
	 * The moves of a rename or merge, the bot first: an owner's bot
	 * (`bot_<from>`, where it exists) moves with its owner, to whatever
	 * `bot_<to>` is (`either`: merged into it, or renamed to it).
	 */
	private pairs(from: string, to: string, into: "new" | "existing"): Pair[] {
		const { accounts } = this.host.store;
		const bot = !isBotId(from) && accounts.exists(BOT_ID_PREFIX + from);
		// A bot ID retired by a /purge or /rename is never given again, so the bot can't follow its owner there.
		if (bot && !accounts.exists(BOT_ID_PREFIX + to) && accounts.idTaken(BOT_ID_PREFIX + to)) {
			throw { name: "denied", message: `${BOT_ID_PREFIX}${to} is retired, so ${BOT_ID_PREFIX}${from} can't move there`.slice(0, 200) } satisfies ProtocolError;
		}
		return [...bot ? [{ from: BOT_ID_PREFIX + from, to: BOT_ID_PREFIX + to, into: into === "new" ? "new" as const : "either" as const }] : [], { from, to, into }];
	}

	/**
	 * What the object does right after a move commits, with no await: what
	 * it keeps of `from` becomes `to`'s, connections included; for a merge,
	 * `from`'s connections close (but `keep`, the admin's own, closed after
	 * the reply) and `to`'s join the rooms only `from` was in. Then everyone
	 * sharing a room with them is told (§3.3): `to` whole, with `old`.
	 */
	private follow(from: string, to: string, moved: MovedIdentity, keep: unknown): void {
		const { host } = this;
		const sockets = moved.merged ? host.socketsOf(from).filter((socket) => socket !== keep) : [];
		// Merged, they are `to`'s: none keeps `from`'s roles while it waits to close (the admin's own, after the reply).
		host.moveUserState(from, to, moved.merged ? { name: moved.name, avatar: moved.avatar, roles: moved.roles, ext: moved.ext } : undefined);
		if (moved.merged) {
			host.closeSockets(sockets, "Merged into another account by an admin");
			host.gainRooms(to, moved.gained, moved.rooms);
		}
		// Clients keep nothing yet for a new `user_id`, and `to` absorbs `from`
		// in a merge, so the object carries every profile field (§3.3).
		const identity = { user_id: to, ...(moved.name ? { name: moved.name } : {}), ...(moved.avatar ? { avatar: moved.avatar } : {}), roles: moved.roles, ...(moved.ext ? { ext: moved.ext } : {}) };
		const old = { user_id: from, ...(moved.fromName ? { name: moved.fromName } : {}) };
		host.announceUser(identity, [...new Set([...host.liveRoomsOf(to) ?? [], ...moved.rooms])], old);
	}

	/**
	 * `/invite-token <user_id>` (a leading `@` is allowed): creates a
	 * registered user with no passkey (Store.createInvitedIdentity), who signs
	 * in with the bearer token the sender gets in a `~private` notice before
	 * the result (§1), as is and in a link that any Apron app opens (Appendix
	 * A.4). A taken `user_id` is `invalid_params`. The token does not expire;
	 * `/purge` revokes it, and `/rename` moves it.
	 */
	async inviteToken(cap: AdminCapability, admin: AdminRequest, userId: IssuableUserId): Promise<void> {
		assertAdmin(cap);
		const { host } = this;
		await host.runMutation(async () => {
			const created = host.store.accounts.createInvited({ userId, name: userId, now: Date.now(), ipKey: admin.ipKey });
			// The new user's logged join of `general` goes to its members (§4.2.2).
			for (const record of created.broadcasts) host.broadcastRecord(record);
		});
		const { token, key } = await newInviteToken();
		await host.tokens.createInvite(userId, key);
		host.notice(admin.socket, admin.roomId, [
			`Created \`${userId}\`, who signs in with this token. It does not expire, and anyone who has it signs in as \`${userId}\`, so hand it over privately. \`/purge ${userId}\` removes them and the token.`,
			"```\n" + token + "\n```",
			...host.tokenLink(admin.socket, token, "Or send them this link, which signs them in with any Apron app", admin.endpoint, true),
			`To sign in, authenticate with the token scheme: \`{"method": "auth", "params": {"scheme": "token", "token": "${token}"}}\``,
		].join("\n\n"));
		host.reply(admin.socket, admin.request, {});
	}

	/**
	 * `/invite-reset <user_id>` (a leading `@` is allowed): takes away every
	 * way a registered user signs in (their passkeys and external sign-ins,
	 * the sessions those made, device tokens and invite token), closes
	 * their connections, deletes
	 * their push registrations, and mints them a new invite token, which the
	 * sender gets in a `~private` notice before the result (§1): first in a
	 * link that any Apron app opens (Appendix A.4), in code so it is copied
	 * rather than opened, then on its own. The token signs in once within
	 * RESET_TOKEN_TTL_MS, and gives the user their own token that does not
	 * expire (handleInviteToken). Their account, posts and bot stay. Not the
	 * sender, `admin`, or a bot; an unknown user is `invalid_params`.
	 */
	async inviteReset(cap: AdminCapability, admin: AdminRequest, userId: UserIdArg): Promise<void> {
		assertAdmin(cap);
		const { host } = this;
		if (userId === admin.userId) throw { name: "denied", message: "You can't /invite-reset yourself" } satisfies ProtocolError;
		if (userId === ADMIN_USER_ID) throw { name: "denied", message: "Admin user signs in with APRON_ADMIN_TOKEN only" } satisfies ProtocolError;
		if (isBotId(userId)) throw { name: "denied", message: "Bots must sign in with their token (their owner replaces it by running /invite-bot again)" } satisfies ProtocolError;
		if (!host.store.accounts.exists(userId)) throw { name: "invalid_params", message: `${userId} is not a user here`.slice(0, 200) } satisfies ProtocolError;
		const { token, key } = await newInviteToken();
		const expiresMs = Date.now() + RESET_TOKEN_TTL_MS;
		let signIns = 0;
		try {
			await host.withSessionLock(async () => {
				// A `/rename` or `/purge` may have run since the command began.
				if (!host.store.accounts.exists(userId)) throw { name: "denied", message: "That account changed; try again" } satisfies ProtocolError;
				// A token a rename or merge still owes them is revoked with theirs.
				await host.settleTokenMovesLocked();
				const now = Date.now();
				await host.tokens.resetLocked(userId, key, expiresMs, now);
				// Clearing the user handle ends the sessions issued under it.
				signIns = host.store.credentials.resetAuth({ userId, now });
			});
		} finally {
			// Whatever got done, nothing signed in before stays connected.
			host.closeConnectionsOf(userId, "Signed out by an admin");
		}
		host.store.push?.clearSubscriptions(userId, Date.now());
		// The link in code, not a live link: it is for sending on, and opening it
		// here would sign the admin's own app in as them.
		const endpoint = host.endpointOf(admin.socket) ?? admin.endpoint;
		const removed = `Signed \`${userId}\` out everywhere and removed ${signIns} sign-in${signIns === 1 ? "" : "s"} and every token they had.`;
		const once = `It works once, until ${new Date(expiresMs).toISOString().slice(0, 16).replace("T", " ")} UTC, and whoever uses it first signs in as \`${userId}\`, so hand it over privately. Signing in with it gives them their own token to sign in again with, and they can add another way to sign in once they're in.`;
		host.notice(admin.socket, admin.roomId, [
			endpoint
				? `${removed} Send them this link, which signs them in with any Apron app, or the token after it if they'd rather paste it in. ${once}`
				: `${removed} Send them this token, which signs in as them. ${once}`,
			...endpoint ? ["`" + apronLink(endpoint, { token }) + "`"] : [],
			"```\n" + token + "\n```",
			`To sign in, authenticate with the token scheme: \`{"method": "auth", "params": {"scheme": "token", "token": "${token}"}}\``,
		].join("\n\n"));
		host.reply(admin.socket, admin.request, {});
	}
}
