import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';
import { base64Decode, importWebhookSigningKey, verificationResponse, verifyWebhookSignature, WEBHOOK_LIMITS } from '../src/webhook';
import { dayFor } from '../src/store/rows';
import { sqliteOf } from '../src/store/open';
import { testBrowser } from './helpers/webpush';
import type { Store } from '../src/store';
import { cleanName } from '../src/content/user';

// Push kind `webhook` (protocol §4.9.4) against the real Durable Object: a
// bot registers its URL, the server verifies it, calls it on a mention or a
// reply, whether or not the bot has a connection open, and runs the frames it
// answers with.
// Every outbound request is caught by a stand-in endpoint (`endpoint`) that
// answers verifications as a Standard Webhooks consumer would.

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const connect = (origin: string | null = 'http://localhost:5173') => open({ ip: `198.51.100.${nextIp++}`, origin });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

type Runtime = {
	store: Store;
	issueSession(userId: string, origin: string, now: number): Promise<string>;
	webhookRetryDelaysMs: readonly number[];
	config: { webhook?: unknown };
};

async function register(userId: string): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		(instance as unknown as Runtime).store.accounts.register({
			userId, name: cleanName(`Name of ${userId}`), userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
	});
}

async function signedIn(userId: string): Promise<Peer> {
	await register(userId);
	const token = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).issueSession(userId, 'http://localhost:5173', Date.now()));
	const peer = await connect();
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
	return peer;
}

async function command(peer: Peer, id: string, text: string): Promise<{ frame: Frame; notice?: Frame }> {
	const { frame, skipped } = await exchange(peer, id, 'command', { room_id: 'general', body: { text } });
	return { frame, notice: skipped.find((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private') };
}

/** The owner's bot: its token, and a connection signed in with it. */
async function botOf(owner: Peer): Promise<{ token: string; peer: Peer; botId: string }> {
	const minted = await command(owner, 'invite-bot', '/invite-bot');
	const token = minted.notice!.params.body.text.match(/```\n(apron_bot_[A-Za-z0-9_-]+)\n```/)![1];
	const peer = await connect(null);
	await peer.next();
	const you = (await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you;
	expect(you.roles).toEqual(['bot']);
	return { token, peer, botId: you.user_id };
}

/**
 * A registered user an admin made a bot (`/role <user_id> bot`): it holds a
 * role, so it posts under the trusted limits, unlike an owner's bot.
 */
async function roleBot(): Promise<{ peer: Peer; botId: string }> {
	const botId = unique('rolebot');
	// An invite token, as `/invite-token` keeps it: only its SHA-256.
	const token = `apron_invite_${'A'.repeat(11)}${crypto.randomUUID().replace(/-/g, '')}`;
	const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
	await runInDurableObject(stub(), async (instance, state) => {
		const runtime = instance as unknown as Runtime;
		runtime.store.accounts.createInvited({ userId: botId, name: cleanName(`${botId} bot`), now: Date.now(), ipKey: `ip-${botId}` });
		runtime.store.accounts.setRole({ userId: botId, role: 'bot' });
		await state.storage.put(`invite-token:${digest}`, { v: 1, userId: botId });
		await state.storage.put(`invite:${botId}`, { v: 1, tokenKey: `invite-token:${digest}` });
	});
	const peer = await connect(null);
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you).toMatchObject({ user_id: botId, roles: ['bot'] });
	return { peer, botId };
}

/** Waits until the object counts none of a user's connections, once they closed. */
async function disconnected(userId: string): Promise<void> {
	await vi.waitFor(async () => {
		const open = await runInDurableObject(stub(), (_instance, state) => state.getWebSockets()
			.filter((socket) => socket.readyState === 1)
			.map((socket) => socket.deserializeAttachment() as { userId?: string; closing?: boolean })
			.filter((attachment) => attachment.userId === userId && !attachment.closing).length);
		expect(open).toBe(0);
	});
}

type Hit = { url: string; headers: Headers; body: string; json: any };
/** A call, not a verification (which is a webhook notification too, with a challenge), nor an error call. */
const isCall = (hit: Hit) => hit.json?.method === 'webhook' && hit.headers.get('webhook-challenge') === null && hit.json.params.errors === undefined;
/** An error call (§4.9.4): a webhook call with `errors`. */
const isErrorCall = (hit: Hit) => hit.json?.method === 'webhook' && hit.json.params.errors !== undefined;
type FrameRunner = { runWebhookFrames(hook: unknown, identity: unknown, text: string, until: number, rooms?: string[], messages?: number): Promise<void> };

/**
 * A stand-in for every outbound request: verifications are answered with
 * the right `webhook-challenge-response` (unless `answer` says otherwise),
 * and calls with what `respond` returns.
 */
function endpoint(options: {
	endpointId?: () => string | undefined;
	answer?: (hit: Hit) => string | null;
	respond?: (hit: Hit) => Response | Promise<Response>;
} = {}) {
	const hits: Hit[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input as RequestInfo, init as RequestInit);
		const body = await request.text();
		let json: any;
		try { json = JSON.parse(body); } catch { json = undefined; }
		const hit = { url: request.url, headers: request.headers, body, json };
		hits.push(hit);
		const challenge = request.headers.get('webhook-challenge');
		if (challenge !== null) {
			const id = options.endpointId?.();
			const answer = options.answer ? options.answer(hit) : id ? await verificationResponse(await publicKey(), id, challenge) : null;
			return new Response(null, { status: 204, headers: answer ? { 'webhook-challenge-response': answer } : {} });
		}
		return options.respond ? options.respond(hit) : new Response(null, { status: 202 });
	});
	return hits;
}

let cachedKey: Uint8Array<ArrayBuffer> | undefined;
/** The server's signing public key, as `server.push.webhook.signature_keys` advertises it. */
async function publicKey(): Promise<Uint8Array<ArrayBuffer>> {
	return cachedKey ??= (await importWebhookSigningKey(env.WEBHOOK_SIGNING_KEY!)).publicKey;
}

/** Registers the bot's webhook over its connection and waits for it to be verified. */
async function registered(bot: Peer, botId: string, url: string, params: Record<string, unknown> = {}, respond?: (hit: Hit) => Response | Promise<Response>): Promise<{ endpointId: string; hits: Hit[] }> {
	let endpointId: string | undefined;
	const hits = endpoint({ endpointId: () => endpointId, ...(respond ? { respond } : {}) });
	const reply = await request(bot, `register-${crypto.randomUUID()}`, 'push_register', { kind: 'webhook', url, ...params });
	expect(reply.result).toMatchObject({ endpoint_id: expect.stringMatching(/^wh_[A-Za-z0-9_-]+$/), state: 'verifying' });
	endpointId = reply.result.endpoint_id;
	await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
	return { endpointId: endpointId!, hits };
}

/** A bot's registration of `url`, as stored (polling over push_register would spend its registrations a minute). */
function hookOf(botId: string, url: string) {
	return runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId).find((hook) => hook.url === url));
}

/** Another connection signed in with the bot's token. */
async function again(token: string): Promise<Peer> {
	const peer = await connect(null);
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.roles).toEqual(['bot']);
	return peer;
}

afterEach(() => { vi.restoreAllMocks(); });
// Retries after milliseconds, not seconds: a first challenge often comes before the test has read the endpoint_id.
beforeEach(async () => {
	await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [50, 50]; });
});

describe('server frame (v11)', () => {
	it('announces apron 11 with each push kind\'s own configuration', async () => {
		const peer = await connect();
		try {
			const server = await peer.next();
			expect(server.params.apron).toBe(11);
			const push = server.params.push;
			expect(push.webpush).toMatchObject({ vapid_key: env.VAPID_PUBLIC_KEY, triggers: ['mentions', 'replies', 'private', 'unread'] });
			const key = await importWebhookSigningKey(env.WEBHOOK_SIGNING_KEY!);
			// `records` with ext:remote (REMOTE_SELF, which vitest.config.ts sets): only a link registers it.
			expect(push.webhook).toEqual({ signature_keys: [key.publicText], triggers: ['mentions', 'replies', 'private', 'joined', 'reactions', 'records'], modes: ['full', 'thin'] });
			expect(push.webhook.signature_keys[0]).toMatch(/^whpk_[A-Za-z0-9+/]{43}=$/);
		} finally { peer.close(); }
	});

	it('refuses webpush triggers that select none it supports for the user, which used to push for nothing', async () => {
		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const lists = [[], ['ext:x'], ['joined'], ['records'], ['reactions'], ['reactions', 'records']];
		// Two bad requests per connection, below the repeated-violation close.
		for (let index = 0; index < lists.length; index += 2) {
			const peer = await signedIn(unique('wakeless'));
			try {
				for (const triggers of lists.slice(index, index + 2)) {
					const reply = await request(peer, `triggers-${triggers.join('-')}`, 'push_register', { kind: 'webpush', url: `https://push.example.net/w/${crypto.randomUUID()}`, subscription_keys: keys, triggers });
					expect(reply.error?.code, JSON.stringify(triggers)).toBe(-32602);
				}
				expect((await request(peer, 'triggers-ok', 'push_register', { kind: 'webpush', url: `https://push.example.net/w/${crypto.randomUUID()}`, subscription_keys: keys, triggers: ['joined', 'mentions'] })).result).toEqual({ state: 'on' });
			} finally { peer.close(); }
		}
	});
});

