import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { DEFAULT_LIMITS, UPLOAD_POLICY } from '../src/budget';
import { fetchEntry } from '../src/index';
import { canonicalizeIp, hashIpKey } from '../src/ip';
import { recordMetric } from '../src/metrics';
import { RefusalMeter } from '../src/refusals';
import { objectMetrics } from './helpers/metrics';
import { connect as open, exchange, greeting, reply, request, until, type ConnectOptions, type Frame, type Peer } from './helpers/socket';
import { sqliteIn } from './helpers/store';

let nextIp = 1;

// These are server-owned fields that must never cross the protocol boundary.
// Do not reject arbitrary keys in message bodies or extensions: those are
// intentionally client-controlled public data and may use any JSON shape.
const PRIVATE_SERVER_KEYS = new Set([
	'ipKey', 'ip_key', 'credentialId', 'credential_id', 'publicKey',
	'userHandle', 'user_handle', 'challengeId', 'identityUserId',
	'identity_user_id', 'expiresAt', 'expires_at', 'accountUsage', 'account_usage',
	'resourceBudgets', 'resource_budgets', 'budgetStop', 'budget_stop',
	'signCount', 'sign_count', 'publicKeyJson', 'public_key_json',
]);

function serverOwnedValues(frame: Frame): Array<{ key: string; value: unknown }> {
	const values: Array<{ key: string; value: unknown }> = [];
	const visit = (value: unknown, userControlled = false): void => {
		if (userControlled || !value || typeof value !== 'object') return;
		if (Array.isArray(value)) {
			for (const child of value) visit(child, false);
			return;
		}
		for (const [key, child] of Object.entries(value)) {
			if (PRIVATE_SERVER_KEYS.has(key)) values.push({ key, value: child });
			// Message bodies and ext objects are client-controlled public data.
			visit(child, key === 'body' || key === 'ext');
		}
	};
	visit(frame, false);
	return values;
}

function expectPublicFrame(frame: Frame): void {
	expect(serverOwnedValues(frame), `private server data in ${JSON.stringify(frame)}`).toEqual([]);
}

/** A socket from its own 192.0.2.N address unless `ip` is given. */
const connect = ({ ip = `192.0.2.${nextIp++}`, ...options }: Partial<ConnectOptions> = {}) => open({ ip, ...options });

async function authenticate(peer: Peer, scheme = 'guest', extraCaps: string[] = []) {
	const { server } = await greeting(peer);
	expect(server.params.apron).toBe(11);
	expect(server.params.capabilities).toEqual(['history', 'edit', 'rooms', 'reactions', 'command', ...extraCaps, 'embed:upload', 'embed:terminal', 'embed:append', 'status', 'ext', 'ext:settings', 'ext:limits', 'ext:media', 'ext:permissions', 'ext:command_list', 'ext:editors', 'ext:remote', 'ext:push_filters']);
	expect(server.params.auth).toContain('webauthn');
	expect(server.params.ping).toBe(DEFAULT_LIMITS.pingSeconds);
	// The extensions `ext:settings` and `ext:media` keep their data under their names in ext (§4, §4.13).
	expect(Object.keys(server.params.ext)).toEqual(['settings', 'media']);
	peer.send({ method: 'auth', id: 'auth', params: { scheme } });
	const auth = await peer.next();
	expect(auth.result.you.user_id).toMatch(/^guest_/);
	// `you` carries the user's own `status` (§4.5), which recorded objects such as `from` never do.
	expect(auth.result.you.status).toBe('online');
	// So does what the user may do (ext:permissions): vitest.config.ts lets
	// guests post, so every key takes its default.
	expect(auth.result.you.ext).toEqual({ permissions: {} });
	// Outside lobby mode guests carry no roles (test/lobby.integration.test.ts has the lobby's `guest`).
	expect(auth.result.you).not.toHaveProperty('roles');
	const { status: _status, ext: _ext, ...identity } = auth.result.you;
	return identity;
}

type ServerInternals = { config: { limits: Record<string, number>; activityEnabled: boolean }; recentFrames: number[] };

/** Changes the running demo object's policy; callers restore it in their own `finally`. */
async function configure(update: (config: ServerInternals['config']) => void): Promise<void> {
	await runInDurableObject(env.DEMO.getByName('public-demo-v1'), (instance) => {
		const server = instance as unknown as ServerInternals;
		server.config = { ...server.config, limits: { ...server.config.limits } };
		update(server.config);
		server.recentFrames.length = 0;
	});
}

/**
 * Sets the guests' posting limit a minute on the running demo object's store
 * and returns the one it replaces, for a test whose guest makes more changes
 * than the default allows (joins and leaves count as posts); callers restore
 * it in their own `finally`.
 */
async function guestPostsPerMinute(value: number): Promise<number> {
	return runInDurableObject(env.DEMO.getByName('public-demo-v1'), (instance) => {
		const store = (instance as unknown as { store: { ops: { config: { guestPostsPerMinute: number } } } }).store.ops;
		const previous = store.config.guestPostsPerMinute;
		store.config.guestPostsPerMinute = value;
		return previous;
	});
}

let syncCounter = 0;
/**
 * The notifications a peer received before a round trip made now: a `me`
 * without fields, which changes nothing. Frames are delivered in order, so
 * anything sent to the peer before this call is among them.
 */
async function drain(peer: Peer): Promise<Frame[]> {
	const id = `sync-${++syncCounter}`;
	peer.send({ id, method: 'me', params: {} });
	return (await until(peer, (frame) => frame.id === id)).skipped;
}

const ids = (rooms: Array<{ room_id: string }> | undefined) => (rooms ?? []).map((room) => room.room_id);

it('admits clients without Origin as guests without advertising or allowing passkeys', async () => {
	const peer = await connect({ path: '/', origin: null });
	try {
		// `token` is for bot tokens (/invite-bot); passkey sessions stay on their origin.
		expect((await greeting(peer)).server.params.auth).toEqual(['token', 'guest']);
		peer.send({ id: 'auth', method: 'auth', params: { scheme: 'guest' } });
		expect((await peer.next()).result.you.user_id).toMatch(/^guest_/);
		// A scheme the server defines but does not offer this connection is unsupported (§3.2), as are email and external.
		peer.send({ id: 'passkey', method: 'auth', params: { scheme: 'webauthn', action: 'register', step: 'begin' } });
		expect((await peer.next()).error.code).toBe(-32601);
		peer.send({ id: 'email', method: 'auth', params: { scheme: 'email', email: 'ada@example.com' } });
		expect((await peer.next()).error.code).toBe(-32601);
		peer.send({ id: 'external', method: 'auth', params: { scheme: 'external' } });
		expect((await peer.next()).error.code).toBe(-32601);
	} finally { peer.close(); }
});

it('rejects an auth scheme the spec does not define, email, and external as unsupported', async () => {
	const peer = await connect({ path: '/' });
	try {
		const { auth } = (await greeting(peer)).server.params;
		expect(auth).not.toContain('email');
		expect(auth).not.toContain('external');
		// A scheme the server does not offer is unsupported, even one the spec does not define (§3.2),
		// before and after sign-in.
		peer.send({ id: 'ext', method: 'auth', params: { scheme: 'ext:foo' } });
		expect((await peer.next()).error.code).toBe(-32601);
		// `email` and `external` are defined, but not offered here: unsupported (§3.2),
		// each request of their flows alike (§4.11, §4.12).
		peer.send({ id: 'email', method: 'auth', params: { scheme: 'email', email: 'ada@example.com', state: 'q8Rz' } });
		expect((await peer.next()).error.code).toBe(-32601);
		peer.send({ id: 'email-token', method: 'auth', params: { scheme: 'email', token: 'Hk41x9' } });
		expect((await peer.next()).error.code).toBe(-32601);
		peer.send({ id: 'external', method: 'auth', params: { scheme: 'external' } });
		expect((await peer.next()).error.code).toBe(-32601);
		peer.send({ id: 'external-code', method: 'auth', params: { scheme: 'external', code: 'Hk41x9', code_verifier: 'dBjftJ' } });
		expect((await peer.next()).error.code).toBe(-32601);
		peer.send({ id: 'auth', method: 'auth', params: { scheme: 'guest' } });
		expect((await peer.next()).result.you.user_id).toMatch(/^guest_/);
		peer.send({ id: 'ext2', method: 'auth', params: { scheme: 'ext:foo' } });
		expect((await peer.next()).error.code).toBe(-32601);
		// Still unsupported once signed in (§3.2).
		peer.send({ id: 'external2', method: 'auth', params: { scheme: 'external' } });
		expect((await peer.next()).error.code).toBe(-32601);
	} finally { peer.close(); }
});

it('keeps server-owned state out of public protocol frames', async () => {
	const ip = `198.51.100.${nextIp++}`;
	const ipHash = await hashIpKey(canonicalizeIp(ip)!);
	const peer = await connect({ ip });
	const publicFrames: Frame[] = [];
	try {
		const { server } = await greeting(peer);
		publicFrames.push(server);
		expectPublicFrame(server);
		expect(server.params.auth).toEqual(['webauthn', 'token', 'guest']);

		peer.send({ id: 'auth', method: 'auth', params: { scheme: 'guest' } });
		const auth = await peer.next();
		publicFrames.push(auth);
		expectPublicFrame(auth);
		const rooms = await request(peer, 'rooms', 'room_list', { filter: 'joined', members: true });
		publicFrames.push(rooms);
		expectPublicFrame(rooms);

		const posted = await exchange(peer, 'post', 'message', {
			room_id: 'general', body: { text: 'disclosure regression' }, ext: { demo: { ipKey: 'client-controlled' } },
		});
		const saved = posted.frame;
		publicFrames.push(saved);
		expectPublicFrame(saved);
		const broadcast = posted.skipped[0];
		publicFrames.push(broadcast);
		expectPublicFrame(broadcast);

		peer.send({ id: 'react', method: 'reactions', params: { message_id: saved.result.message_id, emojis: ['👍'] } });
		publicFrames.push(await peer.next(), await peer.next());
		peer.send({ id: 'history', method: 'history', params: { room_id: 'general', limit: 10 } });
		const history = await peer.next();
		publicFrames.push(history);
		expectPublicFrame(history);

		peer.send({ id: 'bad', method: 'message', params: { room_id: 'private-room', body: { text: 'nope' } } });
		const error = await peer.next();
		publicFrames.push(error);
		expectPublicFrame(error);
		expect(error.error.code).toBe(-32602);

		peer.send({ id: 'passkey', method: 'auth', params: { scheme: 'webauthn', action: 'register', step: 'begin' } });
		const challenge = await peer.next();
		publicFrames.push(challenge);
		expectPublicFrame(challenge);
		expect(Object.keys(challenge.result).sort()).toEqual(['challenge_id', 'public_key']);
		expect(challenge.result.challenge_id).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(challenge.result.public_key.challenge).toBeTruthy();
		expect(challenge.result.public_key.user.id).toBeTruthy();
		// ES256 leads, so new passkeys use the algorithm every authenticator signs with.
		expect(challenge.result.public_key.pubKeyCredParams.map((param: { alg: number }) => param.alg)).toEqual([-7, -8, -257]);
		// The challenge ID and generated public-key options are the documented
		// WebAuthn ceremony surface; the internal attachment is never returned.
		expect(JSON.stringify(publicFrames)).not.toContain(ipHash);
	} finally { peer.close(); }
});

