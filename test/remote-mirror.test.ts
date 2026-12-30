import { expect, it, vi } from 'vitest';
import { type MessageSnapshot, openStore, type Store, type StoreConfig } from '../src/store';
import type { Federation, FederationHost } from '../src/remote/federation';
import { LinkConnection } from '../src/remote/link-connection';
import { remoteUserIdCandidates, wakeKey } from '../src/remote/address';
import { importWebhookSigningKey, signWebhook, checkVerificationResponse } from '../src/webhook';
import { LIVE_TEXT_POLICY, UPLOAD_POLICY } from '../src/budget';
import { addUser, eventually, mirrorOps, OWNER, SELF, snapshotOf, type Started, withMirror } from './helpers/mirror';
import { cleanName } from '../src/content/user';

// The mirror's side of extension `ext:remote` (src/remote/federation.ts),
// against a stand-in owner: the copies, users, threads and memberships it
// writes, what it sends, and its webhook. The interop harness runs it
// against real owners.

type Internals = {
	apply(server: string, frame: Record<string, unknown>): Promise<void>;
	copyMessage(server: string, snapshot: MessageSnapshot): Promise<void>;
	copyReactions(server: string, record: Record<string, unknown>): Promise<void>;
	copyMember(server: string, roomId: string, user: Record<string, unknown>, joined: boolean): Promise<void>;
	flushQueue(server: string): Promise<void>;
	mapOut(server: string, request: Record<string, unknown>, ownerRoom: string, client: { userId: string; tier: string; ipKey: string }): Promise<Record<string, any>>;
	catchUp(server: string, connection: LinkConnection): Promise<void>;
	noteSent(server: string, sent: { id: string; user_id: string; method: 'message' | 'reactions'; owner_room?: string; message_id?: string; at: number }): void;
	sessions: Map<string, unknown>;
} & Pick<Federation, 'forward' | 'onProfile' | 'ensure' | 'wake' | 'syncLinks' | 'unshare'>;

/** A mirror over a fresh store (withMirror), mirroring OWNER's room `ops` into `general`. */
function mirrorOf<T>(
	name: string,
	fn: (mirror: Internals, store: Store, state: DurableObjectState, restart: () => { mirror: Internals; store: Store }) => Promise<T>,
	host: Partial<FederationHost> = {}, cursor = 0, start = 0, config: Partial<StoreConfig> = {},
): Promise<T> {
	const internals = ({ mirror, store }: Started) => ({ mirror: mirror as unknown as Internals, store });
	return withMirror(name, (started, state) => {
		mirrorOps(started.store, cursor, start);
		const { mirror, store } = internals(started);
		return fn(mirror, store, state, () => internals(started.restart()));
	}, host, config);
}

/**
 * A stand-in owner: a WebSocket pair whose far end answers with `answer`,
 * and a fetch that upgrades to it. `answer` may first send records of its
 * own with `send`, as an owner sends a write's records before its result.
 */
function standIn(
	answer: (frame: Record<string, any>, send: (frame: Record<string, unknown>) => void) => Record<string, unknown> | undefined,
	server: Record<string, unknown> = {},
): { requests: Array<Record<string, any>>; close(): void } {
	const pair = new WebSocketPair();
	const owner = pair[1];
	owner.accept();
	const requests: Array<Record<string, any>> = [];
	const send = (frame: Record<string, unknown>) => owner.send(JSON.stringify(frame));
	owner.addEventListener('message', (event) => {
		const frame = JSON.parse(String(event.data));
		requests.push(frame);
		const result = frame.method === 'auth' ? { you: { user_id: 'link_1', ext: { remote: { server: SELF } } } } : answer(frame, send);
		if (result) send({ id: frame.id, result });
	});
	vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
		setTimeout(() => owner.send(JSON.stringify({ method: 'server', params: { apron: 11, ...server } })), 0);
		return new Response(null, { status: 101, webSocket: pair[0] });
	});
	return { requests, close: () => owner.close() };
}

/** The reactions records logged of a message, oldest first. */
function reactionRecords(state: DurableObjectState, messageId: string): Array<{ reactions: Array<Record<string, unknown>> }> {
	return state.storage.sql.exec<{ record_json: string }>("SELECT record_json FROM records WHERE kind = 'reactions' ORDER BY log_id").toArray()
		.map((row) => JSON.parse(row.record_json)).filter((record) => record.message_id === messageId);
}

it('a mirror copies the owner\'s messages with their origin, takes a restore, and keeps a copy its admin hid', async () => {
	await mirrorOf('mirror-restore', async (mirror, store, state) => {
		addUser(state, 'boss', 'Boss', ['admin']);
		let logId = 1_000;
		const owner = (messageId: string, fields: Record<string, unknown>) => mirror.copyMessage(OWNER, {
			message_id: messageId, log_id: String(++logId), room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, ...fields,
		} as unknown as MessageSnapshot);
		const text = (copy: string) => { const snapshot = snapshotOf(state, copy)!; return snapshot.deleted ? 'deleted' : snapshot.body!.text; };

		await owner('900', { body: { text: 'first' } });
		const copy = store.remote!.copyOf(OWNER, '900')!.messageId;
		const first = snapshotOf(state, copy)!;
		// The owner's user is a remote user of the owner, and the copy says where it came from.
		expect(first.from).toEqual({ user_id: 'carol@a.example', name: 'Carol', ext: { remote: { server: OWNER, user_id: 'carol' } } });
		expect(first.ext).toEqual({ remote: { server: OWNER, user_id: 'carol', room_id: 'ops', message_id: '900', at: '900' } });
		// The owner deletes and restores (a save onto the tombstone): the copy follows.
		await owner('900', { deleted: true });
		expect(text(copy)).toBe('deleted');
		await owner('900', { body: { text: 'restored' } });
		expect(text(copy)).toBe('restored');
		expect(snapshotOf(state, copy)!.ext?.remote).toMatchObject({ message_id: '900' });
		expect(store.remote!.originalOf(copy)).toEqual({ server: OWNER, originalId: '900', hidden: false });

		// An admin here hides another copy: the owner's later edits, deletes and restores leave it hidden.
		await owner('901', { body: { text: 'second' } });
		const hidden = store.remote!.copyOf(OWNER, '901')!.messageId;
		expect(await mirror.forward({}, { userId: 'boss', tier: 'registered', ipKey: 'ip' }, { id: 'hide', method: 'message', params: { room_id: 'general', message_id: hidden, deleted: true } }, () => true)).toBe(false);
		store.messages.mutate({ userId: 'boss', tier: 'registered', ipKey: 'ip-boss', requestId: 'hide', method: 'message', now: Date.now(), identity: { user_id: 'boss' }, params: { message_id: hidden, room_id: 'general', deleted: true } });
		expect(store.remote!.originalOf(hidden)).toEqual({ server: OWNER, originalId: '901', hidden: true });
		await owner('901', { body: { text: 'edited' } });
		await owner('901', { deleted: true });
		await owner('901', { body: { text: 'back' } });
		expect(text(hidden)).toBe('deleted');
		expect(store.remote!.copyOf(OWNER, '901')!.messageId).toBe(hidden);

		// The owner's reactions: a custom key this server lacks is left out, and the rest of the set kept.
		await mirror.copyReactions(OWNER, {
			message_id: '900', room_id: 'ops', log_id: String(++logId), reactions: [{ from: { user_id: 'dave', name: 'Dave' }, emojis: ['👍', ':party_parrot:'] }],
		});
		const sets = state.storage.sql.exec<{ emojis_json: string }>("SELECT emojis_json FROM reaction_state WHERE message_id = ? AND user_id = 'dave@a.example'", copy).toArray();
		expect(sets.map((row) => JSON.parse(row.emojis_json))).toEqual([['👍']]);
		// Its record names Dave, as a recorded user object does (§3.3.1).
		expect(reactionRecords(state, copy).at(-1)!.reactions).toEqual([{ from: { user_id: 'dave@a.example', name: 'Dave', ext: { remote: { server: OWNER, user_id: 'dave' } } }, emojis: ['👍'] }]);
	});
});