describe('webhook registration', () => {
	it('takes a webhook from bots only, with a public https url, supported triggers and mode', async () => {
		const ownerId = unique('hookowner');
		const owner = await signedIn(ownerId);
		const { peer: bot, token } = await botOf(owner);
		endpoint();
		try {
			// A person, the owner included, is denied.
			expect((await request(owner, 'person', 'push_register', { kind: 'webhook', url: 'https://bot.example/apron' })).error.code).toBe(-32001);
			const cases: Array<[string, Record<string, unknown>, number]> = [
				['plain http', { url: 'http://bot.example/apron' }, -32602],
				['an IP literal', { url: 'https://10.0.0.1/apron' }, -32602],
				['an internal host', { url: 'https://bot.internal/apron' }, -32602],
				['a port', { url: 'https://bot.example:8443/apron' }, -32602],
				['empty triggers', { url: 'https://bot.example/apron', triggers: [] }, -32602],
				['only unknown triggers', { url: 'https://bot.example/apron', triggers: ['records', 'ext:x'] }, -32602],
				['only web push\'s unread', { url: 'https://bot.example/apron', triggers: ['unread'] }, -32602],
				['an unknown mode', { url: 'https://bot.example/apron', mode: 'mail' }, -32602],
				['a long url', { url: `https://bot.example/${'x'.repeat(600)}` }, -32003],
			];
			// Two bad requests per connection, below the repeated-violation close.
			for (let index = 0; index < cases.length; index += 2) {
				const peer = await again(token);
				try {
					for (const [label, params, code] of cases.slice(index, index + 2)) {
						expect((await request(peer, `bad-${label}`, 'push_register', { kind: 'webhook', ...params })).error?.code, label).toBe(code);
					}
				} finally { peer.close(); }
			}
			// Any public host: PUSH_HOSTS names push services, not bots.
			const reply = await request(bot, 'good', 'push_register', { kind: 'webhook', url: 'https://bot.example/apron' });
			expect(reply.result).toEqual({ endpoint_id: expect.stringMatching(/^wh_[A-Za-z0-9_-]{16}$/), state: 'verifying' });
			expect(reply.result.endpoint_id).not.toContain('.');
			// Unregistering removes it; an unknown url is already gone.
			expect((await request(bot, 'unregister', 'push_unregister', { url: 'https://bot.example/apron' })).result).toEqual({});
			expect((await request(bot, 'unregister-again', 'push_unregister', { url: 'https://bot.example/apron' })).result).toEqual({});
		} finally { owner.close(); bot.close(); }
	});

	it('takes a loopback url only under a WEBHOOK_DEV_URLS prefix, for local development', async () => {
		const owner = await signedIn(unique('hookdev'));
		const { peer: bot, botId } = await botOf(owner);
		const setDevUrls = (urls: string[]) => runInDurableObject(stub(), (instance) => {
			(instance as unknown as { config: { webhookDevUrls: readonly string[] } }).config.webhookDevUrls = urls;
		});
		try {
			endpoint();
			// Off by default: a loopback url is refused like any internal one.
			expect((await request(bot, 'dev-off', 'push_register', { kind: 'webhook', url: 'http://localhost:8787/apron' })).error.code).toBe(-32602);
			await setDevUrls(['http://localhost:8787/']);
			// Another port, or another loopback host, is still refused.
			expect((await request(bot, 'dev-port', 'push_register', { kind: 'webhook', url: 'http://localhost:8788/apron' })).error.code).toBe(-32602);
			const { hits } = await registered(bot, botId, 'http://localhost:8787/apron');
			expect(hits.some((hit) => hit.url === 'http://localhost:8787/apron' && hit.headers.get('webhook-challenge') !== null)).toBe(true);
		} finally {
			await setDevUrls([]);
			bot.close();
			owner.close();
		}
	});

	it('verifies the url after the result with a signed challenge, keeping the endpoint_id when registered again', async () => {
		const owner = await signedIn(unique('verifier'));
		const { peer: bot, botId } = await botOf(owner);
		try {
			const url = `https://bot.example/verify/${crypto.randomUUID()}`;
			const { endpointId, hits } = await registered(bot, botId, url, { triggers: ['mentions'] });
			const verification = hits.find((hit) => hit.headers.get('webhook-challenge') !== null)!;
			expect(verification.url).toBe(url);
			// Signed as calls are: v2a over endpoint_id.msg_id.timestamp.body.
			const id = verification.headers.get('webhook-id')!;
			expect(id).toMatch(/^msg_[A-Za-z0-9_-]+$/);
			const timestamp = Number(verification.headers.get('webhook-timestamp'));
			expect(Math.abs(timestamp - Date.now() / 1000)).toBeLessThan(60);
			expect(base64Decode(verification.headers.get('webhook-challenge')!)?.byteLength).toBe(32);
			expect(await verifyWebhookSignature([await publicKey()], endpointId, id, timestamp, verification.body, verification.headers.get('webhook-signature')!)).toBe(true);
			// Its body is a webhook notification with only server and you: no attempt, no token, no records.
			expect(verification.json).toEqual({ method: 'webhook', params: { server: 'wss://demo.test/ws', you: { user_id: botId, name: expect.any(String), roles: ['bot'] } } });
			// Registering again keeps the endpoint_id and returns the state, verifying nothing again.
			const before = hits.length;
			const again = await request(bot, 'again', 'push_register', { kind: 'webhook', url, triggers: ['mentions'] });
			expect(again.result).toEqual({ endpoint_id: endpointId, state: 'on' });
			expect(hits.length).toBe(before);
		} finally { owner.close(); bot.close(); }
	});

	it('marks a url that answers the challenge wrongly failing, with why, and verifies again when registered again, failing until it passes', async () => {
		const owner = await signedIn(unique('wrong'));
		const { peer: bot, botId } = await botOf(owner);
		try {
			const url = `https://bot.example/wrong/${crypto.randomUUID()}`;
			let right = false;
			let endpointId: string | undefined;
			endpoint({ answer: (hit) => right ? null : hit.headers.get('webhook-challenge'), endpointId: () => endpointId });
			const reply = await request(bot, 'register', 'push_register', { kind: 'webhook', url });
			endpointId = reply.result.endpoint_id;
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('failing'));
			// `<subject>: <reason>`, with no time in it (§4.9.1).
			const why = 'verification: webhook-challenge-response does not answer the challenge for this endpoint_id';
			expect((await hookOf(botId, url))?.reason).toBe(why);
			// The state and why, as registering again returns them; while failing, that verifies again,
			// and the state stays `failing` until the verification passes (§4.9.1).
			const failing = await request(bot, 'failing', 'push_register', { kind: 'webhook', url });
			expect(failing.result).toEqual({ endpoint_id: endpointId, state: 'failing', reason: why });
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(await hookOf(botId, url)).toMatchObject({ state: 'failing', reason: why });
			right = true;
			vi.restoreAllMocks();
			endpoint({ endpointId: () => endpointId });
			const retried = await request(bot, 'retry', 'push_register', { kind: 'webhook', url });
			expect(retried.result).toEqual({ endpoint_id: endpointId, state: 'failing', reason: why });
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
			// Passed: `on`, with no reason (§4.9.1).
			expect((await request(bot, 'kept', 'push_register', { kind: 'webhook', url })).result).toEqual({ endpoint_id: endpointId, state: 'on' });
			expect((await hookOf(botId, url))?.reason).toBeUndefined();
		} finally { owner.close(); bot.close(); }
	});

	it('keeps why a verification failed while it is retried, as `verification: ...`', async () => {
		const owner = await signedIn(unique('slowverify'));
		const { peer: bot, botId } = await botOf(owner);
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [60_000, 60_000]; });
		try {
			const url = `https://bot.example/slow/${crypto.randomUUID()}`;
			const hits = endpoint({ answer: () => null });
			vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input as RequestInfo, init as RequestInit);
				hits.push({ url: request.url, headers: request.headers, body: '', json: undefined });
				return new Response('down', { status: 503 });
			});
			const reply = await request(bot, 'register', 'push_register', { kind: 'webhook', url });
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.reason).toBe('verification: HTTP 503 from the URL'));
			expect((await hookOf(botId, url))?.state).toBe('verifying');
			const again = await request(bot, 'again', 'push_register', { kind: 'webhook', url });
			expect(again.result).toEqual({ endpoint_id: reply.result.endpoint_id, state: 'verifying', reason: 'verification: HTTP 503 from the URL' });
		} finally { owner.close(); bot.close(); }
	});

	it('verifies again when registered again while still verifying', async () => {
		const owner = await signedIn(unique('reverify'));
		const { peer: bot, botId } = await botOf(owner);
		// The first verification's retry is far off: the registration stays `verifying` meanwhile.
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [60_000, 60_000]; });
		try {
			const url = `https://bot.example/reverify/${crypto.randomUUID()}`;
			let endpointId: string | undefined;
			let known = false;
			const hits = endpoint({ endpointId: () => known ? endpointId : undefined });
			const challenges = () => hits.filter((hit) => hit.headers.get('webhook-challenge') !== null);
			endpointId = (await request(bot, 'register', 'push_register', { kind: 'webhook', url })).result.endpoint_id;
			await vi.waitFor(() => expect(challenges()).toHaveLength(1));
			expect((await hookOf(botId, url))?.state).toBe('verifying');
			// The bot has kept its endpoint_id now, and asks again: a new verification passes.
			known = true;
			expect((await request(bot, 'again', 'push_register', { kind: 'webhook', url })).result).toEqual({ endpoint_id: endpointId, state: 'verifying', reason: 'verification: webhook-challenge-response does not answer the challenge for this endpoint_id' });
			await vi.waitFor(() => expect(challenges()).toHaveLength(2));
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
		} finally { owner.close(); bot.close(); }
	});
	it('lets a newer verification replace an older one still being retried', async () => {
		const owner = await signedIn(unique('supersede'));
		const { peer: bot, botId } = await botOf(owner);
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [300, 300]; });
		try {
			const url = `https://bot.example/supersede/${crypto.randomUUID()}`;
			const hits = endpoint({ answer: () => null });
			const challenges = () => hits.filter((hit) => hit.headers.get('webhook-challenge') !== null);
			await request(bot, 'first', 'push_register', { kind: 'webhook', url });
			await vi.waitFor(() => expect(challenges()).toHaveLength(1));
			await request(bot, 'second', 'push_register', { kind: 'webhook', url });
			// The second runs its three tries and decides; the first stops at its next one.
			// (Both running would be five: the first's three, then the second's two before the
			// first's last made it `failing`.)
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('failing'), { timeout: 5_000 });
			await new Promise((resolve) => setTimeout(resolve, 900));
			expect(challenges()).toHaveLength(4);
		} finally { owner.close(); bot.close(); }
	});
});

