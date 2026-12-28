import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { connect as open, exchange, request, type Peer } from './helpers/socket';
import { importWebhookSigningKey, verificationResponse } from '../src/webhook';
import type { Store } from '../src/store';
import { cleanName } from '../src/content/user';

// Push kind `webhook` (protocol §4.9.4) across the object's restarts: in a
// file of its own, since an eviction waits for the work earlier suites left
// running (test/webhook.integration.test.ts retries a minute apart).

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const connect = (origin: string | null = 'http://localhost:5173') => open({ ip: `198.51.100.${nextIp++}`, origin });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

type Runtime = { store: Store; issueSession(userId: string, origin: string, now: number): Promise<string> };
type Hit = { url: string; headers: Headers; body: string };

async function signedIn(userId: string): Promise<Peer> {
	const token = await runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as Runtime;
		runtime.store.accounts.register({
			userId, name: cleanName(`Name of ${userId}`), userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
		return runtime.issueSession(userId, 'http://localhost:5173', Date.now());
	});
	const peer = await connect();
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
	return peer;
}

/** The owner's bot, signed in with its token. */
async function botOf(owner: Peer): Promise<{ peer: Peer; botId: string }> {
	const { skipped } = await exchange(owner, 'invite-bot', 'command', { room_id: 'general', body: { text: '/invite-bot' } });
	const notice = skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!;
	const token = notice.params.body.text.match(/```\n(apron_bot_[A-Za-z0-9_-]+)\n```/)![1];
	const peer = await connect(null);
	await peer.next();
	return { peer, botId: (await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id };
}

let cachedKey: Uint8Array<ArrayBuffer> | undefined;
const publicKey = async () => cachedKey ??= (await importWebhookSigningKey(env.WEBHOOK_SIGNING_KEY!)).publicKey;

/**
 * Catches every outbound request: a verification is answered for
 * `endpointId()` once `answer()` lets it (until then it waits, as a slow bot
 * does), a call with 202.
 */
function endpoint(endpointId: () => string | undefined, answer: () => boolean = () => true): Hit[] {
	const hits: Hit[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input as RequestInfo, init as RequestInit);
		hits.push({ url: request.url, headers: request.headers, body: await request.text() });
		const challenge = request.headers.get('webhook-challenge');
		if (challenge === null) return new Response(null, { status: 202 });
		while (!answer()) await new Promise((resolve) => setTimeout(resolve, 10));
		const id = endpointId();
		return new Response(null, { status: 204, headers: id ? { 'webhook-challenge-response': await verificationResponse(await publicKey(), id, challenge) } : {} });
	});
	return hits;
}

const hookOf = (botId: string) => runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId)[0]);
const challenges = (hits: Hit[]) => hits.filter((hit) => hit.headers.get('webhook-challenge') !== null);

/** Registers the bot's webhook and waits until its url passes; retries come in milliseconds. */
async function registered(bot: Peer, botId: string, url: string): Promise<{ endpointId: string; hits: Hit[] }> {
	await runInDurableObject(stub(), (instance) => { (instance as unknown as { webhookRetryDelaysMs: number[] }).webhookRetryDelaysMs = [50, 50]; });
	let endpointId: string | undefined;
	const hits = endpoint(() => endpointId);
	endpointId = (await request(bot, 'register', 'push_register', { kind: 'webhook', url })).result.endpoint_id;
	await vi.waitFor(async () => expect((await hookOf(botId))?.state).toBe('on'));
	return { endpointId: endpointId!, hits };
}

afterEach(() => { vi.restoreAllMocks(); });

it('leaves no timer running once a call or verification is answered, so the object can rest', async () => {
	const owner = await signedIn(unique('resting'));
	const { peer: bot, botId } = await botOf(owner);
	await registered(bot, botId, `https://bot.example/resting/${crypto.randomUUID()}`);
	bot.close();
	owner.close();
	// An eviction waits for the object's work to end: a timeout still armed after the answer would hold it for 30 seconds.
	const evicted = evictDurableObject(stub()).then(() => 'evicted');
	expect(await Promise.race([evicted, new Promise((resolve) => setTimeout(() => resolve('still busy'), 3_000))])).toBe('evicted');
});

it('verifies again a webhook a lost instance left verifying, once, where the registrations are first read', async () => {
	const owner = await signedIn(unique('restarted'));
	const { peer: bot, botId } = await botOf(owner);
	const url = `https://bot.example/restarted/${crypto.randomUUID()}`;
	const { endpointId } = await registered(bot, botId, url);
	bot.close();
	owner.close();
	vi.restoreAllMocks();
	// As a lost instance leaves it: `verifying`, the verification that was deciding it gone with it.
	await runInDurableObject(stub(), (_instance, state) => {
		state.storage.sql.exec("UPDATE webhooks SET state = 'verifying', error = 'verification: no answer within 30 seconds' WHERE endpoint_id = ?", endpointId);
	});
	await evictDurableObject(stub());
	// The new instance: the challenge waits for the test, so a second verification would show.
	let answer = false;
	const hits = endpoint(() => endpointId, () => answer);
	const poster = await signedIn(unique('poster'));
	try {
		expect((await hookOf(botId))?.state).toBe('verifying');
		// Any message reads the registrations: the verification starts again, once.
		await request(poster, 'any', 'message', { room_id: 'general', body: { text: 'anyone?' } });
		await vi.waitFor(() => expect(challenges(hits)).toHaveLength(1));
		await request(poster, 'another', 'message', { room_id: 'general', body: { text: 'still here' } });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(challenges(hits)).toHaveLength(1);
		answer = true;
		await vi.waitFor(async () => expect((await hookOf(botId))?.state).toBe('on'));
	} finally { poster.close(); }
});