it('a mirror maps an owner\'s users by their remote, and by form only without one', async () => {
	const announced: string[] = [];
	await mirrorOf('mirror-form', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob');
		let logId = 2_000;
		const message = (messageId: string, from: Record<string, unknown>) => mirror.apply(OWNER, { method: 'message', params: {
			message_id: messageId, log_id: String(++logId), room_id: 'ops', from, body: { text: messageId },
		} });
		const author = (messageId: string) => { const copy = store.remote!.copyOf(OWNER, messageId); return copy ? snapshotOf(state, copy.messageId)?.from : undefined; };
		// The owner's own user, without remote: a remote user of the owner, `<id>@<owner's host>`.
		await message('m1', { user_id: 'carol', name: 'Carol' });
		expect(author('m1')?.user_id).toBe('carol@a.example');
		// This server's own user, as the owner has it: by remote, or by the form of its ID (writes this mirror sent).
		const sent = store.remote!.mirror();
		sent.servers[OWNER].sent = ['s2', 's3'].map((id) => ({ id, user_id: 'bob', method: 'message' as const, owner_room: 'ops', at: Date.now() }));
		store.remote!.setMirror(sent);
		await message('m2', { user_id: 'bob@demo.test', name: 'Bob', ext: { remote: { server: SELF, user_id: 'bob' } } });
		expect(author('m2')).toEqual({ user_id: 'bob', name: 'Bob' });
		await message('m3', { user_id: 'bob@demo.test', name: 'Bob' });
		expect(author('m3')?.user_id).toBe('bob');
		// A third server's user without remote is not written: where it is from is not known.
		await message('m4', { user_id: 'zed@c.example', name: 'Zed' });
		expect(author('m4')).toBeUndefined();
		expect(store.accounts.exists('zed@c.example')).toBe(false);
		// With remote, it is a remote user of where it is from, relayed by the owner.
		await message('m5', { user_id: 'zed@c.example', name: 'Zed', ext: { remote: { server: 'wss://C.example/ws', user_id: 'zed' } } });
		expect(author('m5')).toEqual({ user_id: 'zed@c.example', name: 'Zed', ext: { remote: { server: 'wss://c.example/ws', user_id: 'zed', via: OWNER } } });
		// The copy of a relayed user's message names the owner, and no user of it.
		expect(snapshotOf(state, store.remote!.copyOf(OWNER, 'm5')!.messageId)!.ext?.remote).toEqual({ server: OWNER, room_id: 'ops', message_id: 'm5' });
		// A `user` notification renames a remote user here.
		await mirror.apply(OWNER, { method: 'user', params: { new: { user_id: 'zed@c.example', name: 'Zed Z', ext: { remote: { server: 'wss://c.example/ws', user_id: 'zed' } } } } });
		expect(store.accounts.get('zed@c.example')?.name).toBe('Zed Z');
		// A name this server keeps cleaned or cut (to its name limits, 64 code points here) is no new name with each record, and one it must cut twice loses no message.
		for (const [name, kept] of [['Dave  D', 'Dave D'], ['D'.repeat(70), 'D'.repeat(64)], ['ﬁ'.repeat(40), 'fi'.repeat(32)]]) {
			await message(`n1-${kept}`, { user_id: 'dave', name });
			announced.length = 0;
			await message(`n2-${kept}`, { user_id: 'dave', name });
			expect([author(`n1-${kept}`)?.name, author(`n2-${kept}`)?.name, announced]).toEqual([kept, kept, []]);
		}
		// Links and system identities are never written.
		await message('m6', { user_id: 'link_1', name: 'Link', ext: { remote: { server: SELF } } });
		await message('m7', { user_id: '~server', name: 'Server' });
		expect(author('m6')).toBeUndefined();
		expect(author('m7')).toBeUndefined();
	}, { userChanged: (userId) => { announced.push(userId); } }, 0, 0, { maxNameCodePoints: 64 });
});

it('a mirror writes no user the owner says it relays from this server: its own users are no one\'s to relay', async () => {
	await mirrorOf('mirror-self-relayed', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob', ['admin']);
		const warned = vi.spyOn(console, 'warn');
		try {
			// Bob of this server, as if the owner relayed him from here through another server.
			const relayed = { user_id: 'bob@demo.test', name: 'Bob', ext: { remote: { server: 'WSS://demo.test/ws', user_id: 'bob', via: 'wss://c.example/ws' } } };
			await mirror.apply(OWNER, { method: 'message', params: { message_id: 'r1', log_id: '3001', room_id: 'ops', from: relayed, body: { text: 'as Bob' } } });
			await mirror.apply(OWNER, { method: 'room_update', params: { memberships: [{ room_id: 'ops', log_id: '3002', members: [{ user: relayed, joined: true }] }] } });
			// No copy, no remote user of this server's address, no join, and Bob here is not written as.
			expect(store.remote!.copyOf(OWNER, 'r1')).toBeUndefined();
			expect(store.remote!.user('wss://demo.test/ws', 'bob')).toBeUndefined();
			expect(store.accounts.exists('bob@demo.test')).toBe(false);
			expect(store.rooms.member('general', 'bob', Date.now())).toBeNull();
			expect(warned.mock.calls.map((call) => JSON.parse(String(call[0])).event)).toContain('remote_self_relayed_left_out');
		} finally {
			vi.restoreAllMocks();
		}
	});
});

it('a mirror maps mentions both ways, through the users\' IDs on the owner, and never the text', async () => {
	await mirrorOf('mirror-mention', async (mirror, store, state) => {
		for (const [id, name] of [['bob', 'Bob'], ['dave', 'Dave']]) addUser(state, id, name);
		// The owner knows Bob, from an earlier me; Dave has not written there yet.
		await state.storage.put(`remote-own:${OWNER}|bob`, { id: 'bob@demo.test', name: 'Bob', sent: true });
		await mirror.apply(OWNER, { method: 'message', params: { message_id: 'c1', log_id: '3001', room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, body: { text: 'hi' } } });
		const fetched = vi.spyOn(globalThis, 'fetch');
		try {
			const params = await mirror.mapOut(OWNER, { id: 'x', method: 'message', params: { room_id: 'general', body: { text: '@bob @dave @carol@a.example see apron:?room=general', mentions: ['bob', 'dave', 'carol@a.example'] } } }, 'ops', { userId: 'bob', tier: 'registered', ipKey: 'ip' });
			// The text goes as Bob wrote it, references read relative to this server; only `mentions` is mapped.
			expect(params.body).toEqual({
				text: '@bob @dave @carol@a.example see apron:?room=general',
				mentions: ['bob@demo.test', 'dave@demo.test', 'carol'],
			});
			// Nothing was sent: no connection, and no me for Dave.
			expect(fetched).not.toHaveBeenCalled();
		} finally { vi.restoreAllMocks(); }
		// Inbound: the owner's IDs as this server knows them, an unknown one by its form; the text as Carol wrote it, relative to the owner.
		const text = '@bob@demo.test @carol @quinn @zed@c.example, see [ops](https://link.apron.chat/#room=ops) and `@carol`';
		await mirror.apply(OWNER, { method: 'message', params: {
			message_id: 'c2', log_id: '3002', room_id: 'ops', from: { user_id: 'carol', name: 'Carol' },
			body: { text, format: 'markdown', mentions: ['bob@demo.test', 'carol', 'quinn', 'zed@c.example'] },
		} });
		const copy = snapshotOf(state, store.remote!.copyOf(OWNER, 'c2')!.messageId)!;
		expect(copy.body).toMatchObject({ text, format: 'markdown', mentions: ['bob', 'carol@a.example', 'quinn@a.example', 'zed@c.example'] });
	});
});

it('a mirror thread takes its first members from the room_update that joins the link to it, and its records whole', async () => {
	await mirrorOf('mirror-thread', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob');
		await mirror.apply(OWNER, { method: 'room_update', params: {
			joined: [{ room_id: '5000', parent_room_id: 'ops', title: 'Plans', log_id: '5000', members: [{ user_id: 'bob@demo.test' }, { user_id: 'carol' }, { user_id: 'link_1' }] }],
			users: [
				{ user_id: 'bob@demo.test', name: 'Bob', roles: [], ext: { remote: { server: SELF, user_id: 'bob' } } },
				{ user_id: 'carol', name: 'Carol', roles: [] },
				{ user_id: 'link_1', name: 'Link bot', roles: ['bot'], ext: { remote: { server: SELF } } },
			],
		} });
		const thread = store.remote!.mirror().rooms[0].threads['5000'];
		expect(thread).toBeDefined();
		expect(store.rooms.get(thread)).toMatchObject({ parent_room_id: 'general', title: 'Plans', ext: { remote: { server: OWNER, room_id: '5000' } } });
		await mirror.apply(OWNER, { method: 'room_update', params: { updated: [{ room_id: '5000', parent_room_id: 'ops', title: 'Plans', description: 'Who brings what', log_id: '5001' }] } });
		expect(store.rooms.get(thread)).toMatchObject({ title: 'Plans', description: 'Who brings what' });
		await mirror.apply(OWNER, { method: 'room_update', params: { updated: [{ room_id: '5000', parent_room_id: 'ops', title: 'Plans v2', log_id: '5002' }] } });
		expect(store.rooms.get(thread)).toMatchObject({ title: 'Plans v2' });
		expect(store.rooms.get(thread)?.description).toBeUndefined();
		// Bob as himself, Carol as a remote user of the owner; never the link.
		expect(store.rooms.members([thread], 10).get(thread)?.map((member) => member.user_id).sort()).toEqual(['bob', 'carol@a.example']);
	});
});

