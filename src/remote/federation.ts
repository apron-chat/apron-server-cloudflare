/**
 * Trusted federation (extension `ext:remote`; the recipe
 * recipes/trusted_federation.md as of apron fadbe84, protocol v11, with
 * the link connections of shazow/apron#164), on
 * only where REMOTE_SELF is set. Both roles live here:
 *
 * - Owner: this server hosts a room and gives each mirror server one link
 *   (an account bound to its address). The link reads the room; its act-as
 *   requests (index.ts, actAs) write as the mirror's users. Here:
 *   `/remote invite`, the link's joins to a shared room's threads, the
 *   `links` of shared rooms, and the leave of a link's remote users when
 *   the link leaves a room. The link's webhook is index.ts's (push kind
 *   `webhook`, trigger `records`, mode `thin`).
 * - Mirror: this server shows another server's room in a local mirror
 *   room. It reads the owner's rooms through the link (`history` from its
 *   place in the owner's log, then live), writes each record as a copy
 *   inside this server, and forwards its users' writes in the room to the
 *   owner, answering them when the owner's record has been copied. Either
 *   server opens the link's connection: this mirror dials on demand (a
 *   write, the owner's webhook call, the alarm) and closes when idle, and an
 *   owner whose link came from this server's `/remote accept` connects here
 *   (ownerSignIn), its socket one the host accepted, which can sleep.
 *
 * index.ts calls in through a few marked hooks; FederationHost is what
 * this module needs of it.
 */
import type { Broadcast, MessageSnapshot, MirrorFilling, MirrorRoom, MirrorServer, MirrorState, QueuedChange, Remote as RemoteStore, RemoteUserRecord, RoomRecord, SentRequest, Store, StoreMutationInput, StoreMutationResult } from "../store";
import { OPERATION_PAUSED, STORAGE_UNAVAILABLE, StoreError } from "../store";
import type { ProtocolError, RequestFrame } from "../protocol";
import { apronLink } from "../protocol";
import { base64Decode, verificationResponse, verifyWebhookSignature, WEBHOOK_PUBLIC_KEY_PREFIX } from "../webhook";
import { isEmojiKey } from "../content/emoji";
import { cleanName } from "../content/user";
import { isPlainObject as isObject } from "../content/verdict";
import {
	addressAuthority, authorityFitsId, isLinkUser, isRemoteForm, normalizeAddress, normalizeServerAddress, parseInvite, type Remote, remoteIdError, remoteOf,
	remoteUserIdCandidate, requestId, sameAddress, wakeKey, wakeOrigin,
} from "./address";
import { LinkConnection, remoteReason, SignInRefused, type ReplyFrame } from "./link-connection";

/** A connection as index.ts holds it: enough to act for its user. */
export interface FederationClient {
	userId?: string;
	tier: string;
	name?: string;
	roles?: string[];
	ipKey: string;
}

/** A membership change index.ts makes with every delivery it needs (changeMember). */
export interface MemberChange {
	userId: string;
	roomId: string;
	join: boolean;
	ipKey: string;
	/** Who makes the change for someone else: charged for it, and a removal is kept as one. */
	actorId?: string;
	/** The server's own change: charged to no one. */
	system?: boolean;
}

/** What federation needs of the Durable Object (index.ts). */
export interface FederationHost {
	readonly store: Store;
	/** This server's own address (REMOTE_SELF, normalized). */
	readonly self: string;
	readonly lingerMs: number;
	readonly storage: DurableObjectStorage;
	/** Runs `fn` in the object's mutation queue, so its records go out in order. */
	runMutation(fn: () => Promise<void>): Promise<void>;
	/** Delivers a committed record to its rooms' members. */
	broadcastRecord(record: Broadcast, exceptUser?: string): void;
	/** A room created or saved: its members and its parent's get `room_update` `updated`. */
	roomChanged(room: RoomRecord): void;
	/** A registered user created a room, joining it: their connections get it, and its membership goes out. */
	roomCreated(userId: string, room: RoomRecord, membership?: Broadcast): void;
	/** A join or leave with every delivery (index.ts changeMember); false when nothing changed. Within a mutation the caller runs. */
	changeMemberNow(change: MemberChange): boolean;
	/** Remote users removed (Store retireUsers): their leaves go to the rooms' members, and rooms left empty go. Within a mutation the caller runs. */
	remoteUsersLeft(leaves: readonly Broadcast[], rooms: readonly string[]): void;
	reply(socket: unknown, request: RequestFrame, result: Record<string, unknown>): void;
	notice(socket: unknown, roomId: string, text: string): void;
	/** A user's profile changed: those who share a room with them get `user` `new`. */
	userChanged(userId: string): void;
	mintLinkToken(linkId: string): Promise<string>;
	/** Mints the token of an invite of `/remote invite` without an address, which binds a link at its first sign-in (bindInvite). */
	mintLinkInvite(roomId: string, by: string): Promise<string>;
	forgetLinkTokens(linkId: string): Promise<void>;
	/** Removes a user's webhooks, and closes the connections their calls' tokens signed in. */
	forgetWebhooks(userId: string): void;
	closeConnectionsOf(userId: string, reason: string): void;
	/** Sets the alarm no later than `at`. */
	wakeAt(at: number): Promise<void>;
	/** A new copy wakes its readers by push, as any new message does (§4.9). */
	pushFor(message: MessageSnapshot): void;
	/** A copied reaction set calls webhooks with the trigger `reactions`, as any new set does (§4.9.2). */
	reactionsFor(change: NonNullable<StoreMutationResult["reactions"]>): void;
	/** Whether the server may dial out now: not paused, not out of capacity. */
	mayDial(): boolean;
	/**
	 * The original of a copy that left this SQLite for a tier below, from its
	 * `ext.remote` as history serves it, for `client`'s reply to it: looked up
	 * as a post's `reply_to` is (Messages.needsOlderReference), charged to the
	 * client's history limits; undefined where there is nothing to look up or
	 * it is no copy.
	 */
	olderOriginal(client: FederationClient, messageId: string): Promise<{ server: string; originalId: string } | undefined>;
	/** The open sockets that owners opened here and signed in on (Federation.ownerSignIn): each socket, its ID, the owner's address, and whether the owner's `server` frame came. */
	ownerSockets(): Array<{ socket: unknown; id: string; server: string; ready: boolean }>;
	/** Notes on an owner's socket that its `server` frame came, so that a socket whose object slept since is taken up as it is (Federation.ownerFrame). */
	ownerReady(socket: unknown): void;
	/** Closes an owner's socket, as the host closes any of its sockets. */
	closeSocket(socket: unknown, code: number, reason: string): void;
	/** A `~private` notice in `roomId` to each connection of `userId`, if any. */
	noticeUser(userId: string, roomId: string, text: string): void;
}

/** Error names by code (§1.1), to pass an owner's error on to the mirror's user. */
const ERROR_NAMES: Record<number, ProtocolError["name"]> = {
	[-32700]: "parse_error", [-32600]: "invalid_request", [-32601]: "unsupported", [-32602]: "invalid_params",
	[-32603]: "internal_error", [-32001]: "denied", [-32002]: "retry_after", [-32003]: "too_large",
};
/** How long a forwarded write waits for the owner before its user is told to try again. */
const FORWARD_TIMEOUT_MS = 10_000;
/** How long an accepted new message or thread waits for its copy or mirror thread here before `retry_after`. */
const COPY_WAIT_MS = 30_000;
/** The members of a mirror room whose joins go to the owner again after the link came back to its room. */
const REMOTE_MEMBERS_LIMIT = 1_000;
/** The remote users of a link that a page of its leave of a room takes out of it. */
const REMOTE_MEMBERS_PAGE = 100;
/** The batches of a server's remote users removed (retire) before the rest wait for the next alarm. */
const RETIRE_BATCHES = 20;
/** How soon the alarm goes on removing a server's remote users. */
const RETIRE_PAUSE_MS = 1_000;
/** How long a mirror's `/remote revoke` waits at most for the link's leaves of the owner's rooms (leaveOwner). */
const LEAVE_WAIT_MS = 5_000;
/** The users' names forgotten at a time (forgetSent). */
const OWN_PAGE = 128;
/** How often at most a mirror compares the owner's members of its rooms with its own (rejoinMissing): a full listing of them. */
const MEMBERS_CHECK_MS = 60 * 60_000;
/** The rooms whose members a check asks for one at a time, where the owner's list of all left them out. */
const MEMBERS_CHECK_ROOMS = 20;
/** Joins, leaves and names the queue of one owner keeps while it cannot be reached (the oldest go first). */
const MAX_QUEUED = 200;
/** Writes sent to one owner whose records this mirror waits for (SentRequest; the oldest go first). */
const MAX_SENT = 200;
/** Of those, the most of one user's, so one user's writes never push another's out (Go's maxUserGrants). */
const MAX_SENT_PER_USER = 64;
/**
 * How long a sent write waits for its record: a week, as Go's aprond keeps
 * its grants (grantLifetime), so a mirror away for days still writes what
 * its users sent meanwhile when it reads the owner's log again.
 */
const SENT_TTL_MS = 7 * 86_400_000;
/** While anything is mirrored, the alarm reads every owner this often, in case a webhook call was lost. */
const MIRROR_CHECK_MS = 5 * 60_000;
/** After a connection that ended or could not be made: when the first of MAX_RETRIES tries comes, and how long one lasts that begins them anew (again). */
const RETRY_MS = 1_000;
const MAX_RETRIES = 4;
const STEADY_MS = 60_000;
/** How often one queued change, or one step of filling in a mirror room, may fail before the mirror goes on without it: about a day in all (triedAgain). */
const MAX_TRIES = 10;
const MAX_WAIT_MS = 86_400_000;
/** The longest that threads which come to be filled in wait for what failed before them. */
const REFILL_WAIT_MS = 60_000;
/** How long a record that the owner's webhook names may take to come live, before the mirror reads the log for it (wakeUp). */
const LIVE_WAIT_MS = 1_000;
/** How long a webhook call waits for the registration it may be of. */
const REGISTRATION_WAIT_MS = 3_000;
/** History pages a catch-up reads at a time. */
const HISTORY_PAGE = 100;
/** The IP key the server's own federation writes are charged to (they are `system` writes, which no posting limit counts). */
const FEDERATION_IP_KEY = "remote-federation";
/** Key prefix of what this mirror knows of its own users on each owner: their `user_id` there, and the name last sent. */
const OWN_KEY_PREFIX = "remote-own:";
/** A webhook call's or verification's `webhook-timestamp` may be this far from now (Standard Webhooks' tolerance). */
const WEBHOOK_TOLERANCE_SECONDS = 300;
/** The most bytes of a webhook call's body the wake route reads. */
export const WAKE_BODY_BYTES = 16 * 1024;
/** The path an owner calls this mirror's webhooks at, one key an owner (wakeKey). */
export const WAKE_ROUTE = "/remote/wake/";
/** The start of each token that `/remote accept` makes, which signs an owner in here. */
export const ACCEPT_TOKEN_PREFIX = "apron_link_";
/** The invites of `/remote accept` that no owner has used yet, kept at most (the oldest go first). */
const MAX_UNUSED_ACCEPTS = 16;
/** How long an owner that signed in here has to send its `server` frame. */
const GREETING_MS = 10_000;

/** This mirror's user as an owner knows them. */
interface OwnUser {
	/** Their `user_id` on the owner, from a `me` result or a record. */
	id?: string;
	/** The name last sent to the owner. */
	name?: string;
	sent?: boolean;
}

/** One owner server's connection, as this mirror holds it: one that this mirror dialed, or one that the owner opened (LinkConnection.inbound). */
interface Session {
	server: string;
	connection?: LinkConnection;
	/** A dial, or the start of a connection that the owner opened, until it has read what it missed. */
	connecting?: Promise<LinkConnection>;
	/** Work under way that keeps the connection open. */
	inflight: number;
	idle?: ReturnType<typeof setTimeout>;
	/** Without a webhook from the owner, the mirror stays connected (the recipe). */
	stay?: boolean;
	/** The webhook's registration under way: its calls can come before the `endpoint_id` that verifies them. */
	registering?: Promise<unknown>;
	/** The connection a `/remote revoke` leaves the owner's rooms on (leaveOwner): one the owner opened gets its answers here (ownerFrame). */
	leaving?: LinkConnection;
	/** The next try to connect or to go on (again), how many were made since a connection lasted, and when this one was made. */
	retry?: ReturnType<typeof setTimeout>;
	tries: number;
	since?: number;
}

/** Where a user object of an owner's lives here: this server's own user, or a remote user's key. */
type Place =
	| { own: string }
	| { server: string; remoteId: string; via?: string; peerId: string; name: string };

export class Federation {
	private readonly sessions = new Map<string, Session>();
	/** Each link's rooms, kept from the membership records that change them: for its webhook's records (linkRooms). */
	private readonly linkRoomCache = new Map<string, Set<string>>();
	/** The owner rooms a `/remote connect` is under way for. */
	private readonly connects = new Set<string>();

	constructor(private readonly host: FederationHost) {}

	private get store(): Store {
		return this.host.store;
	}

	private get remote(): RemoteStore {
		return this.host.store.remote!;
	}

	private now(): number {
		return Date.now();
	}

	// ─────────────────────────── commands ───────────────────────────

	/**
	 * `/remote invite` (owner): an invite of this room, for a mirror server
	 * whose admin runs `/remote connect` with it. Without an address, its
	 * token makes and binds the link at its first sign-in, to the address the
	 * mirror states there (bindInvite). With `address` (as before the
	 * recipe's Link connections), it joins this server's link for the mirror
	 * at that address to the room and its threads, making it first if there
	 * is none, and mints it a token. The invite comes in a code span.
	 */
	async invite(socket: unknown, client: FederationClient, request: RequestFrame, roomId: string, address?: string): Promise<void> {
		this.shareable(roomId);
		if (address === undefined) {
			const token = await this.host.mintLinkInvite(roomId, client.userId!);
			this.host.notice(socket, roomId, [
				"To mirror this room on another server, an admin there runs `/remote connect` with this invite. It holds a token that makes this server's link for that server when it first signs in, bound to the address it gives then; the link reads this room and writes in it as that server's users, so hand it over privately, and only to that server. `/remote unshare` here stops every mirror of this room; `/remote revoke <address>` stops one server's.",
				"`" + apronLink(this.host.self, { room: roomId, token }) + "`",
			].join("\n\n"));
			this.host.reply(socket, request, {});
			return;
		}
		const server = normalizeServerAddress(address);
		if (!server) throw usage("Address must be the mirror server's WebSocket URL, ws:// or wss://, such as wss://chat.example/ws");
		const linkId = await this.linkFor(server, roomId, client, usage);
		const token = await this.host.mintLinkToken(linkId);
		this.host.notice(socket, roomId, [
			`To mirror this room on ${server}, an admin there runs \`/remote connect\` with this invite. It holds a token of this server's link for that server (\`${linkId}\`), which reads this room and writes in it as that server's users, so hand it over privately. \`/remote unshare\` here stops every mirror of this room; \`/remote revoke ${server}\` stops that server's.`,
			"`" + apronLink(this.host.self, { room: roomId, token }) + "`",
		].join("\n\n"));
		this.host.reply(socket, request, {});
	}

	/** Refuses a room this server can't share: one that mirrors another server's, a thread, or an unknown one. */
	private shareable(roomId: string, refuse: (text: string) => ProtocolError = usage): void {
		if (this.mirrorOf(roomId)) throw refuse("This room mirrors another server's room; invite to the room there");
		const room = this.store.rooms.get(roomId, this.now());
		if (!room) throw refuse("Unknown room");
		if (room.parent_room_id !== undefined) throw refuse("Invite to the thread's room; its threads come with it");
	}

	/**
	 * This server's link for the mirror at `server`, made if there is none,
	 * joined to `roomId` and its threads: refused for this server's own
	 * address, one whose host and port cannot end a `user_id`, or one whose
	 * host and port another link has (their remote users would get the same
	 * `user_id`s).
	 */
	private async linkFor(server: string, roomId: string, actor: { ipKey: string; userId?: string }, refuse: (text: string) => ProtocolError): Promise<string> {
		if (server === this.host.self) throw refuse("That is this server's own address");
		if (!authorityFitsId(addressAuthority(server))) throw refuse(`Host of ${server} cannot end a user_id, so its users could have none here`);
		this.shareable(roomId, refuse);
		const links = this.remote.links(this.now());
		let linkId = Object.entries(links).find(([, link]) => link.server === server)?.[0];
		const clash = Object.entries(links).find(([id, link]) => id !== linkId && addressAuthority(link.server) === addressAuthority(server));
		if (clash) throw refuse(`Link \`${clash[0]}\` is already bound to ${clash[1].server}, on the same host and port`);
		// Shared again: the server's remote users that a new link makes stay.
		this.keepServer(server);
		if (linkId === undefined) {
			await this.host.runMutation(async () => {
				const created = this.remote.createLink({ server, name: `Link bot for ${addressAuthority(server)}`.slice(0, 64), roomId, now: this.now(), ipKey: actor.ipKey });
				linkId = created.userId;
				for (const record of created.broadcasts) this.host.broadcastRecord(record);
			});
		}
		await this.share(linkId!, roomId, actor);
		return linkId!;
	}

	/**
	 * The first sign-in with the token of an invite of `/remote invite`
	 * without an address (the recipe's Links): binds this server's link to
	 * the address the mirror states in `ext.remote.server`, making the link
	 * if there is none, and joins it to the invite's room, as the admin who
	 * made the invite. The link's ID; refused as `/remote invite <address>`
	 * would refuse the address, or when the room can't be shared any more.
	 */
	async bindInvite(invite: { room: string; by: string }, params: Record<string, unknown>, ipKey: string): Promise<string> {
		const stated = remoteOf(params)?.server;
		const server = typeof stated === "string" ? normalizeServerAddress(stated) : undefined;
		if (server === undefined) throw { name: "invalid_params", message: "ext.remote.server must be the mirror's WebSocket address, ws:// or wss://" } satisfies ProtocolError;
		const linkId = await this.linkFor(server, invite.room, { ipKey, ...(this.store.accounts.get(invite.by) ? { userId: invite.by } : {}) }, (text) => ({ name: "denied", message: text }));
		console.log(JSON.stringify({ event: "remote_link_bound", server, link: linkId, room_id: invite.room }));
		return linkId;
	}

	/**
	 * `/remote connect <invite>` (mirror): dials the invite's owner, signs in
	 * as its link for this server, checks the link is bound to this server,
	 * reads the room, and makes the mirror room: the owner's title and
	 * description, private exactly when the owner's room is, `ext.remote`
	 * the owner's room, with the admin in it. It starts at the owner's latest
	 * record; older ones are not copied. The mirror's own connection then
	 * brings its members and threads (fill), as any later connection does if
	 * that one is cut off. A room this server mirrors already (not stopped)
	 * is mirrored again with the invite's token, from where it stopped
	 * (resumeRoom): after a `/remote revoke` here, the owner's refusal of the
	 * token, or with a new invite while it still signs in.
	 */
	async connect(socket: unknown, client: FederationClient, request: RequestFrame, link: string): Promise<void> {
		const invite = parseInvite(link);
		if (!invite) throw usage("Invite must be a link from /remote invite on the owner, with server, room and token");
		if (invite.server === this.host.self) throw usage("That invite is this server's own");
		// One at a time for a room: another would make a second mirror room of it.
		const claim = `${invite.server} ${invite.room}`;
		if (this.connects.has(claim)) throw usage("This server is connecting to that room already");
		this.connects.add(claim);
		try {
			const mirrored = this.remote.mirror(this.now()).rooms.find((room) => room.server === invite.server && room.owner_room === invite.room && !room.unshared);
			if (mirrored) await this.resumeRoom(socket, request, invite, mirrored);
			else await this.connectRoom(socket, client, request, invite);
		} finally {
			this.connects.delete(claim);
		}
	}

