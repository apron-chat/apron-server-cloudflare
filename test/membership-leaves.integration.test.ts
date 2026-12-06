// A user's own rooms in `room_list` `joined`, however quiet (§4.2.1: never
// truncated), with their members, and the operators' record of what caused each logged leave
// (metric `membership_left`), which the membership record leaves out (§4.2.2).
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it } from 'vitest';
import { type Store } from '../src/store';
import { connect, greeting, request, type Peer } from './helpers/socket';

const stub = () => env.DEMO.getByName('public-demo-v1');
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
let nextIp = 1;

type Point = { indexes: string[]; blobs: string[]; doubles: number[] };
type Metered = { runtimeEnv: { METRICS?: unknown } };

afterEach(async () => {
	await runInDurableObject(stub(), (instance) => { delete (instance as unknown as Metered).runtimeEnv.METRICS; });
});

/** A registered user, signed in on a new connection. */
async function signedIn(userId: string, register = true): Promise<Peer> {
	const token = await runInDurableObject(stub(), async (instance) => {
		const runtime = instance as unknown as { store: Store; issueSession(userId: string, origin: string, now: number): Promise<string> };
		if (register) {
			runtime.store.accounts.register({
				userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
				credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
			});
		}
		return runtime.issueSession(userId, 'http://localhost:5173', Date.now());
	});
	const peer = await connect({ ip: `198.51.100.${nextIp++ % 250 + 1}` });
	await greeting(peer);
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
	return peer;
}

const ids = (rooms: Array<{ room_id: string }>) => rooms.map((room) => room.room_id);

it('lists a joined thread in `joined` after the threads a listing names have passed it', async () => {
	const userId = unique('quiet');
	const first = await signedIn(userId);
	const busier: string[] = [];
	try {
		const quiet = (await request(first, 'make', 'room_set', { parent_room_id: 'general', title: 'Quiet' })).result.room_id as string;
		first.close();
		// 200 threads more recently active than it: past the most a listing names (listedThreads).
		await runInDurableObject(stub(), (_instance, state) => {
			const sql = state.storage.sql;
			const row = sql.exec('SELECT * FROM rooms WHERE room_id = ?', quiet).one() as Record<string, unknown>;
			for (let i = 0; i < 200; i += 1) {
				const id = Number(row.latest_log_id) + 1_000_000 + i;
				busier.push(String(id));
				sql.exec(
					'INSERT INTO rooms (room_id, parent_room_id, created_log_id, record_log_id, latest_log_id, fields_json, created_ms, updated_ms, member_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
					String(id), row.parent_room_id, id, row.record_log_id, id, row.fields_json, row.created_ms, row.updated_ms,
				);
			}
		});
		const back = await signedIn(userId, false);
		try {
			const joined = (await request(back, 'mine', 'room_list', { filter: 'joined' })).result.joined;
			expect(ids(joined)).toContain(quiet);
			// Under its parent too, and still not among another user's unjoined listing's top-level rooms.
			const threads = (await request(back, 'threads', 'room_list', { parent_room_id: 'general' })).result;
			expect(ids(threads.joined)).toContain(quiet);
			expect(ids(threads.not_joined)).not.toContain(quiet);
		} finally {
			back.close();
		}
	} finally {
		await runInDurableObject(stub(), (_instance, state) => {
			for (const id of busier) state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', id);
		});
	}
});

it('fills in the members of every room in a listing that holds more than its named rooms', async () => {
	const userId = unique('many');
	const otherId = unique('other');
	const first = await signedIn(userId);
	await signedIn(otherId).then((peer) => peer.close());
	const added: string[] = [];
	try {
		const quiet = (await request(first, 'make', 'room_set', { parent_room_id: 'general', title: 'Quiet' })).result.room_id as string;
		first.close();
		// 200 more quiet threads the user is in, then 200 busier ones another user is in:
		// 400 threads under general, past the rooms a listing names (MAX_USER_ROOMS 351).
		await runInDurableObject(stub(), (_instance, state) => {
			const sql = state.storage.sql;
			const row = sql.exec('SELECT * FROM rooms WHERE room_id = ?', quiet).one() as Record<string, unknown>;
			const add = (id: number, member: string) => {
				added.push(String(id));
				sql.exec(
					'INSERT INTO rooms (room_id, parent_room_id, created_log_id, record_log_id, latest_log_id, fields_json, created_ms, updated_ms, member_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
					String(id), row.parent_room_id, id, row.record_log_id, id, row.fields_json, row.created_ms, row.updated_ms,
				);
				sql.exec('INSERT INTO memberships (room_id, user_id) VALUES (?, ?)', String(id), member);
			};
			const base = Number(row.latest_log_id);
			for (let i = 0; i < 200; i += 1) add(base - 2_000_000 + i, userId);
			for (let i = 0; i < 200; i += 1) add(base + 2_000_000 + i, otherId);
		});
		const back = await signedIn(userId, false);
		try {
			const listed = (await request(back, 'threads', 'room_list', { parent_room_id: 'general', members: true })).result;
			expect(listed.joined).toHaveLength(201);
			expect(listed.not_joined.length).toBeGreaterThanOrEqual(200);
			for (const room of listed.joined) expect(room.members).toContainEqual({ user_id: userId });
			const busier = new Set(added.slice(200));
			const theirs = listed.not_joined.filter((room: { room_id: string }) => busier.has(room.room_id));
			expect(theirs).toHaveLength(200);
			for (const room of theirs) expect(room.members).toEqual([{ user_id: otherId }]);
		} finally {
			back.close();
		}
	} finally {
		await runInDurableObject(stub(), (_instance, state) => {
			for (const id of added) {
				state.storage.sql.exec('DELETE FROM memberships WHERE room_id = ?', id);
				state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', id);
			}
		});
	}
});

it('records what caused each logged leave for operators, and sends it to no client', async () => {
	const points: Point[] = [];
	await runInDurableObject(stub(), (instance) => {
		(instance as unknown as Metered).runtimeEnv.METRICS = { writeDataPoint: (point: Point) => { points.push(point); } };
	});
	const left = () => points.filter((point) => point.indexes[0] === 'membership_left').map((point) => point.blobs);
	const creatorId = unique('creator');
	const memberId = unique('member');
	const creator = await signedIn(creatorId);
	const member = await signedIn(memberId);
	try {
		const thread = (await request(creator, 'make', 'room_set', { parent_room_id: 'general', title: 'Leaves' })).result.room_id as string;
		await request(member, 'join', 'room_join', { room_id: thread });
		const own = await request(member, 'leave', 'room_leave', { room_id: thread });
		expect(own.result).toEqual({});
		const logged = () => left().at(-1)!;
		expect(logged().slice(0, 6)).toEqual(['membership_left', 'self', thread, memberId, '', 'http://localhost:5173']);
		expect(logged()[6]).toMatch(/^\d+$/);

		// The room's creator removes them: the remover is recorded.
		await request(member, 'again', 'room_join', { room_id: thread });
		expect((await request(creator, 'remove', 'room_leave', { room_id: thread, user_id: memberId })).result).toEqual({});
		expect(logged().slice(0, 6)).toEqual(['membership_left', 'removed', thread, memberId, creatorId, 'http://localhost:5173']);

		// Leaving a room not joined logs nothing, so records nothing.
		const before = left().length;
		await request(member, 'none', 'room_leave', { room_id: thread });
		expect(left()).toHaveLength(before);
	} finally {
		creator.close();
		member.close();
	}
});