it('a mirror stops only the mirror thread of an owner thread that the link left', async () => {
	await mirrorOf('mirror-thread-stop', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob');
		await mirror.apply(OWNER, { method: 'room_update', params: { updated: [{ room_id: '5000', parent_room_id: 'ops', title: 'Plans', log_id: '5000' }] } });
		const thread = store.remote!.mirror().rooms[0].threads['5000'];
		expect(thread).toBeDefined();
		await mirror.apply(OWNER, { method: 'room_update', params: { left: [{ room_id: '5000' }] } });
		expect(store.remote!.mirror().rooms[0]).toMatchObject({ stopped: ['5000'] });
		expect(store.remote!.mirror().rooms[0].unshared).toBeUndefined();
		let logId = 6_000;
		const message = (roomId: string, messageId: string) => mirror.apply(OWNER, { method: 'message', params: {
			message_id: messageId, log_id: String(++logId), room_id: roomId, from: { user_id: 'carol', name: 'Carol' }, body: { text: messageId },
		} });
		await message('5000', 'in-thread');
		await message('ops', 'in-room');
		expect(store.remote!.copyOf(OWNER, 'in-thread')).toBeUndefined();
		expect(store.remote!.copyOf(OWNER, 'in-room')).toBeDefined();
		// A write in the stopped thread is refused here, before the owner is dialed.
		await expect(mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id: 'w1', method: 'message', params: { room_id: thread, body: { text: 'x' } } }, () => false))
			.rejects.toMatchObject({ name: 'denied' });
		// So is an attachment anywhere in a mirror room.
		await expect(mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id: 'w2', method: 'message', params: { room_id: 'general', body: { text: 'x', embeds: [{ kind: 'upload' }] } } }, () => false))
			.rejects.toMatchObject({ name: 'invalid_params' });
		await mirror.apply(OWNER, { method: 'room_update', params: { updated: [{ room_id: '5000', parent_room_id: 'ops', title: 'Plans v2', log_id: '5000' }] } });
		expect(store.rooms.get(thread)?.title).toBe('Plans');
	});
});

// Shared editing (ext:editors) does not cross the link.
it('a mirror refuses ext.editors in a mirror room, and a save of another\'s copy, before the owner is dialed', async () => {
	await mirrorOf('mirror-editors', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob');
		mirror.noteSent(OWNER, { id: 'bob-1', user_id: 'bob', method: 'message', owner_room: 'ops', at: Date.now() });
		await mirror.apply(OWNER, { method: 'message', params: { message_id: '900', log_id: '900', room_id: 'ops', from: BOB_THERE, body: { text: 'mine' } } });
		await mirror.apply(OWNER, { method: 'message', params: { message_id: '901', log_id: '901', room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, body: { text: 'Carol\'s' } } });
		const mine = store.remote!.copyOf(OWNER, '900')!.messageId;
		const carols = store.remote!.copyOf(OWNER, '901')!.messageId;
		const write = (params: Record<string, unknown>) => mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id: 'w', method: 'message', params }, () => false);
		const ext = { editors: { 'body.text': 'mentioned' } };
		const fetched = vi.spyOn(globalThis, 'fetch');
		try {
			for (const params of [{ room_id: 'general', body: { text: 'shared' }, ext }, { room_id: 'general', message_id: mine, body: { text: 'shared' }, ext }]) {
				await expect(write(params)).rejects.toMatchObject({ name: 'invalid_params', message: 'Shared editing does not reach other servers yet' });
			}
			await expect(write({ room_id: 'general', message_id: carols, body: { text: 'Bob\'s' } })).rejects.toMatchObject({ name: 'denied' });
			expect(fetched).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}
		// A local room's ext.editors is the server's.
		expect(await write({ room_id: 'elsewhere', body: { text: 'shared' }, ext })).toBe(false);
	});
});

it('a mirror tells the members of a room or thread whose owner stopped sharing it, in a logged ~room notice', async () => {
	const broadcasts: Array<Record<string, any>> = [];
	await mirrorOf('mirror-stopped-notice', async (mirror, store, state) => {
		await mirror.apply(OWNER, { method: 'room_update', params: { updated: [{ room_id: '5000', parent_room_id: 'ops', title: 'Plans', log_id: '5000' }] } });
		const thread = store.remote!.mirror().rooms[0].threads['5000'];
		/** The ~room notices logged in `roomId`, oldest first. */
		const logged = (roomId: string) => state.storage.sql.exec<{ record_json: string }>("SELECT record_json FROM records WHERE room_id = ? AND kind = 'message' ORDER BY log_id", roomId).toArray()
			.map((row) => JSON.parse(row.record_json)).filter((record) => record.from?.user_id === '~room').map((record) => [record.from.name, record.body.text]);
		/** Those, once `count` of them are (each is posted in a mutation of its own, queued after the record's). */
		const notices = async (roomId: string, count = 1) => {
			await eventually(`${count} notices in ${roomId}`, () => logged(roomId).length >= count, 1_000).catch(() => undefined);
			await new Promise((resolve) => setTimeout(resolve, 20));
			return logged(roomId);
		};
		// The owner took the link out of its thread: only the mirror thread stops, and says so.
		await mirror.apply(OWNER, { method: 'room_update', params: { left: [{ room_id: '5000' }] } });
		expect(await notices(thread)).toEqual([['Plans', 'This thread no longer mirrors a.example, which stopped sharing it with this server.']]);
		expect(await notices('general', 0)).toEqual([]);
		// Then out of its room.
		await mirror.apply(OWNER, { method: 'room_update', params: { left: [{ room_id: 'ops' }] } });
		expect(store.remote!.mirror().rooms[0].unshared).toBe(true);
		expect(await notices('general')).toEqual([['General', 'This room no longer mirrors a.example, which stopped sharing it with this server.']]);
		// Its members get it as any message.
		expect(broadcasts.some((record) => record.method === 'message' && record.params.room_id === 'general' && record.params.from.user_id === '~room')).toBe(true);
		// Told once: another leave of a room already stopped says nothing more.
		await mirror.apply(OWNER, { method: 'room_update', params: { left: [{ room_id: 'ops' }] } });
		expect(await notices('general', 2)).toHaveLength(1);
	}, { broadcastRecord: (record) => { broadcasts.push(record as unknown as Record<string, any>); } });
});

it('a mirror sends a rename made while disconnected on its next connection', async () => {
	await mirrorOf('mirror-rename', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob');
		store.rooms.changeMembership({ userId: 'bob', roomId: 'general', join: true, ipKey: 'ip', system: true });
		// What an earlier version kept of the names it sent: nothing reads it now.
		await state.storage.put(`remote-own:${OWNER}|bob`, { id: 'bob@demo.test', name: 'Bobby', sent: true });
		// Queued by an earlier version, which kept names apart, or by this one.
		const old = JSON.parse(JSON.stringify(store.remote!.mirror()));
		old.servers[OWNER].renames = ['bob'];
		store.remote!.setMirror(old);
		expect(openStore(state, { remote: true }).remote!.mirror().servers[OWNER]).toEqual({ ...old.servers[OWNER], renames: undefined, memberships: [{ user_id: 'bob', id: 'bob:name:0' }] });
		mirror.onProfile('bob');
		expect(store.remote!.mirror().servers[OWNER].memberships).toMatchObject([{ user_id: 'bob' }]);
		const owner = standIn((frame) => (frame.method === 'me' ? { you: { user_id: 'bob@demo.test', name: 'Bob' } } : {}));
		try {
			const connection = await LinkConnection.open(OWNER, 't');
			mirror.sessions.set(OWNER, { server: OWNER, connection, inflight: 0 });
			await mirror.flushQueue(OWNER);
			expect(owner.requests.filter((frame) => frame.method === 'me').map((frame) => frame.params)).toEqual([{ ext: { remote: { user_id: 'bob', name: 'Bob' } } }]);
			expect(store.remote!.mirror().servers[OWNER].memberships).toBeUndefined();
			expect(await state.storage.get(`remote-own:${OWNER}|bob`)).toEqual({ id: 'bob@demo.test', name: 'Bobby', sent: true });
			connection.close();
		} finally { vi.restoreAllMocks(); }
	});
});

it('a mirror reads from the owner\'s history bound once it has passed its place', async () => {
	await mirrorOf('mirror-bound', async (mirror, store) => {
		const afters: string[] = [];
		standIn((frame) => {
			afters.push(frame.params.after);
			// The log now starts at 500: what this mirror had not read below it is gone.
			return { latest_log_id: '600', history_log_id: '500', ...(frame.params.after === '500' ? { first_log_id: '600', last_log_id: '600' } : {}), messages: [], more: false };
		});
		try {
			const connection = await LinkConnection.open(OWNER, 't');
			await mirror.catchUp(OWNER, connection);
			expect(afters).toEqual(['11', '500']);
			expect(store.remote!.mirror().servers[OWNER].cursor).toBe(600);
			connection.close();
		} finally { vi.restoreAllMocks(); }
	}, {}, 10);
});

