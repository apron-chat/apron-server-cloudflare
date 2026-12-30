import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect as open, exchange, request, type Peer } from './helpers/socket';
import { importWebhookSigningKey, verificationResponse } from '../src/webhook';
import type { Store } from '../src/store';
import { testBrowser } from './helpers/webpush';
import { cleanName } from '../src/content/user';

// The push trigger `reactions` (protocol §4.9.2) for push kind `webhook`
// (§4.9.4), and its filters (extension `ext:push_filters`), against the real
// Durable Object: other users' new reaction sets call a bot's webhook, a full
// call carries the current snapshot of each reacted message, and the filters
// pick the emoji and the rooms. In a file of its own, so that the reactions
// here call no webhook of test/webhook.integration.test.ts.

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const connect = (origin: string | null = 'http://localhost:5173') => open({ ip: `198.51.100.${nextIp++}`, origin });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

type Runtime = { store: Store; issueSession(userId: string, origin: string, now: number): Promise<string>; webhookRetryDelaysMs: readonly number[] };
type Hit = { url: string; headers: Headers; body: string; json: any };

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

/** The owner's bot (`/invite-bot`), signed in with its token: an account with the role `bot`. */
async function botOf(owner: Peer): Promise<{ peer: Peer; botId: string; token: string }> {
	const { skipped } = await exchange(owner, 'invite-bot', 'command', { room_id: 'general', body: { text: '/invite-bot' } });
	const notice = skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!;
	const token = notice.params.body.text.match(/```\n(apron_bot_[A-Za-z0-9_-]+)\n```/)![1];
	const peer = await connect(null);
	await peer.next();
	const you = (await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you;
	expect(you.roles).toEqual(['bot']);
	return { peer, botId: you.user_id, token };
}

/**
 * A registered user an admin made a bot (`/role <user_id> bot`), signed in
 * with an invite token, whose user_id starts `bot_`: it may hold a webhook
 * here whether or not it keeps the role (webhookAccount).
 */
async function roleBot(): Promise<{ peer: Peer; botId: string }> {
	const botId = unique('bot_rolebot');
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

/** A call, not a verification nor an error call. */
const isCall = (hit: Hit) => hit.json?.method === 'webhook' && hit.headers.get('webhook-challenge') === null && hit.json.params.errors === undefined;

let cachedKey: Uint8Array<ArrayBuffer> | undefined;
const publicKey = async () => cachedKey ??= (await importWebhookSigningKey(env.WEBHOOK_SIGNING_KEY!)).publicKey;

/**
 * One stand-in for every outbound request: a verification is answered for
 * the endpoint the url was registered with (`endpoints`), a call with 202.
 */
const endpoints = new Map<string, string>();
/** Calls to a url wait on its promise here before they are answered. */
const holds = new Map<string, Promise<void>>();
/** A call's answer body by url (frames, one a line), from its params; none answers 202 with no body. */
const answers = new Map<string, (params: any) => string | undefined>();
let hits: Hit[] = [];
function endpoint(): void {
	hits = [];
	holds.clear();
	answers.clear();
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input as RequestInfo, init as RequestInit);
		const body = await request.text();
		let json: any;
		try { json = JSON.parse(body); } catch { json = undefined; }
		hits.push({ url: request.url, headers: request.headers, body, json });
		const challenge = request.headers.get('webhook-challenge');
		if (challenge === null) {
			await holds.get(request.url);
			const answer = json ? answers.get(request.url)?.(json.params) : undefined;
			return answer ? new Response(answer, { status: 200 }) : new Response(null, { status: 202 });
		}
		const id = endpoints.get(request.url);
		const answer = id ? await verificationResponse(await publicKey(), id, challenge) : null;
		return new Response(null, { status: 204, headers: answer ? { 'webhook-challenge-response': answer } : {} });
	});
}

/** The calls made to `url`, in order. */
const callsTo = (url: string) => hits.filter((hit) => hit.url === url && isCall(hit)).map((hit) => hit.json.params);

/** A bot's registration of `url`, as stored. */
function hookOf(botId: string, url: string) {
	return runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).store.webhooks!.of(botId).find((hook) => hook.url === url));
}

/** Registers the bot's webhook over its connection and waits for it to be verified. */
async function registered(bot: Peer, botId: string, url: string, params: Record<string, unknown>): Promise<string> {
	const reply = await request(bot, `register-${crypto.randomUUID()}`, 'push_register', { kind: 'webhook', url, ...params });
	expect(reply.error).toBeUndefined();
	endpoints.set(url, reply.result.endpoint_id);
	await vi.waitFor(async () => expect((await hookOf(botId, url))?.state).toBe('on'));
	return reply.result.endpoint_id;
}

/** Removes the bot's webhooks, so that the reactions of later tests call none of them. */
async function forget(botId: string): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const webhooks = (instance as unknown as Runtime).store.webhooks!;
		for (const hook of webhooks.of(botId)) webhooks.forget({ userId: botId, endpointId: hook.endpointId });
	});
}

async function post(peer: Peer, text: string, roomId = 'general'): Promise<string> {
	const reply = await request(peer, `post-${crypto.randomUUID()}`, 'message', { room_id: roomId, body: { text } });
	expect(reply.error).toBeUndefined();
	return reply.result.message_id;
}

