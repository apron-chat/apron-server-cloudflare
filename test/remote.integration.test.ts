import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStore } from '../src/store';
import { verificationResponse, verifyWebhookSignature } from '../src/webhook';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';
import { sqliteIn } from './helpers/store';
import { cleanName } from '../src/content/user';

// The owner's side of extension `ext:remote` (recipes/trusted_federation.md):
// an admin's `/remote invite` binds a link account to a mirror server, which
// connects as it and writes as its own users (remote users here). The
// mirror's side is test/remote-mirror.test.ts, and the interop harness.

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const ADMIN_TOKEN = 'admin-token-0123456789abcdef';
const connect = () => open({ ip: `203.0.113.${nextIp++}`, origin: null });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
const DENIED = -32001;
const INVALID_PARAMS = -32602;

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

async function command(peer: Peer, id: string, text: string, roomId: string): Promise<{ frame: Frame; notice?: Frame; skipped: Frame[] }> {
	const { frame, skipped } = await exchange(peer, id, 'command', { room_id: roomId, body: { text } });
	const notice = skipped.find((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private');
	return { frame, notice, skipped };
}

/**
 * The admin in a new private room, and a link to `server` invited into it:
 * the link's connection, its user_id, and the invite notice's text.
 */
async function linked(server: string): Promise<{ admin: Peer; adminId: string; link: Peer; linkId: string; roomId: string; text: string }> {
	const { peer: admin, userId: adminId } = await freshAdmin();
	// A request id of its own: an accepted request id is deduplicated for a day (§1.2).
	const roomId = (await request(admin, unique('room'), 'room_set', { private: true })).result.room_id as string;
	const invited = await command(admin, 'invite', `/remote invite ${server}`, roomId);
	expect(invited.frame.result).toEqual({});
	const text: string = invited.notice!.params.body.text;
	const token = text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1];
	const { peer: link, you } = await signIn(token);
	return { admin, adminId, link, linkId: you.user_id, roomId, text };
}

/**
 * A new admin of its own, so each test's private rooms count against its
 * own limits: the `admin` user makes a token user and gives it the role.
 */
async function freshAdmin(): Promise<{ peer: Peer; userId: string }> {
	const root = (await signIn(ADMIN_TOKEN)).peer;
	const userId = unique('op');
	const made = await command(root, unique('make'), `/invite-token ${userId}`, 'general');
	const token = made.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1];
	expect((await command(root, unique('grant'), `/admin ${userId}`, 'general')).frame.result).toEqual({});
	root.close();
	return { peer: (await signIn(token)).peer, userId };
}

const messageFrom = (userId: string) => (frame: Frame) => frame.method === 'message' && frame.params.from?.user_id === userId;

it('/remote invite creates a link bound to the address, in the private room, with an A.4 link', async () => {
	const { admin, link, linkId, roomId, text } = await linked('WS://127.0.0.1:8081/ws');
	try {
		expect(linkId).toMatch(/^link_\d+$/);
		// The address is normalized (scheme and host lowercased), and the link names this server, the room and the token.
		expect(text).toContain(`To mirror this room on ws://127.0.0.1:8081/ws`);
		expect(text).toContain(`(\`${linkId}\`)`);
		// The invite, in a code span: this server, this room and a token of the link.
		expect(text).toMatch(new RegExp(`\n\`https://link\\.apron\\.chat/#server=wss://demo\\.test/ws&room=${roomId}&token=apron_invite_[A-Za-z0-9_-]{43}\``));
		// Signed in, the link is a bot in that private room only.
		const joined = await request(link, 'joined', 'room_list', { filter: 'joined' });
		expect(joined.result.joined.map((room: { room_id: string }) => room.room_id)).toEqual([roomId]);
		const me = await request(link, 'me', 'me', {});
		expect(me.result.you).toMatchObject({ user_id: linkId, roles: ['bot'] });
		// The admin saw it join.
		const members = await request(admin, 'members', 'room_list', { room_id: roomId, members: true });
		expect(members.result.joined[0].members.map((member: { user_id: string }) => member.user_id)).toContain(linkId);
		const listed = await command(admin, 'list', '/remote list', roomId);
		expect(listed.notice!.params.body.text).toContain(`- Shared with ws://127.0.0.1:8081/ws: link \`${linkId}\`, in \`${roomId}\``);
		// Bad addresses are refused.
		for (const address of ['http://127.0.0.1:8081/ws', 'ws://user@host/ws', 'chat.example', 'wss://demo.test/ws']) {
			expect((await command(admin, `bad-${address}`, `/remote invite ${address}`, roomId)).frame.error.code).toBe(INVALID_PARAMS);
		}
	} finally { admin.close(); link.close(); }
});

it('runs a link\'s message as a remote user that joins the room, and keeps ext.remote across saves', async () => {
	const server = 'ws://127.0.0.1:8081/ws';
	const { admin, link, roomId } = await linked(server);
	const remoteId = unique('carol');
	const shadowId = `${remoteId}@127.0.0.1:8081`;
	try {
		link.send({ id: 'post', method: 'message', params: {
			room_id: roomId, body: { text: 'hello from A' },
			ext: { remote: { user_id: remoteId, room_id: 'ops', message_id: '1724803599120' }, other: 1 },
		} });
		// The remote user's logged join, then the message, reach the room's members.
		const join = await until(admin, (frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id === shadowId);
		expect(join.frame.params.memberships[0].members[0]).toEqual({
			user: { user_id: shadowId, name: remoteId, ext: { remote: { server, user_id: remoteId } } }, joined: true,
		});
		const posted = (await until(admin, messageFrom(shadowId))).frame.params;
		expect(posted.from).toEqual({ user_id: shadowId, name: remoteId, ext: { remote: { server, user_id: remoteId } } });
		// The owner's copy names its author's server and user; room and message IDs a link sends are ignored.
		expect(posted.ext).toEqual({ remote: { server, user_id: remoteId }, other: 1 });
		const reply = await until(link, (frame) => frame.id === 'post');
		expect(reply.frame.result).toEqual({ message_id: posted.message_id });

		// The remote user is a member with the server-owned ext.remote.
		const members = await request(admin, 'members', 'room_list', { room_id: roomId, members: true });
		expect(members.result.joined[0].members.map((member: { user_id: string }) => member.user_id)).toContain(shadowId);
		const shadow = members.result.users.find((member: { user_id: string }) => member.user_id === shadowId);
		expect(shadow).toMatchObject({ user_id: shadowId, roles: [], ext: { remote: { server, user_id: remoteId } } });

		// A save as the remote user keeps from and the remote IDs; the link itself is not the author.
		const saved = await request(link, 'save', 'message', { message_id: posted.message_id, room_id: roomId, body: { text: 'edited on A' }, ext: { remote: { user_id: remoteId } } });
		expect(saved.result).toEqual({ message_id: posted.message_id });
		const edit = (await until(admin, (frame) => frame.method === 'message' && frame.params.message_id === posted.message_id && frame.params.body?.text === 'edited on A')).frame.params;
		expect(edit.from).toEqual(posted.from);
		expect(edit.ext.remote).toEqual({ server, user_id: remoteId });
		const notAuthor = await request(link, 'link-save', 'message', { message_id: posted.message_id, room_id: roomId, body: { text: 'as the link' } });
		expect(notAuthor.error.code).toBe(DENIED);
		// Another remote user is not the author either.
		const otherSave = await request(link, 'other-save', 'message', { message_id: posted.message_id, room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: unique('mallory') } } });
		expect(otherSave.error.code).toBe(DENIED);

		// A delete as the remote user is a tombstone, which carries no ext (§4.13).
		const deleted = await request(link, 'delete', 'message', { message_id: posted.message_id, room_id: roomId, deleted: true, ext: { remote: { user_id: remoteId } } });
		expect(deleted.result).toEqual({ message_id: posted.message_id });
		const tombstone = (await until(admin, (frame) => frame.method === 'message' && frame.params.message_id === posted.message_id && frame.params.deleted === true)).frame.params;
		expect(tombstone.from.user_id).toBe(shadowId);
		expect(tombstone).not.toHaveProperty('ext');

		// An act-as user_id must be a non-empty protocol id (two: a third invalid_params closes the connection).
		for (const [id, userId] of [['empty', ''], ['system', '~server']] as const) {
			const refused = await request(link, `bad-${id}`, 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: userId } } });
			expect(refused.error.code).toBe(INVALID_PARAMS);
		}
	} finally { admin.close(); link.close(); }
});

it('strips ext.remote from everyone but a link acting as a remote user', async () => {
	const { admin, adminId, link, linkId, roomId } = await linked('ws://127.0.0.1:8082/ws');
	const forged = { server: 'wss://b.example/ws', user_id: 'carol' };
	try {
		const posted = await exchange(admin, 'post', 'message', { room_id: roomId, body: { text: 'hi' }, ext: { remote: forged, kept: true } });
		const snapshot = posted.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === posted.frame.result.message_id)!.params;
		expect(snapshot.from).toEqual({ user_id: adminId, name: adminId });
		expect(snapshot.ext).toEqual({ kept: true });
		const me = await request(admin, 'me', 'me', { ext: { remote: forged } });
		expect(me.result.you.ext?.remote).toBeUndefined();
		const room = await exchange(admin, 'room-save', 'room_set', { room_id: roomId, ext: { remote: forged, topic: 'x' } });
		expect(room.frame.error).toBeUndefined();
		const listed = await request(admin, 'listed', 'room_list', { room_id: roomId });
		// The room's own `remote` is the server's: the links that share it.
		expect(listed.result.joined[0].ext).toEqual({ topic: 'x', remote: { links: ['ws://127.0.0.1:8082/ws'] } });
		// A link without ext.remote.user_id posts as itself, and its ext.remote is dropped too.
		const own = await exchange(link, 'own', 'message', { room_id: roomId, body: { text: 'link bot here' }, ext: { remote: { room_id: 'ops' } } });
		const ownSnapshot = own.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === own.frame.result.message_id)!.params;
		expect(ownSnapshot.from.user_id).toBe(linkId);
		expect(ownSnapshot).not.toHaveProperty('ext');
	} finally { admin.close(); link.close(); }
});

