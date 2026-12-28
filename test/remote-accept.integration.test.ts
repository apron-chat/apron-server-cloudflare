import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';
import { eventually, FakeOwner, OWNER, SELF } from './helpers/mirror';

// The mirror's side of an owner that opens the link's connection (extension
// `ext:remote`, the recipe's Link connections): `/remote accept` makes an
// invite, the owner connects to this server's /ws and signs in with it, the
// roles swap, and this server reads and writes as on a connection it
// dialed, on a socket it can sleep on. The owner is a stand-in (FakeOwner).

const ADMIN_TOKEN = 'admin-token-0123456789abcdef';
let ips = 1;

afterEach(() => { vi.restoreAllMocks(); });

/** A whole server of its own, with ext:remote on (REMOTE_SELF is SELF in tests) and an admin token. */
async function server(name: string): Promise<DurableObjectStub> {
	const stub = env.DEMO.getByName(`${name}-${crypto.randomUUID()}`);
	await runInDurableObject(stub, (instance) => {
		const object = instance as unknown as { config: { adminToken?: string } };
		object.config = { ...object.config, adminToken: ADMIN_TOKEN };
	});
	return stub;
}

async function admin(stub: DurableObjectStub): Promise<Peer> {
	const peer = await open({ stub, ip: String(ips++).padStart(22, 'p'), origin: null });
	await peer.next();
	const reply = await request(peer, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN });
	expect(reply.result?.you?.user_id).toBe('admin');
	return peer;
}

