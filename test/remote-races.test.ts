import { expect, it, vi } from 'vitest';
import type { Store } from '../src/store';
import { StoreError } from '../src/store';
import { wakeKey } from '../src/remote/address';
import { LinkConnection } from '../src/remote/link-connection';
import { importWebhookSigningKey, signWebhook } from '../src/webhook';
import { addUser, eventually, FakeOwner, inviteTo, mirrorOps, OWNER, SELF, snapshotOf, withMirror, type Frame, type Mirror, type Started } from './helpers/mirror';
import { cleanName } from '../src/content/user';

// What a mirror (src/remote/federation.ts) has under way at once, and what
// stops it halfway: /remote's commands, the owner's records on its
// connection, its users' writes, the owner's webhook calls, a connection
// that drops, and an eviction, each let in at an `await` of another.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A promise, and what settles it. */
function gate(): { opened: Promise<void>; open: () => void } {
	let open!: () => void;
	return { opened: new Promise((resolve) => { open = resolve; }), open: () => open() };
}
/** An owner's refusal for now, as past a limit. */
const LATER = { code: -32002, message: 'Too many requests', data: { retry_after: 5 } };
const rooms = (store: Store) => store.remote!.mirror().rooms;
const server = (store: Store) => store.remote!.mirror().servers[OWNER];
const copy = (store: Store, original: string) => store.remote!.copyOf(OWNER, original)?.messageId;
/** The texts of the copies of `originals`, in their order: `deleted` for a tombstone, undefined for none. */
const texts = (store: Store, state: DurableObjectState, ...originals: string[]) => originals.map((original) => {
	const id = copy(store, original);
	const snapshot = id === undefined ? undefined : snapshotOf(state, id);
	return snapshot?.deleted ? 'deleted' : snapshot?.body?.text;
});
/** How many snapshots of the copies of `original` were logged. */
const saves = (store: Store, state: DurableObjectState, original: string) =>
	state.storage.sql.exec<{ record_json: string }>('SELECT record_json FROM records').toArray().filter((row) => JSON.parse(row.record_json).message_id === copy(store, original)).length;
/** Whether every mirror room has all that its owner's has (MirrorFilling). */
const filled = (store: Store) => rooms(store).length > 0 && rooms(store).every((room) => !room.filling);
/** As the waits of all that failed and is tried again pass. */
const waited = (store: Store) => {
	const state = store.remote!.mirror();
	for (const { filling, members } of state.rooms) for (const item of [filling, ...Object.values(members ?? {})]) if (item) delete item.after;
	for (const { memberships } of Object.values(state.servers)) for (const item of memberships ?? []) delete item.after;
	store.remote!.setMirror(state);
};
/** Whether a request is a connection's list of the link's rooms (checkRooms), which has their members too. */
const roomCheck = (frame: Frame) => frame.method === 'room_list' && String(frame.id).startsWith('mirror-joined:');
/** Whether a request is a list of rooms with their members other than that: one that fills a room in, or compares its members. */
const membersList = (frame: Frame) => frame.method === 'room_list' && !!frame.params.members && !roomCheck(frame);
const membersOf = (store: Store, roomId: string) => (store.rooms.members([roomId], 50).get(roomId) ?? []).map((member) => member.user_id).sort();
/** Runs `/remote connect` for the room as `client`. */
const connect = (started: Started, client: ReturnType<typeof addUser>, roomId = 'ops') =>
	started.mirror.connect({}, client, { id: `connect-${roomId}`, method: 'command', params: {} } as never, inviteTo(roomId));
/** A local user's request in a mirror room: `sent`, or how it was refused. */
const write = (mirror: Mirror, client: ReturnType<typeof addUser>, method: string, params: Frame) =>
	mirror.forward({}, client, { id: crypto.randomUUID(), method, params } as never, () => false).then(() => 'sent', (error: { name: string }) => error.name);

it('two /remote connects of one room at once make one mirror room, and one long after it stopped reads nothing from between', async () => {
	await withMirror('connect-twice', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		const results = await Promise.allSettled([connect(started, boss), connect(started, boss)]);
		expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
		expect(rooms(store)).toHaveLength(1);
		await mirror.unshare({}, boss, { id: 'unshare', method: 'command', params: {} } as never, rooms(store)[0].room_id);
		owner.close();
		await sleep(5);
		for (let n = 0; n < 5; n += 1) owner.post('ops', `between-${n}`, 'unread');
		const from = owner.head;
		owner.requests.length = 0;
		await connect(started, boss);
		expect(owner.sent('history').filter((params) => Number(params.after) <= from)).toEqual([]);
		expect(rooms(store).map((room) => room.unshared)).toEqual([true, undefined]);
	});
});

it('a room connected while the mirror reads its owner live misses nothing of the room and its threads', async () => {
	await withMirror('connect-live', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		owner.room('dev', { title: 'Dev', members: ['carol', 'dave'] });
		owner.room('t1', { parent_room_id: 'dev', title: 'Plans', members: ['carol', 'dave'] });
		owner.post('t1', 'old', 'from before the connect');
		owner.post('dev', 'older', 'also');
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		// As each listing of the connect is on its way, the owner goes on: what it logs reaches the live connection first.
		let n = 0;
		owner.before = (frame) => {
			if (frame.method !== 'room_list') return undefined;
			n += 1;
			owner.post('dev', `dev-${n}`, 'in the room');
			owner.post('t1', `t1-${n}`, 'in its thread');
			if (n === 1) owner.member('t1', 'dave', false);
			owner.post('ops', `ops-${n}`, 'elsewhere');
			return sleep(20);
		};
		await connect(started, boss, 'dev');
		owner.before = () => undefined;
		owner.post('t1', 'last', 'after');
		await eventually('the last record', () => copy(store, 'last'));
		expect(n).toBeGreaterThan(0);
		const wanted = Array.from({ length: n }, (_, i) => [`dev-${i + 1}`, `t1-${i + 1}`, `ops-${i + 1}`]).flat();
		expect(wanted.filter((id) => !copy(store, id))).toEqual([]);
		// Each once, and nothing from before.
		expect(wanted.map((id) => saves(store, state, id))).toEqual(wanted.map(() => 1));
		expect([copy(store, 'old'), copy(store, 'older')]).toEqual([undefined, undefined]);
		const [, dev] = rooms(store);
		expect(membersOf(store, dev.threads.t1)).toEqual(['carol@a.example']);
		expect(membersOf(store, dev.room_id)).toEqual(['boss', 'carol@a.example', 'dave@a.example']);
		expect(store.remote!.threadsOf(dev.room_id)).toEqual([dev.threads.t1]);
	});
});

it('a connection lost during /remote connect leaves no mirror room, or one that says what is missing and gets it', async () => {
	await withMirror('connect-dropped', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store, notices } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		owner.room('t1', { parent_room_id: 'ops', title: 'Plans', members: ['carol'] });
		// The owner goes as it is asked for each thing in turn: whatever was, Boss is not told that all is there.
		const asked: string[] = [];
		for (let drop = 1; !filled(store); drop += 1) {
			let n = 0;
			owner.before = (frame) => { asked[n] = frame.method; return ++n === drop ? 'close' : undefined; };
			const made = rooms(store).length > 0;
			const before = notices.length;
			const error = made ? undefined : await connect(started, boss).then(() => undefined, (reason: { message: string }) => reason.message);
			waited(store);
			if (made) await mirror.ensure(OWNER).then(() => sleep(150), () => undefined);
			else if (error !== undefined) expect(rooms(store)).toEqual([]);
			else if (!rooms(store)[0].threads.t1) expect(notices.slice(before).join()).toMatch(/come once a\.example can be reached/);
			expect(drop).toBeLessThan(20);
		}
		expect(rooms(store)).toHaveLength(1);
		expect(store.rooms.get(rooms(store)[0].threads.t1)?.title).toBe('Plans');
		expect(membersOf(store, rooms(store)[0].threads.t1)).toEqual(['carol@a.example']);
	});
});

it('a mirror room whose /remote connect an eviction cut short gets its members and threads on the next start', async () => {
	let made: () => void = () => undefined;
	await withMirror('connect-evicted', async (started, state) => {
		const owner = new FakeOwner();
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		owner.room('t1', { parent_room_id: 'ops', title: 'Plans', members: ['carol'] });
		// Evicted as the room is made: nothing after it is written.
		made = () => { void started.mutation(() => new Promise(() => undefined)); };
		void connect(started, boss).catch(() => undefined);
		await eventually('the mirror room', () => rooms(started.store).length);
		await sleep(20);
		const { mirror, store } = started.restart();
		owner.post('t1', 'm1', 'meanwhile');
		await mirror.ensure(OWNER);
		await eventually('it to be filled in', () => filled(store));
		const [room] = rooms(store);
		expect(membersOf(store, room.room_id)).toEqual(['boss', 'carol@a.example']);
		expect(membersOf(store, room.threads.t1)).toEqual(['carol@a.example']);
		expect(texts(store, state, 'm1')).toEqual(['meanwhile']);
	}, { roomCreated: () => made() });
});