it('acts as a user the link relays from another server, with via the link, and refuses one of a server it links to', async () => {
	const server = 'ws://127.0.0.1:8075/ws';
	const { admin, link, roomId } = await linked(server);
	const other = await linked('ws://127.0.0.1:8076/ws');
	other.link.close();
	try {
		// Zed of c.example, relayed by the link: zed@c.example, from c.example, via the link.
		const posted = await exchange(link, unique('relayed'), 'message', { room_id: roomId, body: { text: 'relayed' }, ext: { remote: { user_id: 'Zed', server: 'WSS://C.example/ws' } } });
		const message = posted.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === posted.frame.result.message_id)!.params;
		expect(message.from).toMatchObject({ user_id: 'Zed@c.example', ext: { remote: { server: 'wss://C.example/ws'.replace('C.', 'c.'), user_id: 'Zed', via: server } } });
		expect(message.ext.remote).toEqual({ server: 'wss://c.example/ws', user_id: 'Zed', via: server });
		// A user of a server this server links to itself is that link's: the direct path wins.
		const refused = await request(link, unique('direct'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'carol', server: 'ws://127.0.0.1:8076/ws' } } });
		expect(refused.error.code).toBe(DENIED);
		// This server's own users are never relayed back to it.
		expect((await request(link, unique('self'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'bob', server: 'wss://demo.test/ws' } } })).error.code).toBe(DENIED);
		// The exact ID is kept, and a user_id told apart: IRC's foo[bar (hashed, as `[` is no user_id's) and foo_bar (as it is).
		const bracket = await request(link, unique('bracket'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'foo[bar' } } });
		const plain = await request(link, unique('plain'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'foo_bar' } } });
		const members = (await request(admin, unique('members'), 'room_list', { room_id: roomId, members: true })).result.users as Array<{ user_id: string; ext?: { remote?: { user_id?: string } } }>;
		expect(bracket.result.message_id).toBeDefined();
		expect(plain.result.message_id).toBeDefined();
		expect(members.find((user) => user.ext?.remote?.user_id === 'foo[bar')?.user_id).toBe('foo_bar-aahtrx@127.0.0.1:8075');
		expect(members.find((user) => user.ext?.remote?.user_id === 'foo_bar')?.user_id).toBe('foo_bar@127.0.0.1:8075');
	} finally { admin.close(); link.close(); other.admin.close(); }
});

it('sets a remote user\'s reactions, renames it with me, and lets it leave', async () => {
	const server = 'ws://127.0.0.1:8083/ws';
	const { admin, link, linkId, roomId } = await linked(server);
	const carol = unique('carol');
	const dave = unique('dave');
	const daveId = `${dave}@127.0.0.1:8083`;
	try {
		const posted = await request(link, 'post', 'message', { room_id: roomId, body: { text: 'react to me' }, ext: { remote: { user_id: carol } } });
		const messageId = posted.result.message_id as string;
		const reacted = await request(link, 'react', 'reactions', { message_id: messageId, emojis: ['👍'], ext: { remote: { user_id: dave } } });
		expect(reacted.result).toEqual({});
		const reactions = (await until(admin, (frame) => frame.method === 'reactions' && frame.params.message_id === messageId)).frame.params;
		expect(reactions.reactions).toEqual([{ from: { user_id: daveId, name: dave, ext: { remote: { server, user_id: dave } } }, emojis: ['👍'] }]);

		// `me` renames the remote user, not the link, and others are told.
		const renamed = await exchange(link, 'rename', 'me', { name: 'Dave D', ext: { remote: { user_id: dave } } });
		expect(renamed.frame.result.you).toMatchObject({ user_id: daveId, name: 'Dave D', roles: [], ext: { remote: { server, user_id: dave } } });
		const told = await until(admin, (frame) => frame.method === 'user' && frame.params.new?.user_id === daveId);
		// Its `user` `new` carries its ext.remote, though only the name changed.
		expect(told.frame.params.new).toEqual({ user_id: daveId, name: 'Dave D', roles: [], ext: { remote: { server, user_id: dave } } });
		expect((await request(link, 'self', 'me', {})).result.you).toMatchObject({ user_id: linkId });
		expect((await request(link, 'self', 'me', {})).result.you.name).not.toBe('Dave D');

		// The remote user leaves the room.
		const left = await request(link, 'leave', 'room_leave', { room_id: roomId, ext: { remote: { user_id: dave } } });
		expect(left.result).toEqual({});
		const membership = await until(admin, (frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id === daveId && frame.params.memberships[0].members[0].joined === false);
		expect(membership.frame.params.memberships[0].room_id).toBe(roomId);
	} finally { admin.close(); link.close(); }
});

it('refuses act-as writes in a room the link is not in', async () => {
	const { admin, link, roomId } = await linked('ws://127.0.0.1:8084/ws');
	try {
		// `general` is public, and the link is not in it: denied.
		const general = await request(link, 'general', 'message', { room_id: 'general', body: { text: 'x' }, ext: { remote: { user_id: 'carol' } } });
		expect(general.error.code).toBe(DENIED);
		// A private room the link is not in is unknown to it.
		const other = (await request(admin, unique('other'), 'room_set', { private: true })).result.room_id as string;
		const hidden = await request(link, 'hidden', 'message', { room_id: other, body: { text: 'x' }, ext: { remote: { user_id: 'carol' } } });
		expect(hidden.error.code).toBe(INVALID_PARAMS);
		// In its own room it may.
		const ok = await request(link, 'ok', 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'carol' } } });
		expect(ok.result.message_id).toBeDefined();
	} finally { admin.close(); link.close(); }
});

it('refuses act-as requests in a thread of its room that the link is not in, with not_joined', async () => {
	const server = 'ws://127.0.0.1:8070/ws';
	const { peer: admin } = await freshAdmin();
	const roomId = (await request(admin, unique('room'), 'room_set', { title: unique('Shared') })).result.room_id as string;
	const thread = (await request(admin, unique('thread'), 'room_set', { parent_room_id: roomId, title: 'Side' })).result.room_id as string;
	const invited = await command(admin, unique('invite'), `/remote invite ${server}`, roomId);
	const { peer: link } = await signIn(invited.notice!.params.body.text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1]);
	const as = { ext: { remote: { user_id: unique('carol') } } };
	try {
		// In the thread, as the link joined it with the room.
		expect((await request(link, unique('post'), 'message', { room_id: thread, body: { text: 'x' }, ...as })).result.message_id).toBeDefined();
		// The link leaves the thread, not its room: the thread is no longer one it acts in.
		expect((await request(link, unique('leave'), 'room_leave', { room_id: thread })).result).toEqual({});
		for (const [method, params] of [
			['message', { room_id: thread, body: { text: 'y' } }],
			['room_join', { room_id: thread }],
			['room_leave', { room_id: thread }],
			['room_set', { room_id: thread, title: 'Taken' }],
		] as const) {
			const refused = await request(link, unique(method), method, { ...params, ...as });
			expect(refused.error, method).toMatchObject({ code: DENIED, data: { ext: { remote: 'not_joined' } } });
		}
		// Its room still takes the link's writes.
		expect((await request(link, unique('room'), 'message', { room_id: roomId, body: { text: 'z' }, ...as })).result.message_id).toBeDefined();
	} finally { admin.close(); link.close(); }
});

it('refuses an act-as room_leave in a room the link is not in, with not_joined', async () => {
	const { admin, link, roomId } = await linked('ws://127.0.0.1:8086/ws');
	try {
		// `general` is public, and the link is not in it: denied, also for a remote user that is not there.
		const general = await request(link, unique('general'), 'room_leave', { room_id: 'general', ext: { remote: { user_id: 'carol' } } });
		expect(general.error).toMatchObject({ code: DENIED, data: { ext: { remote: 'not_joined' } } });
		// A private room the link is not in is unknown to it.
		const other = (await request(admin, unique('other'), 'room_set', { private: true })).result.room_id as string;
		// A room the link cannot see gets invalid_params as an unknown room does, without data: its ID tells nothing.
		const hidden = await request(link, unique('hidden'), 'room_leave', { room_id: other, ext: { remote: { user_id: 'carol' } } });
		expect(hidden.error.code).toBe(INVALID_PARAMS);
		expect(hidden.error.data).toBeUndefined();
		// In its own room, a remote user that is not in it leaves with no change.
		expect((await request(link, unique('ok'), 'room_leave', { room_id: roomId, ext: { remote: { user_id: 'carol' } } })).result).toEqual({});
	} finally { admin.close(); link.close(); }
});