	/**
	 * Dials an invite's owner and signs in with its token, checks the link
	 * is bound to this server, and reads the owner's room and how far its
	 * log goes: the room's record, which the link must be in.
	 */
	private async readInvite(invite: { server: string; room: string; token: string }): Promise<{ owned: Record<string, unknown>; latest: number }> {
		let connection: LinkConnection | undefined;
		try {
			connection = await LinkConnection.open(invite.server, invite.token, { self: this.host.self });
			// How far the owner's log goes, before the room is listed: the room's own latest record says nothing of its threads'.
			const latest = Number((await connection.call("history", { limit: 1 }, `mirror-connect-log:${this.now()}`)).result?.latest_log_id) || 0;
			const listed = await connection.call("room_list", { room_id: invite.room }, `mirror-connect:${this.now()}`);
			if (listed.error) throw new Error(listed.error.message ?? `error ${listed.error.code}`);
			// Not one it sees without being in it: the mirror room would stop as soon as it reads (checkRooms).
			const owned = (listed.result?.joined as Array<Record<string, unknown>> | undefined)?.find((room) => room?.room_id === invite.room);
			if (!owned) throw new Error("the link is not in that room");
			return { owned, latest };
		} catch (error) {
			throw usage(`Could not connect to ${invite.server}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200));
		} finally {
			connection?.close();
		}
	}

	/**
	 * `/remote connect` of a room this server mirrors already: the owner's
	 * token is the invite's from now on (after a `/remote revoke` here, or a
	 * refusal there, or in place of one that still signs in), and the mirror
	 * room goes on from where the mirror stopped reading, as Go's `aprond`
	 * mirrors a room again. The owner may have forgotten this server's users
	 * meanwhile: their names go to it again (forgetSent), and the next
	 * connection compares its members with this server's (rejoinMissing).
	 */
	private async resumeRoom(socket: unknown, request: RequestFrame, invite: { server: string; room: string; token: string }, room: MirrorRoom): Promise<void> {
		const { owned } = await this.readInvite(invite);
		const server = invite.server;
		// The connection signed in with the token before (if any) goes; the next signs in with this one.
		const session = this.session(server);
		const old = session.connection;
		session.connection = undefined;
		old?.close();
		session.tries = 0;
		this.keepServer(server);
		this.updateServer(server, (entry) => {
			entry.token = invite.token;
			delete entry.refused;
			delete entry.members_checked;
		});
		// The owner's members come again, as into a new room: their remote users may have gone here meanwhile (retire).
		this.membersStale(server);
		await this.forgetSent(server);
		await this.host.wakeAt(this.now() + MIRROR_CHECK_MS);
		this.visit(server);
		const title = typeof owned.title === "string" && owned.title.trim() ? owned.title : addressAuthority(server);
		console.log(JSON.stringify({ event: "remote_mirror_resumed", server, owner_room: invite.room, room_id: room.room_id }));
		this.host.notice(socket, room.room_id, `Mirroring ${title} from ${addressAuthority(server)} again in room \`${room.room_id}\`, from where it stopped.`);
		this.host.reply(socket, request, {});
	}

	private async connectRoom(socket: unknown, client: FederationClient, request: RequestFrame, invite: { server: string; room: string; token: string }): Promise<void> {
		const { owned, latest } = await this.readInvite(invite);
		// Mirrored again: the owner's users that the new mirror room copies stay.
		this.keepServer(invite.server);
		const room = await this.makeMirrorRoom(invite.server, owned, latest, client as FederationClient & { userId: string }, invite.token);
		if (!room) throw { name: "internal_error", message: "Mirror room was not created" } satisfies ProtocolError;
		// Its users' names go to the owner again, which may have forgotten them.
		await this.forgetSent(invite.server);
		await this.host.wakeAt(this.now() + MIRROR_CHECK_MS);
		await withTimeout(this.fill(invite.server), FORWARD_TIMEOUT_MS).catch(() => undefined);
		void this.flushQueue(invite.server);
		const filling = this.fillingOf(room.room_id);
		const owner = addressAuthority(invite.server);
		this.host.notice(socket, room.room_id, `${mirroringText(room, invite.server)}${filling && !filling.listed ? ` Its members and threads come once ${owner} can be reached.` : ""}`);
		this.host.reply(socket, request, {});
	}

	/**
	 * Makes the mirror room of the owner `server`'s room `owned` (its record
	 * from a `room_list`), unless one is mirrored already: the owner's title
	 * and description, private exactly when the owner's room is, `ext.remote`
	 * the owner's room, with `creator` in it. It starts at the owner's latest
	 * record, `latest` or the room's own; older ones are not copied. With
	 * `token`, the link's token there is that one. The mirror's connection
	 * then brings its members and threads (fill).
	 */
	private async makeMirrorRoom(server: string, owned: Record<string, unknown>, latest: number, creator: { userId: string; name?: string; ipKey: string }, token?: string): Promise<RoomRecord | undefined> {
		const ownerRoom = String(owned.room_id);
		const title = typeof owned.title === "string" && owned.title.trim() ? owned.title : addressAuthority(server);
		const description = typeof owned.description === "string" && owned.description ? owned.description : undefined;
		const isPrivate = owned.private === true;
		const start = Math.max(latest, Number(owned.latest_log_id) || 0);
		let room: RoomRecord | undefined;
		await this.host.runMutation(async () => {
			// Made meanwhile, by another read of the owner's rooms.
			if (this.localRoom(this.remote.mirror(this.now()), server, ownerRoom)) return;
			const result = this.store.messages.mutate({
				userId: creator.userId, tier: "registered", ipKey: creator.ipKey, method: "room_set", now: this.now(),
				params: { title, ...(description !== undefined ? { description } : {}), ...(isPrivate ? { private: true } : {}) },
				identity: { user_id: creator.userId, ...(creator.name ? { name: creator.name } : {}), tier: "registered" },
				remote: { room: { server, room_id: ownerRoom } },
			});
			room = result.room;
			if (!room) return;
			this.host.roomCreated(creator.userId, room, result.membership);
			// In the same step, so no room is left that says it mirrors one and does not.
			const state = this.remote.mirror(this.now());
			const entry = state.servers[server] ??= { token: token ?? "", cursor: start };
			if (token !== undefined) {
				entry.token = token;
				delete entry.refused;
			}
			// A new room (after a revoke, say) has none of this server's users there: the next connection looks.
			delete entry.members_checked;
			// With no room mirrored there, what was logged since this mirror last read is of no use to it.
			if (!state.rooms.some((other) => other.server === server && !other.unshared)) entry.cursor = Math.max(entry.cursor, start);
			state.rooms.push({ room_id: room.room_id, server, owner_room: ownerRoom, start, threads: {}, filling: { read: start } });
			this.remote.setMirror(state, this.now());
			this.queueChange(server, { user_id: creator.userId, owner_room: ownerRoom, joined: true });
		});
		return room;
	}

	/**
	 * `/remote accept` (mirror): an invite for an owner that will connect
	 * here (the recipe's Setting up, from the mirror): this server's address
	 * and a new token, kept until `/remote revoke`, which signs that owner in
	 * (ownerSignIn), bound to the address it gives the first time. Each room
	 * its link has joined there then gets a mirror room, with the admin who
	 * ran this as its creator, who is told of it here.
	 */
	async accept(socket: unknown, client: FederationClient, request: RequestFrame, roomId: string): Promise<void> {
		const token = ACCEPT_TOKEN_PREFIX + base64Url(crypto.getRandomValues(new Uint8Array(32)));
		const state = this.remote.mirror(this.now());
		const accepts = [...state.accepts ?? [], { token, by: client.userId!, room: roomId, at: this.now() }];
		const unused = accepts.filter((entry) => entry.server === undefined);
		const dropped = new Set(unused.slice(0, Math.max(0, unused.length - MAX_UNUSED_ACCEPTS)));
		state.accepts = accepts.filter((entry) => !dropped.has(entry));
		this.remote.setMirror(state, this.now());
		this.host.notice(socket, roomId, [
			"To mirror another server's rooms here, an admin there runs `/remote connect` with this invite in each room to share, or puts it in that server's configuration (such as ssh-chat's `--apron-link`). That server then connects here, and each room it shares gets a mirror room here, with you in it; you're told of each in this room. The invite holds a token that signs that server in here as the owner of those rooms, so hand it over privately. `/remote revoke <address>` stops it once that server has connected.",
			"`" + acceptInvite(this.host.self, token) + "`",
		].join("\n\n"));
		this.host.reply(socket, request, {});
	}

	/**
	 * `/remote unshare`: in a mirror room, the link leaves the owner's room,
	 * and the mirror room takes no more writes (it stays, with its copies);
	 * in a room this server shares, every link leaves it and its threads.
	 */
	async unshare(socket: unknown, client: FederationClient, request: RequestFrame, roomId: string): Promise<void> {
		const mirror = this.mirrorOf(roomId);
		if (mirror) {
			let told = true;
			try {
				const connection = await withTimeout(this.ensure(mirror.room.server), FORWARD_TIMEOUT_MS);
				const left = await connection.call("room_leave", { room_id: mirror.ownerRoom }, await requestId(`unshare:${mirror.ownerRoom}:${this.now()}`));
				if (left.error) told = false;
			} catch {
				told = false;
			}
			this.stop(mirror.room.server, mirror.ownerRoom);
			this.host.notice(socket, roomId, `This ${mirror.thread ? "thread" : "room"} no longer mirrors ${addressAuthority(mirror.room.server)}; it keeps its copies and takes no more writes.${told ? "" : " The owner could not be told now; its link stays in the room there until an admin there removes it."}`);
			this.host.reply(socket, request, {});
			return;
		}
		const removed: string[] = [];
		const threads = this.remote.threadsOf(roomId, this.now());
		for (const [linkId, link] of Object.entries(this.remote.links(this.now()))) {
			let left = false;
			for (const room of [...threads, roomId]) {
				if (!this.isMember(room, linkId)) continue;
				await this.host.runMutation(async () => {
					if (this.host.changeMemberNow({ userId: linkId, roomId: room, join: false, ipKey: client.ipKey, actorId: client.userId })) left ||= room === roomId;
				});
			}
			if (left) removed.push(link.server);
		}
		this.host.notice(socket, roomId, removed.length ? `This room is no longer shared with ${removed.join(", ")}.` : "This room is not shared.");
		this.host.reply(socket, request, {});
	}

	/**
	 * `/remote revoke <address>`: the link bound to that address loses its
	 * tokens and webhook, and its connections close (its account stays); an
	 * owner at that address that this server mirrors loses its token here,
	 * and its `/remote accept` invites, and its connection closes, whichever
	 * server opened it, after the link leaves the owner's rooms there
	 * (leaveOwner), until a new `/remote connect` or `/remote accept`; and
	 * the remote users of that server leave every room and go (retire),
	 * their posts staying.
	 */
	async revoke(socket: unknown, request: RequestFrame, roomId: string, address: string): Promise<void> {
		const server = normalizeServerAddress(address);
		const linkId = server === undefined ? undefined : Object.entries(this.remote.links(this.now())).find(([, link]) => link.server === server)?.[0];
		const before = this.remote.mirror(this.now());
		const mirrored = server !== undefined && (before.servers[server] !== undefined || !!before.accepts?.some((entry) => entry.server === server));
		if (server === undefined || (linkId === undefined && !mirrored)) throw usage(`Nothing is shared with ${address}`.slice(0, 200));
		const done: string[] = [];
		if (linkId !== undefined) {
			await this.host.forgetLinkTokens(linkId);
			this.host.forgetWebhooks(linkId);
			this.host.closeConnectionsOf(linkId, "This link was revoked");
			done.push(`Revoked the link \`${linkId}\` for ${server}: its tokens no longer sign in. Its account and its remote users' posts stay; its remote users leave their rooms and are removed.`);
		}
		if (mirrored) {
			const session = this.sessions.get(server);
			const connection = session?.connection;
			// Its frames apply no more (onFrame), nor does its close.
			if (session) {
				session.connection = undefined;
				if (connection?.open) session.leaving = connection;
			}
			const state = this.remote.mirror(this.now());
			if (state.servers[server]) {
				state.servers[server].token = "";
				delete state.servers[server].accepted;
				delete state.servers[server].members_checked;
			}
			if (state.accepts) state.accepts = state.accepts.filter((entry) => entry.server !== server);
			this.remote.setMirror(state, this.now());
			void this.leaveOwner(server, connection);
			void this.forgetSent(server);
			done.push(`This server no longer signs in to ${server}, nor lets it sign in here as an owner; its mirror rooms keep their copies until a new \`/remote connect\` or \`/remote accept\`, and its users there leave them and are removed.`);
		}
		this.host.notice(socket, roomId, done.join("\n\n"));
		this.host.reply(socket, request, {});
		void this.retire(server);
	}

	/**
	 * Tells an owner that this server stops mirroring it (`/remote revoke`),
	 * best effort, while `connection` is still open: the link leaves each
	 * owner room and thread it mirrors (`room_leave` without `ext.remote`),
	 * as an owner that keeps no state of its own (ssh-chat) has no other
	 * way to know, and an Apron owner takes it as the end of the share
	 * there. At most LEAVE_WAIT_MS, then the connection closes; with none
	 * open, nothing is sent.
	 */
	private async leaveOwner(server: string, connection: LinkConnection | undefined): Promise<void> {
		if (!connection?.open) return connection?.close();
		const rooms = this.remote.mirror(this.now()).rooms.filter((room) => room.server === server && !room.unshared);
		// Threads first: a room's leave can take its threads with it.
		const ownerRooms = [...rooms.flatMap((room) => Object.keys(room.threads).filter((id) => !room.stopped?.includes(id))), ...rooms.map((room) => room.owner_room)];
		try {
			await withTimeout((async () => {
				for (const ownerRoom of ownerRooms) {
					const answer = await connection.call("room_leave", { room_id: ownerRoom }, await requestId(`mirror-revoke:${ownerRoom}:${this.now()}`));
					if (answer.error) console.warn(JSON.stringify({ event: "remote_revoke_leave_refused", server, owner_room: ownerRoom, error: answer.error.message ?? answer.error.code }));
				}
			})(), LEAVE_WAIT_MS);
		} catch (error) {
			console.warn(JSON.stringify({ event: "remote_revoke_leave_failed", server, error: message(error) }));
		} finally {
			const session = this.sessions.get(server);
			if (session?.leaving === connection) session.leaving = undefined;
			connection.close("This link was revoked");
		}
	}

	/**
	 * Forgets which of this server's users' names an owner has had
	 * (sendProfile), so each goes to it again with their next write or
	 * join: the owner may have forgotten them (a revoke, a refusal, a new
	 * invite, or one that keeps remote users in memory alone).
	 */
	private async forgetSent(server: string): Promise<void> {
		const prefix = `${OWN_KEY_PREFIX}${server}|`;
		try {
			for (;;) {
				const page = await this.store.meter.foreground({ reads: OWN_PAGE }, () => this.host.storage.list<OwnUser>({ prefix, limit: OWN_PAGE }));
				const keys = [...page.keys()];
				if (!keys.length) return;
				await this.store.meter.foreground({ writes: keys.length }, () => this.host.storage.delete(keys));
				if (keys.length < OWN_PAGE) return;
			}
		} catch (error) {
			console.warn(JSON.stringify({ event: "remote_names_not_forgotten", server, error: message(error) }));
		}
	}

	/**
	 * The owner refused this mirror's sign-in for good (SignInRefused: its
	 * answer, not a lost connection or `retry_after`), as when it revoked
	 * the link: the mirror role ends there, as Go's `aprond` ends it. The
	 * token is forgotten (`refused` notes when), the mirror rooms keep their
	 * copies and say so, and a new `/remote connect` mirrors them again from
	 * where they stopped (resumeRoom). The owner's users here go once this
	 * server's link to it is in no room either (retireIfDone): the owner is
	 * where they are known, and a new link makes them again.
	 */
	private refused(server: string, error: SignInRefused): void {
		const state = this.remote.mirror(this.now());
		if (!state.servers[server]?.token) return;
		this.updateServer(server, (entry) => {
			entry.token = "";
			entry.refused = this.now();
			delete entry.members_checked;
		});
		console.warn(JSON.stringify({ event: "remote_mirror_refused", server, code: error.code, error: error.message }));
		void this.forgetSent(server);
		for (const room of state.rooms.filter((candidate) => candidate.server === server && !candidate.unshared && this.store.rooms.get(candidate.room_id, this.now()))) {
			this.stoppedNotice(room.room_id, `This room no longer mirrors ${addressAuthority(server)}, which refused this server's sign-in. A new \`/remote connect\` or \`/remote accept\` mirrors it again from where it stopped.`);
		}
		this.retireIfDone(server);
	}

	// ─────────────────────────── retiring a server's remote users ───────────────────────────

	/**
	 * Removes the remote users of `server` (remoteOwner) once neither its
	 * link nor this server's mirror of it goes on: the link is in no room,
	 * and no mirror room of it is still mirrored with a token. A link merely
	 * disconnected, or a mirror that cannot reach its owner now, goes on.
	 */
	private retireIfDone(server: string): void {
		const state = this.remote.mirror(this.now());
		if (state.servers[server]?.token && state.rooms.some((room) => room.server === server && !room.unshared)) return;
		const linkId = Object.entries(this.remote.links(this.now())).find(([, link]) => link.server === server)?.[0];
		if (linkId !== undefined && (this.store.accounts.get(linkId)?.rooms.length ?? 0) > 0) return;
		void this.retire(server);
	}

	/**
	 * Removes every remote user of `server` (Store retireUsers): each leaves
	 * its rooms (logged leaves by the server, delivered to their members), and
	 * its rows go; its posts stay. Noted first (`_meta` `remote_retiring`), and
	 * done RETIRE_BATCHES batches at a time, each a mutation of its own, the
	 * rest on the next alarm, so an eviction part way, or many remote users,
	 * finish later. A new `/remote invite` or `/remote connect` of the server
	 * stops it (keepServer), so the users that a new link makes stay.
	 */
	async retire(server: string): Promise<void> {
		try {
			this.remote.noteRetiring(server, false, this.now());
			// The owner's members in its mirror rooms here go: a later connection takes them from the owner again.
			this.membersStale(server);
		} catch (error) {
			console.warn(JSON.stringify({ event: "remote_retire_failed", server, error: message(error) }));
			return;
		}
		await this.drainRetiring();
	}

	/**
	 * This mirror's copy of the owner's members of its rooms and threads of
	 * `server` is stale (its remote users retired, or the mirror resumed):
	 * each is to ask the owner for again (askMembers), as a new room's fill
	 * does, on the next connection, and its members join anew as remote users.
	 */
	private membersStale(server: string, only?: (ownerRoom: string) => boolean): void {
		for (const room of this.remote.mirror(this.now()).rooms.filter((candidate) => candidate.server === server && !candidate.unshared)) {
			const ownerRooms = [room.owner_room, ...Object.keys(room.threads).filter((id) => !room.stopped?.includes(id))].filter((id) => !only || only(id));
			if (!ownerRooms.length) continue;
			this.changeRoom(room.room_id, (state) => {
				for (const ownerRoom of ownerRooms) (state.members ??= {})[ownerRoom] ??= {};
			});
		}
	}

	/** Stops removing `server`'s remote users (retire): it is linked or mirrored again. */
	private keepServer(server: string): void {
		if (this.remote.retiring(this.now()).includes(server)) this.remote.noteRetiring(server, true, this.now());
	}

	private draining: Promise<void> | undefined;

	/** Goes on removing the remote users of the servers noted (retire), RETIRE_BATCHES batches in all, then on the alarm. */
	private drainRetiring(): Promise<void> {
		this.draining ??= (async () => {
			let batches = 0;
			try {
				for (const server of this.remote.retiring(this.now())) {
					let more = true;
					while (more && batches < RETIRE_BATCHES && this.remote.retiring(this.now()).includes(server)) {
						batches += 1;
						await this.host.runMutation(async () => {
							if (!this.remote.retiring(this.now()).includes(server)) return;
							const result = this.remote.retireUsers(server, this.now());
							this.host.remoteUsersLeft(result.broadcasts, result.rooms);
							more = result.more;
						});
					}
					if (!more) {
						this.remote.noteRetiring(server, true, this.now());
						console.log(JSON.stringify({ event: "remote_users_retired", server }));
					}
					if (batches >= RETIRE_BATCHES) break;
				}
				if (this.remote.retiring(this.now()).length) await this.host.wakeAt(this.now() + RETIRE_PAUSE_MS);
			} catch (error) {
				console.warn(JSON.stringify({ event: "remote_retire_failed", error: message(error) }));
				await this.host.wakeAt(this.now() + MIRROR_CHECK_MS).catch(() => undefined);
			} finally {
				this.draining = undefined;
			}
		})();
		return this.draining;
	}

	/**
	 * `/remote list`: the links and the rooms each shares; each owner this
	 * server mirrors, with who opens the connection and whether one is open;
	 * the mirror rooms; and the `/remote accept` invites not used yet.
	 */
	list(socket: unknown, request: RequestFrame, roomId: string): void {
		const now = this.now();
		const lines: string[] = [];
		for (const [linkId, link] of Object.entries(this.remote.links(now))) {
			const rooms = this.store.accounts.get(linkId)?.rooms ?? [];
			lines.push(`- Shared with ${link.server}: link \`${linkId}\`, in ${rooms.length ? rooms.map((room) => `\`${room}\``).join(", ") : "no rooms"}`);
		}
		const state = this.remote.mirror(now);
		this.revive();
		for (const [server, entry] of Object.entries(state.servers)) {
			const connection = this.sessions.get(server)?.connection;
			const open = connection?.open ? (connection.inbound ? "connected, by it" : "connected, by this server") : "not connected";
			lines.push(`- Owner ${server}: ${entry.accepted ? "connects here" : "this server connects"}; ${entry.token ? open : entry.refused ? "refused" : "revoked"}`);
		}
		for (const room of state.rooms) {
			const server = state.servers[room.server];
			const stopped = Object.keys(room.threads).filter((thread) => room.stopped?.includes(thread)).length;
			lines.push(`- Mirror of \`${room.owner_room}\` on ${room.server}: room \`${room.room_id}\`${room.unshared ? " (stopped)" : ""}, ${Object.keys(room.threads).length} threads${stopped ? ` (${stopped} stopped)` : ""}; read through log ID ${server?.cursor ?? 0}${server?.token ? "" : server?.refused ? ", refused" : ", revoked"}${this.sessions.get(room.server)?.connection?.open ? ", connected" : ""}`);
		}
		const unused = (state.accepts ?? []).filter((entry) => entry.server === undefined).length;
		if (unused) lines.push(`- ${unused === 1 ? "1 invite" : `${unused} invites`} of \`/remote accept\` not used yet`);
		this.host.notice(socket, roomId, lines.length ? lines.join("\n") : "Nothing is shared. `/remote invite` in a room shares it; `/remote connect <invite>` mirrors one; `/remote accept` makes an invite for another server that connects here and shares its rooms.");
		this.host.reply(socket, request, {});
	}

	// ─────────────────────────── owner ───────────────────────────

	/** The server a link account is bound to, or undefined for anyone else. */
	linkServer(userId: string | undefined): string | undefined {
		if (userId === undefined) return undefined;
		const links = this.remote.links(this.now());
		return Object.hasOwn(links, userId) ? links[userId].server : undefined;
	}

	/** The rooms a link is in, from memory once read (for its webhook's records). */
	linkRooms(linkId: string): Set<string> {
		let rooms = this.linkRoomCache.get(linkId);
		if (!rooms) {
			rooms = new Set(this.store.accounts.get(linkId)?.rooms ?? []);
			this.linkRoomCache.set(linkId, rooms);
		}
		return rooms;
	}

	private isMember(roomId: string, userId: string): boolean {
		return this.store.rooms.member(roomId, userId, this.now()) !== null;
	}

	/**
	 * Shares a room with a link: the link joins it, and each of its threads
	 * (every member of a room here sees its threads), and the room and its
	 * threads list the link's server in `ext.remote.links`. Idempotent.
	 */
	private async share(linkId: string, roomId: string, actor: { ipKey: string; userId?: string }): Promise<void> {
		const rooms = [roomId, ...this.remote.threadsOf(roomId, this.now())];
		for (const room of rooms) {
			if (this.isMember(room, linkId)) continue;
			await this.host.runMutation(async () => {
				try {
					this.host.changeMemberNow({ userId: linkId, roomId: room, join: true, ipKey: actor.ipKey, ...(actor.userId !== undefined && room === roomId ? { actorId: actor.userId } : { system: true }) });
				} catch (error) {
					console.warn(JSON.stringify({ event: "remote_link_join_failed", link: linkId, room_id: room, error: message(error) }));
				}
			});
		}
		for (const room of rooms) await this.syncLinks(room);
	}

	/**
	 * Sets a room's `ext.remote.links` to the servers of the links in it
	 * now, or in its parent for a thread (a thread carries its room's
	 * links), when they differ: a server save, logged as a room record. A
	 * mirror room, and its threads, leave out the link to the owner that
	 * hosts it, which its `server` names already: it has `links` only when
	 * it is shared on (as Go's LinkRoom.Hosted is not counted).
	 */
	async syncLinks(roomId: string): Promise<void> {
		const room = this.store.rooms.get(roomId, this.now());
		if (!room) return;
		const holder = room.parent_room_id ?? room.room_id;
		const host = this.mirrorOf(holder)?.room.server;
		const links = Object.entries(this.remote.links(this.now()))
			.filter(([linkId, link]) => !(host !== undefined && sameAddress(link.server, host)) && this.isMember(holder, linkId) && (holder === roomId || this.isMember(roomId, linkId)))
			.map(([, link]) => link.server).sort();
		const current = remoteOf(room);
		const before = Array.isArray(current?.links) ? [...current.links].sort() : [];
		if (JSON.stringify(before) === JSON.stringify(links)) return;
		const { links: _links, ...rest } = current ?? {};
		void _links;
		const next: Record<string, unknown> = { ...rest, ...(links.length ? { links } : {}) };
		await this.host.runMutation(async () => {
			// A thread that emptied meanwhile (the link was its last member) is gone, links and all.
			if (!this.store.rooms.get(roomId, this.now())) return;
			const result = this.store.messages.mutate({
				userId: "~room", ipKey: FEDERATION_IP_KEY, method: "room_set", now: this.now(), system: true,
				params: { room_id: roomId }, identity: { user_id: "~room" },
				remote: { room: Object.keys(next).length ? next : null },
			});
			if (result.room) this.host.roomChanged(result.room);
		});
	}

	/**
	 * Owner hook, in the mutation that made a thread of `parentId`, before
	 * its result: each link in the parent joins it, so its mirrors read it
	 * from its first record on. The thread carries the parent's links from
	 * its creation (threadRemote).
	 */
	threadCreated(threadId: string, parentId: string): void {
		for (const linkId of Object.keys(this.remote.links(this.now()))) {
			if (!this.isMember(parentId, linkId)) continue;
			try {
				this.host.changeMemberNow({ userId: linkId, roomId: threadId, join: true, ipKey: FEDERATION_IP_KEY, system: true });
			} catch (error) {
				console.warn(JSON.stringify({ event: "remote_link_join_failed", link: linkId, room_id: threadId, error: message(error) }));
			}
		}
	}

	/** The `ext.remote` a new thread of `parentId` starts with: the parent's links, if any. */
	threadRemote(parentId: string): Record<string, unknown> | undefined {
		const links = remoteOf(this.store.rooms.get(parentId, this.now()))?.links;
		return Array.isArray(links) && links.length ? { links: [...links] } : undefined;
	}

	/**
	 * Hook, after any record is delivered (index.ts deliver): an owner's
	 * link joining or leaving a room, and a mirror's local membership
	 * changes, which go to the owner.
	 */
	onRecord(record: { method: string; params: Record<string, unknown> }): void {
		if (record.method !== "membership") return;
		this.ownerMembership(record.params);
		this.forwardMembership(record.params);
	}

	/**
	 * Owner: a membership record of a link. Joining a top-level room shares
	 * the room (its threads and links); leaving a room, by itself or by a
	 * removal, takes its remote users out of the room and its threads (not
	 * as removals: they may come back with the link), and the link out of
	 * the threads of a room it left, and drops the room's link.
	 */
	private ownerMembership(record: Record<string, unknown>): void {
		const roomId = record.room_id;
		if (typeof roomId !== "string") return;
		for (const member of (record.members as Array<Record<string, unknown>> | undefined) ?? []) {
			const user = member.user as Record<string, unknown> | undefined;
			const linkId = user?.user_id;
			if (typeof linkId !== "string" || !isLinkUser(user)) continue;
			const server = this.linkServer(linkId);
			if (server === undefined) continue;
			const joined = member.joined !== false;
			const rooms = this.linkRoomCache.get(linkId);
			if (rooms) {
				if (joined) rooms.add(roomId);
				else rooms.delete(roomId);
			}
			// After the mutation that logged it (this hook runs inside it).
			void (async () => {
				const room = this.store.rooms.get(roomId, this.now());
				if (joined) {
					if (room && room.parent_room_id === undefined) await this.share(linkId, roomId, { ipKey: FEDERATION_IP_KEY });
					else await this.syncLinks(roomId);
					return;
				}
				// Invited back meanwhile, it and its remote users stay.
				const gone = () => !this.isMember(roomId, linkId);
				const threads = room && room.parent_room_id === undefined ? this.remote.threadsOf(roomId, this.now()) : [];
				for (const thread of threads) {
					if (!this.isMember(thread, linkId)) continue;
					await this.host.runMutation(async () => {
						if (gone() && this.store.rooms.get(thread, this.now())) this.host.changeMemberNow({ userId: linkId, roomId: thread, join: false, ipKey: FEDERATION_IP_KEY, system: true });
					});
				}
				// Page by page, each read finding those still in the room, however many members it has.
				for (const target of [roomId, ...threads]) {
					while (gone()) {
						const users = this.store.remote!.ownerMembers(server, target, REMOTE_MEMBERS_PAGE, this.now());
						let left = false;
						for (const userId of users) {
							await this.host.runMutation(async () => {
								if (gone() && this.store.rooms.get(target, this.now())) left = this.host.changeMemberNow({ userId, roomId: target, join: false, ipKey: FEDERATION_IP_KEY, system: true }) || left;
							});
						}
						if (!left) break;
					}
				}
				for (const target of [roomId, ...threads]) await this.syncLinks(target);
				// In no room any more: its remote users go, unless this server still mirrors that server's rooms.
				if (gone() && !(this.store.accounts.get(linkId)?.rooms.length)) this.retireIfDone(server);
			})().catch((error) => {
				console.warn(JSON.stringify({ event: "remote_link_change_failed", link: linkId, room_id: roomId, error: message(error) }));
			});
		}
	}

	// ─────────────────────────── mirror: state ───────────────────────────

	/** The mirror room (or a thread of one) that `roomId` is, with the owner's room or thread it shows. */
	mirrorOf(roomId: string): { room: MirrorRoom; ownerRoom: string; thread: boolean; stopped: boolean } | undefined {
		for (const room of this.remote.mirror(this.now()).rooms) {
			if (room.room_id === roomId) return { room, ownerRoom: room.owner_room, thread: false, stopped: !!room.unshared };
			const thread = Object.entries(room.threads).find(([, local]) => local === roomId);
			if (thread) return { room, ownerRoom: thread[0], thread: true, stopped: !!room.unshared || !!room.stopped?.includes(thread[0]) };
		}
		return undefined;
	}

	/** The local room for the owner `server`'s room or thread that is still mirrored, with its mirror room; `stopped`: a thread that is not, too. */
	private localRoom(state: MirrorState, server: string, ownerRoom: string, stopped = false): { roomId: string; mirror: MirrorRoom } | undefined {
		for (const mirror of state.rooms) {
			if (mirror.server !== server || mirror.unshared) continue;
			if (mirror.owner_room === ownerRoom) return { roomId: mirror.room_id, mirror };
			if (mirror.threads[ownerRoom] && (stopped || !mirror.stopped?.includes(ownerRoom))) return { roomId: mirror.threads[ownerRoom], mirror };
		}
		return undefined;
	}

	/** The owners this server still mirrors a room of, with a token to sign in with. */
	private owners(): string[] {
		const state = this.remote.mirror(this.now());
		return [...new Set(state.rooms.filter((room) => !room.unshared && state.servers[room.server]?.token).map((room) => room.server))];
	}

	/**
	 * Keeps a write sent for this server's user until its record arrives (a
	 * resend of the same `id` replaces it): at most MAX_SENT_PER_USER of one
	 * user's and MAX_SENT in all, the oldest going first.
	 */
	private noteSent(server: string, sent: SentRequest): void {
		this.updateServer(server, (entry) => {
			const kept = (entry.sent ?? []).filter((other) => other.id !== sent.id && sent.at - other.at < SENT_TTL_MS);
			const users = kept.filter((other) => other.user_id === sent.user_id);
			const dropped = new Set(users.slice(0, Math.max(0, users.length - MAX_SENT_PER_USER + 1)));
			entry.sent = [...kept.filter((other) => !dropped.has(other)), sent].slice(-MAX_SENT);
		});
	}

	/** The oldest sent write of `server` that `match` takes, from memory. */
	private findSent(server: string, match: (sent: SentRequest) => boolean): SentRequest | undefined {
		const now = this.now();
		return this.remote.mirror(now).servers[server]?.sent?.find((sent) => now - sent.at < SENT_TTL_MS && match(sent));
	}

	/** Forgets a sent write, once its record came or it was refused: a write only when it is kept. */
	private dropSent(server: string, id: string): void {
		if (!this.remote.mirror(this.now()).servers[server]?.sent?.some((sent) => sent.id === id)) return;
		this.updateServer(server, (entry) => {
			entry.sent = (entry.sent ?? []).filter((sent) => sent.id !== id);
			if (!entry.sent.length) delete entry.sent;
		});
	}

	private updateServer(server: string, change: (entry: MirrorServer) => void): void {
		const state = this.remote.mirror(this.now());
		const entry = state.servers[server];
		if (!entry) return;
		change(entry);
		this.remote.setMirror(state, this.now());
	}

	/**
	 * Stops mirroring the owner's room or thread `ownerRoom` (the link left
	 * it, or this server unshared it): a mirror room takes no more records or
	 * writes, and keeps its copies. For a thread, only that mirror thread
	 * stops. One that is no longer here (history retention removed it) is
	 * forgotten; so are the joins and leaves the owner has not answered.
	 * `logId` is where in the owner's log the link left, if known:
	 * a mirror room that starts after that is of a room it came back to.
	 * With `why`, the stopped room or thread, if still here, is told so in
	 * a logged `~room` notice (stoppedNotice), as the Go server's mirror tells
	 * it: `owner`, the owner stopped sharing it with this server; `private`,
	 * the owner's room became private while this one is public.
	 */
	private stop(server: string, ownerRoom: string, logId = Infinity, why?: "owner" | "private"): void {
		const state = this.remote.mirror(this.now());
		const here = (roomId: string) => !!this.store.rooms.get(roomId, this.now());
		const found = this.localRoom(state, server, ownerRoom, true);
		if (!found || logId <= found.mirror.start) return;
		const { roomId, mirror } = found;
		if (roomId === mirror.room_id) {
			mirror.unshared = true;
			delete mirror.filling;
			delete mirror.members;
			delete mirror.left_out;
			if (!here(roomId)) state.rooms = state.rooms.filter((room) => room !== mirror);
		} else {
			const stopped = new Set(mirror.stopped);
			if (!here(roomId)) {
				delete mirror.threads[ownerRoom];
				stopped.delete(ownerRoom);
			} else if (stopped.has(ownerRoom)) return;
			else stopped.add(ownerRoom);
			if (stopped.size) mirror.stopped = [...stopped];
			else delete mirror.stopped;
		}
		const entry = state.servers[server];
		if (entry?.memberships) entry.memberships = entry.memberships.filter((item) => item.owner_room === undefined || item.owner_room !== ownerRoom);
		this.remote.setMirror(state, this.now());
		this.touch(server);
		console.log(JSON.stringify({ event: roomId === mirror.room_id ? "remote_mirror_stopped" : "remote_mirror_thread_stopped", server, owner_room: ownerRoom, room_id: roomId }));
		// Its last mirror room stopped: the owner's users go, unless its link here is still in a room.
		if (roomId === mirror.room_id) this.retireIfDone(server);
		if (why && here(roomId)) {
			const what = roomId === mirror.room_id ? "room" : "thread";
			this.stoppedNotice(roomId, why === "owner"
				? `This ${what} no longer mirrors ${addressAuthority(server)}, which stopped sharing it with this server.`
				: `This ${what} no longer mirrors ${addressAuthority(server)}: the room there became private, and this one is public.`);
		}
	}

	/**
	 * Posts `text` in a mirror room or thread that stopped (stop) as a
	 * `~room` notice (Appendix A.1: logged, to every member), named for the
	 * room as the Go server names it, so its members see why it takes no
	 * more writes. In a mutation of its own, queued after the one that may be
	 * running; a failure is logged and tells nobody, as a mirror that stops
	 * keeps going.
	 */
	private stoppedNotice(roomId: string, text: string): void {
		void this.host.runMutation(async () => {
			try {
				const room = this.store.rooms.get(roomId, this.now());
				if (!room) return;
				const result = this.store.messages.mutate({
					userId: "~room", ipKey: FEDERATION_IP_KEY, method: "message", now: this.now(), system: true,
					params: { room_id: roomId, body: { text } }, identity: { user_id: "~room", name: room.title },
				});
				for (const record of result.broadcasts) this.host.broadcastRecord(record);
			} catch (error) {
				console.warn(JSON.stringify({ event: "remote_mirror_notice_failed", room_id: roomId, error: message(error) }));
			}
		}).catch(() => undefined);
	}

	/** How far a mirror room is filled in, while it is not (fillRoom). */
	private fillingOf(roomId: string): MirrorFilling | undefined {
		return this.remote.mirror(this.now()).rooms.find((room) => room.room_id === roomId)?.filling;
	}

	/** Keeps how far a mirror room is filled in, or, without `filling`, that it is; unless it is already, or stopped. */
	private setFilling(roomId: string, filling?: MirrorFilling): void {
		this.changeRoom(roomId, (room) => {
			if (!room.filling) return false;
			if (filling) room.filling = filling;
			else delete room.filling;
		});
	}

	/** Changes what is kept of a mirror room, unless `change` gives false. */
	private changeRoom(roomId: string, change: (room: MirrorRoom) => false | void): void {
		const state = this.remote.mirror(this.now());
		const room = state.rooms.find((candidate) => candidate.room_id === roomId);
		if (room && change(room) !== false) this.remote.setMirror(state, this.now());
	}

	/** This mirror's place in the owner's log: it has every record up to it, but for the mirror rooms being filled in (MirrorFilling). */
	private cursor(server: string): number {
		return this.remote.mirror(this.now()).servers[server]?.cursor ?? 0;
	}

	private advance(server: string, logId: number): void {
		const state = this.remote.mirror(this.now());
		const entry = state.servers[server];
		if (!entry || !(logId > entry.cursor)) return;
		entry.cursor = logId;
		this.remote.setMirror(state, this.now());
	}

	// ─────────────────────────── mirror: the connection ───────────────────────────

	private session(server: string): Session {
		let session = this.sessions.get(server);
		if (!session) {
			session = { server, inflight: 0, tries: 0 };
			this.sessions.set(server, session);
		}
		return session;
	}

	/**
	 * The open connection to an owner, dialing it if there is none: sign in
	 * as the link, register the webhook, stop what the link left
	 * (checkRooms), and catch up from this mirror's place in the owner's log,
	 * holding live records meanwhile (§4.3.5).
	 */
	async ensure(server: string): Promise<LinkConnection> {
		this.revive();
		const session = this.session(server);
		// A dial or an owner's connection in progress is still catching up (its live records held): wait for it, open or not.
		if (session.connecting) return session.connecting;
		if (session.connection?.open) return session.connection;
		if (!this.host.mayDial()) throw new Error("this server is paused or out of capacity");
		const dialing: Promise<LinkConnection> = this.dial(session).catch((error) => {
			// The owner connected meanwhile: the mirror keeps its connection, and closed its own (adopt).
			const inbound = session.connection;
			if (inbound?.inbound && inbound.open) return session.connecting !== undefined && session.connecting !== dialing ? session.connecting : inbound;
			if (error instanceof SignInRefused) this.refused(server, error);
			else this.again(session);
			throw error;
		}).finally(() => {
			if (session.connecting === dialing) session.connecting = undefined;
		});
		session.connecting = dialing;
		return dialing;
	}

	private async dial(session: Session): Promise<LinkConnection> {
		const { server } = session;
		const entry = this.remote.mirror(this.now()).servers[server];
		const token = entry?.token;
		if (!token) throw new Error("this server no longer signs in to that owner");
		const connection = await LinkConnection.open(server, token, {
			self: this.host.self,
			hold: true,
			onFrame: (frame) => this.onFrame(session, frame),
			onClose: (closed) => {
				console.log(JSON.stringify({ event: "remote_mirror_closed", server }));
				// Not one this mirror let go of to sleep (touch).
				if (session.connection !== closed) return;
				session.connection = undefined;
				if (session.since !== undefined && this.now() - session.since >= STEADY_MS) session.tries = 0;
				session.since = undefined;
				if (!session.connecting) this.again(session);
			},
		});
		try {
			// `/remote revoke` closes the session's connection, which this was not while it signed in.
			if (!this.remote.mirror(this.now()).servers[server]?.token) throw new Error("this server no longer signs in to that owner");
			// The owner connected meanwhile: the mirror keeps the connection the owner opened (the recipe's Who connects).
			if (session.connection?.inbound && session.connection.open) throw new Error("the owner connected meanwhile");
			session.connection = connection;
			console.log(JSON.stringify({ event: "remote_mirror_connected", server }));
			await connection.holding(async () => {
				if (entry.accepted) {
					// An owner that connects here needs no webhook to wake this mirror: it connects when it has records, so this connection closes when idle.
					session.stay = false;
				} else {
					const registering = session.registering = this.registerWebhook(server, connection);
					session.stay = !await registering.finally(() => { session.registering = undefined; });
				}
				await this.checkRooms(server, connection);
				await this.catchUp(server, connection);
			});
		} catch (error) {
			// Not read to its end: a mirror that took live records now would go past what it did not read.
			connection.close();
			throw error;
		}
		session.since = this.now();
		this.touch(server);
		this.attend(server);
		return connection;
	}

	/** What waits for a connection: the mirror rooms being filled in, the members still to ask for, and the joins, leaves and names the owner has not answered. */
	private attend(server: string): void {
		void this.fill(server);
		// The owner's members first: the comparison passes over a room whose members are still to take.
		void this.askMembers(server).then(() => this.rejoinMissing(server)).then(() => this.flushQueue(server));
	}

	/**
	 * Joins this server's users to the owner's rooms again where the owner
	 * lacks them: after a `/remote revoke` and a new invite there, or an
	 * owner that keeps remote users in memory alone and restarted. Compares
	 * the owner's members of each room and thread mirrored here (a list of
	 * the rooms the link is in, with members; one a room at a time, at most
	 * MEMBERS_CHECK_ROOMS, where the list left them out) with this server's
	 * own members of its mirror, and queues a join (with the user's name)
	 * for each the owner lacks, which goes as the queue does, waiting out a
	 * `retry_after`. Once a MEMBERS_CHECK_MS at most, as each connection is
	 * made, and on the first after a `/remote connect`; a check cut short
	 * (the queue full, or rooms not listed) looks again on the next. A
	 * reconnect that finds no one missing sends nothing more.
	 */
	private rejoinMissing(server: string): Promise<void> {
		return this.inTurn(`rejoin ${server}`, async () => {
			const state = this.remote.mirror(this.now());
			if ((state.servers[server]?.members_checked ?? 0) > this.now() - MEMBERS_CHECK_MS) return;
			// This server's own members of each owner room it mirrors, read here first: with none, there is nothing to ask the owner.
			const ours = new Map<string, string[]>();
			// How many remote users each has here, against the owner's: fewer, and the owner's members are taken again (membersStale).
			const remotes = new Map<string, number>();
			let waiting = false;
			for (const room of state.rooms.filter((candidate) => candidate.server === server && !candidate.unshared && !candidate.filling)) {
				for (const [ownerRoom, local] of [[room.owner_room, room.room_id], ...Object.entries(room.threads)] as Array<[string, string]>) {
					if (room.stopped?.includes(ownerRoom)) continue;
					// One whose members this mirror has yet to take from the owner is compared once it has.
					if (room.members?.[ownerRoom]) { waiting = true; continue; }
					const members = (this.store.rooms.members([local], REMOTE_MEMBERS_LIMIT, this.now()).get(local) ?? []).map((member) => member.user_id);
					const own = members.filter((userId) => !isRemoteForm(userId) && !userId.startsWith("~") && !this.linkServer(userId));
					if (own.length) {
						ours.set(ownerRoom, own);
						remotes.set(ownerRoom, members.filter((userId) => isRemoteForm(userId)).length);
					}
				}
			}
			const checked = () => { if (!waiting) this.updateServer(server, (entry) => { entry.members_checked = this.now(); }); };
			if (!ours.size) return checked();
			const session = this.session(server);
			const connection = session.connection;
			if (!connection?.open) return;
			session.inflight += 1;
			try {
				const answer = await connection.call("room_list", { filter: "joined", members: true }, await requestId(`mirror-rejoin:${this.now()}`), 30_000);
				if (!Array.isArray(answer.result?.joined)) {
					console.warn(JSON.stringify({ event: "remote_members_not_checked", server, error: answer.error?.message ?? answer.error?.code }));
					return;
				}
				const listed = new Map((answer.result.joined as Array<Record<string, unknown>>).map((room) => [room.room_id, room]));
				const users = new Map(((answer.result.users as Array<Record<string, unknown>> | undefined) ?? []).map((user) => [user.user_id, user]));
				const pending = this.remote.mirror(this.now()).servers[server]?.memberships ?? [];
				let complete = true;
				let asked = 0;
				let queued = 0;
				for (const [ownerRoom, own] of ours) {
					// One the link is not in stops (checkRooms).
					let record = listed.get(ownerRoom);
					if (!record) continue;
					if (!Array.isArray(record.members)) {
						if (asked >= MEMBERS_CHECK_ROOMS) { complete = false; continue; }
						asked += 1;
						const one = await connection.call("room_list", { room_id: ownerRoom, members: true }, await requestId(`mirror-rejoin:${ownerRoom}:${this.now()}`), 30_000);
						record = (Array.isArray(one.result?.joined) ? one.result.joined : []).find((other) => isObject(other) && other.room_id === ownerRoom) as Record<string, unknown> | undefined;
						if (!record || !Array.isArray(record.members)) { complete = false; continue; }
						for (const user of (one.result!.users as Array<Record<string, unknown>> | undefined) ?? []) users.set(user.user_id, user);
					}
					if (!connection.open) return;
					const there = new Set<string>();
					let theirs = 0;
					for (const member of record.members as Array<Record<string, unknown>>) {
						const place = this.placeOf(server, users.get(member.user_id) ?? member);
						if (place && "own" in place) there.add(place.own);
						else if (place) theirs += 1;
					}
					// Fewer of the owner's members here than it lists (within what a list holds): those it lacks join.
					if (theirs > (remotes.get(ownerRoom) ?? 0) && (remotes.get(ownerRoom) ?? 0) < REMOTE_MEMBERS_LIMIT) {
						console.log(JSON.stringify({ event: "remote_members_stale", server, owner_room: ownerRoom, here: remotes.get(ownerRoom) ?? 0, there: theirs }));
						const listedRecord = record;
						await connection.holding(() => this.joinListed(server, listedRecord, [...users.values()]));
					}
					for (const userId of own) {
						if (there.has(userId) || pending.some((item) => item.user_id === userId && item.owner_room === ownerRoom)) continue;
						if (pending.length + queued >= MAX_QUEUED) { complete = false; break; }
						// The owner that lacks them may have forgotten their names too: they go with the join.
						await this.changeOwnUser(server, userId, { sent: false });
						this.queueChange(server, { user_id: userId, owner_room: ownerRoom, joined: true });
						queued += 1;
					}
				}
				if (queued) console.log(JSON.stringify({ event: "remote_members_rejoined", server, users: queued }));
				if (complete) checked();
			} finally {
				session.inflight -= 1;
				this.touch(server);
			}
		}).catch((error) => {
			console.warn(JSON.stringify({ event: "remote_rejoin_failed", server, error: message(error) }));
		});
	}


	/**
	 * Registers this mirror's webhook on the owner (the recipe: kind
	 * `webhook`, trigger `records`, mode `thin`, at a URL on this server's
	 * host and port), where the owner offers webhooks at all: an owner that
	 * lets only links use `records` need not list it, and one that refuses
	 * the registration leaves this mirror connected. Keeps its
	 * `endpoint_id` and the owner's signature keys, to answer the
	 * verification and check each call. Whether it did: without one the
	 * mirror stays connected. A mirror that stays connected anyway (no
	 * linger) removes the webhooks an earlier start registered
	 * (`push_unregister` by kind), which the owner would call for each record.
	 */
	private async registerWebhook(server: string, connection: LinkConnection): Promise<boolean> {
		const offered = (connection.server.push as Record<string, unknown> | undefined)?.webhook;
		if (!offered || typeof offered !== "object" || Array.isArray(offered)) return false;
		if (this.host.lingerMs <= 0) {
			const removed = await connection.call("push_unregister", { kind: "webhook" }, await requestId(`mirror-webhook-off:${this.now()}`));
			if (removed.error) console.warn(JSON.stringify({ event: "remote_webhook_not_removed", server, error: removed.error.message ?? removed.error.code }));
			return false;
		}
		const signatureKeys = (offered as Record<string, unknown>).signature_keys;
		const keys = Array.isArray(signatureKeys) ? signatureKeys.filter((key): key is string => typeof key === "string" && key.startsWith(WEBHOOK_PUBLIC_KEY_PREFIX)) : [];
		if (!keys.length) return false;
		this.updateServer(server, (entry) => { entry.keys = keys; });
		const url = `${wakeOrigin(this.host.self)}${WAKE_ROUTE}${await wakeKey(server)}`;
		const registered = await connection.call("push_register", { kind: "webhook", url, triggers: ["records"], mode: "thin" }, await requestId(`mirror-webhook:${this.now()}`));
		const endpointId = registered.result?.endpoint_id;
		if (registered.error || typeof endpointId !== "string") {
			console.warn(JSON.stringify({ event: "remote_webhook_refused", server, error: registered.error?.message ?? registered.error?.code }));
			return false;
		}
		this.updateServer(server, (entry) => { entry.endpoint_id = endpointId; });
		return true;
	}

	/**
	 * Stops the mirror rooms and threads whose rooms the link is no longer in,
	 * by the owner's list of those it is in, as `history` without `room_id`
	 * cannot show the link's own leave; nor that it was let into a thread from
	 * before this mirror's place, which is filled in then (refill). The list says nothing of a mirror room made after it was asked
	 * for. Without a list, the next connection looks.
	 */
	private async checkRooms(server: string, connection: LinkConnection): Promise<Array<Record<string, unknown>> | undefined> {
		const before = this.remote.mirror(this.now()).rooms.filter((room) => room.server === server && !room.unshared);
		const listed = await connection.call("room_list", { filter: "joined" }, await requestId(`mirror-joined:${this.now()}`), 30_000);
		if (!Array.isArray(listed.result?.joined)) {
			console.warn(JSON.stringify({ event: "remote_rooms_not_listed", server, error: listed.error?.message ?? listed.error?.code }));
			return undefined;
		}
		const joined = new Map((listed.result.joined as Array<Record<string, unknown>>).map((room) => [room.room_id, room]));
		for (const room of before) {
			if (this.localRoom(this.remote.mirror(this.now()), server, room.owner_room)?.mirror.room_id !== room.room_id) continue;
			for (const ownerRoom of [room.owner_room, ...Object.keys(room.threads)]) if (!joined.has(ownerRoom)) this.stop(server, ownerRoom, Infinity, "owner");
			this.checkPrivacy(server, joined.get(room.owner_room));
			if (room.room_id.startsWith("private_")) continue;
			// As the room is now: a read of the connection before may have made threads since this one asked. One to be listed whole gets its threads so.
			const now = this.remote.mirror(this.now()).rooms.find((candidate) => candidate.room_id === room.room_id);
			if (!now || (now.filling && !now.filling.threads && !now.filling.listed)) continue;
			const missed = [...joined.values()].filter((thread) => thread.parent_room_id === room.owner_room && !now.threads[String(thread.room_id)] && Number(thread.log_id) <= this.cursor(server))
				.map((thread) => String(thread.room_id)).filter((id) => !((now.left_out?.[id] ?? 0) > this.now()) && !now.filling?.threads?.includes(id));
			if (missed.length) this.refill(room.room_id, missed, this.cursor(server));
		}
		return [...joined.values()].filter(isObject);
	}

	// ─────────────────────────── mirror: a new room ───────────────────────────

	/**
	 * Fills in the mirror rooms of an owner that are not yet (fillRoom), one
	 * run at a time, as work that keeps the connection open, beside its live
	 * records. What fails is tried again (again), at most MAX_TRIES times for
	 * a room without getting further: it then goes on without the rest.
	 */
	private fill(server: string): Promise<void> {
		return this.inTurn(`fill ${server}`, async () => {
			const waiting = this.remote.mirror(this.now()).rooms.filter((room) => room.server === server && !room.unshared && room.filling && !((room.filling.after ?? 0) > this.now()));
			if (!waiting.length) return;
			const session = this.session(server);
			session.inflight += 1;
			try {
				const connection = await this.ensure(server);
				for (const room of waiting) {
					try {
						await this.fillRoom(server, connection, room).finally(() => void this.askMembers(server));
					} catch (error) {
						console.warn(JSON.stringify({ event: "remote_room_not_filled", server, room_id: room.room_id, error: message(error) }));
						const filling = this.fillingOf(room.room_id);
						const next = filling && !holdsLog(error) ? triedAgain(filling, this.now(), error instanceof Refused ? error.answer : undefined) : filling;
						if (next) this.setFilling(room.room_id, next);
						else this.filled(room.room_id);
						this.again(session, (next?.after ?? 0) - this.now());
						if (!connection.open) break;
					}
				}
			} finally {
				session.inflight -= 1;
				this.touch(server);
			}
		}).catch((error) => {
			console.warn(JSON.stringify({ event: "remote_fill_failed", server, error: message(error) }));
		});
	}

	/**
	 * Fills in a mirror room, or some of its threads (MirrorFilling): their
	 * members, and the mirror threads, from the owner's list, then the owner's
	 * log from the room's own place in it, of which it takes, in order, their
	 * records and those of messages it has copied that moved on. Meanwhile the
	 * others go on: only the taking of what was read is a turn of the
	 * connection's (holding), and what comes for these is left to this reading
	 * (applyRecord). Once that is where the mirror is, they go on with the
	 * others. It asks with `after` alone, as an owner out of most of its day's
	 * budget refuses `before` with it (Messages.history), and leaves what is
	 * past the mirror's place to the connection.
	 */
	private async fillRoom(server: string, connection: LinkConnection, room: MirrorRoom): Promise<void> {
		for (let filling = this.fillingOf(room.room_id); filling; filling = this.fillingOf(room.room_id)) {
			const from = this.cursor(server);
			if (!filling.listed) {
				const listed = await connection.call("room_list", { filter: "joined", members: true }, await requestId(`mirror-list:${this.now()}`), 30_000);
				if (!Array.isArray(listed.result?.joined)) throw new Refused("room_list", listed);
				await connection.holding(() => this.takeRooms(server, room, listed.result!, from));
				continue;
			}
			if (filling.read >= from) {
				this.filled(room.room_id);
				continue;
			}
			const { result: page, ...refused } = await connection.call("history", { after: String(filling.read + 1), limit: HISTORY_PAGE }, await requestId(`mirror-fill:${room.owner_room}:${filling.read}:${this.now()}`), 30_000);
			if (!page) throw new Refused("history", refused);
			await connection.holding(async () => {
				const through = this.cursor(server);
				for (const { kind, record } of pageRecords(page)) {
					if (Number(record.log_id) > through) continue;
					if (!this.fillingOf(room.room_id)?.listed) return;
					await this.applyRecord(server, kind, record, room);
				}
				const now = this.fillingOf(room.room_id);
				// Once the connection is lost, the next one's catch-up may have left records to this reading that are past the page.
				if (!now?.listed || !connection.open) return;
				// The last page reaches the log's end as the owner had it, `from` included, whatever rooms the records there are of.
				const last = Number(page.last_log_id) || 0;
				const read = page.more === true && last > now.read ? last : Math.max(last, Number(page.latest_log_id) || 0, from);
				if (read >= through) this.filled(room.room_id);
				else this.setFilling(room.room_id, { ...(now.threads ? { threads: now.threads } : {}), listed: true, read });
			});
		}
	}

	/**
	 * What the owner's list of the rooms the link is in, asked for when the
	 * mirror was at `from`, says of a mirror room being filled in: the owner's
	 * members join it as remote users (§4.2.1: as many as the owner lists; a
	 * list cut short only adds), and each of its threads that has no mirror
	 * thread gets one, with its members. Where the owner leaves the members
	 * out, as of a long list, they are asked for after (askMembers).
	 */
	private async takeRooms(server: string, room: MirrorRoom, listed: Record<string, unknown>, from: number): Promise<void> {
		const rooms = listed.joined as Array<Record<string, unknown>>;
		const record = rooms.find((candidate) => candidate.room_id === room.owner_room);
		if (!record || !this.store.rooms.get(room.room_id, this.now())) return this.stop(server, room.owner_room, Infinity, "owner");
		const kept = () => this.remote.mirror(this.now()).rooms.find((candidate) => candidate.room_id === room.room_id);
		const only = kept()?.filling?.threads;
		const joins = only ? [] : [record];
		for (const thread of rooms) {
			const id = String(thread.room_id);
			if (thread.parent_room_id !== room.owner_room || (only && !only.includes(id))) continue;
			// Of one that is here, only its own record can have come before: then no one is in it yet, unless an eviction cut its joins short.
			const [local, joining] = [kept()?.threads[id], kept()?.members?.[id]];
			if (local && !joining && (!this.store.rooms.get(local, this.now()) || this.store.rooms.members([local], 1, this.now()).get(local)?.length)) continue;
			await this.applyRecord(server, "rooms", thread);
			if (kept()?.threads[id]) joins.push(thread);
		}
		// Kept as still to join until all have, however many there are.
		this.changeRoom(room.room_id, (state) => {
			if (!joins.length) return false;
			for (const { room_id: id } of joins) (state.members ??= {})[String(id)] ??= {};
		});
		for (const joined of joins) await this.joinListed(server, joined, listed.users);
		this.changeRoom(room.room_id, (state) => {
			for (const joined of joins) if (Array.isArray(joined.members)) joinedAll(state, String(joined.room_id));
			if (!state.filling) return;
			// One that the link has left is waited for no more. One that came to be waited for since the list was asked for is on it, as it was then.
			const threads = state.filling.threads?.filter((id) => rooms.some((other) => other.room_id === id));
			if (threads?.length === 0) delete state.filling;
			else state.filling = { ...(threads ? { threads } : {}), listed: true, read: Math.min(state.filling.read, from) };
		});
	}

	/**
	 * Asks an owner for the members that its lists left out, a room at a time,
	 * those it failed at the least first, as work that keeps the connection
	 * open. One that it fails at is passed over, and asked for again later
	 * (triedAgain); once it says not so fast, the rest wait too. No record
	 * waits for them.
	 */
	private askMembers(server: string): Promise<void> {
		return this.inTurn(`members ${server}`, async () => {
			const due = this.remote.mirror(this.now()).rooms.filter((room) => room.server === server && !room.unshared && room.members)
				.flatMap((room) => Object.entries(room.members!).map(([ownerRoom, item]) => ({ room, ownerRoom, item })))
				.filter(({ item }) => !((item.after ?? 0) > this.now())).sort((a, b) => (a.item.tries ?? 0) - (b.item.tries ?? 0));
			if (!due.length) return;
			const session = this.session(server);
			session.inflight += 1;
			try {
				const connection = await this.ensure(server);
				for (const { room, ownerRoom, item } of due) {
					const answer = await connection.call("room_list", { room_id: ownerRoom, members: true }, await requestId(`mirror-members:${ownerRoom}:${this.now()}`), 30_000);
					if (!connection.open) return;
					if (answer.error && undecided(connection, answer)) {
						console.warn(JSON.stringify({ event: "remote_members_not_listed", server, owner_room: ownerRoom, error: answer.error.message ?? answer.error.code }));
						const next = triedAgain(item, this.now(), answer);
						this.changeRoom(room.room_id, (state) => {
							if (next && state.members?.[ownerRoom]) state.members[ownerRoom] = next;
							else joinedAll(state, ownerRoom);
						});
						this.again(session, (next?.after ?? 0) - this.now());
						if (answer.error.code === -32002) return;
						continue;
					}
					// One that the owner lists no members of, or that the link is no longer in, has none to join.
					const listed = (Array.isArray(answer.result?.joined) ? answer.result.joined : []).find((other) => isObject(other) && other.room_id === ownerRoom);
					await connection.holding(async () => {
						if (listed) await this.joinListed(server, listed as Record<string, unknown>, answer.result!.users);
						this.changeRoom(room.room_id, (state) => joinedAll(state, ownerRoom));
					});
				}
			} finally {
				session.inflight -= 1;
				this.touch(server);
			}
		}).catch((error) => {
			console.warn(JSON.stringify({ event: "remote_members_failed", server, error: message(error) }));
		});
	}

	/** A mirror room, or its threads that waited, is filled in, or goes on without the rest: a thread that got no mirror thread is left out for a day, and a room that was never listed has its members still to ask for. */
	private filled(roomId: string): void {
		this.changeRoom(roomId, (room) => {
			if (!room.filling) return false;
			if (!room.filling.threads && !room.filling.listed) (room.members ??= {})[room.owner_room] ??= {};
			for (const thread of room.filling.threads ?? []) if (!room.threads[thread]) (room.left_out ??= {})[thread] ??= this.now() + MAX_WAIT_MS;
			delete room.filling;
		});
	}

	/**
	 * A record at `logId` is for a mirror room, or a thread of one, that is no
	 * longer here: history retention removes a quiet private room or thread. A
	 * room can't be made again, and stops; a thread is (refill).
	 */
	private gone(server: string, ownerRoom: string, logId: number): void {
		const found = this.localRoom(this.remote.mirror(this.now()), server, ownerRoom);
		if (!found) return;
		if (found.roomId === found.mirror.room_id) return this.stop(server, ownerRoom);
		this.refill(found.mirror.room_id, [ownerRoom], Number.isSafeInteger(logId) ? logId - 1 : this.cursor(server));
		void this.fill(server);
	}

	/** The link was let into a thread just now, so it is tried whether or not it was left out before. */
	private retryLeftOut(server: string, thread: string): void {
		const room = this.remote.mirror(this.now()).rooms.find((candidate) => candidate.server === server && candidate.left_out?.[thread] !== undefined);
		if (room) this.changeRoom(room.room_id, (state) => { delete state.left_out?.[thread]; });
	}

	/** Has the owner's `threads` of a mirror room, whose mirror threads are to be made (anew), filled in: the owner's list, then the log from `read`. */
	private refill(roomId: string, threads: string[], read: number): void {
		this.changeRoom(roomId, (room) => {
			for (const thread of threads) {
				delete room.threads[thread];
				delete room.left_out?.[thread];
			}
			const { after, read: had, threads: waiting } = room.filling ?? { read, threads: [] };
			room.filling = {
				read: Math.min(had, read), ...(waiting ? { threads: [...new Set([...waiting, ...threads])] } : {}),
				// These have not failed yet, so they do not wait as long as what has; nor does each ask an owner that said not now.
				...(after !== undefined ? { after: Math.min(after, this.now() + REFILL_WAIT_MS) } : {}),
			};
		});
	}

	/**
	 * A mirror room's privacy is fixed when it is made: an owner room that
	 * became private while its mirror room is public stops being mirrored,
	 * so nothing private shows in a public room. One that became public
	 * keeps its private mirror room.
	 */
	private checkPrivacy(server: string, room: Record<string, unknown> | undefined): void {
		if (room?.private !== true || typeof room.room_id !== "string") return;
		const mirror = this.remote.mirror(this.now()).rooms.find((candidate) => candidate.server === server && candidate.owner_room === room.room_id && !candidate.unshared);
		if (mirror && !mirror.room_id.startsWith("private_")) {
			console.warn(JSON.stringify({ event: "remote_mirror_privacy_changed", server, owner_room: room.room_id, room_id: mirror.room_id }));
			this.stop(server, room.room_id, Infinity, "private");
		}
	}

	/** Pages forward through the owner's log from this mirror's place, writing each record (§4.3.5). */
	private async catchUp(server: string, connection: LinkConnection): Promise<void> {
		let head: number | undefined;
		for (;;) {
			const cursor = this.cursor(server);
			// With `after` alone: an owner out of most of its day's budget refuses `before` with it.
			const page = await connection.call("history", { after: String(cursor + 1), limit: HISTORY_PAGE }, await requestId(`mirror-history:${cursor}:${this.now()}`), 30_000);
			if (!page.result) throw new Refused("history", page);
			head ??= Number(page.result.latest_log_id) || undefined;
			// The owner's log no longer reaches back to this mirror's place (§4.3.3): it reads from the bound, and what lay between is lost.
			const bound = lowerBound(page.result);
			if (bound !== undefined && bound > cursor + 1) {
				console.warn(JSON.stringify({ event: "remote_history_lost", server, from: cursor + 1, to: bound - 1 }));
				this.advance(server, bound - 1);
				continue;
			}
			for (const { kind, record } of pageRecords(page.result)) await this.applyRecord(server, kind, record);
			// The last page reaches the log's end, whatever rooms the records there are of.
			const last = Number(page.result.last_log_id);
			this.advance(server, page.result.more === true ? last : Math.max(last || 0, Number(page.result.latest_log_id) || 0));
			// What came since the first page comes on the connection too. One that says there is more, but not past what, is not asked for the same page again.
			if (page.result.more !== true || !(last > cursor) || last >= (head ?? Infinity)) return;
		}
	}

	/** A frame from the owner that is not a reply, once nothing is being read (LinkConnection.holding). */
	private async onFrame(session: Session, frame: Record<string, unknown>): Promise<void> {
		// Revoked here, or refused there: what comes still on the connection mirrors nothing.
		if (!this.remote.mirror(this.now()).servers[session.server]?.token) return;
		await this.apply(session.server, frame);
		this.touch(session.server);
	}

	/** A live frame: its records (a message, reactions, room records and memberships), and profile changes. */
	private async apply(server: string, frame: Record<string, unknown>): Promise<void> {
		const params = (frame.params ?? {}) as Record<string, unknown>;
		const cursor = this.cursor(server);
		const list = (value: unknown) => (Array.isArray(value) ? value : []).filter(isObject);
		const records: Array<{ kind: string; record: Record<string, unknown> }> = [];
		if (frame.method === "message") records.push({ kind: "messages", record: params });
		else if (frame.method === "reactions") records.push({ kind: "reactions", record: params });
		else if (frame.method === "room_update") {
			const memberships = list(params.memberships);
			// The link left a room: listed so, or by its own membership record, which says when.
			const leaves = memberships.filter((record) => list(record.members).some((member) => member.joined === false && this.isOwnLink(server, member.user)));
			for (const left of [...leaves, ...list(params.left)]) {
				if (typeof left.room_id === "string") this.stop(server, left.room_id, Number(leaves.find((record) => record.room_id === left.room_id)?.log_id) || undefined, "owner");
			}
			// The link joined another room of an owner that connects here: it gets a mirror room, from where the mirror is in the owner's log.
			const rooms = list(params.joined).filter((room) => typeof room.room_id === "string" && room.parent_room_id === undefined);
			if (rooms.length && this.remote.mirror(this.now()).servers[server]?.accepted) {
				await this.adoptRooms(server, rooms, cursor);
				void this.fill(server);
			}
			// First, and not by the cursor: a room record keeps its own older log ID.
			for (const { room_id: id } of list(params.joined)) if (typeof id === "string") this.retryLeftOut(server, id);
			for (const room of [...list(params.joined), ...list(params.updated)]) await this.applyRecord(server, "rooms", room);
			// The link was joined to a thread: its first members come with it (the creator joined before the link).
			for (const room of list(params.joined)) if (typeof room.parent_room_id === "string") await this.joinListed(server, room, params.users);
			for (const record of memberships) records.push({ kind: "memberships", record });
		} else if (frame.method === "user") {
			await this.profileFrom(server, params.new as Record<string, unknown> | undefined);
			return;
		}
		for (const { kind, record } of records) {
			const logId = Number(record.log_id);
			// What a catch-up read already.
			if (logId <= cursor) continue;
			await this.applyRecord(server, kind, record);
			this.advance(server, logId);
		}
	}

	/**
	 * One record of the owner's log, written into the mirror. One for a mirror
	 * room or thread that is being filled in, past where that got to, is left
	 * to that reading, which `reader` is of: it takes them in order, with those
	 * before, and leaves the other rooms', but for the messages that this
	 * mirror has copied, which may have moved to them.
	 *
	 * One that this server refuses, for now or for good, is logged and
	 * skipped, so that no one record, room or user holds up what is after it.
	 * Only a store that can write nothing for now holds the log (holdsLog):
	 * that throws, which closes the connection with the record unread, so the
	 * next one reads it again.
	 */
	private async applyRecord(server: string, kind: string, record: Record<string, unknown>, reader?: MirrorRoom): Promise<void> {
		try {
			if (kind === "rooms") {
				if (!reader || record.parent_room_id === reader.owner_room || record.room_id === reader.owner_room) await this.copyRoom(server, record);
				return;
			}
			const filled = this.remote.mirror(this.now()).rooms.find((room) => room.server === server && !room.unshared && fills(room, record.room_id));
			if (filled && filled.room_id !== reader?.room_id && !(Number(record.log_id) <= filled.filling!.read)) return;
			if (reader && filled?.room_id !== reader.room_id && (typeof record.message_id !== "string" || !this.remote.copyOf(server, record.message_id, this.now()))) return;
			if (kind === "messages") await this.copyMessage(server, record as unknown as MessageSnapshot);
			else if (kind === "reactions") await this.copyReactions(server, record);
			else if (kind === "memberships") await this.copyMembership(server, record);
		} catch (error) {
			if (holdsLog(error)) throw error;
			console.warn(JSON.stringify({ event: "remote_copy_failed", server, kind, log_id: record.log_id, error: message(error) }));
		}
	}

	// ─────────────────────────── mirror: users ───────────────────────────

	/**
	 * Where a user object of the owner `server` lives here (the recipe's
	 * Users row): by its `ext.remote`, this server's own user (`server` is
	 * this server, without `via`: one the owner says it relays from this
	 * server is left out), or a remote user of where it is from: the owner,
	 * or a server the owner relays (with `via` the owner, unless this server
	 * reads that server itself). Without `ext.remote`, by the form of its
	 * `user_id`: one ending in `@` and this server's host is that user here,
	 * one with another `@` is left out (as Go's server does: its origin is
	 * not known), and any other is the owner's. Links and system identities
	 * are not written.
	 */
	private placeOf(server: string, user: Record<string, unknown> | undefined): Place | undefined {
		const userId = user?.user_id;
		if (typeof userId !== "string" || userId.startsWith("~")) return undefined;
		const name = typeof user!.name === "string" ? user!.name : "";
		const remote = remoteOf(user);
		if (remote) {
			if (typeof remote.user_id !== "string" || typeof remote.server !== "string") return undefined;
			if (sameAddress(remote.server, this.host.self)) {
				if (remote.via === undefined) return { own: remote.user_id };
				// A user the owner says it relays from this server is someone here, not a remote user to write as (as Go's link refuses one, NotRelayed).
				console.warn(JSON.stringify({ event: "remote_self_relayed_left_out", server, user_id: userId, via: remote.via }));
				return undefined;
			}
			const origin = normalizeAddress(remote.server);
			if (!origin || remoteIdError(remote.user_id)) return undefined;
			const direct = sameAddress(origin, server) || this.owners().includes(origin);
			return { server: origin, remoteId: remote.user_id, ...(direct ? {} : { via: server }), peerId: userId, name };
		}
		const self = `@${addressAuthority(this.host.self)}`;
		if (userId.endsWith(self) && !userId.slice(0, -self.length).includes("@")) return { own: userId.slice(0, -self.length) };
		if (isRemoteForm(userId) || remoteIdError(userId)) return undefined;
		return { server, remoteId: userId, peerId: userId, name };
	}

	/**
	 * The local user a recorded user object of the owner stands for: this
	 * server's own user (whose ID on the owner it notes), or a remote user,
	 * made on first use, whose name follows the owner's.
	 */
	private async localUser(server: string, from: Record<string, unknown> | undefined): Promise<{ userId: string; remote?: Remote } | undefined> {
		const place = this.placeOf(server, from);
		if (!place) return undefined;
		if ("own" in place) {
			if (!this.store.accounts.exists(place.own)) return undefined;
			if (typeof from?.user_id === "string") await this.noteOwnId(server, place.own, from.user_id);
			return { userId: place.own };
		}
		let ensured: { user: RemoteUserRecord; name: string; created: boolean; changed: boolean };
		try {
			ensured = this.remote.ensureUser({
				server: place.server, remoteId: place.remoteId, ...(place.via ? { via: place.via } : {}), peerId: place.peerId,
				name: remoteName(place.name) || fitName(place.remoteId), now: this.now(), ipKey: FEDERATION_IP_KEY,
				candidate: (n) => remoteUserIdCandidate(place.remoteId, place.server, n),
			});
		} catch (error) {
			if (!(error instanceof StoreError) || holdsLog(error)) throw error;
			console.warn(JSON.stringify({ event: "remote_user_skipped", server, user_id: place.peerId, error: error.message }));
			return undefined;
		}
		const user = ensured.user;
		if (!ensured.created && user.peerId !== place.peerId && (user.via ?? user.server) === (place.via ?? place.server)) this.remote.notePeer(user, place.peerId, this.now());
		const name = remoteName(place.name);
		if (name && ensured.name !== name) await this.rename(user.userId, name);
		else if (ensured.changed) this.host.userChanged(user.userId);
		return { userId: user.userId, remote: { server: user.server, user_id: user.remoteId, ...(user.via ? { via: user.via } : {}) } };
	}

	/** A remote user's new name (remoteName), from the owner's records. One this server refuses, such as a bot's that does not say so, costs nothing else. */
	private async rename(userId: string, name: string): Promise<void> {
		await this.host.runMutation(async () => {
			this.store.messages.mutate({
				userId, tier: "registered", ipKey: FEDERATION_IP_KEY, method: "me", now: this.now(), system: true,
				params: { name }, identity: { user_id: userId, tier: "registered" },
			});
			this.host.userChanged(userId);
		}).catch((error) => {
			if (!(error instanceof StoreError) || holdsLog(error)) throw error;
			console.warn(JSON.stringify({ event: "remote_rename_refused", user_id: userId, error: error.message }));
		});
	}

	/** A `user` notification of the owner: a remote user here that it names takes its new name. */
	private async profileFrom(server: string, user: Record<string, unknown> | undefined): Promise<void> {
		const name = typeof user?.name === "string" ? remoteName(user.name) : "";
		if (!user || !name) return;
		const place = this.placeOf(server, user);
		if (!place || "own" in place) return;
		const known = this.remote.user(place.server, place.remoteId, this.now());
		if (!known) return;
		if (this.store.accounts.get(known.userId)?.name !== name) await this.rename(known.userId, name);
	}

	private ownKey(server: string, userId: string): string {
		return `${OWN_KEY_PREFIX}${server}|${userId}`;
	}

	private async ownUser(server: string, userId: string): Promise<OwnUser | undefined> {
		return this.store.meter.foreground({ reads: 1 }, () => this.host.storage.get<OwnUser>(this.ownKey(server, userId)));
	}

	/** Changes the given fields of what is kept of this server's user on an owner, one change at a time. */
	private changeOwnUser(server: string, userId: string, change: OwnUser): Promise<void> {
		return this.inTurn(this.ownKey(server, userId), async () => {
			const own = { ...await this.ownUser(server, userId), ...change };
			await this.store.meter.foreground({ writes: 1 }, () => this.host.storage.put(this.ownKey(server, userId), own));
		});
	}

	private readonly turns = new Map<string, Promise<unknown>>();

	/** Runs `run` once whatever else `key` has under way is done, failed or not. */
	private inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
		const mine = (this.turns.get(key) ?? Promise.resolve()).then(run);
		const done = mine.then(() => undefined, () => undefined).then(() => {
			if (this.turns.get(key) === done) this.turns.delete(key);
		});
		this.turns.set(key, done);
		return mine;
	}

	/** Notes this server's user's `user_id` on an owner, as a record of the owner's shows it. */
	private async noteOwnId(server: string, userId: string, ownerId: string): Promise<void> {
		if ((await this.ownUser(server, userId))?.id !== ownerId) await this.changeOwnUser(server, userId, { id: ownerId });
	}

	private readonly naming = new Map<string, Promise<ReplyFrame | undefined>>();

	/**
	 * Sends this server's user's name to the owner with an act-as `me`, when
	 * the owner has not had it: before their first write, and after each
	 * change; and again until the name sent is the one they have, however it
	 * changed meanwhile. Whoever asks while it is on its way gets that one's
	 * answer. Each has an `id` of its own: with one made from the name, an
	 * owner would take a change back to an earlier name for a resend. The
	 * result's `you` gives their `user_id` there. Its answer, unless the owner
	 * has the name: an owner that refuses it for good is not asked again.
	 */
	private sendProfile(connection: LinkConnection, server: string, userId: string): Promise<ReplyFrame | undefined> {
		const key = this.ownKey(server, userId);
		const sending = this.naming.get(key) ?? (async () => {
			for (;;) {
				const own = await this.ownUser(server, userId);
				const name = this.store.accounts.get(userId)?.name ?? "";
				if (own?.sent && own.name === name) return undefined;
				const answer = await connection.call("me", { ...(name ? { name } : {}), ext: { remote: { user_id: userId } } }, await requestId(`${userId}:me:${crypto.randomUUID()}`));
				if (undecided(connection, answer)) return answer;
				const you = answer.result?.you as Record<string, unknown> | undefined;
				await this.changeOwnUser(server, userId, { ...(typeof you?.user_id === "string" ? { id: you.user_id } : {}), name, sent: true });
			}
		})().finally(() => this.naming.delete(key));
		this.naming.set(key, sending);
		return sending;
	}

	/** Hook, after this server's user changed their name: each owner that has it gets the new one, now or on its next connection. */
	onProfile(userId: string): void {
		if (isRemoteForm(userId)) return;
		for (const server of this.owners()) {
			this.queueChange(server, { user_id: userId });
			void this.flushQueue(server);
		}
	}

	// ─────────────────────────── mirror: members ───────────────────────────

	/**
	 * A user of the owner's membership record, in a local room: a remote user
	 * joins or leaves it (the server's own change, not charged; one removed
	 * here is not joined again). Links, system identities, and this server's
	 * own users (whose memberships are this server's) are left out; but with
	 * `own`, one of those joins it too.
	 */
	private async copyMember(server: string, roomId: string, user: Record<string, unknown>, joined: boolean, own = false): Promise<void> {
		const place = this.placeOf(server, user);
		if (!place || ("own" in place && !own)) return;
		const local = await this.localUser(server, user);
		if (!local) return;
		await this.host.runMutation(async () => {
			if (joined === this.isMember(roomId, local.userId)) return;
			if (joined && this.remote.left(local.userId, roomId, this.now())) return;
			try {
				this.host.changeMemberNow({ userId: local.userId, roomId, join: joined, ipKey: FEDERATION_IP_KEY, system: true });
			} catch (error) {
				// Past a limit (such as the private rooms one user may be in): left out.
				if ((!(error instanceof StoreError) && !isProtocolError(error)) || holdsLog(error)) throw error;
				console.warn(JSON.stringify({ event: "remote_member_skipped", server, room_id: roomId, user_id: local.userId, error: message(error) }));
			}
		});
	}

	/**
	 * An owner's membership record: each entry copied, but for one from before
	 * the mirror room. The link's own leave, of a room still mirrored, is one
	 * that it came back from while this mirror was away: the owner took this
	 * server's users out with it, so those in the room here join there again.
	 */
	private async copyMembership(server: string, record: Record<string, unknown>): Promise<void> {
		const target = this.localRoom(this.remote.mirror(this.now()), server, String(record.room_id));
		if (!target || Number(record.log_id) <= target.mirror.start) return;
		for (const member of (record.members as Array<Record<string, unknown>> | undefined) ?? []) {
			if (member.joined === false && this.isOwnLink(server, member.user)) {
				for (const { user_id } of this.store.rooms.members([target.roomId], REMOTE_MEMBERS_LIMIT, this.now()).get(target.roomId) ?? []) {
					if (!isRemoteForm(user_id) && !user_id.startsWith("~") && !this.linkServer(user_id)) this.queueChange(server, { user_id, owner_room: String(record.room_id), joined: true });
				}
			} else if (isObject(member.user)) await this.copyMember(server, target.roomId, member.user, member.joined !== false);
		}
	}

	/**
	 * The members a room record of the owner's lists (a `room_list` with
	 * `members`, or a `room_update` `joined`), into the room's mirror: remote
	 * users and, in a thread, this server's own users (such as its creator),
	 * whose join goes back as one the owner has already, which changes nothing.
	 */
	private async joinListed(server: string, room: Record<string, unknown>, users: unknown): Promise<void> {
		const byId = new Map(((users as Array<Record<string, unknown>> | undefined) ?? []).map((user) => [user.user_id, user]));
		const target = this.localRoom(this.remote.mirror(this.now()), server, String(room.room_id));
		if (!target) return;
		const leaving = (user: Record<string, unknown>) => {
			const place = this.placeOf(server, user);
			return !!place && "own" in place && !!this.remote.mirror(this.now()).servers[server]?.memberships?.some((item) => item.user_id === place.own && item.owner_room === room.room_id && item.joined === false);
		};
		for (const member of (room.members as Array<Record<string, unknown>> | undefined) ?? []) {
			// Who left here meanwhile: the owner has yet to hear of it.
			if (leaving(byId.get(member.user_id) ?? member)) continue;
			await this.copyMember(server, target.roomId, byId.get(member.user_id) ?? member, true, target.roomId !== target.mirror.room_id);
		}
	}

	/**
	 * Mirror hook, after a membership record here: a local user's join or
	 * leave of a mirror room or thread goes to the owner as their remote
	 * user's `room_join` or `room_leave`, in the background.
	 */
	private forwardMembership(record: Record<string, unknown>): void {
		const roomId = record.room_id;
		const mirror = typeof roomId === "string" ? this.mirrorOf(roomId) : undefined;
		if (!mirror || mirror.stopped) return;
		let queued = false;
		for (const member of (record.members as Array<Record<string, unknown>> | undefined) ?? []) {
			const userId = (member.user as Record<string, unknown> | undefined)?.user_id;
			if (typeof userId !== "string" || userId.startsWith("~") || isRemoteForm(userId) || this.linkServer(userId)) continue;
			this.queueChange(mirror.room.server, { user_id: userId, owner_room: mirror.ownerRoom, joined: member.joined !== false });
			queued = true;
		}
		if (queued) void this.flushQueue(mirror.room.server);
	}

	/**
	 * A local join, leave or name for the owner, kept until the owner answers
	 * it: a close or an outage only delays it to the next connection. A later
	 * change of the same user, and room, replaces it.
	 */
	private queueChange(server: string, change: Omit<QueuedChange, "id">): void {
		this.updateServer(server, (entry) => {
			const id = `${change.user_id}:${change.owner_room === undefined ? "name" : `${change.joined ? "join" : "leave"}:${change.owner_room}`}:${this.now()}`;
			entry.memberships = [...(entry.memberships ?? []).filter((item) => item.owner_room !== change.owner_room || item.user_id !== change.user_id), { ...change, id }].slice(-MAX_QUEUED);
		});
		// The alarm sends it, if no connection does first (onAlarm).
		void this.host.wakeAt(this.now() + MIRROR_CHECK_MS).catch(() => undefined);
	}

	/** Puts a queued change back as `next`, behind the others, or without one forgets it; unless another replaced it. */
	private settleQueued(server: string, id: string, next?: QueuedChange): void {
		this.updateServer(server, (entry) => {
			const rest = (entry.memberships ?? []).filter((item) => item.id !== id);
			if (next && rest.length < (entry.memberships ?? []).length) rest.push(next);
			if (rest.length) entry.memberships = rest;
			else delete entry.memberships;
		});
	}

	/**
	 * Sends the queued joins, leaves and names of one owner, one flush at a
	 * time, as work that keeps the connection open, dialing it for a join or a
	 * leave. One the owner does not answer, or not for now, goes behind the
	 * others, and again on a later flush (the next connection, or the alarm)
	 * once its wait has passed: at most MAX_TRIES times.
	 */
	private flushQueue(server: string): Promise<void> {
		return this.inTurn(`queue ${server}`, async () => {
			const queued = () => this.remote.mirror(this.now()).servers[server]?.memberships ?? [];
			const due = queued().filter((item) => !(item.after !== undefined && item.after > this.now()));
			const session = this.session(server);
			if (!due.length || (!session.connection?.open && (due.every((item) => item.owner_room === undefined) || !this.owners().includes(server)))) return;
			session.inflight += 1;
			try {
				const connection = await this.ensure(server);
				for (const item of due) {
					if (!queued().some((other) => other.id === item.id)) continue;
					const answer = await this.sendChange(connection, server, item);
					if (answer?.error) console.warn(JSON.stringify({ event: "remote_membership_refused", server, owner_room: item.owner_room, user_id: item.user_id, tries: (item.tries ?? 0) + 1, error: answer.error.message ?? answer.error.code }));
					this.settleQueued(server, item.id, answer && undecided(connection, answer) ? triedAgain(item, this.now(), answer) : undefined);
					if (!connection.open) return;
				}
			} finally {
				session.inflight -= 1;
				this.touch(server);
			}
		}).catch((error) => {
			console.warn(JSON.stringify({ event: "remote_membership_not_sent", server, error: message(error) }));
		});
	}

	/** Sends one queued change: the user's name, if the owner has not had it, before their join or leave; their name alone only to an owner that has them. */
	private async sendChange(connection: LinkConnection, server: string, item: QueuedChange): Promise<ReplyFrame | undefined> {
		if (item.owner_room === undefined && !(await this.ownUser(server, item.user_id))?.sent) return undefined;
		const named = await this.sendProfile(connection, server, item.user_id);
		if (item.owner_room === undefined || (named && unanswered(connection, named))) return named;
		return connection.call(item.joined ? "room_join" : "room_leave", { room_id: item.owner_room, ext: { remote: { user_id: item.user_id } } }, await requestId(item.id));
	}

	// ─────────────────────────── mirror: copies ───────────────────────────

	/**
	 * The owner's body as this server shows it: its `mentions` mapped to this
	 * server's IDs, its text as its author wrote it (the extension's clients
	 * read references in it relative to the author's server), and its embeds
	 * as embeds, each as the owner sent it: `kind`, `title`, the owner's
	 * `url`, `og` with its media, and the kind's own fields. The store gives
	 * them this server's `embed_id`s, mapped from the owner's (copyEmbeds). A
	 * live text (an `append`, or a `terminal` without `output`) is not carried
	 * until it ends, when the owner saves the message again.
	 */
	private async mapIn(server: string, body: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
		const source = body ?? {};
		const markdown = source.format === "markdown";
		const ids = new Map<string, string>();
		for (const id of Array.isArray(source.mentions) ? source.mentions : []) {
			if (typeof id !== "string" || id.startsWith("~") || ids.has(id)) continue;
			ids.set(id, this.localIdOf(server, id));
		}
		const text = typeof source.text === "string" ? source.text : "";
		const embeds = (Array.isArray(source.embeds) ? source.embeds : []).filter((embed): embed is Record<string, unknown> => isObject(embed) && !unfinished(embed));
		return {
			text, format: markdown ? "markdown" : "plain", ...(embeds.length ? { embeds: structuredClone(embeds) } : {}),
			...(ids.size ? { mentions: [...new Set(ids.values())] } : {}),
		};
	}

	/**
	 * An owner's `user_id` in a mention, as this server knows the user: a
	 * remote user by its ID on the owner, one ending in `@` and this server's
	 * host as this server's user, another with an `@` as it is, and any other
	 * the owner's user, as its remote user here would be named.
	 */
	private localIdOf(server: string, ownerId: string): string {
		const known = this.remote.userByPeer(server, ownerId, this.now()) ?? (isRemoteForm(ownerId) ? undefined : this.remote.user(server, ownerId, this.now()));
		if (known) return known.userId;
		const self = `@${addressAuthority(this.host.self)}`;
		if (ownerId.endsWith(self) && !ownerId.slice(0, -self.length).includes("@")) return ownerId.slice(0, -self.length);
		if (isRemoteForm(ownerId)) return ownerId;
		return remoteUserIdCandidate(ownerId, server, 1)!;
	}

	/**
	 * A message snapshot of the owner: a new snapshot of its copy (made on
	 * the first), as its author here, with `ext.remote` the original's; one
	 * whose author is not its copy's changes nothing (left out, and logged).
	 * One no newer than the one the copy has (`seen`) changes nothing: the
	 * owner's log can be read twice, and a room's again once another's was.
	 * One left out is not seen, so it keeps no other out (as in Go's mirror):
	 * only the place in the owner's log moves past it. A move out of the
	 * mirrored rooms deletes the copy, and is not seen either: it may be a
	 * move to a thread that is not here yet, as its mirror room is still being
	 * filled in, whose reading brings it back there. A later snapshot of a
	 * deleted message restores it; a copy hidden here takes nothing more, nor does a remote
	 * user removed from the room here. One by this server's own user is
	 * written only when it deletes the user's copy (moderation on the
	 * owner), or when this mirror sent the write that made it (its
	 * SentRequest): an edit, a restore, a move, a change of format or
	 * mentions alike. Only the author saves a message there, so any other
	 * is the owner writing as this server's user (the recipe's
	 * Attribution), and is left out; one that changes nothing is not logged.
	 */
	private async copyMessage(server: string, snapshot: MessageSnapshot): Promise<void> {
		const original = snapshot.message_id;
		if (typeof original !== "string") return;
		const target = () => this.localRoom(this.remote.mirror(this.now()), server, snapshot.room_id);
		const room = target();
		const copy = this.remote.copyOf(server, original, this.now());
		if (copy ? Number(snapshot.log_id) <= copy.seen : !room || Number(snapshot.log_id) <= room.mirror.start) return;
		const author = await this.localUser(server, snapshot.from as unknown as Record<string, unknown>);
		if (!author) return;
		const body = await this.mapIn(server, snapshot.body);
		// The rest in the mutation that writes it: what an admin here hid or removed, or a stop, while it waited its turn holds.
		await this.host.runMutation(async () => this.writeCopy(server, snapshot, author, body, target()?.roomId));
	}

	/** Writes an owner's snapshot of a message (copyMessage) as `body` in the mirror room `roomId`, if any, within the caller's mutation. */
	private writeCopy(server: string, snapshot: MessageSnapshot, author: { userId: string; remote?: Remote }, body: Record<string, unknown>, roomId: string | undefined): void {
		const copy = this.remote.copyOf(server, snapshot.message_id, this.now());
		if (copy?.hidden || Number(snapshot.log_id) <= (copy?.seen ?? 0)) return;
		const current = copy ? this.remote.message(copy.messageId, this.now()) : undefined;
		// A copy changes only as its author here (Go's changeCopy): an owner's snapshot of it from anyone else, even a moderator
		// here, is left out. The owner's moderator's delete keeps its author's `from`, so it passes.
		if (current && current.authorId !== author.userId) {
			console.warn(JSON.stringify({ event: "remote_not_author_left_out", server, message_id: snapshot.message_id, log_id: snapshot.log_id, user_id: author.userId, author_id: current.authorId }));
			return;
		}
		if (roomId === undefined || snapshot.deleted) {
			if (!copy || !current || current.deleted) return;
			// Out of the rooms mirrored, it goes from here too; but a mirror room that stopped keeps its copies as they were.
			if (!snapshot.deleted && this.mirrorOf(current.roomId)?.stopped) return;
			this.write(author, { message_id: copy.messageId, room_id: current.roomId, deleted: true }, server, snapshot, !snapshot.deleted);
			return;
		}
		if (!copy && this.remote.left(author.userId, roomId, this.now())) return;
		// Nothing to show until a live text ends (mapIn): a new copy waits for it, and a copy keeps what it has.
		if (body.text === "" && body.embeds === undefined) return;
		const replyTo = this.replyCopy(server, snapshot.reply_to?.message_id, current);
		// The copy as it is here again (a record read again) is no change, and is not logged.
		const same = current !== undefined && sameCopy(current, roomId, body, replyTo === copy?.messageId ? undefined : replyTo);
		// This server's own user: a new message or any save (an edit, a restore, a move) needs the write this mirror sent.
		const sent = author.remote === undefined ? this.findSent(server, (entry) => entry.method === "message" && entry.user_id === author.userId &&
			(copy ? entry.message_id === snapshot.message_id : entry.message_id === undefined && entry.owner_room === snapshot.room_id)) : undefined;
		if (author.remote === undefined && !sent && !same) {
			console.warn(JSON.stringify({ event: "remote_unsent_left_out", server, kind: copy ? "save" : "message", user_id: author.userId, owner_room: snapshot.room_id, message_id: snapshot.message_id, log_id: snapshot.log_id }));
			return;
		}
		try {
			if (same) this.remote.noteSeen(copy!.messageId, seenId(snapshot.log_id) ?? copy!.seen);
			else {
				this.write(author, {
					...(copy ? { message_id: copy.messageId } : {}),
					room_id: roomId,
					body,
					...(replyTo && replyTo !== copy?.messageId ? { reply_to: { message_id: replyTo } } : {}),
				}, server, snapshot);
			}
		} catch (error) {
			if (!(error instanceof StoreError) || holdsLog(error) || this.store.rooms.get(roomId, this.now())) throw error;
			return this.gone(server, snapshot.room_id, Number(snapshot.log_id));
		}
		if (sent) this.dropSent(server, sent.id);
	}

	/**
	 * The copy here of the message an owner's snapshot replies to (`original`),
	 * by its `remote_copies` row. A copy that left this SQLite for a tier below
	 * has none any more (forgetCopy): then a save of a copy keeps the reply it
	 * has, when that copy's row went too, as a save that resubmits its
	 * `reply_to` unchanged is accepted after its target leaves (SPEC.md §4,
	 * `reply_to`); a new copy is made without it.
	 */
	private replyCopy(server: string, original: unknown, current: { replyTo?: string } | undefined): string | undefined {
		if (typeof original !== "string" || !original) return undefined;
		const copy = this.remote.copyOf(server, original, this.now())?.messageId;
		if (copy !== undefined) return copy;
		const kept = current?.replyTo;
		return kept !== undefined && !this.remote.originalOf(kept, this.now()) ? kept : undefined;
	}

	/** Writes a copy, or its delete, within the caller's mutation; `moved`: a delete for a move out of the mirrored rooms, which is not seen. */
	private write(author: { userId: string; remote?: Remote }, params: Record<string, unknown>, server: string, original: MessageSnapshot, moved = false): void {
		const name = this.store.accounts.get(author.userId)?.name;
		// The copy's origin: the owner's room and message, its time, and the author's ID when it is a user of the owner.
		const own = author.remote && sameAddress(author.remote.server, server) && author.remote.via === undefined;
		const remote = {
			server, ...(own ? { user_id: author.remote!.user_id } : {}), room_id: original.room_id, message_id: original.message_id,
			...(/^\d+$/.test(original.message_id) ? { at: original.message_id } : {}),
		};
		const input: StoreMutationInput = {
			userId: author.userId, tier: "registered", ipKey: FEDERATION_IP_KEY, method: "message", now: this.now(), system: true, params,
			identity: { user_id: author.userId, ...(name ? { name } : {}), tier: "registered" },
			remote: { message: remote, copy: { server, message_id: original.message_id, ...(moved ? {} : { seen: seenId(original.log_id) }) }, ...(author.remote ? { user: author.remote as Record<string, unknown> } : {}) },
		};
		const result = this.store.messages.mutate(input);
		for (const record of result.broadcasts) this.host.broadcastRecord(record);
		if (result.message && result.message.prev_log_id === undefined) this.host.pushFor(result.message);
	}

	/**
	 * The owner's reactions record: each user's set on the copy, as that
	 * user here. A set of this server's own user is written only when this
	 * mirror sent it (its SentRequest); any other changes nothing.
	 */
	private async copyReactions(server: string, record: Record<string, unknown>): Promise<void> {
		if (typeof record.message_id !== "string") return;
		const original = record.message_id;
		const logId = Number(record.log_id);
		const known = this.remote.copyOf(server, original, this.now());
		if (!known || logId <= known.reactionsSeen) return;
		const sets: Array<{ user: { userId: string; remote?: Remote }; emojis: string[] }> = [];
		for (const set of (record.reactions as Array<Record<string, unknown>> | undefined) ?? []) {
			const user = await this.localUser(server, set.from as Record<string, unknown> | undefined);
			if (user) sets.push({ user, emojis: (Array.isArray(set.emojis) ? set.emojis : []).filter((emoji): emoji is string => typeof emoji === "string") });
		}
		// As a message's (copyMessage): decided in the mutation that writes them, all in one.
		await this.host.runMutation(async () => {
			const copy = this.remote.copyOf(server, original, this.now());
			if (!copy || copy.hidden) return;
			const room = this.remote.message(copy.messageId, this.now())?.roomId;
			for (const { user, emojis } of sets) {
				if (room && this.remote.left(user.userId, room, this.now())) continue;
				const sent = user.remote === undefined ? this.findSent(server, (entry) => entry.method === "reactions" && entry.user_id === user.userId && entry.message_id === original) : undefined;
				if (user.remote === undefined && !sent) {
					// The set as it is here again (a record that carries every set) is no change.
					if (!sameSet(this.remote.reactionSet(copy.messageId, user.userId, this.now()), emojis)) {
						console.warn(JSON.stringify({ event: "remote_unsent_left_out", server, kind: "reactions", user_id: user.userId, message_id: original, log_id: record.log_id }));
					}
					continue;
				}
				try {
					const result = this.store.messages.mutate({
						userId: user.userId, tier: "registered", ipKey: FEDERATION_IP_KEY, method: "reactions", now: this.now(), system: true,
						params: { message_id: copy.messageId, emojis },
						identity: { user_id: user.userId, tier: "registered" },
						remote: { copy: { server, message_id: original }, ...(user.remote ? { user: user.remote as Record<string, unknown> } : {}) },
					});
					for (const broadcast of result.broadcasts) this.host.broadcastRecord(broadcast);
					if (result.reactions) this.host.reactionsFor(result.reactions);
				} catch (error) {
					// A set this server refuses all the same: it stays as it was.
					if (!(error instanceof StoreError) || holdsLog(error)) throw error;
				}
				if (sent) this.dropSent(server, sent.id);
			}
			const seen = seenId(record.log_id);
			if (seen !== undefined) this.remote.noteSeen(copy.messageId, seen, true);
		});
	}

	/**
	 * A room record of the owner: a thread of a mirrored room that the link
	 * has joined gets a thread of the mirror room (once), whose `title` and
	 * `description` follow each later record. A private mirror room has no
	 * threads here; nor does a mirror thread's thread.
	 */
	private async copyRoom(server: string, record: Record<string, unknown>): Promise<void> {
		const ownerThread = record.room_id;
		const parent = record.parent_room_id;
		if (typeof ownerThread === "string" && parent === undefined) this.checkPrivacy(server, record);
		if (typeof ownerThread !== "string" || typeof parent !== "string") return;
		// A room record is whole: a field it lacks is cleared here too.
		const fields = { title: typeof record.title === "string" ? record.title : "", description: typeof record.description === "string" ? record.description : "" };
		await this.host.runMutation(async () => {
			// As a message's (copyMessage): decided in the mutation that writes it, so a thread has one mirror thread, and a room that stopped gets none.
			const state = this.remote.mirror(this.now());
			const mirror = state.rooms.find((room) => room.server === server && room.owner_room === parent && !room.unshared);
			if (!mirror || mirror.stopped?.includes(ownerThread) || (mirror.left_out?.[ownerThread] ?? 0) > this.now()) return;
			const known = mirror.threads[ownerThread];
			const existing = known ? this.store.rooms.get(known, this.now()) : undefined;
			// One that history retention here removed is made again once something is said in it (gone).
			if (known ? !existing : mirror.room_id.startsWith("private_")) return;
			if (existing && (existing.title ?? "") === fields.title && (existing.description ?? "") === fields.description) return;
			const make = () => this.store.messages.mutate({
				userId: "~room", ipKey: FEDERATION_IP_KEY, method: "room_set", now: this.now(), system: true,
				params: known ? { room_id: known, ...fields } : { parent_room_id: mirror.room_id, ...fields },
				identity: { user_id: "~room" },
				remote: { room: { server, room_id: ownerThread } },
			});
			let result: StoreMutationResult;
			try {
				result = make();
			} catch (error) {
				// Past a limit on rooms, it is not asked for on every connection.
				if (!known && error instanceof StoreError && !holdsLog(error)) this.changeRoom(mirror.room_id, (room) => { (room.left_out ??= {})[ownerThread] = this.now() + Math.min(error.retryAfterMs ?? MAX_WAIT_MS, MAX_WAIT_MS); });
				throw error;
			}
			if (!result.room) return;
			if (!known) {
				mirror.threads[ownerThread] = result.room.room_id;
				delete mirror.left_out?.[ownerThread];
				this.remote.setMirror(state, this.now());
			}
			this.host.roomChanged(result.room);
		});
	}

	// ─────────────────────────── mirror: forwarding ───────────────────────────

	/**
	 * A local user's write in a mirror room or one of its threads
	 * (`message`, `reactions`, `room_set`): sent to the owner as that user's
	 * remote user, and answered when the owner's record has been copied
	 * here. False for a request about any other room, and for what stays
	 * here: a save of the mirror room itself, and an admin's or moderator's
	 * delete of another's copy (a hide).
	 */
	async forward(socket: unknown, client: FederationClient, request: RequestFrame, mayDeleteAny: (userId: string) => boolean): Promise<boolean> {
		const roomId = this.requestRoom(request);
		const mirror = roomId === undefined ? undefined : this.mirrorOf(roomId);
		if (!mirror) return false;
		if (request.method === "room_set" && !mirror.thread && typeof request.params.room_id === "string") return false;
		if (request.method === "message" && request.params.deleted === true && typeof request.params.message_id === "string" && client.userId) {
			const author = this.store.messages.author(request.params.message_id, this.now());
			if (author && author !== client.userId && mayDeleteAny(client.userId)) {
				this.remote.hide(request.params.message_id, this.now());
				return false;
			}
		}
		const server = mirror.room.server;
		if (mirror.stopped) throw { name: "denied", message: `This ${mirror.thread ? "thread" : "room"} no longer mirrors ${addressAuthority(server)}, and takes no more writes` } satisfies ProtocolError;
		if (client.tier !== "registered" || !client.userId) throw { name: "denied", message: "Sign in to write in a shared room" } satisfies ProtocolError;
		if (request.method === "room_set" && typeof request.params.room_id !== "string" && mirror.room.room_id.startsWith("private_")) throw { name: "denied", message: "Private rooms have no threads on this server" } satisfies ProtocolError;
		const body = request.params.body as Record<string, unknown> | undefined;
		if (request.method === "message" && Array.isArray(body?.embeds) && body.embeds.length) {
			throw { name: "invalid_params", message: `${addressAuthority(server)}, which hosts this room, takes no attachments from this server: post a link instead` } satisfies ProtocolError;
		}
		if (request.method === "reactions" && this.remote.message(String(request.params.message_id), this.now())?.deleted) throw { name: "denied", message: "You cannot react to a deleted message" } satisfies ProtocolError;
		const session = this.session(server);
		session.inflight += 1;
		try {
			let connection: LinkConnection;
			try {
				connection = await withTimeout(this.ensure(server), FORWARD_TIMEOUT_MS);
			} catch {
				throw unreachable(server);
			}
			const userId = client.userId;
			// The user's remote user has its name on the owner before their first write, unless the owner does not take it: that is no reason to refuse the write.
			const named = await this.sendProfile(connection, server, userId);
			if (named && unanswered(connection, named)) throw unreachable(server);
			const params = await this.mapOut(server, request, mirror.ownerRoom, client);
			const id = await requestId(`${userId}:${request.id ?? this.now()}`);
			// Kept before it goes, so its record writes as the user however soon it comes, also after a restart.
			const sent = sentRequest(request.method, params, userId, id, this.now());
			if (sent) this.noteSent(server, sent);
			const answer = await connection.call(request.method, params, id, FORWARD_TIMEOUT_MS);
			await connection.settled();
			if (answer.error) {
				// A refusal makes no record; a write that got no answer may have made one, which a later read brings.
				if (sent && !unanswered(connection, answer)) this.dropSent(server, id);
				// Of a message that exists, it may be about another room, which the message is in by now: what the owner says of the link's rooms decides.
				if (remoteReason(answer.error) === "not_joined" && (request.method === "room_set" || (request.method === "message" && params.message_id === undefined))) this.stop(server, mirror.ownerRoom, Infinity, "owner");
				throw this.ownerError(server, answer.error, connection);
			}
			const result = await this.mapResult(server, request, answer.result ?? {}, Date.now() + COPY_WAIT_MS);
			// The new message's copy is here: its record came, or this was a resend the owner had made already.
			if (sent?.owner_room !== undefined) this.dropSent(server, id);
			this.host.reply(socket, request, result);
			return true;
		} finally {
			session.inflight -= 1;
			this.touch(server);
		}
	}

	/** The local room a forwardable request is about. */
	private requestRoom(request: RequestFrame): string | undefined {
		const params = request.params;
		if (request.method === "message") return typeof params.room_id === "string" ? params.room_id : undefined;
		if (request.method === "reactions") return typeof params.message_id === "string" ? this.remote.message(params.message_id, this.now())?.roomId : undefined;
		if (request.method === "room_set") return typeof params.room_id === "string" ? params.room_id : typeof params.parent_room_id === "string" ? params.parent_room_id : undefined;
		return undefined;
	}

	/** The owner's error, for the mirror's user: as it is; a closed connection or no answer is `retry_after`. */
	private ownerError(server: string, error: NonNullable<ReplyFrame["error"]>, connection: LinkConnection): ProtocolError {
		if (unanswered(connection, { error })) return unreachable(server);
		return { name: ERROR_NAMES[error.code] ?? "internal_error", message: (error.message ?? "Owner refused the request").slice(0, 200), ...(error.data ? { data: error.data } : {}) };
	}

	/**
	 * A local request's params with its IDs mapped to the owner's: rooms,
	 * messages (from the copies), users; never its text. A `reply_to` naming
	 * a copy that left this SQLite for a tier below, whose `remote_copies` row
	 * went with it, is found there as history serves it (olderOriginal), as a
	 * reply to any message there is.
	 */
	private async mapOut(server: string, request: RequestFrame, ownerRoom: string, client: FederationClient): Promise<Record<string, unknown>> {
		const userId = client.userId!;
		const params = request.params;
		const ext = { remote: { user_id: userId } };
		// From the copy's row, not its `ext`, which a tombstone lacks (a restore of the user's deleted message).
		const original = (copy: unknown) => {
			if (typeof copy !== "string") return undefined;
			const origin = this.remote.originalOf(copy, this.now());
			return origin?.server === server ? origin.originalId : undefined;
		};
		const unknown = () => ({ name: "invalid_params", message: `That message is not on ${addressAuthority(server)}` }) satisfies ProtocolError;
		if (request.method === "reactions") {
			const messageId = original(params.message_id);
			if (!messageId) throw unknown();
			return { message_id: messageId, emojis: params.emojis, ext };
		}
		if (request.method === "room_set") {
			const fields = { ...(params.title !== undefined ? { title: params.title } : {}), ...(params.description !== undefined ? { description: params.description } : {}) };
			return typeof params.room_id === "string" ? { room_id: ownerRoom, ...fields, ext } : { parent_room_id: ownerRoom, ...fields, ext };
		}
		const out: Record<string, unknown> = { room_id: ownerRoom, ext };
		if (typeof params.message_id === "string") {
			const messageId = original(params.message_id);
			if (!messageId) throw unknown();
			out.message_id = messageId;
		}
		if (params.deleted !== undefined) out.deleted = params.deleted;
		const replyId = (params.reply_to as Record<string, unknown> | undefined)?.message_id;
		let replyOriginal = original(replyId);
		if (!replyOriginal && typeof replyId === "string") {
			const below = await this.host.olderOriginal(client, replyId);
			if (below?.server === server) replyOriginal = below.originalId;
		}
		if (replyOriginal) out.reply_to = { message_id: replyOriginal };
		const body = params.body as Record<string, unknown> | undefined;
		if (body && typeof body === "object") {
			const ids = new Map<string, string>();
			for (const id of Array.isArray(body.mentions) ? body.mentions : []) {
				if (typeof id !== "string" || ids.has(id)) continue;
				ids.set(id, await this.ownerIdOf(server, id));
			}
			// The text goes as its author wrote it: only the IDs of `mentions` are mapped.
			out.body = {
				...(typeof body.text === "string" ? { text: body.text } : {}),
				...(body.format !== undefined ? { format: body.format } : {}),
				...(ids.size ? { mentions: [...new Set(ids.values())] } : {}),
			};
		}
		return out;
	}

	/**
	 * A mentioned local user ID as the owner knows the user: a remote user of
	 * the owner by its exact ID, another remote user by its ID on the owner,
	 * this server's user by its ID there (from a `me` or a record), else
	 * their remote user ID, `<user_id>@<this host>`. A mention sends no `me`.
	 */
	private async ownerIdOf(server: string, userId: string): Promise<string> {
		if (isRemoteForm(userId)) {
			const user = this.remote.userById(userId, this.now());
			if (!user) return userId;
			if (sameAddress(user.server, server) && user.via === undefined) return user.remoteId;
			return user.peerId && sameAddress(user.via ?? user.server, server) ? user.peerId : userId;
		}
		const own = await this.ownUser(server, userId);
		return own?.id ?? `${userId}@${addressAuthority(this.host.self)}`;
	}

	/**
	 * The owner's result, with its IDs mapped back to this server's: a new
	 * message's copy, or a new thread's mirror thread. The owner sends the
	 * record before the result, so on a live connection it is here already;
	 * one dialed meanwhile holds records while it catches up, and one that
	 * closed is dialed again. So the answer waits for it, for a limited time.
	 */
	private async mapResult(server: string, request: RequestFrame, result: Record<string, unknown>, deadline: number): Promise<Record<string, unknown>> {
		if (request.method === "message" && typeof request.params.message_id === "string") return { message_id: request.params.message_id };
		if (request.method === "room_set" && typeof request.params.room_id === "string") return { room_id: request.params.room_id };
		const ownerId = request.method === "message" ? result.message_id : request.method === "room_set" ? result.room_id : undefined;
		if (typeof ownerId !== "string") return {};
		const find = request.method === "message"
			? () => this.remote.copyOf(server, ownerId, this.now())?.messageId
			: () => this.remote.mirror(this.now()).rooms.find((room) => room.server === server && room.threads[ownerId])?.threads[ownerId];
		for (let tries = 0; ; tries += 1) {
			const local = find();
			if (local) return request.method === "message" ? { message_id: local } : { room_id: local };
			if (Date.now() >= deadline) break;
			const session = this.sessions.get(server);
			if (session?.connecting) await session.connecting.catch(() => undefined);
			else if (!session?.connection?.open) await this.ensure(server).catch(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
			else await new Promise((resolve) => setTimeout(resolve, Math.min(500, 50 * (tries + 1))));
		}
		console.warn(JSON.stringify({ event: "remote_copy_late", server, method: request.method, id: ownerId }));
		throw { name: "retry_after", message: `${addressAuthority(server)} has it; its copy here is on its way, and sending it again with the same id is safe`, data: { retry_after: 5 } } satisfies ProtocolError;
	}

	// ─────────────────────────── mirror: an owner that connects here ───────────────────────────

	/** Whether a user object of the owner's is this server's link there: the user the link signed in as, or a link's bound to this server's address (as on a connection the owner opened). */
	private isOwnLink(server: string, user: unknown): boolean {
		if (!isObject(user)) return false;
		const you = this.sessions.get(server)?.connection?.you?.user_id;
		if (you !== undefined && user.user_id === you) return true;
		return isLinkUser(user) && sameAddress(remoteOf(user)?.server, this.host.self);
	}

	/**
	 * Whether an `auth` is an owner's (the recipe's Link connections): one
	 * that states a server's address in `ext.remote.server`, with a token of
	 * this server's `/remote accept`, or the token this server keeps for the
	 * owner at that address. Anything else signs in as usual, a link of this
	 * server's own included.
	 */
	ownerToken(token: string, params: Record<string, unknown>): boolean {
		const stated = remoteOf(params)?.server;
		if (typeof stated !== "string") return false;
		const state = this.remote.mirror(this.now());
		if (state.accepts?.some((entry) => entry.token === token)) return true;
		const server = normalizeServerAddress(stated);
		return server !== undefined && !!token && state.servers[server]?.token === token;
	}

	/**
	 * An owner's sign-in here (ownerToken), with the address it states in
	 * `ext.remote.server`: a token of `/remote accept` is bound to the address
	 * of its first sign-in, which is refused when it is this server's own, or
	 * has the host and port of another server this server links to (their
	 * users would get the same `user_id`s), and later sign-ins with it must
	 * state the same one. The owner's address, and the `you` this mirror
	 * answers with: the owner as it knows it, with no account.
	 */
	ownerSignIn(token: string, params: Record<string, unknown>): { server: string; you: Record<string, unknown> } {
		const stated = remoteOf(params)?.server;
		const server = typeof stated === "string" ? normalizeServerAddress(stated) : undefined;
		if (server === undefined) throw { name: "invalid_params", message: "ext.remote.server must be the owner's WebSocket address, ws:// or wss://" } satisfies ProtocolError;
		const state = this.remote.mirror(this.now());
		const invite = state.accepts?.find((entry) => entry.token === token);
		const you = { user_id: addressAuthority(server), name: addressAuthority(server), ext: { remote: { server } } };
		if (!invite) {
			// The owner of a link that it made itself (`/remote invite` there, `/remote connect` here).
			if (token && state.servers[server]?.token === token) return { server, you };
			throw { name: "denied", message: "Token is not valid here; ask this server's admin for a new invite" } satisfies ProtocolError;
		}
		if (invite.server !== undefined && invite.server !== server) throw { name: "denied", message: "Token is bound to another server" } satisfies ProtocolError;
		let changed = false;
		if (invite.server === undefined) {
			if (server === this.host.self) throw { name: "denied", message: "ext.remote.server is this server's own address" } satisfies ProtocolError;
			const authority = addressAuthority(server);
			if (!authorityFitsId(authority)) throw { name: "invalid_params", message: `Host of ${server} cannot end a user_id, so its users could have none here` } satisfies ProtocolError;
			const clash = [...Object.values(this.remote.links(this.now())).map((link) => link.server), ...Object.keys(state.servers)].find((other) => other !== server && addressAuthority(other) === authority);
			if (clash) throw { name: "denied", message: `${server} has the host and port of ${clash}, which this server links to already` } satisfies ProtocolError;
			invite.server = server;
			changed = true;
			console.log(JSON.stringify({ event: "remote_owner_bound", server, by: invite.by }));
		}
		// The token of the link's latest sign-in is the one this mirror dials with (the recipe's Links).
		const entry = state.servers[server] ??= { token, cursor: 0 };
		let linked = false;
		if (entry.token !== token || !entry.accepted) {
			// Linked anew (a new invite, or after a revoke or refusal): as after `/remote connect`, the owner may have forgotten this server's users.
			linked = true;
			entry.token = token;
			entry.accepted = true;
			delete entry.refused;
			delete entry.members_checked;
			changed = true;
		}
		if (changed) this.remote.setMirror(state, this.now());
		if (linked) {
			this.keepServer(server);
			// Its members come again into the rooms mirrored already, as into a new one: their remote users may have gone meanwhile (retire).
			this.membersStale(server);
			void this.forgetSent(server);
		}
		return { server, you };
	}

	/**
	 * A frame on a socket that an owner opened here and signed in on
	 * (ownerSignIn), which the host hands over as it comes, `ready` once the
	 * owner's `server` frame came. Taken up as this mirror's connection to
	 * that owner (adopt) the first time this instance sees it, as after the
	 * object slept. Resolves once the frame is handled.
	 */
	ownerFrame(socket: unknown, id: string, server: string, data: string, ready: boolean): Promise<void> {
		const session = this.session(server);
		let connection = session.connection?.id === id ? session.connection : session.leaving?.id === id ? session.leaving : undefined;
		if (!connection) {
			// Revoked since it signed in.
			if (!this.remote.mirror(this.now()).servers[server]?.token) {
				this.host.closeSocket(socket, 1008, "This link was revoked");
				return Promise.resolve();
			}
			connection = this.adopt(session, socket, id, ready);
		}
		return connection.receive(data);
	}

	/** The host saw an owner's socket close (adopt). */
	ownerClosed(id: string): void {
		for (const session of this.sessions.values()) if (session.connection?.id === id) session.connection.ended();
	}

	private revived = false;

	/**
	 * Takes up, once an instance, the sockets that owners opened here before
	 * it started, as after the object slept on them: those whose `server`
	 * frame came, as they are. The others wait for their next frame
	 * (ownerFrame).
	 */
	private revive(): void {
		if (this.revived) return;
		this.revived = true;
		for (const owner of this.host.ownerSockets()) {
			if (!owner.ready) continue;
			const session = this.session(owner.server);
			if (session.connection?.open && session.connection.inbound) continue;
			this.adopt(session, owner.socket, owner.id, true);
		}
	}

	/**
	 * Makes a socket that the owner opened this mirror's connection to it:
	 * one this mirror dialed closes, as the recipe's Who connects has it. One
	 * that is not `ready` waits for the owner's `server` frame, then reads
	 * what this mirror missed, as a dial does (startOwner). On one whose
	 * object slept, nothing was under way: a request awaiting its answer, and
	 * a read holding frames back, keep the object awake.
	 */
	private adopt(session: Session, socket: unknown, id: string, ready: boolean): LinkConnection {
		const { server } = session;
		const connection = LinkConnection.adopt(socket as WebSocket, server, id, {
			hold: !ready, ready,
			close: (code, reason) => this.host.closeSocket(socket, code, reason),
			onFrame: (frame) => this.onFrame(session, frame),
			onClose: (closed) => {
				console.log(JSON.stringify({ event: "remote_owner_closed", server }));
				if (session.connection !== closed) return;
				session.connection = undefined;
				session.since = undefined;
				// The owner connects again when it has records, and this mirror dials it when it has something to send (ensure).
			},
		});
		const own = session.connection;
		session.connection = connection;
		session.tries = 0;
		if (session.idle !== undefined) clearTimeout(session.idle);
		session.idle = undefined;
		if (own && own !== connection) own.close(own.inbound ? "The owner connected again" : "The owner connected");
		console.log(JSON.stringify({ event: "remote_owner_connected", server, ready }));
		if (ready) {
			session.since = this.now();
			return connection;
		}
		const starting: Promise<LinkConnection> = this.startOwner(session, connection, socket).catch((error) => {
			console.warn(JSON.stringify({ event: "remote_owner_start_failed", server, error: message(error) }));
			connection.close("Could not read the owner's rooms");
			throw error;
		}).finally(() => {
			if (session.connecting === starting) session.connecting = undefined;
		});
		starting.catch(() => undefined);
		session.connecting = starting;
		return connection;
	}

	/**
	 * Once the owner sent its `server` frame on a connection it opened, this
	 * mirror reads as on one it dialed: it stops what the link left
	 * (checkRooms), makes a mirror room for each room the link joined of an
	 * owner whose link came from `/remote accept` (adoptRooms), and catches up
	 * from its place in the owner's log, holding live records meanwhile. No
	 * webhook: the owner connects when it has records.
	 */
	private async startOwner(session: Session, connection: LinkConnection, socket: unknown): Promise<LinkConnection> {
		const { server } = session;
		if (!await connection.waitGreeting(GREETING_MS)) throw new Error("no server frame");
		if (!connection.open) throw new Error("connection closed");
		this.host.ownerReady(socket);
		await connection.holding(async () => {
			session.stay = true;
			const accepted = this.remote.mirror(this.now()).servers[server]?.accepted;
			// How far the owner's log goes, before its rooms are listed (as connectRoom): a room's own latest record says nothing of its threads'.
			const latest = accepted ? Number((await connection.call("history", { limit: 1 }, await requestId(`mirror-owner-log:${this.now()}`))).result?.latest_log_id) || 0 : 0;
			const joined = await this.checkRooms(server, connection);
			if (accepted && joined) await this.adoptRooms(server, joined, latest);
			await this.catchUp(server, connection);
		});
		session.since = this.now();
		this.attend(server);
		return connection;
	}

	/**
	 * Makes a mirror room for each of `rooms`, the owner's rooms that its link
	 * has joined, that is not mirrored yet, for an owner whose link came from
	 * this server's `/remote accept`: the admin who made the invite it signed
	 * in with last is its creator, told of it in the room where they made
	 * the invite. Its threads come with it (fill). `latest` is where the
	 * owner's log went when the rooms were listed, if known.
	 */
	private async adoptRooms(server: string, rooms: Array<Record<string, unknown>>, latest: number): Promise<void> {
		const state = this.remote.mirror(this.now());
		const token = state.servers[server]?.token;
		const invite = state.accepts?.find((entry) => entry.server === server && entry.token === token) ?? state.accepts?.filter((entry) => entry.server === server).at(-1);
		if (!invite) return;
		const creator = this.store.accounts.get(invite.by);
		if (!creator) {
			console.warn(JSON.stringify({ event: "remote_mirror_creator_gone", server, by: invite.by }));
			return;
		}
		let made = false;
		for (const owned of rooms) {
			if (typeof owned.room_id !== "string" || owned.parent_room_id !== undefined) continue;
			if (this.localRoom(this.remote.mirror(this.now()), server, owned.room_id)) continue;
			const claim = `${server} ${owned.room_id}`;
			if (this.connects.has(claim)) continue;
			this.connects.add(claim);
			try {
				const room = await this.makeMirrorRoom(server, owned, latest, { userId: invite.by, ...(creator.name ? { name: creator.name } : {}), ipKey: FEDERATION_IP_KEY });
				if (!room) continue;
				made = true;
				console.log(JSON.stringify({ event: "remote_mirror_room_made", server, owner_room: owned.room_id, room_id: room.room_id }));
				this.host.noticeUser(invite.by, invite.room, mirroringText(room, server));
			} catch (error) {
				if (holdsLog(error)) throw error;
				console.warn(JSON.stringify({ event: "remote_mirror_room_refused", server, owner_room: owned.room_id, error: message(error) }));
				this.host.noticeUser(invite.by, invite.room, `Could not mirror room \`${owned.room_id}\` from ${addressAuthority(server)}: ${message(error)}`.slice(0, 300));
			} finally {
				this.connects.delete(claim);
			}
		}
		if (made) await this.host.wakeAt(this.now() + MIRROR_CHECK_MS);
	}

	// ─────────────────────────── mirror: waking ───────────────────────────

	/** Keeps an owner's connection while it works, and closes it after the linger with nothing in flight, or with nothing mirrored there. */
	private touch(server: string, waitMs = this.host.lingerMs): void {
		const session = this.sessions.get(server);
		if (!session) return;
		if (session.idle !== undefined) clearTimeout(session.idle);
		session.idle = undefined;
		// One that the owner opened stays for as long as the owner keeps it: idle, the object sleeps on it.
		if (!session.connection || session.connection.inbound || ((session.stay || this.host.lingerMs <= 0) && this.owners().includes(server))) return;
		session.idle = setTimeout(() => {
			session.idle = undefined;
			// At work: whatever ends it touches this again, and in case nothing does, this looks again.
			if (session.inflight > 0 || session.connection?.busy || session.connecting) return this.touch(server, Math.max(this.host.lingerMs, 1_000));
			const connection = session.connection;
			session.connection = undefined;
			session.tries = 0;
			connection?.close();
		}, waitMs);
	}

	/**
	 * After a connection to an owner ended other than to sleep, or could not
	 * be made, or something on it is still to do: goes on in a moment, or once
	 * `afterMs` has passed. A few times, each after twice as long; then the
	 * alarm does.
	 */
	private again(session: Session, afterMs = 0): void {
		if (session.retry !== undefined || session.tries >= MAX_RETRIES || !this.owners().includes(session.server)) return;
		session.retry = setTimeout(() => {
			session.retry = undefined;
			this.visit(session.server);
		}, Math.min(Math.max(RETRY_MS * 2 ** session.tries, afterMs), MIRROR_CHECK_MS));
		session.tries += 1;
	}

	/**
	 * Connects to an owner, if this server mirrors any room there still, or
	 * goes on with what waits on the connection there is. An owner that
	 * connects here (MirrorServer.accepted) is not dialed just to read: it
	 * connects when it has records. Only what waits to be sent or filled in
	 * dials it (attend).
	 */
	private visit(server: string): void {
		if (!this.owners().includes(server)) return;
		this.revive();
		if (this.sessions.get(server)?.connection?.open || this.remote.mirror(this.now()).servers[server]?.accepted) this.attend(server);
		else this.wakeUp(server);
	}

	/**
	 * The wake route (`POST /remote/wake/<key>`, index.ts): an owner's
	 * webhook call or verification. 410 for a key this server no longer
	 * serves (no room of that owner mirrored, or its token revoked), which
	 * removes the registration there; 401 for a signature that does not verify; a verification is
	 * answered with the challenge's response, and a call with 204, after
	 * which the mirror reads that owner, unless it is connected.
	 */
	async wake(key: string, headers: Headers, body: string): Promise<Response> {
		const state = this.remote.mirror(this.now());
		let server: string | undefined;
		for (const candidate of Object.keys(state.servers)) {
			if (state.servers[candidate].token && await wakeKey(candidate) === key && state.rooms.some((room) => room.server === candidate && !room.unshared)) server = candidate;
		}
		if (server === undefined) return new Response(null, { status: 410 });
		// The registration's result can come after its verification, and changes the `endpoint_id` and maybe the keys that sign it.
		const session = this.session(server);
		if (session.registering) await withTimeout(session.registering, REGISTRATION_WAIT_MS).catch(() => undefined);
		const entry = this.remote.mirror(this.now()).servers[server];
		const keys = (entry.keys ?? []).map((text) => base64Decode(text.slice(WEBHOOK_PUBLIC_KEY_PREFIX.length))).filter((bytes): bytes is Uint8Array<ArrayBuffer> => bytes?.byteLength === 32);
		const challenge = headers.get("webhook-challenge");
		const endpointId = entry.endpoint_id;
		if (!keys.length || endpointId === undefined) {
			// Registered before the keys were kept: a call still wakes the mirror, which registers again.
			if (challenge === null) this.wakeUp(server);
			return new Response(null, { status: 204 });
		}
		const timestamp = Number(headers.get("webhook-timestamp"));
		const msgId = headers.get("webhook-id") ?? "";
		const fresh = Number.isSafeInteger(timestamp) && Math.abs(timestamp - Math.floor(this.now() / 1_000)) <= WEBHOOK_TOLERANCE_SECONDS;
		if (!fresh || !msgId || !await verifyWebhookSignature(keys, endpointId, msgId, timestamp, body, headers.get("webhook-signature") ?? "")) return new Response(null, { status: 401 });
		if (challenge !== null) {
			// Answered with the newest key, one of those the owner's check accepts.
			return new Response(null, { status: 200, headers: { "webhook-challenge-response": await verificationResponse(keys[0], endpointId, challenge) } });
		}
		this.wakeUp(server, calledThrough(body));
		return new Response(null, { status: 204 });
	}

	/**
	 * Reads an owner, whose log goes to `through` or further: on a new
	 * connection or, where one is open, once the records did not come on it
	 * meanwhile, as when it was closing.
	 */
	private wakeUp(server: string, through = 0): void {
		const session = this.session(server);
		session.inflight += 1;
		void (async () => {
			const connection = await this.ensure(server);
			if (this.cursor(server) >= through) return;
			await new Promise((resolve) => setTimeout(resolve, LIVE_WAIT_MS));
			await connection.holding(async () => { if (this.cursor(server) < through) await this.catchUp(server, connection); }).catch(() => this.ensure(server));
		})().catch((error) => {
			console.warn(JSON.stringify({ event: "remote_wake_read_failed", server, error: message(error) }));
		}).finally(() => {
			session.inflight -= 1;
			this.touch(server);
		});
	}

	private started = false;

	/** Hook on this instance's first connection: each owner is read once, so a mirror that stopped catches up. */
	startup(): void {
		if (this.started) return;
		this.started = true;
		void this.onAlarm(this.now()).catch(() => undefined);
	}

	/**
	 * Alarm hook: while anything is mirrored, each owner is read now and then,
	 * in case a webhook call was lost. An owner that connects here is not: the
	 * alarm comes back for one only while something waits to be sent to it or
	 * filled in, so an object with nothing else to do sleeps until the owner
	 * has records.
	 */
	async onAlarm(now: number): Promise<void> {
		// Remote users of servers whose link and mirror ended, still to remove (retire).
		if (this.remote.retiring(now).length) await this.drainRetiring();
		const servers = this.owners();
		if (!servers.length) return;
		for (const server of servers) this.visit(server);
		const state = this.remote.mirror(this.now());
		const waiting = (server: string) => !!state.servers[server]?.memberships?.length || state.rooms.some((room) => room.server === server && !room.unshared && (room.filling || room.members));
		if (servers.some((server) => !state.servers[server]?.accepted || waiting(server))) await this.host.wakeAt(now + MIRROR_CHECK_MS);
	}
}