describe('webhook calls', () => {
	it('calls on a mention while the bot is away, with the call shape of §4.9.4, signed for its endpoint', async () => {
		const ownerId = unique('caller');
		const owner = await signedIn(ownerId);
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/call/${crypto.randomUUID()}`;
		const { endpointId, hits } = await registered(bot, botId, url);
		const botPost = (await request(bot, 'sunny', 'message', { room_id: 'general', body: { text: 'Sunny today.' } })).result as { message_id: string };
		bot.close();
		await disconnected(botId);
		try {
			// A profile field beyond the current object's, which a complete object carries.
			expect((await request(owner, 'profile', 'me', { ext: { tz: 'Europe/Oslo' } })).error).toBeUndefined();
			const posted = await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId} hello`, mentions: [botId] } });
			const messageId = posted.result.message_id;
			await vi.waitFor(() => expect(hits.filter((hit) => isCall(hit))).toHaveLength(1));
			const call = hits.find((hit) => isCall(hit))!;
			expect(call.url).toBe(url);
			expect(call.headers.get('content-type')).toMatch(/^application\/json/);
			const id = call.headers.get('webhook-id')!;
			expect(id).not.toContain('.');
			const timestamp = Number(call.headers.get('webhook-timestamp'));
			expect(await verifyWebhookSignature([await publicKey()], endpointId, id, timestamp, call.body, call.headers.get('webhook-signature')!)).toBe(true);
			// Not for another endpoint.
			expect(await verifyWebhookSignature([await publicKey()], 'wh_other', id, timestamp, call.body, call.headers.get('webhook-signature')!)).toBe(false);
			const params = call.json.params;
			expect(Object.keys(call.json)).toEqual(['method', 'params']);
			expect(params).toMatchObject({
				server: 'wss://demo.test/ws',
				you: { user_id: botId, roles: ['bot'] },
				attempt: 1,
				first_log_id: expect.any(String), last_log_id: expect.any(String),
				token: expect.stringMatching(/^apron_webhook_/), token_expires: expect.stringMatching(/^\d+$/),
				// Every trigger the message matches, `joined` too, which the bot did not choose (§4.9.4).
				matches: [{ message_id: messageId, triggers: ['mentions', 'joined'] }],
				rooms: [expect.objectContaining({ room_id: 'general' })],
				// Complete current objects, with `roles` and `ext` (§4.9.4).
				users: [{ user_id: ownerId, name: `Name of ${ownerId}`, roles: [], ext: { tz: 'Europe/Oslo' } }],
			});
			expect(params).not.toHaveProperty('wake');
			expect(params).not.toHaveProperty('since');
			expect(Number(params.token_expires) - Date.now()).toBeGreaterThan(14 * 60_000);
			expect(params.messages).toHaveLength(1);
			const [message] = params.messages;
			// Its `from` as recorded, with no `roles`: those are in `users`.
			expect(message).toMatchObject({ message_id: messageId, room_id: 'general', from: { user_id: ownerId, name: `Name of ${ownerId}` }, body: { text: `@${botId} hello`, mentions: [botId] } });
			expect(message.from).not.toHaveProperty('roles');
			expect(params.first_log_id).toBe(message.log_id);
			expect(params.last_log_id).toBe(message.log_id);

			// A message that does not concern the bot calls nothing; the next call says where the last ended.
			await request(owner, 'plain', 'message', { room_id: 'general', body: { text: 'nothing for bots' } });
			const reply = await request(owner, 'reply', 'message', { room_id: 'general', reply_to: { message_id: messageId }, body: { text: 'and again' } });
			expect(reply.error).toBeUndefined();
			// The owner replied to their own message: not to the bot, so still no call.
			await request(owner, 'reply-bot', 'message', { room_id: 'general', reply_to: { message_id: botPost.message_id }, body: { text: 'tomorrow?' } });
			await vi.waitFor(() => expect(hits.filter((hit) => isCall(hit))).toHaveLength(2));
			const second = hits.filter((hit) => isCall(hit))[1].json.params;
			expect(second.since).toBe(params.last_log_id);
			const [answer] = second.messages;
			expect(second.matches).toEqual([{ message_id: answer.message_id, triggers: ['replies', 'joined'] }]);
			// The replied-to message as a full snapshot, its `from` as recorded.
			expect(answer.reply_to).toMatchObject({ message_id: botPost.message_id, log_id: expect.any(String), from: { user_id: botId }, body: { text: 'Sunny today.' } });
			expect(answer.reply_to.from).not.toHaveProperty('roles');
		} finally { owner.close(); }
	});

	it('keeps each call within 256 KiB: reply_to bare first, then the records split over several calls', async () => {
		const owner = await signedIn(unique('bigcalls'));
		const { peer: bot, botId } = await botOf(owner);
		// A slow answer to the first call of each round, so the mentions after it wait and come together.
		let hold = true;
		const { hits } = await registered(bot, botId, `https://bot.example/big/${crypto.randomUUID()}`, {}, async () => {
			if (hold) {
				hold = false;
				await new Promise((resolve) => setTimeout(resolve, 2_500));
			}
			return new Response(null, { status: 202 });
		});
		const big = 'x'.repeat(15_000);
		const target = (await request(bot, 'big-target', 'message', { room_id: 'general', body: { text: `long answer ${big}` } })).result.message_id as string;
		bot.close();
		await disconnected(botId);
		// Several posters, to stay under each one's posting limit.
		const posters = [owner, await signedIn(unique('bigposter')), await signedIn(unique('bigposter')), await signedIn(unique('bigposter'))];
		let turn = 0;
		const mention = async (id: string, extra: Record<string, unknown> = {}) => {
			const reply = await request(posters[turn++ % posters.length], id, 'message', { room_id: 'general', body: { text: `@${botId} ${id} ${big}`, mentions: [botId] }, ...extra });
			expect(reply.error, id).toBeUndefined();
			return reply;
		};
		try {
			// A call in flight holds the next ones back, so they come together.
			await mention('hold-1');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			const replies: string[] = [];
			for (let index = 0; index < 9; index++) replies.push((await mention(`reply-${index}`, { reply_to: { message_id: target } })).result.message_id);
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2), { timeout: 10_000 });
			const second = hits.filter(isCall)[1];
			// With each reply_to as a full snapshot it would be over 256 KiB: sent bare instead.
			expect(new TextEncoder().encode(second.body).length).toBeLessThanOrEqual(256 * 1024);
			expect(second.json.params.messages.map((message: { message_id: string }) => message.message_id)).toEqual(replies);
			expect(second.json.params.messages.every((message: { reply_to: unknown }) => JSON.stringify(message.reply_to) === JSON.stringify({ message_id: target }))).toBe(true);

			hold = true;
			await mention('hold-2');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(3), { timeout: 10_000 });
			const burst: string[] = [];
			for (let index = 0; index < 19; index++) burst.push((await mention(`burst-${index}`)).result.message_id);
			// 19 messages of 15 KB do not fit one call: they come in several, in order, each once.
			await vi.waitFor(() => expect(hits.filter(isCall).slice(3).flatMap((hit) => hit.json.params.messages.map((message: { message_id: string }) => message.message_id))).toEqual(burst), { timeout: 10_000 });
			const calls = hits.filter(isCall).slice(2);
			expect(calls.length).toBeGreaterThan(2);
			for (const call of calls) expect(new TextEncoder().encode(call.body).length).toBeLessThanOrEqual(256 * 1024);
			// Each says where the one before it ended.
			for (let index = 1; index < calls.length; index++) expect(calls[index].json.params.since).toBe(calls[index - 1].json.params.last_log_id);
			for (const call of calls.slice(1)) expect(call.json.params.matches.map((match: { message_id: string }) => match.message_id)).toEqual(call.json.params.messages.map((message: { message_id: string }) => message.message_id));
		} finally { for (const poster of posters) poster.close(); }
	}, 30_000);

	it('calls while the bot has a connection open, one signed in with the call token too, and since chains through', async () => {
		const owner = await signedIn(unique('present'));
		const { peer: bot, botId } = await botOf(owner);
		const { hits } = await registered(bot, botId, `https://bot.example/present/${crypto.randomUUID()}`);
		const mention = (id: string) => request(owner, id, 'message', { room_id: 'general', body: { text: `@${botId} ${id}`, mentions: [botId] } });
		try {
			// Connected with its own token: the broadcast reaches the connection, and the call is made all the same (§4.9.4).
			await mention('connected');
			await until(bot, (frame) => frame.method === 'message' && frame.params.body?.text === `@${botId} connected`);
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			// Away, then signed in with the call's own token, then away again: every mention calls,
			// and each call's `since` is where the one before it ended.
			bot.close();
			await disconnected(botId);
			await mention('away-1');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			const back = await connect(null);
			await back.next();
			expect((await request(back, 'auth', 'auth', { scheme: 'token', token: hits.filter(isCall)[1].json.params.token })).result.you.user_id).toBe(botId);
			await mention('while-back');
			await until(back, (frame) => frame.method === 'message' && frame.params.body?.text === `@${botId} while-back`);
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(3));
			back.close();
			await disconnected(botId);
			await mention('away-2');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(4));
			const calls = hits.filter(isCall).map((hit) => hit.json.params);
			expect(calls.map((params) => params.messages[0].body.text)).toEqual(['connected', 'away-1', 'while-back', 'away-2'].map((id) => `@${botId} ${id}`));
			expect(calls[0]).not.toHaveProperty('since');
			for (let index = 1; index < calls.length; index++) expect(calls[index].since).toBe(calls[index - 1].last_log_id);
		} finally { owner.close(); bot.close(); }
	});

	it('runs the request frames a 2xx answer holds, as the bot, deduplicated, at most 40, and reports what failed in an error call', async () => {
		const ownerId = unique('answered');
		const owner = await signedIn(ownerId);
		// A `/role` bot, whose posting limit (100 a minute) lets all 40 frames post.
		const { peer: bot, botId } = await roleBot();
		const url = `https://bot.example/answer/${crypto.randomUUID()}`;
		// The bot answers each call in its response: a reply and a reaction, one frame a line.
		const frames = (target: string) => [
			JSON.stringify({ id: `answer-${target}`, method: 'message', params: { room_id: 'general', reply_to: { message_id: target }, body: { text: 'Sunny, 21°C' } } }),
			JSON.stringify({ id: `react-${target}`, method: 'reactions', params: { room_id: 'general', message_id: target, emojis: ['👀'] } }),
		].join('\r\n\n');
		// Frames count whatever the Content-Type, and empty lines (CRLF, a trailing newline) are skipped (§1, §4.9.4).
		const { endpointId, hits } = await registered(bot, botId, url, {}, (hit) => isCall(hit)
			? new Response(`\n${frames(hit.json.params.messages[0].message_id)}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/plain' } })
			: new Response('ignored', { status: 500 }));
		bot.close();
		await disconnected(botId);
		const run = (lines: string[], messages?: number) => runInDurableObject(stub(), async (instance) => {
			const store = (instance as unknown as Runtime).store;
			const hook = store.webhooks!.of(botId)[0];
			await (instance as unknown as FrameRunner).runWebhookFrames(hook, store.accounts.get(botId), lines.join('\n'), Date.now() + 60_000, [], messages);
		});
		try {
			const ask = async (id: string) => {
				const posted = await request(owner, id, 'message', { room_id: 'general', body: { text: `@${botId} weather?`, mentions: [botId] } });
				return posted.result.message_id as string;
			};
			const messageId = await ask('first');
			await vi.waitFor(() => expect(hits.filter((hit) => isCall(hit))).toHaveLength(1));
			const posted = await until(owner, (frame) => frame.method === 'message' && frame.params.from?.user_id === botId && frame.params.body?.text === 'Sunny, 21°C');
			expect(posted.frame.params.reply_to).toEqual({ message_id: messageId });
			await until(owner, (frame) => frame.method === 'reactions' && frame.params.message_id === messageId);
			// Every frame worked: no error call.
			expect(hits.filter(isErrorCall)).toEqual([]);
			expect((await hookOf(botId, url))?.reason).toBeUndefined();
			// The same frames again (a retried call) post nothing twice: the ids deduplicate them (§1.2).
			const count = async () => runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ n: number }>(
				"SELECT COUNT(*) AS n FROM message_state WHERE author_id = ?", botId).one().n);
			const before = await count();
			await run(frames(messageId).split('\r\n\n'));
			expect(await count()).toBe(before);
			// A frame the token may not send fails; past 40 frames each request is refused. Both are
			// reported in an error call right after, with the request's id (§4.9.4).
			const lines = [JSON.stringify({ id: 'set', method: 'room_set', params: { room_id: 'general', title: 'Hijacked' } })];
			for (let index = 0; index < 45; index++) lines.push(JSON.stringify({ id: `many-${index}`, method: 'message', params: { room_id: 'general', body: { text: `line ${index}` } } }));
			await run(lines);
			expect(await count()).toBe(before + 39);
			await vi.waitFor(() => expect(hits.filter(isErrorCall)).toHaveLength(1));
			const errorCall = hits.find(isErrorCall)!;
			// Only server, you and errors: no attempt, since, token or records.
			expect(Object.keys(errorCall.json.params).sort()).toEqual(['errors', 'server', 'you']);
			expect(errorCall.json.params).toMatchObject({ server: 'wss://demo.test/ws', you: { user_id: botId, roles: ['bot'] } });
			expect(errorCall.json.params.errors).toEqual([
				{ id: 'set', error: { code: -32001, message: 'room_set: not allowed with a webhook token' } },
				...[39, 40, 41, 42, 43, 44].map((index) => ({ id: `many-${index}`, error: { code: -32001, message: 'message: past the 40 frames that a response to this call may run' } })),
			]);
			// Signed as any call, with its own webhook-id.
			const id = errorCall.headers.get('webhook-id')!;
			expect(id).toMatch(/^msg_/);
			expect(id).not.toBe(hits.find(isCall)!.headers.get('webhook-id'));
			const timestamp = Number(errorCall.headers.get('webhook-timestamp'));
			expect(await verifyWebhookSignature([await publicKey()], endpointId, id, timestamp, errorCall.body, errorCall.headers.get('webhook-signature')!)).toBe(true);
			// Its response (500) is ignored and not retried, and a frame's failure is no delivery's:
			// the registration stays `on`, with no reason (§4.9.1).
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(hits.filter(isErrorCall)).toHaveLength(1);
			const state = await hookOf(botId, url);
			expect(state).toMatchObject({ state: 'on' });
			expect(state?.reason).toBeUndefined();
			// Notifications run too: typing reaches the room; one the token does not allow gets no error.
			await runInDurableObject(stub(), (instance) => {
				const server = instance as unknown as { config: Record<string, unknown> };
				server.config = { ...server.config, activityEnabled: true };
			});
			try {
				await run([
					JSON.stringify({ method: 'activity', params: { room_id: 'general', typing: 5 } }),
					JSON.stringify({ method: 'activity', params: { room_id: 'private_elsewhere', typing: 5 } }),
				]);
			} finally {
				await runInDurableObject(stub(), (instance) => {
					const server = instance as unknown as { config: Record<string, unknown> };
					server.config = { ...server.config, activityEnabled: false };
				});
			}
			const typing = await until(owner, (frame) => frame.method === 'activity');
			expect(typing.frame.params).toMatchObject({ room_id: 'general', from: { user_id: botId }, typing: 5 });
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(hits.filter(isErrorCall)).toHaveLength(1);
			// An error call carries no `since`, and moves none: the next call's is the last call's last_log_id.
			await ask('second');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			const [firstCall, secondCall] = hits.filter(isCall).map((hit) => hit.json.params);
			expect(secondCall.since).toBe(firstCall.last_log_id);
		} finally { owner.close(); }
	});

	it('runs two frames for each message a call carries, and reports lines that are not frames, without an id', async () => {
		const owner = await signedIn(unique('lines'));
		// A `/role` bot, whose posting limit (100 a minute) lets 50 frames post.
		const { peer: bot, botId } = await roleBot();
		const url = `https://bot.example/lines/${crypto.randomUUID()}`;
		const { hits } = await registered(bot, botId, url);
		bot.close();
		await disconnected(botId);
		const count = async () => runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ n: number }>(
			"SELECT COUNT(*) AS n FROM message_state WHERE author_id = ?", botId).one().n);
		try {
			const before = await count();
			const lines = [
				'not json',
				'[1]',
				JSON.stringify({ id: 'no-method' }),
				// A request that fails gets the message any connection would get.
				JSON.stringify({ id: 'empty', method: 'message', params: { room_id: 'general', body: { text: '' } } }),
			];
			for (let index = 0; index < 52; index++) lines.push(JSON.stringify({ id: `pair-${index}`, method: 'message', params: { room_id: 'general', body: { text: `pair ${index}` } } }));
			// A call of 25 messages runs 50 frames (§4.9.4: at least two for each message it carries).
			await runInDurableObject(stub(), async (instance) => {
				const store = (instance as unknown as Runtime).store;
				const hook = store.webhooks!.of(botId)[0];
				await (instance as unknown as FrameRunner).runWebhookFrames(hook, store.accounts.get(botId), lines.join('\n'), Date.now() + 60_000, [], 25);
			});
			expect(await count()).toBe(before + 49);
			await vi.waitFor(() => expect(hits.filter(isErrorCall)).toHaveLength(1));
			const { errors } = hits.find(isErrorCall)!.json.params;
			expect(errors).toEqual([
				{ error: { code: -32700, message: 'Parse error' } },
				{ error: { code: -32600, message: 'Request must be an object' } },
				{ error: { code: -32600, message: 'method must be a non-empty string' } },
				{ id: 'empty', error: { code: -32602, message: expect.any(String) } },
				...[49, 50, 51].map((index) => ({ id: `pair-${index}`, error: { code: -32001, message: 'message: past the 50 frames that a response to this call may run' } })),
			]);
			expect(errors[3].error.message).not.toMatch(/webhook/);
			// A frame past the frame size closes the connection the response runs on, as it would a socket:
			// the requests after it are refused, each naming its own method.
			await runInDurableObject(stub(), async (instance) => {
				const store = (instance as unknown as Runtime).store;
				const hook = store.webhooks!.of(botId)[0];
				const text = [
					JSON.stringify({ id: 'huge', method: 'message', params: { room_id: 'general', body: { text: 'x'.repeat(40_000) } } }),
					JSON.stringify({ id: 'after-post', method: 'message', params: { room_id: 'general', body: { text: 'too late' } } }),
					JSON.stringify({ id: 'after-read', method: 'history', params: { room_id: 'general' } }),
				].join('\n');
				await (instance as unknown as FrameRunner).runWebhookFrames(hook, store.accounts.get(botId), text, Date.now() + 60_000);
			});
			await vi.waitFor(() => expect(hits.filter(isErrorCall)).toHaveLength(2));
			expect(hits.filter(isErrorCall)[1].json.params.errors).toEqual([
				{ error: { code: -32003, message: 'Frame exceeds the maximum size' } },
				{ id: 'after-post', error: { code: -32001, message: 'message: not run, as the connection the response ran on closed' } },
				{ id: 'after-read', error: { code: -32001, message: 'history: not run, as the connection the response ran on closed' } },
			]);
		} finally { owner.close(); }
	});

	it('runs a reaction and a reply for each of a full call\'s 20 messages from one answer', async () => {
		const owner = await signedIn(unique('pairs'));
		// A `/role` bot: 42 posts a minute are within its posting limit, not an owner's bot's 20.
		const { peer: bot, botId } = await roleBot();
		// A slow answer to the first call, so the mentions after it wait and come together in one call.
		let hold = true;
		const answer = (hit: Hit) => (hit.json.params.messages as Array<{ message_id: string }>).flatMap(({ message_id }) => [
			JSON.stringify({ id: `eyes-${message_id}`, method: 'reactions', params: { room_id: 'general', message_id, emojis: ['👀'] } }),
			JSON.stringify({ id: `reply-${message_id}`, method: 'message', params: { room_id: 'general', reply_to: { message_id }, body: { text: `on it: ${message_id}` } } }),
		]).join('\n');
		const { hits } = await registered(bot, botId, `https://bot.example/pairs/${crypto.randomUUID()}`, {}, async (hit) => {
			if (hold) {
				hold = false;
				await new Promise((resolve) => setTimeout(resolve, 2_500));
			}
			return new Response(answer(hit), { status: 200 });
		});
		bot.close();
		await disconnected(botId);
		// Several posters, to stay under each one's posting limit.
		const posters = [owner, await signedIn(unique('pairposter')), await signedIn(unique('pairposter')), await signedIn(unique('pairposter'))];
		const mention = async (index: number) => {
			const reply = await request(posters[index % posters.length], `pair-${index}`, 'message', { room_id: 'general', body: { text: `@${botId} ${index}`, mentions: [botId] } });
			expect(reply.error).toBeUndefined();
			return reply.result.message_id as string;
		};
		try {
			await mention(posters.length * 10);
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			const asked: string[] = [];
			for (let index = 0; index < 20; index++) asked.push(await mention(index));
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2), { timeout: 10_000 });
			expect(hits.filter(isCall)[1].json.params.messages.map((message: { message_id: string }) => message.message_id)).toEqual(asked);
			// All 40 frames run: every message gets its reaction and its reply.
			const answered = () => runInDurableObject(stub(), (_instance, state) => ({
				replies: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM message_state WHERE author_id = ?", botId).one().n,
				reacted: state.storage.sql.exec<{ message_id: string }>("SELECT message_id FROM reaction_state WHERE user_id = ?", botId).toArray().map((row) => row.message_id),
			}));
			await vi.waitFor(async () => {
				const { replies, reacted } = await answered();
				expect(replies).toBe(21);
				expect(reacted).toEqual(expect.arrayContaining(asked));
				expect(reacted).toHaveLength(21);
			});
			expect((await hookOf(botId, hits.filter(isCall)[1].url))?.reason).toBeUndefined();
		} finally { for (const poster of posters) poster.close(); }
	}, 30_000);

	it('retries a 503 with the same webhook-id and a higher attempt, removes a 410, and fails 4xx at once', async () => {
		const owner = await signedIn(unique('retried'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/retry/${crypto.randomUUID()}`;
		let endpointId: string | undefined;
		const statuses = [503, 200, 404, 410];
		const hits = endpoint({ endpointId: () => endpointId, respond: () => new Response(null, { status: statuses.shift() ?? 500, headers: { 'Retry-After': '0' } }) });
		endpointId = (await request(bot, 'register', 'push_register', { kind: 'webhook', url })).result.endpoint_id;
		await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
		bot.close();
		await disconnected(botId);
		const calls = () => hits.filter((hit) => isCall(hit));
		try {
			await request(owner, 'one', 'message', { room_id: 'general', body: { text: `@${botId} one`, mentions: [botId] } });
			await vi.waitFor(() => expect(calls()).toHaveLength(2));
			const [first, retry] = calls();
			expect(first.json.params.attempt).toBe(1);
			expect(retry.json.params.attempt).toBe(2);
			expect(retry.headers.get('webhook-id')).toBe(first.headers.get('webhook-id'));
			// Each attempt carries its own token and token_expires (§4.9.4), signed as it is sent.
			expect(retry.json.params.token).toMatch(/^apron_webhook_/);
			expect(retry.json.params.token).not.toBe(first.json.params.token);
			expect(Number(retry.json.params.token_expires)).toBeGreaterThan(Number(first.json.params.token_expires));
			// The 503 retried and then delivered left no reason, and its wait left nothing in memory.
			expect((await hookOf(botId, url))?.reason).toBeUndefined();
			expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { webhookRetryWaits: Map<string, unknown> }).webhookRetryWaits.has(endpointId!))).toBe(false);
			// A 404 is not retried, and is kept as why, `<subject>: <reason>` with no time in it (§4.9.1).
			await request(owner, 'two', 'message', { room_id: 'general', body: { text: `@${botId} two`, mentions: [botId] } });
			await vi.waitFor(() => expect(calls()).toHaveLength(3));
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.reason).toBe('delivery: HTTP 404 from the URL'));
			// Given up, it is `failing` (§4.9.4), and still called until five are given up in a row.
			expect((await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId)[0])).state).toBe('failing');
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(calls()).toHaveLength(3);
			// The owner's /webhook says it in prose.
			expect((await command(owner, 'show', '/webhook')).notice!.params.body.text).toContain(': failing, called for mentions, replies, private, mode full; the last delivery failed: HTTP 404 from the URL');
			// Registering again shows it, and verifies the url again: `failing` until that passes (§4.9.1).
			const back = await again(token);
			try {
				expect((await request(back, 'state', 'push_register', { kind: 'webhook', url })).result).toEqual({ endpoint_id: endpointId, state: 'failing', reason: 'delivery: HTTP 404 from the URL' });
				await vi.waitFor(async () => expect(await hookOf(botId, url)).toMatchObject({ state: 'on' }));
				expect((await hookOf(botId, url))?.reason).toBeUndefined();
			} finally { back.close(); }
			await disconnected(botId);
			// A 410 removes the registration.
			await request(owner, 'three', 'message', { room_id: 'general', body: { text: `@${botId} three`, mentions: [botId] } });
			await vi.waitFor(async () => expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId))).toEqual([]));
		} finally { owner.close(); }
	});

	it('calls with only a thin call in the thin mode, and for the bot\'s room changes', async () => {
		const ownerId = unique('knocker');
		const owner = await signedIn(ownerId);
		const { peer: bot, botId } = await botOf(owner);
		const { hits } = await registered(bot, botId, `https://bot.example/thin/${crypto.randomUUID()}`, { mode: 'thin', triggers: ['mentions'] });
		bot.close();
		await disconnected(botId);
		try {
			const posted = await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId}`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter((hit) => isCall(hit))).toHaveLength(1));
			const params = hits.find((hit) => isCall(hit))!.json.params;
			// No records, and none of the fields of "full": only the rooms with new records (§4.9.4).
			expect(Object.keys(params).sort()).toEqual(['attempt', 'latest_log_id', 'rooms', 'server', 'token', 'token_expires', 'you']);
			expect(BigInt(params.latest_log_id)).toBeGreaterThan(0n);
			// Each room with only its room_id and latest_log_id, as room_list lists it (§4.2.1).
			expect(params.rooms).toEqual([{ room_id: 'general', latest_log_id: expect.stringMatching(/^\d+$/) }]);
			expect(BigInt(params.rooms[0].latest_log_id)).toBeGreaterThanOrEqual(BigInt(params.latest_log_id));
			// A room change calls it too: the thin call's latest_log_id is the membership that did, in its room.
			const room = (await request(owner, 'thin-room', 'room_set', { private: true })).result.room_id as string;
			expect((await request(owner, 'thin-add', 'room_join', { room_id: room, user_id: botId })).error).toBeUndefined();
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			const change = hits.filter(isCall)[1].json.params;
			expect(Object.keys(change).sort()).toEqual(['attempt', 'latest_log_id', 'rooms', 'server', 'since', 'token', 'token_expires', 'you']);
			expect(change.since).toBe(params.latest_log_id);
			expect(BigInt(change.latest_log_id)).toBeGreaterThan(BigInt(params.latest_log_id));
			expect(change.rooms).toEqual([{ room_id: room, latest_log_id: change.latest_log_id }]);
			// The thin call's token reads history in the rooms it lists, such as a thread the bot never joined.
			const thread = (await request(owner, 'thin-thread', 'room_set', { parent_room_id: 'general', title: 'Thin thread' })).result.room_id as string;
			await request(owner, 'thin-ask', 'message', { room_id: thread, body: { text: `@${botId} here?`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(3));
			const asked = hits.filter(isCall)[2].json.params;
			expect(asked.rooms).toEqual([{ room_id: thread, latest_log_id: asked.latest_log_id }]);
			const reader = await connect(null);
			try {
				await reader.next();
				expect((await request(reader, 'auth', 'auth', { scheme: 'token', token: asked.token })).result.you.user_id).toBe(botId);
				expect((await request(reader, 'read', 'history', { room_id: thread })).result.messages).toEqual([expect.objectContaining({ room_id: thread })]);
			} finally { reader.close(); }
		} finally { owner.close(); }

		// A full webhook hears of the rooms it is added to.
		const other = await signedIn(unique('roomy'));
		const { peer: roomBot, botId: roomBotId } = await botOf(other);
		const { hits: roomHits } = await registered(roomBot, roomBotId, `https://bot.example/rooms/${crypto.randomUUID()}`);
		roomBot.close();
		await disconnected(roomBotId);
		try {
			const created = await request(other, 'room', 'room_set', { private: true });
			expect(created.error).toBeUndefined();
			const roomId = created.result.room_id as string;
			const joined = await request(other, 'add', 'room_join', { room_id: roomId, user_id: roomBotId });
			expect(joined.error).toBeUndefined();
			await vi.waitFor(() => expect(roomHits.filter((hit) => hit.json?.params?.joined)).toHaveLength(1));
			const call = roomHits.find((hit) => hit.json?.params?.joined)!.json.params;
			expect(call.joined).toEqual([expect.objectContaining({ room_id: roomId })]);
			// A message in that private room calls it for `private`.
			await request(other, 'private-post', 'message', { room_id: roomId, body: { text: 'ops only' } });
			await vi.waitFor(() => expect(roomHits.filter((hit) => hit.json?.params?.messages)).toHaveLength(1));
			const privateCall = roomHits.find((hit) => hit.json?.params?.messages)!.json.params;
			expect(privateCall.matches).toEqual([{ message_id: privateCall.messages[0].message_id, triggers: ['private', 'joined'] }]);
		} finally { other.close(); }
	});
});