it('keeps remote users\' user_ids from being issued, renamed, or acted as by anyone but a link', async () => {
	const { admin, adminId, link, roomId, text } = await linked('ws://127.0.0.1:8085/ws');
	const carol = unique('carol');
	const shadowId = `${carol}@127.0.0.1:8085`;
	try {
		expect((await request(link, 'post', 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: carol } } })).result.message_id).toBeDefined();
		expect((await command(admin, 'claim', `/invite-token ${shadowId}`, roomId)).frame.error.code).toBe(INVALID_PARAMS);
		expect((await command(admin, 'claim-new', `/invite-token new@127.0.0.1:8085`, roomId)).frame.error.code).toBe(INVALID_PARAMS);
		expect((await command(admin, 'rename', `/rename ${shadowId} ${unique('x')}`, roomId)).frame.error.code).toBe(DENIED);
		// The admin is no link: its ext.remote.user_id is dropped, and it posts as itself.
		const own = await exchange(admin, 'own', 'message', { room_id: roomId, body: { text: 'me' }, ext: { remote: { user_id: carol } } });
		expect(own.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === own.frame.result.message_id)!.params.from.user_id).toBe(adminId);
		// Revoked, the link signs in no more and no longer acts as anyone.
		const linkId = (await request(link, 'whoami', 'me', {})).result.you.user_id as string;
		const revoked = await command(admin, 'revoke', `/remote revoke ws://127.0.0.1:8085/ws`, roomId);
		expect(revoked.notice!.params.body.text).toContain(`Revoked the link \`${linkId}\` for ws://127.0.0.1:8085/ws`);
		for (let i = 0; i < 100 && !link.closed(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(link.closed()?.code).toBe(1008);
		const again = await connect();
		await again.next();
		expect((await request(again, 'auth', 'auth', { scheme: 'token', token: text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1] })).error.code).toBe(DENIED);
		again.close();
	} finally { admin.close(); link.close(); }
});

it('never signs a link out as an idle bot, nor takes a remote user for dormant', async () => {
	const day = 86_400_000;
	await runInDurableObject(env.DEMO.getByName(`remote-idle-${crypto.randomUUID()}`), (_instance, state) => {
		const clock = { now: Date.now() };
		const store = openStore(state, { dormantAccountMs: 30 * day, remote: true }, () => clock.now);
		store.lifecycle.initialize();
		const sql = state.storage.sql;
		const { userId: linkId } = store.remote!.createLink({ server: 'ws://a.example/ws', name: cleanName('Link bot'), roomId: 'general', now: clock.now, ipKey: 'ip' });
		expect(store.remote!.links()[linkId]).toEqual({ server: 'ws://a.example/ws' });
		const candidates = ['carol@a.example', 'carol-2@a.example'];
		const carol = store.remote!.ensureUser({ server: 'ws://a.example/ws', remoteId: 'carol', name: cleanName('carol'), now: clock.now, ipKey: 'ip', candidates });
		expect(carol).toMatchObject({ created: true, user: { userId: 'carol@a.example', server: 'ws://a.example/ws', remoteId: 'carol' } });
		// The same exact ID of another server with the same host gets another user_id.
		expect(store.remote!.ensureUser({ server: 'wss://a.example/ws', remoteId: 'carol', name: cleanName('carol'), now: clock.now, ipKey: 'ip', candidates }).user.userId).toBe('carol-2@a.example');
		// A relayed user belongs to the link that made it: another link's write for it is refused.
		store.remote!.ensureUser({ server: 'ws://z.example/ws', remoteId: 'zed', via: 'ws://a.example/ws', name: cleanName('zed'), now: clock.now, ipKey: 'ip', candidates: ['zed@z.example'] });
		expect(() => store.remote!.ensureUser({ server: 'ws://z.example/ws', remoteId: 'zed', via: 'ws://b.example/ws', name: cleanName('zed'), now: clock.now, ipKey: 'ip', candidates: ['zed@z.example'] })).toThrow(/another link/);
		// The direct link takes it over: it keeps its user_id and loses via.
		const taken = store.remote!.ensureUser({ server: 'ws://z.example/ws', remoteId: 'zed', name: cleanName('zed'), now: clock.now, ipKey: 'ip', candidates: ['zed@z.example'] });
		expect(taken).toMatchObject({ changed: true, user: { userId: 'zed@z.example' } });
		expect(taken.user.via).toBeUndefined();
		expect(store.accounts.get('zed@z.example')?.ext).toEqual({ remote: { server: 'ws://z.example/ws', user_id: 'zed' } });
		// An ordinary bot and an ordinary account, idle as long as the link and the remote user.
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json) VALUES ('plain_bot', '', 'bot', 'registered', ?, ?, '[\"bot\"]')", clock.now - 90 * day, clock.now - 90 * day);
		// Bots whose own ext says "remote", one as a link's would, written before the server kept ext.remote to itself: no links.
		for (const [userId, ext] of [['located_bot', { location: 'remote' }], ['stale_bot', { remote: { server: 'ws://a.example/ws' } }]] as const) {
			sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, ext_json) VALUES (?, '', 'bot', 'registered', ?, ?, '[\"bot\"]', ?)", userId, clock.now - 91 * day, clock.now - 91 * day, JSON.stringify(ext));
		}
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json) VALUES ('plain', '', 'plain', 'registered', ?, ?, '[]')", clock.now - 90 * day, clock.now - 90 * day);
		sql.exec("UPDATE identities SET created_ms = ?, updated_ms = ? WHERE user_id IN (?, 'carol@a.example', 'carol-2@a.example', 'zed@z.example')", clock.now - 90 * day, clock.now - 90 * day, linkId);
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json) VALUES ('recent', '', 'recent', 'registered', ?, ?, '[]')", clock.now, clock.now);
		sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('bot_sweep_ms', '1')");
		expect(store.accounts.idleBots({ now: clock.now, before: clock.now - 7 * day, limit: 10, intervalMs: day, graceMs: day })?.sort()).toEqual(['located_bot', 'plain_bot', 'stale_bot']);
		for (const userId of [linkId, 'carol@a.example', 'carol-2@a.example', 'zed@z.example', 'plain', 'recent']) sql.exec("INSERT OR IGNORE INTO memberships (room_id, user_id) VALUES ('general', ?)", userId);
		expect(store.accounts.markDormant(clock.now)).toMatchObject({ slept: 1 });
		const listed = (store.rooms.members(['general'], 100, clock.now, undefined, false, true).get('general') ?? []).map((member) => member.user_id);
		expect(listed).toEqual([linkId, 'carol-2@a.example', 'carol@a.example', 'recent', 'zed@z.example'].sort());
	});
});

it('gives a link\'s own user object ext.remote with its server and no user_id', async () => {
	const server = 'ws://127.0.0.1:8087/ws';
	const { admin, link, linkId, roomId } = await linked(server);
	try {
		expect((await request(link, 'me', 'me', {})).result.you).toMatchObject({ user_id: linkId, ext: { remote: { server } } });
		expect((await request(link, 'me2', 'me', {})).result.you.ext.remote).not.toHaveProperty('user_id');
		const members = await request(admin, 'members', 'room_list', { room_id: roomId, members: true });
		expect(members.result.users.find((user: { user_id: string }) => user.user_id === linkId)).toMatchObject({ ext: { remote: { server } } });
		// Its own posts' recorded `from`, but not the message, carry it.
		const own = await exchange(link, 'own', 'message', { room_id: roomId, body: { text: 'link bot here' } });
		const snapshot = own.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === own.frame.result.message_id)!.params;
		expect(snapshot.from).toEqual({ user_id: linkId, name: expect.any(String), ext: { remote: { server } } });
		expect(snapshot).not.toHaveProperty('ext');
		// A `me` of its own keeps it.
		const renamed = await request(link, 'rename', 'me', { name: 'Link bot', ext: { remote: { server: 'ws://forged/ws' } } });
		expect(renamed.result.you).toMatchObject({ name: 'Link bot', ext: { remote: { server } } });
		// Those who share a room are told, with its ext.remote, though only the name changed.
		const told = await until(admin, (frame) => frame.method === 'user' && frame.params.new?.user_id === linkId);
		expect(told.frame.params.new).toMatchObject({ user_id: linkId, name: 'Link bot', ext: { remote: { server } } });
	} finally { admin.close(); link.close(); }
});

