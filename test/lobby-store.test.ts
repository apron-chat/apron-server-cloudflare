import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { PUSH_POLICY } from '../src/budget';
import { WAKE_SCOPES } from '../src/domain';
import { LobbyRooms } from '../src/lobby-rooms';
import type { Store } from '../src/store';
import { sqliteOf } from '../src/store/open';
import { connect, exchange, request } from './helpers/socket';
import { type TestClock, withStore } from './helpers/store';
import { cleanName } from '../src/content/user';

/**
 * What the store decides about the lobby (`ACCESS=lobby`) and its waiting
 * accounts by itself: limits, pushes, roles, and which rooms are lobbies.
 * test/lobby.integration.test.ts has the rest, over the wire.
 */

const LOBBY = { lobby: new LobbyRooms('lobby'), waitingRefused: false };
const PUBLIC = { lobby: null, waitingRefused: false };
const PRIVATE = { lobby: null, waitingRefused: true };

function register(store: Store, clock: TestClock, userId: string, waiting = false): void {
	store.accounts.register({
		userId, name: cleanName(userId), userHandle: `h-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
		credential: { credentialId: `c-${userId}`, userId, publicKey: 'AAAA', counter: 0 }, waiting, ...(waiting ? { rooms: ['lobby'] } : {}),
	});
}

/** Puts the store in lobby mode, with the account `waiter` waiting there. */
function withWaiter(store: Store, clock: TestClock): void {
	store.lifecycle.setAccess(LOBBY);
	store.rooms.ensureLobby('lobby', clock.value);
	register(store, clock, 'waiter', true);
}

it('posts a waiting account in the lobby only, under the guests\' limits, while there is a lobby', async () => {
	await withStore('lobby-limits', { guestPostsPerMinute: 2, registeredPostsPerMinute: 10, ipPostsPerMinute: 100 }, (store, clock) => {
		withWaiter(store, clock);
		register(store, clock, 'member');
		const post = (userId: string, n: number, roomId = 'lobby') => store.messages.mutate({
			userId, tier: 'registered', ipKey: `ip-${userId}`, requestId: `${userId}-${n}`, method: 'message', now: clock.value,
			params: { room_id: roomId, body: { text: `post ${n}` } }, identity: { user_id: userId, name: cleanName(userId), tier: 'registered' },
		});
		expect(() => post('waiter', 0, 'general')).toThrow(/Unknown room/);
		post('waiter', 1);
		post('waiter', 2);
		expect(() => post('waiter', 3)).toThrow(/Guest posting limit/);
		for (let n = 1; n <= 3; n += 1) post('member', n);
		// Another mode ignores the mark, and keeps it: a member's limits, and general.
		store.lifecycle.setAccess(PUBLIC);
		post('waiter', 5, 'general');
		expect(store.accounts.get('waiter')?.waiting).toBe(true);
	});
});

it('pushes to a waiting account only from the lobby, and nothing where it cannot sign in', async () => {
	await withStore('lobby-push', { push: { ...PUSH_POLICY! } }, (store, clock) => {
		withWaiter(store, clock);
		store.push!.register({ userId: 'waiter', url: 'https://push.example.net/waiter', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22), now: clock.value });
		// A registration with the trigger `unread` (protocol v11 §4.9.2) besides.
		store.push!.register({ userId: 'waiter', url: 'https://push.example.net/waiter-unread', p256dh: 'q'.repeat(87), auth: 'b'.repeat(22), wake: WAKE_SCOPES.mentions | WAKE_SCOPES.unread, now: clock.value });
		const claim = (roomId: string) => store.push!.claim({ senderId: 'someone', roomId, candidates: [{ userId: 'waiter', reasons: WAKE_SCOPES.mentions }], now: clock.value }).subscriptions;
		// A mention elsewhere neither wakes it nor counts as unread.
		expect(claim('general')).toHaveLength(0);
		expect(claim('lobby').map((pushed) => pushed.unread)).toEqual([1, 1]);
		// From any room of a lobby of several, past the time between two pushes.
		clock.value += 10 * 60_000;
		store.lifecycle.setAccess({ lobby: new LobbyRooms('front', ['lobby']), waitingRefused: false });
		expect(claim('lobby')).toHaveLength(2);
		store.lifecycle.setAccess(PRIVATE);
		expect(claim('general')).toHaveLength(0);
		store.lifecycle.setAccess(PUBLIC);
		expect(claim('general')).toHaveLength(2);
	});
});

it('refuses a registration that does not say whether the account waits, where newcomers are restricted', async () => {
	await withStore('lobby-unsaid', {}, (store, clock) => {
		const unsaid = (userId: string) => store.accounts.register({
			userId, name: cleanName(userId), userHandle: `h-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
			credential: { credentialId: `c-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
		for (const access of [LOBBY, PRIVATE]) {
			store.lifecycle.setAccess(access);
			expect(() => unsaid('ada')).toThrow(/must say whether/);
			expect(store.accounts.get('ada')).toBeNull();
		}
		store.lifecycle.setAccess(PUBLIC);
		expect(unsaid('ada').userId).toBe('ada');
	});
});

it('gives a waiting account no role in the lobby; one given while the server is public makes it a member for good', async () => {
	await withStore('lobby-role', {}, (store, clock) => {
		withWaiter(store, clock);
		const befriend = () => store.accounts.setRole({ userId: 'waiter', role: 'friend', on: true, now: clock.value });
		expect(befriend).toThrow(/waiting in the lobby/);
		store.lifecycle.setAccess(PUBLIC);
		befriend();
		store.lifecycle.setAccess(LOBBY);
		expect(store.accounts.isWaiting('waiter')).toBe(false);
		expect(store.accounts.get('waiter')?.roles).toEqual(['friend']);
	});
});

it('keeps every lobby room it had outside the created-room caps, up to four, which bound the top-level rooms', async () => {
	await withStore('lobby-rooms', {}, (store) => {
		const counted = () => [
			(sqliteOf(store) as unknown as { createdTopLevelRooms(): number }).createdTopLevelRooms(),
			store.rooms.counts(Date.now() + 10_000).public.recent,
		];
		expect(store.rooms.ensureLobby('lobby')).toMatchObject({ room_id: 'lobby', title: 'Public Lobby' });
		// Made once; a second call adopts it as it is.
		expect(store.rooms.ensureLobby('lobby')).toBeNull();
		for (const room of ['front', 'third', 'fourth']) store.rooms.ensureLobby(room);
		expect(counted()).toEqual([0, 0]);
		expect(() => store.rooms.ensureLobby('fifth')).toThrow(/4 lobby rooms/);
		expect(store.rooms.lobbyRefusal('fifth')).toMatchObject({ reason: 'limit', message: expect.stringMatching(/^Lobby room limit reached/) });
		expect(store.rooms.lobbyRefusal('third')).toBeNull();
	});
});

it('takes no newcomers, and serves members, while LOBBY_ROOM is past the lobby room limit or a mirror, as logged', async () => {
	const object = env.DEMO.getByName(`lobby-refused-${crypto.randomUUID()}`);
	type Runtime = {
		config: Record<string, unknown>; lobbyReady: boolean; lobbyRefused: string | undefined; store: Store;
		checkLobbyRooms(): void; applyAccess(): void; selfSignUp(): boolean; issueSession(userId: string, origin: string, now: number): Promise<string>;
	};
	/** As the object starts with `lobby` as LOBBY_ROOM (the constructor's check). */
	const restart = (runtime: Runtime, lobby: string) => {
		runtime.config = { ...runtime.config, access: 'lobby', lobbyRooms: new LobbyRooms(lobby) };
		runtime.lobbyReady = false;
		runtime.lobbyRefused = undefined;
		runtime.checkLobbyRooms();
	};
	const errors = vi.spyOn(console, 'error');
	try {
		const [memberToken, waiterToken] = await runInDurableObject(object, async (instance) => {
			const runtime = instance as unknown as Runtime;
			const { store } = runtime;
			for (const room of ['lobby', 'front', 'third', 'fourth']) {
				store.lifecycle.setAccess({ lobby: new LobbyRooms(room), waitingRefused: false });
				store.rooms.ensureLobby(room);
			}
			const clock = { value: Date.now() } as TestClock;
			register(store, clock, 'member');
			store.accounts.setRole({ userId: 'member', role: 'mod', now: clock.value });
			register(store, clock, 'waiter', true);
			// Once it had four, a fifth no longer stops the object (it did, as a configuration error).
			restart(runtime, 'fifth');
			expect(runtime.lobbyRefused).toMatch(/^Lobby room limit reached: Server has had 4 lobby rooms/);
			return [await runtime.issueSession('member', 'http://localhost:5173', Date.now()), await runtime.issueSession('waiter', 'http://localhost:5173', Date.now())];
		});
		const unavailable = "Public Lobby is unavailable until an admin fixes the server's lobby setting; ask for an invite link";
		const open = async () => {
			const peer = await connect({ ip: 'l'.repeat(22), stub: object });
			const server = await peer.next();
			await peer.next();
			return { peer, server };
		};
		// Newcomers get the closed lobby's server frame, and are refused: guests and waiting accounts.
		const { peer: newcomer, server } = await open();
		try {
			expect(server.params.auth).not.toContain('guest');
			expect((await request(newcomer, 'guest', 'auth', { scheme: 'guest' })).error).toEqual({ code: -32601, message: unavailable });
			expect((await request(newcomer, 'waiter', 'auth', { scheme: 'token', token: waiterToken })).error).toEqual({ code: -32001, message: unavailable });
		} finally { newcomer.close(); }
		expect(errors).toHaveBeenCalledWith(expect.stringContaining('"event":"lobby_room_refused","room_id":"fifth"'));
		// Members sign in and see their rooms as ever.
		const { peer: member } = await open();
		try {
			expect((await request(member, 'member', 'auth', { scheme: 'token', token: memberToken })).result.you.user_id).toBe('member');
			expect((await request(member, 'list', 'room_list', { filter: 'joined' })).result.joined.map((room: { room_id: string }) => room.room_id)).toContain('general');
			// `/lobby` says it is unavailable, never open: what open or closed does waits for the setting's fix.
			const lobby = async (text: string) => {
				const { frame, skipped } = await exchange(member, `lobby-${crypto.randomUUID()}`, 'command', { room_id: 'general', body: { text } });
				expect(frame.result, JSON.stringify(frame)).toEqual({});
				return skipped.filter((sent) => sent.method === 'message' && sent.params.from.user_id === '~private').map((sent) => sent.params.body.text as string).join('\n');
			};
			const said = [await lobby('/lobby'), await lobby('/lobby close'), await lobby('/lobby close'), await lobby('/lobby'), await lobby('/lobby open')];
			for (const text of said) {
				expect(text).toMatch(/^The Public Lobby is \*\*unavailable\*\* until the server's lobby setting is fixed: nobody new comes in, waiting accounts included/);
				expect(text).toContain('Lobby room limit reached');
				expect(text).not.toMatch(/is( now| already)? \*\*(open|closed)\*\*[:.]|anyone may come in/);
			}
			expect(said.map((text) => /Once it is, the Public Lobby is \*\*(open|closed)\*\*/.exec(text)?.[1])).toEqual(['open', 'closed', 'closed', 'closed', 'open']);
		} finally { member.close(); }
		// A mirror of another server's room as the lobby is refused the same way; a lobby room it had is fine.
		await runInDurableObject(object, (instance) => {
			const runtime = instance as unknown as Runtime;
			runtime.store.messages.mutate({
				userId: '~room', ipKey: 'federation', method: 'room_set', now: Date.now(), system: true,
				params: { room_id: 'front' }, identity: { user_id: '~room' }, remote: { room: { server: 'wss://other.example/ws', room_id: 'theirs' } },
			});
			const mirror = "LOBBY_ROOM front is a mirror of another server's room; set another LOBBY_ROOM";
			expect(runtime.store.rooms.lobbyRefusal('front')).toEqual({ reason: 'mirror', message: mirror });
			restart(runtime, 'front');
			runtime.applyAccess();
			expect([runtime.lobbyRefused, runtime.lobbyReady, runtime.selfSignUp()]).toEqual([mirror, true, false]);
			restart(runtime, 'third');
			runtime.applyAccess();
			expect([runtime.lobbyRefused, runtime.lobbyReady, runtime.selfSignUp()]).toEqual([undefined, true, true]);
		});
	} finally { errors.mockRestore(); }
});