it('a mirror whose owner closes during the sign-in fails the dial with the owner\'s reason', async () => {
	await mirrorOf('mirror-dial', async (mirror) => {
		const pair = new WebSocketPair();
		const owner = pair[1];
		owner.accept();
		owner.addEventListener('message', (event) => {
			if (JSON.parse(String(event.data)).method === 'auth') owner.close(1001, 'going away');
		});
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
			setTimeout(() => owner.send(JSON.stringify({ method: 'server', params: { apron: 11 } })), 0);
			return new Response(null, { status: 101, webSocket: pair[0] });
		});
		try {
			await expect(mirror.ensure(OWNER)).rejects.toThrow(/^sign-in failed: connection (closed|failed)/);
		} finally { vi.restoreAllMocks(); }
	});
});

it('a link\'s connection outlives its dial\'s timeout', async () => {
	standIn(() => ({}));
	try {
		const connection = await LinkConnection.open(OWNER, 't', { timeoutMs: 50 });
		// The fetch's signal stays bound to the WebSocket it upgraded to: aborted, it would close it.
		const signal = vi.mocked(globalThis.fetch).mock.calls[0][1]?.signal;
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(signal?.aborted).toBe(false);
		expect(connection.open).toBe(true);
		connection.close();
	} finally { vi.restoreAllMocks(); }
});

it('a mirror\'s webhook answers the owner\'s verification, checks each call\'s signature, and answers 410 for a URL it no longer serves', async () => {
	const key = await importWebhookSigningKey('whsk_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=');
	await mirrorOf('mirror-wake', async (mirror, store) => {
		const state = store.remote!.mirror();
		state.servers[OWNER] = { ...state.servers[OWNER], endpoint_id: 'wh_test', keys: [key.publicText] };
		store.remote!.setMirror(state);
		const path = await wakeKey(OWNER);
		const signed = async (body: string, extra: Record<string, string> = {}, at = Math.floor(Date.now() / 1_000)) => new Headers({
			'webhook-id': 'msg_1', 'webhook-timestamp': String(at), 'webhook-signature': await signWebhook([key], 'wh_test', 'msg_1', at, body), ...extra,
		});
		// The verification: answered with the owner's key and the registration's endpoint_id, which the owner checks.
		const verification = await mirror.wake(path, await signed('{}', { 'webhook-challenge': 'Y2hhbGxlbmdl' }), '{}');
		expect(verification.status).toBe(200);
		expect(await checkVerificationResponse([key], 'wh_test', 'Y2hhbGxlbmdl', verification.headers.get('webhook-challenge-response'))).toBe(true);
		// A call with a signature that does not verify, or too old, is refused.
		expect((await mirror.wake(path, await signed('{"a":1}'), '{"a":2}')).status).toBe(401);
		expect((await mirror.wake(path, await signed('{}', {}, Math.floor(Date.now() / 1_000) - 3_600), '{}')).status).toBe(401);
		// A signed call is answered 204, and the mirror reads the owner.
		const dialed = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('no', { status: 503 }));
		try {
			expect((await mirror.wake(path, await signed('{}'), '{}')).status).toBe(204);
			for (let i = 0; i < 50 && !dialed.mock.calls.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
			expect(dialed).toHaveBeenCalled();
		} finally { vi.restoreAllMocks(); }
		// A key it does not serve: 410, which removes the registration on the owner.
		expect((await mirror.wake('AAAAAAAAAAAAAAAA', await signed('{}'), '{}')).status).toBe(410);
		// Nor one whose token /remote revoke forgot, signed as it is.
		const revoked = store.remote!.mirror();
		revoked.servers[OWNER].token = '';
		store.remote!.setMirror(revoked);
		expect((await mirror.wake(path, await signed('{}'), '{}')).status).toBe(410);
	});
});

it('a mirror registers its webhook wherever the owner offers webhooks, and one that stays connected removes its own', async () => {
	const key = await importWebhookSigningKey('whsk_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=');
	// An owner that lists no `records` (it lets only links use it) and no `thin`.
	const push = { push: { webhook: { signature_keys: [key.publicText], triggers: ['mentions', 'replies'], modes: ['full'] } } };
	const answer = (frame: Record<string, any>) => {
		if (frame.method === 'push_register') return { endpoint_id: 'wh_mirror' };
		if (frame.method === 'room_list') return { joined: [{ room_id: 'ops' }] };
		if (frame.method === 'history') return { latest_log_id: '1', history_log_id: '1', messages: [], more: false };
		return {};
	};
	const connect = async (mirror: Internals, requests: Array<Record<string, any>>) => {
		try {
			await mirror.ensure(OWNER);
			return requests.filter((frame) => frame.method === 'push_register' || frame.method === 'push_unregister').map((frame) => [frame.method, frame.params]);
		} finally {
			(mirror.sessions.get(OWNER) as { connection?: LinkConnection } | undefined)?.connection?.close();
			vi.restoreAllMocks();
		}
	};
	await mirrorOf('mirror-webhook-any', async (mirror, store) => {
		const owner = standIn(answer, push);
		expect(await connect(mirror, owner.requests)).toEqual([
			['push_register', { kind: 'webhook', url: `https://demo.test/remote/wake/${await wakeKey(OWNER)}`, triggers: ['records'], mode: 'thin' }],
		]);
		expect(store.remote!.mirror().servers[OWNER]).toMatchObject({ endpoint_id: 'wh_mirror', keys: [key.publicText] });
	});
	// No linger: it stays connected, and removes what an earlier start registered, which the owner would call for each record.
	await mirrorOf('mirror-webhook-off', async (mirror) => {
		const owner = standIn(answer, push);
		expect(await connect(mirror, owner.requests)).toEqual([['push_unregister', { kind: 'webhook' }]]);
	}, { lingerMs: 0 });
	// An owner that offers no webhook is sent neither.
	await mirrorOf('mirror-webhook-none', async (mirror) => {
		const owner = standIn(answer);
		expect(await connect(mirror, owner.requests)).toEqual([]);
	}, { lingerMs: 0 });
});

/** Bob as an owner has him: this server's user, by its remote. */
const BOB_THERE = { user_id: 'bob@demo.test', name: 'Bob', ext: { remote: { server: SELF, user_id: 'bob' } } };

/**
 * A stand-in owner that takes this mirror's forwarded writes: each sends
 * its record first (log IDs from `nextLogId`), then its result, as an owner does.
 * A `message` whose text is `drop` is taken, and the connection closes
 * before its record or result is sent.
 */
function ownerTakingWrites(nextLogId: () => number): { requests: Array<Record<string, any>>; close(): void } {
	let next = 0;
	const owner = standIn((frame, send) => {
		const params = frame.params;
		if (frame.method === 'room_list') return { joined: [{ room_id: 'ops' }] };
		if (frame.method === 'history') return { latest_log_id: '100', history_log_id: '1', more: false, messages: [] };
		if (frame.method === 'me') return { you: BOB_THERE };
		if (frame.method === 'message') {
			const messageId = params.message_id ?? `sent-${++next}`;
			if (params.body?.text === 'drop') {
				owner.close();
				return undefined;
			}
			send({ method: 'message', params: { message_id: messageId, log_id: String(nextLogId()), room_id: params.room_id ?? 'ops', from: BOB_THERE, ...(params.deleted ? { deleted: true } : { body: params.body }) } });
			return { message_id: messageId };
		}
		if (frame.method === 'reactions') {
			send({ method: 'reactions', params: { message_id: params.message_id, room_id: 'ops', log_id: String(nextLogId()), reactions: [{ from: BOB_THERE, emojis: params.emojis }] } });
			return {};
		}
		return {};
	});
	return owner;
}