async function react(peer: Peer, messageId: string, emojis: string[]): Promise<void> {
	const reply = await request(peer, `react-${crypto.randomUUID()}`, 'reactions', { message_id: messageId, emojis });
	expect(reply.error, JSON.stringify(emojis)).toBeUndefined();
}

afterEach(() => { vi.restoreAllMocks(); });
beforeEach(async () => {
	await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [50, 50]; });
	endpoint();
});

describe('registration', () => {
	it('offers the trigger reactions to webhooks only, with ext:push_filters', async () => {
		const peer = await connect();
		try {
			const server = (await peer.next()).params;
			expect(server.capabilities).toContain('ext:push_filters');
			expect(server.push.webhook.triggers).toContain('reactions');
			// `records` only for ext:remote's links, as before.
			expect(server.push.webhook.triggers).toEqual(['mentions', 'replies', 'private', 'joined', 'reactions', 'records']);
			// A web push carries a message, which cannot say what a reaction changed.
			expect(server.push.webpush.triggers).not.toContain('reactions');
		} finally { peer.close(); }

		// For web push, `reactions` is a trigger it does not offer, and no filter applies.
		const browser = await testBrowser();
		const keys = { p256dh: browser.p256dh, auth: browser.auth };
		const person = await signedIn(unique('pushfilters'));
		try {
			const url = () => `https://push.example.net/w/${crypto.randomUUID()}`;
			expect((await request(person, 'only-reactions', 'push_register', { kind: 'webpush', url: url(), subscription_keys: keys, triggers: ['reactions'] })).error?.code).toBe(-32602);
			const filtered = await request(person, 'filtered', 'push_register', {
				kind: 'webpush', url: url(), subscription_keys: keys, triggers: ['mentions'], ext: { push_filters: { reactions: { emojis: ['🐛'] } } },
			});
			expect(filtered.error).toMatchObject({ code: -32602, message: 'ext.push_filters.reactions is not a filter that this server applies to webpush' });
		} finally { person.close(); }
		// A separate connection, below the repeated-violation close.
		const again = await signedIn(unique('pushfilters'));
		try {
			const url = () => `https://push.example.net/w/${crypto.randomUUID()}`;
			// Even with no filter in it: a filter of a trigger the server ignores for web push.
			const empty = await request(again, 'empty', 'push_register', { kind: 'webpush', url: url(), subscription_keys: keys, triggers: ['mentions'], ext: { push_filters: { reactions: {} } } });
			expect(empty.error).toMatchObject({ code: -32602, message: 'ext.push_filters.reactions is not a filter that this server applies to webpush' });
			// An `ext` that is not an object holds no filter: ignored, as before the extension.
			for (const ext of ['not an object', ['push_filters'], 1, null]) {
				const reply = await request(again, `ext-${JSON.stringify(ext)}`, 'push_register', { kind: 'webpush', url: url(), subscription_keys: keys, triggers: ['mentions'], ext });
				expect(reply.error, JSON.stringify(ext)).toBeUndefined();
			}
		} finally { again.close(); }
	});

	it('refuses filters it does not apply, unknown keys included, and all_public_rooms for an account without the role bot or without emojis', async () => {
		const owner = await signedIn(unique('filterowner'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/filters/${crypto.randomUUID()}`;
		try {
			const cases: Array<[string, unknown, number]> = [
				['an unknown trigger', { 'ext:x': {} }, -32602],
				['a trigger with no filters here', { mentions: { emojis: ['🐛'] } }, -32602],
				['an unknown filter', { reactions: { since: '1' } }, -32602],
				['emojis that is not a list', { reactions: { emojis: '🐛' } }, -32602],
				['all_public_rooms that is not a boolean', { reactions: { all_public_rooms: 1 } }, -32602],
				['an empty emojis', { reactions: { emojis: [] } }, -32602],
				['too many emojis', { reactions: { emojis: Array.from({ length: 17 }, (_, index) => `:e${index}:`) } }, -32001],
			];
			// Two bad requests per connection, below the repeated-violation close.
			for (let index = 0; index < cases.length; index += 2) {
				const peer = await connect(null);
				await peer.next();
				await request(peer, 'auth', 'auth', { scheme: 'token', token });
				try {
					for (const [label, filters, code] of cases.slice(index, index + 2)) {
						const reply = await request(peer, `bad-${label}`, 'push_register', { kind: 'webhook', url, triggers: ['reactions'], ext: { push_filters: filters } });
						expect(reply.error?.code, label).toBe(code);
					}
				} finally { peer.close(); }
			}
			// Filters of a trigger the registration does not hold: listed, or by default.
			const peer = await connect(null);
			await peer.next();
			await request(peer, 'auth', 'auth', { scheme: 'token', token });
			try {
				const listed = await request(peer, 'without-trigger', 'push_register', { kind: 'webhook', url, triggers: ['mentions'], ext: { push_filters: { reactions: { emojis: ['🐛'] } } } });
				expect(listed.error).toMatchObject({ code: -32602, message: 'ext.push_filters.reactions needs the trigger reactions in triggers' });
				const defaults = await request(peer, 'default-triggers', 'push_register', { kind: 'webhook', url, ext: { push_filters: { reactions: { all_public_rooms: true } } } });
				expect(defaults.error).toMatchObject({ code: -32602, message: 'ext.push_filters.reactions needs the trigger reactions in triggers' });
			} finally { peer.close(); }
			// Nothing was registered: a registration depends on each of its filters.
			expect(await hookOf(botId, url)).toBeUndefined();
			expect((await request(bot, 'good', 'push_register', { kind: 'webhook', url, triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['🐛'], all_public_rooms: true } } } })).error).toBeUndefined();
		} finally { await forget(botId); owner.close(); bot.close(); }

		// A `bot_` account that holds no role `bot` may hold a webhook here, but not every public room's reactions.
		const roleless = unique('bot_roleless');
		const peer = await signedIn(roleless);
		try {
			const refused = await request(peer, 'all-public', 'push_register', {
				kind: 'webhook', url: `https://bot.example/roleless/${crypto.randomUUID()}`, triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['🐛'], all_public_rooms: true } } },
			});
			expect(refused.error).toMatchObject({ code: -32001, message: 'ext.push_filters.reactions.all_public_rooms is for accounts with the role bot only' });
			expect((await request(peer, 'emojis-only', 'push_register', {
				kind: 'webhook', url: `https://bot.example/roleless/${crypto.randomUUID()}`, triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['🐛'] } } },
			})).error).toBeUndefined();
		} finally { await forget(roleless); peer.close(); }

		// A bot gets every public room's reactions only together with emojis (server policy).
		const another = await signedIn(unique('filterowner2'));
		const { peer: second, botId: secondId } = await botOf(another);
		const secondUrl = `https://bot.example/filters/${crypto.randomUUID()}`;
		try {
			const unfiltered = await request(second, 'all-public-unfiltered', 'push_register', { kind: 'webhook', url: secondUrl, triggers: ['reactions'], ext: { push_filters: { reactions: { all_public_rooms: true } } } });
			expect(unfiltered.error).toMatchObject({ code: -32001, message: 'ext.push_filters.reactions.all_public_rooms is allowed here only with ext.push_filters.reactions.emojis or emojis_on_mine' });
			expect(await hookOf(secondId, secondUrl)).toBeUndefined();
		} finally { await forget(secondId); another.close(); second.close(); }
	});

	it('refuses an empty reactions without the trigger, takes it as no filter with it, and ignores an ext that is not an object', async () => {
		const owner = await signedIn(unique('emptyowner'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/empty/${crypto.randomUUID()}`;
		try {
			// A filter of a trigger the registration lacks, though it filters nothing (as the Go server has it): listed, or by default.
			const peer = await connect(null);
			await peer.next();
			await request(peer, 'auth', 'auth', { scheme: 'token', token });
			try {
				for (const triggers of [{ triggers: ['mentions'] }, {}]) {
					const reply = await request(peer, `empty-${JSON.stringify(triggers)}`, 'push_register', { kind: 'webhook', url, ...triggers, ext: { push_filters: { reactions: {} } } });
					expect(reply.error).toMatchObject({ code: -32602, message: 'ext.push_filters.reactions needs the trigger reactions in triggers' });
				}
			} finally { peer.close(); }
			expect(await hookOf(botId, url)).toBeUndefined();
			// With the trigger, it is no filter.
			expect((await request(bot, 'empty', 'push_register', { kind: 'webhook', url, triggers: ['reactions'], ext: { push_filters: { reactions: {} } } })).error).toBeUndefined();
			expect((await hookOf(botId, url))?.filters).toBeUndefined();
			// An `ext` that is not an object holds no filter: ignored, as other methods' `ext` is.
			for (const ext of ['push_filters', ['push_filters'], null]) {
				expect((await request(bot, `ext-${JSON.stringify(ext)}`, 'push_register', { kind: 'webhook', url, triggers: ['mentions'], ext })).error, JSON.stringify(ext)).toBeUndefined();
			}
			expect((await hookOf(botId, url))?.triggers).toBe(1);
		} finally { await forget(botId); owner.close(); bot.close(); }
	});

	it('keeps the filters with the registration, through a restart, and replaces them when registered again', async () => {
		const owner = await signedIn(unique('keeper'));
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/keep/${crypto.randomUUID()}`;
		try {
			const endpointId = await registered(bot, botId, url, { triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['🐛', '❤'], all_public_rooms: true } } } });
			// Kept as a reaction set keeps an emoji: fully qualified.
			expect((await hookOf(botId, url))?.filters).toEqual({ reactions: { emojis: ['🐛', '❤️'], all_public_rooms: true } });
			const stored = () => runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ filters: string }>('SELECT filters FROM webhooks WHERE url = ?', url).one().filters);
			expect(JSON.parse(await stored())).toEqual({ reactions: { emojis: ['🐛', '❤️'], all_public_rooms: true } });
			// The owner's `/webhook` shows them.
			const { skipped } = await exchange(owner, 'show', 'command', { room_id: 'general', body: { text: '/webhook' } });
			const shown = skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!.params.body.text;
			expect(shown).toContain('called for reactions (reactions only for 🐛 ❤️, in every public room), mode full');
			// Read again from SQLite after a restart.
			bot.close();
			await disconnected(botId);
			await evictDurableObject(stub());
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).webhookRetryDelaysMs = [50, 50]; });
			expect((await hookOf(botId, url))?.filters).toEqual({ reactions: { emojis: ['🐛', '❤️'], all_public_rooms: true } });
			// Registering again replaces them: other filters, then none.
			const again = await connect(null);
			await again.next();
			expect((await request(again, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(botId);
			try {
				const replaced = await request(again, 'replace', 'push_register', { kind: 'webhook', url, triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['👍'] } } } });
				expect(replaced.result).toEqual({ endpoint_id: endpointId, state: 'on' });
				expect((await hookOf(botId, url))?.filters).toEqual({ reactions: { emojis: ['👍'] } });
				expect((await request(again, 'clear', 'push_register', { kind: 'webhook', url, triggers: ['reactions'] })).result).toEqual({ endpoint_id: endpointId, state: 'on' });
				expect((await hookOf(botId, url))?.filters).toBeUndefined();
				expect(await stored()).toBe('');
				// The owner's `/webhook add` keeps them while the registration keeps the trigger reactions, and drops them with it.
				await request(again, 'refilter', 'push_register', { kind: 'webhook', url, triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['👍'] } } } });
				await exchange(owner, 'add-same', 'command', { room_id: 'general', body: { text: `/webhook add ${url}` } });
				expect((await hookOf(botId, url))?.filters).toEqual({ reactions: { emojis: ['👍'] } });
				// Other triggers given, `reactions` among them: kept too.
				await exchange(owner, 'add-more', 'command', { room_id: 'general', body: { text: `/webhook add ${url} mentions,reactions thin` } });
				const more = await hookOf(botId, url);
				expect(more?.triggers).toBe(1 | 64);
				expect(more?.mode).toBe('thin');
				expect(more?.filters).toEqual({ reactions: { emojis: ['👍'] } });
				await exchange(owner, 'add-mentions', 'command', { room_id: 'general', body: { text: `/webhook add ${url} mentions` } });
				const changed = await hookOf(botId, url);
				expect(changed?.triggers).toBe(1);
				expect(changed?.filters).toBeUndefined();
			} finally { again.close(); }
		} finally { await forget(botId); owner.close(); }
	});
});

