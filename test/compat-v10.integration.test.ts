import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect as open, exchange, request, status, until, type Frame, type Peer } from './helpers/socket';
import { pushSubscriptionsOf, type StoredPushSubscription } from './helpers/store';
import { decryptPush, testBrowser } from './helpers/webpush';
import { importWebhookSigningKey, verificationResponse } from '../src/webhook';
import type { Store } from '../src/store';

// compat_v10: the protocol version 10 shims, on with COMPAT_V10 (the default)
// and gone with COMPAT_V10=false, against the real Durable Object. Delete this
// file with the shims (docs/configuration.md, Version 10 clients).
// - The `server` frame also carries v10's `push.webpush.key` and `push.wake`.
// - `push_register` takes v10's `keys` and `wake` where `subscription_keys`
//   and `triggers` are absent.
// - A v10 `wake` that selects no trigger the user may push for meant "wake for
//   nothing": it removes the user's registration of that url.
// - A `push_register` with v10's names logs `compat_v10_client` and sends that
//   connection, once, a `~private` notice to update the app.

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const connect = () => open({ ip: `192.0.2.${nextIp++}` });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

type Runtime = {
	store: Store;
	issueSession(userId: string, origin: string, now: number): Promise<string>;
	config: { compatV10: boolean };
};

/** Sets COMPAT_V10 on the object as its configuration would (the variable is read once, at startup). */
function compat(on: boolean): Promise<void> {
	return runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as Runtime;
		runtime.config = { ...runtime.config, compatV10: on };
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	await compat(true);
});

async function register(userId: string, role?: string): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const { store } = instance as unknown as Runtime;
		store.accounts.register({
			userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
		if (role) store.accounts.setRole({ userId, role, on: true });
	});
}

/** A new connection signed in as a new registered user, with its `server` frames before and after the sign-in. */
async function signedIn(userId: string, role?: string): Promise<{ peer: Peer; server: Frame }> {
	await register(userId, role);
	const token = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).issueSession(userId, 'http://localhost:5173', Date.now()));
	const peer = await connect();
	let server = await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
	// A moderator's sign-in sends a new server frame, with `joined`.
	if (role) server = (await until(peer, (frame) => frame.method === 'server')).frame;
	return { peer, server };
}

function subscriptionsOf(userId: string): Promise<StoredPushSubscription[]> {
	return runInDurableObject(stub(), (_instance, state) => pushSubscriptionsOf(state, userId));
}

/** Captures every outbound fetch, answering 201. */
function capturePushes() {
	const pushes: { url: string; body: Uint8Array }[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input as RequestInfo, init as RequestInit);
		pushes.push({ url: request.url, body: new Uint8Array(await request.arrayBuffer()) });
		return new Response(null, { status: 201 });
	});
	return pushes;
}

/** A bot of a new owner, signed in, and a stand-in for its webhook url that passes verification. */
async function botWithEndpoint(): Promise<{ owner: Peer; bot: Peer; botId: string; endpointId: { value?: string } }> {
	const { peer: owner } = await signedIn(unique('owner'));
	const { skipped } = await exchange(owner, 'invite-bot', 'command', { room_id: 'general', body: { text: '/invite-bot' } });
	const notice = skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!;
	const token = notice.params.body.text.match(/```\n(apron_bot_[A-Za-z0-9_-]+)\n```/)![1];
	const bot = await open({ ip: `192.0.2.${nextIp++}`, origin: null });
	await bot.next();
	const botId = (await request(bot, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id;
	const endpointId: { value?: string } = {};
	const key = (await importWebhookSigningKey(env.WEBHOOK_SIGNING_KEY!)).publicKey;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const challenge = new Request(input as RequestInfo, init as RequestInit).headers.get('webhook-challenge');
		if (challenge === null || !endpointId.value) return new Response(null, { status: 202 });
		return new Response(null, { status: 204, headers: { 'webhook-challenge-response': await verificationResponse(key, endpointId.value, challenge) } });
	});
	return { owner, bot, botId, endpointId };
}

function hookOf(botId: string, url: string) {
	return runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId).find((hook) => hook.url === url));
}

const V11_WEBPUSH = { vapid_key: env.VAPID_PUBLIC_KEY, triggers: ['mentions', 'replies', 'private', 'unread'] };