it('authenticates on the root WebSocket endpoint and sends a browser opening it to link.apron.chat', async () => {
	const response = await SELF.fetch('https://demo.test/', { redirect: 'manual' });
	expect(response.status).toBe(302);
	expect(response.headers.get('Location')).toBe('https://link.apron.chat/#server=wss://demo.test/');
	expect(response.headers.get('Cache-Control')).toBe('no-store');
	expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
	expect(await response.text()).toBe('');
	// Other paths are not found: like production, the development config binds no static assets.
	expect((await SELF.fetch('https://demo.test/elsewhere', { redirect: 'manual' })).status).toBe(404);
	const peer = await connect({ path: '/' });
	try { await authenticate(peer); } finally { peer.close(); }
	// Any origin connects by default; a deployment's own list refuses the others before the object.
	const upgrade = () => new Request('https://demo.test/', { headers: { Upgrade: 'websocket', Origin: 'https://untrusted.example', 'CF-Connecting-IP': '192.0.2.240' } });
	const denied = await fetchEntry(upgrade(), { ...env, ALLOWED_ORIGINS: 'http://localhost:5173,http://localhost:8787', DEMO: undefined } as unknown as Env);
	expect(denied.status).toBe(403);
	expect(await denied.json()).toEqual({ error: 'Origin not allowed' });
});

it('redirects a page load of / to CLIENT_URL with the server it reached, from configuration alone', async () => {
	// No Durable Object binding: the answer must not need one.
	const entry = (url: string, extra: Record<string, string> = {}, init: RequestInit = {}) =>
		fetchEntry(new Request(url, { redirect: 'manual', ...init }), { ...env, DEMO: undefined, ...extra } as unknown as Env);
	expect((await entry('https://demo.test/')).headers.get('Location')).toBe('https://link.apron.chat/#server=wss://demo.test/');
	// Over http, as with wrangler dev, the address is ws://, its port kept; the query is not the server's.
	expect((await entry('http://localhost:8787/?x=1')).headers.get('Location')).toBe('https://link.apron.chat/#server=ws://localhost:8787/');
	// Encoded as apronLink encodes, so an IPv6 host reads as one value.
	expect((await entry('http://[::1]:8787/')).headers.get('Location')).toBe('https://link.apron.chat/#server=ws://%5B::1%5D:8787/');
	// Plain http elsewhere still names wss://: an https client could not open ws:// there.
	expect((await entry('http://chat.example/')).headers.get('Location')).toBe('https://link.apron.chat/#server=wss://chat.example/');
	const head = await entry('https://demo.test/', {}, { method: 'HEAD' });
	expect(head.status).toBe(302);
	expect(head.headers.get('Location')).toBe('https://link.apron.chat/#server=wss://demo.test/');
	// A probe that isn't one (apron_connection_status other than 1) is a page load too.
	expect((await entry('https://demo.test/?apron_connection_status=0')).status).toBe(302);
	const custom = await entry('https://demo.test/', { CLIENT_URL: 'https://web.example/app/?from=server' });
	expect(custom.headers.get('Location')).toBe('https://web.example/app/?from=server#server=wss://demo.test/');
	// Empty, no redirect: the 404 of any other path.
	expect((await entry('https://demo.test/', { CLIENT_URL: '' })).status).toBe(404);
	// A configuration that does not load redirects nowhere, and refuses connections.
	expect((await entry('https://demo.test/', { CLIENT_URL: 'https://web.example/#x' })).status).toBe(404);
	expect((await entry('https://demo.test/', { CLIENT_URL: 'https://web.example/#x' }, { headers: { Upgrade: 'websocket', 'CF-Connecting-IP': '192.0.2.241' } })).status).toBe(503);
	// Only GET and HEAD of / itself: another method there is not found, as before; /ws is only for connections.
	expect((await entry('https://demo.test/', {}, { method: 'POST' })).status).toBe(404);
	expect((await entry('https://demo.test/ws')).status).toBe(400);
});

it('leaves upgrades and the status probe on / to the connection path', async () => {
	const entry = (init: RequestInit, query = '') =>
		fetchEntry(new Request(`https://demo.test/${query}`, { redirect: 'manual', ...init }), { ...env, DEMO: undefined } as unknown as Env);
	// Without a Durable Object binding, each reaches the admission path and is refused there, not redirected.
	const upgrade = await entry({ headers: { Upgrade: 'websocket', 'CF-Connecting-IP': '192.0.2.242' } });
	expect(upgrade.status).toBe(503);
	expect(upgrade.headers.get('Location')).toBeNull();
	const probe = await entry({ headers: { 'CF-Connecting-IP': '192.0.2.243' } }, '?apron_connection_status=1');
	expect(probe.status).toBe(503);
	expect(probe.headers.get('Location')).toBeNull();
	expect(probe.headers.get('Apron-Connection-Status')).toBe('1');
});

it('answers the liveness ping before and after authentication', async () => {
	const peer = await connect();
	try {
		const { server } = await greeting(peer);
		expect(server.params.ping).toBe(DEFAULT_LIMITS.pingSeconds);
		// The exact bytes are answered by the runtime, before auth too (§1).
		peer.socket.send('{"method":"ping"}');
		expect(await peer.next()).toEqual({ method: 'pong' });
		// Other spacing reaches the handler, which answers it as well.
		peer.socket.send('{ "method": "ping" }');
		expect(await peer.next()).toEqual({ method: 'pong' });
		// Clients send `ping` as a notification (§1.1): by server policy an `id` is ignored, so it gets `pong`
		// and no reply, before auth too (§1).
		peer.send({ id: 'ping-request', method: 'ping' });
		expect(await peer.next()).toEqual({ method: 'pong' });
		peer.send({ id: 'auth', method: 'auth', params: { scheme: 'guest' } });
		expect((await peer.next()).result.you.user_id).toMatch(/^guest_/);
		peer.socket.send('{"method":"ping"}');
		expect(await peer.next()).toEqual({ method: 'pong' });
	} finally { peer.close(); }
});

it('never answers a notification-only method sent with an id, even with invalid params or while busy (server policy; §1.1)', async () => {
	// Two frames a connection, as each counts as a policy violation and three close it.
	const first = await connect();
	const second = await connect();
	try {
		await authenticate(first);
		await authenticate(second);
		first.send({ id: 'ping-string', method: 'ping', params: 'idle' });
		first.send({ id: 'activity-params', method: 'activity', params: [] });
		expect(await drain(first)).toEqual([]);
		second.send({ id: 'ping-params', method: 'ping', params: 5 });
		let deep: unknown = { idle: 0 };
		for (let index = 0; index < DEFAULT_LIMITS.maxJsonDepth + 2; index++) deep = { nested: deep };
		second.send({ id: 'activity-deep', method: 'activity', params: deep });
		expect(await drain(second)).toEqual([]);
		// An ordinary request with the same faults is still answered.
		expect((await request(second, 'me-params', 'me', 'x')).error.code).toBe(-32602);
		// Over the server-wide frame limit a request gets retry_after; a notification-only method, nothing.
		await configure((config) => { config.limits.globalFramesPerMinute = 1; });
		expect((await request(first, 'me-last', 'me', {})).result.you).toBeTruthy();
		first.send({ id: 'activity-busy', method: 'activity', params: { typing: 3 } });
		expect((await request(first, 'me-busy', 'me', {})).error.code).toBe(-32002);
		await configure((config) => { config.limits.globalFramesPerMinute = DEFAULT_LIMITS.globalFramesPerMinute; });
		expect((await exchange(first, 'me-again', 'me', {})).skipped).toEqual([]);
	} finally {
		first.close();
		second.close();
		await configure((config) => { config.limits.globalFramesPerMinute = DEFAULT_LIMITS.globalFramesPerMinute; });
	}
});

it('ignores a request method sent without an id: nothing changes and nothing is sent (§1.1)', async () => {
	const sender = await connect();
	const watcher = await connect();
	try {
		await authenticate(sender);
		await authenticate(watcher);
		sender.send({ method: 'message', params: { room_id: 'general', body: { text: 'sent without an id' } } });
		sender.send({ method: 'me', params: { status: 'dnd' } });
		sender.send({ method: 'room_set', params: { parent_room_id: 'general', title: 'No id' } });
		sender.send({ method: 'auth', params: { scheme: 'guest' } });
		expect(await drain(sender)).toEqual([]);
		// Nobody else was told of a message or a room either.
		expect((await drain(watcher)).filter((frame) => frame.method === 'message' || frame.method === 'room_update')).toEqual([]);
		expect((await request(sender, 'me', 'me', {})).result.you.status).toBe('online');
		const page = await request(sender, 'history', 'history', { room_id: 'general', limit: 20 });
		expect(JSON.stringify(page.result)).not.toContain('sent without an id');
		// Ignoring is not a policy violation: the connection stays open.
		expect(sender.closed()).toBeUndefined();
	} finally { sender.close(); watcher.close(); }
});

it('commits once for canonical retries, passes ext through, and sends no reply to notifications', async () => {
	const peer = await connect();
	try {
		const you = await authenticate(peer);
		peer.send({ id: '', method: 'message', params: {
			room_id: 'general', body: { text: 'hello' }, ext: { z: 1, a: 2 }, from: { user_id: 'spoof' }, stray: true,
		} });
		// The broadcast comes before the result on the sender's connection (§1).
		const broadcast = await peer.next();
		const saved = await peer.next();
		expect(saved.id).toBe('');
		expect(saved.result.message_id).toMatch(/^[1-9][0-9]*$/);
		// A flat, self-describing snapshot.
		expect(broadcast).toEqual({ method: 'message', params: {
			message_id: saved.result.message_id, log_id: saved.result.message_id, room_id: 'general',
			from: you, body: { text: 'hello', format: 'plain', embeds: [] }, ext: { z: 1, a: 2 },
		} });
		peer.send({ id: '', method: 'message', params: {
			stray: true, from: { user_id: 'spoof' }, ext: { a: 2, z: 1 }, body: { text: 'hello' }, room_id: 'general'
		} });
		expect((await peer.next()).result).toEqual(saved.result);
		peer.send({ method: 'unimplemented-notification', params: {} });
		peer.send({ method: 'history', id: 'history', params: {
			room_id: 'general', after: broadcast.params.log_id, before: broadcast.params.log_id
		} });
		const page = await peer.next();
		expect(page.id).toBe('history');
		expect(page.result.messages).toEqual([broadcast.params]);
		peer.send({ id: '', method: 'message', params: { room_id: 'general', body: { text: 'changed request' } } });
		expect((await peer.next()).error.code).toBe(-32602);
	} finally { peer.close(); }
});