/**
 * What a forwarded write's record will be of, to know it when it comes
 * (SentRequest): a new message (by its owner room), a save (by the owner's
 * message), or a reactions set. Undefined for the rest, whose records need
 * none: a delete, and a thread's `room_set`, whose room record has no author.
 */
function sentRequest(method: string, params: Record<string, unknown>, userId: string, id: string, at: number): SentRequest | undefined {
	const base = { id, user_id: userId, at };
	if (method === "message" && params.deleted !== true) {
		if (typeof params.message_id === "string") return { ...base, method, message_id: params.message_id };
		if (typeof params.room_id === "string") return { ...base, method, owner_room: params.room_id };
	}
	if (method === "reactions" && typeof params.message_id === "string") return { ...base, method, message_id: params.message_id };
	return undefined;
}

/** Whether a copy is already what an owner's snapshot would make of it: in its room, not deleted, with the same body and reply. */
function sameCopy(current: { roomId: string; deleted: boolean; body?: Record<string, unknown>; replyTo?: string }, roomId: string, body: Record<string, unknown>, replyTo: string | undefined): boolean {
	const mentions = (value: unknown) => JSON.stringify(Array.isArray(value) ? value : []);
	const here = current.body ?? {};
	// Embeds as sent, without the embed_ids, which are each server's own.
	const embeds = (value: unknown) => JSON.stringify((Array.isArray(value) ? value : []).map((embed) => {
		const { embed_id: _id, ...fields } = isObject(embed) ? embed : {};
		return fields;
	}));
	return !current.deleted && current.roomId === roomId && current.replyTo === replyTo &&
		here.text === body.text && (here.format ?? "plain") === (body.format ?? "plain") && mentions(here.mentions) === mentions(body.mentions) &&
		embeds(here.embeds) === embeds(body.embeds);
}

