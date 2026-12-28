import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LobbyRooms } from '../src/lobby-rooms';
import type { Store } from '../src/store';
import { LOBBY_TITLE, WAKE_SCOPES } from '../src/domain';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';
import { noAuditSink, type AdminAuditEvent, type AuditSink } from '../src/commands/audit';
import { softPasskey } from './helpers/webauthn';
import { importWebhookSigningKey, signWebhookToken } from '../src/webhook';
import { cleanName } from '../src/content/user';

/**
 * Guests, and the access modes that hold them (`ACCESS=lobby` and
 * `ACCESS=private`): guests' names, what guests and waiting accounts see
 * and may do, `/welcome`, `/lobby`, the `server` frame of each mode, and
 * switching modes. The suite sets the mode on the running object, as other
 * suites set GUEST_POSTING (vitest.config.ts sets it for the public mode).
 * What the store alone decides is in test/lobby-store.test.ts.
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
	lobbyUnsharing: Promise<void> | undefined;
	toggles: Map<string, boolean | undefined>;
	topLevelRooms: string[] | undefined;
	applyAccess(): void;
	store: Store;
	webhookQueues: Map<string, { gap: boolean }>;
	issueSession(userId: string, origin: string, now: number): Promise<string>;
};

/** Puts the running object in `access` mode, with the lobby open, of the room `lobby` and any `others`, and the admin token set. */
async function setAccess(access: 'public' | 'lobby' | 'private', others: string[] = []): Promise<void> {
	await runInDurableObject(stub(), async (instance) => {
		const server = instance as unknown as Runtime;
		server.config = { ...server.config, access, lobbyRooms: new LobbyRooms('lobby', others), guestPosting: access !== 'private', adminToken: ADMIN_TOKEN };
		server.lobbyReady = false;
		server.toggles.delete('lobby');
		server.store.server.setToggle('lobby', undefined);
		server.topLevelRooms = undefined;
		server.applyAccess();
		await server.lobbyUnsharing;
	});
}

afterEach(() => setAccess('public'));