it('counts guest posting across sockets and returns retained retries after posting exhaustion', async () => {
	const ip = `198.51.100.${nextIp++}`;
	const first = await connect({ ip });
	const second = await connect({ ip });
	try {
		await authenticate(first);
		await authenticate(second);
		let accepted: any;
		for (let i = 0; i < 5; i++) {
			const writer = i % 2 ? second : first;
			const other = i % 2 ? first : second;
			writer.send({ id: `post-${i}`, method: 'message', params: { room_id: 'general', body: { text: `post-${i}` } } });
			expect((await writer.next()).method).toBe('message');
			const result = await writer.next();
			expect(result.result.message_id).toBeTruthy();
			if (i === 0) accepted = result.result;
			expect((await other.next()).method).toBe('message');
		}
		second.send({ id: 'sixth', method: 'message', params: { room_id: 'general', body: { text: 'limited' } } });
		const limited = await second.next();
		expect(limited.error.code).toBe(-32002);
		expect(Number.isInteger(limited.error.data.retry_after)).toBe(true);
		expect(limited.error.data.retry_after).toBeGreaterThanOrEqual(1);
		// Its category (`ext:limits`): a posting limit holds back every write.
		expect(limited.error.data.ext).toEqual({ limits: 'write' });
		expect(limited.error.data.limit).toBeUndefined();
		first.send({ id: 'post-0', method: 'message', params: { room_id: 'general', body: { text: 'post-0' } } });
		expect((await first.next()).result).toEqual(accepted);
	} finally { first.close(); second.close(); }
});

it("charges a guest's joins and leaves that change something as posts, and nothing else outside the write category", async () => {
	const guest = await connect({ ip: `198.51.100.${nextIp++}` });
	const creator = await connect({ ip: `198.51.100.${nextIp++}` });
	try {
		await authenticate(guest);
		await authenticate(creator);
		const thread = await request(creator, 'thread', 'room_set', { parent_room_id: 'general', title: 'Open to guests' });
		const threadId = thread.result.room_id;
		expect(threadId).toBeTruthy();
		// Four posts and a join spend the guest's five a minute.
		for (let i = 0; i < 4; i++) {
			expect((await request(guest, `post-${i}`, 'message', { room_id: 'general', body: { text: `post-${i}` } })).result.message_id).toBeTruthy();
		}
		expect((await request(guest, 'join', 'room_join', { room_id: threadId })).result).toEqual({});
		const write = (frame: Frame) => {
			expect(frame.error.code).toBe(-32002);
			expect(frame.error.message).toBe('Guest posting limit reached');
			expect(frame.error.data.ext).toEqual({ limits: 'write' });
		};
		write(await request(guest, 'post-5', 'message', { room_id: 'general', body: { text: 'limited' } }));
		// A join or leave that would change something is refused like a post, and changes nothing.
		write(await request(guest, 'leave', 'room_leave', { room_id: threadId }));
		write(await request(guest, 'leave-general', 'room_leave', { room_id: 'general' }));
		// Joining a room already joined (general, from auth, and the thread) changes nothing, so is not charged.
		const rejoin = await exchange(guest, 'rejoin', 'room_join', { room_id: threadId });
		expect(rejoin.frame.result).toEqual({});
		expect(rejoin.skipped.some((frame) => frame.method === 'room_update' && frame.params.joined?.some((room: any) => room.room_id === threadId))).toBe(true);
		expect((await request(guest, 'rejoin-general', 'room_join', { room_id: 'general' })).result).toEqual({});
		// `me` and commands are not in the category: a spent posting limit refuses neither.
		const me = await request(guest, 'me', 'me', { status: 'dnd' });
		expect(me.error).toBeUndefined();
		expect(me.result.you.user_id).toMatch(/^guest_/);
		const help = await request(guest, 'help', 'command', { room_id: 'general', body: { text: '/help' } });
		expect(help.error).toBeUndefined();
		expect(help.result).toEqual({});
	} finally { guest.close(); creator.close(); }
});

it('pipelined guest auth precedes mutation and errors preserve identifiable IDs', async () => {
	const peer = await connect();
	try {
		await greeting(peer);
		peer.send({ id: 'a', method: 'auth', params: { scheme: 'guest' } });
		peer.send({ id: 'm', method: 'message', params: { room_id: 'general', body: { text: 'pipelined' } } });
		expect((await peer.next()).id).toBe('a');
		expect((await peer.next()).method).toBe('message');
		expect((await peer.next()).id).toBe('m');
		peer.socket.send('{');
		const parse = await peer.next();
		// An error not tied to a request omits id.
		expect('id' in parse).toBe(false);
		expect(parse.error.code).toBe(-32700);
		peer.send({ id: 'unknown', method: 'not-implemented' });
		const unsupported = await peer.next();
		expect(unsupported.id).toBe('unknown');
		expect(unsupported.error.code).toBe(-32601);
	} finally { peer.close(); }
});

it('posts to the default room without room_id, pages it among the joined rooms without room_id, and refuses an empty message', async () => {
	const alice = await connect();
	const bob = await connect();
	try {
		const aliceId = await authenticate(alice);
		await authenticate(bob);
		const posted = await request(alice, 'default', 'message', { body: { text: 'to the default room' } });
		const snapshot = (await until(bob, (frame) => frame.method === 'message')).frame.params;
		expect(snapshot).toMatchObject({ message_id: posted.result.message_id, room_id: 'general', from: aliceId });
		const page = await request(bob, 'default-history', 'history', { after: snapshot.log_id });
		expect(page.result.messages).toEqual([snapshot]);
		// An empty new message is invalid_params, and nothing is logged or broadcast (§3.5.1).
		for (const [id, params] of [['empty', { body: { text: '' } }], ['blank', { room_id: 'general', body: { embeds: [] } }]] as const) {
			expect((await request(alice, id, 'message', params)).error.code).toBe(-32602);
		}
		expect((await request(alice, 'empty-missing-room', 'message', { room_id: 'missing', body: {} })).error.code).toBe(-32602);
		expect((await drain(alice)).filter((frame) => frame.method === 'message')).toEqual([]);
		expect((await drain(bob)).filter((frame) => frame.method === 'message')).toEqual([]);
		const after = await request(bob, 'after-empty', 'history', { after: snapshot.log_id });
		expect(after.result.messages).toEqual([snapshot]);
	} finally { alice.close(); bob.close(); }
});

it('stores body.mentions as sent and never reads mentions out of text', async () => {
	const peer = await connect();
	try {
		const you = await authenticate(peer);
		const plain = (await exchange(peer, 'plain', 'message', { body: { text: `@${you.user_id} hello @someone` } })).skipped.find((frame) => frame.method === 'message')!.params;
		expect(plain.body.mentions).toBeUndefined();
		const listed = (await exchange(peer, 'listed', 'message', { body: { text: 'no at signs here', mentions: [you.user_id, 'bob', you.user_id] } })).skipped.find((frame) => frame.method === 'message')!.params;
		// Duplicates collapse; users need not appear in text.
		expect(listed.body.mentions).toEqual([you.user_id, 'bob']);
		expect((await request(peer, 'bad-mentions', 'message', { body: { text: 'x', mentions: 'bob' } })).error.code).toBe(-32602);
	} finally { peer.close(); }
});

it('rejects a mention that cannot be a user_id: empty, or with whitespace or control characters', async () => {
	// A user_id is never empty and has no whitespace or control characters (§2.4).
	for (const bad of ['', 'bo b', 'bob\n', 'bo\u0000b']) {
		const peer = await connect();
		try {
			await authenticate(peer);
			expect((await request(peer, 'bad-mention', 'message', { body: { text: 'x', mentions: ['bob', bad] } })).error.code, JSON.stringify(bad)).toBe(-32602);
			// An edit carrying one is invalid too.
			const posted = await exchange(peer, 'post', 'message', { body: { text: 'x', mentions: ['bob'] } });
			expect((await request(peer, 'bad-edit', 'message', { message_id: posted.frame.result.message_id, body: { text: 'y', mentions: [bad] } })).error.code, JSON.stringify(bad)).toBe(-32602);
		} finally { peer.close(); }
	}
});

it('rejects operations guests may not perform', async () => {
	// Three invalid requests within a minute close a socket, so spread them.
	const peer = await connect();
	const other = await connect();
	try {
		await authenticate(peer);
		await authenticate(other);
		expect((await request(peer, 'top-level', 'room_set', { title: 'Top level' })).error.code).toBe(-32001);
		// Guests may name themselves (test/lobby.integration.test.ts).
		expect((await request(peer, 'rename', 'me', { name: 'Ada' })).result.you.name).toBe('Ada');
		expect((await request(other, 'unknown-history', 'history', { room_id: 'missing' })).error.code).toBe(-32602);
		expect((await request(other, 'join-missing', 'room_join', { room_id: 'missing' })).error.code).toBe(-32602);
		expect((await request(peer, 'leave-missing', 'room_leave', { room_id: 'missing' })).error.code).toBe(-32602);
	} finally { peer.close(); other.close(); }
});