describe('calls for reactions', () => {
	it('calls for another user\'s reaction set, with the message\'s current snapshot, but not for the bot\'s own', async () => {
		const ownerId = unique('reactowner');
		const owner = await signedIn(ownerId);
		const carolId = unique('carol');
		const carol = await signedIn(carolId);
		const { peer: bot, botId, token } = await botOf(owner);
		const url = `https://bot.example/reactions/${crypto.randomUUID()}`;
		await registered(bot, botId, url, { triggers: ['reactions'] });
		try {
			const messageId = await post(owner, 'The deploy button does nothing in Safari.');
			// The bot's own reaction matches no trigger but `records` (§4.9.2).
			await react(bot, messageId, ['👀']);
			bot.close();
			await disconnected(botId);
			// The message is edited before Carol reacts: the call carries it as it is now.
			expect((await request(owner, 'edit', 'message', { message_id: messageId, body: { text: 'The deploy button does nothing in Safari 18.' } })).error).toBeUndefined();
			await react(carol, messageId, ['👍', '🐛']);
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(1));
			const [call] = callsTo(url);
			// Only the reaction set called the webhook: it alone bounds the call, and no message is in `matches` (§4.9.4).
			expect(call.reactions).toEqual([{ log_id: expect.any(String), message_id: messageId, room_id: 'general', reactions: [{ from: expect.objectContaining({ user_id: carolId }), emojis: ['👍', '🐛'] }] }]);
			const setLogId = call.reactions[0].log_id;
			expect(call.first_log_id).toBe(setLogId);
			expect(call.last_log_id).toBe(setLogId);
			expect(call).not.toHaveProperty('matches');
			expect(call.messages).toEqual([expect.objectContaining({ message_id: messageId, room_id: 'general', body: expect.objectContaining({ text: 'The deploy button does nothing in Safari 18.' }), prev_log_id: messageId, from: expect.objectContaining({ user_id: ownerId }) })]);
			expect(BigInt(call.messages[0].log_id)).toBeLessThan(BigInt(setLogId));
			expect(call.rooms).toEqual([expect.objectContaining({ room_id: 'general' })]);
			expect(call.users.map((user: { user_id: string }) => user.user_id).sort()).toEqual([carolId, ownerId].sort());
			// None of the bot's own sets came.
			expect(JSON.stringify(callsTo(url))).not.toContain('👀');

			// A removal is a new set too, and the next call says where this one ended.
			await react(carol, messageId, []);
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(2));
			const removal = callsTo(url)[1];
			expect(removal.since).toBe(setLogId);
			expect(removal.reactions).toEqual([expect.objectContaining({ message_id: messageId, reactions: [{ from: expect.objectContaining({ user_id: carolId }), emojis: [] }] })]);

			// A reaction set and a new message in one call: `matches` and the bounds name only what called it.
			const back = await connect(null);
			await back.next();
			await request(back, 'auth', 'auth', { scheme: 'token', token });
			try {
				expect((await request(back, 'mentions', 'push_register', { kind: 'webhook', url, triggers: ['reactions', 'mentions'] })).error).toBeUndefined();
			} finally { back.close(); }
			const mention = await request(owner, 'mention', 'message', { room_id: 'general', body: { text: `@${botId} look`, mentions: [botId] } });
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(3));
			const mentioned = callsTo(url)[2];
			expect(mentioned.matches).toEqual([{ message_id: mention.result.message_id, triggers: ['mentions', 'joined'] }]);
			expect(mentioned).not.toHaveProperty('reactions');
		} finally { await forget(botId); owner.close(); carol.close(); }
	});

	it('calls for a change of emojis_on_mine only on the bot\'s own message, and for emojis on any', async () => {
		const owner = await signedIn(unique('mineowner'));
		const carol = await signedIn(unique('minecarol'));
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/mine/${crypto.randomUUID()}`;
		// all_public_rooms is allowed with emojis_on_mine alone too; registering again replaces it with both.
		await registered(bot, botId, url, { triggers: ['reactions'], ext: { push_filters: { reactions: { emojis_on_mine: ['👍'], all_public_rooms: true } } } });
		await registered(bot, botId, url, { triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['📣'], emojis_on_mine: ['👍', '👎'], all_public_rooms: true } } } });
		expect((await hookOf(botId, url))?.filters).toEqual({ reactions: { emojis: ['📣'], emojis_on_mine: ['👍', '👎'], all_public_rooms: true } });
		try {
			const theirs = await post(owner, 'Ship it');
			const mine = await post(bot, 'May I publish this?');
			bot.close();
			await disconnected(botId);
			await react(carol, theirs, ['👍']);
			await react(carol, mine, ['🎉']);
			await react(carol, theirs, ['👍', '📣']);
			await react(carol, mine, ['🎉', '👍']);
			await react(carol, mine, ['👎']);
			const sets = () => callsTo(url).flatMap((call) => call.reactions ?? []).map((set: any) => [set.message_id, set.reactions[0].emojis]);
			await vi.waitFor(() => expect(sets()).toHaveLength(3));
			expect(sets()).toEqual([[theirs, ['👍', '📣']], [mine, ['🎉', '👍']], [mine, ['👎']]]);
		} finally { await forget(botId); owner.close(); carol.close(); }
	});

	it('lists a moved message\'s room in rooms and lets the token act there', async () => {
		const owner = await signedIn(unique('moveowner'));
		const carol = await signedIn(unique('movecarol'));
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/moved/${crypto.randomUUID()}`;
		await registered(bot, botId, url, { triggers: ['reactions'] });
		bot.close();
		await disconnected(botId);
		let release!: () => void;
		holds.set(url, new Promise<void>((resolve) => { release = resolve; }));
		try {
			const first = await post(owner, 'Held call');
			const moved = await post(owner, 'Moves to a thread');
			const thread = (await request(owner, 'thread', 'room_set', { parent_room_id: 'general', title: 'Moved here' })).result.room_id as string;
			// The first set's call is being made (held), so the second waits for the next call.
			await react(carol, first, ['👍']);
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(1));
			await react(carol, moved, ['🐛']);
			// The message moves before that call: its snapshot is in the thread, its set in general.
			expect((await request(owner, 'move', 'message', { message_id: moved, room_id: thread, body: { text: 'Moves to a thread' } })).error).toBeUndefined();
			// The bot answers in the snapshot's room, which the token must name.
			answers.set(url, (params) => params.reactions?.[0]?.message_id === moved
				? `${JSON.stringify({ id: 'seen', method: 'message', params: { room_id: thread, body: { text: 'Seen in the thread' } } })}\n`
				: undefined);
			release();
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(2));
			const call = callsTo(url)[1];
			expect(call.reactions).toEqual([expect.objectContaining({ message_id: moved, room_id: 'general' })]);
			expect(call.messages).toEqual([expect.objectContaining({ message_id: moved, room_id: thread, prev_room_id: 'general' })]);
			// The snapshot is a record of the call: its room is listed, though it did not call the webhook.
			expect(call.rooms.map((room: { room_id: string }) => room.room_id).sort()).toEqual(['general', thread].sort());
			expect(call.first_log_id).toBe(call.reactions[0].log_id);
			expect(call.last_log_id).toBe(call.reactions[0].log_id);
			await vi.waitFor(async () => {
				const history = (await request(owner, `history-${crypto.randomUUID()}`, 'history', { room_id: thread })).result;
				expect(history.messages.map((message: { body: { text: string } }) => message.body.text)).toContain('Seen in the thread');
			});
		} finally { release(); await forget(botId); owner.close(); carol.close(); }
	});

	it('calls a thin webhook with only the room of the reaction set', async () => {
		const owner = await signedIn(unique('thinowner'));
		const reactor = await signedIn(unique('thinreactor'));
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/thin/${crypto.randomUUID()}`;
		await registered(bot, botId, url, { triggers: ['reactions'], mode: 'thin' });
		bot.close();
		await disconnected(botId);
		try {
			const messageId = await post(owner, 'Thin');
			await react(reactor, messageId, ['🎉']);
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(1));
			const [call] = callsTo(url);
			expect(Object.keys(call).sort()).toEqual(['attempt', 'latest_log_id', 'rooms', 'server', 'token', 'token_expires', 'you']);
			expect(call.rooms).toEqual([{ room_id: 'general', latest_log_id: expect.stringMatching(/^\d+$/) }]);
			expect(BigInt(call.rooms[0].latest_log_id)).toBeGreaterThanOrEqual(BigInt(call.latest_log_id));
			// The call's token reads the set back with history.
			const reader = await connect(null);
			try {
				await reader.next();
				expect((await request(reader, 'auth', 'auth', { scheme: 'token', token: call.token })).result.you.user_id).toBe(botId);
				const page = (await request(reader, 'read', 'history', { room_id: 'general' })).result;
				expect(page.reactions).toContainEqual(expect.objectContaining({ log_id: call.latest_log_id, message_id: messageId }));
			} finally { reader.close(); }
		} finally { await forget(botId); owner.close(); reactor.close(); }
	});

	it('with an emojis filter, calls only for a change that adds or removes one of them, compared without U+FE0F', async () => {
		const owner = await signedIn(unique('bugowner'));
		const reactor = await signedIn(unique('bugreactor'));
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/bugs/${crypto.randomUUID()}`;
		await registered(bot, botId, url, { triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['🐛', '❤'] } } } });
		bot.close();
		await disconnected(botId);
		/** The emojis of each set the calls since `from` carried, in order. */
		const sets = (from: number) => callsTo(url).slice(from).flatMap((call) => call.reactions.map((set: { reactions: Array<{ emojis: string[] }> }) => set.reactions[0].emojis));
		try {
			const messageId = await post(owner, 'Crash on save');
			// 👍 alone is no change of 🐛 or ❤: no call.
			await react(reactor, messageId, ['👍']);
			// Adds 🐛: a call, whose set holds it, so the bot reads it as added (recipes/bot.md).
			await react(reactor, messageId, ['👍', '🐛']);
			await vi.waitFor(() => expect(sets(0)).toEqual([['👍', '🐛']]));
			// Removes 👍 only, then adds 👀: no call. Removes 🐛: a call, whose set lacks it.
			await react(reactor, messageId, ['🐛']);
			await react(reactor, messageId, ['🐛', '👀']);
			await react(reactor, messageId, ['👀']);
			await vi.waitFor(() => expect(sets(0)).toEqual([['👍', '🐛'], ['👀']]));
			// ❤ with U+FE0F is the filter's ❤; the same heart without it again is no change.
			await react(reactor, messageId, ['👀', '❤\u{FE0F}']);
			await vi.waitFor(() => expect(sets(0)).toHaveLength(3));
			await react(reactor, messageId, ['👀', '❤']);
			await react(reactor, messageId, ['❤']);
			await react(reactor, messageId, []);
			await vi.waitFor(() => expect(sets(0)).toHaveLength(4));
			expect(sets(0)).toEqual([['👍', '🐛'], ['👀'], ['👀', '❤️'], []]);
			// Each call's message is the reacted one, carried once.
			for (const call of callsTo(url)) expect(call.messages).toEqual([expect.objectContaining({ message_id: messageId })]);
		} finally { await forget(botId); owner.close(); reactor.close(); }
	});

	it('calls for public rooms the bot has not joined only with all_public_rooms, and never for a private room it is not in', async () => {
		const owner = await signedIn(unique('publicowner'));
		const reactorId = unique('publicreactor');
		const reactor = await signedIn(reactorId);
		const { peer: joinedBot, botId: joinedId } = await botOf(owner);
		const other = await signedIn(unique('publicowner2'));
		const { peer: publicBot, botId: publicId } = await botOf(other);
		const joinedUrl = `https://bot.example/joined/${crypto.randomUUID()}`;
		const publicUrl = `https://bot.example/public/${crypto.randomUUID()}`;
		await registered(joinedBot, joinedId, joinedUrl, { triggers: ['reactions'] });
		await registered(publicBot, publicId, publicUrl, { triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['🔥', '🧵', '🔒', '✅'], all_public_rooms: true } } } });
		// Both bots leave `general`.
		for (const bot of [joinedBot, publicBot]) expect((await request(bot, 'leave', 'room_leave', { room_id: 'general' })).error).toBeUndefined();
		joinedBot.close();
		publicBot.close();
		await disconnected(joinedId);
		await disconnected(publicId);
		try {
			// Their own leaves called them: those calls are not about reactions.
			await vi.waitFor(() => expect(callsTo(joinedUrl)).toHaveLength(1));
			await vi.waitFor(() => expect(callsTo(publicUrl)).toHaveLength(1));
			const messageId = await post(owner, 'Public news');
			const thread = (await request(owner, 'thread', 'room_set', { parent_room_id: 'general', title: 'Public thread' })).result.room_id as string;
			const threadMessage = await post(owner, 'In a thread', thread);
			const privateRoom = (await request(owner, 'private', 'room_set', { private: true })).result.room_id as string;
			expect((await request(owner, 'add-reactor', 'room_join', { room_id: privateRoom, user_id: reactorId })).error).toBeUndefined();
			const privateMessage = await post(owner, 'Private', privateRoom);
			await react(reactor, messageId, ['🔥']);
			await react(reactor, threadMessage, ['🧵']);
			await react(reactor, privateMessage, ['🔒']);
			// The bot with all_public_rooms hears of the public room and its thread, not of the private room.
			await vi.waitFor(() => expect(callsTo(publicUrl).flatMap((call) => call.reactions ?? []).map((set: { message_id: string }) => set.message_id)).toEqual([messageId, threadMessage]));
			// The other hears of none: its next call, for the owner adding it to the private room, carries no reaction set.
			expect((await request(owner, 'add-bot', 'room_join', { room_id: privateRoom, user_id: joinedId })).error).toBeUndefined();
			await vi.waitFor(() => expect(callsTo(joinedUrl)).toHaveLength(2));
			expect(callsTo(joinedUrl).flatMap((call) => call.reactions ?? [])).toEqual([]);
			// Now a member, it hears of the private room's sets.
			await react(reactor, privateMessage, ['🔒', '✅']);
			await vi.waitFor(() => expect(callsTo(joinedUrl).flatMap((call) => call.reactions ?? []).map((set: { room_id: string }) => set.room_id)).toEqual([privateRoom]));
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(callsTo(publicUrl).flatMap((call) => call.reactions ?? []).map((set: { room_id: string }) => set.room_id)).not.toContain(privateRoom);
		} finally {
			await forget(joinedId);
			await forget(publicId);
			owner.close(); other.close(); reactor.close();
		}
	});
});