describe('COMPAT_V10 on (the default)', () => {
	it('sends v10\'s webpush.key and the top-level wake beside the v11 fields', async () => {
		const peer = await connect();
		try {
			const push = (await peer.next()).params.push;
			expect(push.webpush).toEqual({ ...V11_WEBPUSH, key: env.VAPID_PUBLIC_KEY });
			expect(push.wake).toEqual(['mentions', 'replies', 'private']);
		} finally { peer.close(); }
		// A moderator's top-level wake lists `joined` too, as webpush.triggers does.
		const { peer: moderator, server } = await signedIn(unique('cmod'), 'mod');
		try {
			expect(server.params.push.webpush.triggers).toEqual(['mentions', 'replies', 'private', 'joined', 'unread']);
			// Version 10 had no `unread`: its wake lists the message triggers only.
			expect(server.params.push.wake).toEqual(['mentions', 'replies', 'private', 'joined']);
		} finally { moderator.close(); }
	});

	it('takes v10\'s keys and wake in push_register, and pushes to that registration', async () => {
		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const tennerId = unique('tenner');
		const { peer: tenner } = await signedIn(tennerId);
		const { peer: poster } = await signedIn(unique('poster'));
		try {
			const url = `https://push.example.net/v10/${crypto.randomUUID()}`;
			expect((await request(tenner, 'v10', 'push_register', { kind: 'webpush', url, keys, wake: ['mentions'], push_id: 'v10-phone' })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(tennerId)).map((row) => [row.url, row.p256dh, row.wake])).toEqual([[url, browser.p256dh, ['mentions']]]);
			// Delivered: a mention while the user is idle pushes to it.
			const pushes = capturePushes();
			expect((await status(tenner, { idle: 0 })).frame.result).toEqual({});
			const posted = await request(poster, 'mention', 'message', { room_id: 'general', body: { text: 'hi', mentions: [tennerId] } });
			await vi.waitFor(() => expect(pushes.filter((push) => push.url === url)).toHaveLength(1), { timeout: 5_000 });
			const payload = JSON.parse((await decryptPush(pushes.find((push) => push.url === url)!.body, browser)).plaintext);
			expect(payload).toMatchObject({ push_id: 'v10-phone', message: { message_id: posted.result.message_id, room_id: 'general' } });
			// The v11 names win where both are sent.
			expect((await request(tenner, 'both', 'push_register', { kind: 'webpush', url, subscription_keys: keys, keys: { p256dh: 'x', auth: 'y' }, triggers: ['replies'], wake: ['mentions'] })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(tennerId))[0].wake).toEqual(['replies']);
			// The errors of a v10 `wake` name it.
			expect((await request(tenner, 'bad-wake', 'push_register', { kind: 'webpush', url, keys, wake: 'mentions' })).error).toMatchObject({ code: -32602, message: 'wake must be an array of trigger names' });
		} finally { tenner.close(); poster.close(); }
	});

	it('removes the registration of a url on a v10 wake that selects nothing the user may push for: [], ["badge"], or ["joined"] from a non-moderator', async () => {
		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const userId = unique('wakeless');
		const { peer } = await signedIn(userId);
		const { peer: other } = await signedIn(unique('neighbour'));
		try {
			const url = `https://push.example.net/none/${crypto.randomUUID()}`;
			const kept = `https://push.example.net/kept/${crypto.randomUUID()}`;
			// Another user's registration of the same url, and this user's of another, stay.
			expect((await request(other, 'other', 'push_register', { kind: 'webpush', url, subscription_keys: keys })).result).toEqual({ state: 'on' });
			expect((await request(peer, 'kept', 'push_register', { kind: 'webpush', url: kept, keys })).result).toEqual({ state: 'on' });
			// At most registersPerUserMinute (10) registrations a user.
			for (const wake of [[], ['badge'], ['joined', 'badge', 'ext:x']]) {
				expect((await request(peer, 'add', 'push_register', { kind: 'webpush', url, keys, wake: ['mentions'] })).result).toEqual({ state: 'on' });
				expect((await subscriptionsOf(userId)).map((row) => row.url).sort()).toEqual([url, kept].sort());
				const reply = await request(peer, `none-${wake.join('-')}`, 'push_register', { kind: 'webpush', url, keys, wake });
				expect(reply.result, JSON.stringify(wake)).toEqual({ state: 'on' });
				expect((await subscriptionsOf(userId)).map((row) => row.url), JSON.stringify(wake)).toEqual([kept]);
			}
			// One that is not registered is already gone: the same answer.
			expect((await request(peer, 'none-again', 'push_register', { kind: 'webpush', url, keys, wake: [] })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(userId)).map((row) => row.url)).toEqual([kept]);
			// v11's `triggers` that select nothing stay refused, and change nothing.
			const refused = await request(peer, 'v11-none', 'push_register', { kind: 'webpush', url: kept, subscription_keys: keys, triggers: [] });
			expect(refused.error).toMatchObject({ code: -32602, message: 'triggers does not select a trigger that this server supports for webpush' });
			expect((await subscriptionsOf(userId)).map((row) => row.url)).toEqual([kept]);
		} finally { peer.close(); other.close(); }
	});

	it('keeps a moderator\'s v10 wake of ["joined"], which selects a trigger they may push for', async () => {
		const browser = await testBrowser();
		const moderatorId = unique('wmod');
		const { peer } = await signedIn(moderatorId, 'mod');
		try {
			const url = `https://push.example.net/joined/${crypto.randomUUID()}`;
			expect((await request(peer, 'joined', 'push_register', { kind: 'webpush', url, keys: { p256dh: browser.p256dh, auth: browser.auth }, wake: ['joined'] })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(moderatorId)).map((row) => [row.url, row.wake])).toEqual([[url, ['joined']]]);
			expect((await request(peer, 'unregister', 'push_unregister', { url })).result).toEqual({});
		} finally { peer.close(); }
	});

	it('tells a connection that registers with v10\'s names to update, once, after the result, and logs it', async () => {
		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const isNotice = (frame: Frame) => frame.method === 'message' && frame.params.from.user_id === '~private' && !frame.params.message_id;
		const userId = unique('oldapp');
		const { peer } = await signedIn(userId);
		const { peer: again } = await signedIn(unique('oldapp2'));
		const logged = vi.spyOn(console, 'log');
		const events = () => logged.mock.calls.map(([line]) => { try { return JSON.parse(String(line)); } catch { return undefined; } }).filter((entry) => entry?.event === 'compat_v10_client');
		try {
			const url = `https://push.example.net/notice/${crypto.randomUUID()}`;
			// Version 11's names: no notice, and nothing logged.
			expect((await request(peer, 'v11', 'push_register', { kind: 'webpush', url, subscription_keys: keys, triggers: ['mentions'] })).result).toEqual({ state: 'on' });
			// Version 10's `keys` alone: the result, then the notice.
			const v10 = await exchange(peer, 'v10-keys', 'push_register', { kind: 'webpush', url, keys, triggers: ['mentions'] });
			expect(v10.frame.result).toEqual({ state: 'on' });
			expect(v10.skipped.filter(isNotice)).toEqual([]);
			const notice = (await until(peer, isNotice)).frame;
			expect(notice.params.body.text).toMatch(/older version of the Apron protocol/);
			expect(notice.params.room_id).toBeUndefined();
			expect(events()).toEqual([{ event: 'compat_v10_client', user: userId }]);
			// Once a connection: `wake` again sends none.
			expect((await request(peer, 'v10-wake', 'push_register', { kind: 'webpush', url, keys, wake: ['mentions'] })).result).toEqual({ state: 'on' });
			const after = await exchange(peer, 'unregister', 'push_unregister', { url });
			expect(after.skipped.filter(isNotice)).toEqual([]);
			expect(events()).toHaveLength(1);
			// A v10 `wake` that selects nothing, which removes the registration, tells another connection too.
			expect((await request(again, 'v10-none', 'push_register', { kind: 'webpush', url, keys, wake: [] })).result).toEqual({ state: 'on' });
			expect((await until(again, isNotice)).frame.params.body.text).toBe(notice.params.body.text);
			expect(events()).toHaveLength(2);
		} finally { peer.close(); again.close(); }
	});

	it('takes v10\'s wake for a webhook\'s triggers', async () => {
		const { owner, bot, botId, endpointId } = await botWithEndpoint();
		try {
			const url = `https://bot.example/v10/${crypto.randomUUID()}`;
			const reply = await request(bot, 'hook', 'push_register', { kind: 'webhook', url, wake: ['replies'] });
			endpointId.value = reply.result.endpoint_id;
			expect((await hookOf(botId, url))?.triggers).toBe(2);
			// A webhook is a version 11 kind: a v10 wake that selects nothing is refused, naming it.
			expect((await request(bot, 'hook-none', 'push_register', { kind: 'webhook', url, wake: ['ext:x'] })).error).toMatchObject({ code: -32602, message: 'wake does not select a trigger that this server supports for webhooks' });
			expect((await hookOf(botId, url))?.triggers).toBe(2);
			expect((await request(bot, 'unregister', 'push_unregister', { url })).result).toEqual({});
		} finally { owner.close(); bot.close(); }
	});
});