it('a mirror room being filled in keeps its place when the owner refuses for now, holds up no other room, and undoes nothing read since', async () => {
	await withMirror('filling', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		owner.room('dev', { title: 'Dev', members: ['carol'] });
		owner.room('t1', { parent_room_id: 'dev', title: 'Plans', members: ['carol'] });
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		// Much is logged as the room is listed. The owner gives one page of it, then has had enough of this mirror's reading.
		owner.pageSize = 2;
		owner.before = (frame) => {
			if (membersList(frame)) for (const id of ['d1', 'd2', 'gone', 'edited']) owner.post(id === 'd2' ? 't1' : 'dev', id, id);
			if (frame.method === 'history' && frame.params.after !== undefined) owner.refuses.set('history', LATER);
			return undefined;
		};
		await connect(started, boss, 'dev');
		owner.before = () => undefined;
		const [, dev] = rooms(store);
		expect(dev.filling).toMatchObject({ listed: true, tries: 1 });
		const read = dev.filling!.read;
		expect(texts(store, state, 'd1', 'd2', 'gone')).toEqual(['d1', 'd2', undefined]);
		// The other room goes on, both ways, and has first what moved to it and changed there.
		owner.post('ops', 'gone', 'gone');
		owner.post('ops', 'edited', 'edited');
		const { gone, edited } = { gone: { message_id: 'gone', deleted: true }, edited: { message_id: 'edited', body: { text: 'corrected' } } };
		for (const fields of [gone, edited]) owner.say('ops', fields);
		owner.post('ops', 'moving', 'from the other room');
		await eventually('the other room\'s records', () => copy(store, 'moving'));
		owner.post('t1', 'moving', 'to a thread');
		await mirror.forward({}, boss, { id: 'w1', method: 'message', params: { room_id: 'general', body: { text: 'hi' } } } as never, () => false);
		expect(texts(store, state, 'gone', 'edited', 'moving')).toEqual(['deleted', 'corrected', 'from the other room']);
		// The owner lets it read again: from its place, and in the log's order, though retention here removed the thread meanwhile.
		state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', dev.threads.t1);
		owner.refuses.clear();
		owner.requests.length = 0;
		waited(store);
		await mirror.onAlarm(Date.now());
		await eventually('the rest', () => filled(store));
		expect(owner.sent('history').filter((params) => Number(params.after) <= read)).toEqual([]);
		expect(texts(store, state, 'd1', 'd2', 'gone', 'edited', 'moving')).toEqual(['d1', 'd2', 'deleted', 'corrected', 'to a thread']);
		// Each as the owner has it now, never as it was before.
		expect(['gone', 'edited'].map((id) => saves(store, state, id))).toEqual([2, 2]);
		expect(snapshotOf(state, copy(store, 'moving')!)?.room_id).toBe(rooms(store)[1].threads.t1);
		expect(rooms(store)[1].threads.t1).not.toBe(dev.threads.t1);
		expect(owner.open.size).toBe(1);
	});
});

it('a room whose filling in outlives its connection misses nothing that the next one reads, and makes no thread twice', async () => {
	await withMirror('fill-overlap', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		owner.room('dev', { title: 'Dev', members: ['carol'] });
		for (const id of ['t1', 't2']) owner.room(id, { parent_room_id: 'dev', title: `Thread ${id}`, members: ['carol'] });
		owner.room('lab', { title: 'Lab', members: ['carol'] });
		await mirror.ensure(OWNER);
		/** Holds the server's mutations up, as one that waits for R2 does, from the answer to the first request that `when` holds for. */
		const stalled = (when: (frame: Frame) => boolean) => {
			const [asked, held] = [gate(), gate()];
			owner.before = (frame) => {
				if (!when(frame)) return undefined;
				owner.before = () => undefined;
				void started.mutation(() => held.opened);
				asked.open();
				return undefined;
			};
			return { asked: asked.opened, release: held.open };
		};

		// The threads are made while the next connection waits for its list of rooms.
		const listing = stalled(membersList);
		void connect(started, boss, 'dev').catch(() => undefined);
		await listing.asked;
		await sleep(20);
		owner.close();
		await sleep(5);
		owner.before = (frame) => {
			if (!roomCheck(frame)) return undefined;
			owner.before = () => undefined;
			listing.release();
			return sleep(20);
		};
		await write(mirror, boss, 'message', { room_id: 'general', body: { text: 'hi' } });
		await eventually('dev is filled in', () => rooms(store).length === 2 && filled(store));
		expect(state.storage.sql.exec('SELECT room_id FROM rooms WHERE parent_room_id IS NOT NULL').toArray()).toHaveLength(2);

		// A page is written while the next connection reads what came after it.
		const paging = await new Promise<ReturnType<typeof stalled>>((resolve) => {
			owner.before = (frame) => {
				if (!membersList(frame)) return undefined;
				owner.post('lab', 'lab-1', 'lab 1');
				resolve(stalled((next) => next.method === 'history'));
				return undefined;
			};
			void connect(started, boss, 'lab').catch(() => undefined);
		});
		await paging.asked;
		await sleep(20);
		owner.close();
		await sleep(5);
		owner.post('lab', 'lab-2', 'lab 2');
		const wrote = write(mirror, boss, 'message', { room_id: 'general', body: { text: 'hi' } });
		await eventually('the next catch-up', () => server(store).cursor >= owner.head);
		paging.release();
		await wrote;
		await eventually('lab is filled in', () => filled(store));
		expect(texts(store, state, 'lab-1', 'lab-2')).toEqual(['lab 1', 'lab 2']);
	});
});

it('a room with a thread, whose members the owner never lists, goes on without them', async () => {
	await withMirror('never-listed', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		owner.room('t1', { parent_room_id: 'ops', title: 'T', members: ['carol'] });
		const refused = owner.refuses.get.bind(owner.refuses);
		owner.refuses.get = (method) => (method === 'room_list' && owner.requests.at(-1)!.params.members ? { code: -32603, message: 'internal error' } : refused(method));
		await connect(started, boss);
		owner.post('ops', 'm1', 'hello');
		const asked = () => owner.requests.filter(membersList).length;
		for (let dials = 0; dials < 12 && !filled(store); dials += 1) {
			owner.close();
			await sleep(5);
			const before = asked();
			await mirror.ensure(OWNER);
			waited(store);
			await mirror.onAlarm(Date.now());
			await eventually('a try', () => filled(store) || asked() > before);
			await sleep(5);
		}
		expect(filled(store)).toBe(true);
	});
});

it('threads that come back after retention, or were joined while the mirror was away, hold up only themselves, and are listed once', async () => {
	await withMirror('threads-back', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const bob = addUser(state, 'bob', 'Bob');
		owner.room('late', { parent_room_id: 'ops', title: 'Late', members: ['carol'], joined: false });
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		const threads = ['t1', 't2', 't3', 't4'];
		for (const id of threads) owner.room(id, { parent_room_id: 'ops', title: id, members: ['carol', 'dave'] });
		await eventually('the threads', () => threads.every((id) => rooms(store)[0].threads[id]));
		// Retention removed three here, and the link is let into another as the mirror is away; the owner lists nothing for now.
		for (const id of threads.slice(0, 3)) state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', rooms(store)[0].threads[id]);
		owner.close();
		await sleep(5);
		owner.rooms.get('late')!.joined = true;
		owner.pageSize = 2;
		for (const id of ['late', 't1', 't2']) owner.post(id, `${id}-1`, `back in ${id}`);
		owner.post('ops', 'm1', 'in the room');
		const get = owner.refuses.get.bind(owner.refuses);
		let refused = true;
		owner.refuses.get = (method) => (refused && membersList(owner.requests.at(-1)!) ? LATER : get(method));
		await mirror.ensure(OWNER);
		await eventually('the refusal', () => rooms(store)[0].filling?.tries);
		owner.post('t3', 't3-1', 'back in t3');
		owner.member('t2', 'dave', false);
		owner.say('t1', { message_id: 't1-1', body: { text: 'corrected' } });
		owner.post('t4', 't4-1', 'in one that stayed');
		owner.post('ops', 'm2', 'in the room, live');
		await eventually('the room\'s records', () => copy(store, 'm2'));
		// The room, its other thread and its users' writes go on.
		expect(texts(store, state, 'm1', 't4-1', 't1-1', 't3-1', 'late-1')).toEqual(['in the room', 'in one that stayed', undefined, undefined, undefined]);
		expect(await write(mirror, bob, 'message', { room_id: 'general', body: { text: 'hi' } })).toBe('sent');
		expect(rooms(store)[0].filling!.threads!.sort()).toEqual(['late', 't1', 't2', 't3']);
		// Once it does, one list brings all of them back, with what was said in them.
		refused = false;
		owner.requests.length = 0;
		waited(store);
		await mirror.onAlarm(Date.now());
		await eventually('them', () => filled(store));
		expect(owner.sent('room_list')).toHaveLength(1);
		expect(texts(store, state, 't1-1', 't2-1', 't3-1', 'late-1')).toEqual(['corrected', 'back in t2', 'back in t3', 'back in late']);
		expect(['t1', 't2', 't3', 'late'].map((id) => membersOf(store, rooms(store)[0].threads[id]))).toEqual([['carol@a.example', 'dave@a.example'], ['carol@a.example'], ['carol@a.example', 'dave@a.example'], ['carol@a.example']]);
		expect(['m1', 'm2', 't4-1'].map((id) => saves(store, state, id))).toEqual([1, 1, 1]);
	});
});

it('a thread past this server\'s limit on rooms is not asked for on every connection, and is a day later', async () => {
	await withMirror('thread-limit', async ({ mirror, store }) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		for (const id of ['t1', 't2', 't3']) owner.room(id, { parent_room_id: 'ops', title: id, members: ['carol'] });
		await eventually('two threads', () => Object.keys(rooms(store)[0].threads).length === 2);
		await eventually('t3 left out', () => rooms(store)[0].left_out?.t3);
		/** Reconnects, and expects the mirror's requests on the new connection: waited for, then still those a moment later. */
		const reconnect = async (expected: string) => {
			// Cleared first: the mirror's own redial after the close may dial before ensure does.
			owner.requests.length = 0;
			owner.close();
			await sleep(5);
			await mirror.ensure(OWNER);
			const methods = () => owner.requests.map((frame) => frame.method).join();
			await eventually(expected, () => methods() === expected, 2_000).catch(() => undefined);
			await sleep(100);
			expect(methods()).toBe(expected);
		};
		await reconnect('auth,room_list,history');
		const later = store.remote!.mirror();
		later.rooms[0].left_out!.t3 = Date.now();
		store.remote!.setMirror(later);
		await reconnect('auth,room_list,history,room_list');
		await reconnect('auth,room_list,history');
	}, {}, { maxThreads: 2, maxThreadsPerUser: 2 });
});

