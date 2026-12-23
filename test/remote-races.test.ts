import { expect, it, vi } from 'vitest';
import type { Store } from '../src/store';
import { StoreError } from '../src/store';
import { wakeKey } from '../src/remote/address';
import { importWebhookSigningKey, signWebhook } from '../src/webhook';
import { addUser, eventually, FakeOwner, inviteTo, mirrorOps, OWNER, snapshotOf, withMirror, type Frame, type Started } from './helpers/mirror';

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
/** As the waits of all that failed and is tried again pass. */
const waited = (store: Store) => {
	const state = store.remote!.mirror();
	for (const { memberships } of Object.values(state.servers)) for (const item of memberships ?? []) delete item.after;
	store.remote!.setMirror(state);
};
const membersOf = (store: Store, roomId: string) => (store.rooms.members([roomId], 50).get(roomId) ?? []).map((member) => member.user_id).sort();
/** Runs `/remote connect` for the room as `client`. */
const connect = (started: Started, client: ReturnType<typeof addUser>, roomId = 'ops') =>
	started.mirror.connect({}, client, { id: `connect-${roomId}`, method: 'command', params: {} } as never, inviteTo(roomId));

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
		expect(owner.sent('history').map((params) => Number(params.after)).filter((after) => after <= from)).toEqual([]);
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
		for (let drop = 1; !rooms(store).some((room) => room.seeded); drop += 1) {
			let n = 0;
			owner.before = (frame) => { asked[n] = frame.method; return ++n === drop ? 'close' : undefined; };
			const made = rooms(store).length > 0;
			const before = notices.length;
			const error = made ? undefined : await connect(started, boss).then(() => undefined, (reason: { message: string }) => reason.message);
			if (made) await mirror.ensure(OWNER).catch(() => undefined);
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
		const [room] = rooms(store);
		expect(membersOf(store, room.room_id)).toEqual(['boss', 'carol@a.example']);
		expect(membersOf(store, room.threads.t1)).toEqual(['carol@a.example']);
		expect(texts(store, state, 'm1')).toEqual(['meanwhile']);
	}, { roomCreated: () => made() });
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
		store.remote!.createLink({ server: OWNER, name: 'Link', roomId: 'general', now: Date.now(), ipKey: 'ip' });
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

it('the owner gets the name a user has, however it changes while another is sent', async () => {
	await withMirror('names', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		addUser(state, 'bob', 'Bob');
		mirrorOps(store, owner.head);
		const rename = (name: string) => {
			state.storage.sql.exec('UPDATE identities SET name = ? WHERE user_id = ?', name, 'bob');
			mirror.onProfile('bob');
		};
		// As an owner does: a `me` with an id it had before is a resend, and changes nothing.
		const seen = new Set<string>();
		let name = '';
		let sending = gate();
		sending.open();
		owner.before = (frame) => {
			if (frame.method !== 'me') return undefined;
			if (!seen.has(frame.id)) name = frame.params.name;
			seen.add(frame.id);
			return sending.opened;
		};
		const settled = async (wanted: string) => {
			await eventually(`the owner to have ${wanted}`, () => name === wanted);
			await eventually('nothing left to send', () => !server(store).memberships);
		};
		// His first name goes with his first write, and changes as it does.
		sending = gate();
		const posting = mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id: 'p1', method: 'message', params: { room_id: 'general', body: { text: 'hi' } } } as never, () => false);
		await eventually('his name', () => name === 'Bob');
		rename('Bobby');
		await sleep(20);
		sending.open();
		await posting;
		await settled('Bobby');
		// Again, as the one before is on its way.
		sending = gate();
		rename('Robert');
		await eventually('his name', () => name === 'Robert');
		rename('Rob');
		await sleep(20);
		sending.open();
		await settled('Rob');
		// And back to one the owner had before.
		rename('Bob');
		await settled('Bob');
		rename('Rob');
		await settled('Rob');
	});
});

it('a write goes to an owner that does not take its user\'s name now, and those that wait for the name wait at once', async () => {
	await withMirror('name-refused', async ({ mirror, store, replies }, state) => {
		const owner = new FakeOwner();
		addUser(state, 'bob', 'Bob');
		mirrorOps(store, owner.head);
		const say = (id: string) => mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id, method: 'message', params: { room_id: 'general', body: { text: id } } } as never, () => false);
		owner.refuses.set('me', LATER);
		await say('p1');
		expect(replies).toHaveLength(1);
		owner.refuses.clear();
		owner.before = (frame) => (frame.method === 'me' ? new Promise(() => undefined) : undefined);
		const saying = Promise.allSettled(['p2', 'p3', 'p4'].map(say));
		await eventually('his name', () => owner.sent('me').length === 2);
		await sleep(250);
		owner.close();
		expect((await saying).map((result) => result.status === 'rejected' && result.reason.name)).toEqual(['retry_after', 'retry_after', 'retry_after']);
		expect(owner.sent('me')).toHaveLength(2);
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

it('a record this server cannot write for now is read again, and one it refuses is not', async () => {
	await withMirror('store-busy', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		const mutate = store.messages.mutate.bind(store.messages);
		const failing = vi.spyOn(store.messages, 'mutate').mockImplementation((input) => {
			const text = (input.params.body as { text?: string } | undefined)?.text;
			if (text === 'busy') throw new StoreError('retry_after', 'Server capacity reached');
			if (text === 'refused') throw new StoreError('too_large', 'Too large');
			return mutate(input);
		});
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
});

it('an owner\'s thread has one mirror thread, made again if retention here removed it, and forgotten once it is gone in both', async () => {
	await withMirror('one-thread', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		await mirror.ensure(OWNER);
		owner.room('t1', { parent_room_id: 'ops', title: 'Plans', members: ['carol'] });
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
		made.push(rooms(store)[0].threads.t1);
		expect(new Set(made).size).toBe(3);
		expect(texts(store, state, 'm1', 'm2')).toEqual(['after a long silence', 'and another']);
		expect(store.rooms.get(made[2])?.title).toBe('Plans');
		// Quiet, it is not.
		retire();
		await reconnect();
		expect(store.remote!.threadsOf('general')).toEqual([]);
		expect(rooms(store)[0].threads.t1).toBe(made[2]);
		// Gone there too, nothing is kept of it.
		owner.rooms.delete('t1');
		await reconnect();
		expect(rooms(store)[0].threads).toEqual({});
		expect(rooms(store)[0].stopped).toBeUndefined();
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
		const zed = store.remote!.ensureUser({ server: there, remoteId: 'zed', name: 'Zed', now, ipKey: 'ip', candidate: () => 'zed@m.example' }).user.userId;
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

it('a join, or a name, that the owner refuses for now goes again, holding up no one else\'s, and not for ever', async () => {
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
		expect(sent('me')).toEqual(['bob', 'dan', 'eve', 'bob']);
		expect(sent('room_join')).toEqual(['bob', 'dan', 'eve', 'bob']);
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