it('creates threads with room_set, delivers only to joined rooms, and moves messages with their reactions', async () => {
	// Bob's joins and leaves count as posts, past the guests' five a minute.
	const limit = await guestPostsPerMinute(20);
	const alice = await connect();
	const bob = await connect();
	try {
		const aliceId = await authenticate(alice);
		const bobId = await authenticate(bob);
		const both = async (method: string) => {
			const frames = [(await until(alice, frame => frame.method === method)).frame, (await until(bob, frame => frame.method === method)).frame];
			expect(frames[1]).toEqual(frames[0]);
			return frames[0].params;
		};

		// Broadcasts come before the result that caused them (§1).
		alice.send({ id: 'post', method: 'message', params: { room_id: 'general', body: { text: 'belongs in a thread' } } });
		const original = await both('message');
		const messageId = (await reply(alice, 'post')).result.message_id;

		bob.send({ id: 'react', method: 'reactions', params: { message_id: messageId, emojis: ['👍', '👍'] } });
		const reaction = await both('reactions');
		expect((await reply(bob, 'react')).result).toEqual({});
		expect(reaction).toEqual({
			log_id: reaction.log_id, message_id: messageId, room_id: 'general',
			reactions: [{ from: bobId, emojis: ['👍'] }],
		});
		bob.send({ id: 'react-missing', method: 'reactions', params: { message_id: '404', emojis: ['👍'] } });
		expect((await reply(bob, 'react-missing')).error.code).toBe(-32602);

		// Creating a thread joins its creator: `joined` before the result, and
		// `updated` to the parent's other members, who are not joined.
		alice.send({ id: 'thread', method: 'room_set', params: { parent_room_id: 'general', title: 'Deploy', description: 'Why the *4pm* deploy failed' } });
		const created = await until(alice, (frame) => frame.id === 'thread');
		const roomId = created.frame.result.room_id;
		const room = {
			room_id: roomId, log_id: roomId, parent_room_id: 'general', title: 'Deploy',
			description: 'Why the *4pm* deploy failed', latest_log_id: roomId, history_log_id: roomId,
		};
		// `joined` carries the members, bare, and their current objects in
		// `users`; a guest's join is not logged, so no membership follows.
		expect(created.skipped).toEqual([{ method: 'room_update', params: { joined: [{ ...room, members: [{ user_id: aliceId.user_id }], member_count: 1 }], users: [{ ...aliceId, status: 'online' }] } }]);
		expect((await until(bob, (frame) => frame.method === 'room_update')).frame).toEqual({ method: 'room_update', params: { updated: [room] } });

		// Posting does not require joining, and a poster who has not joined
		// gets only the result.
		const outside = await request(bob, 'outside', 'message', { room_id: roomId, body: { text: 'posted from outside' } });
		expect(outside.result.message_id).toBeTruthy();
		const inside = (await until(alice, (frame) => frame.method === 'message')).frame.params;
		expect(inside).toMatchObject({ message_id: outside.result.message_id, room_id: roomId, from: bobId });
		expect((await drain(bob)).filter((frame) => frame.method === 'message')).toEqual([]);

		alice.send({ id: 'move', method: 'message', params: { message_id: messageId, room_id: roomId, body: { text: 'moved' }, reply_to: { message_id: messageId } } });
		expect((await reply(alice, 'move')).error.code).toBe(-32602);
		alice.send({ id: 'move-2', method: 'message', params: { message_id: messageId, room_id: roomId, body: { text: 'moved' } } });
		// The move snapshot belongs to both rooms, so general's members get it;
		// the reactions re-logged in the thread reach only its members.
		const moved = await both('message');
		expect(moved).toMatchObject({ message_id: messageId, room_id: roomId, from: aliceId, body: { text: 'moved' } });
		const followed = (await until(alice, (frame) => frame.method === 'reactions')).frame.params;
		expect((await reply(alice, 'move-2')).result).toEqual({ message_id: messageId });
		expect(followed).toMatchObject({ message_id: messageId, room_id: roomId, reactions: [{ from: bobId, emojis: ['👍'] }] });
		expect(BigInt(followed.log_id)).toBeGreaterThan(BigInt(moved.log_id));
		expect((await drain(bob)).filter((frame) => frame.method === 'reactions')).toEqual([]);

		// Every room is visible: history needs no membership.
		const general = (await request(bob, 'general-history', 'history', { room_id: 'general', after: original.log_id })).result;
		expect(general.messages.map((entry: any) => [entry.log_id, entry.room_id])).toEqual([[original.log_id, 'general'], [moved.log_id, roomId]]);
		expect(general.reactions).toEqual([reaction]);
		const thread = (await request(bob, 'thread-history', 'history', { room_id: roomId })).result;
		// History room records carry the room's current delivery fields.
		expect(thread.rooms).toEqual([{ ...room, latest_log_id: followed.log_id }]);
		expect(thread.messages).toEqual([inside, moved]);
		expect(thread.reactions).toEqual([followed]);
		expect(thread.memberships).toBeUndefined();
		expect([thread.first_log_id, thread.last_log_id, thread.more]).toEqual([roomId, followed.log_id, false]);
		expect([thread.latest_log_id, thread.history_log_id]).toEqual([followed.log_id, roomId]);
		// The move snapshot names the room holding its earlier snapshot (§4.3.1),
		// and a window bounded to one log_id reads that room's log only.
		expect(moved.prev_log_id).toBe(original.log_id);
		expect(moved.prev_room_id).toBe('general');
		const elsewhere = (await request(bob, 'elsewhere', 'history', { room_id: roomId, after: moved.prev_log_id, before: moved.prev_log_id })).result;
		expect(elsewhere).toEqual({ more: false, latest_log_id: followed.log_id, history_log_id: roomId });
		const earlier = (await request(bob, 'earlier', 'history', { room_id: moved.prev_room_id, after: moved.prev_log_id, before: moved.prev_log_id })).result;
		expect(earlier.messages).toEqual([original]);
		expect([earlier.first_log_id, earlier.last_log_id, earlier.more]).toEqual([original.log_id, original.log_id, false]);

		// Joining: `joined`, with the members after the join, before `{}`.
		const members = [aliceId, bobId].sort((a, b) => a.user_id < b.user_id ? -1 : 1);
		const joinedRoom = { ...room, latest_log_id: followed.log_id, members: members.map((member) => ({ user_id: member.user_id })), member_count: 2 };
		// `users` are current objects, with each one's status (§4.5).
		const online = members.map((member) => ({ ...member, status: 'online' }));
		const joined = await exchange(bob, 'join', 'room_join', { room_id: roomId });
		expect(joined.frame.result).toEqual({});
		expect(joined.skipped).toEqual([{ method: 'room_update', params: { joined: [joinedRoom], users: online } }]);
		// A second join logs nothing and re-sends `joined` to that connection only.
		const again = await exchange(bob, 'join-again', 'room_join', { room_id: roomId });
		expect(again.skipped).toEqual([{ method: 'room_update', params: { joined: [joinedRoom], users: online } }]);

		// Any participant may save a thread; `updated` reaches the room's and
		// the parent's members, and the result follows it.
		bob.send({ id: 'rename', method: 'room_set', params: { room_id: roomId, title: 'Deploys', parent_room_id: 'ignored' } });
		const renamedReply = await until(bob, (frame) => frame.id === 'rename');
		expect(renamedReply.frame.result).toEqual({ room_id: roomId });
		const renamed = renamedReply.skipped.find((frame) => frame.method === 'room_update')!.params.updated[0];
		// A save merges into the client fields (§4.2.4): the description stays.
		expect(renamed).toMatchObject({ room_id: roomId, parent_room_id: 'general', title: 'Deploys', description: 'Why the *4pm* deploy failed' });
		expect((await until(alice, (frame) => frame.method === 'room_update')).frame.params).toEqual({ updated: [renamed] });

		// Now a member, Bob receives the thread's messages.
		await request(alice, 'in-thread', 'message', { room_id: roomId, body: { text: 'for members' } });
		expect((await until(bob, (frame) => frame.method === 'message')).frame.params.body.text).toBe('for members');

		// Leaving: `left` before `{}`, and deliveries stop.
		const left = await exchange(bob, 'leave', 'room_leave', { room_id: roomId });
		expect(left.frame.result).toEqual({});
		expect(left.skipped).toEqual([{ method: 'room_update', params: { left: [{ room_id: roomId }] } }]);
		expect((await request(bob, 'leave-again', 'room_leave', { room_id: roomId })).result).toEqual({});
		await request(alice, 'after-leave', 'message', { room_id: roomId, body: { text: 'members only' } });
		expect((await drain(bob)).filter((frame) => frame.method === 'message')).toEqual([]);

		// Leaving general stops its deliveries too; posting there still works.
		expect((await request(bob, 'leave-general', 'room_leave', { room_id: 'general' })).result).toEqual({});
		await request(alice, 'general-after', 'message', { body: { text: 'bob is not here' } });
		expect((await drain(bob)).filter((frame) => frame.method === 'message')).toEqual([]);
		expect((await request(bob, 'post-anyway', 'message', { body: { text: 'posting without joining' } })).result.message_id).toBeTruthy();
		expect((await drain(bob)).filter((frame) => frame.method === 'message')).toEqual([]);
		const unjoined = (await request(bob, 'browse', 'room_list', { filter: 'not_joined' })).result;
		expect(ids(unjoined.not_joined)).toEqual(['general']);
		expect(unjoined.joined).toBeUndefined();
		expect((await request(bob, 'rejoin', 'room_join', { room_id: 'general' })).result).toEqual({});
	} finally { alice.close(); bob.close(); await guestPostsPerMinute(limit); }

	// A later session has joined only general and finds the thread by listing.
	const late = await connect();
	try {
		await authenticate(late);
		const mine = (await request(late, 'mine', 'room_list', { filter: 'joined' })).result;
		expect(ids(mine.joined)).toEqual(['general']);
		expect(mine.not_joined).toBeUndefined();
		const threads = (await request(late, 'threads', 'room_list', { parent_room_id: 'general', filter: 'not_joined' })).result;
		expect(threads.not_joined.every((room: { parent_room_id?: string }) => room.parent_room_id === 'general')).toBe(true);
		expect(threads.not_joined.length).toBeGreaterThan(0);
	} finally { late.close(); }
});

it('leaves activity off when ACTIVITY is false: not advertised, and typing is not relayed', async () => {
	const alice = await connect();
	const bob = await connect();
	try {
		await authenticate(alice);
		await authenticate(bob);
		alice.send({ method: 'activity', params: { room_id: 'general', typing: 5 } });
		// Clients send `activity` as a notification (§1.1): by server policy one with an `id` gets no reply, even with activity off.
		alice.send({ id: 'typing-request', method: 'activity', params: { room_id: 'general', typing: 5 } });
		expect((await exchange(alice, 'after-typing', 'me', {})).skipped.filter((frame) => frame.id === 'typing-request')).toEqual([]);
		alice.send({ id: 'after', method: 'message', params: { room_id: 'general', body: { text: 'no typing relayed' } } });
		const done = await until(bob, (frame) => frame.method === 'message' && frame.params.body?.text === 'no typing relayed');
		expect(done.skipped.filter((frame) => frame.method === 'activity')).toEqual([]);
	} finally { alice.close(); bob.close(); }
});

it('names a history refusal `read` (ext:limits), with no amount or delay in its message', async () => {
	// No page may be in flight: every history request is the one refused.
	await configure((config) => { config.limits.concurrentHistoryPerConnection = 0; });
	const peer = await connect();
	try {
		await authenticate(peer);
		const refused = (await request(peer, 'busy-history', 'history', { room_id: 'general' })).error;
		expect(refused).toEqual({ code: -32002, message: 'History request already in progress', data: { retry_after: 1, ext: { limits: 'read' } } });
	} finally { peer.close(); await configure((config) => { config.limits.concurrentHistoryPerConnection = DEFAULT_LIMITS.concurrentHistoryPerConnection; }); }
});