it('members that the owner\'s list leaves out, or an eviction cut short, are asked for a room at a time, one that fails holding up no other', async () => {
	await withMirror('members', async (started, state) => {
		const owner = new FakeOwner();
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		const all = ['carol', 'dave', 'erin'];
		const local = all.map((id) => `${id}@a.example`);
		owner.room('ops', { title: 'Ops', members: all });
		for (const id of ['bad', 't1', 't2', 't3']) owner.room(id, { parent_room_id: 'ops', title: id, members: [...all, ...(id === 't2' ? ['boss@demo.test'] : [])] });
		// Evicted once the first member of the third thread is joined: nothing after it is written.
		const change = started.store.rooms.changeMembership.bind(started.store.rooms);
		let cut = false;
		vi.spyOn(started.store.rooms, 'changeMembership').mockImplementation((input) => {
			const result = change(input);
			if (!cut && input.roomId === rooms(started.store)[0]?.threads.t2) {
				cut = true;
				void started.mutation(() => new Promise(() => undefined));
			}
			return result;
		});
		void connect(started, boss).catch(() => undefined);
		await eventually('the eviction', () => cut);
		await sleep(20);
		const { mirror, store } = started.restart();
		// The owner's list is too long now, it fails at one thread each time, and takes a few of these requests at a time.
		owner.brief = true;
		const asked = () => owner.sent('room_list').map((params) => params.room_id).filter((id) => id !== undefined);
		const get = owner.refuses.get.bind(owner.refuses);
		let few = 2;
		owner.refuses.get = (method) => {
			const { room_id: id } = owner.requests.at(-1)!.params;
			if (method !== 'room_list' || id === undefined) return get(method);
			if (id === 'bad') return { code: -32603, message: 'internal error' };
			return --few < 0 ? LATER : undefined;
		};
		owner.requests.length = 0;
		owner.post('bad', 'm1', 'in the one it fails at');
		await mirror.ensure(OWNER);
		await eventually('the records', () => copy(store, 'm1') && filled(store));
		await eventually('the limit', () => few < 0);
		await sleep(20);
		const before = asked();
		expect(before.length).toBe(new Set(before).size);
		few = 100;
		const left = () => Object.keys(rooms(store)[0].members ?? {});
		for (let tries = 1; left().length; tries += 1) {
			waited(store);
			const had = rooms(store)[0].members!.bad.tries;
			await mirror.onAlarm(Date.now());
			await eventually('the rest', () => left().length === 0 || (left().join() === 'bad' && rooms(store)[0].members!.bad.tries !== had));
			expect(tries).toBeLessThan(12);
		}
		const [room] = rooms(store);
		expect([room.room_id, room.threads.t1, room.threads.t2, room.threads.t3].map((id) => membersOf(store, id))).toEqual([['boss', ...local], local, ['boss', ...local], local]);
		// Each that it gave is asked for once.
		expect(asked().filter((id) => id === 't3')).toHaveLength(1);
		// So are those of a room that it gave no list of at all, once the mirror goes on without.
		owner.room('dev', { title: 'Dev', members: all });
		owner.refuses.set('room_list', LATER);
		await connect({ ...started, mirror }, boss, 'dev');
		const kept = store.remote!.mirror();
		Object.assign(kept.rooms[1].filling!, { tries: 9, after: 0 });
		store.remote!.setMirror(kept);
		await mirror.onAlarm(Date.now());
		await eventually('the mirror to give up', () => filled(store));
		await mirror.onAlarm(Date.now());
		await eventually('its members', () => !rooms(store)[1].members);
		expect(membersOf(store, rooms(store)[1].room_id)).toEqual(['boss', ...local]);
	});
});

it('a mirror room stops for the owner\'s list of the link\'s rooms only if it was there when the list was asked for', async () => {
	await withMirror('stop-stale-list', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		// The list goes out before the owner shares `dev`, and arrives after this server mirrors it.
		const list = gate();
		let listed = false;
		owner.before = (frame) => {
			if (frame.method !== 'room_list' || listed) return undefined;
			listed = true;
			return list.opened;
		};
		const dialing = mirror.ensure(OWNER);
		await eventually('the list', () => listed);
		owner.room('dev', { title: 'Dev', members: ['carol'] });
		const connecting = connect(started, boss, 'dev');
		await eventually('the mirror room', () => rooms(store).length === 2);
		list.open();
		await Promise.all([dialing, connecting]);
		expect(rooms(store).map((room) => room.unshared)).toEqual([undefined, undefined]);
		owner.post('dev', 'm1', 'still here');
		await eventually('its records', () => copy(store, 'm1'));

		// The link taken out of a room and put back while the mirror was away: it is in the room, so the mirror room goes on.
		owner.close();
		await sleep(5);
		owner.member('dev', 'link_1', false);
		owner.member('dev', 'link_1', true);
		owner.post('dev', 'm2', 'shared again');
		await mirror.ensure(OWNER);
		expect(rooms(store)[1].unshared).toBeUndefined();
		expect(texts(store, state, 'm2')).toEqual(['shared again']);

		// Left while it was away, it stops, and its threads with it; a thread made as it stops is not made.
		owner.room('t1', { parent_room_id: 'dev', title: 'Plans', members: ['carol'] });
		await eventually('the thread', () => rooms(store)[1].threads.t1);
		owner.close();
		await sleep(5);
		owner.member('dev', 'link_1', false);
		await mirror.ensure(OWNER);
		expect(rooms(store)[1].unshared).toBe(true);
		expect(mirror.mirrorOf(rooms(store)[1].threads.t1)?.stopped).toBe(true);

		// Connected again, it is a new mirror room, which a leave from before, held back as the mirror reads, does not stop.
		owner.close();
		await sleep(5);
		const reading = gate();
		owner.member('dev', 'link_1', true);
		await connect(started, boss, 'dev');
		owner.close();
		await sleep(5);
		owner.before = (frame) => {
			if (frame.method === 'auth' && owner.rooms.get('dev')!.joined && !rooms(store)[2].unshared) owner.member('dev', 'link_1', false);
			return frame.method === 'history' && frame.params.after !== undefined ? reading.opened : undefined;
		};
		const catching = mirror.ensure(OWNER);
		await eventually('the stop', () => rooms(store)[2].unshared);
		owner.member('dev', 'link_1', true);
		const again = connect(started, boss, 'dev');
		await eventually('the new mirror room', () => rooms(store).length === 4);
		reading.open();
		await Promise.all([catching, again]);
		owner.post('dev', 'm3', 'and again');
		await eventually('its records', () => copy(store, 'm3'));
		expect(rooms(store).map((room) => !!room.unshared)).toEqual([false, true, true, false]);
	});
});

it('a mirror room that stopped keeps its copies as they were when their originals change', async () => {
	await withMirror('stopped-copies', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.post('ops', 'm1', 'public');
		await eventually('the copy', () => copy(store, 'm1'));
		// The owner makes the room private, which stops its public mirror room, though the link is in it still.
		owner.room('ops', { private: true });
		await eventually('the stop', () => rooms(store)[0].unshared);
		owner.post('ops', 'm1', 'edited in private');
		owner.post('ops', 'm2', 'said in private', { user_id: 'dave', name: 'Dave' });
		await eventually('the edit', () => server(store).cursor === owner.head);
		expect(texts(store, state, 'm1', 'm2')).toEqual(['public', undefined]);
		// Nor is there an account here for who writes there.
		expect(store.accounts.exists('dave@a.example')).toBe(false);
	});
});

it('an owner\'s refusal of a write stops a mirror room only when it is surely about that room', async () => {
	await withMirror('stop-refused', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		const bob = addUser(state, 'bob', 'Bob');
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.post('ops', 'm1', 'in the wrong room');
		await mirror.forward({}, bob, { id: 'w1', method: 'message', params: { room_id: 'general', body: { text: 'mine' } } } as never, () => false);
		const mine = state.storage.sql.exec<{ message_id: string }>("SELECT message_id FROM remote_copies WHERE original_id LIKE 'sent-%'").one().message_id;
		// Both were moved to a room the link is not in, and this mirror has yet to hear of it.
		const refused = { code: -32001, message: 'This link is not in that room', data: { ext: { remote: 'not_joined' } } };
		for (const method of ['message', 'reactions']) owner.refuses.set(method, refused);
		const m1 = copy(store, 'm1')!;
		expect(await write(mirror, bob, 'reactions', { message_id: m1, emojis: ['👀'] })).toBe('denied');
		expect(await write(mirror, bob, 'message', { room_id: 'general', message_id: mine, body: { text: 'edited' } })).toBe('denied');
		expect(await write(mirror, bob, 'message', { room_id: 'general', message_id: mine, deleted: true })).toBe('denied');
		expect(rooms(store)[0].unshared).toBeUndefined();
		// Once it has, the copy takes no reaction, and the owner is not asked.
		owner.say('ops', { message_id: 'm1', deleted: true });
		await eventually('the delete', () => texts(store, state, 'm1')[0] === 'deleted');
		owner.requests.length = 0;
		expect(await write(mirror, bob, 'reactions', { message_id: m1, emojis: ['👀'] })).toBe('denied');
		expect(owner.sent('reactions')).toEqual([]);
		// A new message is about the room it is in.
		expect(await write(mirror, bob, 'message', { room_id: 'general', body: { text: 'anyone?' } })).toBe('denied');
		expect(rooms(store)[0].unshared).toBe(true);
	});
});