describe('rooms the bot may not see', () => {
	it('queues no call for a set in a room the bot cannot see, also with no call being made', async () => {
		const owner = await signedIn(unique('idleowner'));
		const memberId = unique('idlemember');
		const member = await signedIn(memberId);
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/idle/${crypto.randomUUID()}`;
		await registered(bot, botId, url, { triggers: ['reactions'] });
		bot.close();
		await disconnected(botId);
		// Each set queued for this webhook, by room: a queued set starts a call (drainWebhook) when none is being made.
		const queued: string[] = [];
		await runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as { queueWebhook(hook: { url: string }, item: { reaction?: { record: { room_id: string } } }): void };
			const original = runtime.queueWebhook;
			runtime.queueWebhook = function (this: unknown, hook, item) {
				if (hook.url === url && item.reaction) queued.push(item.reaction.record.room_id);
				return original.call(this, hook, item);
			};
		});
		try {
			const privateRoom = (await request(owner, 'private', 'room_set', { private: true })).result.room_id as string;
			expect((await request(owner, 'add-member', 'room_join', { room_id: privateRoom, user_id: memberId })).error).toBeUndefined();
			const hidden = await post(owner, 'Not for the bot', privateRoom);
			await react(member, hidden, ['🔒']);
			const shown = await post(owner, 'For the bot');
			await react(member, shown, ['👍']);
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(1));
			// The private room's set never reached the queue, though no call was being made.
			expect(queued).toEqual(['general']);
			expect(callsTo(url)[0].reactions).toEqual([expect.objectContaining({ message_id: shown })]);
		} finally {
			await runInDurableObject(stub(), (instance) => { delete (instance as unknown as { queueWebhook?: unknown }).queueWebhook; });
			await forget(botId); owner.close(); member.close();
		}
	});

	it('calls as without all_public_rooms once the account no longer holds the role bot', async () => {
		const owner = await signedIn(unique('roleowner'));
		const reactor = await signedIn(unique('rolereactor'));
		// Not an owner's bot, which always keeps the role.
		const { peer: bot, botId } = await roleBot();
		const url = `https://bot.example/role/${crypto.randomUUID()}`;
		await registered(bot, botId, url, { triggers: ['reactions'], ext: { push_filters: { reactions: { emojis: ['🔥'], all_public_rooms: true } } } });
		// The bot leaves `general` and joins one of its threads: general is public but not joined.
		const thread = (await request(owner, 'thread', 'room_set', { parent_room_id: 'general', title: 'Joined thread' })).result.room_id as string;
		expect((await request(bot, 'leave', 'room_leave', { room_id: 'general' })).error).toBeUndefined();
		expect((await request(bot, 'join', 'room_join', { room_id: thread })).error).toBeUndefined();
		bot.close();
		await disconnected(botId);
		const sets = () => callsTo(url).flatMap((call) => call.reactions ?? []).map((set: { message_id: string }) => set.message_id);
		try {
			// A bot: every public room's 🔥.
			const before = await post(owner, 'Before');
			await react(reactor, before, ['🔥']);
			await vi.waitFor(() => expect(sets()).toEqual([before]));
			// No longer a bot (a `bot_` account still holds its webhook): only the rooms it joined.
			await runInDurableObject(stub(), (instance) => { (instance as unknown as Runtime).store.accounts.setRole({ userId: botId, role: 'bot', on: false }); });
			const inGeneral = await post(owner, 'In general');
			const inThread = await post(owner, 'In the thread', thread);
			await react(reactor, inGeneral, ['🔥']);
			await react(reactor, inThread, ['🔥']);
			await vi.waitFor(() => expect(sets()).toEqual([before, inThread]));
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(sets()).toEqual([before, inThread]);
		} finally { await forget(botId); owner.close(); reactor.close(); }
	});

	// A message cannot move into or out of a private room here, so a snapshot is never in a private room
	// its set is not in; what the bot no longer sees is a set in a private room it was removed from.
	it('drops a set that waited in a private room the bot was removed from before the call', async () => {
		const owner = await signedIn(unique('privowner'));
		const carolId = unique('privcarol');
		const carol = await signedIn(carolId);
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/privleft/${crypto.randomUUID()}`;
		await registered(bot, botId, url, { triggers: ['reactions'] });
		bot.close();
		await disconnected(botId);
		let release!: () => void;
		try {
			const privateRoom = (await request(owner, 'private', 'room_set', { private: true })).result.room_id as string;
			for (const userId of [carolId, botId]) expect((await request(owner, `add-${userId}`, 'room_join', { room_id: privateRoom, user_id: userId })).error).toBeUndefined();
			// The bot's join calls it.
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(1));
			const first = await post(owner, 'Held call');
			const hidden = await post(owner, 'Private', privateRoom);
			holds.set(url, new Promise<void>((resolve) => { release = resolve; }));
			await react(carol, first, ['👍']);
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(2));
			// Still a member: the set waits for the next call. Then the owner removes the bot.
			await react(carol, hidden, ['🔒']);
			expect((await request(owner, 'remove-bot', 'room_leave', { room_id: privateRoom, user_id: botId })).error).toBeUndefined();
			release();
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(3));
			const call = callsTo(url)[2];
			// Its removal calls it; the set, checked again as the call is made, does not, nor is its message carried.
			expect(call).not.toHaveProperty('reactions');
			expect(JSON.stringify(call)).not.toContain(hidden);
			expect(call.memberships).toEqual([expect.objectContaining({ room_id: privateRoom, members: [expect.objectContaining({ joined: false, user: expect.objectContaining({ user_id: botId }) })] })]);
		} finally { release?.(); await forget(botId); owner.close(); carol.close(); }
	});

	it('leaves out a snapshot whose room is past the 20 rooms that a call\'s token names', async () => {
		const owner = await signedIn(unique('capowner'));
		// Several posters and reactors, to stay under each one's posting limit.
		const posters = [owner];
		for (let index = 0; index < 4; index++) posters.push(await signedIn(unique('capposter')));
		const reactors: Peer[] = [];
		for (let index = 0; index < 3; index++) reactors.push(await signedIn(unique('capreactor')));
		const { peer: bot, botId } = await botOf(owner);
		const url = `https://bot.example/cap/${crypto.randomUUID()}`;
		// In `general`, the bot sees its threads.
		await registered(bot, botId, url, { triggers: ['reactions'] });
		bot.close();
		await disconnected(botId);
		let release!: () => void;
		holds.set(url, new Promise<void>((resolve) => { release = resolve; }));
		try {
			const first = await post(owner, 'Held call');
			// 20 threads with a message each, and a 21st the last message moves to, by the same poster.
			const threads: string[] = [];
			const messages: string[] = [];
			for (let index = 0; index <= 20; index++) {
				const poster = posters[index % posters.length];
				const thread = (await request(poster, `thread-${index}`, 'room_set', { parent_room_id: 'general', title: `Cap ${index}` })).result.room_id as string;
				threads.push(thread);
				if (index < 20) messages.push(await post(poster, `Cap message ${index}`, thread));
			}
			await react(reactors[0], first, ['👍']);
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(1));
			for (const [index, messageId] of messages.entries()) await react(reactors[index % reactors.length], messageId, ['🐛']);
			// The last message moves to the 21st thread (19 % 5 = 0 posted it, and 20 % 5 = 0 made that thread).
			const last = messages[19];
			expect((await request(posters[19 % posters.length], 'move', 'message', { message_id: last, room_id: threads[20], body: { text: 'Cap message 19' } })).error).toBeUndefined();
			release();
			await vi.waitFor(() => expect(callsTo(url)).toHaveLength(2));
			const call = callsTo(url)[1];
			// Every set, in its 20 rooms; the moved message's snapshot would be a 21st: left out.
			expect(call.reactions.map((set: { message_id: string }) => set.message_id)).toEqual(messages);
			expect(call.rooms.map((room: { room_id: string }) => room.room_id).sort()).toEqual(threads.slice(0, 20).sort());
			expect(call.messages.map((message: { message_id: string }) => message.message_id)).toEqual(messages.slice(0, 19));
		} finally {
			release();
			await forget(botId);
			for (const peer of [...posters, ...reactors]) peer.close();
		}
	}, 30_000);
});

