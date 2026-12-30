import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDLE_CHANGES_PER_CONNECTION_MINUTE, PUSH_POLICY } from '../src/budget';
import { authorizeAdmin, type AdminCapability } from '../src/commands/capability';
import { pushPayload } from '../src/index';
import { MAX_MUTE_SECONDS, MAX_ROOM_MUTES_PER_USER, MUTE_FOREVER, WAKE_SCOPES } from '../src/domain';
import { type Store } from '../src/store';

const integer = (value: unknown) => Number(value);
import { connect as open, exchange, request, status, until, type Frame, type Peer } from './helpers/socket';
import { pushSubscriptionsOf, withStore, type StoredPushSubscription, type TestClock } from './helpers/store';
import { decryptPush, testBrowser, type TestBrowser } from './helpers/webpush';
import { sqliteOf } from "../src/store/open";
import { cleanName } from '../src/content/user';

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const connect = () => open({ ip: `203.0.113.${nextIp++}` });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
const POLICY = PUSH_POLICY!;

type Runtime = {
	store: Store;
	issueSession(userId: string, origin: string, now: number): Promise<string>;
	config: { activityEnabled: boolean; push?: unknown };
};

/** Registers a passkey user straight into the store. */
async function register(userId: string): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		(instance as unknown as Runtime).store.accounts.register({
			userId, name: cleanName(`Name of ${userId}`), userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
	});
}

/** A new connection signed in as a registered user (registered here unless `existing`). */
async function signedIn(userId: string, existing = false): Promise<Peer> {
	if (!existing) await register(userId);
	const token = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).issueSession(userId, 'http://localhost:5173', Date.now()));
	const peer = await connect();
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
	return peer;
}

/** A browser subscription for `push.example.net`, registered over `peer`. */
async function subscribe(peer: Peer, name: string, pushId?: string, wake?: unknown): Promise<{ url: string; browser: TestBrowser }> {
	const browser = await testBrowser();
	const url = `https://push.example.net/send/${name}-${crypto.randomUUID()}`;
	const reply = await request(peer, `subscribe-${name}`, 'push_register', { kind: 'webpush', url, subscription_keys: { p256dh: browser.p256dh, auth: browser.auth }, ...(pushId !== undefined ? { push_id: pushId } : {}), ...(wake !== undefined ? { triggers: wake } : {}) });
	expect(reply.result).toEqual({ state: 'on' });
	return { url, browser };
}

/** A fresh `id` for a `status` request whose reply the test reads, if at all, among other frames. */
const statusId = () => `status-${crypto.randomUUID()}`;

/** Sends a `status` request with `idle` (`idle: 0` for idle), applied once it replies `{}`. */
async function setIdle(peer: Peer, idle: boolean): Promise<void> {
	expect((await status(peer, { idle: idle ? 0 : false })).frame.result).toEqual({});
}

/** Each live connection's `idle`, for one user. */
function idleOf(userId: string): Promise<boolean[]> {
	return runInDurableObject(stub(), (_instance, state) => state.getWebSockets()
		.map((socket) => socket.deserializeAttachment() as { userId?: string; idle?: boolean; closing?: boolean })
		.filter((attachment) => attachment.userId === userId && !attachment.closing)
		.map((attachment) => attachment.idle === true));
}

function subscriptionsOf(userId: string): Promise<StoredPushSubscription[]> {
	return runInDurableObject(stub(), (_instance, state) => pushSubscriptionsOf(state, userId));
}

type Push = { url: string; headers: Headers; body: Uint8Array };

/** Captures every outbound fetch the object makes, answering with `status(url)`. */
function capturePushes(status: (url: string) => number = () => 201) {
	const pushes: Push[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input as RequestInfo, init as RequestInit);
		const url = request.url;
		pushes.push({ url, headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) });
		return new Response(null, { status: status(url) });
	});
	return pushes;
}

async function post(peer: Peer, id: string, params: Record<string, unknown>): Promise<Frame> {
	const reply = await request(peer, id, 'message', params);
	expect(reply.error).toBeUndefined();
	return reply;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('admin alerts', () => {
	it('posts the alert in general as the admin user, mentioning each admin, and pushes it to them at once', async () => {
		const bossId = unique('boss');
		const plainId = unique('plain');
		const boss = await signedIn(bossId);
		const plain = await signedIn(plainId);
		try {
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.accounts.setRole({ userId: bossId, role: 'admin', on: true }); });
			const bossPush = await subscribe(boss, 'boss', 'boss-push');
			const plainPush = await subscribe(plain, 'plain', 'plain-push');
			const pushes = capturePushes();
			// The boss is connected and attended: an alert pushes regardless.
			await stub().notifyAdmins('**Budget stop is on.**');
			const shown = await until(boss, (frame) => frame.method === 'message' && frame.params?.from?.user_id === 'admin');
			expect(shown.frame.params.room_id).toBe('general');
			expect(shown.frame.params.body.mentions).toContain(bossId);
			expect(shown.frame.params.body.text).toContain(`@${bossId}`);
			expect(shown.frame.params.body.text).toContain('**Budget stop is on.**');
			await vi.waitFor(() => expect(pushes.map((push) => push.url)).toContain(bossPush.url));
			expect(pushes.map((push) => push.url)).not.toContain(plainPush.url);
			const sent = pushes.find((push) => push.url === bossPush.url)!;
			const payload = JSON.parse((await decryptPush(sent.body, bossPush.browser)).plaintext);
			expect(payload).toMatchObject({ push_id: 'boss-push', message: { room_id: 'general', from: { user_id: 'admin' }, message_id: shown.frame.params.message_id } });
			// Pushed attended or not, an alert counts nothing as unread.
			expect(payload).not.toHaveProperty('unread');
			// A second alert within the room's coalescing window is pushed too.
			await stub().notifyAdmins('**Storage accounting closed.**');
			await vi.waitFor(() => expect(pushes.filter((push) => push.url === bossPush.url)).toHaveLength(2));
		} finally { boss.close(); plain.close(); }
	});
});