it('a mirror room whose owner refused this server\'s sign-in denies its users\' writes, and dials the owner no more', async () => {
	await withMirror('sign-in-refused', async ({ mirror, store, mutation }, state) => {
		const owner = new FakeOwner();
		const bob = addUser(state, 'bob', 'Bob');
		mirrorOps(store, owner.head);
		owner.refuses.set('auth', { code: -32001, message: 'Token is not valid' });
		await expect(mirror.ensure(OWNER)).rejects.toThrow();
		await mutation(async () => undefined);
		expect(server(store)).toMatchObject({ token: '', refused: expect.any(Number) });
		owner.requests.length = 0;
		// Not `retry_after`, which a client would send again and again: the room no longer mirrors the owner.
		const refusal = (method: string, params: Frame) => mirror.forward({}, bob, { id: crypto.randomUUID(), method, params } as never, () => false).then(() => undefined, (error: unknown) => error);
		const denied = { name: 'denied', message: 'This room no longer mirrors a.example, and takes no more writes' };
		expect(await refusal('message', { room_id: 'general', body: { text: 'anyone?' } })).toEqual(denied);
		expect(await refusal('room_set', { parent_room_id: 'general', title: 'Plans' })).toEqual(denied);
		expect(owner.requests).toEqual([]);
	});
});

it('/remote revoke ends a connection that is being made, and undoes nothing else', async () => {
	await withMirror('revoke-dialing', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		const revoke = () => mirror.revoke({}, { id: 'revoke', method: 'command', params: {} } as never, 'general', OWNER);
		const auth = gate();
		owner.before = (frame) => (frame.method === 'auth' ? auth.opened : undefined);
		const dialing = mirror.ensure(OWNER);
		dialing.catch(() => undefined);
		await eventually('the sign-in', () => owner.requests.length);
		await revoke();
		auth.open();
		await expect(dialing).rejects.toThrow();
		await eventually('the close', () => owner.open.size === 0);
		owner.post('ops', 'm1', 'after the revoke');
		await sleep(20);
		expect(copy(store, 'm1')).toBeUndefined();
	});
	// What the mirror wrote while the owner's link was signed out here stays: a thread made then has one mirror thread.
	const signOut = gate();
	await withMirror('revoke-linked', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		store.remote!.createLink({ server: OWNER, name: cleanName('Link'), roomId: 'general', now: Date.now(), ipKey: 'ip' });
		await mirror.ensure(OWNER);
		const revoking = mirror.revoke({}, { id: 'revoke', method: 'command', params: {} } as never, 'general', OWNER);
		owner.room('t1', { parent_room_id: 'ops', title: 'Plans' });
		await eventually('the mirror thread', () => rooms(store)[0].threads.t1);
		signOut.open();
		await revoking;
		expect(server(store).token).toBe('');
		expect(rooms(store)[0].threads.t1).toBeDefined();
	}, { forgetLinkTokens: () => signOut.opened });
});

it('each request of a user carries their name as it is now, and a rename goes at once to the owners of their mirror rooms, the latest winning', async () => {
	await withMirror('names', async ({ mirror, store, replies }, state) => {
		const owner = new FakeOwner();
		addUser(state, 'bob', 'Bob');
		mirrorOps(store, owner.head);
		const rename = (name: string) => {
			state.storage.sql.exec('UPDATE identities SET name = ? WHERE user_id = ?', name, 'bob');
			mirror.onProfile('bob');
		};
		const say = (id: string) => mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id, method: 'message', params: { room_id: 'general', body: { text: id } } } as never, () => false);
		// Not in a mirror room of the owner: a rename sends it nothing.
		rename('Bob');
		await sleep(20);
		expect(owner.requests).toEqual([]);
		// His write carries his name; nothing goes before it, and an owner that would refuse a `me` holds up nothing.
		owner.refuses.set('me', LATER);
		await say('p1');
		expect(replies).toHaveLength(1);
		expect(owner.sent('message').map((params) => params.ext.remote)).toEqual([{ user_id: 'bob', name: 'Bob' }]);
		expect(owner.sent('me')).toEqual([]);
		owner.refuses.clear();
		const { membership } = store.rooms.changeMembership({ userId: 'bob', roomId: 'general', join: true, ipKey: 'ip', system: true });
		mirror.onRecord({ method: 'membership', params: membership!.params as Record<string, unknown> });
		await eventually('his join', () => owner.sent('room_join').length === 1);
		expect(owner.sent('room_join')[0].ext.remote).toEqual({ user_id: 'bob', name: 'Bob' });
		// A rename goes by itself, as a `me` with the name in ext.remote; renames on their way give way to the latest.
		rename('Bobby');
		await eventually('his new name there', () => owner.names.get('bob') === 'Bobby' && !server(store).memberships);
		const held = gate();
		owner.before = (frame) => (frame.method === 'me' ? held.opened : undefined);
		rename('Robert');
		await eventually('the rename on its way', () => owner.sent('me').length === 2);
		rename('Rob');
		held.open();
		await eventually('the latest there', () => owner.names.get('bob') === 'Rob' && !server(store).memberships);
		expect(owner.sent('me').every((params) => params.name === undefined)).toBe(true);
		// And his next write carries it too, to an owner that forgot him as well: nothing is kept of what was sent.
		owner.names.clear();
		await say('p2');
		expect(owner.sent('message').at(-1)!.ext.remote).toEqual({ user_id: 'bob', name: 'Rob' });
		expect(owner.names.get('bob')).toBe('Rob');
		expect([...(await state.storage.list({ prefix: 'remote-own:' })).values()].every((own: any) => own.name === undefined && own.sent === undefined)).toBe(true);
	});
});

it('a copy hidden, or a remote user removed, as the owner\'s record of them waits to be written stays so', async () => {
	await withMirror('hide-race', async (started, state) => {
		const { mirror, store, mutation } = started;
		const owner = new FakeOwner();
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.post('ops', 'm1', 'rude');
		await eventually('the copy', () => copy(store, 'm1'));
		// Carol's edit comes with a new name, which is written first; the admin's delete goes in between.
		const running = gate();
		const blocked = mutation(() => running.opened);
		owner.post('ops', 'm1', 'ruder', { user_id: 'carol', name: 'Caroline' });
		await sleep(20);
		const params = { room_id: 'general', message_id: copy(store, 'm1')!, deleted: true };
		await mirror.forward({}, boss, { id: 'hide', method: 'message', params } as never, () => true);
		const hiding = mutation(async () => {
			store.messages.mutate({ userId: 'boss', tier: 'registered', ipKey: 'ip', requestId: 'hide', method: 'message', now: Date.now(), identity: { user_id: 'boss' }, params });
		});
		running.open();
		await Promise.all([blocked, hiding]);
		await eventually('the edit', () => server(store).cursor === owner.head);
		expect(texts(store, state, 'm1')).toEqual(['deleted']);

		// The admin's removal of a remote user is on its way when the owner's record of their return comes.
		owner.member('ops', 'dave', true);
		owner.member('ops', 'dave', false);
		await eventually('the leave', () => server(store).cursor === owner.head);
		const again = gate();
		const removing = mutation(async () => {
			await again.opened;
			const change = { roomId: 'general', userId: 'dave@a.example', ipKey: 'ip', now: Date.now() };
			store.rooms.changeMembership({ ...change, join: true, system: true });
			store.rooms.changeMembership({ ...change, join: false, actorId: 'boss' });
		});
		owner.member('ops', 'dave', true);
		await sleep(20);
		again.open();
		await removing;
		await eventually('the join', () => server(store).cursor === owner.head);
		expect(membersOf(store, 'general')).not.toContain('dave@a.example');
	});
});

it('a catch-up that the owner cuts off is read again from where it stopped, whatever came live meanwhile', async () => {
	await withMirror('catch-up-cut', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		owner.pageSize = 2;
		const wanted = Array.from({ length: 6 }, (_, i) => `m${i + 1}`);
		for (const id of wanted) owner.post('ops', id, id);
		// The second page fails, on a connection that stays: refused, as past a limit. A record comes live before.
		let pages = 0;
		owner.before = (frame) => {
			if (frame.method !== 'history' || ++pages !== 2) return undefined;
			owner.post('ops', 'live', 'live');
			return 'close';
		};
		await expect(mirror.ensure(OWNER)).rejects.toThrow();
		await sleep(20);
		await mirror.ensure(OWNER);
		expect(texts(store, state, ...wanted, 'live')).toEqual([...wanted, 'live']);
		expect([...wanted, 'live'].map((id) => saves(store, state, id))).toEqual([...wanted, 'live'].map(() => 1));
	});
	await withMirror('catch-up-refused', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		owner.post('ops', 'm1', 'm1');
		// The owner refuses the page, such as past a limit, on a connection that stays: the mirror is not connected, so it reads again.
		owner.refuses.set('history', LATER);
		await expect(mirror.ensure(OWNER)).rejects.toThrow(/Too many requests/);
		await eventually('the close', () => owner.open.size === 0);
		owner.refuses.clear();
		await mirror.ensure(OWNER);
		expect(texts(store, state, 'm1')).toEqual(['m1']);
	});
});

it('records that come as the held ones of a catch-up are written wait their turn', async () => {
	await withMirror('drain-order', async ({ mirror, store, mutation }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		const writing = gate();
		owner.before = (frame) => {
			if (frame.method !== 'history') return undefined;
			for (const id of ['h1', 'h2', 'h3']) owner.post('ops', id, id);
			void mutation(() => writing.opened);
			return sleep(10);
		};
		const dialing = mirror.ensure(OWNER);
		await eventually('the history', () => owner.sent('history').length);
		await sleep(40);
		owner.post('ops', 'live', 'live');
		await sleep(10);
		writing.open();
		await dialing;
		await eventually('the live one', () => copy(store, 'live'));
		expect(texts(store, state, 'h1', 'h2', 'h3', 'live')).toEqual(['h1', 'h2', 'h3', 'live']);
		const order = ['h1', 'h2', 'h3', 'live'].map((id) => Number(copy(store, id)));
		expect(order).toEqual([...order].sort((a, b) => a - b));
	});
});

