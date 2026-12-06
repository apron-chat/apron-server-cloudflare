import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { connect as open, exchange, request, type Peer } from './helpers/socket';

// The owner's side of extension `ext:remote` across the object's restarts:
// a link's resend after an eviction is the request it made already (§1.2;
// recipes/trusted_federation.md: an owner keeps a link's request ids across
// restarts). In a file of its own, since an eviction waits for the work
// earlier suites left running (as test/webhook-restart.integration.test.ts).

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const ADMIN_TOKEN = 'admin-token-0123456789abcdef';
const connect = () => open({ ip: `192.0.2.${nextIp++}`, origin: null });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

async function setAdminToken(value: string | undefined): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { adminToken?: string } };
		server.config = { ...server.config, adminToken: value };
	});
}

beforeEach(() => setAdminToken(ADMIN_TOKEN));
afterEach(() => setAdminToken(undefined));

async function signIn(token: string): Promise<{ peer: Peer; you: Record<string, any> }> {
	const peer = await connect();
	await peer.next();
	const reply = await request(peer, 'auth', 'auth', { scheme: 'token', token });
	expect(reply.result?.you).toBeDefined();
	return { peer, you: reply.result.you };
}

async function notice(peer: Peer, text: string, roomId: string): Promise<string> {
	const { frame, skipped } = await exchange(peer, unique('command'), 'command', { room_id: roomId, body: { text } });
	expect(frame.result).toEqual({});
	return skipped.find((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private')!.params.body.text;
}

/** A new admin's room shared with a link to `server`: the room, and the link's token. */
async function shared(server: string): Promise<{ roomId: string; token: string }> {
	const root = (await signIn(ADMIN_TOKEN)).peer;
	const adminId = unique('op');
	const made = await notice(root, `/invite-token ${adminId}`, 'general');
	await notice(root, `/admin ${adminId}`, 'general');
	root.close();
	const admin = (await signIn(made.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1])).peer;
	// A public room, which has threads.
	const roomId = (await request(admin, unique('room'), 'room_set', { title: unique('Shared') })).result.room_id as string;
	const invite = await notice(admin, `/remote invite ${server}`, roomId);
	admin.close();
	return { roomId, token: invite.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1] };
}

/** The records of these rooms, and whether `userId` is a member of `roomId`, as stored. */
function stored(rooms: string[], userId: string, roomId: string): Promise<{ records: number; member: boolean; rooms: number }> {
	return runInDurableObject(stub(), (_instance, state) => {
		const sql = state.storage.sql;
		const marks = rooms.map(() => '?').join(', ');
		return {
			records: sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM records WHERE room_id IN (${marks})`, ...rooms).one().n,
			member: sql.exec('SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?', roomId, userId).toArray().length > 0,
			rooms: sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM rooms WHERE parent_room_id = ?', roomId).one().n,
		};
	});
}

it('answers a link\'s resend after a restart with the first result, and records nothing new', async () => {
	const server = 'ws://127.0.0.1:8099/ws';
	const { roomId, token } = await shared(server);
	const remoteId = unique('carol');
	const shadowId = `${remoteId}@127.0.0.1:8099`;
	const as = { ext: { remote: { user_id: remoteId } } };
	// Each act-as request the link makes, by its id, and what it answered.
	const sent: Array<{ id: string; method: string; params: Record<string, unknown>; result?: Record<string, unknown> }> = [];
	let link = (await signIn(token)).peer;
	const send = async (id: string, method: string, params: Record<string, unknown>) => {
		const reply = await request(link, id, method, { ...params, ...as });
		expect(reply.error).toBeUndefined();
		sent.push({ id, method, params, result: reply.result });
		return reply.result;
	};
	let threadId: string;
	try {
		const messageId = (await send('post', 'message', { room_id: roomId, body: { text: 'one' } })).message_id as string;
		await send('save', 'message', { room_id: roomId, message_id: messageId, body: { text: 'two' } });
		await send('react', 'reactions', { message_id: messageId, emojis: ['👍'] });
		threadId = (await send('thread', 'room_set', { parent_room_id: roomId, title: 'Plans' })).room_id as string;
		const other = (await send('post-2', 'message', { room_id: roomId, body: { text: 'gone soon' } })).message_id as string;
		await send('delete', 'message', { room_id: roomId, message_id: other, deleted: true });
		// The remote user leaves, comes back, and leaves again.
		await send('leave', 'room_leave', { room_id: roomId });
		await send('join', 'room_join', { room_id: roomId });
		await send('leave-2', 'room_leave', { room_id: roomId });
	} finally { link.close(); }
	const before = await stored([roomId, threadId], shadowId, roomId);
	expect(before).toMatchObject({ member: false, rooms: 1 });

	await evictDurableObject(stub());
	link = (await signIn(token)).peer;
	try {
		// Each resend, oldest first: the same result, and nothing recorded (no post, no thread, no join).
		for (const { id, method, params, result } of sent) {
			const reply = await request(link, id, method, { ...params, ...as });
			expect({ id, reply: reply.result ?? reply.error }).toEqual({ id, reply: result });
		}
		expect(await stored([roomId, threadId], shadowId, roomId)).toEqual(before);
		// The same id for another operation is refused, as for anyone (§1.2).
		const reused = await request(link, 'join', 'room_join', { room_id: threadId, ...as });
		expect(reused.error?.code).toBe(-32602);
		// A new request still runs.
		expect((await request(link, 'join-2', 'room_join', { room_id: roomId, ...as })).result).toEqual({});
		expect((await stored([roomId], shadowId, roomId)).member).toBe(true);
	} finally { link.close(); }
});