describe('push over the socket', () => {
	it('advertises webpush with the VAPID public key', async () => {
		const peer = await connect();
		try {
			const server = await peer.next();
			// Before sign-in, without `joined`: only admins and mods push for it. Each kind
			// carries its own triggers (§4.9.2).
			expect(server.params.push).toMatchObject({ webpush: { vapid_key: env.VAPID_PUBLIC_KEY, triggers: ['mentions', 'replies', 'private', 'unread'] } });
		} finally { peer.close(); }
	});

	it('lists trigger joined only to connections whose user may push for it, with a new server frame when that changes', async () => {
		const wakeOf = (frame: Frame) => frame.params.push.webpush.triggers;
		// A role change is an admin's: the capability `/role` would carry, its audit event dropped.
		const changeRole = (userId: string, on: boolean) => runInDurableObject(stub(), (instance) => {
			const cap = authorizeAdmin({ tier: 'registered', userId: 'admin', roles: ['admin'] }, 'role', { record() {} }, Date.now());
			(instance as unknown as { changeRole(cap: AdminCapability, userId: string, role: string, on?: boolean): unknown }).changeRole(cap, userId, 'mod', on);
		});
		const regularId = unique('wregular');
		const regular = await signedIn(regularId);
		const moderatorId = unique('wmod');
		await register(moderatorId);
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.accounts.setRole({ userId: moderatorId, role: 'mod', on: true }); });
		const token = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).issueSession(moderatorId, 'http://localhost:5173', Date.now()));
		const moderator = await connect();
		try {
			// A regular user's sign-in sends no new server frame.
			expect((await exchange(regular, 'me', 'me', {})).skipped.filter((frame) => frame.method === 'server')).toEqual([]);
			// A moderator's sign-in sends one with `joined`, right after the result.
			expect(wakeOf(await moderator.next())).toEqual(['mentions', 'replies', 'private', 'unread']);
			expect((await request(moderator, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(moderatorId);
			const signedInFrame = await until(moderator, (frame) => frame.method === 'server');
			expect(signedInFrame.skipped.filter((frame) => frame.id !== undefined)).toEqual([]);
			expect(wakeOf(signedInFrame.frame)).toEqual(['mentions', 'replies', 'private', 'joined', 'unread']);
			// A role change sends `you`, then the server frame with the triggers it now has.
			await changeRole(regularId, true);
			const granted = await until(regular, (frame) => frame.method === 'server');
			expect(granted.skipped.some((frame) => frame.method === 'user' && frame.params.you?.user_id === regularId)).toBe(true);
			expect(wakeOf(granted.frame)).toEqual(['mentions', 'replies', 'private', 'joined', 'unread']);
			await changeRole(regularId, false);
			expect(wakeOf((await until(regular, (frame) => frame.method === 'server')).frame)).toEqual(['mentions', 'replies', 'private', 'unread']);
			// `ext.permissions` carries no server-specific key for it.
			expect((await request(moderator, 'me-mod', 'me', {})).result.you.ext.permissions).not.toHaveProperty('push_joined');
		} finally { regular.close(); moderator.close(); }
	});

	it('takes registrations from registered users only, with a public https endpoint and valid keys', async () => {
		const guest = await connect();
		try {
			await guest.next();
			await request(guest, 'auth', 'auth', { scheme: 'guest' });
			const browser = await testBrowser();
			const denied = await request(guest, 'register', 'push_register', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: { p256dh: browser.p256dh, auth: browser.auth } });
			expect(denied.error.code).toBe(-32001);
			expect((await request(guest, 'unregister', 'push_unregister', { url: 'https://push.example.net/x' })).error.code).toBe(-32001);
		} finally { guest.close(); }

		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const offCurve = (() => {
			const bytes = Uint8Array.from(atob(browser.p256dh.replaceAll('-', '+').replaceAll('_', '/') + '='), (c) => c.charCodeAt(0));
			bytes[64] ^= 1;
			return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
		})();
		const cases: Array<[string, Record<string, unknown>]> = [
			['an unknown kind', { kind: 'relay', url: 'https://push.example.net/x', token: 't' }],
			['plain http', { kind: 'webpush', url: 'http://push.example.net/x', subscription_keys: keys }],
			['an IPv4 literal', { kind: 'webpush', url: 'https://10.0.0.1/x', subscription_keys: keys }],
			['an IPv4 spelled as a number', { kind: 'webpush', url: 'https://2130706433/x', subscription_keys: keys }],
			['an IPv6 literal', { kind: 'webpush', url: 'https://[::1]/x', subscription_keys: keys }],
			['localhost', { kind: 'webpush', url: 'https://push.localhost/x', subscription_keys: keys }],
			['a single-label host', { kind: 'webpush', url: 'https://metadata/x', subscription_keys: keys }],
			['an internal suffix', { kind: 'webpush', url: 'https://push.corp.internal/x', subscription_keys: keys }],
			['a port', { kind: 'webpush', url: 'https://push.example.net:8443/x', subscription_keys: keys }],
			['credentials', { kind: 'webpush', url: 'https://user:pw@push.example.net/x', subscription_keys: keys }],
			['a long url', { kind: 'webpush', url: `https://push.example.net/${'x'.repeat(1024)}`, subscription_keys: keys }],
			['no keys', { kind: 'webpush', url: 'https://push.example.net/x' }],
			['subscription_keys that are not an object', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: 'k' }],
			['a short subscription_keys.p256dh', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: { ...keys, p256dh: keys.p256dh.slice(0, 40) } }],
			['triggers that are not an array', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, triggers: 'mentions' }],
			['a p256dh off the curve', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: { ...keys, p256dh: offCurve } }],
			['a long auth', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: { ...keys, auth: `${keys.auth}AAAA` } }],
			['a non-base64url auth', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: { ...keys, auth: 'a+b/c'.repeat(4) } }],
			['a push service not in PUSH_HOSTS', { kind: 'webpush', url: 'https://push.other.example/x', subscription_keys: keys }],
			['a push_id past 64 characters', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, push_id: 'x'.repeat(65) }],
			['an empty push_id', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, push_id: '' }],
			['a push_id with other characters', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, push_id: 'é' }],
			['a push_id that is not a string', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, push_id: 7 }],
			['a triggers entry that is not a string', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, triggers: ['mentions', 2] }],
			['triggers past 16 entries', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, triggers: Array.from({ length: 17 }, (_, index) => `ext:s${index}`) }],
			['a triggers entry past 64 characters', { kind: 'webpush', url: 'https://push.example.net/x', subscription_keys: keys, triggers: ['x'.repeat(65)] }],
		];
		// Two bad requests per connection, below the repeated-violation close.
		for (let index = 0; index < cases.length; index += 2) {
			const peer = await signedIn(unique('vera'));
			try {
				for (const [label, params] of cases.slice(index, index + 2)) {
					const reply = await request(peer, `bad-${index}`, 'push_register', params);
					// Sizes are too_large and the server's count limit denied (§1.1); the rest invalid_params.
					const code = ['a long url', 'a triggers entry past 64 characters'].includes(label) ? -32003 : label === 'triggers past 16 entries' ? -32001 : -32602;
					expect(reply.error?.code, label).toBe(code);
					if (label.includes('PUSH_HOSTS')) expect(reply.error.message).toBe('push service not allowed here');
				}
			} finally { peer.close(); }
		}

		const userId = unique('rosa');
		const peer = await signedIn(userId);
		try {
			const pushId = `A-z_0${'9'.repeat(59)}`;
			const { url } = await subscribe(peer, 'rosa', pushId);
			// Without `wake`, a registration wakes for mentions and replies.
			expect((await subscriptionsOf(userId)).map((row) => [row.url, row.pushId, row.wake])).toEqual([[url, pushId, ['mentions', 'replies']]]);
			// Unknown scopes are ignored, and a changed wake is written at once.
			await request(peer, 'wake-scopes', 'push_register', { kind: 'webpush', url, push_id: pushId, subscription_keys: (await subscriptionsOf(userId)).map((row) => ({ p256dh: row.p256dh, auth: row.auth }))[0], triggers: ['replies', 'private', 'ext:x'] });
			expect((await subscriptionsOf(userId))[0].wake).toEqual(['replies', 'private']);
			// Unregistering removes it; an unknown url is already gone.
			expect((await request(peer, 'unregister', 'push_unregister', { url })).result).toEqual({});
			expect((await request(peer, 'unregister-again', 'push_unregister', { url })).result).toEqual({});
			// A url too long to have been registered is unknown too: it succeeds, reading nothing (§4.9).
			const long = `https://push.example.net/${'x'.repeat(600)}`;
			const removed = await runInDurableObject(stub(), (instance) => {
				const runtime = instance as unknown as Runtime;
				const spy = vi.spyOn(runtime.store.push!, 'remove');
				return { spy, restore: () => spy.mockRestore() };
			});
			try {
				expect((await request(peer, 'unregister-long', 'push_unregister', { url: long })).result).toEqual({});
				expect(removed.spy).not.toHaveBeenCalled();
			} finally { removed.restore(); }
			// A missing url is still invalid.
			expect((await request(peer, 'unregister-none', 'push_unregister', {})).error.code).toBe(-32602);
			expect(await subscriptionsOf(userId)).toEqual([]);
		} finally { peer.close(); }
	}, 20_000);

	it('registers with subscription_keys and triggers, pushes, and refuses triggers that select nothing', async () => {
		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const userId = unique('eleven');
		const peer = await signedIn(userId);
		const poster = await signedIn(unique('poster'));
		try {
			const url = `https://push.example.net/v11/${crypto.randomUUID()}`;
			expect((await request(peer, 'register', 'push_register', { kind: 'webpush', url, subscription_keys: keys, triggers: ['mentions', 'ext:x'] })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(userId)).map((row) => [row.url, row.wake])).toEqual([[url, ['mentions']]]);
			// None that this server supports for the user, `[]` included, is invalid_params (§4.9.2): `joined` is for admins and mods.
			for (const triggers of [[], ['joined']]) {
				const refused = await request(peer, 'register-none', 'push_register', { kind: 'webpush', url, subscription_keys: keys, triggers });
				expect(refused.error, JSON.stringify(triggers)).toMatchObject({ code: -32602, message: 'triggers does not select a trigger that this server supports for webpush' });
			}
			expect((await subscriptionsOf(userId)).map((row) => row.url)).toEqual([url]);
			const pushes = capturePushes();
			await setIdle(peer, true);
			await post(poster, 'mention', { room_id: 'general', body: { text: 'hi', mentions: [userId] } });
			await vi.waitFor(() => expect(pushes.filter((push) => push.url === url)).toHaveLength(1), { timeout: 5_000 });
			expect((await request(peer, 'unregister', 'push_unregister', { url })).result).toEqual({});
			expect(await subscriptionsOf(userId)).toEqual([]);
		} finally { peer.close(); poster.close(); }
	}, 20_000);

	it('tracks status idle per connection: only idle false ends it', async () => {
		const userId = unique('aldo');
		const peer = await signedIn(userId);
		const other = await signedIn(userId, true);
		try {
			expect(await idleOf(userId)).toEqual([false, false]);
			await setIdle(peer, true);
			expect((await idleOf(userId)).sort()).toEqual([false, true]);
			// `status` is a request (§4.5): sent without an `id`, it is a
			// notification this server does not define, so it is ignored (§1):
			// no reply, and nothing changes.
			peer.send({ method: 'status', params: { idle: false } });
			const ignored = await exchange(peer, 'sync-notification', 'me', {});
			expect(ignored.skipped).toEqual([]);
			expect((await idleOf(userId)).sort()).toEqual([false, true]);
			// Sent with an `id`, it is applied, then answered with `{}`.
			const answered = await exchange(peer, 'idle-request', 'status', { idle: false });
			expect(answered.frame).toEqual({ id: 'idle-request', result: {} });
			expect(answered.skipped).toEqual([]);
			expect(await idleOf(userId)).toEqual([false, false]);
			await setIdle(peer, true);
			// `room_id` scopes only `mute`: without one it is invalid_params, and
			// nothing in the request changes, `idle` included (§4.5).
			expect((await request(peer, 'scoped', 'status', { room_id: 'general', idle: false })).error.code).toBe(-32602);
			expect((await idleOf(userId)).sort()).toEqual([false, true]);
			// Neither a history page nor a message ends it (§4.5): only idle false.
			await request(peer, 'history', 'history', { room_id: 'general' });
			await post(peer, 'still-idle', { body: { text: 'posted while idle' } });
			expect((await idleOf(userId)).sort()).toEqual([false, true]);
			await setIdle(peer, false);
			expect(await idleOf(userId)).toEqual([false, false]);
			// A malformed idle is invalid_params and changes nothing; unknown
			// fields are ignored. Two violations leave the connection open.
			await setIdle(other, true);
			for (const params of [{ idle: 'false' }, { idle: null }]) {
				expect((await request(other, `bad-${JSON.stringify(params)}`, 'status', params)).error.code, JSON.stringify(params)).toBe(-32602);
				expect((await idleOf(userId)).sort(), JSON.stringify(params)).toEqual([false, true]);
			}
			expect((await request(other, 'unknown-fields', 'status', { other: 1, extra: 'x' })).result).toEqual({});
			expect((await idleOf(userId)).sort()).toEqual([false, true]);
			expect(other.closed()).toBeUndefined();
			// A `room_id` without `mute` is invalid_params whatever it names, and
			// changes nothing (§4.5); on a third connection, since each is a
			// policy violation.
			const third = await signedIn(userId, true);
			try {
				for (const params of [{ room_id: 'x'.repeat(65), idle: 0 }, { room_id: 7 }]) {
					expect((await request(third, `room-without-mute-${JSON.stringify(params)}`, 'status', params)).error.code, JSON.stringify(params)).toBe(-32602);
				}
				expect((await idleOf(userId)).sort()).toEqual([false, false, true]);
			} finally { third.close(); }
		} finally { peer.close(); other.close(); }
	});

	it('ignores status without push, and activity does not set or end idle', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId, carolId] = [unique('alice'), unique('bob'), unique('carol')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const carol = await signedIn(carolId);
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).config.activityEnabled = true; });
		try {
			await subscribe(bob, 'bob');
			const carolSub = await subscribe(carol, 'carol');
			// Activity is not status: Bob's typing leaves him attended.
			bob.send({ method: 'activity', params: { typing: 5 } });
			await request(bob, 'sync-activity', 'me', {});
			expect(await idleOf(bobId)).toEqual([false]);
			// Nor do typing or a read cursor end idle.
			await setIdle(carol, true);
			carol.send({ method: 'activity', params: { room_id: 'general', typing: 2 } });
			carol.send({ method: 'activity', params: { room_id: 'general', read_message_id: '1' } });
			expect(await idleOf(carolId)).toEqual([true]);
			await post(alice, 'mention', { body: { text: 'hi', mentions: [bobId, carolId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(carolSub.url);

			// Without push, status is an unknown method: unsupported, and nothing changes.
			const saved = await runInDurableObject(stub(), (instance) => {
				const runtime = instance as unknown as Runtime;
				const push = runtime.config.push;
				runtime.config = { ...runtime.config, push: undefined };
				return push;
			});
			try {
				expect((await status(bob, { idle: 0 })).frame.error.code).toBe(-32601);
				expect(await idleOf(bobId)).toEqual([false]);
			} finally {
				await runInDurableObject(stub(), (instance) => {
					const runtime = instance as unknown as Runtime;
					runtime.config = { ...runtime.config, push: saved };
				});
			}
		} finally {
			alice.close(); bob.close(); carol.close();
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).config.activityEnabled = false; });
		}
	});

	it('wakes mentioned users whose every connection is idle or gone, with the message in the push', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId, carolId, daveId] = [unique('alice'), unique('bob'), unique('carol'), unique('dave')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const carol = await signedIn(carolId);
		const dave = await signedIn(daveId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			const carolSub = await subscribe(carol, 'carol', 'carol-phone');
			const daveSub = await subscribe(dave, 'dave');
			// Alice's own subscription is never woken by her own mention.
			await subscribe(alice, 'alice');
			// Carol is idle; Bob is attended; Dave has gone.
			await setIdle(carol, true);
			dave.close();
			await vi.waitFor(async () => expect(await idleOf(daveId)).toEqual([]), { timeout: 5_000 });

			const long = 'é'.repeat(250);
			const first = await post(alice, 'first', { room_id: 'general', body: { text: long, format: 'markdown', mentions: [bobId, carolId, aliceId, daveId, 'guest_1'], embeds: [{ kind: 'link', url: 'https://example.com' }] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			expect(pushes.map((push) => push.url).sort()).toEqual([carolSub.url, daveSub.url].sort());
			const carolPush = pushes.find((push) => push.url === carolSub.url)!;
			expect(carolPush.headers.get('authorization')).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${env.VAPID_PUBLIC_KEY}$`));
			expect(carolPush.headers.get('content-encoding')).toBe('aes128gcm');
			expect(carolPush.headers.get('ttl')).toBe(String(POLICY.ttlSeconds));
			expect(carolPush.headers.get('urgency')).toBe('high');
			// The envelope: the registration's push_id, Carol's unread (her first
			// push since she was last back), and the message without log_id,
			// format or embeds, its text cut to 200 code points.
			const payload = JSON.parse((await decryptPush(carolPush.body, carolSub.browser)).plaintext);
			expect(payload).toEqual({
				push_id: 'carol-phone',
				unread: 1,
				message: {
					message_id: first.result.message_id, room_id: 'general', from: { user_id: aliceId, name: `Name of ${aliceId}` },
					body: { text: `${'é'.repeat(199)}…`, mentions: [bobId, carolId, aliceId, daveId, 'guest_1'] },
				},
			});
			// Dave registered without a push_id: his envelope has only his unread and the message.
			const davePush = pushes.find((push) => push.url === daveSub.url)!;
			const davePayload = JSON.parse((await decryptPush(davePush.body, daveSub.browser)).plaintext);
			expect(Object.keys(davePayload)).toEqual(['unread', 'message']);
			expect(davePayload.unread).toBe(1);
			expect(davePayload.message.message_id).toBe(first.result.message_id);

			// Edits, retries, and commands wake no one. Carol is attended again.
			pushes.length = 0;
			await post(alice, 'edit', { message_id: first.result.message_id, body: { text: 'edited', mentions: [carolId] } });
			await post(alice, 'first', { room_id: 'general', body: { text: long, format: 'markdown', mentions: [bobId, carolId, aliceId, daveId, 'guest_1'], embeds: [{ kind: 'link', url: 'https://example.com' }] } });
			await request(alice, 'command', 'command', { body: { text: '/help', mentions: [carolId] } });
			await setIdle(carol, false);
			// Bob goes idle: the next mention wakes him, not Carol.
			await setIdle(bob, true);
			await post(alice, 'second', { body: { text: 'ping', mentions: [carolId, bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(bobSub.url);
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.body).toEqual({ text: 'ping', mentions: [carolId, bobId] });
		} finally { alice.close(); bob.close(); carol.close(); dave.close(); }
	});

	it('falls back last to message_id, room_id and from.user_id, within 2048 bytes (B12)', () => {
		const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
		const message = {
			message_id: 'm'.repeat(64), log_id: '1', room_id: 'r'.repeat(64),
			from: { user_id: 'u'.repeat(64), name: 'n'.repeat(3_000) },
			body: { text: 'hello', mentions: ['a'] },
			reply_to: { message_id: 'x'.repeat(64) },
		};
		// Even `from` cut to its `user_id` and `name` does not fit: only what names the message is left.
		const minimal = pushPayload(message as never, 'p'.repeat(64));
		expect(bytes(minimal)).toBeLessThanOrEqual(2048);
		expect(JSON.parse(minimal)).toEqual({ push_id: 'p'.repeat(64), message: { message_id: message.message_id, room_id: message.room_id, from: { user_id: message.from.user_id } } });
		// A long reply id alone forces it too.
		const replying = pushPayload({ ...message, from: { user_id: 'u' }, reply_to: { message_id: 'x'.repeat(3_000) } } as never);
		expect(JSON.parse(replying)).toEqual({ message: { message_id: message.message_id, room_id: message.room_id, from: { user_id: 'u' } } });
		// Before that, the body goes first, keeping `from`'s name and the reply.
		const bodyless = pushPayload({ ...message, from: { user_id: 'u', name: 'n'.repeat(1_200) }, body: { text: '😀'.repeat(200) } } as never);
		expect(bytes(bodyless)).toBeLessThanOrEqual(2048);
		expect(JSON.parse(bodyless).message).toEqual({ message_id: message.message_id, room_id: message.room_id, from: { user_id: 'u', name: 'n'.repeat(1_200) }, reply_to: message.reply_to });
	});

	it('leaves out text that a mentioned user saved (ext:editors): `from` names the sender, not them', () => {
		const message = { message_id: '1', log_id: '2', room_id: 'general', from: { user_id: 'alice', name: 'Alice' }, body: { text: '- [x] soup', mentions: ['bob'] } };
		expect(JSON.parse(pushPayload({ ...message, ext: { editors: { 'body.text': 'mentioned' } } } as never)).message.body).toEqual({ text: '- [x] soup', mentions: ['bob'] });
		expect(JSON.parse(pushPayload({ ...message, ext: { editors: { 'body.text': 'mentioned', edited_by: 'bob' } } } as never)).message.body).toEqual({ mentions: ['bob'] });
	});

	it('keeps every payload within 2048 bytes, dropping mentions first', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			const bobSub = await subscribe(bob, 'bob', 'p'.repeat(64));
			await setIdle(bob, true);
			// Far more mentions than fit one payload (§4.9).
			const many = Array.from({ length: 60 }, (_, index) => `someone-${index}-${'x'.repeat(48)}`);
			await post(alice, 'crowd', { room_id: 'general', body: { text: '"quoted"\\'.repeat(40), mentions: [bobId, ...many] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			const plaintext = (await decryptPush(pushes[0].body, bobSub.browser)).plaintext;
			expect(new TextEncoder().encode(plaintext).byteLength).toBeLessThanOrEqual(2048);
			const payload = JSON.parse(plaintext);
			// The bound covers the whole envelope; the fallbacks apply inside `message`.
			expect(payload.push_id).toBe('p'.repeat(64));
			expect(Object.keys(payload)).toEqual(['push_id', 'unread', 'message']);
			expect(payload.message.body).not.toHaveProperty('mentions');
			expect(payload.message.body.text).toMatch(/^"quoted"/);
			expect(payload.message.from).toEqual({ user_id: aliceId, name: `Name of ${aliceId}` });
		} finally { alice.close(); bob.close(); }
	});

	it('counts the pushes since a user was last back as unread, zeroed by idle false, a read cursor, and a sign-in', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		let again: Peer | undefined;
		try {
			const bobSub = await subscribe(bob, 'bob', 'bob-phone');
			await setIdle(bob, true);
			// One room a push, so coalescing passes none over.
			const rooms: string[] = [];
			for (let index = 0; index < 5; index++) rooms.push((await request(alice, `room-${index}`, 'room_set', { parent_room_id: 'general', title: `Unread ${index}` })).result.room_id);
			const unreadOf = async (room: string, count: number) => {
				const first = await post(alice, `in-${room}`, { room_id: room, body: { text: 'ping', mentions: [bobId] } });
				await vi.waitFor(() => expect(pushes).toHaveLength(count), { timeout: 5_000 });
				const payload = JSON.parse((await decryptPush(pushes[count - 1].body, bobSub.browser)).plaintext);
				expect(payload.message.message_id).toBe(first.result.message_id);
				return payload.unread;
			};
			expect(await unreadOf(rooms[0], 1)).toBe(1);
			expect(await unreadOf(rooms[1], 2)).toBe(2);
			// Back, and gone again: counted from one.
			await setIdle(bob, false);
			await setIdle(bob, true);
			expect(await unreadOf(rooms[2], 3)).toBe(1);
			expect(await unreadOf(rooms[3], 4)).toBe(2);
			// A read cursor, from a connection still idle, zeroes it too (the idle repeat only waits for it).
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).config.activityEnabled = true; });
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: (await post(alice, 'plain', { body: { text: 'plain' } })).result.message_id } });
			await setIdle(bob, true);
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).config.activityEnabled = false; });
			expect(await unreadOf(rooms[4], 5)).toBe(1);
			// So does signing in, here on a connection that then goes.
			again = await signedIn(bobId, true);
			again.close();
			await vi.waitFor(async () => expect(await idleOf(bobId)).toEqual([true]), { timeout: 5_000 });
			expect(await unreadOf('general', 6)).toBe(1);
		} finally {
			alice.close(); bob.close(); again?.close();
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).config.activityEnabled = false; });
		}
	});

	it('zeroes unread on coming back only when a push counted it up, and with SQL only then', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const tab = await signedIn(bobId, true);
		try {
			await subscribe(bob, 'bob');
			const unreadRow = () => runInDurableObject(stub(), (_instance, state) =>
				state.storage.sql.exec("SELECT uploads_day FROM principal_limits WHERE scope = 'push_recipient' AND principal_key = ?", `user:${bobId}`).toArray()[0]?.uploads_day);
			const owed = () => runInDurableObject(stub(), (_instance, state) => state.getWebSockets()
				.map((socket) => socket.deserializeAttachment() as { userId?: string; unreadOwed?: boolean; closing?: boolean })
				.filter((attachment) => attachment.userId === bobId && !attachment.closing).map((attachment) => attachment.unreadOwed === true));
			/** Bob's connection `index` comes back (`idle: false`), counting the SQL statements it runs. */
			const comeBack = (index: number) => runInDurableObject(stub(), (instance, state) => {
				const runtime = instance as unknown as { handleStatus(socket: WebSocket, request: unknown): void };
				const socket = state.getWebSockets().filter((ws) => (ws.deserializeAttachment() as { userId?: string }).userId === bobId)[index];
				const sql = state.storage.sql as unknown as { exec: (...args: unknown[]) => unknown };
				const exec = sql.exec.bind(sql);
				let queries = 0;
				sql.exec = (...args: unknown[]) => { queries++; return exec(...args); };
				try { runtime.handleStatus(socket, { method: 'status', id: `back-${crypto.randomUUID()}`, params: { idle: false }, full: false }); } finally { sql.exec = exec; }
				return queries;
			});
			await setIdle(bob, true);
			await setIdle(tab, true);
			// Never pushed: coming back reads and writes nothing.
			expect(await comeBack(0)).toBe(0);
			// Both idle again, whichever came back.
			for (const peer of [bob, tab]) await setIdle(peer, true);
			await post(alice, 'mention', { body: { text: 'ping', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			// Owed on both of Bob's connections; coming back on either zeroes it, for all of them.
			expect(await owed()).toEqual([true, true]);
			expect(await unreadRow()).toBe(1);
			expect(await comeBack(1)).toBeGreaterThan(0);
			expect(await unreadRow()).toBe(0);
			expect(await owed()).toEqual([false, false]);
			// Back again, with nothing pushed since: no SQL.
			expect(await comeBack(0)).toBe(0);
		} finally { alice.close(); bob.close(); tab.close(); }
	});

	it('zeroes an owed unread on any frame from a connection that is not idle, such as a stale one resuming', async () => {
		const [bobId] = [unique('bob')];
		const bob = await signedIn(bobId);
		try {
			// As a push to a stale connection leaves it: a count, and the connection owing its zeroing.
			await runInDurableObject(stub(), (_instance, state) => {
				state.storage.sql.exec("INSERT OR REPLACE INTO principal_limits (scope, principal_key, level, level_ms, day, posts_day, registrations_day, uploads_day, updated_ms) VALUES ('push_recipient', ?, 0, 0, ?, 1, 0, 3, ?)",
					`user:${bobId}`, new Date().toISOString().slice(0, 10), Date.now());
				for (const socket of state.getWebSockets()) {
					const attachment = socket.deserializeAttachment() as { userId?: string; unreadOwed?: boolean };
					if (attachment.userId === bobId) socket.serializeAttachment({ ...attachment, unreadOwed: true });
				}
			});
			// Any request the handler sees will do: here a ping with spacing the runtime does not answer itself.
			bob.socket.send('{ "method": "ping" }');
			await until(bob, (frame) => frame.method === 'pong');
			const after = await runInDurableObject(stub(), (_instance, state) => ({
				unread: state.storage.sql.exec("SELECT uploads_day FROM principal_limits WHERE scope = 'push_recipient' AND principal_key = ?", `user:${bobId}`).one().uploads_day,
				owed: state.getWebSockets().map((socket) => socket.deserializeAttachment() as { userId?: string; unreadOwed?: boolean }).filter((attachment) => attachment.userId === bobId).map((attachment) => attachment.unreadOwed === true),
			}));
			expect(after).toEqual({ unread: 0, owed: [false] });
		} finally { bob.close(); }
	});

	it('forgets a subscription its push service says is gone', async () => {
		const pushes = capturePushes((url) => url.includes('/gone-') ? 410 : 201);
		const [aliceId, erinId] = [unique('alice'), unique('erin')];
		const alice = await signedIn(aliceId);
		const erin = await signedIn(erinId);
		let kept: string;
		try {
			const gone = await subscribe(erin, 'gone');
			kept = (await subscribe(erin, 'kept')).url;
			expect(await subscriptionsOf(erinId)).toHaveLength(2);
			expect(gone.url).toContain('/gone-');
		} finally { erin.close(); }
		await vi.waitFor(async () => expect(await idleOf(erinId)).toEqual([]), { timeout: 5_000 });
		try {
			await post(alice, 'mention', { body: { text: 'hi', mentions: [erinId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			await vi.waitFor(async () => expect((await subscriptionsOf(erinId)).map((row) => row.url)).toEqual([kept]), { timeout: 5_000 });
		} finally { alice.close(); }
	});

	it('marks a registration failing, with why, when its push fails, keeps it when registered again, and makes it on once a push succeeds', async () => {
		let status = 503;
		const pushes = capturePushes(() => status);
		const [aliceId, erinId] = [unique('alice'), unique('erin')];
		const alice = await signedIn(aliceId);
		const erin = await signedIn(erinId);
		// A second room, so the second push is not coalesced with the first.
		const threadRoom = (await request(alice, 'thread-room', 'room_set', { parent_room_id: 'general', title: 'Failing pushes' })).result.room_id as string;
		let subscription: { url: string; browser: TestBrowser };
		try {
			subscription = await subscribe(erin, 'failing');
		} finally { erin.close(); }
		const registerAgain = async (id: string) => {
			const peer = await signedIn(erinId, true);
			try {
				const { browser, url } = subscription;
				return (await request(peer, id, 'push_register', { kind: 'webpush', url, subscription_keys: { p256dh: browser.p256dh, auth: browser.auth } })).result;
			} finally { peer.close(); }
		};
		try {
			await vi.waitFor(async () => expect(await idleOf(erinId)).toEqual([]), { timeout: 5_000 });
			await post(alice, 'first', { body: { text: 'hi', mentions: [erinId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			const failure = () => runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ failure: string }>(
				'SELECT failure FROM push_subscriptions WHERE user_id = ?', erinId).one().failure);
			await vi.waitFor(async () => expect(await failure()).not.toBe(''), { timeout: 5_000 });
			expect(await registerAgain('again')).toEqual({ state: 'failing', reason: 'delivery: HTTP 503 from the push service' });
			// Pushes still go to a failing registration (§4.9.1: failing alone stops nothing); this one succeeds.
			status = 201;
			await vi.waitFor(async () => expect(await idleOf(erinId)).toEqual([]), { timeout: 5_000 });
			await post(alice, 'second', { room_id: threadRoom, body: { text: 'again', mentions: [erinId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			await vi.waitFor(async () => expect(await failure()).toBe(''), { timeout: 5_000 });
			expect(await registerAgain('recovered')).toEqual({ state: 'on' });
		} finally { alice.close(); }
	});

	it('wakes at most wakesPerMessage users for one message', async () => {
		const pushes = capturePushes();
		const aliceId = unique('alice');
		const alice = await signedIn(aliceId);
		const mentioned = Array.from({ length: POLICY.wakesPerMessage + 2 }, (_, index) => unique(`m${index}`));
		await runInDurableObject(stub(), async (instance) => {
			const { store } = instance as unknown as Runtime;
			for (const userId of mentioned) {
				store.accounts.register({
					userId, name: cleanName(userId), userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
					credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
				});
				const browser = await testBrowser();
				store.push!.register({ userId, url: `https://push.example.net/send/${userId}`, p256dh: browser.p256dh, auth: browser.auth });
			}
		});
		try {
			// Ten mentions with no registration first: they take no wake slots.
			const unsubscribed = Array.from({ length: 10 }, (_, index) => unique(`none${index}`));
			await post(alice, 'many', { body: { text: 'everyone', mentions: [...unsubscribed, ...mentioned] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(POLICY.wakesPerMessage), { timeout: 5_000 });
			// In mention order: the last two are left out.
			expect(pushes.map((push) => push.url).sort()).toEqual(mentioned.slice(0, POLICY.wakesPerMessage).map((userId) => `https://push.example.net/send/${userId}`).sort());
		} finally { alice.close(); }
	});
});