/** Whether two reaction sets hold the same keys, but the custom ones (which a copy may leave out). */
function sameSet(here: readonly string[], there: readonly string[]): boolean {
	const plain = (set: readonly string[]) => [...new Set(set.filter((emoji) => !isEmojiKey(emoji)))].sort().join("\n");
	return plain(here) === plain(there);
}

/** What the admin of a new mirror room is told of it. */
function mirroringText(room: RoomRecord, server: string): string {
	const title = typeof room.title === "string" && room.title ? room.title : addressAuthority(server);
	return `Mirroring ${title} from ${addressAuthority(server)} in room \`${room.room_id}\`.`;
}

/**
 * The invite of `/remote accept`: this server's address and the token, in
 * the `apron:` form of a link (Appendix A.4), which goes to the owner's
 * admin's command or configuration, not to apps. No `room`: the owner shares
 * the room it is used in, or those its configuration names.
 */
export function acceptInvite(self: string, token: string): string {
	return `apron:?server=${self}&token=${token}`;
}

function base64Url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A usage error of `/remote`, answered without counting as a policy violation. */
function usage(text: string): ProtocolError {
	return { name: "invalid_params", message: text };
}

function unreachable(server: string): ProtocolError {
	return { name: "retry_after", message: `${addressAuthority(server)}, which hosts this room, cannot be reached`, data: { retry_after: 5 } };
}

