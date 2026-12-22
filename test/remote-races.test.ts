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
const membersOf = (store: Store, roomId: string) => (store.rooms.members([roomId], 50).get(roomId) ?? []).map((member) => member.user_id).sort();
/** Runs `/remote connect` for the room as `client`. */
const connect = (started: Started, client: ReturnType<typeof addUser>, roomId = 'ops') =>
	started.mirror.connect({}, client, { id: `connect-${roomId}`, method: 'command', params: {} } as never, inviteTo(roomId));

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
		const result = (owner as unknown as { result(socket: WebSocket, frame: Frame): Frame }).result.bind(owner);
		const refusing = vi.spyOn(owner as unknown as { result(socket: WebSocket, frame: Frame): Frame }, 'result')
			.mockImplementation((socket, frame) => (frame.method === 'history' ? { error: { code: -32002, message: 'Too many pages', data: { retry_after: 5 } } } : result(socket, frame)));
		await expect(mirror.ensure(OWNER)).rejects.toThrow(/Too many pages/);
		await eventually('the close', () => owner.open.size === 0);
		refusing.mockRestore();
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

it('a page read again after an eviction logs nothing twice', async () => {
	await withMirror('page-again', async (started, state) => {
		const owner = new FakeOwner();
		mirrorOps(started.store, owner.head);
		for (const id of ['m1', 'm2', 'm3']) owner.post('ops', id, id);
		const from = server(started.store).cursor;
		await started.mirror.ensure(OWNER);
		// Evicted after the page's last record, before its place was kept.
		const again = started.restart();
		const stored = again.store.remote!.mirror();
		stored.servers[OWNER].cursor = from;
		again.store.remote!.setMirror(stored);
		await again.mirror.ensure(OWNER);
		expect(texts(again.store, state, 'm1', 'm2', 'm3')).toEqual(['m1', 'm2', 'm3']);
		expect(['m1', 'm2', 'm3'].map((id) => saves(again.store, state, id))).toEqual([1, 1, 1]);
	});
});
