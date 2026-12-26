import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { connect as open, exchange, request, type Frame, type Peer } from './helpers/socket';

// `/room` end to end (admins): `limit` shows and sets a room's history
// limit, and `clear` previews, then with the room's ID typed clears its
// history, the room staying.

const stub = () => env.DEMO.getByName('public-demo-v1');
const ADMIN_TOKEN = 'admin-token-0123456789abcdef';
let nextIp = 1;

async function setAdminToken(value: string | undefined): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { adminToken?: string } };
		server.config = { ...server.config, adminToken: value };
	});
}

beforeEach(() => setAdminToken(ADMIN_TOKEN));
afterEach(() => setAdminToken(undefined));

async function signedInAdmin(): Promise<Peer> {
	const peer = await open({ ip: `198.51.100.${100 + nextIp++}`, origin: null });
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
	return peer;
}

/** Runs a command in `general`; its reply, the `~private` notice before it, and every frame before it. */
async function command(peer: Peer, id: string, text: string): Promise<{ frame: Frame; notice?: string; skipped: Frame[] }> {
	const { frame, skipped } = await exchange(peer, id, 'command', { room_id: 'general', body: { text } });
	const notice = skipped.find((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private');
	return { frame, notice: notice?.params.body.text as string | undefined, skipped };
}

it('shows, sets and turns off a room history limit', async () => {
	const admin = await signedInAdmin();
	try {
		const none = await command(admin, 'show', '/room limit');
		expect(none.frame.result).toEqual({});
		expect(none.notice).toContain('keeps its history like every other room');
		const set = await command(admin, 'set', '/room limit 1000');
		expect(set.frame.result).toEqual({});
		expect(set.notice).toMatch(/^From \d{4}-\d\d-\d\d \d\d:\d\d UTC, this room and its threads keep about their newest 1000 records/);
		expect((await command(admin, 'show-set', '/room limit')).notice).toContain('`/room limit off` undoes it');
		expect((await command(admin, 'bad', '/room limit lots')).frame.error).toMatchObject({ code: -32602, message: 'Limit must be a whole number of records, or off' });
		expect((await command(admin, 'off', '/room limit off')).notice).toContain('kept like every other room\'s again');
		expect((await command(admin, 'show-off', '/room limit')).notice).toContain('keeps its history like every other room');
	} finally { admin.close(); }
});

it('previews a clear, refuses another room\'s ID, and clears with this room\'s, the room staying', async () => {
	const admin = await signedInAdmin();
	try {
		for (let index = 0; index < 3; index += 1) {
			expect((await request(admin, `post-${index}`, 'message', { room_id: 'general', body: { format: 'plain', text: `to clear ${index}` } })).result).toBeDefined();
		}
		const preview = await command(admin, 'preview', '/room clear');
		expect(preview.frame.result).toEqual({});
		expect(preview.notice).toContain('To clear it, run `/room clear general`.');
		expect((await command(admin, 'wrong', '/room clear elsewhere')).frame.error).toMatchObject({ code: -32602 });
		const cleared = await command(admin, 'clear', '/room clear general');
		expect(cleared.frame.result).toEqual({});
		expect(cleared.notice).toContain('Cleared this room\'s history');
		// Its members are told the room's history now starts past its newest record.
		const update = cleared.skipped.find((frame) => frame.method === 'room_update');
		expect(update?.params.updated[0]).toMatchObject({ room_id: 'general', history_log_id: null });
		const page = (await request(admin, 'page', 'history', { room_id: 'general', limit: 50 })).result;
		expect(page.messages ?? []).toEqual([]);
		expect(page.history_log_id).toBeNull();
	} finally { admin.close(); }
});