it('a record waits for a store that can write nothing for now, and one this server refuses holds up nothing', async () => {
	await withMirror('store-busy', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		const mutate = store.messages.mutate.bind(store.messages);
		const failing = vi.spyOn(store.messages, 'mutate').mockImplementation((input) => {
			const text = (input.params.body as { text?: string } | undefined)?.text;
			if (text === 'busy') throw new StoreError('retry_after', 'Server capacity reached', { data: { reason: 'daily_budget' } });
			if (text === 'refused') throw new StoreError('too_large', 'Too large');
			return mutate(input);
		});
		// A user it has no room for, as its storage is nearly full, may never fit: the rest goes on, what makes room too.
		owner.post('ops', 'm0', 'too long kept');
		const ensureUser = store.remote!.ensureUser.bind(store.remote!);
		const full = vi.spyOn(store.remote!, 'ensureUser').mockImplementation((input) => {
			if (input.remoteId === 'dave') throw new StoreError('retry_after', 'Server capacity reached');
			return ensureUser(input);
		});
		owner.post('ops', 'new', 'hello', { user_id: 'dave', name: 'Dave' });
		owner.say('ops', { message_id: 'm0', deleted: true });
		await eventually('the delete', () => texts(store, state, 'm0')[0] === 'deleted');
		expect(copy(store, 'new')).toBeUndefined();
		full.mockRestore();
		// So does a name: a bot's must say it is one.
		owner.post('ops', 'b1', 'hi', { user_id: 'helper', name: 'Helper bot' });
		await eventually('the bot', () => copy(store, 'b1'));
		state.storage.sql.exec('UPDATE identities SET roles_json = ? WHERE user_id = ?', '["bot"]', 'helper@a.example');
		for (const socket of owner.open) socket.send(JSON.stringify({ method: 'user', params: { new: { user_id: 'helper', name: 'Helper' } } }));
		owner.post('ops', 'b2', 'renamed', { user_id: 'helper', name: 'Helper' });
		await eventually('its next message', () => copy(store, 'b2'));
		expect(owner.sent('auth')).toHaveLength(1);

		owner.post('ops', 'm1', 'refused');
		owner.post('ops', 'm2', 'busy');
		owner.post('ops', 'm3', 'fine');
		await eventually('the mirror to stop there', () => owner.open.size === 0);
		expect(texts(store, state, 'm1', 'm2', 'm3')).toEqual([undefined, undefined, undefined]);
		failing.mockRestore();
		await mirror.ensure(OWNER);
		expect(texts(store, state, 'm1', 'm2', 'm3')).toEqual([undefined, 'busy', 'fine']);
	});
});

it('a page read again after an eviction logs nothing twice, and spends no write that is still on its way', async () => {
	await withMirror('page-again', async (started, state) => {
		const owner = new FakeOwner();
		mirrorOps(started.store, owner.head);
		for (const id of ['m1', 'm2', 'm3']) owner.post('ops', id, id);
		const from = server(started.store).cursor;
		await started.mirror.ensure(OWNER);
		// Evicted after the page's last record, before its place was kept.
		const evicted = async () => {
			owner.close();
			await sleep(5);
			const again = started.restart();
			const stored = again.store.remote!.mirror();
			stored.servers[OWNER].cursor = from;
			again.store.remote!.setMirror(stored);
			return again;
		};
		// The first start of a version that keeps how new each copy is, over copies from before.
		for (const column of ['seen', 'reactions_seen']) state.storage.sql.exec(`ALTER TABLE remote_copies DROP COLUMN ${column}`);
		let again = await evicted();
		await again.mirror.ensure(OWNER);
		expect(texts(again.store, state, 'm1', 'm2', 'm3')).toEqual(['m1', 'm2', 'm3']);
		expect(['m1', 'm2', 'm3'].map((id) => saves(again.store, state, id))).toEqual([1, 1, 1]);

		// Of two edits of Bob's, the owner has logged one.
		addUser(state, 'bob', 'Bob');
		const say = (id: string, params: Frame) => again.mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id, method: 'message', params: { room_id: 'general', ...params } } as never, () => false);
		await say('p1', { body: { text: 'one' } });
		const original = owner.log.at(-1)!.record.message_id;
		await say('p2', { message_id: copy(again.store, original), body: { text: 'two' } });
		(again.mirror as any).noteSent(OWNER, { id: 'p3', user_id: 'bob', method: 'message', message_id: original, at: Date.now() });
		again = await evicted();
		await again.mirror.ensure(OWNER);
		owner.post('ops', original, 'three', owner.log.at(-1)!.record.from);
		await eventually('the other edit', () => texts(again.store, state, original)[0] === 'three');
		expect(saves(again.store, state, original)).toBe(3);
	});
});

it('an owner\'s call that a connected mirror leaves to its connection is made good if the connection ends first', async () => {
	const key = await importWebhookSigningKey('whsk_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=');
	await withMirror('call-ignored', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		owner.server = { push: { webhook: { signature_keys: [key.publicText] } } };
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		const call = async (logId: number, headers: Record<string, string> = {}, id = server(store).endpoint_id!) => {
			const body = JSON.stringify({ method: 'webhook', params: { latest_log_id: String(logId) } });
			const at = Math.floor(Date.now() / 1_000);
			return mirror.wake(await wakeKey(OWNER), new Headers({ 'webhook-id': 'msg_1', 'webhook-timestamp': String(at), 'webhook-signature': await signWebhook([key], id, 'msg_1', at, body), ...headers }), body);
		};
		// The record is logged, and its call comes, as the mirror closes to sleep: the record itself never does.
		const frames = owner.open;
		const sockets = [...frames];
		frames.clear();
		owner.post('ops', 'm1', 'just before it slept');
		expect((await call(owner.head)).status).toBe(204);
		expect(copy(store, 'm1')).toBeUndefined();
		for (const socket of sockets) frames.add(socket);
		await eventually('the mirror to read it all the same', () => copy(store, 'm1'));
		expect(texts(store, state, 'm1')).toEqual(['just before it slept']);

		// The owner checks a webhook registered anew before the registration's result is here: the check waits for it.
		owner.close();
		await sleep(5);
		const registering = gate();
		let asked = '';
		owner.before = (frame) => {
			if (frame.method !== 'push_register') return undefined;
			asked = `wh_${frame.id}`;
			return registering.opened;
		};
		const dialing = mirror.ensure(OWNER);
		await eventually('the registration', () => asked);
		const checking = call(owner.head, { 'webhook-challenge': 'Y2hhbGxlbmdl' }, asked);
		await sleep(20);
		registering.open();
		expect((await checking).status).toBe(200);
		await dialing;
	}, { lingerMs: 100 });
});

it('a mirror without a webhook stays connected, dials again when the owner closes, and not once it mirrors nothing there', async () => {
	await withMirror('stay', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		await sleep(60);
		expect(owner.open.size).toBe(1);
		owner.close();
		owner.post('ops', 'm1', 'while it was closed');
		await eventually('the next connection', () => copy(store, 'm1'));
		await mirror.unshare({}, boss, { id: 'unshare', method: 'command', params: {} } as never, 'general');
		expect(owner.sent('room_leave')).toEqual([{ room_id: 'ops' }]);
		await eventually('the close', () => owner.open.size === 0);
		await sleep(60);
		expect(owner.open.size).toBe(0);
	}, { lingerMs: 20 });
	await withMirror('closed-each-time', async ({ mirror, store }) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		// It answers all that is asked, then closes, each time. The waits before the next tries, passed at once.
		const waits: number[] = [];
		const timeout = globalThis.setTimeout;
		let instant = 0;
		vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms = 0) => {
			if ([1_000, 2_000, 4_000, 8_000].includes(ms)) waits.push(ms);
			if (ms === 0) instant += 1;
			return timeout(fn, waits.at(-1) === ms ? 0 : ms);
		}) as never);
		owner.before = (frame) => { if (frame.method === 'history') timeout(() => owner.close(), 5); return undefined; };
		await mirror.ensure(OWNER).catch(() => undefined);
		await eventually('the last try', () => waits.length === 4 && owner.sent('history').length === 5 && owner.open.size === 0);
		await new Promise((resolve) => timeout(resolve, 50));
		expect({ waits, dials: owner.sent('auth').length }).toEqual({ waits: [1_000, 2_000, 4_000, 8_000], dials: 5 });
		// Mirroring nothing there any more, it closes once its work is done, and looks for that now and then.
		owner.before = (frame) => (frame.method === 'history' ? new Promise((resolve) => timeout(resolve, 100)) : undefined);
		owner.rooms.get('ops')!.joined = false;
		instant = 0;
		await mirror.ensure(OWNER);
		expect(instant).toBeLessThan(10);
		await eventually('the close', () => owner.open.size === 0);
	}, { lingerMs: 0 });
});