it('joins a remote user that left a room again on its next write, but not one another user removed', async () => {
	const { admin, link, roomId } = await linked('ws://127.0.0.1:8088/ws');
	const carol = unique('carol');
	const dave = unique('dave');
	const carolId = `${carol}@127.0.0.1:8088`;
	const daveId = `${dave}@127.0.0.1:8088`;
	const post = (id: string, user: string) => request(link, id, 'message', { room_id: roomId, body: { text: id }, ext: { remote: { user_id: user } } });
	try {
		expect((await post('carol-1', carol)).result.message_id).toBeDefined();
		const reacted = (await post('dave-1', dave)).result.message_id as string;
		// Carol leaves through her link: her next write joins her again.
		expect((await request(link, 'leave', 'room_leave', { room_id: roomId, ext: { remote: { user_id: carol } } })).result).toEqual({});
		const rejoined = await exchange(link, 'carol-2', 'message', { room_id: roomId, body: { text: 'back' }, ext: { remote: { user_id: carol } } });
		expect(rejoined.frame.result.message_id).toBeDefined();
		expect(rejoined.skipped.some((frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id === carolId && frame.params.memberships[0].members[0].joined)).toBe(true);
		// The admin removes Carol and Dave: their writes and reactions are refused.
		expect((await command(admin, 'kick-carol', `/kick ${carolId}`, roomId)).frame.result).toEqual({});
		expect((await command(admin, 'kick-dave', `/kick ${daveId}`, roomId)).frame.result).toEqual({});
		expect((await post('carol-3', carol)).error.code).toBe(DENIED);
		expect((await post('dave-2', dave)).error.code).toBe(DENIED);
		expect((await request(link, 'carol-react', 'reactions', { message_id: reacted, emojis: ['👍'], ext: { remote: { user_id: carol } } })).error.code).toBe(DENIED);
		// Added back by the admin, Carol writes again.
		expect((await request(admin, 'add', 'room_join', { room_id: roomId, user_id: carolId })).result).toEqual({});
		expect((await post('carol-4', carol)).result.message_id).toBeDefined();
	} finally { admin.close(); link.close(); }
});

it('lets a link send past the per-connection frame limit and list rooms more often, and keeps it open through invalid_params', async () => {
	const { admin, link, linkId } = await linked('ws://127.0.0.1:8090/ws');
	try {
		for (let i = 0; i < 5; i += 1) {
			expect((await request(link, `bad-${i}`, 'message', { room_id: 'nowhere', body: { text: 'x' } })).error.code).toBe(INVALID_PARAMS);
		}
		for (let i = 0; i < 70; i += 1) expect((await request(link, `me-${i}`, 'me', {})).result.you.user_id).toBe(linkId);
		expect(link.closed()).toBeUndefined();
		// It lists rooms 10 times a minute, past a user's 6.
		for (let i = 0; i < 10; i += 1) expect((await request(link, `list-${i}`, 'room_list', { filter: 'not_joined' })).error).toBeUndefined();
		expect((await request(link, 'list-more', 'room_list', { filter: 'not_joined' })).error.data.retry_after).toBeGreaterThan(0);
	} finally { admin.close(); link.close(); }
});

it('takes a user whose ext.remote a client stored, before the server kept it to itself, for no link or remote user', async () => {
	const root = (await signIn(ADMIN_TOKEN)).peer;
	const userId = unique('stale');
	try {
		const made = await command(root, unique('make'), `/invite-token ${userId}`, 'general');
		const token = made.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1];
		await runInDurableObject(stub(), (_instance, state) => {
			state.storage.sql.exec('UPDATE identities SET ext_json = ? WHERE user_id = ?', JSON.stringify({ remote: { server: 'ws://127.0.0.1:8100/ws' } }), userId);
		});
		const { peer } = await signIn(token);
		try {
			// Its writes and memberships are recorded as its own, with no `remote`.
			const posted = await exchange(peer, unique('post'), 'message', { room_id: 'general', body: { text: 'plain' } });
			expect(posted.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === posted.frame.result.message_id)!.params.from).not.toHaveProperty('ext');
			expect((await request(peer, unique('leave'), 'room_leave', { room_id: 'general' })).result).toEqual({});
			const joined = await exchange(peer, unique('join'), 'room_join', { room_id: 'general' });
			expect(joined.frame.result).toEqual({});
			expect(joined.skipped.find((frame) => frame.method === 'room_update' && frame.params.memberships)!.params.memberships[0].members[0].user).toEqual({ user_id: userId, name: userId });
			// Its user objects show no `remote`, and its next profile change takes it from storage.
			expect((await request(peer, unique('me'), 'me', {})).result.you.ext ?? {}).not.toHaveProperty('remote');
			const listed = (await request(root, unique('members'), 'room_list', { room_id: 'general', members: true, user_id: userId })).result.users;
			expect(listed).toHaveLength(1);
			expect(listed[0].ext ?? {}).not.toHaveProperty('remote');
			expect((await request(peer, unique('me-color'), 'me', { ext: { color: 'teal' } })).result.you.ext).not.toHaveProperty('remote');
			expect(await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ ext_json: string }>('SELECT ext_json FROM identities WHERE user_id = ?', userId).one().ext_json)).toBe('{"color":"teal"}');
			// It lists rooms at a user's 6 a minute, not a link's 10.
			for (let i = 0; i < 6; i += 1) expect((await request(peer, unique('list'), 'room_list', { filter: 'all' })).error).toBeUndefined();
			expect((await request(peer, unique('list-more'), 'room_list', { filter: 'all' })).error.data.retry_after).toBeGreaterThan(0);
		} finally { peer.close(); }
	} finally { root.close(); }
});

it('reuses one link a remote server across rooms, with a token for each invite', async () => {
	const server = 'ws://127.0.0.1:8091/ws';
	const first = await linked(server);
	const { admin, link, linkId } = first;
	try {
		const second = (await request(admin, unique('room2'), 'room_set', { private: true })).result.room_id as string;
		const invited = await command(admin, 'invite2', `/remote invite ${server}`, second);
		const text: string = invited.notice!.params.body.text;
		expect(text).toContain(`(\`${linkId}\`)`);
		const token = text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1];
		expect(text).toContain(`&room=${second}&`);
		// The link joined the second room too; both tokens sign in as it.
		await until(link, (frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === second);
		const again = await signIn(token);
		expect(again.you.user_id).toBe(linkId);
		const rooms = (await request(again.peer, 'joined', 'room_list', { filter: 'joined' })).result.joined.map((room: { room_id: string }) => room.room_id).sort();
		expect(rooms).toEqual([first.roomId, second].sort());
		again.peer.close();
		// One link for the server.
		const listing: string = (await command(admin, 'list', '/remote list', second)).notice!.params.body.text;
		expect(listing.split('\n').filter((line) => line.startsWith(`- Shared with ${server}:`))).toHaveLength(1);
	} finally { admin.close(); link.close(); }
});

it('/remote unshare in a shared room takes the links out of it and its threads', async () => {
	const server = 'ws://127.0.0.1:8094/ws';
	const { peer: admin } = await freshAdmin();
	const roomId = (await request(admin, unique('room'), 'room_set', { title: unique('Shared') })).result.room_id as string;
	const thread = (await request(admin, unique('thread'), 'room_set', { parent_room_id: roomId, title: 'Before' })).result.room_id as string;
	const invited = await command(admin, unique('invite'), `/remote invite ${server}`, roomId);
	const token = invited.notice!.params.body.text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1];
	const { peer: link } = await signIn(token);
	try {
		// Invited, the link is in the room and its existing thread; a new thread takes it too.
		const after = (await request(admin, unique('thread2'), 'room_set', { parent_room_id: roomId, title: 'After' })).result.room_id as string;
		await until(link, (frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === after);
		const joined = (await request(link, unique('joined'), 'room_list', { filter: 'joined' })).result.joined.map((room: { room_id: string }) => room.room_id).sort();
		expect(joined).toEqual([roomId, thread, after].sort());
		const unshared = await command(admin, unique('unshare'), '/remote unshare', roomId);
		expect(unshared.notice!.params.body.text).toBe(`This room is no longer shared with ${server}.`);
		const left = (await request(link, unique('joined2'), 'room_list', { filter: 'joined' })).result.joined;
		expect(left).toEqual([]);
		// The link may no longer write there.
		const refused = await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'carol' } } });
		expect(refused.error).toMatchObject({ code: DENIED, data: { ext: { remote: 'not_joined' } } });
	} finally { admin.close(); link.close(); }
});

it('makes and saves a thread of a shared room as a remote user, and joins the link to it', async () => {
	const server = 'ws://127.0.0.1:8096/ws';
	const { peer: admin } = await freshAdmin();
	const roomId = (await request(admin, unique('room'), 'room_set', { title: unique('Shared') })).result.room_id as string;
	const invited = await command(admin, unique('invite'), `/remote invite ${server}`, roomId);
	const token = invited.notice!.params.body.text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1];
	const { peer: link } = await signIn(token);
	const privateRoom = (await request(admin, unique('private'), 'room_set', { private: true })).result.room_id as string;
	await command(admin, unique('invite2'), `/remote invite ${server}`, privateRoom);
	try {
		const carol = unique('carol');
		const shadowId = `${carol}@127.0.0.1:8096`;
		const made = await exchange(link, unique('thread'), 'room_set', { parent_room_id: roomId, title: 'Plans', ext: { remote: { user_id: carol } } });
		const threadId = made.frame.result.room_id as string;
		// The thread's record reached the link before the result (§1), and so did the link's own join of it.
		expect(made.skipped.some((frame) => frame.method === 'room_update' && frame.params.updated?.some((room: { room_id: string }) => room.room_id === threadId))).toBe(true);
		expect(made.skipped.some((frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === threadId)).toBe(true);
		const listed = await request(admin, unique('list'), 'room_list', { room_id: threadId, members: true });
		expect([...listed.result.joined, ...listed.result.not_joined][0]).toMatchObject({ room_id: threadId, parent_room_id: roomId, title: 'Plans' });
		expect(listed.result.users.map((user: { user_id: string }) => user.user_id)).toContain(shadowId);
		const posted = await request(link, unique('post'), 'message', { room_id: threadId, body: { text: 'in the thread' }, ext: { remote: { user_id: unique('dave') } } });
		expect(posted.result.message_id).toBeDefined();
		const saved = await request(link, unique('save'), 'room_set', { room_id: threadId, title: 'Plans v2', ext: { remote: { user_id: carol } } });
		expect(saved.error).toBeUndefined();
		// Only threads: no top-level room, no private room; no thread under a private room here.
		expect((await request(link, unique('top'), 'room_set', { title: 'x', ext: { remote: { user_id: carol } } })).error.code).toBe(DENIED);
		expect((await request(link, unique('priv'), 'room_set', { private: true, ext: { remote: { user_id: carol } } })).error.code).toBe(DENIED);
		// `private` is ignored: a thread asked to be private is an ordinary one.
		const asked = await request(link, unique('privflag'), 'room_set', { parent_room_id: roomId, title: 'Open', private: true, ext: { remote: { user_id: carol } } });
		expect(asked.result.room_id).toMatch(/^\d+$/);
		// The link's own room_set is refused: it acts as its remote users.
		expect((await request(link, unique('own'), 'room_set', { parent_room_id: roomId, title: 'Mine' })).error.code).toBe(DENIED);
		expect((await request(link, unique('privthread'), 'room_set', { parent_room_id: privateRoom, title: 'x', ext: { remote: { user_id: carol } } })).error.code).toBe(DENIED);
		const general = await request(link, unique('general'), 'room_set', { parent_room_id: 'general', title: 'x', ext: { remote: { user_id: carol } } });
		expect(general.error).toMatchObject({ code: DENIED, data: { ext: { remote: 'not_joined' } } });
	} finally { admin.close(); link.close(); }
});

