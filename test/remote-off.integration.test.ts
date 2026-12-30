import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { type Store } from '../src/store';
import { REMOTE_DDL } from '../src/store/remote';
import { connect, exchange, request } from './helpers/socket';
import { cleanName } from '../src/content/user';

// A whole object made with extension `ext:remote` off: REMOTE_SELF unset
// when it starts, as on a deploy that never set it (vitest.config.ts sets it
// for every other suite; test/remote.integration.test.ts turns it off on a
// running object).

type Runtime = {
	config: { remoteSelf?: string };
	store: Store;
	issueSession(userId: string, origin: string, now: number): Promise<string>;
};

it('starts without ext:remote while REMOTE_SELF is unset', async () => {
	const bindings = env as unknown as { REMOTE_SELF?: string };
	const self = bindings.REMOTE_SELF;
	delete bindings.REMOTE_SELF;
	const stub = env.DEMO.getByName(`remote-off-${crypto.randomUUID()}`);
	const userId = 'plain';
	try {
		const token = await runInDurableObject(stub, (instance) => {
			const runtime = instance as unknown as Runtime;
			expect(runtime.config.remoteSelf).toBeUndefined();
			runtime.store.accounts.register({
				userId, name: cleanName('Plain'), userHandle: 'handle-plain', now: Date.now(), ipKey: 'ip-plain',
				credential: { credentialId: 'cred-plain', userId, publicKey: 'AAAA', counter: 0 },
			});
			return runtime.issueSession(userId, 'http://localhost:5173', Date.now());
		});
		const peer = await connect({ ip: 'r'.repeat(22), stub });
		try {
			const server = await peer.next();
			expect(server.method).toBe('server');
			expect(server.params.capabilities).not.toContain('ext:remote');
			expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
			expect((await request(peer, 'remote', 'command', { room_id: 'general', body: { text: '/remote list' } })).error.message).toMatch(/Unknown command \/remote/);
			// A client's ext.remote is dropped, its other keys kept.
			const you = (await request(peer, 'me', 'me', { ext: { remote: { server: 'ws://x.example/ws' }, color: 'teal' } })).result.you;
			expect(you.ext.color).toBe('teal');
			expect(you.ext).not.toHaveProperty('remote');
			const posted = await exchange(peer, 'post', 'message', { room_id: 'general', body: { text: 'plain' }, ext: { remote: { user_id: 'carol', server: 'ws://x.example/ws' } } });
			const message = posted.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === posted.frame.result.message_id)!;
			expect(message.params).not.toHaveProperty('ext');
			expect(message.params.from).toEqual({ user_id: userId, name: 'Plain' });
			// An ext.remote stored before the server kept it to itself makes no remote user of its holder.
			await runInDurableObject(stub, (_instance, state) => {
				state.storage.sql.exec('UPDATE identities SET ext_json = ? WHERE user_id = ?', JSON.stringify({ remote: { server: 'ws://x.example/ws', user_id: 'carol' } }), userId);
			});
			expect((await request(peer, 'leave', 'room_leave', { room_id: 'general' })).result).toEqual({});
			const joined = await exchange(peer, 'join', 'room_join', { room_id: 'general' });
			expect(joined.frame.result).toEqual({});
			const member = joined.skipped.find((frame) => frame.method === 'room_update' && frame.params.memberships)!.params.memberships[0].members[0];
			expect(member).toMatchObject({ user: { user_id: userId }, joined: true });
			expect(member.user).not.toHaveProperty('ext');
			// Nor do its user objects show it.
			expect((await request(peer, 'me-again', 'me', {})).result.you.ext).not.toHaveProperty('remote');
			const listed = (await request(peer, 'members', 'room_list', { room_id: 'general', members: true, user_id: userId })).result.users;
			expect(listed).toHaveLength(1);
			expect(listed[0].ext ?? {}).not.toHaveProperty('remote');
		} finally { peer.close(); }
		// The owner's webhook route is not there, nor are the extension's tables.
		const wake = await stub.fetch('https://remote.internal/__remote/wake/key', { method: 'POST', body: '{}' });
		expect(wake.status).toBe(404);
		const tables = [...REMOTE_DDL.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((match) => match[1]);
		expect(tables.length).toBeGreaterThan(0);
		await runInDurableObject(stub, (_instance, state) => {
			const made = state.storage.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tables.map(() => '?').join(', ')})`, ...tables).toArray();
			expect(made).toEqual([]);
		});
	} finally { bindings.REMOTE_SELF = self; }
});