describe('triggers', () => {
	/** A message by `userId` in general, straight into the store; its message_id. */
	async function authored(userId: string, text: string): Promise<string> {
		return runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.messages.mutate({
			userId, ipKey: `ip-${userId}`, method: 'message', now: Date.now(), identity: { user_id: userId }, params: { body: { text } },
		}).result.message_id as string);
	}

	/** A registered user with one registration and no connection; their subscription url. */
	async function gone(name: string, wake?: unknown): Promise<string> {
		const userId = unique(name);
		const peer = await signedIn(userId);
		const { url } = await subscribe(peer, userId, undefined, wake);
		peer.close();
		await vi.waitFor(async () => expect(await idleOf(userId)).toEqual([]), { timeout: 5_000 });
		return url;
	}
	const userOf = (url: string) => url.slice('https://push.example.net/send/'.length).replace(/-[0-9a-f-]{36}$/, '');

	it('wakes each user only on registrations whose wake includes why they qualify', async () => {
		const pushes = capturePushes();
		const urls = {
			mentionsOnlyMentioned: await gone('mm', ['mentions']),
			mentionsOnlyRepliedTo: await gone('mr', ['mentions']),
			repliesOnlyRepliedTo: await gone('rr', ['replies']),
			repliesOnlyMentioned: await gone('rm', ['replies']),
			// A wake that selects no supported scope is refused (§4.9.2); this one wakes only for private rooms.
			nothing: await gone('none', ['private']),
			both: await gone('both'),
			attended: '',
			control: await gone('ctrl'),
		};
		const attendedId = unique('here');
		const here = await signedIn(attendedId);
		urls.attended = (await subscribe(here, attendedId)).url;
		const senderId = unique('sender');
		const sender = await signedIn(senderId);
		try {
			const user = (key: keyof typeof urls) => userOf(urls[key]);
			const reply = async (id: string, key: keyof typeof urls, mentions: string[] = []) => post(sender, id, {
				body: { text: `re ${id}`, ...(mentions.length ? { mentions } : {}) }, reply_to: { message_id: await authored(user(key), `by ${key}`) },
			});
			await post(sender, 'm1', { body: { text: 'hi', mentions: [user('mentionsOnlyMentioned'), user('repliesOnlyMentioned')] } });
			await reply('r1', 'mentionsOnlyRepliedTo');
			await reply('r2', 'repliesOnlyRepliedTo');
			await reply('r3', 'nothing', [user('nothing')]);
			// Mentioned and replied to in one message: pushed once.
			await reply('r4', 'both', [user('both')]);
			// An attended author is not woken by a reply.
			await reply('r5', 'attended');
			await vi.waitFor(() => expect(pushes.map((push) => push.url).sort()).toEqual([urls.mentionsOnlyMentioned, urls.repliesOnlyRepliedTo, urls.both].sort()), { timeout: 5_000 });
			// Replying to one's own message wakes no one: the sender is never a candidate.
			await runInDurableObject(stub(), async (instance) => {
				const runtime = instance as unknown as { wakeFor(message: unknown): void };
				const own = await authored(user('control'), 'mine');
				runtime.wakeFor({ message_id: '1', room_id: 'general', from: { user_id: user('control') }, reply_to: { message_id: own }, body: { text: 'me again', mentions: [user('control')] } });
			});
			await post(sender, 'control', { body: { text: 'control' }, reply_to: { message_id: await authored(user('control'), 'control') } });
			await vi.waitFor(() => expect(pushes).toHaveLength(4), { timeout: 5_000 });
			expect(pushes[3].url).toBe(urls.control);
			expect(pushes.filter((push) => push.url === urls.control)).toHaveLength(1);
		} finally { sender.close(); here.close(); }
	});

	it('wakes a private room\'s members for a mention there, on mentions alone, and never someone outside it', async () => {
		const pushes = capturePushes();
		const urls = {
			mentioned: await gone('dmm', ['mentions']),
			unmentioned: await gone('dmu', ['mentions']),
			privateOnly: await gone('dmp', ['private']),
			outsider: await gone('dmo', ['mentions']),
		};
		const senderId = unique('sender');
		const sender = await signedIn(senderId);
		try {
			const roomId = (await request(sender, 'dm', 'room_set', { private: true })).result.room_id as string;
			for (const key of ['mentioned', 'unmentioned', 'privateOnly'] as const) {
				expect((await request(sender, `add-${key}`, 'room_join', { room_id: roomId, user_id: userOf(urls[key]) })).result).toEqual({});
			}
			await post(sender, 'dm-mention', { room_id: roomId, body: { text: 'look', mentions: [userOf(urls.mentioned), userOf(urls.outsider)] } });
			await vi.waitFor(() => expect(pushes.map((push) => push.url).sort()).toEqual([urls.mentioned, urls.privateOnly].sort()), { timeout: 5_000 });
		} finally { sender.close(); }
	});

	it('leaves remote users out of a private room\'s candidates, so they never take its own members\' places', async () => {
		const pushes = capturePushes();
		const local = await gone('zlocal', ['private']);
		const senderId = unique('sender');
		const sender = await signedIn(senderId);
		try {
			const roomId = (await request(sender, 'dm-remote', 'room_set', { private: true })).result.room_id as string;
			expect((await request(sender, 'add-local', 'room_join', { room_id: roomId, user_id: userOf(local) })).result).toEqual({});
			// Many more remote users than the candidates, each sorting before the local member (extension `ext:remote`).
			const remote = await runInDurableObject(stub(), (instance) => {
				const store = (instance as unknown as Runtime).store;
				const ids: string[] = [];
				for (let n = 0; n < 300; n += 1) {
					const made = store.remote!.ensureUser({ server: 'wss://push-peer.example/ws', remoteId: `a${n}`, name: cleanName(`a${n}`), now: Date.now(), ipKey: 'ip-peer', candidates: [`a${n}@push-peer.example`] });
					store.rooms.changeMembership({ userId: made.user.userId, ipKey: 'ip-peer', roomId, join: true, now: Date.now(), system: true });
					ids.push(made.user.userId);
				}
				return ids;
			});
			expect(remote.every((id) => id < userOf(local))).toBe(true);
			// The candidates are read from the local members' partial index, past every remote one.
			const plan = await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ detail: string }>(
				"EXPLAIN QUERY PLAN SELECT user_id FROM memberships WHERE room_id = ? AND instr(user_id, '@') = 0 ORDER BY user_id LIMIT ?", roomId, 32,
			).toArray().map((row) => row.detail));
			expect(plan).toEqual(['SEARCH memberships USING COVERING INDEX memberships_local_idx (room_id=?)']);
			expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.rooms.localMemberIds(roomId, 32))).toEqual([senderId, userOf(local)].sort());
			await post(sender, 'dm-remote-post', { room_id: roomId, body: { text: 'for the room' } });
			await vi.waitFor(() => expect(pushes.map((push) => push.url)).toEqual([local]), { timeout: 5_000 });
		} finally { sender.close(); }
	});

	it('reads a room\'s local members the slow way in an object made before their index, until its first cleanup makes it', async () => {
		await withStore('local-members-index', { remote: true }, (store, clock, state) => {
			const sql = state.storage.sql;
			const indexed = () => sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'memberships_local_idx'").toArray().length > 0;
			expect(indexed()).toBe(true);
			sql.exec('DROP INDEX memberships_local_idx');
			const again = sqliteOf(store);
			(again as unknown as { localMembersIndexReady?: boolean }).localMembersIndexReady = undefined;
			sql.exec("INSERT INTO memberships (room_id, user_id) VALUES ('general', 'a@peer.example'), ('general', 'zed')");
			// Until then the room's first members, less the remote ones.
			expect(store.rooms.localMemberIds('general', 32, clock.value)).toEqual(['zed']);
			expect(store.rooms.localMemberIds('general', 1, clock.value)).toEqual([]);
			store.lifecycle.runCleanup(clock.value);
			expect(indexed()).toBe(true);
			expect(store.rooms.localMemberIds('general', 1, clock.value)).toEqual(['zed']);
		});
	});

	it('makes the remote users\' indexes with their tables when there are none, else on the first cleanup, charged to maintenance', async () => {
		await withStore('remote-users-indexes', { remote: true }, (store, clock, state) => {
			const sql = state.storage.sql;
			const indexes = () => sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('remote_users_via_idx', 'remote_users_folded_idx') ORDER BY name").toArray().map((row) => row.name);
			store.remote!.ensureUser({ server: 'wss://idx-peer.example/ws', remoteId: 'a', name: cleanName('a'), now: clock.value, ipKey: 'ip', candidates: ['a@idx-peer.example'] });
			expect(indexes()).toEqual(['remote_users_folded_idx', 'remote_users_via_idx']);
			// An object from before them, with remote users: the next instance leaves them to cleanup.
			sql.exec('DROP INDEX remote_users_via_idx');
			sql.exec('DROP INDEX remote_users_folded_idx');
			const again = sqliteOf(store) as unknown as { remote: { indexesReady: boolean; tablesReady: boolean } };
			again.remote.indexesReady = false;
			again.remote.tablesReady = false;
			expect(store.remote!.user('wss://idx-peer.example/ws', 'a')?.userId).toBe('a@idx-peer.example');
			expect(indexes()).toEqual([]);
			store.lifecycle.runCleanup(clock.value);
			expect(indexes()).toEqual(['remote_users_folded_idx', 'remote_users_via_idx']);
			expect(again.remote.indexesReady).toBe(true);
		});
	});

	it('wakes a moderator who kept joined for every message in a room they joined, at normal urgency, and nobody else for it', async () => {
		const pushes = capturePushes();
		const moderatorId = unique('jmod');
		await register(moderatorId);
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.accounts.setRole({ userId: moderatorId, role: 'mod', on: true }); });
		const moderator = await signedIn(moderatorId, true);
		const moderatorSub = await subscribe(moderator, moderatorId, undefined, ['joined', 'mentions']);
		const moderatorUrl = moderatorSub.url;
		moderator.close();
		await vi.waitFor(async () => expect(await idleOf(moderatorId)).toEqual([]), { timeout: 5_000 });
		expect((await subscriptionsOf(moderatorId)).map((row) => row.wake)).toEqual([['mentions', 'joined']]);
		// Anyone else's `joined` is dropped as it is registered.
		const regular = await gone('jreg', ['joined', 'private']);
		expect((await subscriptionsOf(userOf(regular))).map((row) => row.wake)).toEqual([['private']]);
		const senderId = unique('sender');
		const sender = await signedIn(senderId);
		try {
			await post(sender, 'joined-plain', { body: { text: 'nothing for anyone in particular' } });
			await vi.waitFor(() => expect(pushes.map((push) => push.url)).toEqual([moderatorUrl]), { timeout: 5_000 });
			expect(pushes[0].headers.get('Urgency')).toBe('normal');
			// A push for `joined` alone counts nothing as unread, and carries no count.
			expect(JSON.parse((await decryptPush(pushes[0].body, moderatorSub.browser)).plaintext)).not.toHaveProperty('unread');
			// A mention is `high`, in another room so coalescing does not pass it over.
			const thread = (await request(sender, 'joined-thread', 'room_set', { parent_room_id: 'general', title: 'Joined thread' })).result.room_id as string;
			await post(sender, 'joined-mention', { room_id: thread, body: { text: 'look', mentions: [moderatorId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			expect(pushes[1].url).toBe(moderatorUrl);
			expect(pushes[1].headers.get('Urgency')).toBe('high');
			expect(JSON.parse((await decryptPush(pushes[1].body, moderatorSub.browser)).plaintext).unread).toBe(1);
		} finally {
			sender.close();
			// Every other test here posts in general: this moderator must wake for none of it.
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.push!.clearSubscriptions(moderatorId); });
		}
	});
});

