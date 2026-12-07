import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect as open, exchange, request, status, until, type Frame, type Peer } from './helpers/socket';
import { pushSubscriptionsOf, type StoredPushSubscription } from './helpers/store';
import { testBrowser } from './helpers/webpush';
import { importWebhookSigningKey, verificationResponse } from '../src/webhook';
import type { Store } from '../src/store';

// Protocol version 10's push names, which version 11 renamed (§4.9), against
// the real Durable Object: the `server` frame carries only version 11's, and
// `push_register` reads only `subscription_keys` and `triggers`.

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const connect = () => open({ ip: `192.0.2.${nextIp++}` });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

type Runtime = {
	store: Store;
	issueSession(userId: string, origin: string, now: number): Promise<string>;
};

afterEach(() => {
	vi.restoreAllMocks();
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

describe('version 10\'s names', () => {
	it('are not in the server frame', async () => {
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

	it('in push_register: keys is a missing subscription_keys, and wake an unknown field', async () => {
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

	it('in a webhook\'s push_register: wake is an unknown field', async () => {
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

describe('version 11\'s names', () => {
	it('register with subscription_keys and triggers, push, and refuse triggers that select nothing', async () => {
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
});