it('a mirror writes as its own users only what it sent, and an owner\'s delete of their copies', async () => {
	const replies: Array<Record<string, unknown>> = [];
	await mirrorOf('mirror-attribution', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob', ['admin']);
		addUser(state, 'dave', 'Dave');
		const warned = vi.spyOn(console, 'warn');
		let logId = 100;
		const owner = ownerTakingWrites(() => ++logId);
		const bob = { userId: 'bob', tier: 'registered', ipKey: 'ip' };
		const text = (copy: string) => { const snapshot = snapshotOf(state, copy)!; return snapshot.deleted ? 'deleted' : snapshot.body!.text; };
		const bobsSet = (copy: string) => state.storage.sql.exec<{ emojis_json: string }>("SELECT emojis_json FROM reaction_state WHERE message_id = ? AND user_id = 'bob'", copy).toArray().map((row) => JSON.parse(row.emojis_json));
		const leftOut = () => warned.mock.calls.map((call) => JSON.parse(String(call[0]))).filter((entry) => entry.event === 'remote_unsent_left_out').map((entry) => entry.kind);
		const forged = (params: Record<string, unknown>) => mirror.apply(OWNER, { method: 'message', params: { log_id: String(++logId), room_id: 'ops', ...params } });
		try {
			// Bob's own message, sent through the link: its record writes the copy, as Bob, and answers him with it.
			expect(await mirror.forward({}, bob, { id: 'post', method: 'message', params: { room_id: 'general', body: { text: 'hello' } } }, () => true)).toBe(true);
			const copy = store.remote!.copyOf(OWNER, 'sent-1')!.messageId;
			expect(replies.at(-1)).toEqual({ message_id: copy });
			expect(snapshotOf(state, copy)!.from.user_id).toBe('bob');
			expect(store.remote!.mirror().servers[OWNER].sent).toBeUndefined();

			// The owner writes as Bob, an admin here, and as Dave, what this mirror never sent: a message, an edit, a reaction set.
			await forged({ message_id: 'forged-1', from: BOB_THERE, body: { text: 'as Bob' } });
			await forged({ message_id: 'forged-2', from: { user_id: 'dave@demo.test', name: 'Dave', ext: { remote: { server: SELF, user_id: 'dave' } } }, body: { text: 'as Dave' } });
			await forged({ message_id: 'sent-1', from: BOB_THERE, body: { text: 'edited by the owner' } });
			await mirror.apply(OWNER, { method: 'reactions', params: { message_id: 'sent-1', room_id: 'ops', log_id: String(++logId), reactions: [{ from: BOB_THERE, emojis: ['👎'] }] } });
			// None is written, and each is logged.
			expect(store.remote!.copyOf(OWNER, 'forged-1')).toBeUndefined();
			expect(store.remote!.copyOf(OWNER, 'forged-2')).toBeUndefined();
			expect(text(copy)).toBe('hello');
			expect(bobsSet(copy)).toEqual([]);
			expect(leftOut()).toEqual(['message', 'message', 'save', 'reactions']);

			// Bob's own edit and reaction, sent through the link, are written.
			await mirror.forward({}, bob, { id: 'save', method: 'message', params: { room_id: 'general', message_id: copy, body: { text: 'edited by Bob' } } }, () => true);
			expect(text(copy)).toBe('edited by Bob');
			await mirror.forward({}, bob, { id: 'react', method: 'reactions', params: { message_id: copy, emojis: ['👍'] } }, () => true);
			expect(bobsSet(copy)).toEqual([['👍']]);
			expect(reactionRecords(state, copy).at(-1)!.reactions).toEqual([{ from: { user_id: 'bob', name: 'Bob' }, emojis: ['👍'] }]);
			// The same set again in a later record is no change, and nothing to log.
			await mirror.apply(OWNER, { method: 'reactions', params: { message_id: 'sent-1', room_id: 'ops', log_id: String(++logId), reactions: [{ from: BOB_THERE, emojis: ['👍'] }] } });
			expect(leftOut()).toHaveLength(4);

			// A record read again changes nothing, and is not logged.
			await forged({ message_id: 'sent-1', from: BOB_THERE, body: { text: 'edited by Bob' } });
			expect(leftOut()).toHaveLength(4);
			// What Bob did not send changes nothing, even with no new words: a change of format or mentions alone,
			// and a move into a thread of the room, all the owner writing as him.
			await mirror.apply(OWNER, { method: 'room_update', params: { updated: [{ room_id: '5000', parent_room_id: 'ops', title: 'Plans', log_id: String(++logId) }] } });
			const thread = store.remote!.mirror().rooms[0].threads['5000'];
			await forged({ message_id: 'sent-1', from: BOB_THERE, body: { text: 'edited by Bob', format: 'markdown' } });
			await forged({ message_id: 'sent-1', from: BOB_THERE, body: { text: 'edited by Bob', mentions: ['carol'] } });
			await forged({ message_id: 'sent-1', room_id: '5000', from: BOB_THERE, body: { text: 'edited by Bob' } });
			expect(snapshotOf(state, copy)).toMatchObject({ room_id: 'general', body: { text: 'edited by Bob', format: 'plain' } });
			expect(snapshotOf(state, copy)!.body!.mentions).toBeUndefined();
			expect(leftOut()).toHaveLength(7);

			// The owner's moderator deletes Bob's message: moderation there, which reaches the copy without a write of Bob's.
			await forged({ message_id: 'sent-1', from: BOB_THERE, deleted: true });
			expect(text(copy)).toBe('deleted');
			// A restore (a save onto the tombstone) Bob did not send is left out, and logged.
			await forged({ message_id: 'sent-1', from: BOB_THERE, body: { text: 'edited by Bob' } });
			expect(text(copy)).toBe('deleted');
			expect(leftOut()).toHaveLength(8);
			// Bob's own restore and move, sent through the link, apply, each once.
			await mirror.forward({}, bob, { id: 'restore', method: 'message', params: { room_id: 'general', message_id: copy, body: { text: 'back again' } } }, () => true);
			expect(text(copy)).toBe('back again');
			await mirror.forward({}, bob, { id: 'move', method: 'message', params: { room_id: thread, message_id: copy, body: { text: 'back again' } } }, () => true);
			expect(snapshotOf(state, copy)).toMatchObject({ room_id: thread, body: { text: 'back again' } });
			expect(store.remote!.mirror().servers[OWNER].sent).toBeUndefined();
			await forged({ message_id: 'sent-1', room_id: 'ops', from: BOB_THERE, body: { text: 'back again' } });
			expect(snapshotOf(state, copy)!.room_id).toBe(thread);
			expect(leftOut()).toHaveLength(9);
			// Bob's own delete, sent through the link.
			await mirror.forward({}, bob, { id: 'delete', method: 'message', params: { room_id: thread, message_id: copy, deleted: true } }, () => true);
			expect(text(copy)).toBe('deleted');
			expect(leftOut()).toHaveLength(9);
			expect(store.remote!.mirror().servers[OWNER].sent).toBeUndefined();
		} finally {
			(mirror.sessions.get(OWNER) as { connection?: LinkConnection } | undefined)?.connection?.close();
			owner.close();
			vi.restoreAllMocks();
		}
	}, { reply: (_socket, _request, result) => { replies.push(result); } });
});

it('a mirror keeps the writes it sent until their records arrive, also across a restart', async () => {
	await mirrorOf('mirror-sent-restart', async (mirror, store, state, restart) => {
		addUser(state, 'bob', 'Bob');
		let logId = 100;
		const owner = ownerTakingWrites(() => ++logId);
		try {
			// The owner takes Bob's message, and the connection closes before its record comes: Bob is told to try again.
			const sending = mirror.forward({}, { userId: 'bob', tier: 'registered', ipKey: 'ip' }, { id: 'post', method: 'message', params: { room_id: 'general', body: { text: 'drop' } } }, () => true);
			await expect(sending).rejects.toMatchObject({ name: 'retry_after' });
		} finally {
			owner.close();
			vi.restoreAllMocks();
		}
		expect(store.remote!.copyOf(OWNER, 'sent-1')).toBeUndefined();
		expect(store.remote!.mirror().servers[OWNER].sent).toMatchObject([{ user_id: 'bob', method: 'message', owner_room: 'ops' }]);
		// A new instance reads the record from the owner's history: it is Bob's, as this mirror sent it.
		const after = restart();
		const record = { message_id: 'sent-1', log_id: '101', room_id: 'ops', from: BOB_THERE, body: { text: 'drop' } };
		await after.mirror.apply(OWNER, { method: 'message', params: record });
		const copy = after.store.remote!.copyOf(OWNER, 'sent-1')!.messageId;
		expect(snapshotOf(state, copy)).toMatchObject({ from: { user_id: 'bob' }, body: { text: 'drop' } });
		expect(after.store.remote!.mirror().servers[OWNER].sent).toBeUndefined();
		// Once it came, another like it is not Bob's.
		await after.mirror.apply(OWNER, { method: 'message', params: { ...record, message_id: 'sent-2', log_id: '102' } });
		expect(after.store.remote!.copyOf(OWNER, 'sent-2')).toBeUndefined();
	});
});