describe('status mute', () => {
	/** Frames this peer receives until a reply to a `me` request, so earlier notifications are all in. */
	async function drainTo(peer: Peer, id: string): Promise<Frame[]> {
		return (await exchange(peer, id, 'me', {})).skipped;
	}
	/** The mutes the server sent: `status` notifications' params. */
	const mutesOf = (frames: Frame[]) => frames.filter((frame) => frame.method === 'status').map((frame) => frame.params);

	it('mutes a user\'s pushes for seconds or until changed, sending each change to all their connections', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const bobToo = await signedIn(bobId, true);
		try {
			const bobSub = await subscribe(bob, 'bob');
			await setIdle(bob, true);
			await setIdle(bobToo, true);
			bob.send({ id: statusId(), method: 'status', params: { mute: 3600 } });
			// Every connection of Bob's hears it as `status`, the one that set it included; never anyone else.
			for (const [peer, id] of [[bobToo, 'sync-too'], [bob, 'sync-bob']] as const) {
				const echoed = mutesOf(await drainTo(peer, id));
				expect(echoed).toHaveLength(1);
				expect(Object.keys(echoed[0])).toEqual(['mute']);
				expect(echoed[0].mute).toBeGreaterThan(3590);
				expect(echoed[0].mute).toBeLessThanOrEqual(3600);
			}
			expect(mutesOf(await drainTo(alice, 'sync-alice'))).toEqual([]);
			// The mute is never in a user object, `you` included.
			expect((await request(bob, 'me', 'me', {})).result.you).not.toHaveProperty('mute');
			// Muted: no push, and no wake slot taken.
			await post(alice, 'muted', { body: { text: 'hi', mentions: [bobId] } });
			// `true` mutes until changed.
			bob.send({ id: statusId(), method: 'status', params: { mute: true } });
			expect(mutesOf(await drainTo(bobToo, 'sync-true'))).toEqual([{ mute: true }]);
			expect(mutesOf(await drainTo(bob, 'sync-true-bob'))).toEqual([{ mute: true }]);
			await post(alice, 'muted-forever', { body: { text: 'hi', mentions: [bobId] } });
			// `false` ends it, sent as `mute: false` to every connection.
			bobToo.send({ id: statusId(), method: 'status', params: { mute: false } });
			expect(mutesOf(await drainTo(bob, 'sync-zero'))).toEqual([{ mute: false }]);
			expect(mutesOf(await drainTo(bobToo, 'sync-zero-too'))).toEqual([{ mute: false }]);
			await setIdle(bob, true);
			await post(alice, 'unmuted', { body: { text: 'welcome back', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(bobSub.url);
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.body.text).toBe('welcome back');
			// Ending a mute that is not set changes nothing, and sends nothing.
			bob.send({ id: statusId(), method: 'status', params: { mute: false } });
			expect(mutesOf(await drainTo(bobToo, 'sync-again'))).toEqual([]);
			expect(mutesOf(await drainTo(bob, 'sync-again-bob'))).toEqual([]);
			// Cut to a year: every connection learns the mute it got.
			bob.send({ id: statusId(), method: 'status', params: { mute: 10 * MAX_MUTE_SECONDS } });
			const capped = mutesOf(await drainTo(bobToo, 'sync-cap'));
			expect(capped[0].mute).toBeLessThanOrEqual(MAX_MUTE_SECONDS);
			expect(capped[0].mute).toBeGreaterThan(MAX_MUTE_SECONDS - 10);
		} finally { alice.close(); bob.close(); bobToo.close(); }
	});

	it('denies status before sign-in, changing nothing, and sends the mutes in effect after each auth', async () => {
		const userId = unique('early');
		const first = await signedIn(userId);
		const token = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).issueSession(userId, 'http://localhost:5173', Date.now()));
		const peer = await connect();
		try {
			await peer.next();
			// Clients don't send status before sign-in (§3.2, §4.5): denied, and nothing is kept.
			const early = await status(peer, { idle: 0, mute: true });
			expect(early.frame.error.code).toBe(-32001);
			expect(mutesOf(early.skipped)).toEqual([]);
			expect((await status(peer, { room_id: 'general', mute: 120 })).frame.error.code).toBe(-32001);
			// Without an id it is ignored, before sign-in too.
			peer.send({ method: 'status', params: { mute: true } });
			const { frame: auth, skipped: before } = await exchange(peer, 'auth', 'auth', { scheme: 'token', token });
			expect(auth.result.you).not.toHaveProperty('mute');
			expect(before.filter((frame) => frame.method === 'status' || frame.error)).toEqual([]);
			// No mutes in effect, and the connection starts attended.
			expect(mutesOf(await drainTo(peer, 'sync-peer'))).toEqual([]);
			expect(await idleOf(userId)).toEqual([false, false]);
			expect(mutesOf(await drainTo(first, 'sync-first'))).toEqual([]);
			// Signed in, the same requests apply: each change goes to every connection, then `{}`.
			const set = await status(peer, { mute: true });
			expect(set.frame.result).toEqual({});
			expect(mutesOf(set.skipped)).toEqual([{ mute: true }]);
			expect((await status(peer, { room_id: 'general', mute: 120 })).frame.result).toEqual({});
			expect(mutesOf(await drainTo(first, 'sync-first-again'))).toEqual([{ mute: true }, { room_id: 'general', mute: expect.any(Number) }]);
			// A later sign-in is told the mutes in effect, after its result; a scope not sent is unmuted.
			const third = await signedIn(userId, true);
			try {
				const told = mutesOf(await drainTo(third, 'sync-third'));
				expect(told).toEqual([{ mute: true }, { room_id: 'general', mute: expect.any(Number) }]);
				expect(told[1].mute).toBeGreaterThan(115);
				expect(told[1].mute).toBeLessThanOrEqual(120);
				// Nothing kept from earlier connections: the new one starts attended.
				expect(await idleOf(userId)).toEqual([false, false, false]);
			} finally { third.close(); }
			// Unmuted, a sign-in is sent none.
			expect((await status(first, { mute: false })).frame.result).toEqual({});
			expect((await status(first, { room_id: 'general', mute: false })).frame.result).toEqual({});
			const fourth = await signedIn(userId, true);
			try {
				expect(mutesOf(await drainTo(fourth, 'sync-fourth'))).toEqual([]);
			} finally { fourth.close(); }
		} finally { first.close(); peer.close(); }
	});

	it('tells every connection when a mute runs out, the unscoped one with no SQL', async () => {
		const realNow = Date.now.bind(Date);
		let offset = 0;
		vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
		const userId = unique('timed');
		const peer = await signedIn(userId);
		const other = await signedIn(userId, true);
		const flush = () => runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as Runtime & { flushPresence(): void; store: Store };
			const before = sqliteOf(runtime.store).storageAccounting();
			runtime.flushPresence();
			const after = sqliteOf(runtime.store).storageAccounting();
			return { reads: after.reads - before.reads, writes: after.writes - before.writes };
		});
		try {
			peer.send({ id: statusId(), method: 'status', params: { mute: 30 } });
			peer.send({ id: statusId(), method: 'status', params: { room_id: 'general', mute: 45 } });
			await drainTo(peer, 'sync-set');
			await drainTo(other, 'sync-set-other');
			// A mute that runs out within the minute asks for the alarm.
			expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { deadlines: { presence: { at?: number } } }).deadlines.presence.at! - Date.now())).toBeLessThanOrEqual(45_100);
			offset += 31_000;
			// The unscoped mute ran out: told from attachments, no SQL.
			expect(await flush()).toEqual({ reads: 0, writes: 0 });
			expect(mutesOf(await drainTo(peer, 'sync-unscoped'))).toEqual([{ mute: false }]);
			expect(mutesOf(await drainTo(other, 'sync-unscoped-other'))).toEqual([{ mute: false }]);
			// Nothing else ran out: a sweep now reads nothing and tells nothing.
			expect(await flush()).toEqual({ reads: 0, writes: 0 });
			expect(mutesOf(await drainTo(peer, 'sync-nothing'))).toEqual([]);
			offset += 15_000;
			// The room mute ran out: read, deleted, and told once.
			const expiry = await flush();
			expect(expiry.reads).toBeGreaterThan(0);
			expect(mutesOf(await drainTo(peer, 'sync-room'))).toEqual([{ room_id: 'general', mute: false }]);
			expect(mutesOf(await drainTo(other, 'sync-room-other'))).toEqual([{ room_id: 'general', mute: false }]);
			expect(await flush()).toEqual({ reads: 0, writes: 0 });
			const rows = await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec('SELECT * FROM room_mutes WHERE user_id = ?', userId).toArray());
			expect(rows).toEqual([]);
			expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.ops.accountingStatus().unsafe)).toBe(false);
		} finally { peer.close(); other.close(); }
	});

	it('silences a room and its threads but for mentions, which still wake, and nothing else', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		/** The texts of the pushes so far, in any order. */
		const texts = async () => (await Promise.all(pushes.map(async (push) => JSON.parse((await decryptPush(push.body, bobSub.browser)).plaintext).message.body.text as string))).sort();
		let bobSub!: Awaited<ReturnType<typeof subscribe>>;
		try {
			bobSub = await subscribe(bob, 'bob');
			const thread = (await request(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Muted thread' })).result.room_id;
			const other = (await request(alice, 'other', 'room_set', { parent_room_id: 'general', title: 'Other thread' })).result.room_id;
			const bobsMessage = await post(bob, 'bobs', { room_id: thread, body: { text: 'reply to me' } });
			await setIdle(bob, true);
			// The thread is muted: a reply there wakes no one, a mention still does. The reply goes first, so
			// the mention's push isn't coalesced away by one for the reply.
			bob.send({ id: statusId(), method: 'status', params: { room_id: thread, mute: true } });
			expect(mutesOf(await drainTo(bob, 'sync-thread'))).toEqual([{ room_id: thread, mute: true }]);
			await post(alice, 'reply-thread', { room_id: thread, reply_to: { message_id: bobsMessage.result.message_id }, body: { text: 'answer' } });
			await post(alice, 'mention-thread', { room_id: thread, body: { text: 'hi', mentions: [bobId] } });
			// Another thread is not muted.
			await post(alice, 'mention-other', { room_id: other, body: { text: 'over here', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			expect(await texts()).toEqual(['hi', 'over here']);
			// Muting the parent silences replies in its threads too, but not mentions there or in the parent.
			pushes.length = 0;
			bob.send({ id: statusId(), method: 'status', params: { room_id: thread, mute: false } });
			bob.send({ id: statusId(), method: 'status', params: { room_id: 'general', mute: 600 } });
			await drainTo(bob, 'sync-general');
			const third = (await request(alice, 'third', 'room_set', { parent_room_id: 'general', title: 'Third thread' })).result.room_id;
			const bobsThird = await post(bob, 'bobs-third', { room_id: third, body: { text: 'reply here' } });
			await setIdle(bob, true);
			await post(alice, 'reply-third', { room_id: third, reply_to: { message_id: bobsThird.result.message_id }, body: { text: 'silenced' } });
			await post(alice, 'mention-third', { room_id: third, body: { text: 'in a thread', mentions: [bobId] } });
			await post(alice, 'mention-general', { room_id: 'general', body: { text: 'in general', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			expect(await texts()).toEqual(['in a thread', 'in general']);
			// A room that does not exist cannot be muted: invalid_params, and nothing is sent.
			const unknown = await status(bob, { room_id: 'no-such-room', mute: true });
			expect(unknown.frame.error.code).toBe(-32602);
			expect(mutesOf(unknown.skipped)).toEqual([]);
			pushes.length = 0;
			bob.send({ id: statusId(), method: 'status', params: { room_id: 'general', mute: false } });
			await drainTo(bob, 'sync-unmuted');
			const fourth = (await request(alice, 'fourth', 'room_set', { parent_room_id: 'general', title: 'Fourth thread' })).result.room_id;
			await post(alice, 'mention-fourth', { room_id: fourth, body: { text: 'unmuted', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(await texts()).toEqual(['unmuted']);
		} finally { alice.close(); bob.close(); }
	});

	it('sends no push to a user whose status is dnd, connected or not', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		let bob = await signedIn(bobId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			expect((await request(bob, 'dnd', 'me', { status: 'dnd' })).result.you.status).toBe('dnd');
			await setIdle(bob, true);
			await post(alice, 'connected', { body: { text: 'busy?', mentions: [bobId] } });
			bob.close();
			await vi.waitFor(async () => expect(await idleOf(bobId)).toEqual([]), { timeout: 5_000 });
			const thread = (await request(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Dnd' })).result.room_id;
			await post(alice, 'gone', { room_id: thread, body: { text: 'still busy?', mentions: [bobId] } });
			bob = await signedIn(bobId, true);
			expect((await request(bob, 'online', 'me', { status: 'online' })).result.you.status).toBe('online');
			await setIdle(bob, true);
			const another = (await request(alice, 'another', 'room_set', { parent_room_id: 'general', title: 'Online' })).result.room_id;
			await post(alice, 'back', { room_id: another, body: { text: 'back', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.body.text).toBe('back');
		} finally { alice.close(); bob.close(); }
	});

	it('answers invalid status params with invalid_params, changing nothing, and denied for a guest\'s mutes', async () => {
		const userId = unique('mal');
		const peer = await signedIn(userId);
		/** Forgets the connection's policy violations, so the next invalid request does not close it. */
		const forgive = () => runInDurableObject(stub(), (_instance, state) => {
			for (const socket of state.getWebSockets()) {
				const attachment = socket.deserializeAttachment() as { userId?: string; policyViolations: number[] };
				if (attachment.userId !== userId) continue;
				attachment.policyViolations = [];
				socket.serializeAttachment(attachment);
			}
		});
		try {
			const invalid = [
				// Seconds are a positive integer (§4.5): `0` is not `false`.
				...[0, -1, 1.5, '3600', null, {}].map((mute) => ({ mute })),
				...['', 7, 'x'.repeat(65)].map((room_id) => ({ room_id, mute: true })),
				// `room_id` scopes only `mute`: without it, invalid.
				{ room_id: 'general' },
				{ room_id: 'general', idle: 0 },
				// `idle` is `false` or whole seconds (§4.5.3): never `true`.
				...[true, -1, 1.5, '300', null].map((idle) => ({ idle })),
				// One invalid field fails the whole request: the valid one is not applied either.
				{ idle: 0, mute: 'no' },
				{ idle: 'yes', mute: 60 },
			];
			for (const params of invalid) {
				const reply = await status(peer, params);
				expect(reply.frame.error?.code, JSON.stringify(params)).toBe(-32602);
				expect(mutesOf(reply.skipped), JSON.stringify(params)).toEqual([]);
				await forgive();
			}
			expect(mutesOf(await drainTo(peer, 'sync-invalid'))).toEqual([]);
			expect(await idleOf(userId)).toEqual([false]);
			const stored = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.reads.statusInputs(userId, Date.now()));
			expect(stored.muteUntil).toBeUndefined();
			expect(stored.roomMutes).toEqual([]);
			// The same fields, valid, apply together.
			const valid = await status(peer, { idle: 0, mute: 60 });
			expect(valid.frame.result).toEqual({});
			expect(mutesOf(valid.skipped)).toHaveLength(1);
			expect(mutesOf(valid.skipped)[0].mute).toBeGreaterThan(55);
			expect(await idleOf(userId)).toEqual([true]);
			expect(peer.closed()).toBeUndefined();
		} finally { peer.close(); }
		const guest = await connect();
		try {
			await guest.next();
			expect((await status(guest, { mute: true })).frame.error.code).toBe(-32001);
			const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest' })).result.you.user_id;
			// A guest gets no pushes, so a mute could change nothing: denied, nothing kept or sent.
			for (const params of [{ mute: true }, { room_id: 'general', mute: true }, { mute: false }]) {
				const reply = await status(guest, params);
				expect(reply.frame.error?.code, JSON.stringify(params)).toBe(-32001);
				expect(mutesOf(reply.skipped)).toEqual([]);
			}
			// With `idle` in the same request, neither applies.
			const both = await status(guest, { idle: 0, mute: true });
			expect(both.frame.error.code).toBe(-32001);
			expect(await idleOf(guestId)).toEqual([false]);
			// A guest's `idle` alone applies, answered `{}`.
			expect((await status(guest, { idle: 0 })).frame.result).toEqual({});
			expect(await idleOf(guestId)).toEqual([true]);
			const attachments = await runInDurableObject(stub(), (_instance, state) => state.getWebSockets().map((socket) => socket.deserializeAttachment() as { muteUntil?: unknown; tier: string }));
			expect(attachments.filter((attachment) => attachment.tier === 'anonymous' && attachment.muteUntil !== undefined)).toEqual([]);
			expect(guest.closed()).toBeUndefined();
		} finally { guest.close(); }
	});

	it('limits going idle per connection with retry_after, never refusing idle false, changing nothing past the limit, and no SQL', async () => {
		const userId = unique('flipper');
		const peer = await signedIn(userId);
		const other = await signedIn(userId, true);
		try {
			// Only changes to idle count: the limit's worth, with a
			// coming back between each, leaves the connection idle.
			for (let index = 0; index < IDLE_CHANGES_PER_CONNECTION_MINUTE; index++) {
				if (index > 0) await setIdle(peer, false);
				await setIdle(peer, true);
			}
			expect((await idleOf(userId)).sort()).toEqual([false, true]);
			// A repeat of the current value is not a change, and is not counted.
			await setIdle(peer, true);
			// Coming back is never refused (B7), past the limit included.
			await setIdle(peer, false);
			expect(await idleOf(userId)).toEqual([false, false]);
			await setIdle(peer, false);
			// Going idle again is limited.
			const limited = await status(peer, { idle: 0 });
			expect(limited.frame.error.code).toBe(-32002);
			expect(limited.frame.error.data.retry_after).toBeGreaterThan(0);
			expect(limited.frame.error.data.retry_after).toBeLessThanOrEqual(60);
			// Not a read, write or upload limit: no category (`ext:limits`).
			expect(Object.keys(limited.frame.error.data)).toEqual(['retry_after']);
			expect(await idleOf(userId)).toEqual([false, false]);
			// A limited idle fails the whole request: a mute with it is not applied.
			const both = await status(peer, { idle: 0, mute: true });
			expect(both.frame.error.code).toBe(-32002);
			expect(mutesOf(both.skipped)).toEqual([]);
			const stored = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.reads.statusInputs(userId, Date.now()));
			expect(stored.muteUntil).toBeUndefined();
			// The limit is the connection's: the user's other connection still changes.
			await setIdle(other, true);
			// Limited or not, an idle request reads and writes no SQL.
			const cost = await runInDurableObject(stub(), (instance, state) => {
				const runtime = instance as unknown as Runtime & { handleStatus(socket: WebSocket, request: unknown): void };
				const sockets = state.getWebSockets().filter((ws) => (ws.deserializeAttachment() as { userId?: string }).userId === userId);
				const sql = state.storage.sql as unknown as { exec: (...args: unknown[]) => unknown };
				const exec = sql.exec.bind(sql);
				let queries = 0;
				const errors: string[] = [];
				sql.exec = (...args: unknown[]) => { queries++; return exec(...args); };
				try {
					for (const socket of sockets) {
						try {
							runtime.handleStatus(socket, { method: 'status', id: 'cost', params: { idle: 0 }, full: false });
						} catch (error) { errors.push((error as { name: string }).name); }
					}
				} finally { sql.exec = exec; }
				expect(errors).toEqual(['retry_after']);
				return queries;
			});
			expect(cost).toBe(0);
		} finally { peer.close(); other.close(); }
	});
});

describe('push review fixes', () => {
	/** Sets the time of a user's connections' last frame, as if they had been quiet since. */
	function quietSince(userId: string, at: number): Promise<void> {
		return runInDurableObject(stub(), (_instance, state) => {
			for (const socket of state.getWebSockets()) {
				const attachment = socket.deserializeAttachment() as { userId?: string; frameTimes: number[] };
				if (attachment.userId !== userId) continue;
				socket.serializeAttachment({ ...attachment, frameTimes: [at] });
			}
		});
	}

	it('never treats a quiet connection as idle: only idle with seconds makes it so, so its user gets no push', async () => {
		const pushes = capturePushes();
		const [aliceId, silentId, muterId, idleId] = [unique('alice'), unique('silent'), unique('muter'), unique('idle')];
		const alice = await signedIn(aliceId);
		const silent = await signedIn(silentId);
		const muter = await signedIn(muterId);
		const idle = await signedIn(idleId);
		try {
			await subscribe(silent, 'silent');
			await subscribe(muter, 'muter');
			const idleSub = await subscribe(idle, 'idle');
			// One never sends `status`; one sends only `mute`; one says it is idle.
			expect((await status(muter, { mute: false })).frame.result).toEqual({});
			await setIdle(idle, true);
			// Quiet for far longer than any period a server once could pick: the
			// two that never sent `idle` are still attended (§4.5).
			await quietSince(silentId, Date.now() - 60 * 60_000);
			await quietSince(muterId, Date.now() - 60 * 60_000);
			await quietSince(idleId, Date.now() - 60 * 60_000);
			await post(alice, 'quiet', { body: { text: 'anyone?', mentions: [silentId, muterId, idleId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(idleSub.url);
			await request(alice, 'sync', 'me', {});
			expect(pushes).toHaveLength(1);
		} finally { alice.close(); silent.close(); muter.close(); idle.close(); }
	});

	it('checks PUSH_HOSTS again before each push', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const setHosts = (hosts: readonly string[] | '*') => runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as { config: { pushHosts: readonly string[] | '*' } };
			runtime.config = { ...runtime.config, pushHosts: hosts };
		});
		try {
			const bobSub = await subscribe(bob, 'bob');
			await setIdle(bob, true);
			await setHosts(['push.elsewhere.example']);
			await post(alice, 'narrowed', { room_id: 'general', body: { text: 'not sent', mentions: [bobId] } });
			await setHosts(['push.example.net']);
			// Another room: the first wake still coalesces general.
			const thread = (await request(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Hosts' })).result.room_id;
			await post(alice, 'restored', { room_id: thread, body: { text: 'sent', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.body.text).toBe('sent');
		} finally { alice.close(); bob.close(); await setHosts(['push.example.net']); }
	});

});

describe('push delay', () => {
	/** Sets how long a wake waits before it pushes (`pushDelaySeconds`), as `PUSH_DELAY_SECONDS` would. */
	const setDelay = (seconds: number) => runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as { config: { pushDelaySeconds: number } };
		runtime.config = { ...runtime.config, pushDelaySeconds: seconds };
	});
	/** Waits out a one-second delay, with room to spare, so a push that was due has been sent. */
	const waitOut = () => new Promise((resolve) => setTimeout(resolve, 2_000));

	it('pushes after the wait to users still unattended, and not to those who came back or posted in the room', async () => {
		const pushes = capturePushes();
		const [aliceId, stayId, backId, postId, otherId, joinId] = [unique('alice'), unique('stay'), unique('back'), unique('post'), unique('other'), unique('join')];
		const alice = await signedIn(aliceId);
		const stay = await signedIn(stayId);
		const back = await signedIn(backId);
		const poster = await signedIn(postId);
		const other = await signedIn(otherId);
		const joiner = await signedIn(joinId);
		let again: Peer | undefined;
		try {
			const staySub = await subscribe(stay, 'stay');
			await subscribe(back, 'back');
			await subscribe(poster, 'post');
			const otherSub = await subscribe(other, 'other');
			await subscribe(joiner, 'join');
			for (const peer of [stay, back, poster, other, joiner]) await setIdle(peer, true);
			await setDelay(1);
			const thread = (await request(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Delay' })).result.room_id;
			await post(alice, 'mention', { room_id: 'general', body: { text: 'around?', mentions: [stayId, backId, postId, joinId] } });
			await post(alice, 'elsewhere', { room_id: thread, body: { text: 'and you?', mentions: [otherId, postId] } });
			// Nothing goes before the wait is over.
			expect(pushes).toEqual([]);
			// One comes back, one posts in general, and one signs in again, attended.
			await setIdle(back, false);
			await post(poster, 'reply', { room_id: 'general', body: { text: 'here' } });
			again = await signedIn(joinId, true);
			await waitOut();
			// Only general's wake is dropped for the poster: their mention in the thread still pushes.
			await vi.waitFor(() => expect(pushes).toHaveLength(3), { timeout: 5_000 });
			const urls = pushes.map((push) => push.url);
			expect(urls).toContain(staySub.url);
			expect(urls).toContain(otherSub.url);
			expect(urls.filter((url) => url.includes('/post-'))).toHaveLength(1);
			// Nothing more comes.
			await waitOut();
			expect(pushes).toHaveLength(3);
		} finally {
			await setDelay(0);
			alice.close(); stay.close(); back.close(); poster.close(); other.close(); joiner.close(); again?.close();
		}
	}, 15_000);

	/** Sends a read cursor (§4.6), applied once a ping the handler answers comes back after it. */
	async function readThrough(peer: Peer, roomId: string, messageId: string): Promise<void> {
		peer.send({ method: 'activity', params: { room_id: roomId, read_message_id: messageId } });
		peer.socket.send('{ "method": "ping" }');
		await until(peer, (frame) => frame.method === 'pong');
	}
	const setActivity = (on: boolean) => runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).config.activityEnabled = on; });

	it('drops a waiting wake once the user\'s read cursor passes its message, and only in that room', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			await setIdle(bob, true);
			await setActivity(true);
			await setDelay(1);
			const [one, two] = [
				(await request(alice, 'read-one', 'room_set', { parent_room_id: 'general', title: 'Read one' })).result.room_id,
				(await request(alice, 'read-two', 'room_set', { parent_room_id: 'general', title: 'Read two' })).result.room_id,
			];
			const first = await post(alice, 'first', { room_id: one, body: { text: 'first', mentions: [bobId] } });
			const second = await post(alice, 'second', { room_id: one, body: { text: 'second', mentions: [bobId] } });
			const elsewhere = await post(alice, 'elsewhere', { room_id: two, body: { text: 'elsewhere', mentions: [bobId] } });
			// Bob, still idle, reads the first room through its first message only.
			await readThrough(bob, one, first.result.message_id);
			await waitOut();
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			const pushed = await Promise.all(pushes.map(async (push) => JSON.parse((await decryptPush(push.body, bobSub.browser)).plaintext).message.message_id));
			expect(pushed.sort()).toEqual([second.result.message_id, elsewhere.result.message_id].sort());
			// What was read counts nothing as unread either: the read zeroed it, and the first was never pushed.
			const counts = await Promise.all(pushes.map(async (push) => JSON.parse((await decryptPush(push.body, bobSub.browser)).plaintext).unread));
			expect(counts.sort()).toEqual([1, 2]);
		} finally {
			await setDelay(0);
			await setActivity(false);
			alice.close(); bob.close();
		}
	}, 15_000);

	it('forgets held wakes a read cursor passes, and falls back past a released one read while it waits', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			await setActivity(true);
			await setDelay(1);
			const rooms: string[] = [];
			for (const title of ['A', 'B', 'C']) rooms.push((await request(alice, `held-${title}`, 'room_set', { parent_room_id: 'general', title: `Held ${title}` })).result.room_id);
			// Bob is attended: each mention is held, oldest first.
			const ids: string[] = [];
			for (const [index, room] of rooms.entries()) ids.push((await post(alice, `held-${index}`, { room_id: room, body: { text: `held ${index}`, mentions: [bobId] } })).result.message_id);
			// He reads B there: it is held no longer.
			await readThrough(bob, rooms[1], ids[1]);
			// Gone a minute: C, the newest, waits to push, with A behind it.
			expect((await status(bob, { idle: 60 })).frame.result).toEqual({});
			// He reads C before the wait is over: A waits in its place.
			await readThrough(bob, rooms[2], ids[2]);
			await waitOut();
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.message_id).toBe(ids[0]);
			await waitOut();
			expect(pushes).toHaveLength(1);
		} finally {
			await setDelay(0);
			await setActivity(false);
			alice.close(); bob.close();
		}
	}, 15_000);

	it('spends no wake slot or coalescing on a wake dropped while it waited', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			await setIdle(bob, true);
			await setDelay(1);
			await post(alice, 'first', { room_id: 'general', body: { text: 'one', mentions: [bobId] } });
			// Back, then away again before the wait is over: he was there, so the wake is gone.
			await setIdle(bob, false);
			await setIdle(bob, true);
			await waitOut();
			expect(pushes).toEqual([]);
			// The next mention in the same room is pushed, not coalesced away.
			await post(alice, 'second', { room_id: 'general', body: { text: 'two', mentions: [bobId] } });
			await waitOut();
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(bobSub.url);
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.body.text).toBe('two');
		} finally {
			await setDelay(0);
			alice.close(); bob.close();
		}
	}, 15_000);

	it('pushes a message as it is when the wait ends: not at all once deleted, and an edit only to those it still mentions', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId, carolId] = [unique('alice'), unique('bob'), unique('carol')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const carol = await signedIn(carolId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			await subscribe(carol, 'carol');
			for (const peer of [bob, carol]) await setIdle(peer, true);
			await setDelay(1);
			// Deleted within the wait: the text it had is never pushed.
			const secret = (await post(alice, 'secret', { room_id: 'general', body: { text: 'oops, a secret', mentions: [bobId] } })).result.message_id;
			await post(alice, 'delete', { message_id: secret, room_id: 'general', deleted: true });
			await waitOut();
			expect(pushes).toEqual([]);
			// Edited within the wait: pushed as edited, to Bob, whom it still mentions, and not to Carol.
			const typo = (await post(alice, 'typo', { room_id: 'general', body: { text: 'hi bob and carol', mentions: [bobId, carolId] } })).result.message_id;
			await post(alice, 'edit', { message_id: typo, room_id: 'general', body: { text: 'hi bob', mentions: [bobId] } });
			await waitOut();
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(bobSub.url);
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.body.text).toBe('hi bob');
			await waitOut();
			expect(pushes).toHaveLength(1);
		} finally {
			await setDelay(0);
			alice.close(); bob.close(); carol.close();
		}
	}, 15_000);
});

describe('held wakes', () => {
	/** Waits long enough that a push that was going to go has gone. */
	const settleFor = () => new Promise((resolve) => setTimeout(resolve, 500));
	/** Reports idle with how long nobody has attended the connection, as a client does. */
	async function idleFor(peer: Peer, seconds: number): Promise<void> {
		expect((await status(peer, { idle: seconds })).frame.result).toEqual({});
	}

	it('pushes what an attended user was mentioned in once they go idle, if it came after they were last attended', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId, carolId, daveId] = [unique('alice'), unique('bob'), unique('carol'), unique('dave')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const carol = await signedIn(carolId);
		const dave = await signedIn(daveId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			await subscribe(carol, 'carol');
			await subscribe(dave, 'dave');
			// All three are attended: nothing goes.
			const first = await post(alice, 'held', { room_id: 'general', body: { text: 'look', mentions: [bobId, carolId, daveId] } });
			await settleFor();
			expect(pushes).toEqual([]);
			// Bob was last attended a minute ago, before it came: it is pushed now.
			await idleFor(bob, 60);
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(bobSub.url);
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.message_id).toBe(first.result.message_id);
			// Carol and Dave were attended until now, after it came: neither is pushed.
			await idleFor(carol, 0);
			await idleFor(dave, 0);
			await settleFor();
			expect(pushes).toHaveLength(1);
			// Released once: back and idle again pushes nothing more.
			await setIdle(bob, false);
			await idleFor(bob, 120);
			await settleFor();
			expect(pushes).toHaveLength(1);
		} finally { alice.close(); bob.close(); carol.close(); dave.close(); }
	});

	it('holds nothing for a room the user posted in since, and waits for their last attended connection', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		const phone = await signedIn(bobId, true);
		try {
			const bobSub = await subscribe(bob, 'bob');
			const thread = (await request(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Held' })).result.room_id;
			await post(alice, 'general', { room_id: 'general', body: { text: 'here', mentions: [bobId] } });
			await post(alice, 'in-thread', { room_id: thread, body: { text: 'and here', mentions: [bobId] } });
			// Bob answers in general: he saw that one.
			await post(bob, 'answer', { room_id: 'general', body: { text: 'yes' } });
			// One connection goes idle while the other is attended: nothing yet.
			await idleFor(bob, 60);
			await settleFor();
			expect(pushes).toEqual([]);
			await idleFor(phone, 60);
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(bobSub.url);
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.room_id).toBe(thread);
			await settleFor();
			expect(pushes).toHaveLength(1);
		} finally { alice.close(); bob.close(); phone.close(); }
	});
	it('sends one push for all a user missed: the newest that wakes them', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			const threads = [];
			for (const title of ['One', 'Two', 'Three']) threads.push((await request(alice, `thread-${title}`, 'room_set', { parent_room_id: 'general', title })).result.room_id);
			const bobs = await post(bob, 'bobs', { room_id: threads[1], body: { text: 'mine' } });
			await post(alice, 'first', { room_id: threads[0], body: { text: 'first', mentions: [bobId] } });
			await post(alice, 'second', { room_id: threads[1], reply_to: { message_id: bobs.result.message_id }, body: { text: 'second' } });
			const third = await post(alice, 'third', { room_id: threads[2], body: { text: 'third', mentions: [bobId] } });
			// The newest is deleted: the next newest stands for them.
			await post(alice, 'delete', { message_id: third.result.message_id, deleted: true });
			// Bob muted the second's room, which silences its reply: the one before stands in for it.
			expect((await status(bob, { room_id: threads[1], mute: true })).frame.result).toEqual({});
			await idleFor(bob, 60);
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			const payload = JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext);
			expect(payload.message.body.text).toBe('first');
			expect(payload).not.toHaveProperty('ext');
			await settleFor();
			expect(pushes).toHaveLength(1);
		} finally { alice.close(); bob.close(); }
	});

	it('releases a held mention through a room mute, unless an edit took the mention out', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('alice'), unique('bob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			const bobSub = await subscribe(bob, 'bob');
			const threads = [];
			for (const title of ['Kept', 'Edited']) threads.push((await request(alice, `thread-${title}`, 'room_set', { parent_room_id: 'general', title })).result.room_id);
			// Bob is attended, so both mentions are held; both rooms are muted.
			for (const thread of threads) expect((await status(bob, { room_id: thread, mute: true })).frame.result).toEqual({});
			await post(alice, 'kept', { room_id: threads[0], body: { text: 'kept', mentions: [bobId] } });
			const edited = await post(alice, 'edited', { room_id: threads[1], body: { text: 'edited', mentions: [bobId] } });
			// The newest takes the mention out: it no longer gets through the mute, and the older one stands in.
			await post(alice, 'edit', { message_id: edited.result.message_id, body: { text: 'edited, no mention' } });
			await idleFor(bob, 60);
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(JSON.parse((await decryptPush(pushes[0].body, bobSub.browser)).plaintext).message.body.text).toBe('kept');
			await settleFor();
			expect(pushes).toHaveLength(1);
		} finally { alice.close(); bob.close(); }
	});

	it('holds no joined wake for an attended moderator, so a busy room cannot crowd out their mention', async () => {
		const pushes = capturePushes();
		const [aliceId, modId] = [unique('alice'), unique('hmod')];
		await register(modId);
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.accounts.setRole({ userId: modId, role: 'mod', on: true }); });
		const alice = await signedIn(aliceId);
		const mod = await signedIn(modId, true);
		try {
			const modSub = await subscribe(mod, 'hmod', undefined, ['mentions', 'joined']);
			const mention = await post(alice, 'held-mention', { body: { text: 'look', mentions: [modId] } });
			// More than a connection holds, each only for `joined`: none is held.
			await runInDurableObject(stub(), (instance) => {
				const runtime = instance as unknown as { wakeFor(message: unknown): void };
				for (let n = 0; n < 9; n++) runtime.wakeFor({ message_id: String(900_000_000 + n), log_id: String(900_000_000 + n), room_id: 'general', from: { user_id: aliceId }, body: { text: `chatter ${n}` } });
			});
			await settleFor();
			expect(pushes).toEqual([]);
			await idleFor(mod, 60);
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toBe(modSub.url);
			expect(pushes[0].headers.get('Urgency')).toBe('high');
			expect(JSON.parse((await decryptPush(pushes[0].body, modSub.browser)).plaintext).message.message_id).toBe(mention.result.message_id);
		} finally {
			alice.close(); mod.close();
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.push!.clearSubscriptions(modId); });
		}
	});

	it('takes idle as whole seconds, and nothing else but a boolean', async () => {
		const userId = unique('seconds');
		const peer = await signedIn(userId);
		try {
			// Two violations leave the connection open.
			for (const params of [{ idle: -1 }, { idle: 1.5 }]) {
				expect((await request(peer, `bad-${JSON.stringify(params)}`, 'status', params)).error.code, JSON.stringify(params)).toBe(-32602);
			}
			expect(await idleOf(userId)).toEqual([false]);
			await idleFor(peer, 0);
			expect(await idleOf(userId)).toEqual([true]);
		} finally { peer.close(); }
	});
});