describe('retry when back', () => {
	it('retries a call that waits for a retry at once when the bot registers again, or its url passes a verification', async () => {
		const owner = await signedIn(unique('comeback'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/comeback/${crypto.randomUUID()}`;
		let down = true;
		const { endpointId, hits } = await registered(bot, botId, url, {}, () => new Response(null, { status: down ? 503 : 202 }));
		// Retries a minute apart: only the bot's return can bring one sooner.
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [60_000, 60_000]; });
		bot.close();
		await disconnected(botId);
		try {
			await request(owner, 'first', 'message', { room_id: 'general', body: { text: `@${botId} one`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			down = false;
			// The bot restarts and registers again: the call is retried now, not in a minute.
			const back = await again(token);
			try {
				expect((await request(back, 'again', 'push_register', { kind: 'webhook', url })).result).toEqual({ endpoint_id: endpointId, state: 'on' });
				await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			} finally { back.close(); }
			const [first, retry] = hits.filter(isCall);
			expect(retry.headers.get('webhook-id')).toBe(first.headers.get('webhook-id'));
			expect(retry.json.params.attempt).toBe(2);

			// A verification that passes does the same.
			await disconnected(botId);
			down = true;
			await request(owner, 'second', 'message', { room_id: 'general', body: { text: `@${botId} two`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(3));
			down = false;
			await runInDurableObject(stub(), async (instance) => {
				const runtime = instance as unknown as Runtime & { verifyWebhook(hook: unknown): Promise<void> };
				const hook = runtime.store.webhooks!.update({ userId: botId, endpointId, state: 'failing', reason: 'delivery: HTTP 503 from the URL', failures: 1 });
				await runtime.verifyWebhook(hook);
			});
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(4));
			expect(hits.filter(isCall)[3].json.params.attempt).toBe(2);
			expect(await hookOf(botId, url)).toMatchObject({ state: 'on' });
		} finally { owner.close(); }
	});
});

describe('membership calls', () => {
	it('carries the bot\'s own join and leave in a full call\'s memberships, within its bounds, and moves since', async () => {
		const ownerId = unique('member');
		const owner = await signedIn(ownerId);
		const { peer: bot, botId, token } = await botOf(owner);
		const { hits } = await registered(bot, botId, `https://bot.example/member/${crypto.randomUUID()}`);
		bot.close();
		await disconnected(botId);
		try {
			const roomId = (await request(owner, 'room', 'room_set', { private: true })).result.room_id as string;
			expect((await request(owner, 'add', 'room_join', { room_id: roomId, user_id: botId })).error).toBeUndefined();
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			const join = hits.filter(isCall)[0].json.params;
			expect(join).not.toHaveProperty('since');
			expect(join.joined).toEqual([expect.objectContaining({ room_id: roomId })]);
			expect(join.memberships).toEqual([{ log_id: expect.any(String), room_id: roomId, members: [expect.objectContaining({ user: expect.objectContaining({ user_id: botId }), joined: true })] }]);
			expect(join.first_log_id).toBe(join.memberships[0].log_id);
			expect(join.last_log_id).toBe(join.memberships[0].log_id);
			// The call lists the record's room in `rooms`, a full call as a thin one (§4.9.4).
			expect(join.rooms).toEqual([expect.objectContaining({ room_id: roomId })]);
			expect(join).not.toHaveProperty('messages');
			// The same record as history's memberships.
			const page = (await request(owner, 'history', 'history', { room_id: roomId })).result;
			expect(page.memberships).toContainEqual(join.memberships[0]);

			expect((await request(owner, 'remove', 'room_leave', { room_id: roomId, user_id: botId })).error).toBeUndefined();
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			const leave = hits.filter(isCall)[1].json.params;
			expect(leave.since).toBe(join.last_log_id);
			expect(leave.left).toEqual([{ room_id: roomId }]);
			expect(leave.memberships).toEqual([{ log_id: expect.any(String), room_id: roomId, members: [expect.objectContaining({ user: expect.objectContaining({ user_id: botId }), joined: false })] }]);
			expect(BigInt(leave.memberships[0].log_id)).toBeGreaterThan(BigInt(join.last_log_id));
			expect([leave.first_log_id, leave.last_log_id]).toEqual([leave.memberships[0].log_id, leave.memberships[0].log_id]);
			expect(leave.rooms).toEqual([expect.objectContaining({ room_id: roomId })]);

			await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId}`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(3));
			const mention = hits.filter(isCall)[2].json.params;
			expect(mention.since).toBe(leave.last_log_id);
			expect(mention).not.toHaveProperty('memberships');

			// A join while the bot is connected reaches it there and calls it too, and since chains on.
			const back = await again(token);
			const other = (await request(owner, 'room-2', 'room_set', { private: true })).result.room_id as string;
			expect((await request(owner, 'add-2', 'room_join', { room_id: other, user_id: botId })).error).toBeUndefined();
			await until(back, (frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === other);
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(4));
			const connectedJoin = hits.filter(isCall)[3].json.params;
			expect(connectedJoin.since).toBe(mention.last_log_id);
			expect(connectedJoin.joined).toEqual([expect.objectContaining({ room_id: other })]);
			expect(connectedJoin.memberships).toEqual([expect.objectContaining({ room_id: other })]);
			back.close();
			await disconnected(botId);
			await request(owner, 'mention-2', 'message', { room_id: 'general', body: { text: `@${botId} again`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(5));
			const after = hits.filter(isCall)[4].json.params;
			expect(after.since).toBe(connectedJoin.last_log_id);
			expect(after).not.toHaveProperty('memberships');
		} finally { owner.close(); }
	});
});

describe('call tokens', () => {
	it('signs the bot in until token_expires, to post, react, type and read history in its rooms only, replacing no token', async () => {
		const owner = await signedIn(unique('tokened'));
		const { peer: bot, botId, token: botToken } = await botOf(owner);
		const { hits } = await registered(bot, botId, `https://bot.example/token/${crypto.randomUUID()}`);
		bot.close();
		await disconnected(botId);
		try {
			await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId}`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter((hit) => isCall(hit))).toHaveLength(1));
			const token = hits.find((hit) => isCall(hit))!.json.params.token;
			const peer = await connect(null);
			try {
				await peer.next();
				const auth = await request(peer, 'auth', 'auth', { scheme: 'token', token });
				expect(auth.result.you).toMatchObject({ user_id: botId, roles: ['bot'] });
				// No token of its own: the bot's long-lived token stays.
				expect(auth.result).not.toHaveProperty('token');
				expect((await request(peer, 'history', 'history', { room_id: 'general', limit: 5 })).error).toBeUndefined();
				expect((await request(peer, 'post', 'message', { room_id: 'general', body: { text: 'via call token' } })).error).toBeUndefined();
				// It lists the bot's rooms and reads its profile (§4.9.4: it SHOULD allow room_list and me).
				expect((await request(peer, 'rooms', 'room_list', { filter: 'joined' })).result.joined).toEqual(expect.arrayContaining([expect.objectContaining({ room_id: 'general' })]));
				expect((await request(peer, 'me', 'me', {})).result.you).toMatchObject({ user_id: botId });
				// What only a webhook token is refused reads `<method>: <reason>`, for a program to split.
				expect((await request(peer, 'set', 'room_set', { room_id: 'general', title: 'x' })).error).toMatchObject({ code: -32001, message: 'room_set: not allowed with a webhook token' });
				expect((await request(peer, 'register', 'push_register', { kind: 'webhook', url: 'https://bot.example/other' })).error).toMatchObject({ code: -32001, message: 'push_register: not allowed with a webhook token' });
				const elsewhere = await request(peer, 'elsewhere', 'message', { room_id: 'private_nowhere', body: { text: 'x' } });
				expect(elsewhere.error).toMatchObject({ code: -32001, message: "message: a webhook token acts only in the bot's rooms and the rooms its call listed" });
				// It leaves only a room it may act in.
				expect((await request(peer, 'leave-elsewhere', 'room_leave', { room_id: 'private_nowhere' })).error).toMatchObject({ code: -32001, message: "room_leave: a webhook token acts only in the bot's rooms and the rooms its call listed" });
			} finally { peer.close(); }
			// The long-lived token still signs in, with its full powers.
			const again = await connect(null);
			try {
				await again.next();
				expect((await request(again, 'auth', 'auth', { scheme: 'token', token: botToken })).result.you.user_id).toBe(botId);
			} finally { again.close(); }
			// A forged or changed token is denied.
			const forged = await connect(null);
			try {
				await forged.next();
				expect((await request(forged, 'auth', 'auth', { scheme: 'token', token: `${token.slice(0, -2)}AA` })).error).toMatchObject({ code: -32001, message: 'auth: this webhook token is not valid or has expired' });
			} finally { forged.close(); }
		} finally { owner.close(); }
	});
});

describe('call token rooms', () => {
	it('acts in the rooms of the call\'s messages, such as a thread the bot never joined, by answer frame and by connect-back, and in no other', async () => {
		const owner = await signedIn(unique('threader'));
		const { peer: bot, botId } = await botOf(owner);
		// Threads of `general` the bot has not joined: posting there needs no join (§3.5.1).
		const thread = (await request(owner, 'thread', 'room_set', { parent_room_id: 'general', title: 'Asked here' })).result.room_id as string;
		const elsewhere = (await request(owner, 'elsewhere-room', 'room_set', { parent_room_id: 'general', title: 'Not in the call' })).result.room_id as string;
		// The bot answers in the room of the message, then tries a room the call did not carry.
		const { hits } = await registered(bot, botId, `https://bot.example/thread/${crypto.randomUUID()}`, {}, (hit) => {
			const [message] = hit.json.params.messages as Array<{ message_id: string; room_id: string }>;
			return new Response([
				JSON.stringify({ id: `seen-${message.message_id}`, method: 'reactions', params: { room_id: message.room_id, message_id: message.message_id, emojis: ['👀'] } }),
				JSON.stringify({ id: `answer-${message.message_id}`, method: 'message', params: { room_id: message.room_id, reply_to: { message_id: message.message_id }, body: { text: 'answered in the thread' } } }),
				JSON.stringify({ id: `stray-${message.message_id}`, method: 'message', params: { room_id: elsewhere, body: { text: 'stray' } } }),
			].join('\n'), { status: 200 });
		});
		expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.accounts.get(botId)!.rooms)).not.toContain(thread);
		bot.close();
		await disconnected(botId);
		try {
			const asked = (await request(owner, 'ask', 'message', { room_id: thread, body: { text: `@${botId} help?`, mentions: [botId] } })).result.message_id as string;
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			const answer = await until(owner, (frame) => frame.method === 'message' && frame.params.from?.user_id === botId);
			expect(answer.frame.params).toMatchObject({ room_id: thread, reply_to: { message_id: asked }, body: { text: 'answered in the thread' } });
			await vi.waitFor(async () => expect(await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ n: number }>(
				"SELECT COUNT(*) AS n FROM reaction_state WHERE message_id = ? AND user_id = ?", asked, botId).one().n)).toBe(1));
			// The room the call did not carry is refused, and reported in an error call.
			await vi.waitFor(() => expect(hits.filter(isErrorCall).map((hit) => hit.json.params.errors)).toEqual([
				[{ id: `stray-${asked}`, error: { code: -32001, message: "message: a webhook token acts only in the bot's rooms and the rooms its call listed" } }],
			]));
			expect(await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ n: number }>(
				"SELECT COUNT(*) AS n FROM message_state WHERE room_id = ?", elsewhere).one().n)).toBe(0);

			// Signed in with the call's token: the same rooms, and still the bot's own.
			const token = hits.filter(isCall)[0].json.params.token as string;
			const peer = await connect(null);
			try {
				await peer.next();
				expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(botId);
				expect((await request(peer, 'back-post', 'message', { room_id: thread, reply_to: { message_id: asked }, body: { text: 'more, via the token' } })).error).toBeUndefined();
				expect((await request(peer, 'back-history', 'history', { room_id: thread, limit: 5 })).error).toBeUndefined();
				expect((await request(peer, 'back-react', 'reactions', { room_id: thread, message_id: asked, emojis: ['👀', '✅'] })).error).toBeUndefined();
				expect((await request(peer, 'back-general', 'message', { room_id: 'general', body: { text: 'in its own room' } })).error).toBeUndefined();
				const stray = await request(peer, 'back-stray', 'message', { room_id: elsewhere, body: { text: 'stray' } });
				expect(stray.error).toMatchObject({ code: -32001, message: "message: a webhook token acts only in the bot's rooms and the rooms its call listed" });
				// It leaves a room its call listed: the method's own checks then apply, as on any connection.
				const leave = await request(peer, 'back-leave', 'room_leave', { room_id: thread });
				expect(leave.error?.message ?? '').not.toMatch(/webhook token/);
				expect((await request(peer, 'back-stray-history', 'history', { room_id: elsewhere })).error.code).toBe(-32001);
			} finally { peer.close(); }
		} finally { owner.close(); }
	});
});