it('an owner\'s thread has one mirror thread, made again if retention here removed it, and forgotten once it is gone in both', async () => {
	await withMirror('one-thread', async (started, state) => {
		const { mirror, store } = started;
		const owner = new FakeOwner();
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.room('t1', { parent_room_id: 'ops', title: 'Plans', members: ['carol', 'boss@demo.test'] });
		await eventually('the thread', () => rooms(store)[0].threads.t1);
		const made = [rooms(store)[0].threads.t1];
		// As retention does with a thread whose records are all older than it keeps.
		const retire = () => state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', made.at(-1)!);
		const reconnect = async () => {
			owner.close();
			await sleep(5);
			await mirror.ensure(OWNER);
		};
		// Its owner's people write in it again, live, and while this mirror is away.
		retire();
		owner.post('t1', 'm1', 'after a long silence');
		await eventually('the copy', () => copy(store, 'm1'));
		made.push(rooms(store)[0].threads.t1);
		retire();
		owner.close();
		await sleep(5);
		owner.post('t1', 'm2', 'and another');
		await mirror.ensure(OWNER);
		await eventually('the copy', () => copy(store, 'm2'));
		made.push(rooms(store)[0].threads.t1);
		expect(new Set(made).size).toBe(3);
		expect(membersOf(store, made[2])).toEqual(['boss', 'carol@a.example']);
		expect(texts(store, state, 'm1', 'm2')).toEqual(['after a long silence', 'and another']);
		expect(store.rooms.get(made[2])?.title).toBe('Plans');
		// Quiet, it is not.
		retire();
		await reconnect();
		expect(store.remote!.threadsOf('general')).toEqual([]);
		expect(rooms(store)[0].threads.t1).toBe(made[2]);
		// One from long ago that the owner lets the link into while this mirror is away is made then, for what is said since.
		owner.close();
		await sleep(5);
		owner.room('t0', { parent_room_id: 'ops', title: 'Old plans', members: ['carol'], joined: false });
		owner.post('t0', 'm-old', 'before');
		await reconnect();
		expect(server(store).cursor).toBe(owner.head);
		owner.close();
		await sleep(5);
		owner.rooms.get('t0')!.joined = true;
		owner.post('t0', 'm-new', 'since');
		await mirror.ensure(OWNER);
		await eventually('its record', () => copy(store, 'm-new'));
		expect(texts(store, state, 'm-old', 'm-new')).toEqual([undefined, 'since']);
		expect(membersOf(store, rooms(store)[0].threads.t0)).toEqual(['carol@a.example']);
		state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', rooms(store)[0].threads.t0);
		owner.rooms.delete('t0');
		// Gone there too, nothing is kept of it.
		owner.rooms.delete('t1');
		await reconnect();
		expect(rooms(store)[0].threads).toEqual({});
		expect(rooms(store)[0].stopped).toBeUndefined();

		// One that an admin here unshared is not made again, though the owner could not be told.
		owner.room('t2', { parent_room_id: 'ops', title: 'Secret plans', members: ['carol'] });
		await eventually('the thread', () => rooms(store)[0].threads.t2);
		owner.refuses.set('room_leave', LATER);
		await mirror.unshare({}, boss, { id: 'unshare', method: 'command', params: {} } as never, rooms(store)[0].threads.t2);
		state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', rooms(store)[0].threads.t2);
		owner.post('t2', 'm3', 'not shown here');
		await reconnect();
		owner.post('t2', 'm4', 'nor this');
		// Nor is a private mirror room, which stops alone.
		owner.room('dev', { title: 'Dev', private: true, members: ['carol'] });
		await connect(started, boss, 'dev');
		state.storage.sql.exec('DELETE FROM rooms WHERE room_id = ?', rooms(store)[1].room_id);
		owner.post('dev', 'd1', 'anyone here?');
		owner.post('ops', 'm5', 'in the other room');
		await eventually('the other room\'s', () => copy(store, 'm5'));
		expect(texts(store, state, 'm3', 'm4', 'd1')).toEqual([undefined, undefined, undefined]);
		expect(store.remote!.threadsOf('general')).toEqual([]);
		expect(rooms(store).map((room) => room.owner_room)).toEqual(['ops']);
	});
});

it('a link invited back as its leave is still being followed keeps the room\'s threads and its remote users', async () => {
	await withMirror('leave-back', async ({ mirror, store }, state) => {
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		const there = 'wss://m.example/ws';
		const now = Date.now();
		const threads = ['One', 'Two', 'Three'].map((title) => store.messages.mutate({
			userId: '~room', ipKey: 'ip', method: 'room_set', now, system: true, params: { parent_room_id: 'general', title }, identity: { user_id: '~room' },
		}).room!.room_id);
		const invite = () => mirror.invite({}, boss, { id: 'invite', method: 'command', params: {} } as never, 'general', there);
		await invite();
		const link = Object.keys(store.remote!.links())[0];
		const zed = store.remote!.ensureUser({ server: there, remoteId: 'zed', name: cleanName('Zed'), now, ipKey: 'ip', candidates: ['zed@m.example'] }).user.userId;
		store.rooms.changeMembership({ userId: zed, roomId: 'general', join: true, ipKey: 'ip', system: true });
		const joined = () => ['general', ...threads].map((room) => membersOf(store, room));
		const shared = [[link, zed].sort(), [link], [link], [link]];
		expect(joined()).toEqual(shared);
		const left = store.rooms.changeMembership({ userId: link, roomId: 'general', join: false, ipKey: 'ip', system: true });
		mirror.onRecord({ method: 'membership', params: left.membership!.params as Record<string, unknown> });
		await invite();
		await sleep(20);
		expect(joined()).toEqual(shared);
	});
});

it('a mirror whose link left and came back while it was away joins its users there again', async () => {
	await withMirror('link-back', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		for (const userId of ['bob', 'dan']) {
			addUser(state, userId, userId);
			store.rooms.changeMembership({ userId, roomId: 'general', join: true, ipKey: 'ip', system: true });
		}
		await mirror.ensure(OWNER);
		owner.close();
		await sleep(5);
		// The owner takes this server's users out with the link.
		owner.member('ops', 'link_1', false);
		owner.member('ops', 'bob@demo.test', false);
		owner.member('ops', 'link_1', true);
		expect(owner.sent('room_join')).toEqual([]);
		await mirror.ensure(OWNER);
		await eventually('the queue to be sent', () => !server(store).memberships);
		expect(owner.sent('room_join').map((params) => [params.room_id, params.ext.remote.user_id]).sort()).toEqual([['ops', 'bob'], ['ops', 'dan']]);
		expect(membersOf(store, 'general')).toEqual(['bob', 'dan']);
	});
});

it('a mirror joins its users, those who never posted too, to an owner that forgot them, and sends nothing when the owner lacks no one', async () => {
	await withMirror('owner-forgot', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		owner.room('t1', { parent_room_id: 'ops', title: 'Plans', members: ['carol'] });
		mirrorOps(store, owner.head);
		const thread = store.messages.mutate({ userId: 'bob', ipKey: 'ip', method: 'room_set', now: Date.now(), params: { parent_room_id: 'general', title: 'Plans' }, identity: { user_id: 'bob', tier: 'registered' }, system: true } as never).room!.room_id;
		const mirrored = store.remote!.mirror();
		mirrored.rooms[0].threads = { t1: thread };
		store.remote!.setMirror(mirrored);
		for (const userId of ['bob', 'dan']) {
			addUser(state, userId, userId);
			store.rooms.changeMembership({ userId, roomId: 'general', join: true, ipKey: 'ip', system: true });
		}
		store.rooms.changeMembership({ userId: 'dan', roomId: thread, join: true, ipKey: 'ip', system: true });
		// The owner has them all: a connection asks once, and sends nothing.
		owner.rooms.get('ops')!.members.push('bob@demo.test', 'dan@demo.test');
		owner.rooms.get('t1')!.members.push('dan@demo.test');
		await mirror.ensure(OWNER);
		await eventually('the check', () => server(store).members_checked !== undefined);
		expect(owner.sent('room_join')).toEqual([]);
		// The owner restarts, and keeps no remote users: it logs no leave of them.
		owner.close();
		await sleep(5);
		owner.rooms.get('ops')!.members = ['carol'];
		owner.rooms.get('t1')!.members = ['carol'];
		// Within the hour a connection does not look again.
		await mirror.ensure(OWNER);
		await sleep(20);
		expect(owner.sent('room_join')).toEqual([]);
		owner.close();
		await sleep(5);
		const later = store.remote!.mirror();
		later.servers[OWNER].members_checked = Date.now() - 61 * 60_000;
		store.remote!.setMirror(later);
		const lists = owner.sent('room_list').length;
		await mirror.ensure(OWNER);
		await eventually('their joins', () => owner.sent('room_join').length === 3 && !server(store).memberships);
		expect(owner.sent('room_join').map((params) => [params.room_id, params.ext.remote.user_id]).sort()).toEqual([['ops', 'bob'], ['ops', 'dan'], ['t1', 'dan']]);
		expect(owner.sent('room_join').map((params) => params.ext.remote.name).sort()).toEqual(['bob', 'dan', 'dan']);
		expect(owner.sent('me')).toEqual([]);
		expect(owner.sent('room_list').length - lists).toBe(2);
		expect(owner.rooms.get('ops')!.members.sort()).toEqual(['bob@demo.test', 'carol', 'dan@demo.test']);
		// Nothing changes here: their joins come back as the owner's records of users this mirror has.
		expect(membersOf(store, 'general')).toEqual(['bob', 'dan']);
		// The next look, with no one missing, sends nothing.
		owner.close();
		await sleep(5);
		const again = store.remote!.mirror();
		again.servers[OWNER].members_checked = Date.now() - 61 * 60_000;
		store.remote!.setMirror(again);
		await mirror.ensure(OWNER);
		await eventually('the check', () => (server(store).members_checked ?? 0) > Date.now() - 60_000);
		await sleep(20);
		expect(owner.sent('room_join')).toHaveLength(3);
	});
});