it('takes a link\'s records webhook on its own server alone, verifies it, and calls it thin, without a token, until it answers 410', async () => {
	const server = 'ws://127.0.0.1:8097/ws';
	const { admin, link, linkId, roomId } = await linked(server);
	const url = 'http://127.0.0.1:8097/remote/wake/abcdefgh';
	const keys = await runInDurableObject(stub(), (instance) => (instance as unknown as { webhookSigning: Array<{ publicKey: Uint8Array<ArrayBuffer> }> }).webhookSigning.map((key) => key.publicKey));
	let endpointId: string | undefined;
	let answer = 204;
	const calls: Array<{ url: string; headers: Headers; body: string }> = [];
	try {
		const params = { kind: 'webhook', triggers: ['records'], mode: 'thin' };
		// Only on the link's own server (its host and port; http there being a loopback host), with the trigger records, mode thin.
		expect((await request(link, unique('elsewhere'), 'push_register', { ...params, url: 'http://127.0.0.1:8096/remote/wake/x' })).error.code).toBe(INVALID_PARAMS);
		expect((await request(link, unique('https-other'), 'push_register', { ...params, url: 'https://mirror.example/remote/wake/x' })).error.code).toBe(INVALID_PARAMS);
		expect((await request(link, unique('triggers'), 'push_register', { ...params, triggers: ['mentions'], url })).error.code).toBe(INVALID_PARAMS);
		expect((await request(link, unique('full'), 'push_register', { ...params, mode: 'full', url })).error.code).toBe(INVALID_PARAMS);
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
			const sent = new Request(input as RequestInfo, init as RequestInit);
			const body = await sent.text();
			const challenge = sent.headers.get('webhook-challenge');
			if (challenge !== null) {
				for (let i = 0; i < 100 && endpointId === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
				return new Response(null, { status: 200, headers: { 'webhook-challenge-response': await verificationResponse(keys[0]!, endpointId!, challenge) } });
			}
			calls.push({ url: sent.url, headers: sent.headers, body });
			return new Response(null, { status: answer });
		});
		const registered = await request(link, unique('register'), 'push_register', { ...params, url });
		expect(registered.result).toMatchObject({ state: 'verifying', endpoint_id: expect.stringMatching(/^wh_/) });
		endpointId = registered.result.endpoint_id;
		const state = () => runInDurableObject(stub(), (instance) => (instance as unknown as { store: { webhooks: { of(userId: string): Array<{ state: string }> } } }).store.webhooks.of(linkId)[0]?.state);
		for (let i = 0; i < 100 && await state() !== 'on'; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await state()).toBe('on');
		// A record of the link's room calls it: a thin call, signed, with the room and its head, and no token.
		const posted = (await request(admin, unique('post'), 'message', { room_id: roomId, body: { text: 'wake up' } })).result.message_id as string;
		for (let i = 0; i < 100 && !calls.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
		const call = calls[0]!;
		expect(call.url).toBe(url);
		const frame = JSON.parse(call.body);
		expect(frame.method).toBe('webhook');
		expect(frame.params).toMatchObject({ you: { user_id: linkId }, attempt: 1, latest_log_id: posted, rooms: [{ room_id: roomId, latest_log_id: posted }] });
		expect(frame.params).not.toHaveProperty('token');
		expect(frame.params).not.toHaveProperty('messages');
		expect(await verifyWebhookSignature(keys, endpointId!, call.headers.get('webhook-id')!, Number(call.headers.get('webhook-timestamp')), call.body, call.headers.get('webhook-signature')!)).toBe(true);
		// A reaction is a record too.
		expect((await request(admin, unique('react'), 'reactions', { message_id: posted, emojis: ['👍'] })).error).toBeUndefined();
		for (let i = 0; i < 100 && calls.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls.length).toBeGreaterThanOrEqual(2);
		// A url that answers 410 loses its registration.
		answer = 410;
		const before = calls.length;
		expect((await request(admin, unique('post2'), 'message', { room_id: roomId, body: { text: 'gone?' } })).result.message_id).toBeDefined();
		for (let i = 0; i < 100 && await state() !== undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls.length).toBeGreaterThan(before);
		expect(await state()).toBeUndefined();
	} finally { vi.restoreAllMocks(); admin.close(); link.close(); }
}, 20_000);

it('changes nothing while REMOTE_SELF is unset: no capability, no /remote, links act as themselves, ext.remote dropped', async () => {
	const { admin, link, linkId, roomId } = await linked('ws://127.0.0.1:8098/ws');
	link.close();
	type Remote = { config: { remoteSelf?: string }; remote: unknown };
	const kept = await runInDurableObject(stub(), (instance) => (instance as unknown as Remote).remote);
	const setRemote = (on: boolean) => runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as Remote;
		server.config = { ...server.config, remoteSelf: on ? 'wss://demo.test/ws' : undefined };
		server.remote = on ? kept : undefined;
	});
	await setRemote(false);
	try {
		const peer = await connect();
		const server = await peer.next();
		expect(server.params.capabilities).not.toContain('ext:remote');
		peer.close();
		expect((await command(admin, unique('remote'), '/remote list', roomId)).frame.error.message).toMatch(/Unknown command \/remote/);
		// ext.remote is dropped from every request, and a link's user object has none.
		const posted = await exchange(admin, unique('post'), 'message', { room_id: roomId, body: { text: 'plain' }, ext: { remote: { user_id: 'carol', server: 'ws://x/ws' } } });
		expect(posted.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === posted.frame.result.message_id)!.params).not.toHaveProperty('ext');
		// A link made before keeps the `remote` stored with it, but acts as itself: no act-as.
		const members = await request(admin, unique('members'), 'room_list', { room_id: roomId, members: true });
		expect(members.result.users.find((user: { user_id: string }) => user.user_id === linkId)?.ext?.remote).toEqual({ server: 'ws://127.0.0.1:8098/ws' });
	} finally {
		await setRemote(true);
		admin.close();
	}
});

it('joins a remote user on a link\'s act-as room_join, but not one another user removed', async () => {
	const { admin, link, roomId } = await linked('ws://127.0.0.1:8099/ws');
	const carol = unique('carol');
	const carolId = `${carol}@127.0.0.1:8099`;
	try {
		const joined = await exchange(link, unique('join'), 'room_join', { room_id: roomId, ext: { remote: { user_id: carol } } });
		expect(joined.frame.result).toEqual({});
		expect(joined.skipped.some((frame) => frame.method === 'room_update' && frame.params.memberships?.[0]?.members?.[0]?.user?.user_id === carolId && frame.params.memberships[0].members[0].joined)).toBe(true);
		expect((await request(link, unique('leave'), 'room_leave', { room_id: roomId, ext: { remote: { user_id: carol } } })).result).toEqual({});
		expect((await request(link, unique('again'), 'room_join', { room_id: roomId, ext: { remote: { user_id: carol } } })).result).toEqual({});
		expect((await command(admin, unique('kick'), `/kick ${carolId}`, roomId)).frame.result).toEqual({});
		const refused = await request(link, unique('rejoin'), 'room_join', { room_id: roomId, ext: { remote: { user_id: carol } } });
		expect(refused.error).toMatchObject({ code: DENIED, data: { ext: { remote: 'removed' } } });
		const general = await request(link, unique('general'), 'room_join', { room_id: 'general', ext: { remote: { user_id: carol } } });
		expect(general.error).toMatchObject({ code: DENIED, data: { ext: { remote: 'not_joined' } } });
	} finally { admin.close(); link.close(); }
});