function isProtocolError(error: unknown): boolean {
	return !!error && typeof error === "object" && typeof (error as Record<string, unknown>).name === "string" && typeof (error as Record<string, unknown>).message === "string";
}

/**
 * Whether an error is of the whole store, and sure to pass by itself: out of
 * its budget for the day, an operation paused for an hour, or storage that
 * does not answer. Anything else (storage that is full included) is of what it
 * was given, and may never pass.
 */
function holdsLog(error: unknown): boolean {
	return error instanceof StoreError && ["daily_budget", OPERATION_PAUSED, STORAGE_UNAVAILABLE].includes(String(error.data?.reason));
}

/** An owner's refusal of a request of this mirror's own, or no answer to it. */
class Refused extends Error {
	constructor(method: string, readonly answer: ReplyFrame) {
		super(`${method}: ${answer.error?.message ?? "no result"}`);
	}
}

/**
 * What failed as it is kept for its next try, or undefined after MAX_TRIES:
 * the first on the next connection, or as soon as this one is visited again,
 * and each later one after four times as long, but not before the owner's
 * `retry_after`.
 */
function triedAgain<T extends { tries?: number; after?: number }>(what: T, now: number, answer?: ReplyFrame): T | undefined {
	const tries = (what.tries ?? 0) + 1;
	if (tries >= MAX_TRIES) return undefined;
	const wait = Math.max((4 ** (tries - 1) - 1) * RETRY_MS, (Number(answer?.error?.data?.retry_after) || 0) * 1_000);
	return { ...what, tries, after: now + Math.min(wait, MAX_WAIT_MS) };
}