describe('security review fixes', () => {
	const senderCharged = (userId: string) => runInDurableObject(stub(), (_instance, state) =>
		state.storage.sql.exec<{ posts_day: number }>("SELECT posts_day FROM principal_limits WHERE scope = 'push' AND principal_key = ?", `user:${userId}`).toArray()[0]?.posts_day ?? 0);

	it('answers mute and status changes past mutesPerUserMinute with retry_after, changing nothing, counted per user across reconnects', async () => {
		const userId = unique('flip');
		const peer = await signedIn(userId);
		const watcher = await signedIn(userId, true);
		const mutes = (frames: Frame[]) => frames.filter((frame) => frame.method === 'status').map((frame) => frame.params);
		try {
			// One `me` status change and the mutes share the minute.
			expect((await request(peer, 'dnd', 'me', { status: 'dnd' })).result.you.status).toBe('dnd');
			const replies: Frame[] = [];
			const sender: Frame[] = [];
			for (let index = 0; index < POLICY.mutesPerUserMinute + 1; index++) {
				const { frame, skipped } = await status(peer, { mute: index % 2 ? false : 60 });
				replies.push(frame);
				sender.push(...mutes(skipped));
			}
			const echoes = mutes((await exchange(watcher, 'sync', 'me', {})).skipped);
			expect(echoes).toHaveLength(POLICY.mutesPerUserMinute - 1);
			expect(sender).toEqual(echoes);
			// Past the limit, `retry_after`: nothing changes, and nothing is echoed.
			expect(replies.slice(0, -2).map((frame) => frame.result)).toEqual(Array(POLICY.mutesPerUserMinute - 1).fill({}));
			for (const frame of replies.slice(-2)) {
				expect(frame.error.code).toBe(-32002);
				expect(frame.error.data.retry_after).toBeGreaterThan(0);
			}
			const stored = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.reads.statusInputs(userId, Date.now()));
			expect(stored.muteUntil !== undefined).toBe(echoes[echoes.length - 1].mute !== false);
			// A new connection does not reset the count; past it, a `me` status is retry_after.
			peer.close();
			const again = await signedIn(userId, true);
			try {
				// After its sign-in, the mutes in effect: the last that applied.
				expect(mutes((await exchange(again, 'sync-again-peer', 'me', {})).skipped)).toEqual(echoes[echoes.length - 1].mute === false ? [] : [{ mute: expect.any(Number) }]);
				const room = await status(again, { room_id: 'general', mute: true });
				expect(room.frame.error.code).toBe(-32002);
				expect(mutes(room.skipped)).toEqual([]);
				expect(mutes((await exchange(watcher, 'sync-again', 'me', {})).skipped)).toEqual([]);
				const limited = await request(again, 'online', 'me', { status: 'online' });
				expect(limited.error.data.retry_after).toBeGreaterThan(0);
				expect((await request(again, 'still', 'me', {})).result.you.status).toBe('dnd');
				expect(again.closed()).toBeUndefined();
			} finally { again.close(); }
		} finally { peer.close(); watcher.close(); }
	});

	it('spends mutesPerUserMinute only on applied changes: refused and failed mutes and statuses count nothing (B9)', async () => {
		const userId = unique('spent');
		const peer = await signedIn(userId);
		const mutes = (frames: Frame[]) => frames.filter((frame) => frame.method === 'status').map((frame) => frame.params);
		const forgive = () => runInDurableObject(stub(), (_instance, state) => {
			for (const socket of state.getWebSockets()) socket.serializeAttachment({ ...(socket.deserializeAttachment() as object), policyViolations: [] });
		});
		type Patched = Record<'setMute' | 'setRoomMute' | 'setStatus', (...args: unknown[]) => unknown>;
		const fail = (on: boolean) => runInDurableObject(stub(), (instance) => {
			const store = sqliteOf((instance as unknown as Runtime).store).readState as unknown as Patched;
			for (const name of ['setMute', 'setRoomMute', 'setStatus'] as const) {
				if (on) store[name] = () => { throw new Error('injected storage failure'); };
				else delete (store as Record<string, unknown>)[name];
			}
		});
		try {
			// Refused: a mute of a room that does not exist, more times than the limit.
			for (let index = 0; index < POLICY.mutesPerUserMinute + 1; index++) {
				const refused = await status(peer, { room_id: `missing-${index}`, mute: true });
				expect(refused.frame.error.code).toBe(-32602);
				await forgive();
			}
			// Failed in storage: mutes and `me` statuses, more times than the limit.
			await fail(true);
			try {
				for (let index = 0; index < POLICY.mutesPerUserMinute + 1; index++) {
					const failed = await status(peer, index % 2 ? { mute: 60 } : { room_id: 'general', mute: 60 });
					expect(failed.frame.error).toBeDefined();
					expect(failed.frame.error.code).not.toBe(-32002);
					expect(mutes(failed.skipped)).toEqual([]);
					const chosen = await request(peer, `dnd-${index}`, 'me', { status: 'dnd' });
					expect(chosen.error).toBeDefined();
					expect(chosen.error.code).not.toBe(-32002);
				}
			} finally { await fail(false); }
			expect((await request(peer, 'still-online', 'me', {})).result.you.status).toBe('online');
			// The whole minute is still there: the limit's worth of changes applies, and only then retry_after.
			for (let index = 0; index < POLICY.mutesPerUserMinute; index++) {
				const applied = index === 0 ? await request(peer, 'dnd', 'me', { status: 'dnd' }) : (await status(peer, { mute: index % 2 ? 60 : false })).frame;
				expect(applied.error, JSON.stringify(applied.error)).toBeUndefined();
			}
			const muted = (await status(peer, { mute: true })).frame.error;
			expect(muted.code).toBe(-32002);
			expect(Object.keys(muted.data)).toEqual(['retry_after']);
		} finally { peer.close(); }
	});

	it('limits push_register per user across reconnects', async () => {
		const userId = unique('regs');
		const browser = await testBrowser();
		const params = { kind: 'webpush', url: 'https://push.example.net/again', subscription_keys: { p256dh: browser.p256dh, auth: browser.auth } };
		const first = await signedIn(userId);
		for (let index = 0; index < POLICY.registersPerUserMinute; index++) {
			expect((await request(first, `reg-${index}`, 'push_register', params)).result).toEqual({ state: 'on' });
		}
		first.close();
		const second = await signedIn(userId, true);
		try {
			const over = (await request(second, 'over', 'push_register', params)).error;
			expect(over.code).toBe(-32002);
			expect(Object.keys(over.data)).toEqual(['retry_after']);
		} finally { second.close(); }
	});

	it('stores one spelling of an endpoint, refuses a trailing-dot host, and caps urls at 512 bytes', async () => {
		const userId = unique('norm');
		const peer = await signedIn(userId);
		try {
			const browser = await testBrowser();
			const keys = { p256dh: browser.p256dh, auth: browser.auth };
			expect((await request(peer, 'spelled', 'push_register', { kind: 'webpush', url: 'https://PUSH.example.net:443/a/../b', subscription_keys: keys })).result).toEqual({ state: 'on' });
			expect((await request(peer, 'plain', 'push_register', { kind: 'webpush', url: 'https://push.example.net/b', subscription_keys: keys })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(userId)).map((row) => row.url)).toEqual(['https://push.example.net/b']);
			expect((await request(peer, 'dot', 'push_register', { kind: 'webpush', url: 'https://push.example.net./c', subscription_keys: keys })).error.code).toBe(-32602);
			expect((await request(peer, 'long', 'push_register', { kind: 'webpush', url: `https://push.example.net/${'x'.repeat(500)}`, subscription_keys: keys })).error.code).toBe(-32003);
			// Unregistering by another spelling removes it too.
			expect((await request(peer, 'unregister', 'push_unregister', { url: 'https://PUSH.example.net/b' })).result).toEqual({});
			expect(await subscriptionsOf(userId)).toEqual([]);
		} finally { peer.close(); }
	});

	it('forgets a registration its push service refuses with 403, and charges the sender for pushes that fail too', async () => {
		const pushes = capturePushes((url) => url.includes('/refused-') ? 403 : url.includes('/failing-') ? 500 : 201);
		const [aliceId, bobId, carolId] = [unique('alice'), unique('bob'), unique('carol')];
		const alice = await signedIn(aliceId);
		try {
			for (const [userId, name] of [[bobId, 'refused'], [carolId, 'failing']] as const) {
				const peer = await signedIn(userId);
				await subscribe(peer, name);
				peer.close();
				await vi.waitFor(async () => expect(await idleOf(userId)).toEqual([]), { timeout: 5_000 });
			}
			await post(alice, 'mention', { body: { text: 'hi', mentions: [bobId, carolId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			await vi.waitFor(async () => expect(await subscriptionsOf(bobId)).toEqual([]), { timeout: 5_000 });
			expect(await subscriptionsOf(carolId)).toHaveLength(1);
			// Neither push was delivered, but both were claimed, so Alice was
			// charged for both: failing registrations cannot spend the server's
			// pushes at no cost to the sender.
			expect(await senderCharged(aliceId)).toBe(2);
		} finally { alice.close(); }
	});

	it('passes over registrations PUSH_HOSTS no longer allows before they take a wake', async () => {
		const keys = { p256dh: (await testBrowser()).p256dh, auth: 'a'.repeat(22) };
		await withStore('push-hosts-claim', { push: { ...POLICY, wakesPerMessage: 1 } }, (store, clock, state) => {
			for (const userId of ['old', 'new']) {
				store.accounts.register({
					userId, name: cleanName(userId), userHandle: `handle-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
					credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
				});
			}
			store.push!.register({ userId: 'old', url: 'https://push.retired.example/x', ...keys, now: clock.value });
			store.push!.register({ userId: 'new', url: 'https://push.example.net/y', ...keys, now: clock.value });
			const claimed = store.push!.claim({
				senderId: 'sender', roomId: 'general', now: clock.value,
				candidates: [{ userId: 'old', reasons: WAKE_SCOPES.mentions }, { userId: 'new', reasons: WAKE_SCOPES.mentions }],
				allowed: (url) => url.startsWith('https://push.example.net/'),
			});
			expect(claimed.subscriptions.map((row) => row.userId)).toEqual(['new']);
			expect(store.push!.sentToday(clock.value)).toBe(1);
		});
	});

	it("clears a user's push registrations on /passkeys remove, and a bot's on a new token", async () => {
		const userId = unique('keys');
		await register(userId);
		await runInDurableObject(stub(), (instance) => {
			(instance as unknown as Runtime).store.credentials.add({
				userId, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
				credential: { credentialId: `cred2-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
			});
		});
		const peer = await signedIn(userId, true);
		try {
			await subscribe(peer, 'phone');
			expect((await request(peer, 'remove', 'command', { body: { text: '/passkeys remove 2' } })).result).toEqual({});
			expect(await subscriptionsOf(userId)).toEqual([]);
			// The bot's token is replaced: its registrations go with the old one.
			const botId = `bot_${userId}`;
			expect((await request(peer, 'bot', 'command', { body: { text: '/invite-bot' } })).result).toEqual({});
			await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.push!.register({
				userId: botId, url: 'https://push.example.net/bot', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22),
			}));
			expect(await subscriptionsOf(botId)).toHaveLength(1);
			expect((await request(peer, 'bot-again', 'command', { body: { text: '/invite-bot' } })).result).toEqual({});
			expect(await subscriptionsOf(botId)).toEqual([]);
		} finally { peer.close(); }
	});
});

describe('push trigger unread and read cursors (§4.9.2, §4.9.3)', () => {
	type Coalesce = { unreadCoalesceMs: number; unreadPushes: Map<string, unknown> };
	/** The UnreadPushMark on each of a user's connections. */
	const marksOf = (userId: string) => runInDurableObject(stub(), (_instance, state) => state.getWebSockets()
		.map((socket) => socket.deserializeAttachment() as { userId?: string; closing?: boolean; unreadPush?: { next?: number; none?: true; day?: string; left?: number } })
		.filter((attachment) => attachment.userId === userId && !attachment.closing).map((attachment) => attachment.unreadPush));
	/** As hibernation does: forgets every `unread` push in memory (none is waiting when this is called). */
	const forgetMemory = () => runInDurableObject(stub(), (instance) => { (instance as unknown as Coalesce).unreadPushes.clear(); });
	/** Counts the claims of `unread` pushes the store is asked for, from now. */
	const countClaims = () => runInDurableObject(stub(), (instance) => {
		const push = (instance as unknown as Runtime).store.push! as { claimUnread: (...args: unknown[]) => unknown; claims?: number };
		const original = push.claimUnread;
		const counted = { calls: 0 };
		(globalThis as { unreadClaims?: typeof counted }).unreadClaims = counted;
		push.claimUnread = (...args: unknown[]) => { counted.calls += 1; return original.apply(push, args); };
		return () => { push.claimUnread = original; };
	});
	const claimsCounted = () => (globalThis as { unreadClaims?: { calls: number } }).unreadClaims?.calls ?? 0;
	const setCoalesce = (ms: number) => runInDurableObject(stub(), (instance) => { (instance as unknown as Coalesce).unreadCoalesceMs = ms; });
	const setActivity = (on: boolean) => runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).config.activityEnabled = on; });
	const payloadOf = async (push: Push, browser: TestBrowser) => JSON.parse((await decryptPush(push.body, browser)).plaintext);
	afterEach(async () => {
		await setActivity(false);
		await setCoalesce(POLICY.unreadCoalesceSeconds * 1_000);
	});

	it('advertises unread, and pushes a registration that only unread selects the count without the message, at Urgency normal', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('ualice'), unique('ubob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			const browser = await subscribe(bob, 'ubrowser', 'browser', ['mentions']);
			const relay = await subscribe(bob, 'urelay', 'relay', ['unread']);
			const both = await subscribe(bob, 'uboth', 'both', ['mentions', 'unread']);
			expect((await subscriptionsOf(bobId)).map((row) => row.wake).sort()).toEqual([['mentions'], ['mentions', 'unread'], ['unread']]);
			await setIdle(bob, true);
			const posted = await post(alice, 'mention', { room_id: 'general', body: { text: 'hi', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(3), { timeout: 5_000 });
			const of = (url: string) => pushes.find((push) => push.url === url)!;
			// The registration only `unread` selects: the count, no message, normal urgency.
			expect(await payloadOf(of(relay.url), relay.browser)).toEqual({ push_id: 'relay', unread: 1 });
			expect(of(relay.url).headers.get('urgency')).toBe('normal');
			// The message's own triggers: the message with the count, high urgency, as before.
			for (const [sub, pushId] of [[browser, 'browser'], [both, 'both']] as const) {
				const payload = await payloadOf(of(sub.url), sub.browser);
				expect(payload).toMatchObject({ push_id: pushId, unread: 1, message: { message_id: posted.result.message_id } });
				expect(of(sub.url).headers.get('urgency')).toBe('high');
			}
			// Charged as the message's pushes: three to the recipient.
			const received = await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec(
				"SELECT posts_day FROM principal_limits WHERE scope = 'push_recipient' AND principal_key = ?", `user:${bobId}`).one().posts_day);
			expect(received).toBe(3);
			// Back: the count goes to 0, pushed to the registrations with `unread`, with no read cursor.
			pushes.length = 0;
			await setIdle(bob, false);
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			expect(await payloadOf(of(relay.url), relay.browser)).toEqual({ push_id: 'relay', unread: 0 });
			expect(await payloadOf(of(both.url), both.browser)).toEqual({ push_id: 'both', unread: 0 });
		} finally { alice.close(); bob.close(); }
	});

	it('pushes a moved read cursor with read and the count to unread registrations only, attended or not', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('ralice'), unique('rbob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			await setActivity(true);
			const browser = await subscribe(bob, 'rbrowser', 'browser', ['mentions', 'replies']);
			const relay = await subscribe(bob, 'rrelay', 'relay', ['mentions', 'unread']);
			await setIdle(bob, true);
			await post(alice, 'mention', { room_id: 'general', body: { text: 'hi', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			expect((await payloadOf(pushes.find((push) => push.url === relay.url)!, relay.browser)).unread).toBe(1);
			pushes.length = 0;
			await setCoalesce(300);
			// A read cursor: the count goes to 0 with it, and the zeroing and the read go as one push, to the unread registration alone.
			const read = (await post(alice, 'plain', { room_id: 'general', body: { text: 'plain' } })).result.message_id;
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: read } });
			await vi.waitFor(() => expect(pushes.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(pushes.map((push) => push.url)).toEqual([relay.url]);
			expect(await payloadOf(pushes[0], relay.browser)).toEqual({ push_id: 'relay', unread: 0, read: { room_id: 'general', read_message_id: read } });
			expect(pushes[0].headers.get('urgency')).toBe('normal');
			// Attended, the count already 0: a read cursor that changes no count is pushed all the same (§4.9.2).
			await setIdle(bob, false);
			const later = (await post(alice, 'later', { room_id: 'general', body: { text: 'later' } })).result.message_id;
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: later } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			expect(await payloadOf(pushes[1], relay.browser)).toEqual({ push_id: 'relay', unread: 0, read: { room_id: 'general', read_message_id: later } });
			// Charged to the user's own allowance for such pushes, not the one their mentions use.
			const row = await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec(
				"SELECT posts_day, registrations_day FROM principal_limits WHERE scope = 'push_recipient' AND principal_key = ?", `user:${bobId}`).one());
			expect({ posts: Number(row.posts_day), unreadPushes: Number(row.registrations_day) }).toEqual({ posts: 2, unreadPushes: 2 });
			// A user with no registration that has `unread` is found once, marked on their connections (so hibernation
			// forgets nothing), and then costs a read cursor nothing, until they register one.
			const carolId = unique('rcarol');
			const carol = await signedIn(carolId);
			try {
				await subscribe(carol, 'rcarol', 'carol', ['mentions']);
				carol.send({ method: 'activity', params: { room_id: 'general', read_message_id: read } });
				await vi.waitFor(async () => expect(await marksOf(carolId)).toEqual([{ none: true }]));
				await forgetMemory();
				const restore = await countClaims();
				try {
					carol.send({ method: 'activity', params: { room_id: 'general', read_message_id: later } });
					await new Promise((resolve) => setTimeout(resolve, 200));
					expect(claimsCounted()).toBe(0);
					await subscribe(carol, 'rcarol-relay', 'carol-relay', ['unread']);
					expect(await marksOf(carolId)).toEqual([undefined]);
				} finally { await runInDurableObject(stub(), () => restore()); }
			} finally { carol.close(); }
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(pushes).toHaveLength(2);
		} finally { alice.close(); bob.close(); }
	});

	it('coalesces a grinding reader: one push at once, then after the wait the latest cursor of each room, none skipped', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('galice'), unique('gbob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			await setActivity(true);
			await setCoalesce(1_500);
			const relay = await subscribe(bob, 'grelay', 'relay', ['unread']);
			const thread = (await request(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Grind' })).result.room_id as string;
			expect((await request(bob, 'join', 'room_join', { room_id: thread })).error).toBeUndefined();
			const ids: string[] = [];
			for (let index = 0; index < 5; index++) ids.push((await post(alice, `m${index}`, { room_id: index === 3 ? thread : 'general', body: { text: `m${index}` } })).result.message_id);
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: ids[0] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			const started = Date.now();
			// Within the wait: three moves in general, one in the thread.
			for (const [room, id] of [['general', ids[1]], ['general', ids[2]], [thread, ids[3]], ['general', ids[4]]] as const) {
				bob.send({ method: 'activity', params: { room_id: room, read_message_id: id } });
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(pushes).toHaveLength(1);
			await vi.waitFor(() => expect(pushes).toHaveLength(3), { timeout: 5_000 });
			expect(Date.now() - started).toBeGreaterThanOrEqual(800);
			const reads = await Promise.all(pushes.map(async (push) => (await payloadOf(push, relay.browser)).read));
			// The intermediate counts and cursors of a room are skipped; no room's latest is.
			expect(reads).toEqual([
				{ room_id: 'general', read_message_id: ids[0] },
				{ room_id: thread, read_message_id: ids[3] },
				{ room_id: 'general', read_message_id: ids[4] },
			]);
			await new Promise((resolve) => setTimeout(resolve, 1_800));
			expect(pushes).toHaveLength(3);
		} finally { alice.close(); bob.close(); }
	}, 15_000);

	it('stops pushing a user\'s read cursors once their allowance for them is spent, and costs no SQL for the rest of the day', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('salice'), unique('sbob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			await setActivity(true);
			await setCoalesce(0);
			await subscribe(bob, 'srelay', 'relay', ['unread']);
			// One push left of the user's allowance.
			await runInDurableObject(stub(), (_instance, state) => {
				const day = new Date().toISOString().slice(0, 10);
				state.storage.sql.exec(
					"INSERT INTO principal_limits (scope, principal_key, level, level_ms, day, posts_day, registrations_day, uploads_day, updated_ms) VALUES ('push_recipient', ?, 0, 0, ?, 0, ?, 0, ?)",
					`user:${bobId}`, day, POLICY.unreadPushesPerRecipientDay - 1, Date.now());
			});
			const ids: string[] = [];
			for (let index = 0; index < 3; index++) ids.push((await post(alice, `s${index}`, { room_id: 'general', body: { text: `s${index}` } })).result.message_id);
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: ids[0] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: ids[1] } });
			// Spent, marked on the connection with the store's day: hibernation forgets nothing, and no claim follows.
			await vi.waitFor(async () => expect((await marksOf(bobId))[0]).toMatchObject({ left: 0, day: new Date().toISOString().slice(0, 10) }));
			await forgetMemory();
			const restore = await countClaims();
			try {
				bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: ids[2] } });
				await new Promise((resolve) => setTimeout(resolve, 200));
				expect(claimsCounted()).toBe(0);
			} finally { await runInDurableObject(stub(), () => restore()); }
			expect(pushes).toHaveLength(1);
		} finally { alice.close(); bob.close(); }
	});

	it('keeps the wait across hibernation: a read soon after a push waits out the window, not pushed at once', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('halice'), unique('hbob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			await setActivity(true);
			await setCoalesce(1_500);
			await subscribe(bob, 'hrelay', 'relay', ['unread']);
			const ids: string[] = [];
			for (let index = 0; index < 2; index++) ids.push((await post(alice, `h${index}`, { room_id: 'general', body: { text: `h${index}` } })).result.message_id);
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: ids[0] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			// Nothing waits, so no timer: hibernation would forget memory. The connection keeps when the next may go.
			const [mark] = await marksOf(bobId);
			expect(mark?.next).toBeGreaterThan(Date.now());
			await forgetMemory();
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: ids[1] } });
			await new Promise((resolve) => setTimeout(resolve, 400));
			expect(pushes).toHaveLength(1);
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
		} finally { alice.close(); bob.close(); }
	}, 15_000);

	it('pushes no cursor of a room the user has not joined, and sends a count alone with a Topic, a read without', async () => {
		const pushes = capturePushes();
		const [aliceId, bobId] = [unique('talice'), unique('tbob')];
		const alice = await signedIn(aliceId);
		const bob = await signedIn(bobId);
		try {
			await setActivity(true);
			await setCoalesce(0);
			const relay = await subscribe(bob, 'trelay', 'relay', ['unread']);
			await setIdle(bob, true);
			// A count up alone: Topic, so a later count replaces it at the push service.
			await post(alice, 'mention', { room_id: 'general', body: { text: 'hi', mentions: [bobId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].headers.get('topic')).toBe('unread');
			// A thread Bob has not joined: its cursor is not pushed (nor kept), only the count that came back to 0, with its Topic.
			const thread = (await request(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Unjoined' })).result.room_id as string;
			const inThread = (await post(alice, 'in-thread', { room_id: thread, body: { text: 'x' } })).result.message_id;
			bob.send({ method: 'activity', params: { room_id: thread, read_message_id: inThread } });
			await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5_000 });
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(pushes).toHaveLength(2);
			expect(await payloadOf(pushes[1], relay.browser)).toEqual({ push_id: 'relay', unread: 0 });
			expect(pushes[1].headers.get('topic')).toBe('unread');
			// A joined room's cursor: pushed with `read`, and no Topic, so each room's arrives.
			const inGeneral = (await post(alice, 'in-general', { room_id: 'general', body: { text: 'y' } })).result.message_id;
			bob.send({ method: 'activity', params: { room_id: 'general', read_message_id: inGeneral } });
			await vi.waitFor(() => expect(pushes).toHaveLength(3), { timeout: 5_000 });
			expect((await payloadOf(pushes[2], relay.browser)).read).toEqual({ room_id: 'general', read_message_id: inGeneral });
			expect(pushes[2].headers.get('topic')).toBeNull();
		} finally { alice.close(); bob.close(); }
	});
});