let commands = 1;
async function command(peer: Peer, text: string, roomId = 'general'): Promise<{ frame: Frame; notice: string }> {
	const { frame, skipped } = await exchange(peer, `command-${commands++}`, 'command', { room_id: roomId, body: { text } });
	return { frame, notice: skipped.filter((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private').map((candidate) => candidate.params.body.text).join('\n') };
}

async function accept(peer: Peer): Promise<{ invite: string; token: string }> {
	const { frame, notice } = await command(peer, '/remote accept');
	expect(frame.result).toEqual({});
	const invite = notice.match(/`(apron:\?[^`]+)`/)![1];
	return { invite, token: new URLSearchParams(invite.slice('apron:?'.length)).get('token')! };
}

function mirrorState(stub: DurableObjectStub): Promise<any> {
	return runInDurableObject(stub, (instance) => JSON.parse(JSON.stringify((instance as any).store.remote.mirror())));
}

/** Waits until the async `check` holds, or fails naming `what`. */
async function waitFor(what: string, check: () => Promise<unknown>, ms = 5_000): Promise<void> {
	for (const end = Date.now() + ms; !await check(); await new Promise((resolve) => setTimeout(resolve, 20))) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
	}
}

const fromUser = (userId: string) => (frame: Frame) => frame.method === 'message' && frame.params.from?.user_id === userId;

it('mirrors the rooms of an owner that connects with an invite of /remote accept, on a socket it sleeps on', async () => {
	const stub = await server('accept');
	const owner = new FakeOwner();
	const dials = vi.mocked(globalThis.fetch);
	const boss = await admin(stub);
	try {
		const { invite, token } = await accept(boss);
		// This server's address and a token, and no room: the owner shares what it shares.
		expect(invite).toMatch(/^apron:\?server=wss:\/\/demo\.test\/ws&token=apron_link_[A-Za-z0-9_-]{43}$/);
		expect((await command(boss, '/remote list')).notice).toContain('1 invite of `/remote accept` not used yet');

		// The owner connects, and signs in with the token and its own address: the mirror answers with the owner as it knows it.
		const { reply, before } = await owner.dialIn(stub, token);
		expect(before[0].method).toBe('server');
		expect(reply.result).toEqual({ you: { user_id: 'a.example', name: 'a.example', ext: { remote: { server: OWNER } } } });
		// After the owner's server frame, the mirror reads as the link's client: the owner's log, its rooms, from its place.
		await eventually('the mirror room', () => owner.sent('history').length >= 2);
		const made = await until(boss, (frame) => frame.method === 'message' && /^Mirroring Ops from a\.example in room `/.test(frame.params.body?.text ?? ''));
		expect(made.frame.params.room_id).toBe('general');
		const roomId = made.frame.params.body.text.match(/`([^`]+)`/)[1];
		const joined = made.skipped.find((frame) => frame.method === 'room_update' && frame.params.joined?.some((room: any) => room.room_id === roomId));
		expect(joined!.params.joined.find((room: any) => room.room_id === roomId)).toMatchObject({ title: 'Ops', ext: { remote: { server: OWNER, room_id: 'ops' } } });
		expect(owner.sent('room_list')[0]).toEqual({ filter: 'joined' });
		const state = await mirrorState(stub);
		expect(state.accepts).toEqual([expect.objectContaining({ token, by: 'admin', room: 'general', server: OWNER })]);
		expect(state.servers[OWNER]).toMatchObject({ token, accepted: true });
		// No webhook: the owner connects when it has records.
		expect(owner.sent('push_register')).toEqual([]);
		// The admin joins there through the link, and the owner's members join here.
		await eventually('the admin\'s join there', () => owner.sent('room_join').some((params) => params.ext?.remote?.user_id === 'admin'));
		const listed = await command(boss, '/remote list');
		expect(listed.notice).toContain(`- Owner ${OWNER}: connects here; connected, by it`);

		// The owner's records come live, and the admin's write goes to the owner on the owner's connection.
		owner.post('ops', 'o1', 'hello from a');
		const copied = (await until(boss, fromUser('carol@a.example'))).frame;
		expect(copied.params).toMatchObject({ room_id: roomId, body: { text: 'hello from a' } });
		const written = await exchange(boss, 'post-1', 'message', { room_id: roomId, body: { text: 'hello from here' } });
		expect(written.frame.result?.message_id).toEqual(expect.any(String));
		expect(owner.sent('message').at(-1)).toMatchObject({ room_id: 'ops', body: { text: 'hello from here' }, ext: { remote: { user_id: 'admin' } } });

		// The object sleeps on the owner's connection, and wakes to its next record: no dial, nothing read again.
		const histories = owner.sent('history').length;
		await runInDurableObject(stub, (instance) => { (instance as any).remote.napped = true; });
		await evictDurableObject(stub);
		owner.post('ops', 'o2', 'after a nap');
		expect((await until(boss, fromUser('carol@a.example'))).frame.params.body.text).toBe('after a nap');
		// A new instance took the owner's socket up from its attachment.
		expect(await runInDurableObject(stub, (instance) => (instance as any).remote.napped)).toBeUndefined();
		await runInDurableObject(stub, (instance) => (instance as any).remote.onAlarm(Date.now()));
		const after = await exchange(boss, 'post-2', 'message', { room_id: roomId, body: { text: 'still here' } });
		expect(after.frame.result?.message_id).toEqual(expect.any(String));
		// Woken by its alarm instead, it finds the owner's connection before it would dial.
		await evictDurableObject(stub);
		await runInDurableObject(stub, (instance) => (instance as any).remote.onAlarm(Date.now()));
		expect((await command(boss, '/remote list')).notice).toContain(`- Owner ${OWNER}: connects here; connected, by it`);
		owner.post('ops', 'o3', 'after the alarm');
		expect((await until(boss, fromUser('carol@a.example'))).frame.params.body.text).toBe('after the alarm');
		expect(owner.sent('history').length).toBe(histories);
		expect(dials).not.toHaveBeenCalled();
		expect(owner.open.size).toBe(1);
	} finally {
		boss.close();
		owner.close();
	}
});

it('binds an invite of /remote accept to the address of its first sign-in, and revoke closes the owner\'s connection', async () => {
	const stub = await server('accept-bind');
	const owner = new FakeOwner();
	const boss = await admin(stub);
	try {
		const { token } = await accept(boss);
		// No address, this server's own, or one with the host and port of another server it links to: refused, and nothing bound.
		const refused = async (address: string | undefined) => {
			const peer = await open({ stub, ip: String(ips++).padStart(22, 'q'), origin: null });
			await peer.next();
			const answer = await request(peer, 'auth', 'auth', { scheme: 'token', token, ...(address ? { ext: { remote: { server: address } } } : {}) });
			peer.close();
			return answer.error;
		};
		expect(await refused(undefined)).toMatchObject({ code: -32602, message: 'ext.remote.server must be the owner\'s WebSocket address, ws:// or wss://' });
		expect(await refused(SELF)).toMatchObject({ code: -32001, message: 'ext.remote.server is this server\'s own address' });
		expect((await mirrorState(stub)).accepts[0].server).toBeUndefined();
		// The first sign-in binds it; another address is refused from then on, the same one still signs in.
		expect((await owner.dialIn(stub, token)).reply.result).toBeDefined();
		await eventually('the mirror room', () => owner.sent('history').length >= 2);
		expect(await refused('ws://b.example/ws')).toMatchObject({ code: -32001, message: 'Token is bound to another server' });
		const second = await accept(boss);
		expect(await (async () => {
			const peer = await open({ stub, ip: String(ips++).padStart(22, 'q'), origin: null });
			await peer.next();
			const answer = await request(peer, 'auth', 'auth', { scheme: 'token', token: second.token, ext: { remote: { server: 'wss://a.example/other' } } });
			peer.close();
			return answer.error;
		})()).toMatchObject({ code: -32001, message: `wss://a.example/other has the host and port of ${OWNER}, which this server links to already` });

		// /remote revoke drops the invite and closes the owner's connection; its token signs in no more.
		const [socket] = owner.open;
		let closed = false;
		socket.addEventListener('close', () => { closed = true; });
		const revoked = await command(boss, `/remote revoke ${OWNER}`);
		expect(revoked.notice).toContain(`This server no longer signs in to ${OWNER}, nor lets it sign in here as an owner`);
		await eventually('the owner\'s connection closed', () => closed);
		expect((await mirrorState(stub)).accepts.filter((entry: any) => entry.server === OWNER)).toEqual([]);
		expect((await owner.dialIn(stub, token)).reply.error).toMatchObject({ code: -32001 });
		expect((await command(boss, '/remote list')).notice).toContain(`- Owner ${OWNER}: this server connects; revoked`);
	} finally {
		boss.close();
		owner.close();
	}
});

