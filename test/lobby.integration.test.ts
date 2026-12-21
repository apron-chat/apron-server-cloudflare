import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';
import { PUSH_POLICY } from '../src/budget';
import { type Store, openStore } from '../src/store';
import { sqliteOf } from '../src/store/open';
import { SCHEMA_VERSION } from '../src/store/schema';
import { LOBBY_TITLE, WAKE_SCOPES } from '../src/domain';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';
import { withStore } from './helpers/store';
import { noAuditSink, type AdminAuditEvent, type AuditSink } from '../src/commands/audit';
import { softPasskey } from './helpers/webauthn';
import { importWebhookSigningKey, signWebhookToken } from '../src/webhook';

/**
 * Access modes (`ACCESS=lobby` and `ACCESS=private`): the lobby room, what
 * guests and waiting accounts see and may do, `/welcome`, `/lobby`,
 * the `server` frame of each, switching modes, and the schema 12 upgrade.
 * The suite sets the mode on the running object, as other suites set
 * GUEST_POSTING (vitest.config.ts sets it for the public mode).
 */

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const ADMIN_TOKEN = 'admin-token-lobby-0123456789ab';
const ORIGIN = 'http://localhost:5173';
const connect = (origin: string | null = ORIGIN) => open({ ip: `198.51.104.${nextIp++}`, origin });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

type Runtime = {
	config: Record<string, unknown>;
	lobbyReady: boolean;
	toggles: Map<string, boolean | undefined>;
	topLevelRooms: string[] | undefined;
	applyAccess(): void;
	store: Store;
	issueSession(userId: string, origin: string, now: number): Promise<string>;
};

/** Puts the running object in `access` mode, with the lobby open and the admin token set. */
async function setAccess(access: 'public' | 'lobby' | 'private'): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as Runtime;
		server.config = { ...server.config, access, lobbyRoom: 'lobby', guestPosting: access !== 'private', adminToken: ADMIN_TOKEN };
		server.lobbyReady = false;
		server.toggles.delete('lobby');
		server.store.server.setToggle('lobby', undefined);
		server.topLevelRooms = undefined;
		server.applyAccess();
	});
}

afterEach(() => setAccess('public'));

/** A user registered straight into the store (waiting or not), signed in on a new connection with a session token. */
async function signedIn(userId: string, options: { waiting?: boolean } = {}): Promise<{ peer: Peer; auth: Frame; token: string }> {
	const token = await runInDurableObject(stub(), async (instance) => {
		const runtime = instance as unknown as Runtime;
		runtime.store.accounts.register({
			userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
			...(options.waiting ? { waiting: true, rooms: ['lobby'] } : {}),
		});
		return runtime.issueSession(userId, ORIGIN, Date.now());
	});
	return { ...await resume(token), token };
}

/** Signs a new connection in with a session token. */
async function resume(token: string): Promise<{ peer: Peer; auth: Frame }> {
	const peer = await connect();
	await peer.next();
	await peer.next();
	const auth = await request(peer, 'auth', 'auth', { scheme: 'token', token });
	return { peer, auth };
}

async function signedInAdmin(): Promise<Peer> {
	const peer = await connect(null);
	await peer.next();
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
	return peer;
}

/** A member with the role `mod`, given by the admin. */
async function signedInMod(admin: Peer): Promise<{ peer: Peer; userId: string }> {
	const userId = unique('mod');
	const { peer } = await signedIn(userId);
	expect((await command(admin, 'role-mod', `/role ${userId} mod`)).frame.result).toEqual({});
	await until(peer, (frame) => frame.method === 'user' && frame.params.you?.roles?.includes('mod'));
	return { peer, userId };
}

/** Sets the store's guest posting limit per minute for a test, returning what it was. */
async function guestPostsPerMinute(value: number): Promise<number> {
	return runInDurableObject(stub(), (instance) => {
		const store = (instance as unknown as { store: { ops: { config: { guestPostsPerMinute: number } } } }).store.ops;
		const previous = store.config.guestPostsPerMinute;
		store.config.guestPostsPerMinute = value;
		return previous;
	});
}

async function guest(ip?: string): Promise<{ peer: Peer; auth: Frame; server: Frame }> {
	const peer = ip === undefined ? await connect() : await open({ ip, origin: ORIGIN });
	const server = await peer.next();
	await peer.next();
	const auth = await request(peer, 'auth', 'auth', { scheme: 'guest' });
	return { peer, auth, server };
}