describe('push_unregister by kind (§4.9.1)', () => {
	it('removes all of the user\'s web push registrations by kind; with url, kind is ignored; neither is invalid_params', async () => {
		const userId = unique('unkind');
		const peer = await signedIn(userId);
		try {
			const [first, second, third] = [await subscribe(peer, 'k1'), await subscribe(peer, 'k2'), await subscribe(peer, 'k3')];
			// With url, the one registration goes, whatever kind says.
			expect((await request(peer, 'url-wins', 'push_unregister', { url: first.url, kind: 'webhook' })).result).toEqual({});
			expect((await subscriptionsOf(userId)).map((row) => row.url).sort()).toEqual([second.url, third.url].sort());
			// Neither: invalid_params, nothing removed.
			const neither = await request(peer, 'neither', 'push_unregister', {});
			expect(neither.error.code).toBe(-32602);
			expect(neither.error.message).toBe('push_unregister needs url, or kind to remove all of that kind');
			expect(await subscriptionsOf(userId)).toHaveLength(2);
			// A kind the user holds none of (or this server does not offer) removes nothing.
			expect((await request(peer, 'no-webhooks', 'push_unregister', { kind: 'webhook' })).result).toEqual({});
			expect((await request(peer, 'relay', 'push_unregister', { kind: 'relay' })).result).toEqual({});
			expect(await subscriptionsOf(userId)).toHaveLength(2);
			// The kind: all of the user's web push registrations, and only theirs.
			const otherId = unique('unkindother');
			const other = await signedIn(otherId);
			try {
				await subscribe(other, 'kother');
				expect((await request(peer, 'by-kind', 'push_unregister', { kind: 'webpush' })).result).toEqual({});
				expect(await subscriptionsOf(userId)).toEqual([]);
				expect(await subscriptionsOf(otherId)).toHaveLength(1);
			} finally { other.close(); }
		} finally { peer.close(); }
	});
});