it('dials an owner that connects here when it has a write and no connection, states its address, and keeps the owner\'s connection when it comes', async () => {
	const stub = await server('accept-swap');
	const owner = new FakeOwner();
	const boss = await admin(stub);
	try {
		const { token } = await accept(boss);
		const first = await owner.dialIn(stub, token);
		await eventually('the mirror room', () => owner.sent('history').length >= 2);
		const roomId = (await until(boss, (frame) => frame.method === 'message' && /^Mirroring Ops/.test(frame.params.body?.text ?? ''))).frame.params.body.text.match(/`([^`]+)`/)[1];
		// The owner closes its connection; the admin writes: the mirror dials the owner, signing in with the token and its own address.
		let gone = false;
		first.socket.addEventListener('close', () => { gone = true; });
		first.socket.close(1000, 'quiet');
		await eventually('the owner\'s close', () => gone);
		await waitFor('the mirror to see it', async () => !(await command(boss, '/remote list')).notice.includes('connected, by it'));
		const written = await exchange(boss, 'swap-1', 'message', { room_id: roomId, body: { text: 'dialed' } });
		expect(written.frame.result?.message_id).toEqual(expect.any(String));
		const auths = owner.requests.filter((frame) => frame.method === 'auth');
		expect(auths.at(-1)!.params).toEqual({ scheme: 'token', token, ext: { remote: { server: SELF } } });
		expect((await command(boss, '/remote list')).notice).toContain('connected, by this server');
		expect(owner.open.size).toBe(1);
		const [dialed] = owner.open;
		let dialedClosed = false;
		dialed.addEventListener('close', () => { dialedClosed = true; });
		// The owner connects again meanwhile: the mirror keeps the owner's connection, and closes its own.
		await owner.dialIn(stub, token);
		await eventually('the dialed connection closed', () => dialedClosed);
		await waitFor('the owner\'s connection kept', async () => (await command(boss, '/remote list')).notice.includes('connected, by it'));
		owner.post('ops', 'o3', 'on the owner\'s connection');
		expect((await until(boss, fromUser('carol@a.example'))).frame.params.body.text).toBe('on the owner\'s connection');
	} finally {
		boss.close();
		owner.close();
	}
});

it('makes a mirror room for each room the link joins later, on the owner\'s connection', async () => {
	const stub = await server('accept-join');
	const owner = new FakeOwner();
	const boss = await admin(stub);
	try {
		const { token } = await accept(boss);
		await owner.dialIn(stub, token);
		await until(boss, (frame) => frame.method === 'message' && /^Mirroring Ops/.test(frame.params.body?.text ?? ''));
		// The owner shares another room: the link's join comes live, with the room.
		owner.room('dev', { title: 'Dev', members: ['dave'], joined: false });
		const record = { log_id: String(owner.head + 1), room_id: 'dev', members: [{ user: { user_id: 'link_1', ext: { remote: { server: SELF } } }, joined: true }] };
		owner.rooms.get('dev')!.joined = true;
		owner.log.push({ kind: 'memberships', record });
		(owner as any).last += 1;
		for (const socket of owner.open) socket.send(JSON.stringify({ method: 'room_update', params: { joined: [{ room_id: 'dev', title: 'Dev', log_id: owner.rooms.get('dev')!.log_id, latest_log_id: record.log_id }], memberships: [record] } }));
		const made = await until(boss, (frame) => frame.method === 'message' && /^Mirroring Dev from a\.example in room `/.test(frame.params.body?.text ?? ''));
		expect(made.frame.params.room_id).toBe('general');
		const state = await mirrorState(stub);
		expect(state.rooms.map((room: any) => room.owner_room).sort()).toEqual(['dev', 'ops']);
		// Its members come with it.
		await waitFor('dave here', async () => (await mirrorState(stub)).rooms.every((room: any) => !room.filling));
	} finally {
		boss.close();
		owner.close();
	}
});

