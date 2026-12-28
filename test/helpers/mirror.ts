import { env, runInDurableObject } from 'cloudflare:test';
import { vi } from 'vitest';
import { openStore, type MessageSnapshot, type Store, type StoreConfig } from '../../src/store';
import { Federation, type FederationClient, type FederationHost } from '../../src/remote/federation';

// A mirror (extension `ext:remote`, src/remote/federation.ts) over a store of
// its own, and stand-in owners for it to mirror.

export const OWNER = 'ws://a.example/ws';
export const SELF = 'wss://demo.test/ws';

export type Frame = Record<string, any>;
export type Mirror = Federation;
/** One start of the mirror: `restart()` gives another over the same storage, as a new instance has it. */
export interface Started { mirror: Mirror; store: Store; restart: () => Started; mutation: FederationHost['runMutation']; notices: string[]; replies: Array<Record<string, unknown>> }

/** Mirrors OWNER's room `ops` in `general`, read through `cursor`, from `start`. */
export function mirrorOps(store: Store, cursor = 0, start = 0): void {
	store.remote!.setMirror({
		rooms: [{ room_id: 'general', server: OWNER, owner_room: 'ops', start, threads: {} }], servers: { [OWNER]: { token: 't', cursor } },
	});
}

/**
 * A fresh store in its own object with ext:remote on, and the mirror over
 * it, which mirrors nothing yet. Mutations run one at a time, in order, as
 * the server's own (runMutation).
 */
export async function withMirror<T>(
	name: string, fn: (started: Started, state: DurableObjectState) => Promise<T>, host: Partial<FederationHost> = {}, config: Partial<StoreConfig> = {},
): Promise<T> {
	return runInDurableObject(env.DEMO.getByName(`${name}-${crypto.randomUUID()}`), async (_instance, state) => {
		const stores: Store[] = [];
		const start = (): Started => {
			const store = openStore(state, { ...config, remote: true });
			stores.push(store);
			const notices: string[] = [];
			const replies: Array<Record<string, unknown>> = [];
			let tail: Promise<unknown> = Promise.resolve();
			const mutation: FederationHost['runMutation'] = (run) => {
				const mine = tail.then(run);
				tail = mine.catch(() => undefined);
				return mine;
			};
			const mirror: Mirror = new Federation({
				store, self: SELF, lingerMs: 60_000, storage: state.storage, runMutation: mutation,
				broadcastRecord: () => undefined, roomChanged: () => undefined, roomCreated: () => undefined,
				changeMemberNow: (change) => {
					const result = store.rooms.changeMembership({ ...change, now: Date.now() });
					if (result.membership) mirror.onRecord({ method: 'membership', params: result.membership.params as Record<string, unknown> });
					return result.changed;
				},
				remoteUsersLeft: () => undefined,
				reply: (_socket, _request, result) => { replies.push(result); }, notice: (_socket, _room, text) => { notices.push(text); }, userChanged: () => undefined,
				mintLinkToken: async () => 't', mintLinkInvite: async () => 't', forgetLinkTokens: async () => undefined, forgetWebhooks: () => undefined, closeConnectionsOf: () => undefined,
				wakeAt: async () => undefined, pushFor: () => undefined, reactionsFor: () => undefined, mayDial: () => true, olderOriginal: async () => undefined,
				ownerSockets: () => [], ownerReady: () => undefined, closeSocket: () => undefined, noticeUser: () => undefined,
				...host,
			});
			return { mirror, store, restart: start, mutation, notices, replies };
		};
		// No owner answers until a test has one do so.
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('down', { status: 503 }));
		const started = start();
		started.store.lifecycle.initialize();
		try {
			return await fn(started, state);
		} finally {
			// Mirroring nothing, none of them dials again, into another test's owner.
			for (const store of stores) store.remote!.setMirror({ rooms: [], servers: {} });
			vi.restoreAllMocks();
		}
	});
}

export function addUser(state: DurableObjectState, userId: string, name: string, roles: string[] = []): FederationClient {
	const now = Date.now();
	state.storage.sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json) VALUES (?, '', ?, 'registered', ?, ?, ?)", userId, name, now, now, JSON.stringify(roles));
	return { userId, name, roles, tier: 'registered', ipKey: `ip-${userId}` };
}

/** A message's latest snapshot, as stored. */
export function snapshotOf(state: DurableObjectState, messageId: string): MessageSnapshot | undefined {
	const row = state.storage.sql.exec<{ record_json: string }>(
		'SELECT r.record_json FROM message_state m JOIN records r ON r.room_id = m.room_id AND r.log_id = m.latest_log_id WHERE m.message_id = ?', messageId,
	).toArray()[0];
	return row ? JSON.parse(row.record_json) as MessageSnapshot : undefined;
}

/** Waits until `check` holds, or fails naming `what`. */
export async function eventually(what: string, check: () => unknown, ms = 5_000): Promise<void> {
	for (const end = Date.now() + ms; !check(); await new Promise((resolve) => setTimeout(resolve, 5))) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
	}
}

interface OwnerRoom { room_id: string; parent_room_id?: string; title: string; private?: true; members: string[]; joined: boolean; log_id: string }