describe('push limits over the socket', () => {
	it('limits push_register to registersPerUserMinute a user', async () => {
		const userId = unique('reg');
		const peer = await signedIn(userId);
		try {
			const browser = await testBrowser();
			const params = { kind: 'webpush', url: 'https://push.example.net/again', subscription_keys: { p256dh: browser.p256dh, auth: browser.auth } };
			for (let index = 0; index < POLICY.registersPerUserMinute; index++) {
				expect((await request(peer, `again-${index}`, 'push_register', params)).result).toEqual({ state: 'on' });
			}
			const limited = await request(peer, 'over', 'push_register', params);
			expect(limited.error.code).toBe(-32002);
			expect(limited.error.data.retry_after).toBeGreaterThan(0);
		} finally { peer.close(); }
	});

	it("wakes no one for a guest's mentions", async () => {
		const pushes = capturePushes();
		const [targetId, controlId, aliceId] = [unique('tara'), unique('cole'), unique('alice')];
		for (const userId of [targetId, controlId]) {
			const peer = await signedIn(userId);
			await subscribe(peer, userId);
			peer.close();
			await vi.waitFor(async () => expect(await idleOf(userId)).toEqual([]), { timeout: 5_000 });
		}
		const guest = await connect();
		const alice = await signedIn(aliceId);
		try {
			await guest.next();
			await request(guest, 'auth', 'auth', { scheme: 'guest' });
			await post(guest, 'guest-mention', { body: { text: 'hey', mentions: [targetId] } });
			await post(alice, 'control', { body: { text: 'hey', mentions: [controlId] } });
			await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 5_000 });
			expect(pushes[0].url).toContain(`/${controlId}-`);
		} finally { guest.close(); alice.close(); }
	});
});

