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
	await withMirror('drain-order', async ({ mirror, store }, state) => {
		const owner = new FakeOwner();
		mirrorOps(store, owner.head);
		const host = (mirror as unknown as { host: { runMutation(fn: () => Promise<void>): Promise<void> } }).host;
		const writing = gate();
		owner.before = (frame) => {
			if (frame.method !== 'history') return undefined;
			for (const id of ['h1', 'h2', 'h3']) owner.post('ops', id, id);
			void host.runMutation(() => writing.opened);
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