/**
 * A stand-in owner with rooms and a log, which answers each connection that
 * a mirror dials: it lists its rooms, pages through its log, takes writes,
 * and sends what it logs live. `before` sees each request with its answer
 * made: a promise it returns holds that answer back, and `'close'` closes
 * the connection in its place.
 */
export class FakeOwner {
	readonly rooms = new Map<string, OwnerRoom>();
	readonly log: Array<{ kind: 'rooms' | 'messages' | 'memberships'; record: Frame }> = [];
	readonly requests: Frame[] = [];
	readonly open = new Set<WebSocket>();
	/** The params of its `server` frame. */
	server: Frame = {};
	pageSize = 100;
	/** The error it answers a method with, in place of doing it. */
	readonly refuses = new Map<string, Frame>();
	online = true;
	/** Whether its list of all rooms leaves out their members, as too long with them (§4.2.1). */
	brief = false;
	before: (frame: Frame) => Promise<unknown> | 'close' | undefined = () => undefined;
	/** The mirror's users' names, as this owner has them: from `ext.remote.name` of their requests, or a `me`'s `name`. */
	readonly names = new Map<string, string>();
	private last = 1_000;

	constructor() {
		this.room('ops', { title: 'Ops', members: ['carol'] });
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
			if (!this.online) return new Response('down', { status: 503 });
			const [near, far] = Object.values(new WebSocketPair());
			far.accept();
			far.addEventListener('message', (event) => { void this.answer(far, JSON.parse(String(event.data))); });
			far.addEventListener('close', () => this.open.delete(far));
			setTimeout(() => far.send(JSON.stringify({ method: 'server', params: { apron: 11, ...this.server } })), 0);
			return new Response(null, { status: 101, webSocket: near });
		});
	}

	get head(): number { return this.last; }
	sent(method: string): Frame[] { return this.requests.filter((frame) => frame.method === method).map((frame) => frame.params); }

	room(roomId: string, fields: Partial<OwnerRoom>): void {
		const room: OwnerRoom = { title: roomId, members: [], joined: true, ...this.rooms.get(roomId), ...fields, room_id: roomId, log_id: this.id() };
		this.rooms.set(roomId, room);
		const { members, joined, ...record } = room;
		this.append('rooms', record, { method: 'room_update', params: { updated: [record] } });
	}

	post(roomId: string, messageId: string, text: string, from: Frame = { user_id: 'carol', name: 'Carol' }): void {
		this.say(roomId, { message_id: messageId, from, body: { text } });
	}

	/** Logs a message snapshot, Carol's unless `fields` says whose. */
	say(roomId: string, fields: Frame): void {
		const record = { log_id: this.id(), room_id: roomId, from: { user_id: 'carol', name: 'Carol' }, ...fields };
		this.append('messages', record, { method: 'message', params: record });
	}

	member(roomId: string, userId: string, joined: boolean): void {
		const room = this.rooms.get(roomId)!;
		room.members = [...room.members.filter((id) => id !== userId), ...(joined ? [userId] : [])];
		const user = ownerUser(userId);
		if (userId === 'link_1') room.joined = joined;
		const record = { log_id: this.id(), room_id: roomId, members: [{ user, joined }] };
		this.append('memberships', record, { method: 'room_update', params: { memberships: [record], ...(userId === 'link_1' && !joined ? { left: [{ room_id: roomId }] } : {}) } });
	}

	close(): void {
		for (const socket of this.open) socket.close(1001, 'going away');
		this.open.clear();
	}

	/**
	 * Connects to a whole server's `/ws` (`stub`) as an owner that opens the
	 * link's connection (the recipe's Link connections): it waits for the
	 * mirror's `server` frame, signs in with `token` and its address, and,
	 * once the mirror answers with `you`, sends its own `server` frame and
	 * answers the mirror from then on as on a connection the mirror dialed.
	 * What the mirror sent before the swap, and its answer to the sign-in.
	 */
	async dialIn(stub: DurableObjectStub, token: string, address = OWNER, ip = 'o'.repeat(22)): Promise<{ socket: WebSocket; reply: Frame; before: Frame[] }> {
		const response = await stub.fetch('https://demo.test/ws', { headers: { Upgrade: 'websocket', 'X-Apron-Trusted-IP-Key': ip } });
		const socket = response.webSocket!;
		const before: Frame[] = [];
		let swapped = false;
		socket.addEventListener('message', (event) => {
			const frame = JSON.parse(String(event.data));
			if (swapped) void this.answer(socket, frame);
			else before.push(frame);
		});
		socket.addEventListener('close', () => this.open.delete(socket));
		socket.accept();
		await eventually('the mirror\'s server frame', () => before.some((frame) => frame.method === 'server'));
		socket.send(JSON.stringify({ method: 'auth', id: 'owner-auth', params: { scheme: 'token', token, ext: { remote: { server: address } } } }));
		await eventually('the mirror\'s answer to the sign-in', () => before.some((frame) => frame.id === 'owner-auth'));
		const reply = before.find((frame) => frame.id === 'owner-auth')!;
		if (reply.result) {
			swapped = true;
			this.open.add(socket);
			socket.send(JSON.stringify({ method: 'server', params: { apron: 11, ...this.server } }));
		}
		return { socket, reply, before };
	}

	private id(): string { return String(this.last += 1); }

	private append(kind: 'rooms' | 'messages' | 'memberships', record: Frame, live: Frame): void {
		this.log.push({ kind, record: structuredClone(record) });
		for (const socket of this.open) socket.send(JSON.stringify(live));
	}

	private async answer(socket: WebSocket, frame: Frame): Promise<void> {
		this.requests.push(frame);
		const refused = this.refuses.get(frame.method);
		const result = refused ? { error: refused } : this.result(socket, frame);
		const wait = this.before(frame);
		if (wait === 'close') return socket.close(1001, 'going away');
		if (wait) await wait;
		if (frame.method === 'auth' || this.open.has(socket)) socket.send(JSON.stringify({ id: frame.id, ...(result.error ? result : { result }) }));
	}

	private result(socket: WebSocket, { method, params, id }: Frame): Frame {
		if (method === 'auth') {
			this.open.add(socket);
			return { you: { user_id: 'link_1', ext: { remote: { server: SELF } } } };
		}
		if (method === 'push_register') return { endpoint_id: `wh_${id}` };
		const remoteId = params?.ext?.remote?.user_id;
		if (typeof remoteId === 'string') {
			const name = method === 'me' && typeof params.name === 'string' ? params.name : params.ext.remote.name;
			if (typeof name === 'string' && name) this.names.set(remoteId, name);
		}
		if (method === 'me') return { you: { user_id: `${params.ext.remote.user_id}@demo.test`, name: this.names.get(params.ext.remote.user_id) ?? params.ext.remote.user_id } };
		if (method === 'room_list') {
			const members = params.members && !(this.brief && !params.room_id);
			const listed = [...this.rooms.values()].filter((room) => room.joined && (params.room_id ? room.room_id === params.room_id : !params.parent_room_id || room.parent_room_id === params.parent_room_id));
			return {
				joined: listed.map(({ members: there, joined, ...room }) => ({
					...room, latest_log_id: String(Math.max(...this.log.filter((entry) => entry.record.room_id === room.room_id).map((entry) => Number(entry.record.log_id)))), history_log_id: '1',
					...(members ? { members: there.map((user_id) => ({ user_id })) } : {}),
				})),
				...(members ? { users: [...new Set(listed.flatMap((room) => room.members))].map(ownerUser) } : {}),
			};
		}
		if (method === 'history') {
			// As one out of most of its day's budget (its `degraded` tier): the newest pages, and what came after a place, alone.
			if (params.after !== undefined && params.before !== undefined) return { error: { code: -32002, message: 'Loading older history is off while the server is busy', data: { retry_after: 40_000 } } };
			const matching = this.log.filter(({ record }) => this.rooms.get(record.room_id)?.joined && (!params.room_id || record.room_id === params.room_id) &&
				Number(record.log_id) >= Number(params.after) && Number(record.log_id) <= Number(params.before ?? Infinity));
			const page = matching.slice(0, Math.min(params.limit ?? 100, this.pageSize));
			const of = (kind: string) => page.filter((entry) => entry.kind === kind).map((entry) => entry.record);
			return {
				rooms: of('rooms'), messages: of('messages'), memberships: of('memberships'), more: matching.length > page.length, latest_log_id: String(this.last), history_log_id: '1',
				...(page.length ? { first_log_id: page[0].record.log_id, last_log_id: page.at(-1)!.record.log_id } : {}),
			};
		}
		if (method === 'message') {
			const messageId = params.message_id ?? `sent-${id}`;
			const user = params.ext.remote.user_id;
			this.post(params.room_id, messageId, params.body.text, { user_id: `${user}@demo.test`, name: this.names.get(user) ?? user, ext: { remote: { server: SELF, user_id: user } } });
			return { message_id: messageId };
		}
		// A remote user's join or leave, logged as the owner logs it, unless it changes nothing.
		if ((method === 'room_join' || method === 'room_leave') && typeof params.ext?.remote?.user_id === 'string' && this.rooms.has(params.room_id)) {
			const userId = `${params.ext.remote.user_id}@demo.test`;
			if (this.rooms.get(params.room_id)!.members.includes(userId) !== (method === 'room_join')) this.member(params.room_id, userId, method === 'room_join');
		}
		return {};
	}
}

/** A user object of the stand-in owner's: its link, a remote user of the mirror's (`<id>@demo.test`, as it calls them), or its own. */
function ownerUser(userId: string): Frame {
	if (userId === 'link_1') return { user_id: userId, ext: { remote: { server: SELF } } };
	if (userId.endsWith('@demo.test')) return { user_id: userId, name: userId.slice(0, -'@demo.test'.length), ext: { remote: { server: SELF, user_id: userId.slice(0, -'@demo.test'.length) } } };
	return { user_id: userId, name: userId };
}

/** The invite of the stand-in owner's room. */
export const inviteTo = (roomId = 'ops') => `apron:?server=${OWNER}&room=${roomId}&token=apron_invite_x`;