it('limits the frames the whole server processes in a minute without closing sockets', async () => {
	await configure((config) => { config.limits.globalFramesPerMinute = 4; });
	const peer = await connect();
	try {
		// `auth` is exempt: a connection must be able to sign in before its deadline.
		await authenticate(peer);
		for (let index = 0; index < 4; index += 1) {
			expect((await request(peer, `sync-${index}`, 'me', {})).result.you).toBeTruthy();
		}
		const busy = (await request(peer, 'busy', 'me', {})).error;
		expect(busy.code).toBe(-32002);
		expect(busy.message).toBe('Server is busy with too many requests');
		// A frame limit holds back everything, so it names no category (`ext:limits`).
		expect(busy.data).toEqual({ retry_after: busy.data.retry_after });
		expect(busy.data.retry_after).toBeGreaterThan(0);
		// The socket stays open and is served again once the limit allows it.
		await configure((config) => { config.limits.globalFramesPerMinute = DEFAULT_LIMITS.globalFramesPerMinute; });
		expect((await request(peer, 'again', 'me', {})).result.you).toBeTruthy();
	} finally { peer.close(); await configure((config) => { config.limits.globalFramesPerMinute = DEFAULT_LIMITS.globalFramesPerMinute; }); }
});

it('with ACTIVITY on, relays typing to room members, throttles per user, and tells only the sender once', async () => {
	await configure((config) => { config.activityEnabled = true; });
	const alice = await connect();
	const bob = await connect();
	const carol = await connect();
	try {
		const aliceId = await authenticate(alice, 'guest', ['activity']);
		await authenticate(bob, 'guest', ['activity']);
		await authenticate(carol, 'guest', ['activity']);
		// Carol has left general, so typing there is not relayed to her.
		await request(carol, 'leave', 'room_leave', { room_id: 'general' });
		alice.send({ method: 'activity', params: { typing: 99 } });
		const first = await until(bob, (frame) => frame.method === 'activity');
		// Typing is capped by policy, in the default room without room_id; the
		// sender's own connection is not echoed.
		expect(first.frame.params).toEqual({ room_id: 'general', from: aliceId, typing: 30 });
		// A guest's read cursor is neither kept nor relayed, and does not count.
		alice.send({ method: 'activity', params: { room_id: 'general', read_message_id: '1' } });
		// Unknown rooms are dropped too.
		alice.send({ method: 'activity', params: { room_id: '999', typing: 5 } });
		for (let index = 0; index < 11; index += 1) alice.send({ method: 'activity', params: { room_id: 'general', typing: index } });
		alice.send({ id: 'after', method: 'message', params: { room_id: 'general', body: { text: 'done typing' } } });
		const done = await until(bob, (frame) => frame.method === 'message' && frame.params.body?.text === 'done typing');
		const relayed = done.skipped.filter((frame) => frame.method === 'activity');
		// Ten per minute in total: the first, then nine more. The stop (0) ending the first's indicator is not counted.
		expect(relayed.map((frame) => frame.params.typing)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		const mine = await until(alice, (frame) => frame.id === 'after');
		const notices = mine.skipped.filter((frame) => frame.method === 'message' && frame.params.from?.user_id === '~private');
		expect(notices).toHaveLength(1);
		// A private notice is never logged: no message_id or log_id (Appendix A.1).
		expect(notices[0].params).toEqual({ room_id: 'general', from: { user_id: '~private', name: 'System message to you' }, body: { text: expect.stringContaining('Typing'), format: 'plain' } });
		expect(mine.skipped.filter((frame) => frame.method === 'activity')).toEqual([]);
		expect((await drain(carol)).filter((frame) => frame.method === 'activity')).toEqual([]);
		const history = await request(alice, 'history', 'history', { room_id: 'general', limit: 50 });
		const entries: Array<{ message_id: string; from?: { user_id: string } }> = history.result.messages;
		expect(entries.some((entry) => entry.message_id === mine.frame.result.message_id)).toBe(true);
		// No system notice is logged.
		expect(entries.some((entry) => entry.from?.user_id?.startsWith('~'))).toBe(false);
	} finally { alice.close(); bob.close(); carol.close(); await configure((config) => { config.activityEnabled = false; }); }
});

it('with ACTIVITY on, relays a stop that ends a showing indicator past the typing allowance, once', async () => {
	await configure((config) => { config.activityEnabled = true; });
	const alice = await connect();
	const bob = await connect();
	try {
		await authenticate(alice, 'guest', ['activity']);
		await authenticate(bob, 'guest', ['activity']);
		// The allowance spent on starts alone.
		for (let index = 1; index <= 10; index += 1) alice.send({ method: 'activity', params: { room_id: 'general', typing: index } });
		// Over it: another start is dropped, the stop ending the indicator is relayed, and a second stop has nothing to end.
		alice.send({ method: 'activity', params: { room_id: 'general', typing: 11 } });
		alice.send({ method: 'activity', params: { room_id: 'general', typing: 0 } });
		alice.send({ method: 'activity', params: { room_id: 'general', typing: 0 } });
		alice.send({ id: 'after', method: 'message', params: { room_id: 'general', body: { text: 'stopped' } } });
		const done = await until(bob, (frame) => frame.method === 'message' && frame.params.body?.text === 'stopped');
		expect(done.skipped.filter((frame) => frame.method === 'activity').map((frame) => frame.params.typing)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0]);
	} finally { alice.close(); bob.close(); await configure((config) => { config.activityEnabled = false; }); }
});

it('with ACTIVITY on, counts a stop whose indicator already ran out', async () => {
	await configure((config) => { config.activityEnabled = true; });
	const alice = await connect();
	const bob = await connect();
	try {
		await authenticate(alice, 'guest', ['activity']);
		await authenticate(bob, 'guest', ['activity']);
		// The allowance spent on one-second indicators, which then run out.
		for (let index = 0; index < 10; index += 1) alice.send({ method: 'activity', params: { room_id: 'general', typing: 1 } });
		// All ten, since the indicator runs a second from the last, however late a busy runner relays it.
		let starts = 0;
		await until(bob, (frame) => frame.method === 'activity' && ++starts === 10);
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		// Nothing shows to end, so the stop counts, and over the allowance it is dropped.
		alice.send({ method: 'activity', params: { room_id: 'general', typing: 0 } });
		alice.send({ id: 'after', method: 'message', params: { room_id: 'general', body: { text: 'ran out' } } });
		const done = await until(bob, (frame) => frame.method === 'message' && frame.params.body?.text === 'ran out');
		expect(done.skipped.filter((frame) => frame.method === 'activity').map((frame) => frame.params.typing)).not.toContain(0);
	} finally { alice.close(); bob.close(); await configure((config) => { config.activityEnabled = false; }); }
});

it('with ACTIVITY on, relays no typing of a user whose status hides that they are connected', async () => {
	await configure((config) => { config.activityEnabled = true; });
	const alice = await connect();
	const bob = await connect();
	try {
		const aliceId = await authenticate(alice, 'guest', ['activity']);
		await authenticate(bob, 'guest', ['activity']);
		// Invisible, then no status at all (""): others see offline either way, so typing would give them away.
		for (const status of ['invisible', '']) {
			expect((await request(alice, `status-${status}`, 'me', { status })).result.you.status).toBe(status);
			alice.send({ method: 'activity', params: { room_id: 'general', typing: 5 } });
			alice.send({ id: `after-${status}`, method: 'message', params: { room_id: 'general', body: { text: `posted ${status}` } } });
			const done = await until(bob, (frame) => frame.method === 'message' && frame.params.body?.text === `posted ${status}`);
			expect(done.skipped.filter((frame) => frame.method === 'activity' && frame.params.from?.user_id === aliceId)).toEqual([]);
		}
		// Shown again, typing is relayed.
		expect((await request(alice, 'status-dnd', 'me', { status: 'dnd' })).result.you.status).toBe('dnd');
		alice.send({ method: 'activity', params: { room_id: 'general', typing: 5 } });
		const relayed = await until(bob, (frame) => frame.method === 'activity');
		expect(relayed.frame.params).toEqual({ room_id: 'general', from: aliceId, typing: 5 });
	} finally { alice.close(); bob.close(); await configure((config) => { config.activityEnabled = false; }); }
});