describe('owner controls', () => {
	it('lets the bot\'s owner see, pause, resume and remove its webhook', async () => {
		const owner = await signedIn(unique('controller'));
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/owner/${crypto.randomUUID()}`;
		const { endpointId, hits } = await registered(bot, botId, url);
		try {
			const shown = await command(owner, 'show', '/webhook');
			expect(shown.frame.result).toEqual({});
			expect(shown.notice!.params.body.text).toContain(url);
			expect(shown.notice!.params.body.text).toContain(endpointId);
			expect(shown.notice!.params.body.text).toContain(': on,');
			await command(owner, 'pause', '/webhook pause');
			expect((await request(bot, 'paused', 'push_register', { kind: 'webhook', url })).result).toEqual({ endpoint_id: endpointId, state: 'paused' });
			bot.close();
			await disconnected(botId);
			await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId}`, mentions: [botId] } });
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(hits.filter((hit) => isCall(hit))).toEqual([]);
			await command(owner, 'resume', '/webhook resume');
			await vi.waitFor(async () => expect((await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId)[0])).state).toBe('on'));
			await command(owner, 'remove', '/webhook remove');
			expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId))).toEqual([]);
			expect((await command(owner, 'none', '/webhook')).notice!.params.body.text).toMatch(/has no webhook/);
			expect((await command(owner, 'bad', '/webhook bogus')).frame.error).toBeDefined();
		} finally { owner.close(); }
	});

	it('lets the owner add a webhook for a bot that sends no push_register, showing the endpoint_id it answers with', async () => {
		const owner = await signedIn(unique('adder'));
		try {
			// No bot yet: /invite-bot creates it.
			const early = await command(owner, 'early', '/webhook add https://bot.example/none');
			expect(early.frame.error).toMatchObject({ message: 'You do not have a bot yet. Use /invite-bot to create a bot account' });
			const { peer: bot, botId } = await botOf(owner);
			bot.close();
			// The bot's endpoint is not ready at first: it learns its endpoint_id from the owner.
			let endpointId: string | undefined;
			const hits = endpoint({ endpointId: () => endpointId });
			const url = `https://bot.example/added/${crypto.randomUUID()}`;
			const added = await command(owner, 'add', `/webhook add ${url} thin mentions,private`);
			expect(added.frame.result).toEqual({});
			const text = added.notice!.params.body.text as string;
			const shown = text.match(/`(wh_[A-Za-z0-9_-]+)`/)![1];
			expect(text).toContain(`Registered ${url} for your bot (\`${botId}\`): verifying, called for mentions, private, mode thin.`);
			const stored = await hookOf(botId, url);
			expect(stored).toMatchObject({ endpointId: shown, mode: 'thin', state: 'verifying' });
			// Its tries go unanswered, so it ends failing; adding it again, once the bot knows its endpoint_id, verifies it.
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('failing'));
			endpointId = shown;
			// The url alone: the triggers and mode given before are kept.
			const again = await command(owner, 'again', `/webhook add ${url}`);
			expect(again.notice!.params.body.text).toContain(`\`${shown}\``);
			expect(await hookOf(botId, url)).toMatchObject({ endpointId: shown, mode: 'thin' });
			expect(again.notice!.params.body.text).toContain('called for mentions, private, mode thin');
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
			expect(hits.some((hit) => hit.headers.get('webhook-challenge') !== null)).toBe(true);
			// It is called as one the bot registered: a mention, while the bot has no connection open.
			await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId} hi`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall).length).toBeGreaterThan(0));
			// One its owner paused stays paused when added again, and the notice says how to resume it.
			await command(owner, 'pause', '/webhook pause');
			const paused = await command(owner, 'paused-add', `/webhook add ${url}`);
			expect(paused.notice!.params.body.text).toContain('paused, called for mentions, private, mode thin');
			expect(paused.notice!.params.body.text).toContain('`/webhook resume` verifies it again');
			// Bad arguments are the push_register refusals, and the usage error.
			expect((await command(owner, 'http', '/webhook add http://bot.example/plain')).frame.error).toBeDefined();
			expect((await command(owner, 'none-supported', `/webhook add ${url} badge`)).frame.error).toMatchObject({ message: 'triggers does not select a trigger that this server supports for webhooks' });
			expect((await command(owner, 'too-many', `/webhook add ${url} thin mentions extra`)).frame.error).toBeDefined();
			await command(owner, 'cleanup', '/webhook remove');
		} finally { owner.close(); }
	});

	it('refuses /webhook add to guests and bots, and holds an owner to the bot\'s caps and registration rate', async () => {
		const guest = await connect();
		const owner = await signedIn(unique('grinder'));
		const role = await roleBot();
		try {
			await guest.next();
			await request(guest, 'guest-auth', 'auth', { scheme: 'guest' });
			expect((await command(guest, 'guest', '/webhook add https://bot.example/guest')).frame.error).toMatchObject({ code: -32001 });
			const { peer: bot, botId } = await botOf(owner);
			try {
				// Neither an owner's bot nor a /role bot runs owner commands, so neither registers for another account.
				expect((await command(bot, 'bot', '/webhook add https://bot.example/bot')).frame.error).toMatchObject({ code: -32001, message: "Bots can't use /webhook" });
				expect((await command(role.peer, 'role', '/webhook add https://bot.example/role')).frame.error).toMatchObject({ code: -32001, message: "Bots can't use /webhook" });
			} finally { bot.close(); }
			endpoint();
			// At most WEBHOOK_LIMITS.perUser for the bot: the next url is refused, as push_register's would be.
			const base = `https://bot.example/grind/${crypto.randomUUID()}`;
			for (let index = 0; index < WEBHOOK_LIMITS.perUser; index++) expect((await command(owner, `add-${index}`, `/webhook add ${base}/${index}`)).frame.result).toEqual({});
			const over = await command(owner, 'over', `/webhook add ${base}/over`);
			expect(over.frame.error).toMatchObject({ code: -32001 });
			expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId).length)).toBe(WEBHOOK_LIMITS.perUser);
			// Adding again, refused or not, spends the bot's registrations a minute, shared with its push_register: then retry_after.
			let limited: Frame | undefined;
			for (let index = 0; index < 12 && !limited; index++) {
				const again = await command(owner, `again-${index}`, `/webhook add ${base}/0`);
				if (again.frame.error?.data?.retry_after) limited = again.frame;
			}
			expect(limited?.error).toMatchObject({ message: 'Push registrations limited', data: { retry_after: expect.any(Number) } });
			await command(owner, 'cleanup', '/webhook remove');
		} finally { guest.close(); owner.close(); role.peer.close(); }
	});
});