/** Whether an owner's room is one that `room` is being filled in with (MirrorFilling): itself or a thread of it, one without a mirror thread yet only when waited for by name. */
function fills(room: MirrorRoom, ownerRoom: unknown): boolean {
	if (!room.filling || typeof ownerRoom !== "string") return false;
	return room.filling.threads ? room.filling.threads.includes(ownerRoom) : ownerRoom === room.owner_room || (Object.hasOwn(room.threads, ownerRoom) && !room.stopped?.includes(ownerRoom));
}

/** Has nothing more to join of the members of one of a mirror room's owner rooms. */
function joinedAll(room: MirrorRoom, ownerRoom: string): void {
	delete room.members?.[ownerRoom];
	if (room.members && !Object.keys(room.members).length) delete room.members;
}

/** A record's log ID as `seen` keeps it. */
function seenId(logId: unknown): number | undefined {
	const value = Number(logId);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : isProtocolError(error) ? String((error as Record<string, unknown>).message) : String(error);
}

/**
 * An owner's name for a user as a remote user keeps it: cleaned as this server's own are (which can make it longer),
 * and at most 64 code points. So a name from a record compares equal to the one it gave.
 */
function remoteName(name: string): string {
	return cleanName(fitName(cleanName(name)));
}

/** A name cut to 64 code points. */
function fitName(name: string): string {
	return [...name].slice(0, 64).join("");
}