describe('schema', () => {
	it('adds webhooks.filters to a table made before it, keeping its registrations', async () => {
		const object = env.DEMO.getByName(`schema-webhook-filters-${crypto.randomUUID()}`);
		const now = Date.now();
		await runInDurableObject(object, (instance, state) => {
			const { store } = instance as unknown as Runtime;
			store.accounts.register({
				userId: 'bot_filters', name: cleanName('Filters'), userHandle: 'handle-bot_filters', now, ipKey: 'ip-bot_filters',
				credential: { credentialId: 'cred-bot_filters', userId: 'bot_filters', publicKey: 'AAAA', counter: 0 },
			});
			store.webhooks!.register({ userId: 'bot_filters', url: 'https://bot.example/old', server: 'wss://demo.test/ws', triggers: 1, mode: 'full', endpointId: 'wh_old', now });
			// Last: code before the column made the table without it.
			state.storage.sql.exec('ALTER TABLE webhooks DROP COLUMN filters');
		});
		await evictDurableObject(object);
		await runInDurableObject(object, (instance, state) => {
			const { store } = instance as unknown as Runtime;
			const columns = () => state.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('webhooks')").toArray().map((row) => row.name);
			expect(columns()).not.toContain('filters');
			// The first read adds it, and reads the registration as before, with no filters.
			expect(store.webhooks!.all()).toEqual([expect.objectContaining({ userId: 'bot_filters', url: 'https://bot.example/old', endpointId: 'wh_old' })]);
			expect(store.webhooks!.all()[0]).not.toHaveProperty('filters');
			expect(columns()).toContain('filters');
			const { hook } = store.webhooks!.register({
				userId: 'bot_filters', url: 'https://bot.example/old', server: 'wss://demo.test/ws', triggers: 64, mode: 'full', endpointId: 'wh_new', filters: { reactions: { emojis: ['🐛'] } }, now,
			});
			expect(hook).toMatchObject({ endpointId: 'wh_old', triggers: 64, filters: { reactions: { emojis: ['🐛'] } } });
		});
	});
});