/** Runs a command; its reply, the `~private` notice before it if any, and every frame before it. */
async function command(peer: Peer, id: string, text: string, roomId = 'general'): Promise<{ frame: Frame; notice?: Frame; skipped: Frame[] }> {
	const { frame, skipped } = await exchange(peer, id, 'command', { room_id: roomId, body: { text } });
	const notice = skipped.find((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private');
	return { frame, notice, skipped };
}

/** Registers a passkey over the wire on `peer`: begin, then finish with a software authenticator. */
async function registerPasskey(peer: Peer, id: string) {
	const passkey = await softPasskey(ORIGIN);
	const begun = await request(peer, `${id}-begin`, 'auth', { scheme: 'webauthn', action: 'register', step: 'begin' });
	if (begun.error) return { begun, finished: begun, passkey };
	const credential = await passkey.register(begun.result.public_key);
	const finished = await request(peer, `${id}-finish`, 'auth', { scheme: 'webauthn', action: 'register', step: 'finish', challenge_id: begun.result.challenge_id, credential });
	return { begun, finished, passkey };
}

/** A message posted in `general` by a member, for lookups others must not reach. */
async function generalMessage(peer: Peer): Promise<string> {
	const posted = await request(peer, unique('post'), 'message', { room_id: 'general', body: { text: 'members only' } });
	return posted.result.message_id;
}

const unknownRoom = (frame: Frame) => expect(frame.error, JSON.stringify(frame)).toMatchObject({ code: -32602 });
const denied = (frame: Frame) => expect(frame.error, JSON.stringify(frame)).toMatchObject({ code: -32001 });
/** Whether a frame is a logged membership of `userId`, a join or a leave. */
const membership = (userId: string, joined: boolean) => (frame: Frame) => frame.method === 'room_update' &&
	frame.params.memberships?.some((record: { members: Array<{ user: { user_id: string }; joined: boolean }> }) => record.members[0].user.user_id === userId && record.members[0].joined === joined);
/** A user's logged joins (true) and leaves (false) of the lobby, oldest first, from its history. */
async function lobbyLog(peer: Peer, userId: string): Promise<boolean[]> {
	const history = await request(peer, unique('history'), 'history', { room_id: 'lobby' });
	const records: Array<{ log_id: string; members: Array<{ user: { user_id: string }; joined: boolean }> }> = history.result.memberships;
	return records.sort((a, b) => Number(a.log_id) - Number(b.log_id)).flatMap((record) => record.members)
		.filter((entry) => entry.user.user_id === userId).map((entry) => entry.joined);
}

describe('configuration', () => {
	const base = { NODE_ENV: 'test' };
	it('defaults to public, and validates ACCESS, LOBBY_ROOM and GUEST_POSTING', () => {
		expect(loadConfig({ ...base })).toMatchObject({ access: 'public', lobbyRoom: 'lobby' });
		expect(loadConfig({ ...base, ACCESS: 'lobby', LOBBY_ROOM: 'front-door' })).toMatchObject({ access: 'lobby', lobbyRoom: 'front-door', guestPosting: true });
		expect(loadConfig({ ...base, ACCESS: 'private' })).toMatchObject({ access: 'private', guestPosting: false });
		expect(() => loadConfig({ ...base, ACCESS: 'secret' })).toThrow(/ACCESS must be public, lobby or private/);
		for (const room of ['general', 'private_1', '123', 'Lobby', 'a'.repeat(33)]) {
			expect(() => loadConfig({ ...base, ACCESS: 'lobby', LOBBY_ROOM: room }), room).toThrow(/LOBBY_ROOM/);
			// Read only where it is used.
			expect(loadConfig({ ...base, ACCESS: 'public', LOBBY_ROOM: room }).lobbyRoom, room).toBe('lobby');
			expect(loadConfig({ ...base, ACCESS: 'private', LOBBY_ROOM: room }).access, room).toBe('private');
		}
		// In a lobby, GUEST_POSTING says whether guests post there (on by
		// default); a private server has no guests, whatever it says.
		expect(loadConfig({ ...base, ACCESS: 'lobby', GUEST_POSTING: 'false' }).guestPosting).toBe(false);
		expect(loadConfig({ ...base, ACCESS: 'lobby', GUEST_POSTING: 'true' }).guestPosting).toBe(true);
		expect(loadConfig({ ...base, ACCESS: 'private', GUEST_POSTING: 'true' }).guestPosting).toBe(false);
		expect(loadConfig({ ...base, ACCESS: 'public', GUEST_POSTING: 'true' }).guestPosting).toBe(true);
	});
});

describe('lobby mode', () => {
	it('makes the Public Lobby, outside the created-room caps, and advertises it', async () => {
		await setAccess('lobby');
		const { peer, server } = await guest();
		try {
			expect(server.params.auth).toContain('guest');
			expect(server.params.signup).toEqual(['webauthn', 'token']);
			// No protocol change: the frame says nothing of the lobby.
			expect(server.params.ext.settings).not.toHaveProperty('lobby');
			const listed = await request(peer, 'list', 'room_list', {});
			expect([...listed.result.joined, ...listed.result.not_joined].map((room: { room_id: string }) => room.room_id)).toEqual(['lobby']);
			expect(listed.result.joined[0]).toMatchObject({ room_id: 'lobby', title: LOBBY_TITLE });
		} finally { peer.close(); }
		await withStore('lobby-caps', {}, (store) => {
			store.lifecycle.setAccess({ lobbyRoom: 'lobby', waitingRefused: false });
			expect(store.rooms.ensureLobby('lobby')).toMatchObject({ room_id: 'lobby', title: LOBBY_TITLE });
			// Made once; a second call adopts it as it is.
			expect(store.rooms.ensureLobby('lobby')).toBeNull();
			const counts = { createdTopLevelRooms: () => (sqliteOf(store) as unknown as { createdTopLevelRooms(): number }).createdTopLevelRooms(), recentRoomCount: (_kind: string, now: number) => store.rooms.counts(now).public.recent };
			expect(counts.createdTopLevelRooms()).toBe(0);
			expect(counts.recentRoomCount('public', Date.now() + 10_000)).toBe(0);
		});
	});

	it('takes welcome and description from the lobby before sign-in and for those it holds, and general\'s for members', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		try {
			expect((await request(admin, 'lobby-desc', 'room_set', { room_id: 'lobby', title: 'Public Lobby', description: 'Say hi to get in.' })).result).toEqual({ room_id: 'lobby' });
			expect((await request(admin, 'general-desc', 'room_set', { room_id: 'general', title: 'General', description: 'Members talk here.' })).result).toEqual({ room_id: 'general' });
			const { peer, server } = await guest();
			try {
				// The lobby's description once, as the description, and no `welcome` beside it.
				expect(server.params.description).toBe('Say hi to get in.');
				expect(server.params).not.toHaveProperty('welcome');
			} finally { peer.close(); }
			// With a description of the server's own, the lobby's is the `welcome`.
			expect((await command(admin, unique('server-desc'), '/server description A server for testing.')).frame.result).toEqual({});
			try {
				const { peer: other, server: framed } = await guest();
				try {
					expect(framed.params.description).toBe('A server for testing.');
					expect(framed.params.welcome).toBe('Say hi to get in.');
				} finally { other.close(); }
			} finally {
				expect((await command(admin, unique('server-clear'), '/server description')).frame.result).toEqual({});
			}
			// A member signing in is sent a member's frame.
			const { peer: member } = await signedIn(unique('member'));
			try {
				const { frame } = await until(member, (candidate) => candidate.method === 'server');
				expect(frame.params.description).toBe('Members talk here.');
				expect(frame.params.welcome).toBe('Members talk here.');
				expect(frame.params.ext.settings).not.toHaveProperty('lobby');
			} finally { member.close(); }
		} finally {
			await request(admin, 'lobby-clear', 'room_set', { room_id: 'lobby', title: 'Public Lobby' });
			await request(admin, 'general-clear', 'room_set', { room_id: 'general', title: 'General' });
			admin.close();
		}
	});

	it('never shows general\'s description before sign-in where the frame reads the lobby, or nothing', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const description = (frame: Frame) => [frame.params.description, frame.params.welcome];
		try {
			const saved = await request(admin, unique('general-desc'), 'room_set', { room_id: 'general', title: 'General', description: 'Members only talk here.' });
			expect(saved.result, JSON.stringify(saved)).toEqual({ room_id: 'general' });
			// A lobby without a description: none from general.
			const open = await connect();
			try {
				expect(description(await open.next())).not.toContain('Members only talk here.');
			} finally { open.close(); }
			// A closed lobby.
			expect((await command(admin, unique('close'), '/lobby close')).frame.result).toEqual({});
			const closed = await connect();
			try {
				const server = await closed.next();
				expect(server.params.description).toBeUndefined();
				expect(description(server)).not.toContain('Members only talk here.');
			} finally { closed.close(); }
			// Private.
			await setAccess('private');
			const shut = await connect();
			try {
				const server = await shut.next();
				expect(server.params.description).toBeUndefined();
				expect(description(server)).not.toContain('Members only talk here.');
			} finally { shut.close(); }
		} finally {
			await request(admin, unique('general-clear'), 'room_set', { room_id: 'general', title: 'General' });
			admin.close();
		}
	});

	it('a guest that makes an account in the lobby is renamed to it: the account\'s logged join, the guest\'s logged leave, then new with old and the role waiting', async () => {
		await setAccess('lobby');
		const { peer: member } = await signedIn(unique('watcher'));
		try {
			expect((await request(member, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const { peer, auth } = await guest();
			const guestId = auth.result.you.user_id;
			await until(member, (frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id === guestId);
			const { finished } = await registerPasskey(peer, 'register');
			const accountId = finished.result.you.user_id;
			expect(accountId).not.toMatch(/^guest_/);
			// The account's logged join of the lobby first, then the guest's logged
			// leave, then the rename: `new` (a waiting account) with `old` (the guest).
			const joined = await until(member, membership(accountId, true));
			expect(joined.skipped.some((frame) => frame.method === 'user' && frame.params.new?.user_id === accountId)).toBe(false);
			const left = await until(member, membership(guestId, false));
			expect(left.skipped.some((frame) => frame.method === 'user' && frame.params.new?.user_id === accountId)).toBe(false);
			const renamed = await until(member, (frame) => frame.method === 'user' && frame.params.new?.user_id === accountId);
			expect(renamed.frame.params.old).toEqual({ user_id: guestId, name: auth.result.you.name });
			expect(renamed.frame.params.new.roles).toEqual(['waiting']);
			// Its own connection is told too, after its result, so its client shows the guest's posts as the account's.
			const own = await until(peer, (frame) => frame.method === 'user' && frame.params.old !== undefined);
			expect(own.frame.params).toMatchObject({ new: { user_id: accountId, roles: ['waiting'] }, old: { user_id: guestId } });
			// The lobby's log shows the guest come and go, and the account stay.
			expect(await lobbyLog(member, guestId)).toEqual([true, false]);
			expect(await lobbyLog(member, accountId)).toEqual([true]);
			// Closing the account's connection logs nothing more for the guest.
			peer.close();
			const { peer: later } = await guest();
			await until(member, (frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id !== guestId && frame.params.memberships?.[0]?.members?.[0]?.joined === true);
			later.close();
			expect(await lobbyLog(member, guestId)).toEqual([true, false]);
		} finally { member.close(); }
	});

	it('a guest that signs up with an invite in the lobby becomes a member in the lobby and general, renamed to it, and leaves as the guest', async () => {
		await setAccess('lobby');
		const { peer: member } = await signedIn(unique('watcher'));
		const admin = await signedInAdmin();
		try {
			expect((await request(member, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const minted = await command(admin, unique('invite'), '/invite-code 1');
			const token = /apron_join_[A-Za-z0-9_-]+/.exec(minted.notice!.params.body.text)![0];
			const { peer, auth } = await guest();
			const guestId = auth.result.you.user_id;
			await until(member, membership(guestId, true));
			const signed = await request(peer, 'sign-up', 'auth', { scheme: 'token', token, name: 'Invited Guest' });
			const accountId = signed.result.you.user_id;
			expect(accountId).not.toMatch(/^guest_/);
			expect(signed.result.you.roles ?? []).not.toContain('waiting');
			// The account's logged joins (the lobby, then general) come to this connection after its result.
			const joinedIn = (roomId: string) => (frame: Frame) => membership(accountId, true)(frame) && frame.params.memberships[0].room_id === roomId;
			const joins = await until(peer, joinedIn('general'));
			expect(joins.skipped.some(joinedIn('lobby'))).toBe(true);
			// The lobby's members see the account join, the guest leave, then the rename.
			await until(member, membership(accountId, true));
			await until(member, membership(guestId, false));
			const renamed = await until(member, (frame) => frame.method === 'user' && frame.params.new?.user_id === accountId);
			expect(renamed.frame.params.old).toMatchObject({ user_id: guestId });
			expect(renamed.frame.params.new.roles).toEqual([]);
			expect(await lobbyLog(member, guestId)).toEqual([true, false]);
			expect(await lobbyLog(member, accountId)).toEqual([true]);
			// A member: general is its own.
			expect((await request(peer, 'general', 'history', { room_id: 'general' })).result).toBeDefined();
			peer.close();
		} finally { member.close(); admin.close(); }
	});

	it('charges a guest\'s join of the lobby at sign-in as a post: past the guest posting limit, neither it nor its leave is logged', async () => {
		await setAccess('lobby');
		const { peer: member } = await signedIn(unique('watcher'));
		const limit = await guestPostsPerMinute(1);
		const ip = `198.51.105.${nextIp++}`;
		try {
			expect((await request(member, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const first = await guest(ip);
			const firstId = first.auth.result.you.user_id;
			await until(member, membership(firstId, true));
			// The same address's next guest comes in, past its posting limit, unlogged.
			const second = await guest(ip);
			const secondId = second.auth.result.you.user_id;
			expect(second.auth.result.you).toMatchObject({ user_id: expect.stringMatching(/^guest_/) });
			second.peer.close();
			first.peer.close();
			await until(member, membership(firstId, false));
			// Another address's guest marks where the log has got to.
			const third = await guest();
			const thirdId = third.auth.result.you.user_id;
			await until(member, membership(thirdId, true));
			third.peer.close();
			await until(member, membership(thirdId, false));
			expect(await lobbyLog(member, firstId)).toEqual([true, false]);
			expect(await lobbyLog(member, secondId)).toEqual([]);
		} finally { await guestPostsPerMinute(limit); member.close(); }
	});

	it('logs a guest\'s every leave and rejoin of the lobby, each once', async () => {
		await setAccess('lobby');
		const { peer: member } = await signedIn(unique('watcher'));
		try {
			expect((await request(member, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const { peer, auth } = await guest();
			const guestId = auth.result.you.user_id;
			await until(member, membership(guestId, true));
			expect((await request(peer, 'leave', 'room_leave', { room_id: 'lobby' })).result).toEqual({});
			await until(member, membership(guestId, false));
			expect((await request(peer, 'rejoin', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			await until(member, membership(guestId, true));
			peer.close();
			await until(member, membership(guestId, false));
			expect(await lobbyLog(member, guestId)).toEqual([true, false, true, false]);
		} finally { member.close(); }
	});

	it('logs guests coming into and leaving the lobby for its members', async () => {
		await setAccess('lobby');
		const memberId = unique('watcher');
		const { peer: member } = await signedIn(memberId);
		try {
			expect((await request(member, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const { peer, auth } = await guest();
			const guestId = auth.result.you.user_id;
			const joined = await until(member, (frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id === guestId);
			expect(joined.frame.params.memberships[0]).toMatchObject({ room_id: 'lobby', log_id: expect.any(String), members: [{ user: { user_id: guestId }, joined: true }] });
			peer.close();
			const left = await until(member, (frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id === guestId);
			expect(left.frame.params.memberships[0].members[0].joined).toBe(false);
			// Both are in the lobby's history, as any membership is.
			const history = await request(member, 'history', 'history', { room_id: 'lobby' });
			expect(history.result.memberships.filter((record: { members: Array<{ user: { user_id: string } }> }) => record.members[0].user.user_id === guestId)).toHaveLength(2);
		} finally { member.close(); }
	});

	it('lets a guest post in the lobby only, and answers every other room as unknown', async () => {
		await setAccess('lobby');
		const { peer: member } = await signedIn(unique('member'));
		const { peer, auth } = await guest();
		try {
			// ext:permissions as in public mode: a guest here may write (in the lobby).
			expect(auth.result.you.ext).toEqual({ permissions: {} });
			expect(auth.result.you.roles).toEqual(['guest']);
			const messageId = await generalMessage(member);
			const thread = await request(member, 'thread', 'room_set', { parent_room_id: 'lobby', title: 'Intros' });
			const threadId = thread.result.room_id;
			// Posting: in the lobby, and without room_id (its default room); not in general.
			expect((await request(peer, 'post', 'message', { room_id: 'lobby', body: { text: 'hello' } })).result.message_id).toBeDefined();
			const defaulted = await exchange(peer, 'post-default', 'message', { body: { text: 'hello again' } });
			expect(defaulted.skipped.find((frame) => frame.method === 'message')?.params.room_id).toBe('lobby');
			expect((await request(peer, 'thread-post', 'message', { room_id: threadId, body: { text: 'in a lobby thread' } })).result.message_id).toBeDefined();
			// Every other room reads as one that does not exist: each asked on a
			// guest of its own, as each answer counts as a policy violation.
			const asked: Array<[string, Record<string, unknown>]> = [
				['message', { room_id: 'general', body: { text: 'nope' } }],
				['history', { room_id: 'general' }],
				['room_list', { room_id: 'general' }],
				['room_join', { room_id: 'general' }],
				['room_leave', { room_id: 'general' }],
				['reactions', { message_id: messageId, reactions: ['👍'] }],
				['message', { room_id: 'lobby', reply_to: { message_id: messageId }, body: { text: 'reply' } }],
				['command', { room_id: 'general', body: { text: '/help' } }],
			];
			for (const [method, params] of asked) {
				const other = await guest();
				try {
					unknownRoom(await request(other.peer, method, method, params));
				} finally { other.peer.close(); }
			}
			// It sees the lobby's history and threads.
			expect((await request(peer, 'lobby-history', 'history', { room_id: 'lobby' })).result).toBeDefined();
			const threads = await request(peer, 'threads', 'room_list', { parent_room_id: 'lobby' });
			expect(threads.result.not_joined.map((room: { room_id: string }) => room.room_id)).toContain(threadId);
			// It starts no thread or room, changes none, and adds nobody.
			denied(await request(peer, 'new-thread', 'room_set', { parent_room_id: 'lobby', title: 'Mine' }));
			denied(await request(peer, 'new-room', 'room_set', { title: 'Mine' }));
			denied(await request(peer, 'edit-thread', 'room_set', { room_id: threadId, title: 'Renamed' }));
			denied(await request(peer, 'add', 'room_join', { room_id: 'lobby', user_id: 'admin' }));
			// /help lists no /invite-bot.
			const help = await command(peer, 'help', '/help', 'lobby');
			expect(help.notice!.params.body.text).not.toContain('/invite-bot');
		} finally { peer.close(); member.close(); }
	});

	it('makes a waiting account of a guest that adds a passkey, which sees only the lobby and resumes as waiting', async () => {
		await setAccess('lobby');
		const { peer: member } = await signedIn(unique('member'));
		const { peer, auth } = await guest();
		try {
			const guestId = auth.result.you.user_id;
			const { finished } = await registerPasskey(peer, 'register');
			const you = finished.result.you;
			expect(you.user_id).not.toBe(guestId);
			expect(you.roles).toEqual(['waiting']);
			expect(you.ext.permissions).toEqual({});
			const joined = await request(peer, 'joined', 'room_list', { filter: 'joined' });
			expect(joined.result.joined.map((room: { room_id: string }) => room.room_id)).toEqual(['lobby']);
			unknownRoom(await request(peer, 'history', 'history', { room_id: 'general' }));
			denied(await request(peer, 'bot', 'command', { room_id: 'lobby', body: { text: '/invite-bot' } }));
			// It may name itself, unlike a guest, and is not added elsewhere.
			expect((await request(peer, 'name', 'me', { name: 'Waiter' })).result.you.name).toBe('Waiter');
			const admin = await signedInAdmin();
			try {
				denied(await request(admin, 'add', 'room_join', { room_id: 'general', user_id: you.user_id }));
			} finally { admin.close(); }
			// A session resume keeps it waiting.
			const resumed = await resume(finished.result.token);
			try {
				expect(resumed.auth.result.you.roles).toEqual(['waiting']);
				unknownRoom(await request(resumed.peer, 'history', 'history', { room_id: 'general' }));
			} finally { resumed.peer.close(); }
		} finally { peer.close(); member.close(); }
	});

	it('/welcome by a mod lets a waiting account in at once, and its next listing shows the rooms it now sees', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const mod = await signedInMod(admin);
		// A room only members see, which the waiting account learns of once in.
		const created = await request(admin, 'room', 'room_set', { title: unique('Projects') });
		const roomId = created.result.room_id;
		const waitingId = unique('waiter');
		const { peer, auth } = await signedIn(waitingId, { waiting: true });
		try {
			expect(auth.result.you.roles).toEqual(['waiting']);
			unknownRoom(await request(peer, 'unseen', 'room_list', { room_id: roomId }));
			// No ext.permissions key says who may welcome (no protocol change).
			expect((await request(mod.peer, 'me', 'me', {})).result.you.ext.permissions).not.toHaveProperty('invite');
			// A member who shares the lobby with it sees it waiting, then not.
			expect((await request(admin, 'join-lobby', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const before = (await request(admin, 'waiter', 'room_list', { room_id: 'lobby', members: true, user_id: waitingId })).result.users;
			expect(before).toEqual([expect.objectContaining({ user_id: waitingId, roles: ['waiting'] })]);
			const welcomed = await command(mod.peer, 'welcome', `/welcome @${waitingId}`);
			expect(welcomed.frame.result).toEqual({});
			expect(welcomed.notice!.params.body.text).toContain('is now a member');
			const told = await until(admin, (frame) => frame.method === 'user' && frame.params.new?.user_id === waitingId);
			expect(told.frame.params.new.roles).toEqual([]);
			// Its connection gets, in order, `you`, its `server` frame, `joined` for general, then the notice.
			const noticed = await until(peer, (frame) => frame.method === 'message' && frame.params.from.user_id === '~private');
			const order = noticed.skipped.map((frame) => frame.method === 'user' && frame.params.you ? 'you'
				: frame.method === 'server' ? 'server'
				: frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === 'general' ? 'joined' : undefined).filter(Boolean);
			expect(order).toEqual(['you', 'server', 'joined']);
			const you = noticed.skipped.find((frame) => frame.method === 'user' && frame.params.you)!;
			expect(you.params.you.roles).toEqual([]);
			expect(you.params.you.ext.permissions).not.toHaveProperty('lobby');
			const joined = noticed.skipped.find((frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === 'general')!;
			expect(joined.params.memberships).toHaveLength(1);
			const notice = noticed.frame;
			expect(notice.params.body.text).toBe(`@${mod.userId} welcomed you in.`);
			// Where it was: the lobby.
			expect(notice.params.room_id).toBe('lobby');
			// The rooms it sees now and has not joined: no `updated` is pushed;
			// clients list them once `general` arrives, as on any join.
			const listed = await request(peer, 'list', 'room_list', { filter: 'not_joined' });
			const ids = listed.result.not_joined.map((room: { room_id: string }) => room.room_id);
			expect(ids).toContain(roomId);
			expect(ids).not.toContain('general');
			expect(ids).not.toContain('lobby');
			expect((await request(peer, 'history', 'history', { room_id: 'general' })).result).toBeDefined();
			// Again: a member already.
			expect((await command(mod.peer, 'again', `/welcome ${waitingId}`)).notice!.params.body.text).toContain('already a member');
			unknownRoom((await command(mod.peer, 'nobody', '/welcome nobody_at_all')).frame);
		} finally { peer.close(); mod.peer.close(); admin.close(); }
	});

	it('/welcome finds its target as the typed user_id (with @, trailing spaces), the one mention, or the author of the message it replies to', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const welcome = (peer: Peer, id: string, params: Record<string, unknown>) => exchange(peer, id, 'command', { room_id: 'lobby', ...params });
		const welcomedBy = async (guestPeer: Peer) => {
			const you = await until(guestPeer, (frame) => frame.method === 'user' && frame.params.you !== undefined);
			expect(you.frame.params.you.roles).toEqual(['guest', 'welcomed']);
		};
		try {
			// In reply to a guest's introduction in the lobby.
			const intro = await guest();
			const posted = await request(intro.peer, 'intro', 'message', { room_id: 'lobby', body: { text: 'Hi, I am new here' } });
			const replied = await welcome(admin, 'reply', { reply_to: { message_id: posted.result.message_id }, body: { text: '/welcome' } });
			expect(replied.frame, JSON.stringify(replied.frame)).toMatchObject({ result: {} });
			await welcomedBy(intro.peer);
			intro.peer.close();
			// The typed id with `@` and trailing spaces, as autocompletion leaves it.
			const typed = await guest();
			expect((await welcome(admin, 'typed', { body: { text: `/welcome @${typed.auth.result.you.user_id}   ` } })).frame.result).toEqual({});
			await welcomedBy(typed.peer);
			typed.peer.close();
			// The one mention, whatever the text shows of it.
			const mentioned = await guest();
			expect((await welcome(admin, 'mention', { body: { text: `/welcome @${mentioned.auth.result.you.name}`, mentions: [mentioned.auth.result.you.user_id] } })).frame.result).toEqual({});
			await welcomedBy(mentioned.peer);
			mentioned.peer.close();
			// One mention wins over a typed word.
			const both = await guest();
			const other = await guest();
			expect((await welcome(admin, 'both', { body: { text: `/welcome @${other.auth.result.you.user_id}`, mentions: [both.auth.result.you.user_id] } })).frame.result).toEqual({});
			await welcomedBy(both.peer);
			both.peer.close();
			other.peer.close();
			// A waiting account, in reply to its message.
			const waitingId = unique('waiter');
			const waiting = await signedIn(waitingId, { waiting: true });
			const said = await request(waiting.peer, 'said', 'message', { room_id: 'lobby', body: { text: 'let me in' } });
			const admitted = await welcome(admin, 'reply-waiting', { reply_to: { message_id: said.result.message_id }, body: { text: '/welcome' } });
			expect(admitted.frame.result).toEqual({});
			expect(admitted.skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!.params.body.text).toContain(`@${waitingId} is now a member`);
			waiting.peer.close();
			// Nothing to go by, or a message the sender cannot find: the usage error, no violation.
			const usage = { code: -32602, message: 'Usage: /welcome <user_id>, or /welcome in reply to their message' };
			expect((await welcome(admin, 'bare', { body: { text: '/welcome' } })).frame.error).toMatchObject(usage);
			expect((await welcome(admin, 'gone', { reply_to: { message_id: '1' }, body: { text: '/welcome' } })).frame.error).toMatchObject(usage);
			expect((await welcome(admin, 'two', { body: { text: '/welcome', mentions: ['a_1', 'b_2'] } })).frame.error).toMatchObject(usage);
			expect(admin.closed()).toBeUndefined();
		} finally { admin.close(); }
	});

	it('/welcome of a guest marks it welcomed, and its passkey makes a member', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const watcher = await guest();
		const { peer, auth } = await guest();
		try {
			const guestId = auth.result.you.user_id;
			// Not for members without the role.
			const { peer: plain } = await signedIn(unique('plain'));
			try {
				denied((await command(plain, 'nope', `/welcome ${guestId}`)).frame);
			} finally { plain.close(); }
			expect((await command(admin, 'welcome', `/welcome ${guestId}`)).frame.result).toEqual({});
			const you = await until(peer, (frame) => frame.method === 'user' && frame.params.you !== undefined);
			expect(you.frame.params.you.roles).toEqual(['guest', 'welcomed']);
			expect(you.frame.params.you.ext.permissions).toEqual({});
			const notice = await until(peer, (frame) => frame.method === 'message' && frame.params.from.user_id === '~private');
			expect(notice.frame.params.body.text).toBe('@admin welcomed you. Register to finish joining; until you do, closing this page ends your visit.');
			// Who shares the lobby sees the role.
			const seen = await until(watcher.peer, (frame) => frame.method === 'user' && frame.params.new?.user_id === guestId);
			expect(seen.frame.params.new.roles).toEqual(['guest', 'welcomed']);
			const { finished } = await registerPasskey(peer, 'register');
			expect(finished.result.you.roles).toEqual([]);
			expect(finished.result.you.ext.permissions).not.toHaveProperty('lobby');
			// A rename of the guest: who shared the lobby gets `new` with `old`, a member's roles, `guest` and `welcomed` gone.
			const renamed = await until(watcher.peer, (frame) => frame.method === 'user' && frame.params.old?.user_id === guestId);
			expect(renamed.frame.params.new).toMatchObject({ user_id: finished.result.you.user_id, roles: [] });
			const joined = await request(peer, 'joined', 'room_list', { filter: 'joined' });
			expect(joined.result.joined.map((room: { room_id: string }) => room.room_id).sort()).toEqual(['general', 'lobby']);
		} finally { peer.close(); watcher.peer.close(); admin.close(); }
	});

	it('a waiting account stays shown as waiting through an avatar change, a rename and a merge, and a merge shows it no room outside the lobby', async () => {
		const [aId, bId, joinerId] = [unique('awaits'), unique('bwaits'), unique('general')];
		// `joinerId` signed up in the lobby, then joined general while the server was public.
		await setAccess('lobby');
		const joiner = await signedIn(joinerId, { waiting: true });
		joiner.peer.close();
		await setAccess('public');
		const member = await resume(joiner.token);
		expect((await request(member.peer, 'join', 'room_join', { room_id: 'general' })).error).toBeUndefined();
		member.peer.close();
		await setAccess('lobby');
		const admin = await signedInAdmin();
		await request(admin, 'join-lobby', 'room_join', { room_id: 'lobby' });
		const a = await signedIn(aId, { waiting: true });
		const b = await signedIn(bId, { waiting: true });
		try {
			await runInDurableObject(stub(), (instance) => (instance as unknown as { announceAvatar(userId: string, avatar: string): void }).announceAvatar(aId, ''));
			expect((await until(a.peer, (frame) => frame.method === 'user' && frame.params.you?.avatar === '')).frame.params.you.roles).toEqual(['waiting']);
			expect((await until(admin, (frame) => frame.method === 'user' && frame.params.new?.avatar === '')).frame.params.new.roles).toEqual(['waiting']);
			expect((await command(admin, 'rename', `/rename ${aId} ${aId}x`)).frame.result).toEqual({});
			const renamed = await until(a.peer, (frame) => frame.method === 'user' && frame.params.you?.user_id === `${aId}x`);
			expect(renamed.frame.params.you.roles).toEqual(['waiting']);
			expect((await command(admin, 'role', `/role ${bId}`)).notice!.params.body.text).toContain('has the roles `waiting`');
			expect((await command(admin, 'online', '/users online', 'lobby')).notice!.params.body.text).toMatch(new RegExp(`\\(\`@${bId}\`\\), waiting`));
			expect((await command(admin, 'merge', `/merge-accounts ${joinerId} ${bId}`)).frame.result).toEqual({});
			const { skipped } = await exchange(b.peer, 'after', 'me', {});
			const told = skipped.filter((frame) => frame.method === 'user').map((frame) => frame.params.you ?? frame.params.new).filter((user) => user.user_id === bId);
			expect(told.length).toBeGreaterThan(0);
			for (const user of told) expect(user.roles).toEqual(['waiting']);
			expect(JSON.stringify(skipped)).not.toContain('general"');
			// A member isn't merged into one that waits: where nothing welcomes it, the refusal says what to do instead.
			const memberId = unique('member');
			(await signedIn(memberId)).peer.close();
			denied((await command(admin, 'demote', `/merge-accounts ${memberId} ${bId}`)).frame);
			await setAccess('public');
			expect((await command(admin, 'demote-public', `/merge-accounts ${memberId} ${bId}`)).frame.error.message).toContain('merge it into');
		} finally { for (const peer of [admin, a.peer, b.peer]) peer.close(); }
	});

	it('a guest kicked from the lobby is logged leaving it, and joining it again', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		await request(admin, 'join-lobby', 'room_join', { room_id: 'lobby' });
		const { peer: visitor, auth } = await guest();
		const guestId = auth.result.you.user_id;
		const change = (joined: boolean) => (frame: Frame) => frame.method === 'room_update' && !!frame.params.memberships?.some((entry: { members: { user: { user_id: string }; joined: boolean }[] }) => entry.members.some((one) => one.user.user_id === guestId && one.joined === joined));
		try {
			await until(admin, change(true));
			const kicked = await command(admin, 'kick', `/kick ${guestId}`, 'lobby');
			expect(kicked.frame.result).toEqual({});
			if (!kicked.skipped.some(change(false))) await until(admin, change(false));
			await until(visitor, (frame) => frame.method === 'room_update' && !!frame.params.left);
			await request(visitor, 'back', 'room_join', { room_id: 'lobby' });
			await until(admin, change(true));
		} finally { admin.close(); visitor.close(); }
	});

	it('/lobby by a mod shows, closes and opens the lobby, audited; /toggle has no lobby and stays admin-only', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const mod = await signedInMod(admin);
		const { peer: visitor } = await guest();
		const waitingId = unique('waiter');
		const { token } = await signedIn(waitingId, { waiting: true });
		const events: AdminAuditEvent[] = [];
		const setSink = (sink: AuditSink) => runInDurableObject(stub(), (instance) => { (instance as unknown as { audit: AuditSink }).audit = sink; });
		await setSink({ record: (event) => { events.push(event); } });
		try {
			denied((await command(mod.peer, 'activity', '/toggle activity')).frame);
			// No lobby in /toggle, for admins either.
			expect((await command(admin, 'toggle-lobby', '/toggle lobby')).frame.error).toMatchObject({ code: -32602, message: expect.stringMatching(/^Usage: \/toggle /) });
			const help = await command(mod.peer, 'help', '/help');
			expect(help.notice!.params.body.text).toContain('- `/lobby [open|close]`:');
			expect(help.notice!.params.body.text).not.toContain('/toggle');
			events.length = 0;
			const shown = await command(mod.peer, 'show', '/lobby');
			expect(shown.notice!.params.body.text).toMatch(/^The Public Lobby is \*\*open\*\*/);
			const closed = await command(mod.peer, 'close', '/lobby close');
			expect(closed.frame.result).toEqual({});
			expect(closed.notice!.params.body.text).toContain('closed');
			expect((await command(mod.peer, 'shown-closed', '/lobby')).notice!.params.body.text).toMatch(/^The Public Lobby is \*\*closed\*\*/);
			// Each run is audited as an admin command is.
			expect(events).toEqual([
				expect.objectContaining({ event: 'admin_action', actor: mod.userId, command: 'lobby', target: 'lobby', action: 'show', outcome: 'ok' }),
				expect.objectContaining({ event: 'admin_action', actor: mod.userId, command: 'lobby', target: 'lobby', action: 'close', outcome: 'ok' }),
				expect.objectContaining({ event: 'admin_action', actor: mod.userId, command: 'lobby', target: 'lobby', action: 'show', outcome: 'ok' }),
			]);
			// The guest is told, then closed; everyone else gets a new `server` frame.
			const told = await until(visitor, (frame) => frame.method === 'message' && frame.params.from.user_id === '~private');
			expect(told.frame.params.body.text).toBe('The Public Lobby is closed.');
			// Then the connection error with no id (§1.1), so the client does not reconnect.
			const error = await until(visitor, (frame) => frame.error !== undefined);
			expect(error.frame).toEqual({ error: { code: -32001, message: 'The Public Lobby is closed. Ask for an invite link.' } });
			await vi.waitFor(() => expect(visitor.closed()?.code).toBe(1008));
			// `close` again changes nothing.
			expect((await command(mod.peer, 'close-again', '/lobby close')).notice!.params.body.text).toBe('The Public Lobby is already **closed**.');
			// Before the result (§1).
			const modFrame = closed.skipped.find((frame) => frame.method === 'server');
			expect(modFrame!.params.ext.settings).not.toHaveProperty('lobby');
			// A new connection: no guest, the invite link alone, nothing from the rooms.
			const fresh = await connect();
			try {
				const server = await fresh.next();
				expect(server.params.auth).not.toContain('guest');
				expect(server.params.signup).toEqual(['token']);
				expect(server.params.ext).toBeUndefined();
				await fresh.next();
				expect((await request(fresh, 'guest', 'auth', { scheme: 'guest' })).error.code).toBe(-32601);
				denied((await registerPasskey(fresh, 'register')).finished);
			} finally { fresh.close(); }
			// A waiting account still signs in and sees the lobby.
			const waiting = await resume(token);
			try {
				expect(waiting.auth.result.you.roles).toEqual(['waiting']);
				expect((await request(waiting.peer, 'history', 'history', { room_id: 'lobby' })).result).toBeDefined();
			} finally { waiting.peer.close(); }
			expect((await command(mod.peer, 'open', '/lobby open')).notice!.params.body.text).toContain('now **open**');
			expect((await command(mod.peer, 'open-again', '/lobby open')).notice!.params.body.text).toBe('The Public Lobby is already **open**.');
			expect((await command(mod.peer, 'bad', '/lobby ajar')).frame.error).toMatchObject({ code: -32602, message: 'Usage: /lobby [open|close]' });
			// Refused to a member without the role, and audited as refused.
			const { peer: plain, auth } = await signedIn(unique('plain'));
			try {
				events.length = 0;
				denied((await command(plain, 'plain', '/lobby close')).frame);
				expect(events).toEqual([expect.objectContaining({ actor: auth.result.you.user_id, command: 'lobby', outcome: 'refused', reason: 'denied' })]);
				// `/welcome` is audited the same.
				events.length = 0;
				expect((await command(mod.peer, 'welcome', `/welcome ${waitingId}`)).frame.result).toEqual({});
				expect(events).toEqual([expect.objectContaining({ event: 'admin_action', actor: mod.userId, command: 'welcome', target: waitingId, outcome: 'ok' })]);
			} finally { plain.close(); }
			const reopened = await guest();
			try {
				expect(reopened.server.params.auth).toContain('guest');
				expect(reopened.auth.result.you.user_id).toMatch(/^guest_/);
			} finally { reopened.peer.close(); }
		} finally { await setSink(noAuditSink); visitor.close(); mod.peer.close(); admin.close(); }
	});

	it('posts a waiting account under the guests\' limits, and wakes it only from the lobby', async () => {
		await withStore('lobby-limits', { guestPostsPerMinute: 2, registeredPostsPerMinute: 10, ipPostsPerMinute: 100 }, (store, clock) => {
			store.lifecycle.setAccess({ lobbyRoom: 'lobby', waitingRefused: false });
			store.rooms.ensureLobby('lobby', clock.value);
			const register = (userId: string, waiting: boolean) => store.accounts.register({
				userId, name: userId, userHandle: `h-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
				credential: { credentialId: `c-${userId}`, userId, publicKey: 'AAAA', counter: 0 }, ...(waiting ? { waiting, rooms: ['lobby'] } : {}),
			});
			register('waiter', true);
			register('member', false);
			// A waiting account counts against the identity cap like any account.
			expect((sqliteOf(store) as unknown as { metaNumber(key: string): number }).metaNumber('identity_count')).toBe(2);
			const post = (userId: string, n: number, roomId = 'lobby') => store.messages.mutate({
				userId, tier: 'registered', ipKey: `ip-${userId}`, requestId: `${userId}-${n}`, method: 'message', now: clock.value,
				params: { room_id: roomId, body: { text: `post ${n}` } }, identity: { user_id: userId, name: userId, tier: 'registered' },
			});
			// It cannot post in general at all; the lobby is all it sees.
			expect(() => post('waiter', 0, 'general')).toThrow(/Unknown room/);
			post('waiter', 1);
			post('waiter', 2);
			expect(() => post('waiter', 3)).toThrow(/Guest posting limit/);
			for (let n = 1; n <= 3; n += 1) post('member', n);
			// Another mode ignores the mark: a member's limits, and general.
			store.lifecycle.setAccess({ lobbyRoom: null, waitingRefused: false });
			post('waiter', 5, 'general');
			expect(store.accounts.get('waiter')?.waiting).toBe(true);
		});
		await withStore('lobby-push', { push: PUSH_POLICY ? { ...PUSH_POLICY } : null }, (store, clock) => {
			store.lifecycle.setAccess({ lobbyRoom: 'lobby', waitingRefused: false });
			store.rooms.ensureLobby('lobby', clock.value);
			store.accounts.register({
				userId: 'waiter', name: 'Waiter', userHandle: 'h-waiter', now: clock.value, ipKey: 'ip-waiter',
				credential: { credentialId: 'c-waiter', userId: 'waiter', publicKey: 'AAAA', counter: 0 }, waiting: true, rooms: ['lobby'],
			});
			store.push!.register({ userId: 'waiter', url: 'https://push.example.net/waiter', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22), now: clock.value });
			// A registration with the trigger `unread` (protocol v11 §4.9.2) besides.
			store.push!.register({ userId: 'waiter', url: 'https://push.example.net/waiter-unread', p256dh: 'q'.repeat(87), auth: 'b'.repeat(22), wake: WAKE_SCOPES.mentions | WAKE_SCOPES.unread, now: clock.value });
			const claim = (roomId: string) => store.push!.claim({ senderId: 'someone', roomId, candidates: [{ userId: 'waiter', reasons: WAKE_SCOPES.mentions }], now: clock.value }).subscriptions;
			// A mention elsewhere wakes nobody the lobby holds, nor counts its unread; one in the lobby does.
			expect(claim('general')).toHaveLength(0);
			const woken = claim('lobby');
			expect(woken).toHaveLength(2);
			for (const pushed of woken) expect(pushed.unread).toBe(1);
		});
	});
});

describe('private mode', () => {
	it('offers no guests, sends the minimal frame before sign-in, refuses sign-ups and waiting accounts, and lets members in', async () => {
		await setAccess('lobby');
		const waitingId = unique('waiter');
		const { peer: was, token: waitingToken } = await signedIn(waitingId, { waiting: true });
		was.close();
		const memberId = unique('member');
		const { peer: m, token: memberToken } = await signedIn(memberId);
		m.close();
		await setAccess('private');
		const peer = await connect();
		try {
			const server = await peer.next();
			expect(server.params.auth).toEqual(['webauthn', 'token']);
			expect(server.params.signup).toEqual(['token']);
			expect(server.params.ext).toBeUndefined();
			expect(server.params.capabilities).not.toContain('ext:emoji');
			expect(server.params.welcome).toMatch(/invite-only/);
			const welcome = await peer.next();
			expect(welcome.params.body.text).toMatch(/invite-only/);
			expect((await request(peer, 'guest', 'auth', { scheme: 'guest' })).error).toMatchObject({ code: -32601, message: expect.stringMatching(/invite-only/) });
			const register = await registerPasskey(peer, 'register');
			denied(register.finished);
			expect(register.finished.error.message).toMatch(/invite-only/);
		} finally { peer.close(); }
		// A waiting account cannot sign in; a member can, and gets a member's frame.
		const waiting = await resume(waitingToken);
		try {
			expect(waiting.auth.error).toMatchObject({ code: -32001, message: 'Server is invite-only. Ask an admin for an invite link' });
		} finally { waiting.peer.close(); }
		const member = await resume(memberToken);
		try {
			expect(member.auth.result.you.user_id).toBe(memberId);
			const frame = await until(member.peer, (candidate) => candidate.method === 'server');
			expect(frame.frame.params.ext.settings).toBeDefined();
			expect(frame.frame.params.ext.settings).not.toHaveProperty('lobby');
		} finally { member.peer.close(); }
	});
});

describe('private mode, more', () => {
	it('refuses a passkey ceremony begun while the lobby was open and finished after the switch', async () => {
		await setAccess('lobby');
		const peer = await connect();
		try {
			await peer.next();
			await peer.next();
			const passkey = await softPasskey(ORIGIN);
			const begun = await request(peer, 'begin', 'auth', { scheme: 'webauthn', action: 'register', step: 'begin' });
			expect(begun.result.challenge_id).toBeDefined();
			await setAccess('private');
			const credential = await passkey.register(begun.result.public_key);
			const finished = await request(peer, 'finish', 'auth', { scheme: 'webauthn', action: 'register', step: 'finish', challenge_id: begun.result.challenge_id, credential });
			expect(finished.error).toMatchObject({ code: -32001, message: 'Server is invite-only. Ask an admin for an invite link' });
		} finally { peer.close(); }
	});

	it('/welcome admits a waiting account left from the lobby, which then signs in as a member and sees the rooms', async () => {
		await setAccess('lobby');
		const waitingId = unique('waiter');
		const { peer: first, token } = await signedIn(waitingId, { waiting: true });
		const said = await request(first, 'said', 'message', { room_id: 'lobby', body: { text: 'still waiting' } });
		first.close();
		await setAccess('private');
		const admin = await signedInAdmin();
		const mod = await signedInMod(admin);
		try {
			const refused = await resume(token);
			expect(refused.auth.error).toMatchObject({ code: -32001, message: 'Server is invite-only. Ask an admin for an invite link' });
			refused.peer.close();
			// Members see it waiting here too, from its stored identity.
			expect((await request(admin, 'join-lobby', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const listed = (await request(admin, 'waiter', 'room_list', { room_id: 'lobby', members: true, user_id: waitingId })).result.users;
			expect(listed).toEqual([expect.objectContaining({ user_id: waitingId, roles: ['waiting'] })]);
			// Same target rules: here, in reply to its message, which members see.
			const welcomed = await exchange(mod.peer, 'welcome', 'command', { room_id: 'lobby', reply_to: { message_id: said.result.message_id }, body: { text: '/welcome' } });
			expect(welcomed.frame.result).toEqual({});
			expect(welcomed.skipped.find((frame) => frame.method === 'message')!.params.body.text).toContain(`${waitingId} is now a member`);
			// No guests here to welcome; a member is one already.
			expect((await command(mod.peer, 'guest', '/welcome guest_1')).frame.error.code).toBe(-32602);
			expect((await command(mod.peer, 'again', `/welcome @${waitingId}`)).notice!.params.body.text).toContain('already a member');
			const back = await resume(token);
			try {
				expect(back.auth.result.you).toMatchObject({ user_id: waitingId, roles: [] });
				const listed = await request(back.peer, 'list', 'room_list', {});
				expect(listed.result.joined.map((room: { room_id: string }) => room.room_id)).toContain('general');
				expect((await request(back.peer, 'history', 'history', { room_id: 'general' })).result).toBeDefined();
			} finally { back.peer.close(); }
		} finally { mod.peer.close(); admin.close(); }
	});
});

describe('switching modes', () => {
	it('signs a waiting account in as a member in public mode, keeping its mark for the lobby', async () => {
		let threadId = '';
		await setAccess('lobby');
		const waitingId = unique('waiter');
		const { peer: first, token } = await signedIn(waitingId, { waiting: true });
		first.close();
		await setAccess('public');
		const pub = await resume(token);
		try {
			expect(pub.auth.result.you.roles).toEqual([]);
			expect(pub.auth.result.you.ext.permissions).not.toHaveProperty('lobby');
			expect((await request(pub.peer, 'history', 'history', { room_id: 'general' })).result).toBeDefined();
			// The lobby stays as an ordinary public room, and the server says nothing of it.
			expect((await request(pub.peer, 'lobby-history', 'history', { room_id: 'lobby' })).result).toBeDefined();
			// A member there, it joins general and a thread of it.
			expect((await request(pub.peer, 'join-general', 'room_join', { room_id: 'general' })).result).toEqual({});
			const thread = (await request(pub.peer, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Side' })).result.room_id as string;
			threadId = thread;
		} finally { pub.peer.close(); }
		await setAccess('lobby');
		const back = await resume(token);
		try {
			expect(back.auth.result.you.roles).toEqual(['waiting']);
			// Back in the lobby, every listing names the lobby alone, though it is still in general and the thread (room_list lists every joined room).
			const joined = await request(back.peer, 'joined', 'room_list', { filter: 'joined' });
			expect(joined.result.joined.map((room: { room_id: string }) => room.room_id)).toEqual(['lobby']);
			const all = await request(back.peer, 'all', 'room_list', {});
			expect([...all.result.joined, ...all.result.not_joined].map((room: { room_id: string }) => room.room_id)).toEqual(['lobby']);
			unknownRoom(await request(back.peer, 'one', 'room_list', { room_id: threadId }));
			unknownRoom(await request(back.peer, 'history-thread', 'history', { room_id: threadId }));
		} finally { back.peer.close(); }
	});
});

describe('restricted users keep no member powers', () => {
	it('a waiting account back in the lobby acts on no role from a public spell, and its bot stays out; a role given while public makes a member', async () => {
		await setAccess('lobby');
		const waiterId = unique('waiter');
		const { peer: w0, token } = await signedIn(waiterId, { waiting: true });
		w0.close();
		const promotedId = unique('promoted');
		const { peer: p0, token: promotedToken } = await signedIn(promotedId, { waiting: true });
		p0.close();
		await setAccess('public');
		const admin = await signedInAdmin();
		const pub = await resume(token);
		let botToken: string;
		try {
			// While public it is a member: it invites a bot.
			const minted = await command(pub.peer, 'bot', '/invite-bot');
			botToken = /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(minted.notice!.params.body.text)![1];
			// A role given while public makes the account a member for good.
			expect((await command(admin, 'role-friend', `/role ${promotedId} friend`)).frame.result).toEqual({});
		} finally { pub.peer.close(); }
		// A role it holds from before (as an older build or an import could leave it).
		await runInDurableObject(stub(), (_instance, state) => {
			state.storage.sql.exec("UPDATE identities SET roles_json = '[\"mod\"]' WHERE user_id = ?", waiterId);
		});
		await setAccess('lobby');
		try {
			const back = await resume(token);
			try {
				expect(back.auth.result.you.roles).toEqual(['waiting']);
				denied((await command(back.peer, 'lobby', '/lobby close', 'lobby')).frame);
				denied((await command(back.peer, 'welcome', `/welcome @${waiterId}`, 'lobby')).frame);
				unknownRoom(await request(back.peer, 'history', 'history', { room_id: 'general' }));
			} finally { back.peer.close(); }
			const bot = await connect(null);
			try {
				await bot.next();
				await bot.next();
				expect((await request(bot, 'auth', 'auth', { scheme: 'token', token: botToken })).error).toMatchObject({ code: -32001, message: expect.stringMatching(/waiting in the lobby can't sign in/) });
			} finally { bot.close(); }
			const promoted = await resume(promotedToken);
			try {
				expect(promoted.auth.result.you.roles).toEqual(['friend']);
				expect((await request(promoted.peer, 'history', 'history', { room_id: 'general' })).result).toBeDefined();
			} finally { promoted.peer.close(); }
			// The computed roles are never given.
			for (const role of ['waiting', 'welcomed']) expect((await command(admin, `role-${role}`, `/role ${promotedId} ${role}`)).frame.error.code).toBe(-32602);
		} finally { admin.close(); }
	});

	it('a waiting owner\'s bot is not called by its webhooks, nor signs in with a call\'s token, and /webhook is refused', async () => {
		await setAccess('lobby');
		const waiterId = unique('waiter');
		const { peer: w0, token } = await signedIn(waiterId, { waiting: true });
		w0.close();
		// A bot made in a public spell, with a webhook that is called.
		await setAccess('public');
		const pub = await resume(token);
		try {
			await command(pub.peer, 'bot', '/invite-bot');
		} finally { pub.peer.close(); }
		const botId = `bot_${waiterId}`;
		const url = `https://hooks.example.net/${botId}`;
		const endpointId = `wh_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
		const createdMs = await runInDurableObject(stub(), (instance) => {
			const webhooks = (instance as unknown as Runtime).store.webhooks!;
			webhooks.register({ userId: botId, url, server: 'wss://localhost/', triggers: WAKE_SCOPES.mentions, mode: 'full', endpointId });
			webhooks.update({ userId: botId, endpointId, state: 'on' });
			return (instance as unknown as Runtime).store.accounts.get(botId)!.createdMs!;
		});
		const hits: string[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
			const sent = new Request(input as RequestInfo, init as RequestInit);
			if (sent.url === url) hits.push(await sent.text());
			return new Response(null, { status: 202 });
		});
		const admin = await signedInAdmin();
		try {
			await setAccess('lobby');
			// A mention of the bot in general: no call, while its owner waits.
			expect((await request(admin, unique('mention'), 'message', { room_id: 'general', body: { text: 'hello bot', mentions: [botId] } })).result).toBeDefined();
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(hits).toEqual([]);
			// Nor does a call's token sign it in.
			const key = await importWebhookSigningKey(env.WEBHOOK_SIGNING_KEY!);
			const callToken = await signWebhookToken(key, { userId: botId, createdMs, expiresMs: Date.now() + 60_000, roomIds: ['general'] });
			const bot = await connect(null);
			try {
				await bot.next();
				await bot.next();
				expect((await request(bot, 'auth', 'auth', { scheme: 'token', token: callToken })).error).toMatchObject({ code: -32001, message: expect.stringMatching(/waiting in the lobby can't sign in/) });
			} finally { bot.close(); }
			// Its owner manages no webhook while it waits.
			const back = await resume(token);
			try {
				denied((await command(back.peer, 'webhook', '/webhook', 'lobby')).frame);
			} finally { back.peer.close(); }
			// Once the mode no longer holds the owner, the bot is called again.
			await setAccess('public');
			expect((await request(admin, unique('mention'), 'message', { room_id: 'general', body: { text: 'hello again', mentions: [botId] } })).result).toBeDefined();
			await vi.waitFor(() => expect(hits.length).toBeGreaterThan(0));
			expect(JSON.parse(hits[0]).params.messages[0].body.text).toBe('hello again');
		} finally {
			admin.close();
			vi.restoreAllMocks();
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.webhooks!.forget({ userId: botId, endpointId }); });
		}
	});

	it('refuses moves and replies across the lobby\'s edge', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		try {
			const inLobby = await request(admin, unique('lobby-post'), 'message', { room_id: 'lobby', body: { text: 'in the lobby' } });
			const inGeneral = await request(admin, unique('general-post'), 'message', { room_id: 'general', body: { text: 'members only' } });
			denied(await request(admin, unique('out'), 'message', { message_id: inLobby.result.message_id, room_id: 'general', body: { text: 'in the lobby' } }));
			denied(await request(admin, unique('in'), 'message', { message_id: inGeneral.result.message_id, room_id: 'lobby', body: { text: 'members only' } }));
			denied(await request(admin, unique('reply'), 'message', { room_id: 'lobby', reply_to: { message_id: inGeneral.result.message_id }, body: { text: 'see this' } }));
			// From elsewhere, a reply may name the lobby's message.
			expect((await request(admin, unique('reply-in'), 'message', { room_id: 'general', reply_to: { message_id: inLobby.result.message_id }, body: { text: 'about that intro' } })).result.message_id).toBeDefined();
		} finally { admin.close(); }
	});

	it('welcomes a waiting account already in general with general among its rooms', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const waiterId = unique('waiter');
		const token = await runInDurableObject(stub(), async (instance) => {
			const runtime = instance as unknown as Runtime;
			runtime.store.accounts.register({
				userId: waiterId, name: waiterId, userHandle: `handle-${waiterId}`, now: Date.now(), ipKey: `ip-${waiterId}`,
				credential: { credentialId: `cred-${waiterId}`, userId: waiterId, publicKey: 'AAAA', counter: 0 }, waiting: true, rooms: ['lobby', 'general'],
			});
			return runtime.issueSession(waiterId, ORIGIN, Date.now());
		});
		const { peer } = await resume(token);
		try {
			expect((await command(admin, unique('welcome'), `/welcome ${waiterId}`)).frame.result).toEqual({});
			await until(peer, (frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === 'general');
			await request(admin, unique('hello'), 'message', { room_id: 'general', body: { text: 'hello members' } });
			const delivered = await until(peer, (frame) => frame.method === 'message' && frame.params.body?.text === 'hello members');
			expect(delivered.frame.params.room_id).toBe('general');
		} finally { peer.close(); admin.close(); }
	});

	it('keeps every lobby room it had outside the caps, up to four', async () => {
		await withStore('lobby-rooms', {}, (store) => {
			store.lifecycle.setAccess({ lobbyRoom: 'lobby', waitingRefused: false });
			store.rooms.ensureLobby('lobby');
			store.lifecycle.setAccess({ lobbyRoom: 'front', waitingRefused: false });
			store.rooms.ensureLobby('front');
			const counts = { createdTopLevelRooms: () => (sqliteOf(store) as unknown as { createdTopLevelRooms(): number }).createdTopLevelRooms(), recentRoomCount: (_kind: string, now: number) => store.rooms.counts(now).public.recent };
			expect(counts.createdTopLevelRooms()).toBe(0);
			expect(counts.recentRoomCount('public', Date.now() + 10_000)).toBe(0);
			store.rooms.ensureLobby('third');
			store.rooms.ensureLobby('fourth');
			expect(() => store.rooms.ensureLobby('fifth')).toThrow(/4 lobby rooms/);
			expect(store.rooms.lobbyRefusal('fifth')).toMatch(/^Lobby room limit reached/);
			expect(store.rooms.lobbyRefusal('third')).toBeNull();
			expect(counts.createdTopLevelRooms()).toBe(0);
		});
	});

	it('refuses a former lobby shared with another server while the server was public, and fails to start with it', async () => {
		const object = env.DEMO.getByName(unique('lobby-shared'));
		await runInDurableObject(object, (instance) => {
			const runtime = instance as unknown as Runtime & { assertLobbyRoom(): void };
			const { store } = runtime;
			store.lifecycle.setAccess({ lobbyRoom: 'front', waitingRefused: false });
			store.rooms.ensureLobby('front');
			// Public again, an admin shares it (ext:remote writes the links it has).
			store.lifecycle.setAccess({ lobbyRoom: null, waitingRefused: false });
			store.messages.mutate({
				userId: '~room', ipKey: 'federation', method: 'room_set', now: Date.now(), system: true,
				params: { room_id: 'front' }, identity: { user_id: '~room' }, remote: { room: { links: ['wss://other.example/ws'] } },
			});
			expect(store.rooms.lobbyRefusal('front')).toMatch(/^LOBBY_ROOM front is shared with or mirrored from another server/);
			store.lifecycle.setAccess({ lobbyRoom: 'front', waitingRefused: false });
			expect(() => store.rooms.ensureLobby('front')).toThrow(/shared with or mirrored/);
			// The object neither starts nor serves with it: a configuration error.
			runtime.config = { ...runtime.config, access: 'lobby', lobbyRoom: 'front' };
			runtime.lobbyReady = false;
			expect(() => runtime.assertLobbyRoom()).toThrow(expect.objectContaining({ name: 'ConfigError', message: expect.stringMatching(/shared with or mirrored/) }));
			expect(() => runtime.applyAccess()).toThrow(expect.objectContaining({ name: 'ConfigError' }));
			expect(runtime.lobbyReady).toBe(false);
			// Another lobby room is fine.
			runtime.config = { ...runtime.config, lobbyRoom: 'lobby' };
			runtime.applyAccess();
			expect(runtime.lobbyReady).toBe(true);
		});
	});
});

describe('federation (ext:remote) in lobby mode', () => {
	it('never shares the lobby: /remote invite there is denied, and links do not join it', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		let link: Peer | undefined;
		try {
			const refusal = { code: -32001, message: "Public Lobby can't be shared with other servers" };
			expect((await command(admin, 'invite-lobby', '/remote invite ws://127.0.0.1:8097/ws', 'lobby')).frame.error).toEqual(refusal);
			const thread = (await request(admin, unique('lobby-thread'), 'room_set', { parent_room_id: 'lobby', title: 'Side' })).result.room_id as string;
			expect((await command(admin, 'invite-thread', '/remote invite ws://127.0.0.1:8097/ws', thread)).frame.error).toEqual(refusal);
			// A link shared elsewhere is a member, but neither joins the lobby nor is added to it.
			const roomId = (await request(admin, unique('room'), 'room_set', { private: true })).result.room_id as string;
			const invited = await command(admin, 'invite', '/remote invite ws://127.0.0.1:8097/ws', roomId);
			expect(invited.frame.result).toEqual({});
			const token = invited.notice!.params.body.text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1];
			link = await connect(null);
			await link.next();
			await link.next();
			const signedInLink = await request(link, 'auth', 'auth', { scheme: 'token', token });
			const linkId = signedInLink.result.you.user_id as string;
			expect(signedInLink.result.you.roles).not.toContain('waiting');
			const refused = { code: -32001, message: "Links and remote users can't join the lobby" };
			expect((await request(link, 'join-lobby', 'room_join', { room_id: 'lobby' })).error).toEqual(refused);
			expect((await request(link, 'join-thread', 'room_join', { room_id: thread })).error).toEqual(refused);
			expect((await request(admin, unique('add'), 'room_join', { room_id: 'lobby', user_id: linkId })).error).toEqual(refused);
			// Other rooms it joins as before.
			expect((await request(link, 'join-general', 'room_join', { room_id: 'general' })).result).toEqual({});
		} finally { link?.close(); admin.close(); }
	});
});

describe('ext:command_list', () => {
	type Listed = { name: string; group?: string; hint?: string; uses?: string[] };
	const list = async (peer: Peer) => (await request(peer, unique('list'), 'ext:command_list', {})).result.commands as Listed[];
	const lobbyForms = (listed: Listed[]) => listed.filter((form) => form.name === 'lobby' || form.name === 'welcome');

	it('lists /welcome and /lobby exactly to those who may run them, in each mode', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const mod = await signedInMod(admin);
		const { peer: member } = await signedIn(unique('member'));
		const waiterId = unique('waiter');
		const { peer: waiter, token } = await signedIn(waiterId, { waiting: true });
		const visitor = await guest();
		try {
			expect(lobbyForms(await list(mod.peer))).toEqual([
				{ name: 'lobby', group: 'role', description: expect.any(String), hint: '[open|close]' },
				{ name: 'welcome', group: 'role', description: expect.any(String), hint: '@user', uses: ['reply_to', 'body.mentions'] },
			]);
			expect(lobbyForms(await list(admin)).map((form) => form.name)).toEqual(['lobby', 'welcome']);
			expect(lobbyForms(await list(member))).toEqual([]);
			expect(lobbyForms(await list(visitor.peer))).toEqual([]);
			// A waiting account lists neither, even holding a role from before; nor /invite-bot.
			waiter.close();
			await runInDurableObject(stub(), (_instance, state) => {
				state.storage.sql.exec("UPDATE identities SET roles_json = '[\"mod\"]' WHERE user_id = ?", waiterId);
			});
			const back = await resume(token);
			try {
				const listed = await list(back.peer);
				expect(lobbyForms(listed)).toEqual([]);
				expect(listed.map((form) => form.name)).not.toContain('invite-bot');
				// Nor /webhook: its bot is neither signed in nor called while it waits.
				expect(listed.map((form) => form.name)).not.toContain('webhook');
				expect(listed.map((form) => form.name)).toContain('logins list');
			} finally { back.peer.close(); }
			// Private: /welcome only (for waiting accounts left from a lobby).
			await setAccess('private');
			expect(lobbyForms(await list(mod.peer)).map((form) => form.name)).toEqual(['welcome']);
			// Public: neither.
			await setAccess('public');
			expect(lobbyForms(await list(mod.peer))).toEqual([]);
			expect(lobbyForms(await list(admin))).toEqual([]);
		} finally { visitor.peer.close(); member.close(); mod.peer.close(); admin.close(); }
	});
});

describe('private mode, waiting accounts', () => {
	it('wakes no waiting account by push, and leaves no session when its sign-in is refused', async () => {
		await withStore('private-push', { push: PUSH_POLICY ? { ...PUSH_POLICY } : null }, (store, clock) => {
			store.accounts.register({
				userId: 'waiter', name: 'Waiter', userHandle: 'h-waiter', now: clock.value, ipKey: 'ip-waiter',
				credential: { credentialId: 'c-waiter', userId: 'waiter', publicKey: 'AAAA', counter: 0 }, waiting: true,
			});
			store.push!.register({ userId: 'waiter', url: 'https://push.example.net/waiter', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22), now: clock.value });
			const claim = () => store.push!.claim({ senderId: 'someone', roomId: 'general', candidates: [{ userId: 'waiter', reasons: WAKE_SCOPES.mentions }], now: clock.value }).subscriptions;
			store.lifecycle.setAccess({ lobbyRoom: null, waitingRefused: true });
			expect(claim()).toHaveLength(0);
		});
		// A waiting account with a real passkey, made as a guest in the lobby.
		await setAccess('lobby');
		const { peer } = await guest();
		const { passkey, finished } = await registerPasskey(peer, 'register');
		expect(finished.result.you.roles).toEqual(['waiting']);
		peer.close();
		await setAccess('private');
		const sessions = () => runInDurableObject(stub(), async (_instance, state) => (await state.storage.list({ prefix: 'session:' })).size);
		const before = await sessions();
		const login = await connect();
		try {
			await login.next();
			await login.next();
			const begun = await request(login, 'login-begin', 'auth', { scheme: 'webauthn', action: 'login', step: 'begin' });
			const credential = await passkey.assert(begun.result.public_key, 2);
			const refused = await request(login, 'login-finish', 'auth', { scheme: 'webauthn', action: 'login', step: 'finish', challenge_id: begun.result.challenge_id, credential });
			expect(refused.error).toMatchObject({ code: -32001, message: 'Server is invite-only. Ask an admin for an invite link' });
		} finally { login.close(); }
		expect(await sessions()).toBe(before);
	});
});

describe('schema', () => {
	it('keeps schema 11: the waiting tier needs no new version, so rolling back resets nothing', async () => {
		expect(SCHEMA_VERSION).toBe(11);
		await withStore('schema11', {}, (store, clock, state) => {
			store.lifecycle.setAccess({ lobbyRoom: 'lobby', waitingRefused: false });
			store.accounts.register({
				userId: 'kept', name: 'Kept', userHandle: 'h-kept', now: clock.value, ipKey: 'ip-kept',
				credential: { credentialId: 'c-kept', userId: 'kept', publicKey: 'AAAA', counter: 0 }, waiting: true,
			});
			// A wake of the same build changes nothing and resets nothing.
			const again = openStore(state, {}, clock.clock);
			expect(again.lifecycle.requiresReset()).toBe(false);
			again.lifecycle.initialize();
			expect(state.storage.sql.exec<{ tier: string }>("SELECT tier FROM identities WHERE user_id = 'kept'").one().tier).toBe('waiting');
			expect(again.accounts.get('kept')?.waiting).toBe(true);
		});
	});
});
