import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { PUSH_POLICY } from '../src/budget';
import { WAKE_SCOPES } from '../src/domain';
import { LobbyRooms } from '../src/lobby-rooms';
import type { Store } from '../src/store';
import { sqliteOf } from '../src/store/open';
import { type TestClock, withStore } from './helpers/store';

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
		userId, name: userId, userHandle: `h-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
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
			params: { room_id: roomId, body: { text: `post ${n}` } }, identity: { user_id: userId, name: userId, tier: 'registered' },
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
			userId, name: userId, userHandle: `h-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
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

it('keeps every lobby room it had outside the created-room caps, up to four', async () => {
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
		expect(store.rooms.lobbyRefusal('fifth')).toMatch(/^Lobby room limit reached/);
		expect(store.rooms.lobbyRefusal('third')).toBeNull();
	});
});

it('refuses a former lobby shared with another server while the server was public, and fails to start with it', async () => {
	const object = env.DEMO.getByName(`lobby-shared-${crypto.randomUUID()}`);
	await runInDurableObject(object, (instance) => {
		const runtime = instance as unknown as { config: Record<string, unknown>; lobbyReady: boolean; store: Store; applyAccess(): void; assertLobbyRoom(): void };
		const { store } = runtime;
		store.lifecycle.setAccess({ lobby: new LobbyRooms('front'), waitingRefused: false });
		store.rooms.ensureLobby('front');
		// Public again, an admin shares it (ext:remote writes the links it has).
		store.lifecycle.setAccess(PUBLIC);
		store.messages.mutate({
			userId: '~room', ipKey: 'federation', method: 'room_set', now: Date.now(), system: true,
			params: { room_id: 'front' }, identity: { user_id: '~room' }, remote: { room: { links: ['wss://other.example/ws'] } },
		});
		expect(store.rooms.lobbyRefusal('front')).toMatch(/^LOBBY_ROOM front is shared with or mirrored from another server/);
		store.lifecycle.setAccess({ lobby: new LobbyRooms('front'), waitingRefused: false });
		expect(() => store.rooms.ensureLobby('front')).toThrow(/shared with or mirrored/);
		// The object neither starts nor serves with it: a configuration error.
		runtime.config = { ...runtime.config, access: 'lobby', lobbyRooms: new LobbyRooms('front') };
		runtime.lobbyReady = false;
		expect(() => runtime.assertLobbyRoom()).toThrow(expect.objectContaining({ name: 'ConfigError', message: expect.stringMatching(/shared with or mirrored/) }));
		expect(() => runtime.applyAccess()).toThrow(expect.objectContaining({ name: 'ConfigError' }));
		expect(runtime.lobbyReady).toBe(false);
		// Another lobby room is fine.
		runtime.config = { ...runtime.config, lobbyRooms: new LobbyRooms('lobby') };
		runtime.applyAccess();
		expect(runtime.lobbyReady).toBe(true);
	});
});