it('a join that the owner refuses for now goes again, holding up no one else\'s, and not for ever', async () => {
	await withMirror('refused-for-now', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		const join = (userId: string) => {
			addUser(state, userId, userId);
			const { membership } = store.rooms.changeMembership({ userId, roomId: 'general', join: true, ipKey: 'ip', system: true });
			mirror.onRecord({ method: 'membership', params: membership!.params as Record<string, unknown> });
		};
		const sent = (method: string) => owner.sent(method).map((params) => params.ext.remote.user_id);
		// Bob posted all he may there today, so the owner takes neither his name nor his join.
		let refused = true;
		const get = owner.refuses.get.bind(owner.refuses);
		owner.refuses.get = (method) => {
			const { params } = owner.requests.at(-1)!;
			return refused && ['me', 'room_join'].includes(method) && params.ext.remote.user_id === 'bob' ? { code: -32002, message: 'Daily posting limit reached', data: { retry_after: 40_000 } } : get(method);
		};
		join('bob');
		join('dan');
		await eventually('only his to be left', () => sent('room_join').includes('dan') && server(store).memberships?.length === 1);
		expect(server(store).memberships![0]).toMatchObject({ user_id: 'bob', tries: 1 });
		expect(server(store).memberships![0].after).toBeGreaterThan(Date.now() + 39_000_000);
		// Not before the owner's time, whatever sends the queue.
		join('eve');
		await eventually('hers', () => sent('room_join').includes('eve'));
		expect(sent('room_join')).toEqual(['bob', 'dan', 'eve']);
		// The alarm sends what an open connection left.
		refused = false;
		waited(store);
		await mirror.onAlarm(Date.now());
		await eventually('his join to be taken', () => !server(store).memberships);
		// Each join carries the user's name: no `me` goes before it.
		expect(sent('me')).toEqual([]);
		expect(sent('room_join')).toEqual(['bob', 'dan', 'eve', 'bob']);
		expect(owner.sent('room_join').map((params) => params.ext.remote.name)).toEqual(['bob', 'dan', 'eve', 'bob']);
		// One that the owner never takes is given up.
		refused = true;
		mirror.onRecord({ method: 'membership', params: { room_id: 'general', members: [{ user: { user_id: 'bob' }, joined: true }] } });
		await eventually('the first try', () => server(store).memberships?.[0].tries === 1);
		const state8 = store.remote!.mirror();
		state8.servers[OWNER].memberships![0].tries = 8;
		store.remote!.setMirror(state8);
		for (const left of [1, 0]) {
			waited(store);
			await mirror.onAlarm(Date.now());
			await eventually('the next try', () => (left ? server(store).memberships?.[0].tries === 9 : !server(store).memberships));
		}
	});
});

it('/remote connect of a room mirrored already goes on in it with the new token, from where it stopped, revoked or not', async () => {
	await withMirror('resume', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.post('ops', 'm1', 'before');
		await eventually('the first copy', () => copy(store, 'm1'));
		// Still signed in: a new invite's token takes the old one's place, and the members are compared again.
		const checked = store.remote!.mirror();
		checked.servers[OWNER].members_checked = Date.now();
		store.remote!.setMirror(checked);
		await connect(started, boss);
		expect(rooms(store).map((room) => room.room_id)).toEqual(['general']);
		expect(server(store)).toMatchObject({ token: 'apron_invite_x' });
		expect(server(store).members_checked).toBeUndefined();
		expect(started.notices.at(-1)).toBe('Mirroring Ops from a.example again in room `general`, from where it stopped.');
		// Revoked here: the next `/remote connect` goes on in the same room, from its place, with what came meanwhile.
		await mirror.revoke({}, { id: 'revoke', method: 'command', params: {} } as never, 'general', OWNER);
		expect(server(store).token).toBe('');
		owner.post('ops', 'm2', 'while revoked');
		await connect(started, boss);
		await eventually('the copy of what came meanwhile', () => copy(store, 'm2'));
		expect(rooms(store).map((room) => [room.room_id, room.unshared])).toEqual([['general', undefined]]);
		expect(server(store).token).toBe('apron_invite_x');
	});
});

it('a mirror that revokes an owner leaves its rooms there as the link first, and stops nothing here for it', async () => {
	await withMirror('revoke-leaves', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		addUser(state, 'boss', 'Boss', ['admin']);
		owner.room('t1', { parent_room_id: 'ops', title: 'Plans' });
		mirrorOps(store, owner.head);
		const thread = store.messages.mutate({ userId: 'boss', ipKey: 'ip', method: 'room_set', now: Date.now(), params: { parent_room_id: 'general', title: 'Plans' }, identity: { user_id: 'boss', tier: 'registered' }, system: true } as never).room!.room_id;
		const mirrored = store.remote!.mirror();
		mirrored.rooms[0].threads = { t1: thread };
		store.remote!.setMirror(mirrored);
		await mirror.ensure(OWNER);
		// The owner logs the link's leaves, as an owner does: they come back live, and change nothing here.
		owner.before = (frame) => {
			if (frame.method === 'room_leave' && frame.params.ext === undefined) owner.member(frame.params.room_id, 'link_1', false);
			return undefined;
		};
		await mirror.revoke({}, { id: 'revoke', method: 'command', params: {} } as never, 'general', OWNER);
		await eventually('the leaves', () => owner.sent('room_leave').length === 2);
		expect(owner.sent('room_leave')).toEqual([{ room_id: 't1' }, { room_id: 'ops' }]);
		await eventually('the close', () => owner.open.size === 0);
		expect(rooms(store).map((room) => [room.unshared, room.stopped])).toEqual([[undefined, undefined]]);
	});
	// Not connected: nothing is sent.
	await withMirror('revoke-offline', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		await mirror.revoke({}, { id: 'revoke', method: 'command', params: {} } as never, 'general', OWNER);
		await sleep(20);
		expect(owner.requests).toEqual([]);
	});
});

it('an owner that refuses the sign-in for good ends the mirror there: its users go, the rooms stay, and /remote connect goes on in them', async () => {
	await withMirror('refused', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.post('ops', 'm1', 'hello');
		await eventually('carol', () => store.remote!.user(OWNER, 'carol') && copy(store, 'm1'));
		owner.close();
		await sleep(5);
		// Not for now: tried again, nothing ends.
		owner.refuses.set('auth', { code: -32002, message: 'Too many sign-ins', data: { retry_after: 1 } });
		await expect(mirror.ensure(OWNER)).rejects.toThrow(/sign-in failed/);
		expect(server(store).token).toBe('t');
		// For good.
		owner.refuses.set('auth', { code: -32001, message: 'Token is revoked' });
		await expect(mirror.ensure(OWNER)).rejects.toThrow(/sign-in refused/);
		expect(server(store)).toMatchObject({ token: '' });
		expect(server(store).refused).toBeGreaterThan(0);
		await eventually('carol to go', () => !store.remote!.user(OWNER, 'carol') && !store.remote!.retiring().length);
		expect(rooms(store).map((room) => [room.room_id, room.unshared])).toEqual([['general', undefined]]);
		expect(snapshotOf(state, copy(store, 'm1')!)!.from).toMatchObject({ user_id: 'carol@a.example' });
		// A new invite: the same room goes on, and Carol comes back with her next record.
		owner.refuses.delete('auth');
		await connect(started, boss);
		expect(server(store).refused).toBeUndefined();
		owner.post('ops', 'm2', 'back');
		await eventually('her copy', () => copy(store, 'm2'));
		expect(store.remote!.user(OWNER, 'carol')?.userId).toBe('carol@a.example');
		expect(rooms(store).map((room) => room.room_id)).toEqual(['general']);
	});
});

it('the owner\'s members join a mirror room again when it goes on after its remote users were removed, by a revoke or a refusal', async () => {
	for (const how of ['revoke', 'refusal'] as const) {
		await withMirror(`reseed-${how}`, async (started, state) => {
			const owner = new FakeOwner();
			const { mirror, store } = started;
			const boss = addUser(state, 'boss', 'Boss', ['admin']);
			// Erin never posts; the thread has her alone.
			owner.room('ops', { members: ['carol', 'erin'] });
			owner.room('t1', { parent_room_id: 'ops', title: 'Plans', members: ['erin'] });
			await connect(started, boss);
			const roomId = rooms(store)[0].room_id;
			const thread = () => rooms(store)[0].threads.t1;
			const remotes = (id: string) => membersOf(store, id).filter((userId) => userId.endsWith('@a.example'));
			await eventually('the members', () => thread() && remotes(roomId).length === 2 && remotes(thread()).length === 1);
			if (how === 'revoke') await mirror.revoke({}, { id: 'revoke', method: 'command', params: {} } as never, roomId, OWNER);
			else {
				owner.close();
				await sleep(5);
				owner.refuses.set('auth', { code: -32001, message: 'Token is revoked' });
				await expect(mirror.ensure(OWNER)).rejects.toThrow(/sign-in refused/);
				owner.refuses.delete('auth');
			}
			await eventually('the remote users to go', () => !store.remote!.user(OWNER, 'erin') && !store.remote!.retiring().length);
			expect(remotes(roomId)).toEqual([]);
			expect(remotes(thread())).toEqual([]);
			// A new invite: the same room goes on, and the owner's members are in it again, with their names, Erin too.
			await connect(started, boss);
			await eventually('the members again', () => remotes(roomId).length === 2 && remotes(thread()).length === 1);
			expect(remotes(roomId)).toEqual(['carol@a.example', 'erin@a.example']);
			expect(remotes(thread())).toEqual(['erin@a.example']);
			expect(store.accounts.get('erin@a.example')?.name).toBe('erin');
			expect(rooms(store).map((room) => [room.room_id, room.members])).toEqual([[roomId, undefined]]);
		});
	}
});

it('a refusal of a token that a new /remote connect replaced while its sign-in was on its way ends nothing', async () => {
	await withMirror('late-refusal', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		// The old token's sign-in is refused, and its answer is slow to come.
		owner.refuses.set('auth', { code: -32001, message: 'Token is revoked' });
		const slow = gate();
		owner.before = (frame) => (frame.method === 'auth' && frame.params.token === 't' ? slow.opened : undefined);
		const dialing = mirror.ensure(OWNER);
		dialing.catch(() => undefined);
		await eventually('the old sign-in', () => owner.sent('auth').length === 1);
		owner.refuses.delete('auth');
		await connect(started, boss);
		expect(server(store).token).toBe('apron_invite_x');
		slow.open();
		await expect(dialing).rejects.toThrow(/sign-in refused/);
		await sleep(20);
		expect(server(store).token).toBe('apron_invite_x');
		expect(server(store).refused).toBeUndefined();
		expect(store.remote!.retiring()).toEqual([]);
	});
});