describe('COMPAT_V10=false', () => {
	it('sends no v10 field in the server frame', async () => {
		await compat(false);
		const peer = await connect();
		try {
			const push = (await peer.next()).params.push;
			expect(push.webpush).toEqual(V11_WEBPUSH);
			expect(push).not.toHaveProperty('wake');
			expect(Object.keys(push).sort()).toEqual(['webhook', 'webpush']);
		} finally { peer.close(); }
		const { peer: moderator, server } = await signedIn(unique('cmod'), 'mod');
		try {
			expect(server.params.push.webpush).toEqual({ ...V11_WEBPUSH, triggers: ['mentions', 'replies', 'private', 'joined', 'unread'] });
			expect(server.params.push).not.toHaveProperty('wake');
		} finally { moderator.close(); }
	});

	it('refuses v10\'s keys as a missing subscription_keys, and ignores its wake', async () => {
		await compat(false);
		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const userId = unique('nov10');
		const { peer } = await signedIn(userId);
		try {
			const url = `https://push.example.net/off/${crypto.randomUUID()}`;
			// Two bad requests, below the repeated-violation close.
			for (const params of [{ keys, wake: ['mentions'] }, { keys, wake: [] }]) {
				const reply = await request(peer, 'v10', 'push_register', { kind: 'webpush', url, ...params });
				expect(reply.error, JSON.stringify(params)).toMatchObject({ code: -32602, message: 'subscription_keys must be an object' });
			}
			expect(await subscriptionsOf(userId)).toEqual([]);
			// `wake` is an unknown field: a registration with it pushes for the defaults,
			// and one whose `wake` selects nothing is kept, not removed.
			expect((await request(peer, 'wake-only', 'push_register', { kind: 'webpush', url, subscription_keys: keys, wake: ['private'] })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(userId)).map((row) => [row.url, row.wake])).toEqual([[url, ['mentions', 'replies']]]);
			expect((await request(peer, 'wake-none', 'push_register', { kind: 'webpush', url, subscription_keys: keys, wake: [] })).result).toEqual({ state: 'on' });
			expect((await subscriptionsOf(userId)).map((row) => [row.url, row.wake])).toEqual([[url, ['mentions', 'replies']]]);
		} finally { peer.close(); }
	});

	it('ignores v10\'s wake for a webhook', async () => {
		await compat(false);
		const { owner, bot, botId, endpointId } = await botWithEndpoint();
		try {
			const url = `https://bot.example/off/${crypto.randomUUID()}`;
			const reply = await request(bot, 'hook', 'push_register', { kind: 'webhook', url, wake: ['ext:x'] });
			endpointId.value = reply.result.endpoint_id;
			// The defaults: mentions, replies and private.
			expect((await hookOf(botId, url))?.triggers).toBe(7);
			expect((await request(bot, 'unregister', 'push_unregister', { url })).result).toEqual({});
		} finally { owner.close(); bot.close(); }
	});
});