describe('push subscriptions in the store', () => {
	const config = { push: { ...POLICY } };
	const DAY = 86_400_000;
	/** Moves the clock to the next UTC midday, so a test that counts per day can't cross midnight. */
	const atMidday = (clock: TestClock) => { clock.value = (Math.floor(clock.value / DAY) + 1) * DAY + DAY / 2; };
	const browserKeys = async () => {
		const browser = await testBrowser();
		return { p256dh: browser.p256dh, auth: browser.auth };
	};
	function registerUser(store: Store, clock: TestClock, userId: string): void {
		store.accounts.register({
			userId, name: cleanName(userId), userHandle: `handle-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
	}
	const claim = (store: Store, clock: TestClock, candidates: string[], roomId = 'general', senderId = 'sender') =>
		store.push!.claim({ senderId, roomId, candidates: candidates.map((userId) => ({ userId, reasons: WAKE_SCOPES.mentions })), now: clock.value });

	it('keeps subscriptionsPerUser per user, replacing the least recently registered; registrations are per user', async () => {
		const keys = await browserKeys();
		await withStore('push-cap', config, (store, clock, state) => {
			registerUser(store, clock, 'ann');
			registerUser(store, clock, 'ben');
			const url = (n: number) => `https://push.example.net/${n}`;
			for (let n = 0; n < POLICY.subscriptionsPerUser; n++) {
				store.push!.register({ userId: 'ann', url: url(n), ...keys, now: clock.value });
				clock.value += 1_000;
			}
			// Registering the oldest again, unchanged within a day, writes nothing: it stays the oldest.
			store.push!.register({ userId: 'ann', url: url(0), ...keys, now: clock.value });
			store.push!.register({ userId: 'ann', url: url(99), ...keys, now: clock.value });
			const urls = pushSubscriptionsOf(state, 'ann').map((row) => row.url);
			expect(urls).toHaveLength(POLICY.subscriptionsPerUser);
			expect(urls[0]).toBe(url(99));
			expect(urls).not.toContain(url(0));
			// A changed push_id is a change, even within a day; an absent one removes it.
			const of = (userId: string, n: number) => pushSubscriptionsOf(state, userId).find((row) => row.url === url(n));
			store.push!.register({ userId: 'ann', url: url(1), ...keys, pushId: 'one', now: clock.value });
			expect(of('ann', 1)?.pushId).toBe('one');
			store.push!.register({ userId: 'ann', url: url(1), ...keys, pushId: 'two', now: clock.value });
			expect(of('ann', 1)?.pushId).toBe('two');
			store.push!.register({ userId: 'ann', url: url(1), ...keys, now: clock.value });
			expect(of('ann', 1)).not.toHaveProperty('pushId');
			expect(() => store.push!.register({ userId: 'ann', url: url(1), ...keys, pushId: 'not ok' })).toThrow(/push_id/);
			// Ben registers the same endpoint: both hold it, each their own.
			store.push!.register({ userId: 'ben', url: url(99), ...keys, pushId: 'ben', now: clock.value });
			expect(pushSubscriptionsOf(state, 'ben').map((row) => row.url)).toEqual([url(99)]);
			expect(of('ann', 99)).toBeDefined();
			// Unregistering takes only the caller's own.
			store.push!.remove({ userId: 'ann', url: url(99) });
			expect(of('ann', 99)).toBeUndefined();
			expect(pushSubscriptionsOf(state, 'ben')).toHaveLength(1);
			// No identity, no subscription.
			expect(() => store.push!.register({ userId: 'guest_7', url: url(7), ...keys })).toThrow(/Sign in/);
		});
	});

	it('spends wake slots only on users with live registrations, and coalesces per user and room', async () => {
		const keys = await browserKeys();
		await withStore('push-slots', { push: { ...POLICY, wakesPerMessage: 2 } }, (store, clock, state) => {
			for (const userId of ['fay', 'gus', 'hal']) {
				registerUser(store, clock, userId);
				store.push!.register({ userId, url: `https://push.example.net/${userId}`, ...keys, now: clock.value });
			}
			const nobody = Array.from({ length: 10 }, (_, index) => `nobody_${index}`);
			const first = claim(store, clock, [...nobody, 'fay', 'gus', 'hal']);
			expect(first.subscriptions.map((row) => row.userId)).toEqual(['fay', 'gus']);
			// Fay and Gus were just woken for general; Hal takes the slot. Another room wakes them again.
			expect(claim(store, clock, ['fay', 'gus', 'hal']).subscriptions.map((row) => row.userId)).toEqual(['hal']);
			expect(claim(store, clock, ['fay'])).toEqual({ subscriptions: [], skipped: 0 });
			expect(claim(store, clock, ['fay'], 'thread').subscriptions.map((row) => row.userId)).toEqual(['fay']);
			clock.value += POLICY.coalesceSeconds * 1_000;
			expect(claim(store, clock, ['fay']).subscriptions.map((row) => row.userId)).toEqual(['fay']);
		});
	});

	it('charges pushes to pushesPerDay and each recipient, skipping the rest until the next UTC day', async () => {
		const keys = await browserKeys();
		await withStore('push-daily', { push: { ...POLICY, pushesPerDay: 3, coalesceSeconds: 1 } }, (store, clock, state) => {
			atMidday(clock);
			for (const userId of ['cy', 'di', 'ed']) {
				registerUser(store, clock, userId);
				for (const n of [1, 2]) store.push!.register({ userId, url: `https://push.example.net/${userId}/${n}`, ...keys, now: clock.value });
			}
			expect(claim(store, clock, [])).toEqual({ subscriptions: [], skipped: 0 });
			const first = claim(store, clock, ['cy', 'di', 'nobody']);
			expect(first.subscriptions).toHaveLength(3);
			expect(first.skipped).toBe(1);
			expect(store.push!.sentToday(clock.value)).toBe(3);
			clock.value += 1_000;
			expect(claim(store, clock, ['cy'])).toEqual({ subscriptions: [], skipped: 2 });
			clock.value += DAY;
			expect(claim(store, clock, ['cy'], 'general', 'sal').subscriptions).toHaveLength(2);
			expect(store.push!.sentToday(clock.value)).toBe(2);
		});
	});

	it('charges senders for every push claimed, delivered or not, and caps what one recipient gets a day', async () => {
		const keys = await browserKeys();
		await withStore('push-sender', { push: { ...POLICY, pushesPerSenderDay: 3, pushesPerRecipientDay: 3, coalesceSeconds: 1 } }, (store, clock, state) => {
			atMidday(clock);
			for (const userId of ['fi', 'gil', 'hu']) {
				registerUser(store, clock, userId);
				for (const n of [1, 2]) store.push!.register({ userId, url: `https://push.example.net/${userId}/${n}`, ...keys, now: clock.value });
			}
			// Claims are charged whether or not they are ever delivered, so
			// registrations that always fail cannot spend the server's day for a
			// sender: Sam's 3 pushes to Fi use up Sam's allowance and Fi's.
			expect(claim(store, clock, ['fi'], 'room-0', 'sam').subscriptions).toHaveLength(2);
			clock.value += 2_000;
			expect(claim(store, clock, ['fi'], 'room-1', 'sam')).toMatchObject({ subscriptions: [expect.anything()], skipped: 1 });
			clock.value += 2_000;
			// Fi has had 3 pushes today: no more, from anyone.
			expect(claim(store, clock, ['fi'], 'room-2', 'tess')).toMatchObject({ subscriptions: [], skipped: 2 });
			// Sam's claims reached the sender cap: Sam wakes no one more today.
			expect(claim(store, clock, ['gil'], 'general', 'sam')).toMatchObject({ subscriptions: [], skipped: 2 });
			expect(claim(store, clock, ['gil'], 'general', 'tess').subscriptions).toHaveLength(2);
			// One message cannot claim past the sender's allowance either: Hu's
			// two, then one of Gil's, and Uma's 3 are spent.
			expect(claim(store, clock, ['hu', 'gil'], 'room-3', 'uma')).toMatchObject({ subscriptions: [expect.anything(), expect.anything(), expect.anything()], skipped: 1 });
			// A new day restores both.
			clock.value += DAY;
			expect(claim(store, clock, ['fi'], 'room-0', 'sam').subscriptions).toHaveLength(2);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('forgets a gone registration by user, endpoint and keys, keeping a fresh one and other users\' own', async () => {
		const [old, fresh] = [await browserKeys(), await browserKeys()];
		await withStore('push-gone', config, (store, clock, state) => {
			registerUser(store, clock, 'ida');
			registerUser(store, clock, 'jon');
			const url = 'https://push.example.net/shared';
			store.push!.register({ userId: 'ida', url, ...old, now: clock.value });
			store.push!.register({ userId: 'jon', url, ...old, now: clock.value });
			// Ida's push came back gone: only her registration goes.
			store.push!.forgetSubscriptions([{ userId: 'ida', url, p256dh: old.p256dh }], clock.value);
			expect(pushSubscriptionsOf(state, 'ida')).toEqual([]);
			expect(pushSubscriptionsOf(state, 'jon')).toHaveLength(1);
			// Jon registered again with new keys before his gone push came back: the fresh one stays.
			store.push!.register({ userId: 'jon', url, ...fresh, now: clock.value });
			store.push!.forgetSubscriptions([{ userId: 'jon', url, p256dh: old.p256dh }], clock.value);
			expect(pushSubscriptionsOf(state, 'jon').map((row) => row.p256dh)).toEqual([fresh.p256dh]);
		});
	});

	it('keeps accounting safe when many users register one endpoint and it goes', async () => {
		const keys = await browserKeys();
		await withStore('push-shared-endpoint', config, (store, clock, state) => {
			const url = 'https://push.example.net/everyone';
			const users = Array.from({ length: 50 }, (_, index) => `many_${index}`);
			for (const userId of users) {
				registerUser(store, clock, userId);
				store.push!.register({ userId, url, ...keys, now: clock.value });
			}
			// Every user's 410 forgets that user's row alone, within its reservation.
			const claimed = claim(store, clock, users.slice(0, 32));
			expect(claimed.subscriptions).toHaveLength(POLICY.wakesPerMessage);
			store.push!.forgetSubscriptions(claimed.subscriptions, clock.value);
			store.push!.forgetSubscriptions([{ userId: users[49], url, p256dh: keys.p256dh }], clock.value);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			expect(users.filter((userId) => pushSubscriptionsOf(state, userId).length)).toHaveLength(50 - POLICY.wakesPerMessage - 1);
			// The store still takes work.
			expect(() => store.push!.register({ userId: users[0], url, ...keys, now: clock.value })).not.toThrow();
		});
	});

	it('skips registrations older than pushExpiryDays, refreshes them once a day, and cleanup deletes them', async () => {
		const keys = await browserKeys();
		await withStore('push-expiry', config, (store, clock, state) => {
			registerUser(store, clock, 'kit');
			registerUser(store, clock, 'lou');
			store.push!.register({ userId: 'kit', url: 'https://push.example.net/kit', ...keys, now: clock.value });
			store.push!.register({ userId: 'lou', url: 'https://push.example.net/lou', ...keys, now: clock.value });
			clock.value += (POLICY.pushExpiryDays - 1) * DAY;
			// Lou's browser connects again: more than a day on, the registration is refreshed.
			store.push!.register({ userId: 'lou', url: 'https://push.example.net/lou', ...keys, now: clock.value });
			clock.value += DAY + 1_000;
			expect(claim(store, clock, ['kit', 'lou']).subscriptions.map((row) => row.userId)).toEqual(['lou']);
			expect(pushSubscriptionsOf(state, 'kit')).toHaveLength(1);
			for (let run = 0; run < 3; run++) {
				store.lifecycle.runCleanup(clock.value);
				clock.value += 2_000;
			}
			expect(pushSubscriptionsOf(state, 'kit')).toEqual([]);
			expect(pushSubscriptionsOf(state, 'lou')).toHaveLength(1);
		});
	});

	it('mutes for seconds or until changed, skips muted and dnd users without a wake slot, and moves mutes with /rename', async () => {
		const keys = await browserKeys();
		await withStore('push-mute', { push: { ...POLICY, wakesPerMessage: 1 } }, (store, clock, state) => {
			for (const userId of ['mo', 'ned', 'dee']) {
				registerUser(store, clock, userId);
				store.push!.register({ userId, url: `https://push.example.net/${userId}`, ...keys, now: clock.value });
			}
			const muteOf = (userId: string) => store.reads.statusInputs(userId, clock.value).muteUntil;
			expect(store.accounts.setMute({ userId: 'mo', untilMs: clock.value + 90_500, now: clock.value })).toEqual({ changed: true, untilMs: clock.value + 90_500 });
			expect(muteOf('mo')).toBe(clock.value + 90_500);
			expect(store.accounts.setStatus({ userId: 'dee', choice: 'dnd', now: clock.value })).toEqual({ changed: true });
			expect(store.accounts.setStatus({ userId: 'dee', choice: 'dnd', now: clock.value })).toEqual({ changed: false });
			const first = claim(store, clock, ['mo', 'dee', 'ned']);
			expect(first.subscriptions.map((row) => row.userId)).toEqual(['ned']);
			// Neither took the one wake slot, and nothing was skipped for an allowance.
			expect(first.skipped).toBe(0);
			// It ends by itself, with no write; dnd lasts until changed.
			clock.value += 91_000;
			expect(muteOf('mo')).toBeUndefined();
			expect(claim(store, clock, ['dee', 'mo'], 'thread').subscriptions.map((row) => row.userId)).toEqual(['mo']);
			expect(store.accounts.setMute({ userId: 'mo', untilMs: MUTE_FOREVER, now: clock.value })).toEqual({ changed: true, untilMs: MUTE_FOREVER });
			expect(store.accounts.setMute({ userId: 'mo', untilMs: MUTE_FOREVER, now: clock.value })).toEqual({ changed: false, untilMs: MUTE_FOREVER });
			clock.value += 400 * 86_400_000;
			expect(muteOf('mo')).toBe(MUTE_FOREVER);
			// No identity, no mute and no status.
			expect(store.accounts.setMute({ userId: 'guest_3', untilMs: MUTE_FOREVER, now: clock.value })).toEqual({ changed: false });
			expect(store.accounts.setStatus({ userId: 'guest_3', choice: 'dnd', now: clock.value })).toEqual({ changed: false });
			store.accounts.setStatus({ userId: 'mo', choice: 'invisible', now: clock.value });
			store.reads.setRoomMute({ userId: 'mo', roomId: 'general', untilMs: MUTE_FOREVER, now: clock.value });
			store.accounts.rename({ from: 'mo', to: 'moe', now: clock.value });
			expect(store.reads.statusInputs('mo', clock.value)).toEqual({ choice: 'online', roomMutes: [] });
			expect(store.reads.statusInputs('moe', clock.value)).toEqual({ choice: 'invisible', muteUntil: MUTE_FOREVER, roomMutes: [{ roomId: 'general', untilMs: MUTE_FOREVER }] });
			store.accounts.purge({ userIds: ['moe'], now: clock.value });
			// The purged user_id is retired, and nothing of theirs is left.
			expect(() => registerUser(store, clock, 'moe')).toThrow('This account already exists');
			expect(store.reads.statusInputs('moe', clock.value)).toEqual({ choice: 'online', roomMutes: [] });
			expect(store.accounts.setMute({ userId: 'moe', untilMs: null, now: clock.value })).toEqual({ changed: false });
			// Back to the defaults, the row goes.
			store.accounts.setStatus({ userId: 'dee', choice: 'online', now: clock.value });
		});
	});

	it('keeps room mutes per user and room, capped, expiring, and checked for a thread\'s parent', async () => {
		const keys = await browserKeys();
		await withStore('push-room-mute', { push: { ...POLICY } }, (store, clock, state) => {
			registerUser(store, clock, 'rho');
			store.push!.register({ userId: 'rho', url: 'https://push.example.net/rho', ...keys, now: clock.value });
			const thread = store.messages.mutate({
				userId: 'rho', ipKey: 'ip-rho', requestId: 'thread', method: 'room_set', now: clock.value,
				identity: { user_id: 'rho' }, params: { parent_room_id: 'general', title: 'A thread' },
			}).result.room_id as string;
			expect(store.reads.setRoomMute({ userId: 'rho', roomId: 'general', untilMs: clock.value + 10_000, now: clock.value })).toEqual({ changed: true, untilMs: clock.value + 10_000 });
			// The parent's mute silences the thread, but for a mention, which gets through with only `mentions`.
			const reply = () => store.push!.claim({ senderId: 'sender', roomId: thread, candidates: [{ userId: 'rho', reasons: WAKE_SCOPES.replies }], now: clock.value });
			expect(reply()).toEqual({ subscriptions: [], skipped: 0 });
			const mentioned = store.push!.claim({ senderId: 'sender', roomId: thread, candidates: [{ userId: 'rho', reasons: WAKE_SCOPES.mentions | WAKE_SCOPES.replies }], now: clock.value });
			expect(mentioned.subscriptions.map((subscription) => subscription.reasons)).toEqual([WAKE_SCOPES.mentions]);
			expect(store.reads.setRoomMute({ userId: 'rho', roomId: 'general', untilMs: null, now: clock.value })).toEqual({ changed: true });
			expect(store.reads.setRoomMute({ userId: 'rho', roomId: 'general', untilMs: null, now: clock.value })).toEqual({ changed: false });
			// Unmuted, past the mention's coalescing window, the reply wakes.
			clock.value += POLICY.coalesceSeconds * 1_000;
			expect(reply().subscriptions).toHaveLength(1);
			// Up to the cap; past it, refused unless one ran out.
			for (let index = 0; index < MAX_ROOM_MUTES_PER_USER; index += 1) {
				expect(store.reads.setRoomMute({ userId: 'rho', roomId: `room-${index}`, untilMs: index === 0 ? clock.value + 1_000 : MUTE_FOREVER, now: clock.value }).changed).toBe(true);
			}
			expect(store.reads.setRoomMute({ userId: 'rho', roomId: 'extra', untilMs: MUTE_FOREVER, now: clock.value })).toEqual({ changed: false, refused: true });
			// Changing one held is no new row: allowed at the cap.
			expect(store.reads.setRoomMute({ userId: 'rho', roomId: 'room-1', untilMs: clock.value + 5_000, now: clock.value }).changed).toBe(true);
			expect(store.reads.expireRoomMutes('rho', clock.value)).toEqual({ expired: [], next: clock.value + 1_000 });
			clock.value += 2_000;
			expect(store.reads.setRoomMute({ userId: 'rho', roomId: 'extra', untilMs: MUTE_FOREVER, now: clock.value }).changed).toBe(true);
			expect(store.reads.statusInputs('rho', clock.value).roomMutes).toHaveLength(MAX_ROOM_MUTES_PER_USER);
			clock.value += 5_000;
			expect(store.reads.expireRoomMutes('rho', clock.value)).toEqual({ expired: ['room-1'] });
			expect(store.reads.expireRoomMutes('rho', clock.value)).toEqual({ expired: [] });
			expect(integer(state.storage.sql.exec("SELECT COUNT(*) AS count FROM room_mutes WHERE user_id = 'rho'").one().count)).toBe(MAX_ROOM_MUTES_PER_USER - 1);
			// Unmuting a room that no longer exists still works.
			expect(store.reads.setRoomMute({ userId: 'rho', roomId: 'room-5', untilMs: null, now: clock.value })).toEqual({ changed: true });
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('keeps joined only for admins and mods, wakes them for rooms they joined or a thread\'s parent, and checks the role again', async () => {
		const keys = await browserKeys();
		await withStore('push-joined', config, (store, clock, state) => {
			const roles: Record<string, string | undefined> = { ada: 'admin', mia: 'mod', lea: 'mod', rob: 'helper', uma: undefined };
			for (const [userId, role] of Object.entries(roles)) {
				registerUser(store, clock, userId);
				if (role) store.accounts.setRole({ userId, role, on: true, now: clock.value });
				store.push!.register({ userId, url: `https://push.example.net/${userId}`, ...keys, wake: WAKE_SCOPES.joined | WAKE_SCOPES.mentions, now: clock.value });
			}
			const wakeOf = (userId: string) => pushSubscriptionsOf(state, userId).map((row) => row.wake);
			expect(wakeOf('mia')).toEqual([['mentions', 'joined']]);
			expect(wakeOf('rob')).toEqual([['mentions']]);
			expect(wakeOf('uma')).toEqual([['mentions']]);
			expect(store.push!.joinedWakers(clock.value).sort()).toEqual(['ada', 'lea', 'mia']);
			store.rooms.changeMembership({ userId: 'lea', ipKey: 'ip-lea', roomId: 'general', join: false, now: clock.value });
			const joined = (roomId: string, userIds: string[], reasons: number = WAKE_SCOPES.joined) =>
				store.push!.claim({ senderId: 'sender', roomId, candidates: userIds.map((userId) => ({ userId, reasons })), now: clock.value }).subscriptions
					.map((row) => [row.userId, row.reasons]);
			// Lea left general; Rob and Uma never kept `joined`.
			expect(joined('general', ['ada', 'lea', 'mia', 'rob', 'uma'])).toEqual([['ada', WAKE_SCOPES.joined], ['mia', WAKE_SCOPES.joined]]);
			// A thread wakes the members of its parent; Uma, who made it, is in it but no moderator.
			const thread = store.messages.mutate({
				userId: 'uma', ipKey: 'ip-uma', requestId: 'joined-thread', method: 'room_set', now: clock.value,
				identity: { user_id: 'uma' }, params: { parent_room_id: 'general', title: 'A thread' },
			}).result.room_id as string;
			expect(joined(thread, ['lea', 'mia', 'uma'])).toEqual([['mia', WAKE_SCOPES.joined]]);
			// A room mute silences `joined` as it does every scope: the room's own, or for a thread its parent's.
			const elsewhere = store.messages.mutate({
				userId: 'uma', ipKey: 'ip-uma', requestId: 'joined-thread-2', method: 'room_set', now: clock.value,
				identity: { user_id: 'uma' }, params: { parent_room_id: 'general', title: 'Another thread' },
			}).result.room_id as string;
			store.reads.setRoomMute({ userId: 'ada', roomId: 'general', untilMs: MUTE_FOREVER, now: clock.value });
			expect(joined(elsewhere, ['ada'])).toEqual([]);
			store.reads.setRoomMute({ userId: 'ada', roomId: 'general', untilMs: null, now: clock.value });
			expect(joined(elsewhere, ['ada'])).toEqual([['ada', WAKE_SCOPES.joined]]);
			// Mia is a mod no more: her registration still keeps `joined`, but the claim reads her role as it is now.
			store.accounts.setRole({ userId: 'mia', role: 'mod', on: false, now: clock.value });
			clock.value += POLICY.coalesceSeconds * 1_000;
			expect(joined('general', ['mia'])).toEqual([]);
			// Qualifying otherwise as well, she is pushed for that alone.
			expect(joined('general', ['mia'], WAKE_SCOPES.joined | WAKE_SCOPES.mentions)).toEqual([['mia', WAKE_SCOPES.mentions]]);
			// Her next registration drops it.
			store.push!.register({ userId: 'mia', url: 'https://push.example.net/mia', ...keys, wake: WAKE_SCOPES.joined | WAKE_SCOPES.mentions, now: clock.value });
			expect(wakeOf('mia')).toEqual([['mentions']]);
			expect(store.push!.joinedWakers(clock.value).sort()).toEqual(['ada', 'lea']);
			// Expired registrations are not read.
			clock.value += POLICY.pushExpiryDays * DAY + 1;
			expect(store.push!.joinedWakers(clock.value)).toEqual([]);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('keeps joined pushes to their own recipient allowance and window, charging no sender, unless pushed for more', async () => {
		const keys = await browserKeys();
		const policy = { ...POLICY, pushesPerSenderDay: 2, pushesPerRecipientDay: 3, joinedPushesPerRecipientDay: 3, coalesceSeconds: 1, joinedCoalesceSeconds: 10 };
		await withStore('push-joined-budget', { push: policy }, (store, clock, state) => {
			atMidday(clock);
			registerUser(store, clock, 'mo');
			store.accounts.setRole({ userId: 'mo', role: 'mod', on: true, now: clock.value });
			store.push!.register({ userId: 'mo', url: 'https://push.example.net/mo', ...keys, wake: WAKE_SCOPES.joined | WAKE_SCOPES.mentions, now: clock.value });
			const push = (reasons: number, sender = 'sam') => store.push!.claim({ senderId: sender, roomId: 'general', candidates: [{ userId: 'mo', reasons }], now: clock.value });
			const counter = (scope: string, key: string) =>
				integer(state.storage.sql.exec("SELECT posts_day FROM principal_limits WHERE scope = ? AND principal_key = ?", scope, key).toArray()[0]?.posts_day ?? 0);
			expect(push(WAKE_SCOPES.joined).subscriptions.map((row) => row.reasons)).toEqual([WAKE_SCOPES.joined]);
			expect(counter('push_joined_recipient', 'user:mo')).toBe(1);
			expect(counter('push_recipient', 'user:mo')).toBe(0);
			expect(counter('push', 'user:sam')).toBe(0);
			expect(counter('push', 'global')).toBe(1);
			// For `joined` alone, the room waits joinedCoalesceSeconds; a mention, only coalesceSeconds.
			clock.value += 2_000;
			expect(push(WAKE_SCOPES.joined).subscriptions).toEqual([]);
			expect(push(WAKE_SCOPES.joined | WAKE_SCOPES.mentions).subscriptions.map((row) => row.reasons)).toEqual([WAKE_SCOPES.joined | WAKE_SCOPES.mentions]);
			// Pushed for a mention as well, it is charged as any push: to Sam and to Mo's own allowance.
			expect(counter('push', 'user:sam')).toBe(1);
			expect(counter('push_recipient', 'user:mo')).toBe(1);
			expect(counter('push_joined_recipient', 'user:mo')).toBe(1);
			// Sam's allowance spent, his messages still wake Mo for `joined`, up to Mo's 3.
			clock.value += 2_000;
			expect(push(WAKE_SCOPES.mentions, 'sam').subscriptions).toHaveLength(1);
			expect(counter('push', 'user:sam')).toBe(2);
			for (const expected of [1, 1, 0]) {
				clock.value += 10_000;
				expect(push(WAKE_SCOPES.joined, 'sam').subscriptions).toHaveLength(expected);
			}
			expect(counter('push_joined_recipient', 'user:mo')).toBe(3);
			// Mo's mentions keep their own allowance: 2 of 3 spent, the joined pushes none of it (Sam's is spent, so from Tess).
			clock.value += 2_000;
			expect(push(WAKE_SCOPES.mentions, 'tess').subscriptions).toHaveLength(1);
			// The coalescing rows stay until the longer window passes.
			clock.value += 5_000;
			store.lifecycle.runCleanup(clock.value);
			expect(integer(state.storage.sql.exec("SELECT COUNT(*) AS count FROM push_wakes WHERE user_id = 'mo'").one().count)).toBe(1);
			// /rename moves the joined allowance with the rest.
			store.accounts.rename({ from: 'mo', to: 'moe', now: clock.value });
			expect(counter('push_joined_recipient', 'user:moe')).toBe(3);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('counts unread on the recipient counter, zeroed by clearPushUnread and by a new UTC day, and moved with /rename', async () => {
		const keys = await browserKeys();
		await withStore('push-unread', { push: { ...POLICY, coalesceSeconds: 1 } }, (store, clock) => {
			atMidday(clock);
			registerUser(store, clock, 'uma');
			store.push!.register({ userId: 'uma', url: 'https://push.example.net/uma-1', ...keys, now: clock.value });
			store.push!.register({ userId: 'uma', url: 'https://push.example.net/uma-2', ...keys, now: clock.value });
			const unread = (userId = 'uma') => {
				clock.value += 2_000;
				return claim(store, clock, [userId]).subscriptions.map((row) => row.unread);
			};
			// One a push, whatever the registrations: each carries the same count.
			expect(unread()).toEqual([1, 1]);
			expect(unread()).toEqual([2, 2]);
			store.push!.clearUnread('uma', clock.value);
			expect(unread()).toEqual([1, 1]);
			// Zeroing a count of none changes nothing.
			store.push!.clearUnread('uma', clock.value);
			store.push!.clearUnread('uma', clock.value);
			expect(unread()).toEqual([1, 1]);
			// Only the day's count stands.
			atMidday(clock);
			expect(unread()).toEqual([1, 1]);
			store.accounts.rename({ from: 'uma', to: 'ume', now: clock.value });
			expect(unread('ume')).toEqual([2, 2]);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('moves subscriptions with /rename, push_id kept, and deletes them with /purge', async () => {
		const keys = await browserKeys();
		await withStore('push-rename', config, (store, clock, state) => {
			registerUser(store, clock, 'eve');
			store.push!.register({ userId: 'eve', url: 'https://push.example.net/eve', ...keys, pushId: 'eve-laptop', now: clock.value });
			expect(claim(store, clock, ['eve']).subscriptions).toHaveLength(1);
			store.accounts.rename({ from: 'eve', to: 'eva', now: clock.value });
			expect(pushSubscriptionsOf(state, 'eve')).toEqual([]);
			expect(pushSubscriptionsOf(state, 'eva')).toEqual([{ url: 'https://push.example.net/eve', userId: 'eva', ...keys, pushId: 'eve-laptop', wake: ['mentions', 'replies'] }]);
			// The wake time moved too: Eva is still coalesced in general.
			expect(claim(store, clock, ['eva'])).toEqual({ subscriptions: [], skipped: 0 });
			store.accounts.purge({ userIds: ['eva'], now: clock.value });
			expect(pushSubscriptionsOf(state, 'eva')).toEqual([]);
		});
	});
});