it('takes a link\'s remote users out of the room and its threads when the link leaves, and lets them back with it', async () => {
	const server = 'ws://127.0.0.1:8095/ws';
	const { peer: admin } = await freshAdmin();
	const roomId = (await request(admin, unique('room'), 'room_set', { title: unique('Shared') })).result.room_id as string;
	const thread = (await request(admin, unique('thread'), 'room_set', { parent_room_id: roomId, title: 'Side' })).result.room_id as string;
	const invite = async () => (await command(admin, unique('invite'), `/remote invite ${server}`, roomId)).notice!.params.body.text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1];
	const { peer: link } = await signIn(await invite());
	const carol = unique('carol');
	const carolId = `${carol}@127.0.0.1:8095`;
	const members = async (room: string) => {
		const listed = (await request(admin, unique('members'), 'room_list', { room_id: room, members: true })).result;
		const record = [...(listed.joined ?? []), ...(listed.not_joined ?? [])][0];
		return (record?.members ?? []).map((member: { user_id: string }) => member.user_id) as string[];
	};
	try {
		for (const room of [roomId, thread]) expect((await request(link, unique('join'), 'room_join', { room_id: room, ext: { remote: { user_id: carol } } })).result).toEqual({});
		expect(await members(roomId)).toContain(carolId);
		expect(await members(thread)).toContain(carolId);
		expect((await request(link, unique('leave'), 'room_leave', { room_id: roomId })).result).toEqual({});
		for (let tries = 0; (await members(roomId)).includes(carolId) || (await members(thread)).includes(carolId); tries += 1) {
			expect(tries).toBeLessThan(50);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		// Not removed by another user: back with the link, carol may join again.
		await invite();
		const again = await request(link, unique('again'), 'room_join', { room_id: roomId, ext: { remote: { user_id: carol } } });
		expect(again.result).toEqual({});
	} finally { admin.close(); link.close(); }
});


it('keeps a mirror thread whose last member here leaves: its owner\'s thread goes on', async () => {
	await runInDurableObject(stub(), (instance) => {
		type Change = { userId: string; roomId: string; join: boolean; ipKey: string; system?: boolean };
		const server = instance as unknown as { store: ReturnType<typeof openStore>; changeMemberNow(change: Change): boolean };
		const store = server.store;
		const owner = 'ws://127.0.0.1:8093/ws';
		const made = store.messages.mutate({
			userId: '~room', ipKey: 'ip', method: 'room_set', now: Date.now(), system: true,
			params: { parent_room_id: 'general', title: 'Mirrored' }, identity: { user_id: '~room' }, remote: { room: { server: owner, room_id: '7000' } },
		});
		const thread = made.room!.room_id;
		const before = store.remote!.mirror();
		store.remote!.setMirror({ rooms: [...before.rooms, { room_id: unique('mirror'), server: owner, owner_room: '6999', start: 0, threads: { '7000': thread } }], servers: before.servers });
		try {
			const carol = store.remote!.ensureUser({ server: owner, remoteId: 'carol', name: cleanName('Carol'), now: Date.now(), ipKey: 'ip', candidates: ['carol@127.0.0.1:8093'] });
			expect(server.changeMemberNow({ userId: carol.user.userId, roomId: thread, join: true, ipKey: 'ip', system: true })).toBe(true);
			expect(server.changeMemberNow({ userId: carol.user.userId, roomId: thread, join: false, ipKey: 'ip', system: true })).toBe(true);
			expect(store.rooms.get(thread)).not.toBeNull();
		} finally { store.remote!.setMirror(before); }
	});
});

it('tells the members of a mirror room of a remote user\'s new name, one whose user_id has a guest\'s form included', async () => {
	const { peer: admin } = await freshAdmin();
	const roomId = (await request(admin, unique('room'), 'room_set', { title: unique('Mirror') })).result.room_id as string;
	const owner = 'ws://127.0.0.1:8095/ws';
	// A guest of the owner is guest_<n> there, and guest_<n>@<owner's host> here: a remote user, not a guest of this server.
	const remoteId = `guest_${Math.floor(Math.random() * 1e6)}`;
	const userId = `${remoteId}@127.0.0.1:8095`;
	await runInDurableObject(stub(), async (instance) => {
		type Change = { userId: string; roomId: string; join: boolean; ipKey: string; system?: boolean };
		type Mirror = { apply(server: string, frame: Record<string, unknown>): Promise<void> };
		const server = instance as unknown as { store: ReturnType<typeof openStore>; changeMemberNow(change: Change): boolean; remote: Mirror };
		const store = server.store;
		const before = store.remote!.mirror();
		store.remote!.setMirror({ rooms: [...before.rooms, { room_id: roomId, server: owner, owner_room: '6998', start: 0, threads: {} }], servers: before.servers });
		try {
			const user = store.remote!.ensureUser({ server: owner, remoteId, name: cleanName('Guest'), now: Date.now(), ipKey: 'ip', candidates: [userId] });
			expect(server.changeMemberNow({ userId: user.user.userId, roomId, join: true, ipKey: 'ip', system: true })).toBe(true);
			// The owner's `user` notification renames them here.
			await server.remote.apply(owner, { method: 'user', params: { new: { user_id: remoteId, name: 'Carol' } } });
			expect(store.accounts.get(userId)?.name).toBe('Carol');
		} finally { store.remote!.setMirror({ rooms: store.remote!.mirror().rooms.filter((room) => room.room_id !== roomId), servers: store.remote!.mirror().servers }); }
	});
	// The admin, a member of the mirror room, is told, as of a local user's rename.
	const told = await until(admin, (frame) => frame.method === 'user' && frame.params.new?.user_id === userId);
	expect(told.frame.params).toEqual({ new: { user_id: userId, name: 'Carol', roles: [], ext: { remote: { server: owner, user_id: remoteId } } } });
	admin.close();
});

it('/role tells a remote user\'s roles, one whose user_id has a guest\'s form included', async () => {
	const server = 'ws://127.0.0.1:8072/ws';
	const { admin, link, roomId } = await linked(server);
	// A guest of the mirror is guest_<n> there, and guest_<n>@<its host> here: a stored remote user, not a guest of this server.
	const remoteId = `guest_${Math.floor(Math.random() * 1e6)}`;
	const userId = `${remoteId}@127.0.0.1:8072`;
	try {
		expect((await request(link, unique('join'), 'room_join', { room_id: roomId, ext: { remote: { user_id: remoteId, name: 'Gus' } } })).result).toEqual({});
		const shown = await command(admin, unique('role'), `/role ${userId}`, roomId);
		expect(shown.frame.result).toEqual({});
		expect(shown.notice!.params.body.text).toBe(`**Gus** (\`${userId}\`) has no roles.`);
	} finally { admin.close(); link.close(); }
});

/** Sets the running object's bound on each link's new messages a minute (REMOTE_MIRROR_MESSAGES), returning the one it replaces. */
async function mirrorMessages(value: number): Promise<number> {
	return runInDurableObject(stub(), (instance) => {
		const store = (instance as unknown as { store: { ops: { config: { remoteMirrorMessagesPerMinute: number } } } }).store.ops;
		const previous = store.config.remoteMirrorMessagesPerMinute;
		store.config.remoteMirrorMessagesPerMinute = value;
		return previous;
	});
}

it('holds a link\'s new messages as all its remote users to REMOTE_MIRROR_MESSAGES a minute, beyond each user\'s own', async () => {
	const { admin, link, roomId } = await linked('ws://127.0.0.1:8071/ws');
	const previous = await mirrorMessages(2);
	const post = (userId: string | undefined, text: string) => request(link, unique('post'), 'message', { room_id: roomId, body: { text }, ...(userId ? { ext: { remote: { user_id: userId } } } : {}) });
	try {
		expect(previous).toBe(600);
		// Two new messages, each as a remote user of its own: the bound is the link's, not theirs.
		const first = await post(unique('u1'), 'one');
		const second = await post(unique('u2'), 'two');
		expect(first.result.message_id).toBeDefined();
		expect(second.result.message_id).toBeDefined();
		// A third new remote user is held back, as Go's aprond answers: retry_after, its wait in seconds, no limit category.
		const held = await post(unique('u3'), 'three');
		expect(held.error).toMatchObject({ code: -32002, message: 'Link message limit reached' });
		expect(held.error.data.retry_after).toBeGreaterThanOrEqual(1);
		expect(held.error.data.ext).toBeUndefined();
		// Its message is not written (its join, as Go's, comes before).
		const messages = (await request(admin, unique('history'), 'history', { room_id: roomId, limit: 10 })).result.messages as Array<{ message_id: string; body?: { text?: string }; from: { ext: { remote: { user_id: string } } } }>;
		expect(messages.map((message) => message.body?.text)).not.toContain('three');
		// A save is no new message, and the link's own post is not its remote users'.
		const remoteId = messages.find((message) => message.message_id === first.result.message_id)!.from.ext.remote.user_id;
		expect((await request(link, unique('save'), 'message', { room_id: roomId, message_id: first.result.message_id, body: { text: 'one, edited' }, ext: { remote: { user_id: remoteId } } })).result).toEqual({ message_id: first.result.message_id });
		expect((await post(undefined, 'the link itself')).result.message_id).toBeDefined();
		// 0 is no bound.
		await mirrorMessages(0);
		expect((await post(unique('u4'), 'four')).result.message_id).toBeDefined();
	} finally { await mirrorMessages(previous); admin.close(); link.close(); }
});

type RemoteConfig = { remoteUsersPerServer: number; remoteNewUsersPerMinute: number; registeredAccounts: number };

/** Sets fields of the running object's store config (REMOTE_USERS, REMOTE_NEW_USERS), returning those it replaces. */
async function remoteConfig(values: Partial<RemoteConfig>): Promise<Partial<RemoteConfig>> {
	return runInDurableObject(stub(), (instance) => {
		const config = (instance as unknown as { store: { ops: { config: RemoteConfig } } }).store.ops.config;
		const previous: Partial<RemoteConfig> = {};
		for (const [key, value] of Object.entries(values) as Array<[keyof RemoteConfig, number]>) {
			previous[key] = config[key];
			config[key] = value;
		}
		return previous;
	});
}