describe('version 11, whatever COMPAT_V10 says', () => {
	for (const on of [true, false]) {
		it(`registers with subscription_keys and triggers, pushes, and refuses triggers that select nothing (COMPAT_V10=${on})`, async () => {
			await compat(on);
			const browser = await testBrowser();
			const keys = { p256dh: browser.p256dh, auth: browser.auth };
			const userId = unique('eleven');
			const { peer } = await signedIn(userId);
			const { peer: poster } = await signedIn(unique('poster'));
			try {
				const url = `https://push.example.net/v11/${crypto.randomUUID()}`;
				expect((await request(peer, 'v11', 'push_register', { kind: 'webpush', url, subscription_keys: keys, triggers: ['mentions', 'ext:x'] })).result).toEqual({ state: 'on' });
				expect((await subscriptionsOf(userId)).map((row) => [row.url, row.wake])).toEqual([[url, ['mentions']]]);
				for (const triggers of [[], ['joined']]) {
					const refused = await request(peer, 'v11-none', 'push_register', { kind: 'webpush', url, subscription_keys: keys, triggers });
					expect(refused.error, JSON.stringify(triggers)).toMatchObject({ code: -32602, message: 'triggers does not select a trigger that this server supports for webpush' });
				}
				expect((await subscriptionsOf(userId)).map((row) => row.url)).toEqual([url]);
				const pushes = capturePushes();
				expect((await status(peer, { idle: 0 })).frame.result).toEqual({});
				await request(poster, 'mention', 'message', { room_id: 'general', body: { text: 'hi', mentions: [userId] } });
				await vi.waitFor(() => expect(pushes.filter((push) => push.url === url)).toHaveLength(1), { timeout: 5_000 });
				expect((await request(peer, 'unregister', 'push_unregister', { url })).result).toEqual({});
				expect(await subscriptionsOf(userId)).toEqual([]);
			} finally { peer.close(); poster.close(); }
		}, 20_000);
	}
});