it('a mirror keeps a write it sent for a week, as Go keeps its grants, and at most 64 of one user\'s', async () => {
	await mirrorOf('mirror-sent-week', async (mirror, store, state, restart) => {
		addUser(state, 'bob', 'Bob');
		addUser(state, 'dave', 'Dave');
		const day = 86_400_000;
		const sent = (id: string, at: number) => ({ id, user_id: 'bob', method: 'message' as const, owner_room: 'ops', at });
		// Two of Bob's messages: one sent three days ago (this mirror was away since), one eight days ago.
		const state0 = store.remote!.mirror();
		state0.servers[OWNER].sent = [sent('old', Date.now() - 8 * day), sent('away', Date.now() - 3 * day)];
		store.remote!.setMirror(state0);
		// A new instance reads the owner's log: the record of the one sent three days ago is Bob's.
		const after = restart();
		const record = (messageId: string, logId: string) => ({ method: 'message', params: { message_id: messageId, log_id: logId, room_id: 'ops', from: BOB_THERE, body: { text: messageId } } });
		await after.mirror.apply(OWNER, record('m-away', '201'));
		expect(snapshotOf(state, after.store.remote!.copyOf(OWNER, 'm-away')!.messageId)?.from.user_id).toBe('bob');
		// Past a week, the other is not: another record like it is left out.
		await after.mirror.apply(OWNER, record('m-old', '202'));
		expect(after.store.remote!.copyOf(OWNER, 'm-old')).toBeUndefined();

		// Dave's one write, then 70 of Bob's: Bob keeps his newest 64, and Dave's stays.
		after.mirror.noteSent(OWNER, { id: 'dave-1', user_id: 'dave', method: 'message', owner_room: 'ops', at: Date.now() });
		for (let n = 0; n < 70; n += 1) after.mirror.noteSent(OWNER, sent(`bob-${n}`, Date.now()));
		const kept = after.store.remote!.mirror().servers[OWNER].sent!;
		expect(kept.filter((entry) => entry.user_id === 'bob').map((entry) => entry.id)).toEqual(Array.from({ length: 64 }, (_, n) => `bob-${n + 6}`));
		expect(kept.map((entry) => entry.id)).toContain('dave-1');
	});
});