/** The remote user of `server`'s exact ID `remoteId` here, and whether it has an identity, from the running object's store. */
async function remoteUser(server: string, remoteId: string): Promise<{ userId?: string; account: boolean }> {
	return runInDurableObject(stub(), (instance) => {
		const store = (instance as unknown as { store: ReturnType<typeof openStore> }).store;
		const user = store.remote!.user(server, remoteId);
		return { ...(user ? { userId: user.userId } : {}), account: user ? store.accounts.get(user.userId) !== null : false };
	});
}

/** The accounts in use (`identity_count`), from the running object's store. */
async function accountsUsed(): Promise<number> {
	return runInDurableObject(stub(), (instance) => sqliteIn(instance).accountCapacity().used);
}

it('makes no remote user for an act-as request that changes nothing or is refused before it runs', async () => {
	const server = 'ws://127.0.0.1:8101/ws';
	const { admin, link, roomId } = await linked(server);
	const elsewhere = (await request(admin, unique('room'), 'room_set', { private: true })).result.room_id as string;
	const posted = await request(admin, unique('post'), 'message', { room_id: roomId, body: { text: 'react to me' } });
	const messageId = posted.result.message_id as string;
	const as = (remoteId: string) => ({ ext: { remote: { user_id: remoteId } } });
	try {
		const ghost = unique('ghost');
		// A `me` that names nothing new answers with the user_id the user would have, and makes none.
		const me = await request(link, unique('me'), 'me', as(ghost));
		expect(me.result.you).toEqual({ user_id: `${ghost}@127.0.0.1:8101`, name: ghost, roles: [], ext: { remote: { server, user_id: ghost } } });
		expect((await request(link, unique('me'), 'me', { name: ghost, ...as(ghost) })).result.you.user_id).toBe(`${ghost}@127.0.0.1:8101`);
		// Refused: a message without a body, an empty one, a malformed one, one in a room the link is not in,
		// a save or a delete of someone else's message, a malformed reactions set, and an over-long name.
		const refusals = [
			await request(link, unique('nobody'), 'message', { room_id: roomId, ...as(ghost) }),
			await request(link, unique('empty'), 'message', { room_id: roomId, body: { text: '' }, ...as(ghost) }),
			await request(link, unique('bad'), 'message', { room_id: roomId, body: { text: 'x', format: 'html' }, ...as(ghost) }),
			await request(link, unique('away'), 'message', { room_id: elsewhere, body: { text: 'x' }, ...as(ghost) }),
			await request(link, unique('save'), 'message', { room_id: roomId, message_id: messageId, body: { text: 'mine now' }, ...as(ghost) }),
			await request(link, unique('delete'), 'message', { room_id: roomId, message_id: messageId, deleted: true, ...as(ghost) }),
			await request(link, unique('react'), 'reactions', { message_id: messageId, emojis: 'nope', ...as(ghost) }),
			await request(link, unique('join'), 'room_join', { room_id: elsewhere, ...as(ghost) }),
			await request(link, unique('long'), 'me', { name: 'x'.repeat(400), ...as(ghost) }),
		];
		expect(refusals.map((reply) => reply.error?.code)).toEqual([INVALID_PARAMS, INVALID_PARAMS, INVALID_PARAMS, INVALID_PARAMS, DENIED, DENIED, INVALID_PARAMS, INVALID_PARAMS, -32003]);
		expect(refusals[4].error.message).toBe('Only the original author may edit this message');
		// An empty reactions set changes nothing for a user with none.
		expect((await request(link, unique('none'), 'reactions', { message_id: messageId, emojis: [], ...as(ghost) })).result).toEqual({});
		expect(await remoteUser(server, ghost)).toEqual({ account: false });
		// A request that does something makes it, as before.
		expect((await request(link, unique('real'), 'message', { room_id: roomId, body: { text: 'hello' }, ...as(ghost) })).result.message_id).toBeDefined();
		expect(await remoteUser(server, ghost)).toEqual({ userId: `${ghost}@127.0.0.1:8101`, account: true });
	} finally { admin.close(); link.close(); }
});

it('holds a link to REMOTE_NEW_USERS new remote users a minute and its server to REMOTE_USERS, outside the accounts', async () => {
	const server = 'ws://127.0.0.1:8102/ws';
	const { admin, link, roomId } = await linked(server);
	const previous = await remoteConfig({ remoteNewUsersPerMinute: 2, remoteUsersPerServer: 3 });
	const post = (remoteId: string) => request(link, unique('post'), 'message', { room_id: roomId, body: { text: `by ${remoteId}` }, ext: { remote: { user_id: remoteId } } });
	try {
		const used = await accountsUsed();
		const [a, b, c, d] = [unique('a'), unique('b'), unique('c'), unique('d')];
		expect((await post(a)).result.message_id).toBeDefined();
		expect((await post(b)).result.message_id).toBeDefined();
		// Remote users are no accounts: registration here is as open as before.
		expect(await accountsUsed()).toBe(used);
		const held = await post(c);
		expect(held.error).toMatchObject({ code: -32002, message: 'Link remote user limit reached' });
		expect(held.error.data.retry_after).toBeGreaterThanOrEqual(1);
		expect(await remoteUser(server, c)).toEqual({ account: false });
		// One that exists writes on.
		expect((await post(a)).result.message_id).toBeDefined();
		await remoteConfig({ remoteNewUsersPerMinute: 0 });
		expect((await post(c)).result.message_id).toBeDefined();
		// The server's cap: none past it, and none removed for it.
		const capped = await post(d);
		expect(capped.error).toMatchObject({ code: DENIED, message: 'Remote users of 127.0.0.1:8102 are at their limit of 3 here' });
		expect(await remoteUser(server, d)).toEqual({ account: false });
		expect((await post(b)).result.message_id).toBeDefined();
	} finally { await remoteConfig(previous); admin.close(); link.close(); }
});

it('/remote revoke removes the server\'s remote users from every room, keeps their posts, and a new link makes them again with the same user_ids, in whatever order', async () => {
	const server = 'ws://127.0.0.1:8103/ws';
	const { peer: admin } = await freshAdmin();
	const roomId = (await request(admin, unique('room'), 'room_set', { title: unique('Shared') })).result.room_id as string;
	const thread = (await request(admin, unique('thread'), 'room_set', { parent_room_id: roomId, title: 'Side' })).result.room_id as string;
	const invite = async () => (await command(admin, unique('invite'), `/remote invite ${server}`, roomId)).notice!.params.body.text.match(/&token=(apron_invite_[A-Za-z0-9_-]{43})/)![1];
	let link = (await signIn(await invite())).peer;
	const previous = await remoteConfig({ remoteUsersPerServer: 3 });
	// `a b` cannot be a user_id as it is: it takes the hashed form; `a_b` can, and takes itself.
	const [carol, dave] = ['a b', 'a_b'];
	const carolId = 'a_b-zbuhuc@127.0.0.1:8103';
	const daveId = 'a_b@127.0.0.1:8103';
	const members = async (room: string) => {
		const listed = (await request(admin, unique('members'), 'room_list', { room_id: room, members: true })).result;
		const record = [...(listed.joined ?? []), ...(listed.not_joined ?? [])][0];
		return (record?.members ?? []).map((member: { user_id: string }) => member.user_id) as string[];
	};
	try {
		const posted = await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'carol was here' }, ext: { remote: { user_id: carol } } });
		expect(posted.result.message_id).toBeDefined();
		for (const room of [roomId, thread]) expect((await request(link, unique('join'), 'room_join', { room_id: room, ext: { remote: { user_id: dave } } })).result).toEqual({});
		expect(await members(roomId)).toEqual(expect.arrayContaining([carolId, daveId]));
		// An exact ID that a user_id holds as it is takes itself, a dash and all.
		const dashed = await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'a_b-zbuhub' } } });
		expect(dashed.result.message_id).toBeDefined();
		expect(await remoteUser(server, 'a_b-zbuhub')).toEqual({ userId: 'a_b-zbuhub@127.0.0.1:8103', account: true });

		// A link that only disconnects keeps its remote users.
		link.close();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await remoteUser(server, carol)).toEqual({ userId: carolId, account: true });

		const revoked = await command(admin, unique('revoke'), `/remote revoke ${server}`, roomId);
		expect(revoked.notice!.params.body.text).toMatch(/Its account and its remote users' posts stay; its remote users leave their rooms and are removed\.$/);
		await vi.waitFor(async () => expect(await remoteUser(server, dave)).toEqual({ account: false }), { timeout: 5_000 });
		expect(await remoteUser(server, carol)).toEqual({ account: false });
		for (const room of [roomId, thread]) expect(await members(room)).not.toEqual(expect.arrayContaining([carolId]));
		expect(await members(thread)).not.toContain(daveId);
		// Their leaves are logged, and their posts keep their author.
		const history = (await request(admin, unique('history'), 'history', { room_id: roomId, limit: 20 })).result;
		expect(history.messages.find((message: { message_id: string }) => message.message_id === posted.result.message_id).from).toMatchObject({ user_id: carolId, ext: { remote: { server, user_id: carol } } });
		const leaves = (history.memberships as Array<{ members: Array<{ user: { user_id: string }; joined: boolean }> }>).flatMap((record) => record.members).filter((member) => !member.joined);
		expect(leaves.map((member) => member.user.user_id)).toEqual(expect.arrayContaining([carolId, daveId]));

		// A new link of the server makes them again, in the other order, with the same user_ids, as many as the cap allows anew.
		link = (await signIn(await invite())).peer;
		expect((await request(link, unique('again'), 'room_join', { room_id: roomId, ext: { remote: { user_id: dave } } })).result).toEqual({});
		expect((await request(link, unique('again'), 'message', { room_id: roomId, body: { text: 'back' }, ext: { remote: { user_id: carol } } })).result.message_id).toBeDefined();
		expect(await remoteUser(server, carol)).toEqual({ userId: carolId, account: true });
		expect(await remoteUser(server, dave)).toEqual({ userId: daveId, account: true });
		expect(await members(roomId)).toEqual(expect.arrayContaining([carolId, daveId]));
		// One that takes another's hashed user_id first leaves that other refused, never named as someone else.
		expect((await request(link, unique('squat'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'c_d-wvq7dh' } } })).result.message_id).toBeDefined();
		const squatted = await request(link, unique('squatted'), 'message', { room_id: roomId, body: { text: 'x' }, ext: { remote: { user_id: 'c d' } } });
		expect(squatted.error).toMatchObject({ code: DENIED, message: 'No user_id is free for that remote user' });
	} finally { await remoteConfig(previous); admin.close(); link.close(); }
});