/**
 * Whether an owner's embed is still being written, which a copy leaves out until it ends: a live text (§4.8.5), an
 * `append` or a `terminal` without its `output`; or an `upload` without its `url` (§4.8.4).
 */
function unfinished(embed: Record<string, unknown>): boolean {
	return embed.kind === "append" || (embed.kind === "terminal" && embed.output === undefined) || (embed.kind === "upload" && embed.url === undefined);
}

/** A `history` result's records across its arrays, in `log_id` order, a room record before others of its `log_id` (a thread before its messages). */
function pageRecords(result: Record<string, unknown>): Array<{ kind: string; record: Record<string, unknown> }> {
	const records: Array<{ kind: string; record: Record<string, unknown> }> = [];
	for (const kind of ["rooms", "messages", "reactions", "memberships"]) {
		for (const record of (result[kind] as Array<Record<string, unknown>> | undefined) ?? []) records.push({ kind, record });
	}
	return records.sort((a, b) => Number(a.record.log_id) - Number(b.record.log_id) || Number(b.kind === "rooms") - Number(a.kind === "rooms"));
}

/** The log ID an owner's thin webhook call says its log reaches (§4.9.4 `latest_log_id`), or 0. */
function calledThrough(body: string): number {
	try {
		const latest = Number((JSON.parse(body) as { params?: { latest_log_id?: unknown } } | null)?.params?.latest_log_id);
		return Number.isSafeInteger(latest) ? latest : 0;
	} catch {
		return 0;
	}
}

/** A `history` result's effective lower bound (§4.3.3): `history_log_id`, or `latest_log_id + 1` when that is null; undefined when unreadable. */
function lowerBound(result: Record<string, unknown>): number | undefined {
	const bound = result.history_log_id === null ? Number(result.latest_log_id) + 1 : Number(result.history_log_id);
	return Number.isSafeInteger(bound) ? bound : undefined;
}

/** Whether a request's error is the connection's own (closed, or no answer in time), not the owner's answer. */
function unanswered(connection: LinkConnection, answer: ReplyFrame): boolean {
	return !connection.open || (answer.error?.code === -32603 && /^no answer to |^not connected|closed|failed/.test(answer.error?.message ?? ""));
}

/** Whether a request may be sent again: it got no answer, or an error that says not now (`retry_after`, `internal_error`). */
function undecided(connection: LinkConnection, answer: ReplyFrame): boolean {
	return answer.error !== undefined && (unanswered(connection, answer) || answer.error.code === -32002 || answer.error.code === -32603);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })]).finally(() => clearTimeout(timer));
}