/** A user registered straight into the store (waiting or not, in the lobby then or in `rooms`), signed in on a new connection with a session token. */
async function signedIn(userId: string, options: { waiting?: boolean; rooms?: string[] } = {}): Promise<{ peer: Peer; auth: Frame; token: string }> {
	const token = await runInDurableObject(stub(), async (instance) => {
		const runtime = instance as unknown as Runtime;
		runtime.store.accounts.register({
			userId, name: cleanName(`Name of ${userId}`), userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
			waiting: options.waiting === true, ...(options.waiting ? { rooms: options.rooms ?? ['lobby'] } : {}),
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

/** Mints a sign-up invite for one account with `/invite-code`; its token. */
async function inviteCode(admin: Peer): Promise<string> {
	const minted = await command(admin, unique('invite'), '/invite-code 1');
	return /apron_join_[A-Za-z0-9_-]+/.exec(minted.notice!.params.body.text)![0];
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

/** The parameters of the `server` frame a new connection opens with. */
async function openingFrame(): Promise<Frame['params']> {
	const peer = await connect();
	try {
		return (await peer.next()).params;
	} finally { peer.close(); }
}

const roomIds = (rooms: Array<{ room_id: string }>) => rooms.map((room) => room.room_id);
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

describe("guests' names, in public mode", () => {
	it('lets a guest set and clear its name, announced to those who share a room, and stores nothing', async () => {
		const ada = await guest();
		const watcher = await guest();
		try {
			const guestId = ada.auth.result.you.user_id;
			const generated = `Guest ${guestId.slice('guest_'.length)}`;
			const named = (frame: Frame) => frame.method === 'user' && frame.params.new?.user_id === guestId;
			expect(ada.auth.result.you.name).toBe(generated);
			// Outside lobby mode a guest carries no roles, as before there were access modes.
			expect(ada.auth.result.you).not.toHaveProperty('roles');
			const renamed = (await request(ada.peer, 'name', 'me', { name: 'Ada L' })).result.you;
			expect(renamed).toMatchObject({ user_id: guestId, name: 'Ada L' });
			expect(renamed).not.toHaveProperty('roles');
			const told = (await until(watcher.peer, named)).frame.params.new;
			expect(told.name).toBe('Ada L');
			expect(told).not.toHaveProperty('roles');
			// Its messages carry the name.
			await request(ada.peer, 'post', 'message', { room_id: 'general', body: { text: 'hello' } });
			const posted = await until(watcher.peer, (frame) => frame.method === 'message' && frame.params.from?.user_id === guestId);
			expect(posted.frame.params.from.name).toBe('Ada L');
			// `""` returns to the generated name.
			expect((await request(ada.peer, 'clear', 'me', { name: '' })).result.you.name).toBe(generated);
			expect((await until(watcher.peer, named)).frame.params.new.name).toBe(generated);
			const rows = await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec('SELECT * FROM identities WHERE user_id = ?', guestId).toArray());
			expect(rows).toEqual([]);
		} finally { ada.peer.close(); watcher.peer.close(); }
	});

	it('checks a guest\'s name as a registered user\'s, and charges it to the guests\' posting limit', async () => {
		const { peer } = await guest();
		const limit = await guestPostsPerMinute(2);
		try {
			expect((await request(peer, 'long', 'me', { name: 'x'.repeat(200) })).error.code).toBe(-32003);
			expect((await request(peer, 'number', 'me', { name: 7 })).error.code).toBe(-32602);
			expect((await request(peer, 'one', 'me', { name: 'One' })).result.you.name).toBe('One');
			expect((await request(peer, 'two', 'me', { name: 'Two' })).result.you.name).toBe('Two');
			const limited = await request(peer, 'three', 'me', { name: 'Three' });
			expect(limited.error.code).toBe(-32002);
			// A `me` names no limit category, as a registered user's does.
			expect(limited.error.data.ext).toBeUndefined();
			expect((await request(peer, 'check', 'me', {})).result.you.name).toBe('Two');
		} finally { await guestPostsPerMinute(limit); peer.close(); }
	});

	it('cleans names on every way in, and carries a guest\'s over to the account its passkey makes', async () => {
		await setAccess('public');
		const { peer, auth } = await guest();
		const admin = await signedInAdmin();
		const joiner = await connect();
		try {
			// A guest's: one that cleans to nothing is the generated name.
			expect((await request(peer, 'empty', 'me', { name: '\u200B\u0000' })).result.you.name).toBe(auth.result.you.name);
			expect((await request(peer, 'dirty', 'me', { name: '  \u202EGrace\u0007   H\u200B ' })).result.you.name).toBe('Grace H');
			const { you } = (await registerPasskey(peer, 'register')).finished.result;
			expect(you).toMatchObject({ name: 'Grace H', user_id: expect.stringMatching(/^grace_h_\d{4}$/) });
			// A member's: one that cleans to nothing removes the name, and one too long after cleaning is refused.
			expect((await request(peer, 'member', 'me', { name: '\uFB01ne\u200D  name' })).result.you.name).toBe('fine name');
			expect((await request(peer, 'member-empty', 'me', { name: '\u2066\u2069' })).result.you.name).toBe('');
			expect((await request(peer, 'long', 'me', { name: `${'x'.repeat(200)}\u200B` })).error.code).toBe(-32003);
			// A new account's `name`, here a sign-up invite's (test/sign-in-pages.integration.test.ts has the passkey page's).
			await joiner.next();
			await joiner.next();
			const joined = await request(joiner, 'join', 'auth', { scheme: 'token', token: await inviteCode(admin), name: '\u0007Lin\u00A0\u00A0 Wu\u202C' });
			expect(joined.result.you.name).toBe('Lin Wu');
		} finally { joiner.close(); admin.close(); peer.close(); }
	});
});

describe('lobby mode', () => {
	it('opens with the lobby\'s description or none, never general\'s, which only members get', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const [ofGeneral, ofLobby] = ['Members only talk here.', 'Say hi to get in.'];
		const describeRoom = async (room_id: string, title: string, description?: string) =>
			expect((await request(admin, unique('describe'), 'room_set', { room_id, title, ...(description ? { description } : {}) })).result).toEqual({ room_id });
		const server = async (line: string) => expect((await command(admin, unique('server'), line)).frame.result).toEqual({});
		try {
			await describeRoom('general', 'General', ofGeneral);
			let frame = await openingFrame();
			expect(frame.auth).toContain('guest');
			expect(frame.signup).toEqual(['webauthn', 'token']);
			expect([frame.description, frame.welcome], 'a lobby with no description').not.toContain(ofGeneral);
			// The lobby's description once, as the description, and no `welcome` beside it.
			await describeRoom('lobby', LOBBY_TITLE, ofLobby);
			frame = await openingFrame();
			expect(frame.description).toBe(ofLobby);
			expect(frame).not.toHaveProperty('welcome');
			// With a description of the server's own, the lobby's is the `welcome`.
			await server('/server description A server for testing.');
			expect(await openingFrame()).toMatchObject({ description: 'A server for testing.', welcome: ofLobby });
			await server('/server description');
			// A member signing in is sent a member's frame.
			const { peer: member } = await signedIn(unique('member'));
			try {
				const sent = await until(member, (candidate) => candidate.method === 'server');
				expect(sent.frame.params).toMatchObject({ description: ofGeneral, welcome: ofGeneral });
			} finally { member.close(); }
			// Where nobody comes in by themselves, nothing is read from a room.
			for (const [where, close] of [
				['a closed lobby', async () => expect((await command(admin, unique('close'), '/lobby close')).frame.result).toEqual({})],
				['private', () => setAccess('private')],
			] as const) {
				await close();
				frame = await openingFrame();
				expect(frame.description, where).toBeUndefined();
				expect([ofGeneral, ofLobby], where).not.toContain(frame.welcome);
			}
		} finally {
			await command(admin, unique('server'), '/server description');
			await describeRoom('lobby', LOBBY_TITLE);
			await describeRoom('general', 'General');
			admin.close();
		}
	});

	it('renames a guest to the account it makes in the lobby: the account\'s logged join, the guest\'s logged leave, then new with old', async () => {
		await setAccess('lobby');
		const { peer: member, token: memberToken } = await signedIn(unique('watcher'));
		const admin = await signedInAdmin();
		/** What the lobby's members see, in order, when `guestId` becomes `accountId`. */
		const seesRename = async (guestId: string, accountId: string, roles: string[]) => {
			const renames = (frame: Frame) => frame.method === 'user' && frame.params.new?.user_id === accountId;
			for (const change of [membership(accountId, true), membership(guestId, false)]) {
				expect((await until(member, change)).skipped.some(renames)).toBe(false);
			}
			expect((await until(member, renames)).frame.params).toMatchObject({ new: { roles }, old: { user_id: guestId, name: expect.any(String) } });
			// The log shows the guest come and go, and the account stay.
			expect(await lobbyLog(member, guestId)).toEqual([true, false]);
			expect(await lobbyLog(member, accountId)).toEqual([true]);
		};
		/** The `user` changes of `guestId` a connection is told as it lists its rooms (a first `joined` listing). */
		const toldAgain = async (peer: Peer, guestId: string) => {
			expect((await request(peer, unique('list'), 'room_list', { filter: 'joined' })).result.joined).toBeDefined();
			const { skipped } = await exchange(peer, unique('ping'), 'me', {});
			return skipped.filter((frame) => frame.method === 'user' && frame.params.old?.user_id === guestId);
		};
		try {
			expect((await request(member, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			// With a passkey, an account that waits.
			const first = await guest();
			const firstId = first.auth.result.you.user_id;
			await until(member, membership(firstId, true));
			const { you } = (await registerPasskey(first.peer, 'register')).finished.result;
			expect(you.user_id).not.toMatch(/^guest_/);
			expect(you.roles).toEqual(['waiting']);
			await seesRename(firstId, you.user_id, ['waiting']);
			// Its own connection is told too, after its result, so its client shows the guest's posts as the account's.
			const own = await until(first.peer, (frame) => frame.method === 'user' && frame.params.old !== undefined);
			expect(own.frame.params).toMatchObject({ new: { user_id: you.user_id, roles: ['waiting'] }, old: { user_id: firstId } });
			// Once: listing its rooms as the account doesn't tell it again, as it does those who connect later (below).
			expect(await toldAgain(first.peer, firstId)).toEqual([]);
			first.peer.close();

			// With an invite, a member, in the lobby and general.
			const second = await guest();
			const secondId = second.auth.result.you.user_id;
			await until(member, membership(secondId, true));
			// Closing the first account's connection logged nothing more for its guest.
			expect(await lobbyLog(member, firstId)).toEqual([true, false]);
			const signed = await request(second.peer, 'sign-up', 'auth', { scheme: 'token', token: await inviteCode(admin), name: 'Invited Guest' });
			const accountId = signed.result.you.user_id;
			expect(accountId).not.toMatch(/^guest_/);
			// The account's logged joins come to this connection after its result.
			const joinedIn = (roomId: string) => (frame: Frame) => membership(accountId, true)(frame) && frame.params.memberships[0].room_id === roomId;
			expect((await until(second.peer, joinedIn('general'))).skipped.some(joinedIn('lobby'))).toBe(true);
			await seesRename(secondId, accountId, []);
			expect((await until(second.peer, (frame) => frame.method === 'user' && frame.params.old?.user_id === secondId)).frame.params.new.user_id).toBe(accountId);
			expect(await toldAgain(second.peer, secondId)).toEqual([]);
			expect((await request(second.peer, 'general', 'history', { room_id: 'general' })).result).toBeDefined();
			second.peer.close();

			// Those who connect later are told each change as they list their rooms, so they can tell who wrote
			// what the guests posted: only of the accounts they share a room with now (the admin, in general
			// but not the lobby, shares none with the waiting one).
			const toldLater = async (peer: Peer) => {
				const { skipped } = await exchange(peer, unique('ping'), 'me', {});
				return skipped.filter((frame) => frame.method === 'user' && frame.params.old?.user_id?.startsWith('guest_'))
					.map((frame) => [frame.params.old.user_id, frame.params.new.user_id, frame.params.new.roles]);
			};
			const later = await resume(memberToken);
			const laterAdmin = await signedInAdmin();
			try {
				expect((await request(later.peer, 'list', 'room_list', { filter: 'joined' })).result.joined).toBeDefined();
				expect(await toldLater(later.peer)).toEqual(expect.arrayContaining([[firstId, you.user_id, ['waiting']], [secondId, accountId, []]]));
				expect((await request(laterAdmin, 'list', 'room_list', { filter: 'joined' })).result.joined).toBeDefined();
				const toAdmin = await toldLater(laterAdmin);
				expect(toAdmin).toContainEqual([secondId, accountId, []]);
				expect(toAdmin.map(([old]) => old)).not.toContain(firstId);
			} finally { later.peer.close(); laterAdmin.close(); }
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

	it('logs a guest\'s every join and leave of the lobby once, and shows who joins a room of it as a guest or waiting, live', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		/** The membership of `userId`'s join, then at once `user` `new` with its display roles (a membership's user is a recorded object, which carries none). */
		const joinsAs = async (userId: string, roles: string[], logged = true) => {
			if (logged) await until(admin, membership(userId, true));
			const told = await admin.next();
			expect(told, JSON.stringify(told)).toMatchObject({ method: 'user', params: { new: { user_id: userId, name: expect.any(String), roles } } });
			expect(told.params.old).toBeUndefined();
		};
		try {
			expect((await request(admin, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			const { peer, auth } = await guest();
			const guestId = auth.result.you.user_id;
			await joinsAs(guestId, ['guest']);
			expect((await request(peer, 'leave', 'room_leave', { room_id: 'lobby' })).result).toEqual({});
			await until(admin, membership(guestId, false));
			expect((await request(peer, 'rejoin', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			await joinsAs(guestId, ['guest']);
			const kicked = await command(admin, 'kick', `/kick ${guestId}`, 'lobby');
			expect(kicked.frame.result).toEqual({});
			if (!kicked.skipped.some(membership(guestId, false))) await until(admin, membership(guestId, false));
			await until(peer, (frame) => frame.method === 'room_update' && !!frame.params.left);
			// Welcomed, it shows so when it comes back.
			expect((await command(admin, 'welcome', `/welcome ${guestId}`, 'lobby')).frame.result).toEqual({});
			expect((await request(peer, 'back', 'room_join', { room_id: 'lobby' })).result).toEqual({});
			await joinsAs(guestId, ['guest', 'welcomed']);
			// A thread of the lobby: a guest's join there is not logged, but those in it are told who it is.
			const threadId = (await request(admin, 'thread', 'room_set', { parent_room_id: 'lobby', title: 'Introductions' })).result.room_id;
			expect((await request(peer, 'thread-join', 'room_join', { room_id: threadId })).result).toEqual({});
			await joinsAs(guestId, ['guest', 'welcomed'], false);
			peer.close();
			await until(admin, membership(guestId, false));
			expect(await lobbyLog(admin, guestId)).toEqual([true, false, true, false, true, false]);
			// An account a passkey makes on a connection that was no guest waits, and shows so as it starts in the lobby.
			const fresh = await connect();
			try {
				await fresh.next();
				await fresh.next();
				const { you } = (await registerPasskey(fresh, 'register')).finished.result;
				expect(you.roles).toEqual(['waiting']);
				await joinsAs(you.user_id, ['waiting']);
				expect((await request(fresh, 'thread-join', 'room_join', { room_id: threadId })).result).toEqual({});
				await joinsAs(you.user_id, ['waiting']);
			} finally { fresh.close(); }
		} finally { admin.close(); }
	});

	it('lets a guest post in the lobby only, and answers every other room as unknown', async () => {
		await setAccess('lobby');
		const { peer: member } = await signedIn(unique('member'));
		const { peer, auth } = await guest();
		try {
			// ext:permissions as in public mode: a guest here may write (in the lobby).
			expect(auth.result.you.ext).toEqual({ permissions: {} });
			expect(auth.result.you.roles).toEqual(['guest']);
			const listed = (await request(peer, 'list', 'room_list', {})).result;
			expect(listed).toMatchObject({ joined: [{ room_id: 'lobby', title: LOBBY_TITLE }], not_joined: [] });
			const messageId = await generalMessage(member);
			const thread = await request(member, 'thread', 'room_set', { parent_room_id: 'lobby', title: 'Intros' });
			const threadId = thread.result.room_id;
			// Posting: in the lobby, and without room_id (its default room); not in general.
			expect((await request(peer, 'post', 'message', { room_id: 'lobby', body: { text: 'hello' } })).result.message_id).toBeDefined();
			const defaulted = await exchange(peer, 'post-default', 'message', { body: { text: 'hello again' } });
			expect(defaulted.skipped.find((frame) => frame.method === 'message')?.params.room_id).toBe('lobby');
			expect((await request(peer, 'thread-post', 'message', { room_id: threadId, body: { text: 'in a lobby thread' } })).result.message_id).toBeDefined();
			// Every other room reads as one that does not exist, as do its messages,
			// and as a room that doesn't: the same answers, none of which counts
			// as a policy violation for a user the lobby holds (resuming the rooms
			// it knew, or opening a link to one, is no misbehavior), so it stays
			// connected however many it asks, whether or not the room exists.
			const missingMessage = '0'.repeat(15) + '9';
			const asked: Array<[string, Record<string, unknown>]> = [
				['message', { room_id: 'general', body: { text: 'nope' } }],
				['history', { room_id: 'general' }],
				['room_list', { room_id: 'general' }],
				['room_join', { room_id: 'general' }],
				['room_leave', { room_id: 'general' }],
				['reactions', { message_id: messageId, emojis: ['👍'] }],
				['message', { room_id: 'lobby', reply_to: { message_id: messageId }, body: { text: 'reply' } }],
				['command', { room_id: 'general', body: { text: '/help' } }],
				['room_list', { parent_room_id: 'general' }],
				['message', { message_id: messageId, room_id: 'lobby', body: { text: 'mine now' } }],
				['message', { message_id: messageId, delete: true }],
			];
			const answers = async (other: Peer, roomId: string, message: string) => {
				const said: string[] = [];
				for (const [method, params] of asked) {
					const named = JSON.parse(JSON.stringify(params).replaceAll('"general"', JSON.stringify(roomId)).replaceAll(JSON.stringify(messageId), JSON.stringify(message)));
					const frame = await request(other, method, method, named);
					unknownRoom(frame);
					// The mark that keeps it from counting (store-error.ts, unknownRoom) is the server's own: not sent.
					expect(frame.error).not.toHaveProperty('unknown');
					said.push(JSON.stringify(frame.error));
				}
				expect(other.closed()).toBeUndefined();
				return said;
			};
			const waiting = await signedIn(unique('waits'), { waiting: true });
			const other = await guest();
			try {
				const hidden = await answers(other.peer, 'general', messageId);
				expect(await answers(other.peer, 'no-such-room', missingMessage)).toEqual(hidden);
				expect(await answers(waiting.peer, 'general', messageId)).toEqual(hidden);
				expect(await answers(waiting.peer, 'no-such-room', missingMessage)).toEqual(hidden);
				expect((await request(other.peer, 'still', 'room_list', {})).result).toBeDefined();
			} finally { other.peer.close(); waiting.peer.close(); }
			// It sees the lobby's history and threads.
			expect((await request(peer, 'lobby-history', 'history', { room_id: 'lobby' })).result).toBeDefined();
			const threads = await request(peer, 'threads', 'room_list', { parent_room_id: 'lobby' });
			expect(roomIds(threads.result.not_joined)).toContain(threadId);
			// It starts no thread or room, changes none, and adds nobody.
			denied(await request(peer, 'new-thread', 'room_set', { parent_room_id: 'lobby', title: 'Mine' }));
			denied(await request(peer, 'new-room', 'room_set', { title: 'Mine' }));
			denied(await request(peer, 'edit-thread', 'room_set', { room_id: threadId, title: 'Renamed' }));
			denied(await request(peer, 'add', 'room_join', { room_id: 'lobby', user_id: 'admin' }));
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
			const joined = noticed.skipped.find((frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === 'general')!;
			expect(joined.params.memberships).toHaveLength(1);
			const notice = noticed.frame;
			expect(notice.params.body.text).toBe(`@${mod.userId} welcomed you in.`);
			// Where it was: the lobby.
			expect(notice.params.room_id).toBe('lobby');
			// The rooms it sees now and has not joined: no `updated` is pushed;
			// clients list them once `general` arrives, as on any join.
			const listed = await request(peer, 'list', 'room_list', { filter: 'not_joined' });
			const ids = roomIds(listed.result.not_joined);
			expect(ids).toContain(roomId);
			expect(ids).not.toContain('general');
			expect(ids).not.toContain('lobby');
			expect((await request(peer, 'history', 'history', { room_id: 'general' })).result).toBeDefined();
			// Again: a member already.
			expect((await command(mod.peer, 'again', `/welcome ${waitingId}`)).notice!.params.body.text).toContain('already a member');
			unknownRoom((await command(mod.peer, 'nobody', '/welcome nobody_at_all')).frame);
			// One that was in general already (from a public spell) gets what is posted there from then on.
			const returningId = unique('returning');
			const returning = await signedIn(returningId, { waiting: true, rooms: ['lobby', 'general'] });
			try {
				expect((await command(admin, 'welcome-returning', `/welcome ${returningId}`)).frame.result).toEqual({});
				await until(returning.peer, (frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === 'general');
				await request(admin, 'hello', 'message', { room_id: 'general', body: { text: 'hello members' } });
				await until(returning.peer, (frame) => frame.method === 'message' && frame.params.room_id === 'general' && frame.params.body?.text === 'hello members');
			} finally { returning.peer.close(); }
		} finally { peer.close(); mod.peer.close(); admin.close(); }
	});

	it('/welcome goes by the one mention before the typed user_id, else by the author of the message it replies to', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const welcome = (id: string, params: Record<string, unknown>) => exchange(admin, id, 'command', { room_id: 'lobby', ...params });
		const isWelcomed = async (peer: Peer) => {
			const { frame } = await until(peer, (candidate) => candidate.method === 'user' && candidate.params.you !== undefined);
			expect(frame.params.you.roles).toEqual(['guest', 'welcomed']);
		};
		const [mentioned, author] = [await guest(), await guest()];
		try {
			// The one mention, whatever the text says.
			const mentions = [mentioned.auth.result.you.user_id];
			expect((await welcome('mention', { body: { text: `/welcome @${author.auth.result.you.user_id}`, mentions } })).frame.result).toEqual({});
			await isWelcomed(mentioned.peer);
			// In reply to a guest's introduction in the lobby.
			const posted = await request(author.peer, 'intro', 'message', { room_id: 'lobby', body: { text: 'Hi, I am new here' } });
			const replied = await welcome('reply', { reply_to: { message_id: posted.result.message_id }, body: { text: '/welcome' } });
			expect(replied.frame, JSON.stringify(replied.frame)).toMatchObject({ result: {} });
			await isWelcomed(author.peer);
			// Nothing to go by, or a message the sender cannot find: the usage error, no violation.
			const usage = { code: -32602, message: 'Usage: /welcome <user_id>, or /welcome in reply to their message' };
			expect((await welcome('bare', { body: { text: '/welcome' } })).frame.error).toMatchObject(usage);
			expect((await welcome('gone', { reply_to: { message_id: '1' }, body: { text: '/welcome' } })).frame.error).toMatchObject(usage);
			expect((await welcome('two', { body: { text: '/welcome', mentions: ['a_1', 'b_2'] } })).frame.error).toMatchObject(usage);
			expect(admin.closed()).toBeUndefined();
			// A guest that registered before it was welcomed is welcomed as the account it became, by reply
			// to what it posted as a guest, or by its guest user_id: the waiting account is let in.
			for (const by of ['reply', 'user_id'] as const) {
				const newcomer = await guest();
				const guestId = newcomer.auth.result.you.user_id;
				const intro = await request(newcomer.peer, 'intro', 'message', { room_id: 'lobby', body: { text: 'Hi, signing up now' } });
				const { you } = (await registerPasskey(newcomer.peer, 'register')).finished.result;
				expect(you.roles).toEqual(['waiting']);
				try {
					const welcomed = by === 'reply'
						? await welcome(`late-${by}`, { reply_to: { message_id: intro.result.message_id }, body: { text: '/welcome' } })
						: await welcome(`late-${by}`, { body: { text: `/welcome @${guestId}` } });
					expect(welcomed.frame, JSON.stringify(welcomed.frame)).toMatchObject({ result: {} });
					const notice = welcomed.skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!;
					expect(notice.params.body.text).toBe(`@${you.user_id} (formerly @${guestId}) is now a member, and has joined general.`);
					const { frame } = await until(newcomer.peer, (candidate) => candidate.method === 'user' && candidate.params.you !== undefined);
					expect(frame.params.you).toMatchObject({ user_id: you.user_id, roles: [] });
				} finally { newcomer.peer.close(); }
			}
		} finally { for (const peer of [mentioned.peer, author.peer, admin]) peer.close(); }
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
			// The typed id with `@` and trailing spaces, as autocompletion leaves it.
			expect((await command(admin, 'welcome', `/welcome @${guestId}   `)).frame.result).toEqual({});
			const you = await until(peer, (frame) => frame.method === 'user' && frame.params.you !== undefined);
			expect(you.frame.params.you.roles).toEqual(['guest', 'welcomed']);
			expect(you.frame.params.you.ext.permissions).toEqual({});
			const notice = await until(peer, (frame) => frame.method === 'message' && frame.params.from.user_id === '~private');
			expect(notice.frame.params.body.text).toBe('@admin welcomed you. Register to finish joining; until you do, closing this page ends your visit.');
			// Who shares the lobby saw it come in as a guest, and sees the role.
			const arrived = await until(watcher.peer, (frame) => frame.method === 'user' && frame.params.new?.user_id === guestId);
			expect(arrived.frame.params.new.roles).toEqual(['guest']);
			const seen = await until(watcher.peer, (frame) => frame.method === 'user' && frame.params.new?.user_id === guestId);
			expect(seen.frame.params.new.roles).toEqual(['guest', 'welcomed']);
			const { finished } = await registerPasskey(peer, 'register');
			expect(finished.result.you.roles).toEqual([]);
			// A rename of the guest: who shared the lobby gets `new` with `old`, a member's roles, `guest` and `welcomed` gone.
			const renamed = await until(watcher.peer, (frame) => frame.method === 'user' && frame.params.old?.user_id === guestId);
			expect(renamed.frame.params.new).toMatchObject({ user_id: finished.result.you.user_id, roles: [] });
			const joined = await request(peer, 'joined', 'room_list', { filter: 'joined' });
			expect(roomIds(joined.result.joined).sort()).toEqual(['general', 'lobby']);
		} finally { peer.close(); watcher.peer.close(); admin.close(); }
	});

	it('/welcome while a waiting account signs in reaches that connection too: it is a member\'s', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const { peer: first } = await guest();
		const { finished, passkey } = await registerPasskey(first, 'register');
		const { you } = finished.result;
		expect(you.roles).toEqual(['waiting']);
		// Its next sign-in is held as its session is stored, once the account was read. A flag, polled: the two are different requests.
		const gate = { held: false, open: false };
		const setIssue = (wrap: (issue: Runtime['issueSession']) => Runtime['issueSession']) => runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as Runtime;
			runtime.issueSession = wrap(runtime.issueSession);
		});
		await setIssue((issue) => async function (this: Runtime, ...args) {
			gate.held = true;
			while (!gate.open) await scheduler.wait(5);
			return issue.apply(this, args);
		});
		const second = await connect();
		try {
			const begun = await request(second, 'begin', 'auth', { scheme: 'webauthn', action: 'login', step: 'begin' });
			const credential = await passkey.assert(begun.result.public_key);
			second.send({ id: 'finish', method: 'auth', params: { scheme: 'webauthn', action: 'login', step: 'finish', challenge_id: begun.result.challenge_id, credential } });
			await vi.waitFor(() => expect(gate.held).toBe(true));
			expect((await command(admin, 'welcome', `/welcome ${you.user_id}`)).frame.result).toEqual({});
			gate.open = true;
			const { frame } = await until(second, (candidate) => candidate.id === 'finish');
			expect(frame.result.you).toMatchObject({ user_id: you.user_id, roles: [] });
			expect((await request(second, 'general', 'history', { room_id: 'general' })).result).toBeDefined();
		} finally {
			gate.open = true;
			await runInDurableObject(stub(), (instance) => { delete (instance as unknown as Partial<Runtime>).issueSession; });
			for (const peer of [first, second, admin]) peer.close();
		}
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

	it('tells guests and waiting accounts of the removal only of someone in the lobby, and of none when resuming', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const [outsideId, insideId, waitingId] = [unique('zoe'), unique('yan'), unique('waiter')];
		(await signedIn(outsideId)).peer.close();
		const inside = await signedIn(insideId);
		expect((await request(inside.peer, 'join', 'room_join', { room_id: 'lobby' })).result).toEqual({});
		inside.peer.close();
		const waiting = await signedIn(waitingId, { waiting: true });
		const visitor = await guest();
		/** The ids whose removal `peer` was told of before the reply to a request it sends now. */
		const removals = async (peer: Peer, method = 'me', params: Record<string, unknown> = {}) => {
			const { skipped } = await exchange(peer, unique('mark'), method, params);
			return skipped.filter((frame) => frame.method === 'user' && frame.params.old && Object.keys(frame.params.new).length === 0).map((frame) => frame.params.old.user_id);
		};
		try {
			for (const id of [outsideId, insideId]) expect((await command(admin, unique('purge'), `/purge ${id}`)).frame.result).toEqual({});
			// Live: only the one who was in the lobby (with the bot ids a purge takes, never one of someone outside it).
			for (const peer of [waiting.peer, visitor.peer]) {
				const told = await removals(peer);
				expect(told).toContain(insideId);
				expect(told.some((id: string) => id.includes(outsideId))).toBe(false);
			}
			// Resuming: none, as for guests, since it can't tell whom it saw.
			const again = await resume(waiting.token);
			try {
				expect(await removals(again.peer, 'room_list', { filter: 'joined', latest_log_id: '1' })).toEqual([]);
				expect(await removals(again.peer)).toEqual([]);
			} finally { again.peer.close(); }
		} finally { for (const peer of [admin, waiting.peer, visitor.peer]) peer.close(); }
	});

	it('/lobby by a mod shows, closes and opens the lobby, audited', async () => {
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
			expect(closed.skipped.some((frame) => frame.method === 'server')).toBe(true);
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

	it('holds newcomers to every room of a lobby of several, which they start in the first of', async () => {
		await setAccess('lobby', ['faq']);
		const admin = await signedInAdmin();
		const waiterId = unique('waiter');
		const { peer: waiter } = await signedIn(waiterId, { waiting: true });
		const { peer, auth } = await guest();
		try {
			const guestId = auth.result.you.user_id;
			const listed = (await request(peer, 'list', 'room_list', {})).result;
			expect([roomIds(listed.joined), roomIds(listed.not_joined)]).toEqual([['lobby'], ['faq']]);
			for (const roomId of ['lobby', 'faq']) expect((await request(admin, `join-${roomId}`, 'room_join', { room_id: roomId })).result).toEqual({});
			// Its join of each is logged, and its leave of each once it is gone.
			expect((await request(peer, 'join', 'room_join', { room_id: 'faq' })).result).toEqual({});
			await until(admin, (frame) => membership(guestId, true)(frame) && JSON.stringify(frame).includes('"faq"'));
			const thread = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'faq', title: 'Rules' })).result.room_id as string;
			for (const roomId of ['faq', thread]) {
				expect((await request(peer, `post-${roomId}`, 'message', { room_id: roomId, body: { text: 'hello' } })).result.message_id).toBeDefined();
			}
			unknownRoom(await request(peer, 'general', 'history', { room_id: 'general' }));
			const defaulted = await exchange(peer, 'post-default', 'message', { body: { text: 'hello' } });
			expect(defaulted.skipped.find((frame) => frame.method === 'message')?.params.room_id).toBe('lobby');
			// Newcomers see both rooms, so a move or a reply from one to the other shows them nothing new.
			const intro = (await request(admin, unique('intro'), 'message', { room_id: 'lobby', body: { text: 'intro' } })).result.message_id;
			expect((await request(admin, unique('reply'), 'message', { room_id: 'faq', reply_to: { message_id: intro }, body: { text: 're' } })).error).toBeUndefined();
			expect((await request(admin, unique('move'), 'message', { message_id: intro, room_id: 'faq', body: { text: 'intro' } })).error).toBeUndefined();
			denied(await request(admin, unique('out'), 'message', { message_id: intro, room_id: 'general', body: { text: 'intro' } }));
			// A waiting account may be added to either, and neither is shared.
			expect((await request(admin, unique('add'), 'room_join', { room_id: 'faq', user_id: waiterId })).result).toEqual({});
			denied(await request(admin, unique('add'), 'room_join', { room_id: 'general', user_id: waiterId }));
			denied((await command(admin, 'invite', '/remote invite ws://127.0.0.1:8097/ws', 'faq')).frame);
			peer.close();
			const left: Frame[] = [];
			while (left.length < 2) left.push((await until(admin, membership(guestId, false))).frame);
			expect(left.map((frame) => JSON.stringify(frame).includes('"faq"')).sort()).toEqual([false, true]);
		} finally { peer.close(); waiter.close(); admin.close(); }
	});

	it('never shares the lobby: one shared while the server was public is unshared at start, /remote invite there is denied, and links do not join it', async () => {
		await setAccess('lobby');
		await setAccess('public');
		const admin = await signedInAdmin();
		let link: Peer | undefined;
		let former: Peer | undefined;
		try {
			// Shared, with a thread, while the server is public; lobby mode again makes the link leave both, which
			// tells its mirror, and the rooms drop it: the lobby takes newcomers, and doesn't stop the server.
			await request(admin, unique('join-lobby'), 'room_join', { room_id: 'lobby' });
			const side = (await request(admin, unique('former-thread'), 'room_set', { parent_room_id: 'lobby', title: 'Shared once' })).result.room_id as string;
			const shared = await command(admin, 'invite-former', '/remote invite ws://127.0.0.1:8098/ws', 'lobby');
			expect(shared.frame.result).toEqual({});
			former = await connect(null);
			await former.next();
			await former.next();
			const formerAuth = await request(former, 'auth', 'auth', { scheme: 'token', token: shared.notice!.params.body.text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1] });
			expect(formerAuth.error, JSON.stringify(formerAuth)).toBeUndefined();
			const formerId = formerAuth.result.you.user_id as string;
			const sharedRooms = async () => ((await request(admin, unique('list'), 'room_list', { filter: 'joined' })).result.joined as Array<{ room_id: string; ext?: { remote?: { links?: string[] } } }>)
				.filter((room) => room.room_id === 'lobby' || room.room_id === side).map((room) => [room.room_id, room.ext?.remote?.links ?? []]);
			expect((await sharedRooms()).sort()).toEqual([['lobby', ['ws://127.0.0.1:8098/ws']], [side, ['ws://127.0.0.1:8098/ws']]].sort());
			await setAccess('lobby');
			const leftRooms = new Set<string>();
			await until(former, (frame) => {
				for (const room of frame.method === 'room_update' ? frame.params.left ?? [] : []) leftRooms.add(room.room_id);
				return leftRooms.has('lobby') && leftRooms.has(side);
			});
			expect((await sharedRooms()).sort()).toEqual([['lobby', []], [side, []]].sort());
			expect(await lobbyLog(admin, formerId)).toEqual([true, false]);
			const newcomer = await guest();
			expect(newcomer.auth.result.you.roles).toEqual(['guest']);
			newcomer.peer.close();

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
		} finally { link?.close(); former?.close(); admin.close(); }
	});

	it('lists /welcome and /lobby in ext:command_list exactly to those who may run them, in each mode', async () => {
		const list = async (peer: Peer) => {
			const listed = (await request(peer, unique('list'), 'ext:command_list', {})).result.commands as Array<{ name: string }>;
			return listed.filter((form) => form.name === 'lobby' || form.name === 'welcome');
		};
		const names = async (peer: Peer) => (await list(peer)).map((form) => form.name);
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const mod = await signedInMod(admin);
		const { peer: member } = await signedIn(unique('member'));
		const visitor = await guest();
		try {
			expect(await list(mod.peer)).toEqual([
				{ name: 'lobby', group: 'role', description: expect.any(String), hint: '[open|close]' },
				{ name: 'welcome', group: 'role', description: expect.any(String), hint: '@user', uses: ['reply_to', 'body.mentions'] },
			]);
			expect(await names(admin)).toEqual(['lobby', 'welcome']);
			expect(await names(member)).toEqual([]);
			expect(await names(visitor.peer)).toEqual([]);
			// Private: /welcome only (for waiting accounts left from a lobby).
			await setAccess('private');
			expect(await names(mod.peer)).toEqual(['welcome']);
			await setAccess('public');
			expect(await names(mod.peer)).toEqual([]);
			expect(await names(admin)).toEqual([]);
		} finally { for (const peer of [visitor.peer, member, mod.peer, admin]) peer.close(); }
	});
});

describe('private mode', () => {
	it('lets members in and nobody else: no guest, no new account, and no waiting account, which is left no session', async () => {
		const refusal = { code: -32001, message: 'Server is invite-only. Ask an admin for an invite link' };
		await setAccess('lobby');
		const memberId = unique('member');
		const { peer: m, token } = await signedIn(memberId);
		m.close();
		// A waiting account with a real passkey, made as a guest in the lobby.
		const before = await guest();
		const { passkey, finished } = await registerPasskey(before.peer, 'register');
		expect(finished.result.you.roles).toEqual(['waiting']);
		before.peer.close();
		await setAccess('private');
		const sessions = () => runInDurableObject(stub(), async (_instance, state) => (await state.storage.list({ prefix: 'session:' })).size);
		const held = await sessions();
		const peer = await connect();
		try {
			const server = await peer.next();
			expect(server.params.auth).toEqual(['webauthn', 'token']);
			expect(server.params.signup).toEqual(['token']);
			expect(server.params.ext).toBeUndefined();
			expect(server.params.welcome).toMatch(/invite-only/);
			expect((await peer.next()).params.body.text).toMatch(/invite-only/);
			expect((await request(peer, 'guest', 'auth', { scheme: 'guest' })).error).toMatchObject({ code: -32601, message: refusal.message });
			expect((await registerPasskey(peer, 'newcomer')).finished.error).toMatchObject(refusal);
			const begun = await request(peer, 'login-begin', 'auth', { scheme: 'webauthn', action: 'login', step: 'begin' });
			const credential = await passkey.assert(begun.result.public_key, 2);
			const login = await request(peer, 'login-finish', 'auth', { scheme: 'webauthn', action: 'login', step: 'finish', challenge_id: begun.result.challenge_id, credential });
			// A waiting account is told why: it waits to be welcomed in.
			expect(login.error).toEqual({ code: -32001, message: 'Your account is waiting for an admin or mod to welcome you in' });
		} finally { peer.close(); }
		expect(await sessions()).toBe(held);
		const member = await resume(token);
		try {
			expect(member.auth.result.you.user_id).toBe(memberId);
			// A member's frame.
			expect((await until(member.peer, (frame) => frame.method === 'server')).frame.params.ext.settings).toBeDefined();
		} finally { member.peer.close(); }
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
			expect(refused.auth.error).toEqual({ code: -32001, message: 'Your account is waiting for an admin or mod to welcome you in' });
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
				expect(roomIds(listed.result.joined)).toContain('general');
				expect((await request(back.peer, 'history', 'history', { room_id: 'general' })).result).toBeDefined();
			} finally { back.peer.close(); }
		} finally { mod.peer.close(); admin.close(); }
	});
});

describe('switching modes', () => {
	it('holds a waiting account to the lobby, makes it a member while the server is public, and holds it again after, with none of the powers it gained', async () => {
		await setAccess('lobby');
		const admin = await signedInAdmin();
		const waiterId = unique('waiter');
		const { peer: first, auth, token } = await signedIn(waiterId, { waiting: true });
		try {
			expect(auth.result.you).toMatchObject({ roles: ['waiting'], ext: { permissions: {} } });
			unknownRoom(await request(first, 'history', 'history', { room_id: 'general' }));
			denied((await command(first, 'bot', '/invite-bot', 'lobby')).frame);
			// It may name itself, and nobody adds it elsewhere.
			expect((await request(first, 'name', 'me', { name: 'Waiter' })).result.you.name).toBe('Waiter');
			denied(await request(admin, 'add', 'room_join', { room_id: 'general', user_id: waiterId }));
		} finally { first.close(); }

		// Public: a member, who joins general and a thread of it and invites a bot. The lobby is a room like any other.
		await setAccess('public');
		const pub = await resume(token);
		let threadId: string;
		let botToken: string;
		try {
			expect(pub.auth.result.you.roles).toEqual([]);
			expect((await request(pub.peer, 'lobby-history', 'history', { room_id: 'lobby' })).result).toBeDefined();
			expect((await request(pub.peer, 'join-general', 'room_join', { room_id: 'general' })).result).toEqual({});
			threadId = (await request(pub.peer, 'thread', 'room_set', { parent_room_id: 'general', title: 'Side' })).result.room_id;
			const minted = await command(pub.peer, 'bot', '/invite-bot');
			botToken = /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(minted.notice!.params.body.text)![1];
		} finally { pub.peer.close(); }
		// A role it holds from before (as an older build or an import could leave it).
		await runInDurableObject(stub(), (_instance, state) => {
			state.storage.sql.exec("UPDATE identities SET roles_json = '[\"mod\"]' WHERE user_id = ?", waiterId);
		});

		await setAccess('lobby');
		const [listing, back, bot] = [await resume(token), await resume(token), await connect(null)];
		try {
			expect(back.auth.result.you.roles).toEqual(['waiting']);
			// Every listing names the lobby alone, though it is still in general and the thread.
			expect(roomIds((await request(back.peer, 'joined', 'room_list', { filter: 'joined' })).result.joined)).toEqual(['lobby']);
			const all = (await request(back.peer, 'all', 'room_list', {})).result;
			expect(roomIds([...all.joined, ...all.not_joined])).toEqual(['lobby']);
			unknownRoom(await request(back.peer, 'one', 'room_list', { room_id: threadId }));
			unknownRoom(await request(back.peer, 'history-thread', 'history', { room_id: threadId }));
			denied((await command(listing.peer, 'lobby', '/lobby close', 'lobby')).frame);
			denied((await command(listing.peer, 'welcome', `/welcome @${waiterId}`, 'lobby')).frame);
			const commands = (await request(listing.peer, 'commands', 'ext:command_list', {})).result.commands.map((form: { name: string }) => form.name);
			expect(commands).toContain('logins list');
			for (const name of ['lobby', 'welcome', 'invite-bot', 'webhook']) expect(commands).not.toContain(name);
			await bot.next();
			await bot.next();
			expect((await request(bot, 'auth', 'auth', { scheme: 'token', token: botToken })).error).toMatchObject({ code: -32001, message: expect.stringMatching(/waiting in the lobby can't sign in/) });
		} finally { for (const peer of [listing.peer, back.peer, bot, admin]) peer.close(); }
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
			// A mention of the bot in general: dropped without a call, while its owner waits.
			expect((await request(admin, unique('mention'), 'message', { room_id: 'general', body: { text: 'hello bot', mentions: [botId] } })).result).toBeDefined();
			await vi.waitFor(async () => expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).webhookQueues.get(endpointId)?.gap)).toBe(true));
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
});