it('revoke leaves the owner\'s rooms on the owner\'s connection, and a new /remote accept goes on in the same room, names sent with each request', async () => {
	const stub = await server('accept-relink');
	const owner = new FakeOwner();
	// Erin never posts.
	owner.room('ops', { members: ['carol', 'erin'] });
	const boss = await admin(stub);
	const remotes = (roomId: string) => runInDurableObject(stub, (instance) => ((instance as any).store.rooms.members([roomId], 50).get(roomId) ?? []).map((member: any) => member.user_id).filter((userId: string) => userId.endsWith('@a.example')).sort());
	try {
		const first = await accept(boss);
		await owner.dialIn(stub, first.token);
		const made = await until(boss, (frame) => frame.method === 'message' && /^Mirroring Ops from a\.example in room `/.test(frame.params.body?.text ?? ''));
		const roomId = made.frame.params.body.text.match(/`([^`]+)`/)[1];
		await eventually('the admin\'s join there, with their name', () => owner.names.has('admin') && owner.sent('room_join').some((params) => params.ext?.remote?.user_id === 'admin'));
		owner.post('ops', 'o1', 'hello from a');
		expect((await until(boss, fromUser('carol@a.example'))).frame.params.room_id).toBe(roomId);
		await waitFor('the owner\'s members', async () => (await remotes(roomId)).length === 2);

		// The link leaves the owner's room on the connection the owner opened, then it closes.
		const [socket] = owner.open;
		let closed = false;
		socket.addEventListener('close', () => { closed = true; });
		await command(boss, `/remote revoke ${OWNER}`);
		await eventually('the link\'s leave there', () => owner.sent('room_leave').some((params) => params.room_id === 'ops' && params.ext === undefined));
		await eventually('the owner\'s connection closed', () => closed);
		await waitFor('carol to go', () => runInDurableObject(stub, (instance) => !(instance as any).store.remote.user(OWNER, 'carol')));

		// A new invite: the owner signs in with it, and the same mirror room goes on, with what came meanwhile.
		owner.post('ops', 'o2', 'while revoked');
		const second = await accept(boss);
		expect((await owner.dialIn(stub, second.token)).reply.result).toBeDefined();
		const copy = (await until(boss, fromUser('carol@a.example'))).frame;
		expect(copy.params).toMatchObject({ room_id: roomId, body: { text: 'while revoked' } });
		const state = await mirrorState(stub);
		expect(state.rooms.map((room: any) => [room.room_id, room.unshared])).toEqual([[roomId, undefined]]);
		expect(state.servers[OWNER]).toMatchObject({ token: second.token, accepted: true });
		// The owner's members are in it again, Erin too, with their names.
		await waitFor('the owner\'s members again', async () => (await remotes(roomId)).length === 2);
		expect(await remotes(roomId)).toEqual(['carol@a.example', 'erin@a.example']);
		expect(await runInDurableObject(stub, (instance) => (instance as any).store.accounts.get('erin@a.example')?.name)).toBe('erin');
		// The admin's next write carries their name; no `me` goes for it.
		await exchange(boss, 'post-again', 'message', { room_id: roomId, body: { text: 'back' } });
		const sentNames = (method: string) => owner.sent(method).filter((params) => params.ext?.remote?.user_id === 'admin').map((params) => params.ext.remote.name);
		expect(sentNames('message').at(-1)).toBe(owner.names.get('admin'));
		expect(sentNames('message').at(-1)).toBeTruthy();
		expect(sentNames('me')).toEqual([]);
	} finally {
		boss.close();
		owner.close();
	}
});