it('a user who leaves while the owner\'s members are compared is not joined there again', async () => {
	await withMirror('rejoin-leave', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		owner.brief = true;
		mirrorOps(store, owner.head);
		addUser(state, 'bob', 'Bob');
		store.rooms.changeMembership({ userId: 'bob', roomId: 'general', join: true, ipKey: 'ip', system: true });
		// The owner lacks him, and its list of his room is slow to come.
		const slow = gate();
		owner.before = (frame) => (frame.method === 'room_list' && frame.params.room_id === 'ops' && frame.params.members ? slow.opened : undefined);
		await mirror.ensure(OWNER);
		await eventually('the room\'s list', () => owner.sent('room_list').some((params) => params.room_id === 'ops' && params.members));
		const { membership } = store.rooms.changeMembership({ userId: 'bob', roomId: 'general', join: false, ipKey: 'ip', system: true });
		mirror.onRecord({ method: 'membership', params: membership!.params as Record<string, unknown> });
		await eventually('his leave', () => owner.sent('room_leave').length === 1 && !server(store).memberships);
		slow.open();
		await eventually('the check', () => server(store).members_checked !== undefined);
		await sleep(50);
		expect(server(store).memberships).toBeUndefined();
		expect(owner.sent('room_join')).toEqual([]);
	});
});

it('a retire asks for the alarm before it starts, so one cut short goes on, and one with no remote users to remove asks for none', async () => {
	const wakes: number[] = [];
	await withMirror('retire-alarm', async ({ mirror, store, mutation }) => {
		await mirror.retire(OWNER);
		expect(store.remote!.retiring()).toEqual([]);
		expect(wakes).toEqual([]);
		store.remote!.ensureUser({ server: OWNER, remoteId: 'carol', name: cleanName('Carol'), now: Date.now(), ipKey: 'ip', candidates: ['carol@a.example'] });
		const running = gate();
		const blocked = mutation(() => running.opened);
		const retiring = mirror.retire(OWNER);
		await eventually('the alarm', () => wakes.some((at) => at <= Date.now() + 1_000));
		running.open();
		await Promise.all([blocked, retiring]);
		expect(store.remote!.user(OWNER, 'carol')).toBeUndefined();
	}, { wakeAt: async (at: number) => { wakes.push(at); } });
});

it('a mirror states its address as it signs in, and takes a link bound to another as a refusal', async () => {
	await withMirror('bound-elsewhere', async ({ mirror, store }) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		owner.bound = 'wss://other.example/ws';
		await expect(mirror.ensure(OWNER)).rejects.toThrow(/sign-in refused: the link there is bound to wss:\/\/other.example\/ws/);
		expect(owner.sent('auth')[0].ext).toEqual({ remote: { server: SELF } });
		await eventually('the refusal', () => server(store).refused !== undefined);
		expect(server(store).token).toBe('');
	});
});

it('a mirror takes the names its owner\'s users took while it was not connected, from the list of rooms of its next connection', async () => {
	await withMirror('rename-asleep', async ({ mirror, store }) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.post('ops', 'm1', 'hello');
		await eventually('the copy', () => copy(store, 'm1'));
		expect(store.accounts.get('carol@a.example')?.name).toBe('Carol');
		// The connection closes, as the mirror sleeps. Meanwhile Carol posts, then renames, which no record carries.
		owner.online = false;
		owner.close();
		await eventually('the close', () => !(mirror as unknown as { sessions: Map<string, { connection?: unknown }> }).sessions.get(OWNER)?.connection);
		owner.post('ops', 'm2', 'before the rename');
		owner.rename('carol', 'Caroline');
		owner.online = true;
		// The next connection reads m2, which names her as she was, and then her name now.
		await mirror.ensure(OWNER);
		await eventually('m2', () => copy(store, 'm2'));
		expect(store.accounts.get('carol@a.example')?.name).toBe('Caroline');
		expect(owner.sent('room_list')).toHaveLength(2);
	});
});

it('a retire under way stops once the link is back in a room, however it came back, before it removes a remote user', async () => {
	const wakes: number[] = [];
	await withMirror('retire-rejoin', async ({ mirror, store }, state) => {
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		const there = 'wss://m.example/ws';
		await mirror.invite({}, boss, { id: 'invite', method: 'command', params: {} } as never, 'general', there);
		const link = Object.keys(store.remote!.links())[0];
		const membership = (userId: string, join: boolean) => {
			const changed = store.rooms.changeMembership({ userId, roomId: 'general', join, ipKey: 'ip', system: true });
			if (changed.membership) mirror.onRecord({ method: 'membership', params: changed.membership.params as Record<string, unknown> });
		};
		// The link leaves its one room, and the first batch of the retire that follows is refused, as past the day's maintenance budget.
		const retireUsers = vi.spyOn(store.remote!, 'retireUsers').mockImplementationOnce(() => { throw new StoreError('retry_after', 'Maintenance budget'); });
		membership(link, false);
		await eventually('the refusal, and the alarm asked for after it', () => retireUsers.mock.calls.length === 1 && wakes.some((at) => at > Date.now() + 30_000));
		expect(store.remote!.retiring()).toEqual([{ server: there }]);
		// It joins the room again by itself (no /remote invite), and a remote user acts there, as an act-as makes and joins one.
		membership(link, true);
		const zed = store.remote!.ensureUser({ server: there, remoteId: 'zed', name: cleanName('Zed'), now: Date.now(), ipKey: 'ip', candidates: ['zed@m.example'] }).user.userId;
		membership(zed, true);
		// The alarm's batch finds the link in a room: nothing is removed, and the retire is over.
		await mirror.onAlarm(Date.now());
		expect(store.remote!.retiring()).toEqual([]);
		expect(retireUsers).toHaveBeenCalledTimes(1);
		expect(store.remote!.user(there, 'zed')).toBeDefined();
		expect(membersOf(store, 'general')).toEqual([link, zed].sort());
	}, { wakeAt: async (at: number) => { wakes.push(at); } });
});

it('a link\'s leave whose clean-up is cut short is finished at the alarm: its remote users leave, and go once it is in no room', async () => {
	const wakes: number[] = [];
	let failNext = false;
	await withMirror('leave-interrupted', async (started, state) => {
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		const there = 'wss://m.example/ws';
		await mirror.invite({}, boss, { id: 'invite', method: 'command', params: {} } as never, 'general', there);
		const link = Object.keys(store.remote!.links())[0];
		const zed = store.remote!.ensureUser({ server: there, remoteId: 'zed', name: cleanName('Zed'), now: Date.now(), ipKey: 'ip', candidates: ['zed@m.example'] }).user.userId;
		store.rooms.changeMembership({ userId: zed, roomId: 'general', join: true, ipKey: 'ip', system: true });
		// The link leaves its only room, and the first step of the clean-up fails, as a refusal for now or an eviction would end it.
		failNext = true;
		const left = store.rooms.changeMembership({ userId: link, roomId: 'general', join: false, ipKey: 'ip', system: true });
		mirror.onRecord({ method: 'membership', params: left.membership!.params as Record<string, unknown> });
		await eventually('the failure, and the alarm asked for after it', () => !failNext && wakes.some((at) => at > Date.now() + 30_000));
		expect(store.remote!.leaving()).toHaveLength(1);
		expect(membersOf(store, 'general')).toEqual([zed]);
		// A later start's alarm finishes it.
		const { mirror: later, store: again } = started.restart();
		await later.onAlarm(Date.now());
		expect(again.remote!.leaving()).toEqual([]);
		expect(again.remote!.retiring()).toEqual([]);
		expect(again.remote!.user(there, 'zed')).toBeUndefined();
		expect(membersOf(again, 'general')).toEqual([]);
	}, {
		wakeAt: async (at: number) => { wakes.push(at); },
		runMutation: async (run) => {
			if (failNext) { failNext = false; throw new StoreError('retry_after', 'Busy'); }
			return run();
		},
	});
});

it('/remote connect right after a revoke waits for the revoke\'s leaves there, so none takes the link out of a room the new invite joined it to', async () => {
	await withMirror('revoke-relink', async (started, state) => {
		const owner = new FakeOwner();
		const { mirror, store } = started;
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		// The owner is slow to answer the revoke's leave; it takes the link out of the room when it does.
		const slow = gate();
		owner.before = (frame) => {
			if (frame.method !== 'room_leave' || frame.params.ext !== undefined) return undefined;
			return slow.opened.then(() => owner.member('ops', 'link_1', false));
		};
		await mirror.revoke({}, { id: 'revoke', method: 'command', params: {} } as never, 'general', OWNER);
		await eventually('the leave', () => owner.sent('room_leave').length === 1);
		// An admin there invites this server again, which joins the link to the room, and an admin here connects with it at once.
		owner.member('ops', 'link_1', true);
		const signIns = owner.sent('auth').length;
		const connecting = connect(started, boss).then(() => 'resumed', (error: { message: string }) => error.message);
		// Another connection's sign-in, begun after it, goes and comes back: the connect would have signed in to read the invite by then.
		(await LinkConnection.open(OWNER, 't')).close();
		expect(owner.sent('auth')).toHaveLength(signIns + 1);
		// It reads the invite once the leave is answered, and finds the link out of the room: it does not resume on a room the owner left it out of.
		slow.open();
		expect(await connecting).toContain('the link is not in that room');
		expect(server(store).token).toBe('');
	});
});