/**
 * A response the test sends when it chooses: the call waits until then, as
 * one to a slow bot does. The answer is made where the call waits (a
 * promise the test resolved would be another context's I/O).
 */
function held() {
	const answers: Array<{ status: number; body?: string }> = [];
	return {
		respond: async () => {
			while (!answers.length) await new Promise((resolve) => setTimeout(resolve, 10));
			const { status, body } = answers.shift()!;
			return new Response(body ?? null, { status });
		},
		release: (status: number, body?: string) => { answers.push({ status, ...(body !== undefined ? { body } : {}) }); },
	};
}

/** The bot's posts, as stored. */
const postsOf = (botId: string) => runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ n: number }>(
	'SELECT COUNT(*) AS n FROM message_state WHERE author_id = ?', botId).one().n);

describe('kill switch', () => {
	it('keeps an owner\'s pause that lands while a call is out: its failure, success and frames change nothing', async () => {
		const owner = await signedIn(unique('killswitch'));
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/kill/${crypto.randomUUID()}`;
		const answer = held();
		const { endpointId, hits } = await registered(bot, botId, url, {}, answer.respond);
		// No retries: an answer that fails is given up at once.
		await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = []; });
		bot.close();
		await disconnected(botId);
		const mention = (id: string) => request(owner, id, 'message', { room_id: 'general', body: { text: `@${botId} ${id}`, mentions: [botId] } });
		const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
		try {
			// A 503 that comes back after the pause: not `failing`, and no failure counted.
			await mention('one');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			await command(owner, 'pause', '/webhook pause');
			answer.release(503);
			await settle();
			expect(await hookOf(botId, url)).toMatchObject({ state: 'paused', failures: 0 });
			expect((await hookOf(botId, url))?.reason).toBeUndefined();

			// A 2xx that comes back after the pause: not `on`, and its frames do not run.
			await command(owner, 'resume', '/webhook resume');
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
			await mention('two');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			await command(owner, 'pause-again', '/webhook pause');
			answer.release(200, JSON.stringify({ id: 'late', method: 'message', params: { room_id: 'general', body: { text: 'after the pause' } } }));
			await settle();
			expect((await hookOf(botId, url))?.state).toBe('paused');
			expect(await postsOf(botId)).toBe(0);
			expect(hits.filter(isErrorCall)).toEqual([]);

			// A count of calls given up that a verification reset while a call was out is not written back.
			await command(owner, 'resume-again', '/webhook resume');
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
			await runInDurableObject(stub(), (instance) => {
				(instance as unknown as Runtime).store.webhooks!.update({ userId: botId, endpointId, state: 'failing', reason: 'delivery: HTTP 503 from the URL', failures: 3 });
			});
			await mention('three');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(3));
			await runInDurableObject(stub(), async (instance) => {
				const runtime = instance as unknown as Runtime & { verifyWebhook(hook: unknown): Promise<void> };
				await runtime.verifyWebhook(runtime.store.webhooks!.of(botId)[0]);
			});
			expect(await hookOf(botId, url)).toMatchObject({ state: 'on', failures: 0 });
			answer.release(503);
			await vi.waitFor(async () => expect(await hookOf(botId, url)).toMatchObject({ state: 'failing', failures: 1, reason: 'delivery: HTTP 503 from the URL' }));
		} finally { owner.close(); }
	});

	it('runs none of a 2xx answer\'s frames left once the owner pauses the webhook while they run', async () => {
		const owner = await signedIn(unique('midpause'));
		const { peer: bot, botId } = await roleBot();
		const url = `https://bot.example/midpause/${crypto.randomUUID()}`;
		await registered(bot, botId, url);
		bot.close();
		await disconnected(botId);
		try {
			const ownerId = (await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId)[0])).userId;
			expect(ownerId).toBe(botId);
			// The first frame pauses the webhook as its owner would (a /role bot has none: through the store), the rest must not run.
			await runInDurableObject(stub(), async (instance) => {
				const runtime = instance as unknown as Runtime & FrameRunner & { processFrame(connection: unknown, text: string): Promise<void> };
				const store = runtime.store;
				const hook = store.webhooks!.of(botId)[0];
				const original = runtime.processFrame.bind(runtime);
				let frames = 0;
				runtime.processFrame = async (connection, text) => {
					frames += 1;
					await original(connection, text);
					if (frames === 1) store.webhooks!.update({ userId: botId, endpointId: hook.endpointId, state: 'paused' });
				};
				try {
					const post = (id: string) => JSON.stringify({ id, method: 'message', params: { room_id: 'general', body: { text: id } } });
					await runtime.runWebhookFrames(hook, store.accounts.get(botId), [post('first'), post('second'), post('third')].join('\n'), Date.now() + 60_000, [], 1);
				} finally {
					runtime.processFrame = original;
				}
				expect(frames).toBe(1);
			});
			expect(await postsOf(botId)).toBe(1);
		} finally { owner.close(); }
	});
});