it('ext:command_list lists as data the commands /help lists, after auth', async () => {
	const peer = await connect();
	try {
		await greeting(peer);
		// Like `command`, it needs a user.
		expect((await request(peer, 'early', 'ext:command_list', {})).error).toMatchObject({ code: -32001, message: 'Authenticate first' });
		peer.send({ method: 'auth', id: 'auth', params: { scheme: 'guest' } });
		expect((await peer.next()).result.you.user_id).toMatch(/^guest_/);
		await drain(peer);
		// A request sent without an `id` is ignored (§1.1): no reply, and no notice.
		peer.send({ method: 'ext:command_list', params: {} });
		expect(await drain(peer)).toEqual([]);
		const listed = await request(peer, 'list', 'ext:command_list', {});
		// Only name, group, description, and the hint, uses and requires a form has; no audience or roles.
		expect(listed.result).toEqual({
			commands: [
				{ name: 'embed-append', group: 'all', description: 'Get a link to stream text into a message in this room, such as an LLM\'s reply, after the opening <markdown>; the message appears when the stream starts', hint: '[<markdown>]', uses: ['room_id', 'reply_to'], requires: ['room_id'] },
				{ name: 'embed-terminal', group: 'all', description: 'Get a link to stream a terminal (80×40) into this room, such as a build; the message appears when the stream starts', hint: '[<title>]', uses: ['room_id', 'reply_to'], requires: ['room_id'] },
				{ name: 'help', group: 'all', description: 'List the commands that you can use' },
			],
		});
		// The same commands, in the same order, as /help, whose descriptions are escaped CommonMark.
		const help = await exchange(peer, 'help', 'command', { body: { text: '/help' } });
		const helped = [...help.skipped.find((frame) => frame.method === 'message')!.params.body.text.matchAll(/^- `\/([^`]+)`: (.*)$/gm)].map((match) => [match[1], match[2].replace(/\\(.)/g, '$1')]);
		expect(helped).toEqual(listed.result.commands.map((command: { name: string; hint?: string; description: string }) => [command.hint ? `${command.name} ${command.hint}` : command.name, command.description]));
	} finally { peer.close(); }
});

it('answers /help with a private notice and rejects other commands without closing the socket', async () => {
	const peer = await connect();
	try {
		await authenticate(peer);
		const help = await exchange(peer, 'help', 'command', { body: { text: '/help' } });
		expect(help.frame.result).toEqual({});
		const notices = [...help.skipped, ...(await drain(peer))].filter((frame) => frame.method === 'message');
		expect(notices).toHaveLength(1);
		expect(notices[0].params).toEqual({
			room_id: 'general', from: { user_id: '~private', name: 'System message to you' },
			body: {
				text: [
					// A description is CommonMark text here: its placeholder is escaped, not read as HTML.
					'- `/embed-append [<markdown>]`: Get a link to stream text into a message in this room, such as an LLM\'s reply, after the opening \\<markdown\\>; the message appears when the stream starts',
					'- `/embed-terminal [<title>]`: Get a link to stream a terminal (80×40) into this room, such as a build; the message appears when the stream starts',
					'- `/help`: List the commands that you can use',
				].join('\n'),
				format: 'markdown',
			},
		});
		// Mistyped commands are ordinary errors, not policy violations.
		for (let index = 0; index < 4; index += 1) {
			const unknown = await request(peer, `unknown-${index}`, 'command', { room_id: 'general', body: { text: '/frobnicate @someone' } });
			expect(unknown.error).toMatchObject({ code: -32602, message: 'Unknown command /frobnicate; try /help' });
		}
		expect((await request(peer, 'saved', 'command', { message_id: '1', body: { text: '/help' } })).error.code).toBe(-32602);
		expect((await request(peer, 'still-open', 'me', {})).result.you).toBeTruthy();
		// Commands are never logged.
		const page = await request(peer, 'history', 'history', { limit: 50 });
		expect((page.result.messages ?? []).some((entry: { body?: { text?: string } }) => entry.body?.text?.startsWith('/'))).toBe(false);
	} finally { peer.close(); }
});

it('lists rooms by filter, most recently active first, with members on request, and throttles listing', async () => {
	const alice = await connect();
	const bob = await connect();
	try {
		const aliceId = await authenticate(alice);
		const bobId = await authenticate(bob);
		const threadIds: string[] = [];
		for (const title of ['Older', 'Newer']) {
			const created = await request(alice, `thread-${title}`, 'room_set', { parent_room_id: 'general', title });
			threadIds.push(created.result.room_id);
		}
		const [older, newer] = threadIds;
		// Activity in the older thread makes it the most recently active.
		await request(alice, 'bump', 'message', { room_id: older, body: { text: 'bump' } });
		await request(bob, 'join', 'room_join', { room_id: newer });

		// The first `filter: "joined"` listing after auth is not throttled.
		// With `members: true`, each room carries its members, bare and in
		// user_id order, and `users` their current objects, each once.
		const mine = (await request(alice, 'mine', 'room_list', { filter: 'joined', members: true })).result;
		expect(Object.keys(mine).sort()).toEqual(['joined', 'users']);
		expect(ids(mine.joined).slice(0, 2)).toEqual([older, newer]);
		expect(ids(mine.joined)).toContain('general');
		const general = mine.joined.find((room: { room_id: string }) => room.room_id === 'general');
		const generalIds = general.members.map((member: { user_id: string }) => member.user_id);
		expect(generalIds).toEqual(expect.arrayContaining([aliceId.user_id, bobId.user_id]));
		expect(generalIds).toEqual([...generalIds].sort());
		for (const member of general.members) expect(Object.keys(member)).toEqual(['user_id']);
		expect(mine.joined.find((room: { room_id: string }) => room.room_id === older).members).toEqual([{ user_id: aliceId.user_id }]);
		expect(mine.users).toEqual(expect.arrayContaining([{ ...aliceId, status: 'online' }, { ...bobId, status: 'online' }]));
		const userIds = mine.users.map((user: { user_id: string }) => user.user_id);
		expect(userIds).toEqual([...new Set(userIds)].sort());
		expect(general.member_count).toBe(general.members.length);

		// Bob's threads: joined `newer`, and `older` to browse. Without
		// `members`, neither members nor users.
		const threads = (await request(bob, 'threads', 'room_list', { parent_room_id: 'general' })).result;
		expect(Object.keys(threads).sort()).toEqual(['joined', 'not_joined']);
		expect(ids(threads.joined)).toEqual([newer]);
		expect(ids(threads.not_joined)).toContain(older);
		expect(ids(threads.not_joined)).not.toContain('general');
		expect(threads.joined[0].members).toBeUndefined();
		// `filter` defaults to `all`; without parent_room_id, `not_joined`
		// holds only top-level rooms, and one asked for is present when empty.
		const top = (await request(bob, 'top', 'room_list', {})).result;
		expect(top.not_joined).toEqual([]);
		expect(ids(top.joined)).toEqual(expect.arrayContaining(['general', newer]));
		// One room, with its members, in the array its membership selects.
		const one = (await request(bob, 'one', 'room_list', { room_id: older, members: true })).result;
		expect(ids(one.not_joined)).toEqual([older]);
		expect(one.joined).toEqual([]);
		expect(one.not_joined[0].members).toEqual([{ user_id: aliceId.user_id }]);
		expect(one.users).toEqual([{ ...aliceId, status: 'online' }]);
		// `latest_log_id` is ignored, since guests' memberships are not logged:
		// the result is a full listing, without `left`.
		const since = (await request(alice, 'since', 'room_list', { filter: 'joined', latest_log_id: one.not_joined[0].latest_log_id })).result;
		expect(ids(since.joined)).toEqual(ids(mine.joined));
		expect(since.left).toBeUndefined();
		expect((await request(alice, 'missing', 'room_list', { room_id: 'missing' })).error.code).toBe(-32602);
		expect((await request(alice, 'bad-filter', 'room_list', { filter: 'mine' })).error.code).toBe(-32602);

		// Six listings a minute per user; the seventh waits. Alice has spent two
		// (`since`, and `missing`, which still read storage); the first joined
		// listing after auth was free, and a malformed one is not counted.
		for (let index = 0; index < 4; index += 1) {
			expect((await request(alice, `list-${index}`, 'room_list', { filter: 'joined' })).result.joined).toBeInstanceOf(Array);
		}
		const limited = (await request(alice, 'limited', 'room_list', { filter: 'joined' })).error;
		expect(limited.code).toBe(-32002);
		expect(limited.data.retry_after).toBeGreaterThan(0);
		// Its category (`ext:limits`): only room_list is held back.
		expect(limited.data.ext).toEqual({ limits: 'read' });
		// Browsing top-level rooms from general needs no listing and is not limited.
		expect((await request(alice, 'browse', 'room_list', { filter: 'not_joined' })).result).toEqual({ not_joined: [] });
		expect((await request(alice, 'browse-members', 'room_list', { filter: 'not_joined', members: true })).result).toEqual({ not_joined: [], users: [] });
	} finally { alice.close(); bob.close(); }
});

it('answers a guest re-auth on an authenticated connection without charging an attempt', async () => {
	const peer = await connect();
	try {
		const you = await authenticate(peer);
		// More than the per-IP attempt limit (10 a minute): none is charged.
		for (let index = 0; index < 12; index += 1) {
			peer.send({ id: `again-${index}`, method: 'auth', params: { scheme: 'guest' } });
			expect((await until(peer, (frame) => frame.id === `again-${index}`)).frame.result.you.user_id).toBe(you.user_id);
		}
	} finally { peer.close(); }
});

it('lists only connected guests as members after others posted and left', async () => {
	const alice = await connect();
	const leavers = await Promise.all([connect(), connect(), connect()]);
	try {
		const aliceId = await authenticate(alice);
		const gone: string[] = [];
		for (const [index, peer] of leavers.entries()) {
			gone.push((await authenticate(peer)).user_id);
			peer.send({ id: `post-${index}`, method: 'message', params: { room_id: 'general', body: { text: `leaving ${index}` } } });
			await until(peer, (frame) => frame.id === `post-${index}`);
			peer.close();
		}
		// Wait for the server to process each close, rather than a fixed time.
		await vi.waitFor(() => runInDurableObject(env.DEMO.getByName('public-demo-v1'), (_instance, state) => {
			const open = state.getWebSockets().filter((socket) => {
				const attachment = socket.deserializeAttachment() as { userId?: string; closing?: boolean };
				return gone.includes(attachment.userId ?? '') && !attachment.closing && socket.readyState === 1;
			});
			expect(open).toHaveLength(0);
		}), { timeout: 5_000 });
		// A fresh connection sees their messages in history, but not them as
		// members: a guest's membership ends with its connection, unlogged.
		const fresh = await connect();
		try {
			const freshId = await authenticate(fresh);
			fresh.send({ id: 'history', method: 'history', params: { room_id: 'general', limit: 50 } });
			const page = (await until(fresh, (frame) => frame.id === 'history')).frame.result;
			const senders = page.messages.map((entry: { from?: { user_id: string } }) => entry.from?.user_id);
			expect(senders).toEqual(expect.arrayContaining(gone));
			expect(page.memberships).toBeUndefined();
			const members = (await request(fresh, 'list', 'room_list', { room_id: 'general', members: true })).result.joined[0].members.map((member: { user_id: string }) => member.user_id);
			expect(members).toEqual(expect.arrayContaining([aliceId.user_id, freshId.user_id]));
			for (const id of gone) expect(members).not.toContain(id);
		} finally { fresh.close(); }
	} finally { alice.close(); }
});

it('drops a connection that pinged and went quiet from room_list members and closes it', async () => {
	const alice = await connect();
	const bob = await connect();
	const carol = await connect();
	try {
		await authenticate(alice);
		const bobId = await authenticate(bob);
		const carolId = await authenticate(carol);
		await configure((config) => { config.limits.pingTimeoutSeconds = 1; });
		const closed = new Promise<number>((resolve) => bob.socket.addEventListener('close', (event) => resolve(event.code)));
		// The runtime answers the ping itself; it never reaches the handler.
		bob.socket.send('{"method":"ping"}');
		expect(await until(bob, (frame) => frame.method === 'pong')).toMatchObject({ frame: { method: 'pong' } });
		await new Promise((resolve) => setTimeout(resolve, 700));
		// Carol keeps talking; Bob's peer has gone quiet.
		carol.socket.send('{"method":"ping"}');
		await until(carol, (frame) => frame.method === 'pong');
		// Judge staleness at a fixed moment, half the timeout after Carol's
		// ping, rather than whenever a loaded machine gets to the listing:
		// Carol (0.5 s quiet) is live and Bob (at least 1.2 s quiet) is stale.
		const pinged = await runInDurableObject(env.DEMO.getByName('public-demo-v1'), (_instance, state) => {
			const times = new Map<string, number>();
			for (const socket of state.getWebSockets()) {
				const attachment = socket.deserializeAttachment() as { userId?: string };
				const at = state.getWebSocketAutoResponseTimestamp(socket)?.getTime();
				if (attachment.userId && at !== undefined) times.set(attachment.userId, at);
			}
			return Object.fromEntries(times);
		});
		expect(pinged[carolId.user_id] - pinged[bobId.user_id]).toBeGreaterThanOrEqual(700);
		vi.spyOn(Date, 'now').mockReturnValue(pinged[carolId.user_id] + 500);

		const listed = (await request(alice, 'list', 'room_list', { room_id: 'general', members: true })).result.joined[0].members.map((member: { user_id: string }) => member.user_id);
		expect(listed).toContain(carolId.user_id);
		expect(listed).not.toContain(bobId.user_id);
		expect(await closed).toBe(1001);
		// Bob pings, so he already knows about it: no notice before the close.
		const received = [];
		for (let frame = await Promise.race([bob.next(), null]); frame; frame = await Promise.race([bob.next(), null])) received.push(frame);
		expect(received.filter((frame) => frame.params?.from?.user_id === '~private')).toEqual([]);
	} finally { vi.restoreAllMocks(); alice.close(); bob.close(); carol.close(); await configure((config) => { config.limits.pingTimeoutSeconds = 150; }); }
});

it('never closes the connection whose frame starts a sweep as stale, though it last pinged long ago (B4)', async () => {
	const alice = await connect();
	const bob = await connect();
	try {
		await authenticate(alice);
		const bobId = await authenticate(bob);
		await configure((config) => { config.limits.pingTimeoutSeconds = 1; });
		bob.socket.send('{"method":"ping"}');
		await until(bob, (frame) => frame.method === 'pong');
		const pinged = await runInDurableObject(env.DEMO.getByName('public-demo-v1'), (instance, state) => {
			// The next event sweeps, as the first one after a wake does.
			(instance as unknown as { presenceSweptAt: number }).presenceSweptAt = 0;
			const socket = state.getWebSockets().find((ws) => (ws.deserializeAttachment() as { userId?: string }).userId === bobId.user_id)!;
			return state.getWebSocketAutoResponseTimestamp(socket)!.getTime();
		});
		// Long after Bob's ping and his last frame, a frame arrives from him:
		// the sweep it starts must not close the socket it came in on.
		vi.spyOn(Date, 'now').mockReturnValue(pinged + 10_000);
		const reply = await request(bob, 'still-here', 'me', {});
		expect(reply.result.you.user_id).toBe(bobId.user_id);
		expect(bob.closed()).toBeUndefined();
		// Alice, who never pinged, is not judged stale before unpingedTimeoutSeconds.
		expect((await request(alice, 'alice', 'me', {})).result).toBeDefined();
	} finally { vi.restoreAllMocks(); alice.close(); bob.close(); await configure((config) => { config.limits.pingTimeoutSeconds = 150; }); }
});

it('counts refusals for the refusal metric: errors by name and known method, and policy closes by code and reason', async () => {
	const peer = await connect();
	try {
		await authenticate(peer);
		const metrics = await objectMetrics();
		await runInDurableObject(env.DEMO.getByName('public-demo-v1'), (instance) => {
			// A fresh meter, so each key's first refusal is written at once whatever ran before.
			// The same writer the object builds, through the real recordMetric.
			(instance as unknown as { refusals: RefusalMeter }).refusals = new RefusalMeter((kind, reason, detail, count) => recordMetric((instance as unknown as { runtimeEnv: { METRICS?: AnalyticsEngineDataset } }).runtimeEnv.METRICS, 'refusal', [kind, reason, detail], count));
		});
		expect((await request(peer, 'unknown', 'no_such_method', {})).error.code).toBe(-32601);
		const closed = new Promise<number>((resolve) => peer.socket.addEventListener('close', (event) => resolve(event.code)));
		peer.socket.send('x'.repeat(DEFAULT_LIMITS.maxFrameBytes + 1));
		expect(await closed).toBe(1009);
		metrics.stop();
		// The method is the client's own text, so an unknown one is only `other`.
		expect(metrics.points).toContainEqual({ indexes: ['refusal'], blobs: ['refusal', 'error', 'unsupported', 'other'], doubles: [1] });
		expect(metrics.points).toContainEqual({ indexes: ['refusal'], blobs: ['refusal', 'close', '1009 Frame exceeds the maximum size', ''], doubles: [1] });
	} finally { vi.restoreAllMocks(); peer.close(); }
});

it('tells a connection that never pinged why, then closes it as stale once unpingedTimeoutSeconds pass without a frame', async () => {
	const bob = await connect();
	const carol = await connect();
	try {
		const bobId = await authenticate(bob);
		const carolId = await authenticate(carol);
		await configure((config) => { config.limits.unpingedTimeoutSeconds = 2; });
		const closed = new Promise<number>((resolve) => bob.socket.addEventListener('close', (event) => resolve(event.code)));
		const opened = await runInDurableObject(env.DEMO.getByName('public-demo-v1'), (_instance, state) => {
			const socket = state.getWebSockets().find((ws) => (ws.deserializeAttachment() as { userId?: string }).userId === bobId.user_id)!;
			expect(state.getWebSocketAutoResponseTimestamp(socket)).toBeNull();
			return (socket.deserializeAttachment() as { openedAt: number }).openedAt;
		});
		expect(opened).toBeGreaterThan(0);
		// Past the timeout for both, Carol lists the members: her own frame is
		// fresh wherever a sweep runs, so only Bob, silent since he signed in,
		// is stale.
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
		const log = vi.spyOn(console, 'log');
		const metrics = await objectMetrics();
		const listed = (await request(carol, 'list', 'room_list', { room_id: 'general', members: true })).result.joined[0].members.map((member: { user_id: string }) => member.user_id);
		metrics.stop();
		expect(metrics.points).toContainEqual({ indexes: ['stale_close'], blobs: ['stale_close', 'unpinged', 'http://localhost:5173'], doubles: [1] });
		expect(listed).toContain(carolId.user_id);
		expect(listed).not.toContain(bobId.user_id);
		const notice = await until(bob, (frame) => frame.method === 'message' && frame.params?.from?.user_id === '~private' && String(frame.params?.body?.text).startsWith('Did not receive'));
		expect(notice.frame.params.body.text).toBe('Did not receive `{"method":"ping"}` in 2 seconds, closing stale connection.');
		expect(notice.frame.params.room_id).toBeUndefined();
		expect(await closed).toBe(1001);
		expect(carol.closed()).toBeUndefined();
		const closings = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"stale_connections_closed"')).map((line) => JSON.parse(line));
		expect(closings).toContainEqual(expect.objectContaining({ unpinged_closed: expect.any(Number), unpinged_origins: expect.arrayContaining(['http://localhost:5173']) }));
		expect(closings.every((line) => line.unpinged_closed >= 1 && line.unpinged_closed <= line.closed && line.unpinged <= line.sockets)).toBe(true);
	} finally { vi.restoreAllMocks(); bob.close(); carol.close(); await configure((config) => { config.limits.unpingedTimeoutSeconds = 900; }); }
});

it('advertises the extensions ext:settings, ext:limits, ext:media and ext:permissions', async () => {
	const peer = await connect();
	try {
		const server = (await peer.next()).params;
		expect(server.capabilities).toContain('ext:settings');
		expect(server.capabilities).toContain('ext:limits');
		expect(server.capabilities).toContain('ext:media');
		expect(server.capabilities).toContain('ext:permissions');
		// No custom emoji yet: ext:emoji waits for the first (uploads.integration.test.ts).
		expect(server.capabilities).not.toContain('ext:emoji');
		// What the server is (§3.1): nothing without SERVER_* or /server, not AUTH_PASSKEY_RP_NAME.
		expect(server).not.toHaveProperty('title');
		expect(server).not.toHaveProperty('description');
		expect(server).not.toHaveProperty('avatar');
		const file = { max_bytes: UPLOAD_POLICY!.maxFileBytes };
		const avatar = { max_bytes: UPLOAD_POLICY!.maxAvatarBytes };
		const emoji = { max_bytes: UPLOAD_POLICY!.maxEmojiBytes };
		expect(server.ext).toEqual({
			settings: {
				// Typing is off in vitest.config.ts, and read cursors and receipts with it.
				read_cursors: false,
				read_receipts: false,
				// The most private rooms one user may be in.
				private_rooms: DEFAULT_LIMITS.privateMembershipsPerUser,
			},
			// MEDIA_ORIGIN is not PUBLIC_ORIGIN, and every type the write keeps, exactly.
			media: {
				origins: ['https://media.test'],
				upload: { 'image/png': file, 'image/jpeg': file, 'image/gif': file, 'image/webp': file, 'audio/webm': file, 'audio/ogg': file, 'audio/mp4': file, 'text/markdown': file, 'text/plain': file },
				avatar: { 'image/png': avatar, 'image/jpeg': avatar, 'image/gif': avatar, 'image/webp': avatar },
				// This server's own: images for /emoji add (ext:emoji).
				emoji: { 'image/png': emoji, 'image/jpeg': emoji, 'image/gif': emoji, 'image/webp': emoji },
			},
		});
	} finally { peer.close(); }
});

it('speaks protocol v11: a sign-in welcome, no email sign-in, and ~private notices', async () => {
	const withPasskeys = await connect();
	const bot = await connect({ origin: null });
	try {
		const { server, welcome } = await greeting(withPasskeys);
		expect(server.params).toMatchObject({ apron: 11, agent: 'apron-cloudflare-demo/11', auth: ['webauthn', 'token', 'guest'] });
		// `server.welcome` is for the sign-in screen (§3.2), the same whatever this origin signs in with.
		expect(server.params.welcome).toMatch(/\*\*Sign in or register\*\*/);
		expect(welcome.params.from).toEqual({ user_id: '~private', name: 'System message to you' });
		const other = (await greeting(bot)).server.params;
		expect(other.auth).toEqual(['token', 'guest']);
		expect(other.welcome).toBe(server.params.welcome);
	} finally { withPasskeys.close(); bot.close(); }
});

it('refuses a guest\'s private room, and makes public rooms without `private`', async () => {
	const alice = await connect();
	try {
		await authenticate(alice);
		// Only registered users start private rooms, and never as threads (§4.2.4).
		const refused = await request(alice, 'private', 'room_set', { title: 'Secret', private: true });
		expect(refused.error.code).toBe(-32001);
		const thread = await request(alice, 'private-thread', 'room_set', { parent_room_id: 'general', title: 'Secret', private: true });
		expect(thread.error.code).toBe(-32001);
		// Nothing was created, and a room made without `private` carries none.
		const created = await exchange(alice, 'public', 'room_set', { parent_room_id: 'general', title: 'Open', private: false });
		expect(created.skipped.find((frame) => frame.method === 'room_update')!.params.joined[0]).not.toHaveProperty('private');
		// A thread's description reaches its members and its parent's through room_update `updated`.
		const roomId = created.frame.result.room_id;
		const saved = await exchange(alice, 'describe', 'room_set', { room_id: roomId, title: 'Open', description: 'Now **described**' });
		expect(saved.skipped.find((frame) => frame.method === 'room_update')!.params.updated[0]).toMatchObject({ room_id: roomId, description: 'Now **described**' });
		expect(alice.closed()).toBeUndefined();
	} finally { alice.close(); }
});

it('links message snapshots to the previous one with prev_log_id, and never reaction sets', async () => {
	const alice = await connect();
	try {
		await authenticate(alice);
		alice.send({ id: 'post', method: 'message', params: { room_id: 'general', body: { text: 'first' } } });
		const created = await until(alice, (frame) => frame.method === 'message');
		expect(created.frame.params.prev_log_id).toBeUndefined();
		const messageId = created.frame.params.message_id;
		alice.send({ id: 'edit', method: 'message', params: { message_id: messageId, room_id: 'general', body: { text: 'second' } } });
		const edited = await until(alice, (frame) => frame.method === 'message');
		expect(edited.frame.params.prev_log_id).toBe(messageId);
		alice.send({ id: 'react', method: 'reactions', params: { message_id: messageId, emojis: ['👍'] } });
		const reacted = await until(alice, (frame) => frame.method === 'reactions');
		expect(reacted.frame.params.prev_log_id).toBeUndefined();
		alice.send({ id: 'react-again', method: 'reactions', params: { message_id: messageId, emojis: ['👍', '🎉'] } });
		const again = await until(alice, (frame) => frame.method === 'reactions');
		// Only room records and message snapshots carry prev_log_id (§4.3.1).
		expect(again.frame.params.prev_log_id).toBeUndefined();
		// Walking back: a window bounded to prev_log_id returns that snapshot.
		const previous = await request(alice, 'previous', 'history', { after: edited.frame.params.prev_log_id, before: edited.frame.params.prev_log_id });
		expect(previous.result.messages).toEqual([created.frame.params]);
		expect([previous.result.first_log_id, previous.result.last_log_id, previous.result.more]).toEqual([messageId, messageId, false]);
	} finally { alice.close(); }
});

it('reserves frames in blocks per connection, never granting a block twice', async () => {
	const budget = () => runInDurableObject(env.DEMO.getByName('public-demo-v1'), (instance) =>
		sqliteIn(instance).budget());
	const peer = await connect();
	try {
		await peer.next(); // server announcement
		const before = await budget();
		// The first frame reserves a block of ten; the next nine spend it without SQL.
		peer.send({ id: 'auth', method: 'auth', params: { scheme: 'guest' } });
		await until(peer, (frame) => frame.id === 'auth');
		for (let index = 0; index < 9; index += 1) {
			peer.send({ id: `join-${index}`, method: 'room_join', params: { room_id: 'general' } });
			await until(peer, (frame) => frame.id === `join-${index}`);
		}
		const spent = await budget();
		expect(spent.frames - before.frames).toBe(10);
		// The eleventh frame needs a new block.
		peer.send({ id: 'join-last', method: 'room_join', params: { room_id: 'general' } });
		await until(peer, (frame) => frame.id === 'join-last');
		expect((await budget()).frames - before.frames).toBe(20);
	} finally { peer.close(); }
});

it('finishes auth before later frames: pipelined requests run as the new identity, or are denied behind a failed auth', async () => {
	// Sent together without waiting (§3.2): the listing and the history page
	// run after the guest auth completes.
	const peer = await connect();
	try {
		await greeting(peer);
		peer.send({ id: 'auth', method: 'auth', params: { scheme: 'guest' } });
		peer.send({ id: 'rooms', method: 'room_list', params: { filter: 'joined', members: true } });
		peer.send({ id: 'history', method: 'history', params: { limit: 1 } });
		const auth = await peer.next();
		expect(auth.id).toBe('auth');
		const rooms = await peer.next();
		expect(rooms.id).toBe('rooms');
		expect(ids(rooms.result.joined)).toEqual(['general']);
		expect(rooms.result.joined[0].members).toEqual(expect.arrayContaining([{ user_id: auth.result.you.user_id }]));
		// Others see the guest without its own permissions (ext:permissions).
		const { ext: _ext, ...shown } = auth.result.you;
		expect(rooms.result.users).toEqual(expect.arrayContaining([shown]));
		const history = await peer.next();
		expect(history.id).toBe('history');
		expect(history.result.latest_log_id).toMatch(/^[1-9][0-9]*$/);
	} finally { peer.close(); }

	// A token resume awaits storage; the frames behind it wait for it, and
	// are denied when it fails.
	const failed = await connect();
	try {
		await greeting(failed);
		failed.send({ id: 'auth', method: 'auth', params: { scheme: 'token', token: 'no-such-session' } });
		failed.send({ id: 'rooms', method: 'room_list', params: { filter: 'joined' } });
		failed.send({ id: 'post', method: 'message', params: { body: { text: 'behind a failed auth' } } });
		const frames = [await failed.next(), await failed.next(), await failed.next()];
		expect(frames.map((frame) => frame.id)).toEqual(['auth', 'rooms', 'post']);
		for (const frame of frames) expect(frame.error.code).toBe(-32001);
	} finally { failed.close(); }

	// A WebAuthn begin step authenticates nothing, so requests behind it are denied.
	const begun = await connect();
	try {
		await greeting(begun);
		begun.send({ id: 'begin', method: 'auth', params: { scheme: 'webauthn', action: 'login', step: 'begin' } });
		begun.send({ id: 'rooms', method: 'room_list', params: { filter: 'joined' } });
		const challenge = await begun.next();
		expect(challenge.id).toBe('begin');
		expect(challenge.result.challenge_id).toBeTruthy();
		const denied = await begun.next();
		expect(denied.id).toBe('rooms');
		expect(denied.error.code).toBe(-32001);
	} finally { begun.close(); }
});

it('sends the notifications a request causes on its connection before its result', async () => {
	// A leave and a join count as posts: six changes, past the guests' five a minute.
	const limit = await guestPostsPerMinute(20);
	const alice = await connect();
	try {
		const you = await authenticate(alice);
		const post = await exchange(alice, 'post', 'message', { body: { text: 'ordered' } });
		expect(post.skipped.map((frame) => frame.method)).toEqual(['message']);
		expect(post.skipped[0].params.message_id).toBe(post.frame.result.message_id);
		const react = await exchange(alice, 'react', 'reactions', { message_id: post.frame.result.message_id, emojis: ['👍'] });
		expect(react.skipped).toEqual([{ method: 'reactions', params: expect.objectContaining({ message_id: post.frame.result.message_id, reactions: [{ from: you, emojis: ['👍'] }] }) }]);
		expect(react.frame.result).toEqual({});
		const thread = await exchange(alice, 'thread', 'room_set', { parent_room_id: 'general', title: 'Ordered' });
		expect(thread.skipped.map((frame) => frame.method)).toEqual(['room_update']);
		const roomId = thread.frame.result.room_id;
		const posted = await exchange(alice, 'in-thread', 'message', { room_id: roomId, body: { text: 'thread members only' } });
		expect(posted.skipped.map((frame) => frame.params.room_id)).toEqual([roomId]);
		// Leaving the thread would remove it, its last member gone; general stays.
		const leave = await exchange(alice, 'leave', 'room_leave', { room_id: 'general' });
		expect(leave.skipped).toEqual([{ method: 'room_update', params: { left: [{ room_id: 'general' }] } }]);
		const join = await exchange(alice, 'join', 'room_join', { room_id: 'general' });
		expect(join.skipped.map((frame) => Object.keys(frame.params))).toEqual([['joined', 'users']]);
		const help = await exchange(alice, 'help', 'command', { body: { text: '/help' } });
		expect(help.skipped).toEqual([{ method: 'message', params: expect.objectContaining({ from: { user_id: '~private', name: 'System message to you' } }) }]);
	} finally { alice.close(); await guestPostsPerMinute(limit); }
});

it('returns history pages: messages, first_log_id/last_log_id, and empty arrays omitted', async () => {
	const peer = await connect();
	try {
		await authenticate(peer);
		const created = await request(peer, 'thread', 'room_set', { parent_room_id: 'general', title: 'Shape' });
		const roomId = created.result.room_id;
		const only = (await request(peer, 'room-only', 'history', { room_id: roomId })).result;
		// Only a room record: no messages, reactions, or membership arrays.
		expect(Object.keys(only).sort()).toEqual(['first_log_id', 'history_log_id', 'last_log_id', 'latest_log_id', 'more', 'rooms']);
		expect([only.first_log_id, only.last_log_id]).toEqual([roomId, roomId]);
		const posted = await exchange(peer, 'post', 'message', { room_id: roomId, body: { text: 'shaped' } });
		const page = (await request(peer, 'after', 'history', { room_id: roomId, after: posted.frame.result.message_id })).result;
		expect(Object.keys(page).sort()).toEqual(['first_log_id', 'history_log_id', 'last_log_id', 'latest_log_id', 'messages', 'more']);
		expect(page.messages).toEqual([posted.skipped[0].params]);
		expect(page.users).toBeUndefined();
		// An empty slice: `more: false` and neither bound.
		const empty = (await request(peer, 'empty', 'history', { room_id: roomId, after: String(BigInt(page.last_log_id) + 1n) })).result;
		expect(empty).toEqual({ more: false, latest_log_id: page.latest_log_id, history_log_id: roomId });
	} finally { peer.close(); }
});

it('runs requests behind a failed auth with the authentication the connection already had (§3.2)', async () => {
	const peer = await connect();
	try {
		const guest = await authenticate(peer);
		// Pipelined: a failed token sign-in, then a post, which runs as the guest.
		peer.send({ id: 'bad', method: 'auth', params: { scheme: 'token', token: 'not-a-session' } });
		peer.send({ id: 'post', method: 'message', params: { body: { text: 'still a guest' } } });
		expect((await reply(peer, 'bad')).error.code).toBe(-32001);
		const posted = await until(peer, (frame) => frame.id === 'post');
		expect(posted.frame.result.message_id).toBeDefined();
		expect(posted.skipped.find((frame) => frame.method === 'message')?.params).toMatchObject({ from: { user_id: guest.user_id }, body: { text: 'still a guest' } });
	} finally { peer.close(); }
});