it('a mirror changes a copy only as its author, and a snapshot it leaves out keeps no later one out', async () => {
	await mirrorOf('mirror-author', async (mirror, store, state) => {
		addUser(state, 'boss', 'Boss', ['admin']);
		const warned = vi.spyOn(console, 'warn');
		try {
			const snapshot = (logId: number, from: Record<string, unknown>, fields: Record<string, unknown>) => mirror.apply(OWNER, { method: 'message', params: {
				message_id: '900', log_id: String(logId), room_id: 'ops', from, ...fields,
			} });
			const text = () => { const copy = snapshotOf(state, store.remote!.copyOf(OWNER, '900')!.messageId)!; return copy.deleted ? 'deleted' : copy.body!.text; };
			const leftOut = () => warned.mock.calls.map((call) => JSON.parse(String(call[0]))).filter((entry) => entry.event === 'remote_not_author_left_out');
			await snapshot(5_001, { user_id: 'carol', name: 'Carol' }, { body: { text: 'by Carol' } });
			expect(text()).toBe('by Carol');
			// The owner's snapshots of Carol's message from another of its users, and from this server's admin (a delete): neither is Carol's copy's.
			await snapshot(5_002, { user_id: 'dave', name: 'Dave' }, { body: { text: 'by Dave' } });
			await snapshot(5_003, { user_id: 'boss@demo.test', name: 'Boss', ext: { remote: { server: SELF, user_id: 'boss' } } }, { deleted: true });
			expect(text()).toBe('by Carol');
			expect(leftOut().map((entry) => [entry.user_id, entry.author_id])).toEqual([['dave@a.example', 'carol@a.example'], ['boss', 'carol@a.example']]);
			// Left out, a snapshot is not seen: Carol's, even one older than it read after it (as a room's records read again are), still changes her copy.
			await snapshot(5_005, { user_id: 'dave', name: 'Dave' }, { body: { text: 'by Dave again' } });
			await mirror.copyMessage(OWNER, { message_id: '900', log_id: '5004', room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, body: { text: 'edited by Carol' } } as unknown as MessageSnapshot);
			expect(text()).toBe('edited by Carol');
			// The owner's moderator's delete keeps Carol's `from`: it reaches her copy.
			await snapshot(5_006, { user_id: 'carol', name: 'Carol' }, { deleted: true });
			expect(text()).toBe('deleted');
			expect(leftOut()).toHaveLength(3);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

it('a mirror room\'s links leave out the link to the owner that hosts it: it has links only when shared on', async () => {
	await mirrorOf('mirror-links', async (mirror, store) => {
		const links = () => (store.rooms.get('general')?.ext?.remote as Record<string, unknown> | undefined)?.links;
		// This server's link for the owner (for rooms it shares there) is in the mirror room of the owner's room.
		store.remote!.createLink({ server: OWNER, name: cleanName('Link bot for a.example'), roomId: 'general', now: Date.now(), ipKey: 'ip' });
		await mirror.syncLinks('general');
		expect(links()).toBeUndefined();
		// Another server's link shares it on.
		store.remote!.createLink({ server: 'wss://c.example/ws', name: cleanName('Link bot for c.example'), roomId: 'general', now: Date.now(), ipKey: 'ip' });
		await mirror.syncLinks('general');
		expect(links()).toEqual(['wss://c.example/ws']);
	});
});

it('a mirror forgets a copy that history retention discards', async () => {
	await mirrorOf('mirror-retention', async (mirror, store, state) => {
		let logId = 7_000;
		const owner = (messageId: string, fields: Record<string, unknown>) => mirror.copyMessage(OWNER, {
			message_id: messageId, log_id: String(++logId), room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, ...fields,
		} as unknown as MessageSnapshot);
		const copies = () => state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM remote_copies').one().n;
		await owner('old-1', { body: { text: 'old one' } });
		await owner('old-2', { body: { text: 'old two' } });
		const first = store.remote!.copyOf(OWNER, 'old-1')!.messageId;
		expect(copies()).toBe(2);
		// Past retention (30 days here): the copies leave history, and their rows go with them.
		const later = Date.now() + 31 * 86_400_000;
		for (let runs = 0; runs < 10 && store.lifecycle.runCleanup(later).did_work; runs += 1);
		expect(snapshotOf(state, first)).toBeUndefined();
		expect(copies()).toBe(0);
		expect(store.remote!.copyOf(OWNER, 'old-1')).toBeUndefined();
		// A reply to a discarded original is copied without its reply_to (which could name no copy here).
		await owner('new-1', { body: { text: 'about that' }, reply_to: { message_id: 'old-2' } });
		const reply = snapshotOf(state, store.remote!.copyOf(OWNER, 'new-1')!.messageId)!;
		expect(reply.body?.text).toBe('about that');
		expect(reply.reply_to).toBeUndefined();
		// The owner's later save of a discarded original makes a new copy.
		await owner('old-1', { body: { text: 'old one, edited' } });
		const again = store.remote!.copyOf(OWNER, 'old-1')!.messageId;
		expect(again).not.toBe(first);
		expect(snapshotOf(state, again)?.body?.text).toBe('old one, edited');
	}, {}, 0, 0, { historyHotRecords: 0, retentionMs: 30 * 86_400_000 });
});

it('a mirror keeps a copy\'s reply, and maps its user\'s reply, to a copy that left this SQLite, as history serves it', async () => {
	const below = new Map<string, { server: string; originalId: string }>();
	const asked: string[] = [];
	await mirrorOf('mirror-older-reply', async (mirror, store, state) => {
		addUser(state, 'bob', 'Bob');
		let logId = 8_000;
		const owner = (messageId: string, fields: Record<string, unknown>) => mirror.copyMessage(OWNER, {
			message_id: messageId, log_id: String(++logId), room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, ...fields,
		} as unknown as MessageSnapshot);
		const copyOf = (messageId: string) => store.remote!.copyOf(OWNER, messageId)!.messageId;
		const replyOf = (messageId: string) => snapshotOf(state, copyOf(messageId))!.reply_to?.message_id;
		await owner('old', { body: { text: 'old one' } });
		await owner('other', { body: { text: 'another' } });
		await owner('re', { body: { text: 'about that' }, reply_to: { message_id: 'old' } });
		await owner('re-2', { body: { text: 'about the other' }, reply_to: { message_id: 'other' } });
		const old = copyOf('old');
		expect(replyOf('re')).toBe(old);
		// The copy of `old` leaves this SQLite for D1: its row goes with its state (forgetCopy), history still serves it.
		state.storage.sql.exec('DELETE FROM remote_copies WHERE message_id = ?', old);
		below.set(old, { server: OWNER, originalId: 'old' });

		// The owner's edit of the reply keeps its reply_to, as a save resubmitting it unchanged does.
		await owner('re', { body: { text: 'about that, edited' }, reply_to: { message_id: 'old' } });
		expect(snapshotOf(state, copyOf('re'))!.body?.text).toBe('about that, edited');
		expect(replyOf('re')).toBe(old);
		// A reply that changed to a message with no copy here is copied without it: its old target still has its row.
		await owner('re-2', { body: { text: 'about something else' }, reply_to: { message_id: 'old' } });
		expect(replyOf('re-2')).toBeUndefined();
		// A new copy replying to it has none either: no row says which copy is its.
		await owner('re-3', { body: { text: 'late reply' }, reply_to: { message_id: 'old' } });
		expect(replyOf('re-3')).toBeUndefined();

		// Bob's reply here to the copy that left: its original, found below, goes to the owner.
		const out = (replyTo: string) => mirror.mapOut(OWNER, { id: 'x', method: 'message', params: { room_id: 'general', body: { text: 'me too' }, reply_to: { message_id: replyTo } } }, 'ops', { userId: 'bob', tier: 'registered', ipKey: 'ip' });
		expect((await out(old)).reply_to).toEqual({ message_id: 'old' });
		// A copy with its row needs no look below; a message found below that is another server's copy, or none, maps to nothing.
		expect((await out(copyOf('other'))).reply_to).toEqual({ message_id: 'other' });
		below.set('77', { server: 'ws://c.example/ws', originalId: 'c-1' });
		expect((await out('77')).reply_to).toBeUndefined();
		expect((await out('78')).reply_to).toBeUndefined();
		expect(asked).toEqual([old, '77', '78']);
	}, { olderOriginal: async (_client, messageId) => { asked.push(messageId); return below.get(messageId); } });
});

// Embeds are carried as embeds (the round's spec §3 and §3a): each as the owner sent it, `og` media included, with
// this server's embed_ids mapped from the owner's; the text is never changed; live text waits until it ends.
const EMBEDS_ON: Partial<StoreConfig> = {
	uploads: { ...UPLOAD_POLICY!, mediaOrigin: 'https://media.test' },
	liveText: { ...LIVE_TEXT_POLICY!, publicOrigin: 'https://demo.test', enabled: true },
};

it('a mirror carries an owner\'s embeds as embeds, og media included, with its own embed_ids, and the text unchanged', async () => {
	await mirrorOf('mirror-embeds', async (mirror, store, state) => {
		let logId = 9_000;
		const owner = (fields: Record<string, unknown>) => mirror.copyMessage(OWNER, {
			message_id: 'e1', log_id: String(++logId), room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, ...fields,
		} as unknown as MessageSnapshot);
		const upload = {
			embed_id: 'embed_1_0', kind: 'upload', title: 'cat.png', url: 'http://a.example/media/u/cat',
			og: { title: 'cat.png', image: { url: 'http://a.example/media/u/cat', type: 'image/png', width: 640, height: 480 } },
		};
		const iframe = { embed_id: 'embed_1_1', kind: 'iframe', title: 'Map', url: 'https://maps.example/embed?q=1', height: 300, og: { site_name: 'Maps' } };
		const html = { embed_id: 'embed_1_2', kind: 'html', title: 'Card', html: '<b>hi</b>' };
		const text = 'look at these, `[not a link]`';
		await owner({ body: { text, format: 'markdown', embeds: [upload, iframe, html] } });
		const copyId = store.remote!.copyOf(OWNER, 'e1')!.messageId;
		const copy = () => snapshotOf(state, copyId)!;
		const without = (embed: Record<string, unknown>) => { const { embed_id: _id, ...rest } = embed; return rest; };
		// The text as the owner sent it, and each embed as sent: the owner's url, og with its media (on no media host here), the kind's fields.
		expect(copy().body?.text).toBe(text);
		const first = copy().body!.embeds as Array<Record<string, unknown>>;
		expect(first.map(without)).toEqual([upload, iframe, html].map(without));
		// This server's own embed_ids, none of the owner's; no upload or live text started here.
		const ids = first.map((embed) => embed.embed_id as string);
		expect(new Set(ids).size).toBe(3);
		for (const id of ids) expect(id).toMatch(/^embed_\d+_\d$/);
		expect(ids).not.toContain('embed_1_0');
		expect(state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM uploads').one().n).toBe(0);

		// The owner's save leaves out the iframe and adds a link preview: the iframe goes, the others keep their embed_ids.
		const preview = { embed_id: 'embed_9_1', kind: 'link', url: 'https://example.org/post', og: { title: 'Post', image: { url: 'https://cdn.example.org/p.jpg' } } };
		await owner({ body: { text: 'look at these', embeds: [upload, html, preview] } });
		const second = copy().body!.embeds as Array<Record<string, unknown>>;
		expect(second.map(without)).toEqual([upload, html, preview].map(without));
		expect(second[0].embed_id).toBe(ids[0]);
		expect(second[1].embed_id).toBe(ids[2]);
		expect([...ids]).not.toContain(second[2].embed_id);
		// The owner's embed_ids map to this server's, with the copy.
		const mapping = JSON.parse(state.storage.sql.exec<{ embeds_json: string }>('SELECT embeds_json FROM remote_copy_embeds WHERE message_id = ?', copyId).one().embeds_json);
		expect(mapping).toEqual({ embed_1_0: ids[0], embed_1_2: ids[2], embed_9_1: second[2].embed_id });
		// The owner's upload, finished with a new url and og, is the same embed on the copy, updated.
		const done = { ...upload, url: 'http://a.example/media/u/cat2', og: { title: 'cat.png' } };
		await owner({ body: { text: 'look at these', embeds: [done, html, preview] } });
		const third = copy().body!.embeds as Array<Record<string, unknown>>;
		expect(third[0]).toEqual({ ...done, embed_id: ids[0] });
		// A delete takes them all, and its mapping with them.
		await owner({ deleted: true });
		expect(copy().deleted).toBe(true);
		expect(state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM remote_copy_embeds').one().n).toBe(0);
	}, {}, 0, 0, EMBEDS_ON);
});

it('a mirror carries an owner\'s live text and uploads only once they have ended', async () => {
	await mirrorOf('mirror-live', async (mirror, store, state) => {
		let logId = 9_500;
		const owner = (messageId: string, fields: Record<string, unknown>) => mirror.copyMessage(OWNER, {
			message_id: messageId, log_id: String(++logId), room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, ...fields,
		} as unknown as MessageSnapshot);
		const copy = (messageId: string) => { const found = store.remote!.copyOf(OWNER, messageId); return found ? snapshotOf(state, found.messageId) : undefined; };
		const live = { embed_id: 'embed_2_0', kind: 'terminal', title: 'build', url: 'https://a.example/live/t/x', og: { title: 'build', description: 'Terminal output. Open it to watch.' } };
		// A message that is a live terminal alone makes no copy until it ends.
		await owner('t1', { body: { text: '', embeds: [live] } });
		expect(copy('t1')).toBeUndefined();
		const ended = { ...live, output: 'ok\r\n' };
		await owner('t1', { body: { text: '', embeds: [ended] } });
		const terminal = copy('t1')!.body!.embeds as Array<Record<string, unknown>>;
		expect(terminal).toHaveLength(1);
		expect(terminal[0]).toMatchObject({ kind: 'terminal', url: live.url, output: 'ok\r\n', og: live.og });
		// An append streaming into its text: the copy has the text so far and no append, then the ended text.
		await owner('a1', { body: { text: 'Notes\n\n', format: 'markdown', embeds: [{ embed_id: 'embed_3_0', kind: 'append', url: 'https://a.example/live/a/y' }] } });
		expect(copy('a1')!.body).toMatchObject({ text: 'Notes\n\n', embeds: [] });
		await owner('a1', { body: { text: 'Notes\n\nall done', format: 'markdown' } });
		expect(copy('a1')!.body).toMatchObject({ text: 'Notes\n\nall done', embeds: [] });
		// An upload the owner has yet to write: the copy has the text alone, then the upload once it has its url.
		const pending = { embed_id: 'embed_4_0', kind: 'upload', title: 'dots.png' };
		await owner('u1', { body: { text: 'a file', embeds: [pending] } });
		expect(copy('u1')!.body).toMatchObject({ text: 'a file', embeds: [] });
		const written = { ...pending, url: 'https://a.example/media/u/dots', og: { title: 'dots.png' } };
		await owner('u1', { body: { text: 'a file', embeds: [written] } });
		const uploaded = copy('u1')!.body!.embeds as Array<Record<string, unknown>>;
		expect(uploaded).toHaveLength(1);
		expect(uploaded[0]).toMatchObject({ kind: 'upload', title: 'dots.png', url: written.url, og: written.og });
		// Nothing here started a live text, as nothing did an upload.
		expect(state.storage.sql.exec("SELECT value FROM _meta WHERE key = 'live_texts'").toArray().map((row) => JSON.parse(String(row.value)))).not.toContainEqual(expect.arrayContaining([expect.anything()]));
		expect(state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM uploads').one().n).toBe(0);
	}, {}, 0, 0, EMBEDS_ON);
});

it('a mirror removes an owner\'s users once its last mirror room of that owner stops, keeps their copies, and copies them anew', async () => {
	await mirrorOf('mirror-retire', async (mirror, store, state) => {
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		await mirror.copyMessage(OWNER, { message_id: '900', log_id: '1001', room_id: 'ops', from: { user_id: 'carol', name: 'Carol' }, body: { text: 'hello' } } as unknown as MessageSnapshot);
		await mirror.copyMember(OWNER, 'general', { user_id: 'carol', name: 'Carol' }, true);
		await mirror.copyMember(OWNER, 'general', { user_id: 'dave', name: 'Dave' }, true);
		const members = () => (store.rooms.members(['general'], 100).get('general') ?? []).map((member) => member.user_id);
		expect(members()).toEqual(expect.arrayContaining(['carol@a.example', 'dave@a.example']));
		const copy = store.remote!.copyOf(OWNER, '900')!.messageId;
		// The owner cannot be reached: the mirror room stops all the same, and with it the owner's users here.
		await mirror.unshare({}, boss, { id: 'unshare', method: 'command', params: {} } as never, 'general');
		await eventually('the owner\'s users to go', () => !store.remote!.user(OWNER, 'carol') && !store.remote!.user(OWNER, 'dave'));
		expect(members()).not.toEqual(expect.arrayContaining(['carol@a.example']));
		expect(members()).not.toContain('dave@a.example');
		expect(store.accounts.get('carol@a.example')).toBeNull();
		await eventually('the removal to finish', () => store.remote!.retiring().length === 0);
		// Its copy keeps its author.
		expect(snapshotOf(state, copy)!.from).toMatchObject({ user_id: 'carol@a.example', name: 'Carol' });
		// Mirrored again, the owner's users come back with the same user_ids.
		mirrorOps(store);
		await mirror.copyMember(OWNER, 'general', { user_id: 'carol', name: 'Carol' }, true);
		expect(store.remote!.user(OWNER, 'carol')?.userId).toBe('carol@a.example');
		expect(members()).toContain('carol@a.example');
	});
});

it('a mirror keeps an owner\'s users while another of its mirror rooms of that owner goes on', async () => {
	await mirrorOf('mirror-retire-kept', async (mirror, store, state) => {
		const boss = addUser(state, 'boss', 'Boss', ['admin']);
		const other = store.messages.mutate({ userId: 'boss', ipKey: 'ip', method: 'room_set', now: Date.now(), params: { title: 'Other' }, identity: { user_id: 'boss', tier: 'registered' } }).room!.room_id;
		const mirrored = store.remote!.mirror();
		mirrored.rooms.push({ room_id: other, server: OWNER, owner_room: 'ops2', start: 0, threads: {} });
		store.remote!.setMirror(mirrored);
		await mirror.copyMember(OWNER, 'general', { user_id: 'carol', name: 'Carol' }, true);
		await mirror.unshare({}, boss, { id: 'unshare', method: 'command', params: {} } as never, 'general');
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(store.remote!.user(OWNER, 'carol')?.userId).toBe('carol@a.example');
		expect(store.remote!.retiring()).toEqual([]);
	});
});

it('derives a remote user\'s user_id from its server and exact ID alone, readable where the ID is one as it is, as Go\'s aprond does', () => {
	const at = (exact: string, n = 1) => remoteUserIdCandidates(exact, 'wss://chat.example:8443/ws')[n - 1];
	expect(at('bob')).toBe('bob@chat.example:8443');
	expect(at('T0123:U0456')).toBe('T0123:U0456@chat.example:8443');
	expect(at('a b')).toBe('a_b-zbuhuc@chat.example:8443');
	expect(at('foo[bar')).toBe('foo_bar-aahtrx@chat.example:8443');
	expect(at('élodie')).toBe('_lodie-g25mey@chat.example:8443');
	expect(at('[bot]')).toBe('_bot_-szuwqd@chat.example:8443');
	// A plain one whose own is taken (another ignoring case, or one from before) takes the hashed form; nothing past it.
	expect(at('a_b', 2)).toBe('a_b-msh2tm@chat.example:8443');
	expect(at('a_b', 3)).toBeUndefined();
	expect(at('a b', 2)).toBeUndefined();
	// Cut to 256 bytes before the @, the hash kept.
	const long = at('a '.repeat(128))!;
	expect(long.split('@')[0]).toHaveLength(256);
	expect(long.split('@')[0]).toMatch(/^(a_)+a?-[a-z2-7]{6}$/);
});

it('gives the second of two remote users the same ignoring case the hashed form', async () => {
	await mirrorOf('mirror-folded-ids', async (mirror, store) => {
		await mirror.copyMember(OWNER, 'general', { user_id: 'Alice', name: 'Alice' }, true);
		await mirror.copyMember(OWNER, 'general', { user_id: 'alice', name: 'alice' }, true);
		expect(store.remote!.user(OWNER, 'Alice')?.userId).toBe('Alice@a.example');
		expect(store.remote!.user(OWNER, 'alice')?.userId).toBe('alice-fpmans@a.example');
	});
});

it('keeps the user_ids of remote users made before the derived ones, and gives the next the hashed form where its own is taken', async () => {
	await mirrorOf('mirror-legacy-ids', async (mirror, store) => {
		// Made by the scheme before, in order: `a b` took a_b@a.example.
		store.remote!.ensureUser({ server: OWNER, remoteId: 'a b', name: cleanName('a b'), now: Date.now(), ipKey: 'ip', candidates: ['a_b@a.example'] });
		await mirror.copyMember(OWNER, 'general', { user_id: 'a b', name: 'a b' }, true);
		await mirror.copyMember(OWNER, 'general', { user_id: 'a_b', name: 'a_b' }, true);
		expect(store.remote!.user(OWNER, 'a b')?.userId).toBe('a_b@a.example');
		expect(store.remote!.user(OWNER, 'a_b')?.userId).toBe('a_b-msh2tm@a.example');
	});
});

it('a mirror leaves out an owner\'s users past REMOTE_USERS, removing none', async () => {
	const warn = vi.spyOn(console, 'warn');
	await mirrorOf('mirror-user-cap', async (mirror, store) => {
		for (const name of ['carol', 'dave', 'erin']) await mirror.copyMember(OWNER, 'general', { user_id: name, name }, true);
		const members = (store.rooms.members(['general'], 100).get('general') ?? []).map((member) => member.user_id);
		expect(members).toEqual(expect.arrayContaining(['carol@a.example', 'dave@a.example']));
		expect(members).not.toContain('erin@a.example');
		expect(store.remote!.user(OWNER, 'erin')).toBeUndefined();
		expect(warn.mock.calls.map((call) => String(call[0])).some((line) => line.includes('remote_user_skipped') && line.includes('at their limit of 2'))).toBe(true);
	}, {}, 0, 0, { remoteUsersPerServer: 2 });
});

it('a mirror cuts an owner\'s user\'s name to this server\'s name limits, and follows its renames within them', async () => {
	await mirrorOf('mirror-name-limits', async (mirror, store) => {
		await mirror.copyMember(OWNER, 'general', { user_id: 'carol', name: 'Caroline Longname' }, true);
		expect(store.accounts.get('carol@a.example')?.name).toBe('Caroline');
		await mirror.apply(OWNER, { method: 'user', params: { new: { user_id: 'carol', name: 'Carol Shortname' } } });
		expect(store.accounts.get('carol@a.example')?.name).toBe('Carol Sh');
		expect(store.rooms.member('general', 'carol@a.example')).not.toBeNull();
	}, {}, 0, 0, { maxNameCodePoints: 8 });
});

it('takes the remote users that earlier versions counted as accounts out of the accounts, once', async () => {
	await mirrorOf('mirror-user-count', async (mirror, store, state, restart) => {
		await mirror.copyMember(OWNER, 'general', { user_id: 'carol', name: 'Carol' }, true);
		await mirror.copyMember(OWNER, 'general', { user_id: 'dave', name: 'Dave' }, true);
		const meta = (key: string) => state.storage.sql.exec<{ value: string }>('SELECT value FROM _meta WHERE key = ?', key).toArray()[0]?.value;
		const accounts = Number(meta('identity_count'));
		expect(JSON.parse(meta('remote_user_counts')!)).toEqual({ [OWNER]: 2 });
		// As an object from before the count kept them: no count, and both among the accounts.
		state.storage.sql.exec("DELETE FROM _meta WHERE key = 'remote_user_counts'");
		state.storage.sql.exec("UPDATE _meta SET value = ? WHERE key = 'identity_count'", String(accounts + 2));
		const again = restart();
		await again.mirror.copyMember(OWNER, 'general', { user_id: 'erin', name: 'Erin' }, true);
		expect(Number(meta('identity_count'))).toBe(accounts);
		expect(JSON.parse(meta('remote_user_counts')!)).toEqual({ [OWNER]: 3 });
		expect(again.store.remote!.user(OWNER, 'erin')?.userId).toBe('erin@a.example');
	});
});