describe('stopped for failures', () => {
	it('reports a webhook stopped after calls given up in a row as paused, with why, apart from its owner\'s pause, until it registers again', async () => {
		const owner = await signedIn(unique('stopped'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/stopped/${crypto.randomUUID()}`;
		const { endpointId, hits } = await registered(bot, botId, url, {}, () => new Response(null, { status: 404 }));
		bot.close();
		await disconnected(botId);
		const mention = (id: string) => request(owner, id, 'message', { room_id: 'general', body: { text: `@${botId} ${id}`, mentions: [botId] } });
		try {
			// Two short of the calls given up in a row that stop it: still called, its call's token signs in.
			await runInDurableObject(stub(), (instance) => {
				(instance as unknown as Runtime).store.webhooks!.update({ userId: botId, endpointId, state: 'failing', reason: 'delivery: HTTP 404 from the URL', failures: WEBHOOK_LIMITS.failingAfter - 2 });
			});
			await mention('warm');
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.failures).toBe(WEBHOOK_LIMITS.failingAfter - 1));
			const callToken = hits.filter(isCall).at(-1)!.json.params.token as string;
			const tokened = await connect(null);
			await tokened.next();
			expect((await request(tokened, 'auth', 'auth', { scheme: 'token', token: callToken })).result.you.user_id).toBe(botId);
			// One short; the next is given up too.
			await mention('last-straw');
			await vi.waitFor(async () => expect((await hookOf(botId, url))?.failures).toBe(WEBHOOK_LIMITS.failingAfter));
			// Stopped (reported `paused`): the connection a call's token signed in is closed, and the token signs in no more.
			await vi.waitFor(() => expect(tokened.closed()).toEqual({ code: 1008, reason: 'Webhook stopped after its calls failed' }));
			const late = await connect(null);
			try {
				await late.next();
				expect((await request(late, 'auth', 'auth', { scheme: 'token', token: callToken })).error).toMatchObject({ code: -32001, message: 'auth: this webhook token is not valid or has expired' });
			} finally { late.close(); }
			const calls = hits.filter(isCall).length;
			// `paused` while server policy stops the deliveries, with why, as the delivery failed (§4.9.1).
			const shown = (await command(owner, 'show', '/webhook')).notice!.params.body.text as string;
			expect(shown).toContain(`(\`${endpointId}\`): paused after its calls failed, until the bot registers it again or you resume it, called for mentions, replies, private, mode full; the last delivery failed: HTTP 404 from the URL`);
			await mention('not-called');
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(hits.filter(isCall)).toHaveLength(calls);
			// Registering again ends it: verified again, and `failing`, with why, until that passes (§4.9.1).
			const back = await again(token);
			try {
				expect((await request(back, 'again', 'push_register', { kind: 'webhook', url })).result).toEqual({ endpoint_id: endpointId, state: 'failing', reason: 'delivery: HTTP 404 from the URL' });
				await vi.waitFor(async () => expect(await hookOf(botId, url)).toMatchObject({ state: 'on', failures: 0 }));
				// The owner's pause, over a stop for failures too, has no reason; resume still verifies it again.
				await runInDurableObject(stub(), (instance) => {
					(instance as unknown as Runtime).store.webhooks!.update({ userId: botId, endpointId, state: 'failing', reason: 'delivery: HTTP 404 from the URL', failures: WEBHOOK_LIMITS.failingAfter });
				});
				await command(owner, 'pause', '/webhook pause');
				expect((await request(back, 'paused', 'push_register', { kind: 'webhook', url })).result).toEqual({ endpoint_id: endpointId, state: 'paused' });
				expect((await command(owner, 'show-paused', '/webhook')).notice!.params.body.text).toContain(`(\`${endpointId}\`): paused, called for`);
				await command(owner, 'resume', '/webhook resume');
				await vi.waitFor(async () => expect(await hookOf(botId, url)).toMatchObject({ state: 'on', failures: 0 }));
			} finally { back.close(); }
		} finally { owner.close(); }
	});
});

describe('call token message rooms', () => {
	it('refuses a reaction or a move that names a message in a room the token may not act in, whatever room_id says', async () => {
		const owner = await signedIn(unique('scoper'));
		const { peer: bot, botId } = await botOf(owner);
		const thread = (await request(owner, 'thread', 'room_set', { parent_room_id: 'general', title: 'Asked here' })).result.room_id as string;
		const elsewhere = (await request(owner, 'elsewhere-room', 'room_set', { parent_room_id: 'general', title: 'Not in the call' })).result.room_id as string;
		const { hits } = await registered(bot, botId, `https://bot.example/scope/${crypto.randomUUID()}`);
		// A message of the owner's and one of the bot's in a room the call will not list.
		const theirs = (await request(owner, 'theirs', 'message', { room_id: elsewhere, body: { text: 'not for the bot' } })).result.message_id as string;
		const mine = (await request(bot, 'mine', 'message', { room_id: elsewhere, body: { text: 'the bot was here' } })).result.message_id as string;
		bot.close();
		await disconnected(botId);
		const refused = (method: string) => ({ code: -32001, message: `${method}: a webhook token acts only in the bot's rooms and the rooms its call listed` });
		try {
			const asked = (await request(owner, 'ask', 'message', { room_id: thread, body: { text: `@${botId} help?`, mentions: [botId] } })).result.message_id as string;
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			const peer = await connect(null);
			try {
				await peer.next();
				expect((await request(peer, 'auth', 'auth', { scheme: 'token', token: hits.filter(isCall)[0].json.params.token })).result.you.user_id).toBe(botId);
				// A reaction names only the message: its room is the message's.
				expect((await request(peer, 'react-theirs', 'reactions', { message_id: theirs, emojis: ['👀'] })).error).toMatchObject(refused('reactions'));
				expect((await request(peer, 'react-theirs-claimed', 'reactions', { room_id: thread, message_id: theirs, emojis: ['👀'] })).error).toMatchObject(refused('reactions'));
				expect((await request(peer, 'react-asked', 'reactions', { message_id: asked, emojis: ['👀'] })).error).toBeUndefined();
				// A move into a listed room needs its source room in scope too.
				expect((await request(peer, 'move-in', 'message', { message_id: mine, room_id: thread, body: { text: 'moved' } })).error).toMatchObject(refused('message'));
				expect((await request(peer, 'edit-there', 'message', { message_id: mine, room_id: elsewhere, body: { text: 'edited' } })).error).toMatchObject(refused('message'));
			} finally { peer.close(); }
			const stored = await runInDurableObject(stub(), (_instance, state) => ({
				reactions: state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM reaction_state WHERE message_id = ?', theirs).one().n,
				room: state.storage.sql.exec<{ room_id: string }>('SELECT room_id FROM message_state WHERE message_id = ?', mine).one().room_id,
			}));
			expect(stored).toEqual({ reactions: 0, room: elsewhere });
		} finally { owner.close(); }
	});
});

describe('call allowances', () => {
	/** Sets the bot's count of calls today, as charging that many would (WebhooksModule.chargeCall); 0 also forgets it was spent, as a new day does. */
	const setCallsToday = (botId: string, count: number) => runInDurableObject(stub(), (instance) => {
		const module = (sqliteOf((instance as unknown as Runtime).store) as unknown as { webhooks: any }).webhooks;
		const now = Date.now();
		module.core.reserved('testCalls', { reads: 16, writes: 16 }, false, now, (sql: any) => sql.transaction(() => {
			const effective = module.core.effectiveNow(now);
			sql.updateLimitRow(sql.limitRow('webhook', `user:${botId}`, effective), { day: dayFor(effective), posts_day: count }, effective);
		}));
		if (count === 0) module.spentOn.clear();
	});

	it('skips calls past the bot\'s allowance before building them, counts them in skipped, and charges verifications', async () => {
		const owner = await signedIn(unique('spender'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/spend/${crypto.randomUUID()}`;
		const { hits } = await registered(bot, botId, url);
		bot.close();
		await disconnected(botId);
		const mention = (id: string) => request(owner, id, 'message', { room_id: 'general', body: { text: `@${botId} ${id}`, mentions: [botId] } });
		const built = () => runInDurableObject(stub(), (instance) => (instance as unknown as { webhookCallsBuilt?: number }).webhookCallsBuilt ?? 0);
		await runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as { callWebhook: (...args: unknown[]) => Promise<void>; webhookCallsBuilt?: number };
			const original = runtime.callWebhook.bind(runtime);
			runtime.webhookCallsBuilt = 0;
			runtime.callWebhook = (...args: unknown[]) => { runtime.webhookCallsBuilt! += 1; return original(...args); };
		});
		try {
			await mention('first');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			await setCallsToday(botId, WEBHOOK_LIMITS.callsPerUserDay);
			// The first past it is built and refused as it is charged; then the allowance is known spent,
			// and each call after is skipped before it is built.
			await mention('refused');
			await vi.waitFor(async () => expect(await built()).toBe(2));
			for (const id of ['skipped-1', 'skipped-2']) await mention(id);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(await built()).toBe(2);
			expect(hits.filter(isCall)).toHaveLength(1);
			// A verification is charged as a call: past the allowance, none is sent.
			const challenges = hits.filter((hit) => hit.headers.get('webhook-challenge') !== null).length;
			const back = await again(token);
			try {
				const other = `https://bot.example/spend-other/${crypto.randomUUID()}`;
				expect((await request(back, 'other', 'push_register', { kind: 'webhook', url: other })).result.state).toBe('verifying');
				await vi.waitFor(async () => expect(await hookOf(botId, other)).toMatchObject({ state: 'failing', reason: "verification: the day's webhook calls are spent" }));
				expect(hits.filter((hit) => hit.headers.get('webhook-challenge') !== null)).toHaveLength(challenges);
				expect((await request(back, 'drop-other', 'push_unregister', { url: other })).error).toBeUndefined();
			} finally { back.close(); }
			await disconnected(botId);
			// The next day: the three calls left out are counted, and since is left out.
			await setCallsToday(botId, 0);
			await mention('next-day');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			const params = hits.filter(isCall)[1].json.params;
			expect(params.skipped).toBe(3);
			expect(params).not.toHaveProperty('since');
		} finally {
			owner.close();
			await runInDurableObject(stub(), (instance) => { delete (instance as unknown as { callWebhook?: unknown }).callWebhook; });
		}
	});

	it('counts in skipped the calls that records left out past the 20 waiting would have taken, not the records', async () => {
		const owner = await signedIn(unique('flood'));
		const { peer: bot, botId } = await botOf(owner);
		const answer = held();
		const { hits } = await registered(bot, botId, `https://bot.example/flood/${crypto.randomUUID()}`, {}, answer.respond);
		bot.close();
		await disconnected(botId);
		// Several posters, to stay under each one's posting limit.
		const posters = [owner, await signedIn(unique('flooder')), await signedIn(unique('flooder')), await signedIn(unique('flooder')), await signedIn(unique('flooder'))];
		let turn = 0;
		const mention = async (id: string) => expect((await request(posters[turn++ % posters.length], id, 'message', { room_id: 'general', body: { text: `@${botId} ${id}`, mentions: [botId] } })).error, id).toBeUndefined();
		try {
			await mention('in-flight');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			// 20 wait for the next call; the 3 past them would have taken one more.
			for (let index = 0; index < WEBHOOK_LIMITS.messagesPerCall + 3; index++) await mention(`burst-${index}`);
			answer.release(202);
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			answer.release(202);
			const params = hits.filter(isCall)[1].json.params;
			expect(params.messages).toHaveLength(WEBHOOK_LIMITS.messagesPerCall);
			expect(params.skipped).toBe(1);
			expect(params).not.toHaveProperty('since');
		} finally { for (const poster of posters) poster.close(); }
	}, 20_000);
});

describe('webhook state in memory', () => {
	type Queues = { webhookQueues: Map<string, unknown> };

	it('drops a webhook\'s calls in memory when it is removed, and closes the connections its calls\' tokens signed in', async () => {
		const owner = await signedIn(unique('pruned'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/pruned/${crypto.randomUUID()}`;
		const { endpointId, hits } = await registered(bot, botId, url);
		bot.close();
		await disconnected(botId);
		const queued = () => runInDurableObject(stub(), (instance) => (instance as unknown as Queues).webhookQueues.has(endpointId));
		try {
			await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId} hi`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			expect(await queued()).toBe(true);
			const tokened = await connect(null);
			await tokened.next();
			expect((await request(tokened, 'auth', 'auth', { scheme: 'token', token: hits.find(isCall)!.json.params.token })).result.you.user_id).toBe(botId);
			const back = await again(token);
			try {
				expect((await request(back, 'unregister', 'push_unregister', { url })).error).toBeUndefined();
				// The bot's own token's connection stays; the call token's is closed with its webhook.
				await vi.waitFor(() => expect(tokened.closed()).toEqual({ code: 1008, reason: 'Webhook removed' }));
				expect(back.closed()).toBeUndefined();
			} finally { back.close(); }
			expect(await queued()).toBe(false);
		} finally { owner.close(); }
	});

	it('removes all of a bot\'s webhooks with push_unregister by kind, as removing one does, and leaves its web push registration', async () => {
		const owner = await signedIn(unique('bykind'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/bykind/${crypto.randomUUID()}`;
		const { endpointId, hits } = await registered(bot, botId, url);
		const browser = await testBrowser();
		const pushUrl = `https://push.example.net/send/bykind-${crypto.randomUUID()}`;
		expect((await request(bot, 'webpush', 'push_register', { kind: 'webpush', url: pushUrl, subscription_keys: { p256dh: browser.p256dh, auth: browser.auth } })).result).toEqual({ state: 'on' });
		bot.close();
		await disconnected(botId);
		const queued = () => runInDurableObject(stub(), (instance) => (instance as unknown as { webhookQueues: Map<string, unknown> }).webhookQueues.has(endpointId));
		try {
			await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId} hi`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			expect(await queued()).toBe(true);
			const tokened = await connect(null);
			await tokened.next();
			expect((await request(tokened, 'auth', 'auth', { scheme: 'token', token: hits.find(isCall)!.json.params.token })).result.you.user_id).toBe(botId);
			const back = await again(token);
			try {
				// A second webhook whose verification is still being tried (its answer is wrong): it stops too.
				await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [300, 300]; });
				const slow = `https://bot.example/bykind-slow/${crypto.randomUUID()}`;
				expect((await request(back, 'slow', 'push_register', { kind: 'webhook', url: slow })).result.state).toBe('verifying');
				await vi.waitFor(() => expect(hits.filter((hit) => hit.url === slow)).toHaveLength(1));
				expect((await request(back, 'by-kind', 'push_unregister', { kind: 'webhook' })).result).toEqual({});
				await vi.waitFor(() => expect(tokened.closed()).toEqual({ code: 1008, reason: 'Webhook removed' }));
				expect(back.closed()).toBeUndefined();
				expect(await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId))).toEqual([]);
				expect(await queued()).toBe(false);
				// Past both retries: the removed one's verification was not tried again.
				await new Promise((resolve) => setTimeout(resolve, 800));
				expect(hits.filter((hit) => hit.url === slow)).toHaveLength(1);
				// Only webhooks went: the web push registration of the same user stays.
				const pushes = await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec('SELECT url FROM push_subscriptions WHERE user_id = ?', botId).toArray().map((row) => row.url));
				expect(pushes).toEqual([pushUrl]);
			} finally { back.close(); }
		} finally { owner.close(); }
	});

	it('leaves since out of the next call after records dropped while the account was no bot', async () => {
		const owner = await signedIn(unique('unbotted'));
		const { peer: bot, botId } = await roleBot();
		const { hits } = await registered(bot, botId, `https://bot.example/unbotted/${crypto.randomUUID()}`);
		bot.close();
		await disconnected(botId);
		const mention = (id: string) => request(owner, id, 'message', { room_id: 'general', body: { text: `@${botId} ${id}`, mentions: [botId] } });
		const setBot = (on: boolean) => runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.accounts.setRole({ userId: botId, role: 'bot', on }); });
		try {
			await mention('one');
			await mention('two');
			await vi.waitFor(() => expect(hits.filter(isCall).length).toBeGreaterThanOrEqual(1));
			await vi.waitFor(() => expect(hits.filter(isCall).flatMap((hit) => hit.json.params.messages)).toHaveLength(2));
			await setBot(false);
			await mention('dropped');
			await new Promise((resolve) => setTimeout(resolve, 200));
			const before = hits.filter(isCall).length;
			await setBot(true);
			await mention('after');
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(before + 1));
			const last = hits.filter(isCall).at(-1)!.json.params;
			expect(last.messages.map((message: { body: { text: string } }) => message.body.text)).toEqual([`@${botId} after`]);
			expect(last).not.toHaveProperty('since');
		} finally { owner.close(); }
	});
});