/** Makes `count` remote users of `server` (host and port `authority`) straight into the store, each joined to `rooms`. */
async function manyRemoteUsers(server: string, authority: string, count: number, rooms: string[]): Promise<string[]> {
	return runInDurableObject(stub(), (instance) => {
		const store = (instance as unknown as { store: ReturnType<typeof openStore> }).store;
		const ids: string[] = [];
		for (let n = 0; n < count; n += 1) {
			const made = store.remote!.ensureUser({ server, remoteId: `m${n}`, name: cleanName(`M ${n}`), now: Date.now(), ipKey: 'ip-many', candidates: [`m${n}@${authority}`] });
			for (const roomId of rooms) store.rooms.changeMembership({ userId: made.user.userId, ipKey: 'ip-many', roomId, join: true, now: Date.now(), system: true });
			ids.push(made.user.userId);
		}
		return ids;
	});
}

it('takes every one of a link\'s remote users out of a room it leaves, page by page, and removes them all once it is in none', async () => {
	const server = 'ws://127.0.0.1:8104/ws';
	const { admin, link, linkId, roomId } = await linked(server);
	try {
		const ids = await manyRemoteUsers(server, '127.0.0.1:8104', 130, [roomId, 'general']);
		const count = () => runInDurableObject(stub(), (instance) => {
			const store = (instance as unknown as { store: ReturnType<typeof openStore> }).store;
			return { inRoom: store.remote!.ownerMembers(server, roomId, 1_000).length, inGeneral: store.remote!.ownerMembers(server, 'general', 1_000).length, users: ids.filter((id) => store.accounts.get(id)).length };
		});
		expect(await count()).toEqual({ inRoom: 130, inGeneral: 130, users: 130 });
		// The link's leave of its one room: they leave it, in pages, and, the link in no room now, go from every other room too.
		expect((await request(link, unique('leave'), 'room_leave', { room_id: roomId })).result).toEqual({});
		await vi.waitFor(async () => expect(await count()).toEqual({ inRoom: 0, inGeneral: 0, users: 0 }), { timeout: 10_000 });
		expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { store: ReturnType<typeof openStore> }).store.accounts.get(linkId)?.rooms)).toEqual([]);
	} finally { admin.close(); link.close(); }
});

it('takes a remote user\'s name from ext.remote.name of each request: a new one has it, a change renames it first, and it never fails the request', async () => {
	const server = 'ws://127.0.0.1:8131/ws';
	const { admin, link, roomId } = await linked(server);
	const bob = unique('bob');
	const bobId = `${bob}@127.0.0.1:8131`;
	const as = (name?: unknown) => ({ ext: { remote: { user_id: bob, ...(name !== undefined ? { name } : {}) } } });
	const nameNow = () => runInDurableObject(stub(), (instance) => (instance as any).store.accounts.get(bobId)?.name);
	try {
		// A `me` that carries only the name the user would have makes nobody; one with another name makes the user so named.
		const ghost = unique('ghost');
		expect((await request(link, unique('me'), 'me', { ext: { remote: { user_id: ghost, name: ghost } } })).result.you.name).toBe(ghost);
		expect(await remoteUser(server, ghost)).toEqual({ account: false });
		// A new remote user takes the name.
		const first = await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'hi' }, ...as('Bob') });
		expect(first.result.message_id).toBeDefined();
		expect((await until(admin, messageFrom(bobId))).frame.params.from).toEqual({ user_id: bobId, name: 'Bob', ext: { remote: { server, user_id: bob } } });
		// The same name changes nothing; another renames the user first, announced as a `me` would be, and the message is theirs as renamed.
		await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'again' }, ...as('Bob') });
		const renamed = await exchange(link, unique('post'), 'message', { room_id: roomId, body: { text: 'renamed' }, ...as('Robert') });
		expect(renamed.frame.result.message_id).toBeDefined();
		expect(renamed.skipped.find((frame) => frame.method === 'user' && frame.params.new?.user_id === bobId)?.params.new).toEqual({ user_id: bobId, name: 'Robert', roles: [], ext: { remote: { server, user_id: bob } } });
		const told = await until(admin, (frame) => frame.method === 'message' && frame.params.body?.text === 'renamed');
		expect(told.skipped.filter((frame) => frame.method === 'user' && frame.params.new?.user_id === bobId).map((frame) => frame.params.new.name)).toEqual(['Robert']);
		expect(told.frame.params.from.name).toBe('Robert');
		// Absent, empty, or no string: unchanged, and the request goes on.
		for (const name of [undefined, '', 42]) {
			expect((await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'same' }, ...as(name) })).result.message_id).toBeDefined();
			expect(await nameNow()).toBe('Robert');
		}
		// Too long: cut to the name limits, never a refusal.
		const long = 'R'.repeat(400);
		expect((await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'long' }, ...as(long) })).result.message_id).toBeDefined();
		const cut = await nameNow();
		expect(cut.length).toBeGreaterThan(0);
		expect(long.startsWith(cut) && cut.length < long.length).toBe(true);
		// Cleaned as any name is: no bidi controls, zero-width characters or runs of spaces; and once stored, the same raw name renames no more.
		const messy = '  Bob\u202e  the\u200b  Builder ';
		await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'messy' }, ...as(messy) });
		expect(await nameNow()).toBe('Bob the Builder');
		const quiet = await exchange(link, unique('post'), 'message', { room_id: roomId, body: { text: 'messy again' }, ...as(messy) });
		expect(quiet.skipped.filter((frame) => frame.method === 'user' && frame.params.new?.user_id === bobId)).toEqual([]);
		const fresh = unique('fresh');
		await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'new' }, ext: { remote: { user_id: fresh, name: messy } } });
		expect(await runInDurableObject(stub(), (instance) => (instance as any).store.accounts.get(`${fresh}@127.0.0.1:8131`)?.name)).toBe('Bob the Builder');
		// Nothing left once cleaned is no name.
		await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'blank' }, ...as('\u200b \u202e') });
		expect(await nameNow()).toBe('Bob the Builder');
		// A new user with no name is named as its exact ID, cleaned as a name is.
		const odd = unique('odd\u202e  id');
		await request(link, unique('post'), 'message', { room_id: roomId, body: { text: 'odd' }, ext: { remote: { user_id: odd } } });
		const oddName = await runInDurableObject(stub(), (instance) => { const store = (instance as any).store; return store.accounts.get(store.remote.user(server, odd).userId)?.name; });
		expect(oddName).toBe(odd.replace('\u202e  ', ' '));
		// A `me` whose name cleans to the stored one changes nothing, and tells no one.
		const same = await exchange(link, unique('me'), 'me', { name: ' Bob\u200b the  Builder ', ...as() });
		expect(same.frame.result.you.name).toBe('Bob the Builder');
		expect(same.skipped.filter((frame) => frame.method === 'user' && frame.params.new?.user_id === bobId)).toEqual([]);
		// A `me`'s own name wins, and keeps its own rules: an over-long one is refused.
		expect((await request(link, unique('me'), 'me', { name: 'Bobby', ...as('Ignored') })).result.you.name).toBe('Bobby');
		expect((await request(link, unique('me'), 'me', { name: long, ...as('Ignored') })).error.code).toBe(-32003);
		// A `me` with the name alone renames.
		expect((await request(link, unique('me'), 'me', as('Bob B'))).result.you.name).toBe('Bob B');
		// A resend is the same request whatever name it carries now.
		const id = unique('resend');
		const sent = await request(link, id, 'message', { room_id: roomId, body: { text: 'once' }, ...as('Bob B') });
		const again = await request(link, id, 'message', { room_id: roomId, body: { text: 'once' }, ...as('Bob C') });
		expect(again.result.message_id).toBe(sent.result.message_id);
		expect(await nameNow()).toBe('Bob C');
		// So is a resent join or leave (kept in accepted_requests): the same id with another name changes nothing more.
		const joinId = unique('join');
		expect((await request(link, joinId, 'room_join', { room_id: roomId, ...as('Bob J') })).result).toEqual({});
		expect((await request(link, joinId, 'room_join', { room_id: roomId, ...as('Bob K') })).result).toEqual({});
		expect(await nameNow()).toBe('Bob K');
		// A leave renames first too.
		expect((await request(link, unique('leave'), 'room_leave', { room_id: roomId, ...as('Bob L') })).result).toEqual({});
		expect(await nameNow()).toBe('Bob L');
	} finally { admin.close(); link.close(); }
});