describe('call token expiry', () => {
	it('closes a connection signed in with a call token at token_expires by its own deadline, with no frame from it', async () => {
		const owner = await signedIn(unique('expiring'));
		const { peer: bot, botId } = await botOf(owner);
		const { hits } = await registered(bot, botId, `https://bot.example/expiring/${crypto.randomUUID()}`);
		bot.close();
		await disconnected(botId);
		const tokened = await connect(null);
		try {
			await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId}`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			const { token, token_expires: expires } = hits.find(isCall)!.json.params;
			await tokened.next();
			expect((await request(tokened, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(botId);
			const alarm = await runInDurableObject(stub(), async (instance, state) => {
				// The alarm comes by the token's expiry: pings, answered by the runtime, never wake the object.
				const scheduled = await state.storage.getAlarm();
				// Past its expiry, the alarm's pass over the connections' own deadlines closes it.
				for (const socket of state.getWebSockets()) {
					const attachment = socket.deserializeAttachment() as { webhookUntil?: number };
					if (attachment.webhookUntil === Number(expires)) socket.serializeAttachment({ ...attachment, webhookUntil: Date.now() - 1 });
				}
				(instance as unknown as { runConnectionDeadlines(now: number): void }).runConnectionDeadlines(Date.now());
				return scheduled;
			});
			expect(alarm).not.toBeNull();
			expect(alarm!).toBeLessThanOrEqual(Number(expires));
			await vi.waitFor(() => expect(tokened.closed()).toEqual({ code: 1008, reason: 'Webhook token expired; sign in again' }));
		} finally {
			tokened.close();
			owner.close();
		}
	});
});

describe('guest messages', () => {
	const setGuestPosting = (value: boolean) => runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { guestPosting: boolean } };
		server.config = { ...server.config, guestPosting: value };
	});

	it('calls a webhook for a guest\'s mention, which pushes to no one, and since chains through', async () => {
		const owner = await signedIn(unique('guesthost'));
		const { peer: bot, botId } = await botOf(owner);
		const { hits } = await registered(bot, botId, `https://bot.example/guest/${crypto.randomUUID()}`);
		bot.close();
		await disconnected(botId);
		const guest = await connect();
		await setGuestPosting(true);
		try {
			await guest.next();
			const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest' })).result.you.user_id as string;
			await request(owner, 'first', 'message', { room_id: 'general', body: { text: `@${botId} first`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			const posted = await request(guest, 'guest-mention', 'message', { room_id: 'general', body: { text: `@${botId} hi`, mentions: [botId] } });
			expect(posted.error).toBeUndefined();
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			const [first, second] = hits.filter(isCall).map((hit) => hit.json.params);
			expect(second.since).toBe(first.last_log_id);
			expect(second.matches).toEqual([{ message_id: posted.result.message_id, triggers: ['mentions', 'joined'] }]);
			expect(second.messages[0].from.user_id).toBe(guestId);
		} finally {
			await setGuestPosting(false);
			guest.close();
			owner.close();
		}
	});
});

describe('membership while a call is out', () => {
	it('keeps a private room the bot is not in out of what waits for the next call, so a mention behind it is not left out', async () => {
		const owner = await signedIn(unique('outsider'));
		const { peer: bot, botId } = await botOf(owner);
		const answer = held();
		// The default triggers, `private` among them.
		const { hits } = await registered(bot, botId, `https://bot.example/outsider/${crypto.randomUUID()}`, {}, answer.respond);
		bot.close();
		await disconnected(botId);
		// Several posters, to stay under each one's posting limit.
		const insiders = [unique('insider'), unique('insider')];
		const posters = [owner];
		for (const userId of insiders) posters.push(await signedIn(userId));
		let turn = 0;
		try {
			const roomId = (await request(owner, 'room', 'room_set', { private: true })).result.room_id as string;
			for (const userId of insiders) expect((await request(owner, `add-${userId}`, 'room_join', { room_id: roomId, user_id: userId })).error).toBeUndefined();
			await request(owner, 'in-flight', 'message', { room_id: 'general', body: { text: `@${botId} first`, mentions: [botId] } });
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(1));
			// More than the places that wait for the next call, in a private room the bot may not see.
			for (let index = 0; index <= WEBHOOK_LIMITS.messagesPerCall; index++) {
				const id = `private-${index}`;
				expect((await request(posters[turn++ % posters.length], id, 'message', { room_id: roomId, body: { text: id } })).error, id).toBeUndefined();
			}
			const behind = await request(posters[1], 'behind', 'message', { room_id: 'general', body: { text: `@${botId} behind`, mentions: [botId] } });
			expect(behind.error).toBeUndefined();
			answer.release(202);
			await vi.waitFor(() => expect(hits.filter(isCall)).toHaveLength(2));
			answer.release(202);
			const [first, second] = hits.filter(isCall).map((hit) => hit.json.params);
			expect(second.messages.map((message: { message_id: string }) => message.message_id)).toEqual([behind.result.message_id]);
			expect(second.since).toBe(first.last_log_id);
			expect(second).not.toHaveProperty('skipped');
		} finally { for (const poster of posters) poster.close(); }
	}, 20_000);
});
