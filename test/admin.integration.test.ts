import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ACCOUNT_USAGE_POLICY, DEFAULT_LIMITS } from '../src/budget';
import { type Store } from '../src/store';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';
import { softPasskey } from './helpers/webauthn';
import { testBrowser } from './helpers/webpush';
import { sqliteIn } from './helpers/store';

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const ADMIN_TOKEN = 'admin-token-0123456789abcdef';
const connect = (origin: string | null = 'http://localhost:5173') => open({ ip: `198.51.100.${nextIp++}`, origin });
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

async function setAdminToken(value: string | undefined): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { adminToken?: string } };
		server.config = { ...server.config, adminToken: value };
	});
}

beforeEach(() => setAdminToken(ADMIN_TOKEN));
afterEach(() => setAdminToken(undefined));

/** Registers a passkey user straight into the store and signs a connection in with a session token. */
async function signedIn(userId: string): Promise<Peer> {
	const token = await runInDurableObject(stub(), async (instance) => {
		const runtime = instance as unknown as {
			store: { accounts: { register(input: Record<string, unknown>): unknown } };
			issueSession(userId: string, origin: string, now: number): Promise<string>;
		};
		runtime.store.accounts.register({
			userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
		return runtime.issueSession(userId, 'http://localhost:5173', Date.now());
	});
	const peer = await connect();
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
	return peer;
}

async function signedInAdmin(): Promise<Peer> {
	const peer = await connect(null);
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
	return peer;
}

/** Runs a command in a room; its reply and the `~private` notice before it, if any. */
async function command(peer: Peer, id: string, text: string, roomId = 'general'): Promise<{ frame: Frame; notice?: Frame; skipped: Frame[] }> {
	const { frame, skipped } = await exchange(peer, id, 'command', { room_id: roomId, body: { text } });
	const notice = skipped.find((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private');
	return { frame, notice, skipped };
}

it('lists and runs the admin commands for admins only', async () => {
	const admin = await signedInAdmin();
	const aliceId = unique('alice');
	const alice = await signedIn(aliceId);
	try {
		const help = await command(admin, 'help', '/help');
		expect(help.frame.result).toEqual({});
		// Each form of a command on its own line.
		expect(help.notice!.params.body.text).toContain('- `/admin @user`: Make a registered user an admin (admin-only)');
		expect(help.notice!.params.body.text).toContain('- `/admin remove @user`: Make a user no longer an admin (admin-only)');
		expect(help.notice!.params.body.text).toContain('/kick @user');
		expect(help.notice!.params.body.text).toContain('/status');
		expect(help.notice!.params.body.text).toContain('/rename @user <new_user_id>');
		// Admins' commands say so; everyone else's don't.
		expect(help.notice!.params.body.text).toContain('- `/kick @user`: Remove a user from this room (admin-only)');
		expect(help.notice!.params.body.text).toContain('/invite-reset @user');
		expect(help.notice!.params.body.text).not.toMatch(/`\/invite-bot`.*\(admin-only\)/);
		// Listed alphabetically.
		const listed = [...help.notice!.params.body.text.matchAll(/^- `\/([a-z-]+(?: [a-z]+)?)/gm)].map((match) => match[1]);
		expect(listed.length).toBeGreaterThan(10);
		expect(listed).toEqual([...listed].sort());

		const plain = await command(alice, 'help', '/help');
		expect(plain.notice!.params.body.text).toContain('/invite-bot');
		expect(plain.notice!.params.body.text).not.toContain('/kick');
		expect(plain.notice!.params.body.text).not.toContain('(admin-only)');
		for (const text of ['/status', '/kick admin', `/admin ${aliceId}`]) {
			const denied = await command(alice, `denied-${text}`, text);
			expect(denied.frame.error.code).toBe(-32001);
			expect(denied.frame.error.message).toMatch(/Only an admin/);
		}
	} finally { admin.close(); alice.close(); }
});

it('ext:command_list lists each form the user may run, with its hint, uses and requires, in /help\'s order', async () => {
	const admin = await signedInAdmin();
	const aliceId = unique('alice');
	const alice = await signedIn(aliceId);
	try {
		const list = async (peer: Peer, id: string) => (await request(peer, id, 'ext:command_list', {})).result.commands as Array<{ name: string; group?: string; description: string; hint?: string; uses?: string[]; requires?: string[] }>;
		const helped = async (peer: Peer, id: string) => [...(await command(peer, id, '/help')).notice!.params.body.text.matchAll(/^- `\/([^`]+)`/gm)].map((match) => match[1]);
		const usage = (form: { name: string; hint?: string }) => form.hint ? `${form.name} ${form.hint}` : form.name;

		const all = await list(admin, 'admin-list');
		expect(all.map(usage)).toEqual(await helped(admin, 'admin-help'));
		// Sorted by name, a name that starts another first.
		expect(all.map((form) => form.name)).toEqual(all.map((form) => form.name).sort());
		for (const form of all) {
			expect(Object.keys(form).every((key) => ['name', 'group', 'description', 'hint', 'uses', 'requires'].includes(key))).toBe(true);
			// Every entry has a group the extension defines.
			expect(['all', 'guest', 'member', 'room', 'role', 'admin']).toContain(form.group);
			expect(form.name).toMatch(/^[a-z-]+( [a-z]+)?$/);
			expect(form.description).not.toBe('');
			if (form.uses) expect(form.uses.length).toBeGreaterThan(0);
			// What a form requires it uses.
			if (form.requires) expect(form.requires.every((field) => form.uses!.includes(field))).toBe(true);
		}
		const byName = new Map(all.map((form) => [form.name, form]));
		// A fixed word after the name is a form of its own; uses name the fields the form reads.
		expect(byName.get('kick')).toEqual({ name: 'kick', group: 'admin', description: 'Remove a user from this room', hint: '@user', uses: ['room_id'], requires: ['room_id'] });
		expect(byName.get('admin')).toEqual({ name: 'admin', group: 'admin', description: 'Make a registered user an admin', hint: '@user' });
		expect(byName.get('admin remove')).toEqual({ name: 'admin remove', group: 'admin', description: 'Make a user no longer an admin', hint: '@user' });
		expect(byName.get('emoji add')).toEqual({ name: 'emoji add', group: 'role', description: 'Add a custom emoji, or replace its image, from one attached image', hint: ':<name>:', uses: ['body.embeds'], requires: ['body.embeds'] });
		expect(byName.get('emoji remove')).toEqual({ name: 'emoji remove', group: 'role', description: 'Remove a custom emoji', hint: ':<name>:' });
		expect(byName.get('avatar')).toEqual({ name: 'avatar', group: 'member', description: 'Set your avatar from one attached image', uses: ['body.embeds'], requires: ['body.embeds'] });
		expect(byName.get('avatar override')).toEqual({ name: 'avatar override', group: 'member', description: 'Set the avatar of a bot you own, or as an admin anyone\'s, from one attached image', hint: '@user', uses: ['body.embeds'], requires: ['body.embeds'] });
		expect(byName.get('server')).toEqual({ name: 'server', group: 'admin', description: 'Show this server\'s title, description, and avatar' });
		// Without an image, /server avatar clears it: it uses one, and requires none.
		expect(byName.get('server avatar')).toMatchObject({ uses: ['body.embeds'] });
		expect(byName.get('server avatar')!.requires).toBeUndefined();
		expect(byName.get('toggle')!.hint).toBe('activity|uploads|presence|addmember|livetext');
		expect(byName.get('server title')!.hint).toBe('[<text>]');
		// The admin user never holds a passkey, so it is offered neither form of /logins; /passkeys, deprecated, is offered to no one.
		expect(all.map((form) => form.name).filter((name) => name.startsWith('passkeys') || name.startsWith('logins'))).toEqual([]);
		// The admin user holds no device tokens, so it is offered only the list.
		expect(all.map((form) => form.name).filter((name) => name.startsWith('invite-device'))).toEqual(['invite-device list']);
		expect(['history export', 'history import', 'history status'].map((name) => byName.get(name)?.hint)).toEqual(['[<room_id>...]', '<key> [dry-run] [match|new] [renumber] [restart]', undefined]);
		// The user-target commands read the user from the text alone.
		for (const name of ['admin', 'invite-reset', 'invite-token', 'purge', 'rename', 'role', 'history import']) expect(byName.get(name)!.uses).toBeUndefined();

		// A command's forms share its group: the audience it is for.
		expect(Object.fromEntries(['help', 'embed-append', 'avatar', 'invite-bot', 'invite-device list', 'emoji remove', 'history status', 'toggle'].map((name) => [name, byName.get(name)!.group]))).toEqual({
			'help': 'all', 'embed-append': 'all', 'avatar': 'member', 'invite-bot': 'member', 'invite-device list': 'member', 'emoji remove': 'role', 'history status': 'admin', 'toggle': 'admin',
		});
		const word = (name: string) => name.split(' ')[0];
		for (const form of all) expect(form.group, form.name).toBe(all.find((other) => word(other.name) === word(form.name))!.group);

		// A registered user gets their own, and none of the admins'.
		const own = await list(alice, 'alice-list');
		expect(own.map(usage)).toEqual(await helped(alice, 'alice-help'));
		expect(own.map((form) => form.name)).toEqual(['avatar', 'avatar override', 'embed-append', 'embed-terminal', 'help', 'invite-bot', 'invite-device add', 'invite-device list', 'invite-device remove', 'logins list', 'logins remove', 'webhook', 'webhook add', 'webhook pause', 'webhook remove', 'webhook resume']);
		expect(own.filter((form) => form.name.startsWith('invite-device')).map((form) => form.hint)).toEqual(['[<id>]', undefined, '<id>']);
		expect(own.find((form) => form.name === 'logins remove')).toEqual({ name: 'logins remove', group: 'member', description: 'Remove one of the ways you sign in, but not the last', hint: '<n>' });

		// It changes with the user's roles: /emoji for a friend.
		expect((await command(admin, 'friend', `/role ${aliceId} friend`)).frame.result).toEqual({});
		expect((await list(alice, 'friend-list')).map((form) => form.name)).toEqual(expect.arrayContaining(['emoji add', 'emoji remove']));
	} finally { admin.close(); alice.close(); }
});

/** A connection's ext:command_list names, in order. */
async function listed(peer: Peer, id: string): Promise<string[]> {
	return ((await request(peer, id, 'ext:command_list', {})).result.commands as Array<{ name: string }>).map((form) => form.name);
}

async function setGuestPosting(value: boolean): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { guestPosting: boolean } };
		server.config = { ...server.config, guestPosting: value };
	});
}

it('ext:command_list follows who may run each command: bots, guests, mods, and before auth', async () => {
	const admin = await signedInAdmin();
	const ownerId = unique('owner');
	const owner = await signedIn(ownerId);
	const modId = unique('mod');
	const mod = await signedIn(modId);
	const early = await connect();
	const guest = await connect();
	let bot: Peer | undefined;
	try {
		// Before auth: denied, as `command` is; without an id, no reply at all.
		await early.next();
		early.send({ method: 'ext:command_list', params: {} });
		const refused = await exchange(early, 'early', 'ext:command_list', {});
		expect(refused.frame.error).toMatchObject({ code: -32001, message: 'Authenticate first' });
		// The welcome notice may come first; no reply does.
		expect(refused.skipped.filter((frame) => 'id' in frame)).toEqual([]);

		// A bot: /avatar and live text, not the owners' commands or /emoji.
		const invited = await command(owner, 'invite-bot', '/invite-bot');
		const token = /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(invited.notice!.params.body.text)![1];
		bot = await connect(null);
		await bot.next();
		expect((await request(bot, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(`bot_${ownerId}`);
		expect(await listed(bot, 'bot-list')).toEqual(['avatar', 'embed-append', 'embed-terminal', 'help']);
		// Even with a role that may use /emoji: a bot is no owner.
		await command(admin, 'bot-mod', `/role bot_${ownerId} mod`);
		expect(await listed(bot, 'bot-mod-list')).toEqual(['avatar', 'embed-append', 'embed-terminal', 'help']);

		// A mod: the owners' commands and /emoji, none of the admins'.
		await command(admin, 'mod', `/role ${modId} mod`);
		expect(await listed(mod, 'mod-list')).toEqual(['avatar', 'avatar override', 'embed-append', 'embed-terminal', 'emoji add', 'emoji remove', 'help', 'invite-bot', 'invite-device add', 'invite-device list', 'invite-device remove', 'logins list', 'logins remove', 'webhook', 'webhook add', 'webhook pause', 'webhook remove', 'webhook resume']);

		// A guest who may only read: /help alone; one who may post also gets live text.
		await guest.next();
		await request(guest, 'auth', 'auth', { scheme: 'guest' });
		expect(await listed(guest, 'guest-posting')).toEqual(['embed-append', 'embed-terminal', 'help']);
		await setGuestPosting(false);
		expect(await listed(guest, 'guest-reading')).toEqual(['help']);
		// Such a guest is told it only reads, with room_id or without.
		for (const params of [{ room_id: 'general' }, {}]) {
			const { frame } = await exchange(guest, `guest-terminal-${Object.keys(params).length}`, 'command', { ...params, body: { text: '/embed-terminal build' } });
			expect(frame.error).toMatchObject({ code: -32001, message: expect.stringMatching(/^Guests can only read\. Sign in or register/) });
		}
	} finally {
		await setGuestPosting(true);
		admin.close(); owner.close(); mod.close(); early.close(); guest.close(); bot?.close();
	}
});

it('matches command and form names exactly: /KICK and /Help are unknown, /server Title no form', async () => {
	const admin = await signedInAdmin();
	const aliceId = unique('alice');
	const alice = await signedIn(aliceId);
	try {
		for (const [id, text, name] of [['upper-kick', `/KICK ${aliceId}`, 'KICK'], ['title-kick', `/Kick @${aliceId}`, 'Kick'], ['help', '/Help', 'Help']] as const) {
			const unknown = await command(admin, id, text);
			expect(unknown.frame.error, text).toEqual({ code: -32602, message: `Unknown command /${name}; try /help` });
			expect(unknown.notice, text).toBeUndefined();
		}
		// A form's words too: `/server Title` names no form, and changes nothing.
		const title = await command(admin, 'server-title', '/server Title Mine');
		expect(title.frame.error.code).toBe(-32602);
		expect(title.frame.error.message).toMatch(/^Usage: \/server, /);
		// The names as listed still work.
		expect((await command(admin, 'help-lower', '/help')).frame.result).toEqual({});
		const kicked = await command(admin, 'kick', `/kick ${aliceId}`);
		expect(kicked.frame.result).toEqual({});
		expect(kicked.notice!.params.body.text).toBe(`Removed \`${aliceId}\` from this room.`);
	} finally { admin.close(); alice.close(); }
});

it('refuses a command that requires room_id when it comes without one, rather than run it in the default room', async () => {
	const admin = await signedInAdmin();
	const aliceId = unique('alice');
	const alice = await signedIn(aliceId);
	try {
		for (const [id, text] of [['kick', `/kick ${aliceId}`], ['terminal', '/embed-terminal build'], ['append', '/embed-append Hi']] as const) {
			const refused = await exchange(admin, `no-room-${id}`, 'command', { body: { text } });
			expect(refused.frame.error, text).toEqual({ code: -32602, message: `Send /${text.slice(1).split(' ')[0]} from a room, with its room_id` });
			// Nothing ran: no notice, and alice is still in general.
			expect(refused.skipped.filter((frame) => frame.method === 'message' || frame.method === 'room_update'), text).toEqual([]);
		}
		// The socket stays open, and the same command with room_id runs.
		const kicked = await command(admin, 'kick', `/kick ${aliceId}`);
		expect(kicked.frame.result).toEqual({});
		expect(kicked.notice!.params.body.text).toBe(`Removed \`${aliceId}\` from this room.`);
		// Commands that do not require it still default to general.
		expect((await exchange(admin, 'help', 'command', { body: { text: '/help' } })).frame.result).toEqual({});
	} finally { admin.close(); alice.close(); }
});

it('ext:command_list leaves out what uploads and live text turned off refuse, /emoji remove staying', async () => {
	const admin = await signedInAdmin();
	const modId = unique('mod');
	const mod = await signedIn(modId);
	try {
		await command(admin, 'mod', `/role ${modId} mod`);
		const offered = ['avatar', 'embed-append', 'embed-terminal', 'emoji add', 'emoji remove'];
		const shown = async (id: string) => (await listed(mod, id)).filter((name) => offered.includes(name));
		expect(await shown('on')).toEqual(offered);
		expect((await command(admin, 'uploads-off', '/toggle uploads')).frame.result).toEqual({});
		// /emoji add is refused while uploads are off ("Uploads are turned off here"); a removal still works.
		expect(await shown('uploads-off')).toEqual(['embed-append', 'embed-terminal', 'emoji remove']);
		const help = (await command(mod, 'help-uploads-off', '/help')).notice!.params.body.text;
		expect(help).not.toContain('/emoji add');
		expect(help).toContain('/emoji remove');
		expect((await command(admin, 'livetext-off', '/toggle livetext')).frame.result).toEqual({});
		expect(await shown('both-off')).toEqual(['emoji remove']);
		expect((await command(admin, 'uploads-on', '/toggle uploads')).frame.result).toEqual({});
		expect((await command(admin, 'livetext-on', '/toggle livetext')).frame.result).toEqual({});
		expect(await shown('back')).toEqual(offered);
	} finally { admin.close(); mod.close(); }
});

it('/admin makes a registered user an admin, but not a guest, bot, or unknown user', async () => {
	const admin = await signedInAdmin();
	const userId = unique('carol');
	const carol = await signedIn(userId);
	const guest = await connect();
	try {
		await guest.next();
		const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest' })).result.you.user_id;

		expect((await command(carol, 'before', '/status')).frame.error.code).toBe(-32001);
		const granted = await command(admin, 'grant', `/admin ${userId}`);
		expect(granted.frame.result).toEqual({});
		expect(granted.notice!.params.body.text).toBe(`**Name of ${userId}** (\`${userId}\`) is now an admin.`);
		expect((await command(admin, 'again', `/admin @${userId}`)).notice!.params.body.text).toMatch(/is already an admin/);
		// The new admin can run the admin commands, /admin included.
		expect((await command(carol, 'after', '/status')).frame.result).toEqual({});

		for (const target of [guestId, 'bot_nobody', 'nobody_123']) {
			expect((await command(admin, `bad-${target}`, `/admin ${target}`)).frame.error.code).toBe(-32602);
		}
		expect((await command(admin, 'usage', '/admin')).frame.error.message).toBe('Usage: /admin @user, or /admin remove @user');
	} finally { admin.close(); carol.close(); guest.close(); }
});

it('/kick removes a registered user or a guest from the room of the command', async () => {
	const admin = await signedInAdmin();
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	const guest = await connect();
	try {
		await guest.next();
		const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest' })).result.you.user_id;

		const kicked = await command(admin, 'kick-bob', `/kick @${bobId}`);
		expect(kicked.frame.result).toEqual({});
		expect(kicked.notice!.params.body.text).toBe(`Removed \`${bobId}\` from this room.`);
		const left = await until(bob, (frame) => frame.method === 'room_update' && frame.params.left !== undefined);
		expect(left.frame.params.left).toEqual([{ room_id: 'general' }]);
		// The leave is stored: bob's joined rooms no longer include general.
		const rooms = await request(bob, 'rooms', 'room_list', { filter: 'joined' });
		expect(rooms.result.joined.map((room: { room_id: string }) => room.room_id)).not.toContain('general');
		// Kicking again finds nobody to remove; bob may join again.
		expect((await command(admin, 'kick-bob-again', `/kick ${bobId}`)).frame.error.code).toBe(-32602);
		expect((await request(bob, 'rejoin', 'room_join', { room_id: 'general' })).result).toEqual({});

		expect((await command(admin, 'kick-guest', `/kick ${guestId}`)).frame.result).toEqual({});
		const guestLeft = await until(guest, (frame) => frame.method === 'room_update' && frame.params.left !== undefined);
		expect(guestLeft.frame.params.left).toEqual([{ room_id: 'general' }]);

		// Kicking yourself is well formed but not allowed: denied (§1.1).
		expect((await command(admin, 'kick-self', '/kick admin')).frame.error.code).toBe(-32001);
		expect((await command(admin, 'kick-nobody', '/kick nobody_123')).frame.error.code).toBe(-32602);
		// Mistakes are shown, not counted as policy violations: the socket stays open.
		expect((await command(admin, 'kick-usage', '/kick')).frame.error.message).toBe('Usage: /kick @user');
		expect(admin.closed()).toBeUndefined();
	} finally { admin.close(); bob.close(); guest.close(); }
});

it('/users dormant lists the room\'s dormant members for admins: how long, when last seen, and how each signs in', async () => {
	const DAY = 86_400_000;
	const admin = await signedInAdmin();
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	const longId = unique('long');
	const shortId = unique('short');
	const awakeId = unique('awake');
	for (const id of [longId, shortId, awakeId]) await registered(id);
	const setDormancy = (days: number) => runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { dormantAccountDays: number } };
		const saved = server.config.dormantAccountDays;
		server.config = { ...server.config, dormantAccountDays: days };
		const store = sqliteIn(instance) as unknown as { config: { dormantAccountMs: number } };
		store.config.dormantAccountMs = days * DAY;
		return saved;
	});
	const saved = await setDormancy(60);
	try {
		const roomId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Sleepers' })).result.room_id;
		for (const id of [longId, shortId, awakeId, bobId]) expect((await request(admin, unique('add'), 'room_join', { room_id: roomId, user_id: id })).result).toEqual({});
		await runInDurableObject(stub(), async (instance, state) => {
			const now = Date.now();
			const sql = state.storage.sql;
			const sleep = (id: string, dormantDays: number, seenDays: number) => {
				sql.exec('UPDATE identities SET dormant_ms = ?, created_ms = ?, updated_ms = ?, seen_ms = 0 WHERE user_id = ?', now - dormantDays * DAY, now - 90 * DAY, now - seenDays * DAY, id);
				sql.exec('UPDATE memberships SET dormant = 1 WHERE user_id = ?', id);
			};
			sleep(longId, 37, 43);
			sleep(shortId, 3, 63);
			// Long also signs in with Bluesky, an invite token and two device tokens.
			sql.exec("INSERT INTO credentials (credential_id, user_id, public_key_json, sign_count, transports_json, created_ms, updated_ms) VALUES (?, ?, '{}', 0, '[]', ?, ?)", `ext:did:plc:${longId}`, longId, now, now);
			// Short's name tries to add a line and a link; its reset token has expired, so it signs in with none.
			sql.exec("UPDATE identities SET name = ? WHERE user_id = ?", 'Evil\n- [x](https://e.example) *b*&NewLine;', shortId);
			await state.storage.put({
				[`invite:${shortId}`]: { v: 1, tokenKey: 'invite-token:y', expiresMs: now - 1 },
				[`invite:${longId}`]: { v: 1, tokenKey: 'invite-token:x' },
				[`devices:${longId}`]: { v: 1, devices: [{ name: 'laptop', tokenKey: 'device-token:a' }, { name: 'phone', tokenKey: 'device-token:b' }] },
			});
			void instance;
		});

		// Admins only.
		expect((await command(bob, 'list-bob', '/users dormant', roomId)).frame.error.code).toBe(-32001);
		const listed = await command(admin, 'list', '/users dormant', roomId);
		expect(listed.frame.result).toEqual({});
		expect(listed.notice!.params.body.text).toBe([
			'**2 dormant members in this room**, longest dormant first:',
			`- Name of ${longId.replace('_', '\\_')} (\`@${longId}\`): dormant 37 days, seen 43 days ago, auth: passkey, external (bluesky), token, device, device`,
			`- Evil - \\[x\\](https://e.example) \\*b\\*\\&NewLine; (\`@${shortId}\`): dormant 3 days, seen 63 days ago, auth: passkey`,
		].join('\n'));
		// With idleAccountSeconds set, a device token unused that long no longer signs in, so it is left out.
		const savedIdle = await runInDurableObject(stub(), async (instance, state) => {
			const server = instance as unknown as { config: { limits: Record<string, number> } };
			const idle = server.config.limits.idleAccountSeconds;
			server.config = { ...server.config, limits: { ...server.config.limits, idleAccountSeconds: 30 * 86_400 } };
			await state.storage.put({
				'device-token:a': { v: 1, userId: longId, device: 'laptop', createdMs: Date.now() - 90 * DAY, usedMs: Date.now() - DAY },
				'device-token:b': { v: 1, userId: longId, device: 'phone', createdMs: Date.now() - 90 * DAY, usedMs: Date.now() - 40 * DAY },
			});
			return idle;
		});
		try {
			expect((await command(admin, 'list-idle', '/users dormant', roomId)).notice!.params.body.text).toContain('auth: passkey, external (bluesky), token, device\n');
		} finally {
			await runInDurableObject(stub(), async (instance, state) => {
				const server = instance as unknown as { config: { limits: Record<string, number> } };
				server.config = { ...server.config, limits: { ...server.config.limits, idleAccountSeconds: savedIdle } };
				await state.storage.delete(['device-token:a', 'device-token:b']);
			});
		}
		// It takes no words.
		expect((await command(admin, 'list-words', '/users dormant 2', roomId)).frame.error.message).toBe('Usage: /users dormant, or /users online');

		await setDormancy(0);
		expect((await command(admin, 'list-off', '/users dormant', roomId)).notice!.params.body.text).toBe('Dormancy is off on this server: set DORMANT_ACCOUNT_DAYS to turn it on.');
	} finally {
		await setDormancy(saved);
		admin.close(); bob.close();
	}
});

it('/users dormant splits a long list into notices of at most 16 KiB, and says how many more past 500', async () => {
	const DAY = 86_400_000;
	const admin = await signedInAdmin();
	const saved = await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { dormantAccountDays: number } };
		const days = server.config.dormantAccountDays;
		server.config = { ...server.config, dormantAccountDays: 60 };
		(sqliteIn(instance) as unknown as { config: { dormantAccountMs: number } }).config.dormantAccountMs = 60 * DAY;
		return days;
	});
	try {
		const roomId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Many sleepers' })).result.room_id;
		const prefix = unique('many');
		await runInDurableObject(stub(), (_instance, state) => {
			const now = Date.now();
			const sql = state.storage.sql;
			for (let index = 0; index < 520; index++) {
				const id = `${prefix}_${String(index).padStart(3, '0')}`;
				sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, dormant_ms) VALUES (?, ?, ?, 'registered', ?, ?, ?)", id, `h-${id}`, 'N'.repeat(100), now - 90 * DAY, now - 90 * DAY, now - DAY);
				sql.exec('INSERT INTO memberships (room_id, user_id, dormant) VALUES (?, ?, 1)', roomId, id);
			}
			sql.exec('UPDATE rooms SET member_count = member_count + 520 WHERE room_id = ?', roomId);
		});
		const listed = await command(admin, 'list-many', '/users dormant', roomId);
		expect(listed.frame.result).toEqual({});
		const notices = listed.skipped.filter((frame) => frame.method === 'message' && frame.params.from.user_id === '~private').map((frame) => frame.params.body.text as string);
		expect(notices.length).toBeGreaterThan(3);
		for (const text of notices) expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(16 * 1024);
		const lines = notices.join('\n').split('\n');
		expect(lines[0]).toBe('**520 dormant members in this room**, longest dormant first:');
		expect(lines.filter((line) => line.startsWith('- '))).toHaveLength(500);
		expect(lines.at(-1)).toBe('…and 20 more not listed.');
	} finally {
		await runInDurableObject(stub(), (instance) => {
			const server = instance as unknown as { config: { dormantAccountDays: number } };
			server.config = { ...server.config, dormantAccountDays: saved };
			(sqliteIn(instance) as unknown as { config: { dormantAccountMs: number } }).config.dormantAccountMs = saved * DAY;
		});
		admin.close();
	}
});

it('/users online lists the room\'s connected members for admins: each connection\'s agent, origin, sign-in and age', async () => {
	const admin = await signedInAdmin();
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	// A guest whose client names itself in its auth request, with markdown and a line break; its User-Agent header is not shown.
	const guest = await open({ ip: `198.51.100.${nextIp++}`, origin: 'http://localhost:5173', headers: { 'User-Agent': 'Mozilla/5.0 hidden' } });
	await guest.next();
	const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest', agent: 'bottomless-web/0.3 *b* [x](y)\n- fake' })).result.you.user_id as string;
	// And a connection that has not signed in, which no room lists.
	const pending = await connect();
	await pending.next();
	try {
		expect((await command(bob, 'list-bob', '/users online')).frame.error.code).toBe(-32001);
		expect((await command(admin, 'list-words', '/users everyone')).frame.error.message).toBe('Usage: /users dormant, or /users online');
		expect((await command(admin, 'list-more', '/users online now')).frame.error.message).toBe('Usage: /users dormant, or /users online');

		const listed = await command(admin, 'list', '/users online');
		expect(listed.frame.result).toEqual({});
		const text = listed.notice!.params.body.text as string;
		const lines = text.split('\n');
		expect(lines[0]).toMatch(/^\*\*\d+ members of this room online\*\*, \d+ connections:$/);
		const after = (line: string) => lines[lines.indexOf(line) + 1];
		const guestLine = `- Guest ${guestId.slice('guest_'.length)} (\`@${guestId}\`), guest`;
		const bobLine = `- Name of ${bobId.replace('_', '\\_')} (\`@${bobId}\`)`;
		expect(after(guestLine)).toMatch(/^  - agent: `bottomless-web\/0\.3 \*b\* \[x\]\(y\) - fake`, from `http:\/\/localhost:5173`, via guest, connected \d+s ago, last request \d+s ago$/);
		expect(after(bobLine)).toMatch(/^  - no agent, from `http:\/\/localhost:5173`, via session token, connected \d+s ago, last request \d+s ago$/);
		expect(text).toContain('(`@admin`), admin\n  - no agent, via admin token, connected ');
		expect(text).not.toContain('not signed in');
		expect(text).not.toContain('Mozilla');

		// Bob's device tokens and push registrations, and the device a connection signed in with.
		const minted = await command(bob, 'device', '/invite-device add laptop');
		const deviceToken = minted.notice!.params.body.text.match(/```\n(apron_device_[A-Za-z0-9_-]{43})\n```/)![1] as string;
		expect((await command(bob, 'device-2', '/invite-device add phone')).frame.result).toEqual({});
		const laptop = await connect(null);
		await laptop.next();
		expect((await request(laptop, 'auth', 'auth', { scheme: 'token', token: deviceToken, agent: 'apron-ios/1.2' })).result.you.user_id).toBe(bobId);
		const browser = await testBrowser();
		expect((await request(bob, 'push', 'push_register', { kind: 'webpush', url: `https://push.example.net/send/${bobId}`, subscription_keys: { p256dh: browser.p256dh, auth: browser.auth } })).result).toEqual({ state: 'on' });
		try {
			const devices = (await command(admin, 'list-devices', '/users online')).notice!.params.body.text as string;
			const bobLines = devices.split('\n');
			const at = bobLines.indexOf(`${bobLine}, devices: laptop, phone, push: 1`);
			expect(at, devices).toBeGreaterThan(0);
			expect(bobLines[at + 1]).toMatch(/^  - no agent, from `http:\/\/localhost:5173`, via session token, /);
			expect(bobLines[at + 2]).toMatch(/^  - agent: `apron-ios\/1\.2`, via device token \(laptop\), connected \d+s ago, last request \d+s ago$/);
		} finally { laptop.close(); }

		// Another room lists only its own members.
		const roomId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Few' })).result.room_id;
		expect((await request(admin, unique('add'), 'room_join', { room_id: roomId, user_id: bobId })).result).toEqual({});
		const few = (await command(admin, 'list-few', '/users online', roomId)).notice!.params.body.text as string;
		expect(few.split('\n').filter((line) => line.startsWith('- '))).toEqual([expect.stringContaining('(`@admin`)'), `${bobLine}, devices: laptop, phone, push: 1`]);
		expect(few.startsWith('**2 members of this room online**, 2 connections:\n')).toBe(true);

		// An idle connection says so.
		expect((await request(guest, 'idle', 'status', { idle: 0 })).result).toEqual({});
		const again = (await command(admin, 'list-again', '/users online')).notice!.params.body.text as string;
		const againLines = again.split('\n');
		expect(againLines[againLines.indexOf(guestLine) + 1]).toMatch(/ ago, idle$/);
	} finally { admin.close(); bob.close(); guest.close(); pending.close(); }
});

it('/status leads with the server state, then the Cloudflare usage and the demo budgets', async () => {
	const admin = await signedInAdmin();
	try {
		const status = await command(admin, 'status', '/status');
		expect(status.frame.result).toEqual({});
		const text: string = status.notice!.params.body.text;
		expect(status.notice!.params.body.format).toBe('markdown');
		// Why the server refuses work comes first: here, nothing.
		expect(text).toMatch(/^\*\*State: open\*\*\n- Storage overruns today: 0 \(each charged and logged\)/);
		expect(text).toMatch(/^- Throttles tripped in the last 24 hours: (none|.+)$/m);
		// Tests configure no account analytics, so only the object's budgets show.
		expect(text).toContain('no usage sample');
		// Lists, not GFM tables, so strict CommonMark clients render it.
		expect(text).not.toContain('|');
		// Each against the ceiling that refuses work, and from the counter that does.
		expect(text).toMatch(new RegExp(`^- Foreground SQL rows written: [\\d,]+ / ${DEFAULT_LIMITS.foregroundWritesPerDay.toLocaleString('en-US')} \\(\\d+%\\)$`, 'm'));
		expect(text).toMatch(new RegExp(`^- Frames: [1-9][\\d,]* / ${DEFAULT_LIMITS.processedFramesPerDay.toLocaleString('en-US')} \\(\\d+%\\)$`, 'm'));
		expect(text).toMatch(new RegExp(`^- Registered users: [\\d,]+ / ${DEFAULT_LIMITS.registeredAccounts.toLocaleString('en-US')}`, 'm'));
		expect(text).toMatch(/^- Database: /m);
		// Nor the budget guard's zone and token: a plan that relies on the guard says it can't work.
		if (ACCOUNT_USAGE_POLICY.monthly) expect(text).toMatch(/^\*\*Edge stop\*\* \(`apron_budget_stop`\): \*\*not working\*\*: `ZONE_ID` or `EDGE_STOP_TOKEN` is not set/m);
		else expect(text).not.toContain('Edge stop');
	} finally { admin.close(); }
});

it('/status shows active users read back from the METRICS dataset where configured, or why not', async () => {
	type Configured = { runtimeEnv: { ACCOUNT_ID?: string; ACCOUNT_ANALYTICS_TOKEN?: string; METRICS_DATASET?: string } };
	const admin = await signedInAdmin();
	const queries: string[] = [];
	let status = 200;
	// The account usage reading, now configured too, fails: only its section is affected.
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.endsWith('/analytics_engine/sql')) return new Response('{}', { status: 500 });
		const sql = String(init?.body);
		queries.push(sql);
		if (status !== 200) return new Response('denied', { status });
		// The first point of all, a day ago; or each window's distinct users.
		if (!sql.includes('COUNT(DISTINCT')) return new Response(JSON.stringify({ data: [{ first: new Date(Date.now() - 86_400_000).toISOString().slice(0, 19).replace('T', ' ') }] }));
		return new Response(JSON.stringify({ data: [{ bucket: 'read', users: '12' }, { bucket: 'write', users: 3 }] }));
	});
	const configure = (on: boolean) => runInDurableObject(stub(), (instance) => {
		const runtime = (instance as unknown as Configured).runtimeEnv;
		if (on) Object.assign(runtime, { ACCOUNT_ID: 'account-1', ACCOUNT_ANALYTICS_TOKEN: 'token-1', METRICS_DATASET: 'apron_server_metrics_test' });
		else { delete runtime.ACCOUNT_ID; delete runtime.ACCOUNT_ANALYTICS_TOKEN; delete runtime.METRICS_DATASET; }
	});
	try {
		// Not configured (as in every other test): no line, and no query.
		expect((await command(admin, 'status-plain', '/status')).notice!.params.body.text).not.toContain('Active users');
		expect(queries).toEqual([]);
		await configure(true);
		const text: string = (await command(admin, 'status-active', '/status')).notice!.params.body.text;
		const since = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
		expect(text).toMatch(new RegExp(`^- Active users \\(read / wrote\\): today 12 / 3 · last 7 days 12 / 3 · last 30 days 12 / 3 \\(counted since ${since}\\)$`, 'm'));
		expect(queries).toHaveLength(4);
		expect(queries.every((sql) => sql.includes('FROM apron_server_metrics_test WHERE'))).toBe(true);
		status = 403;
		expect((await command(admin, 'status-refused', '/status')).notice!.params.body.text).toMatch(/^- Active users \(read \/ wrote\): unavailable \(Analytics Engine HTTP 403: denied\)$/m);
	} finally {
		vi.restoreAllMocks();
		await configure(false);
		admin.close();
	}
});

it.runIf(ACCOUNT_USAGE_POLICY.billCap)('/status estimates the bill against the bill cap', async () => {
	const now = Date.now();
	const day = new Date(now).toISOString().slice(0, 10);
	const zero = { workerRequests: 0, durableObjectRequests: 0, durableObjectDurationGbSeconds: 0, sqlRowsRead: 0, sqlRowsWritten: 0 };
	// 30 million Worker requests this month, one million of them today: $6 of overage, $0.30 of it today.
	const snapshot = {
		day, sampledAt: now, ...zero, workerRequests: 1_000_000, storedBytes: 0, workerCpuMs: 0, logBytes: 0,
		month: { month: day.slice(0, 7), ...zero, workerRequests: 30_000_000, workerCpuMs: 0, logBytes: 0 },
		stop: false, exceeded: [],
	};
	await runInDurableObject(stub(), (instance) => {
		(instance as unknown as { accountUsage: { restore(snapshot: unknown): void } }).accountUsage.restore(snapshot);
	});
	const admin = await signedInAdmin();
	try {
		const text: string = (await command(admin, 'status', '/status')).notice!.params.body.text;
		expect(text).toContain('stops past $5 of overage in a UTC day or $25 in a month');
		expect(text).toContain(`- Estimated bill for ${day.slice(0, 7)}: $11 ($5 plan + $6 overage: Worker requests $6)`);
		expect(text).toContain('- Overage added today: $0.30 of $5');
		expect(text).toContain('- Overage this month: $6 of $25');
	} finally {
		admin.close();
		await runInDurableObject(stub(), (instance) => {
			(instance as unknown as { accountUsage: { restore(snapshot: unknown): void } }).accountUsage.restore(null);
		});
	}
});

it('/rename moves a registered user, their passkey, rooms and admin status to a new user_id', async () => {
	const admin = await signedInAdmin();
	const fromId = unique('dave');
	const toId = unique('david');
	const dave = await signedIn(fromId);
	const erin = await signedIn(unique('erin'));
	try {
		expect((await command(admin, 'grant', `/admin ${fromId}`)).frame.result).toEqual({});
		// A role change is a profile change (§3.3): the new admin and a room-mate hear of it.
		const granted = await until(dave, (frame) => frame.method === 'user' && frame.params.you !== undefined);
		// Only their own `you` carries what they may now do (ext:permissions).
		expect(granted.frame.params).toEqual({ you: { user_id: fromId, name: `Name of ${fromId}`, roles: ['admin'], ext: { permissions: { move_any: true, move_rooms: true, add_members: true } }, status: 'online' } });
		const seen = await until(erin, (frame) => frame.method === 'user' && frame.params.new?.user_id === fromId && frame.params.new.roles !== undefined);
		expect(seen.frame.params).toEqual({ new: { user_id: fromId, name: `Name of ${fromId}`, roles: ['admin'] } });
		const before = await exchange(dave, 'before', 'message', { room_id: 'general', body: { text: 'before the rename' } });
		const earlier: string = before.frame.result.message_id;
		// Either user_id may be written `@user_id`, as a mention is sent.
		const renamed = await command(admin, 'rename', `/rename @${fromId} @${toId}`);
		expect(renamed.frame.result).toEqual({});
		expect(renamed.notice!.params.body.text).toBe(`Renamed \`${fromId}\` to \`${toId}\`.`);
		// The user's connection becomes the new identity; a room-mate learns of the change (§3.3).
		const you = await until(dave, (frame) => frame.method === 'user' && frame.params.you !== undefined);
		expect(you.frame.params).toEqual({ you: { user_id: toId, name: `Name of ${fromId}`, roles: ['admin'], ext: { permissions: { move_any: true, move_rooms: true, add_members: true } }, status: 'online' } });
		const change = await until(erin, (frame) => frame.method === 'user' && frame.params.old?.user_id === fromId);
		// The new user_id carries the status others were shown under the old one (§4.5).
		expect(change.frame.params).toEqual({ new: { user_id: toId, name: `Name of ${fromId}`, roles: ['admin'], status: 'online' }, old: { user_id: fromId, name: `Name of ${fromId}` } });
		const posted = await exchange(dave, 'post', 'message', { room_id: 'general', body: { text: 'renamed' } });
		expect(posted.frame.result.message_id).toBeDefined();
		// The earlier message was rewritten to the new id, so it is still theirs to edit.
		expect((await exchange(dave, 'edit', 'message', { room_id: 'general', message_id: earlier, body: { text: 'edited after the rename' } })).frame.result.message_id).toBe(earlier);
		// Still an admin under the new id.
		expect((await command(dave, 'status', '/status')).frame.result).toEqual({});

		await runInDurableObject(stub(), (instance) => {
			const { store } = instance as unknown as { store: Store };
			expect(store.accounts.get(toId)?.rooms).toContain('general');
			expect(store.credentials.get(`cred-${fromId}`)?.userId).toBe(toId);
			expect(store.accounts.exists(fromId)).toBe(false);
			// The old user_id is retired, never reissued.
			expect(store.accounts.idTaken(fromId)).toBe(true);
		});
		await runInDurableObject(stub(), (_instance, state) => {
			const froms = state.storage.sql.exec<{ record_json: string }>("SELECT record_json FROM records WHERE kind = 'message' AND json_extract(record_json, '$.message_id') = ?", earlier)
				.toArray().map((row) => JSON.parse(row.record_json).from.user_id);
			expect(froms.length).toBeGreaterThan(1);
			expect(new Set(froms)).toEqual(new Set([toId]));
		});

		for (const [id, text] of [
			['taken', `/rename ${toId} ${fromId}`],
			['guest', `/rename ${toId} guest_77`],
			['bot', `/rename ${toId} bot_x`],
			['bad-chars', `/rename ${toId} no@pe`],
			// It would not end a mention in text (Appendix A.3).
			['dash-end', `/rename ${toId} nope-`],
			['to-admin', `/rename ${toId} admin`],
			['unknown', `/rename nobody_123 somebody_else`],
		]) {
			expect((await command(admin, `rename-${id}`, text)).frame.error.code).toBe(-32602);
		}
		// The admin user's own user_id is fixed by policy: denied (§1.1).
		expect((await command(admin, 'rename-admin', '/rename admin somebody_else')).frame.error.code).toBe(-32001);
		expect((await command(admin, 'rename-usage', `/rename ${toId}`)).frame.error.message).toBe('Usage: /rename @user <new_user_id>');
		expect(admin.closed()).toBeUndefined();
	} finally { admin.close(); dave.close(); erin.close(); }
});

it('/invite-token creates a user who signs in with the token, which /rename moves and /purge revokes', async () => {
	const admin = await signedInAdmin();
	const userId = unique('invited');
	const signIn = async (token: string) => {
		const peer = await connect(null);
		await peer.next();
		return { peer, reply: await request(peer, 'auth', 'auth', { scheme: 'token', token }) };
	};
	try {
		const invited = await command(admin, 'invite', `/invite-token @${userId}`);
		expect(invited.frame.result).toEqual({});
		const text: string = invited.notice!.params.body.text;
		expect(text).toContain(`Created \`${userId}\``);
		const token = text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1];
		// The same token in a link that any Apron app opens (Appendix A.4).
		// Written as code, to send on rather than open here (which would sign this app in as them).
		expect(text).toContain(`: \`https://link.apron.chat/#server=wss://demo.test/ws&token=${token}\``);
		expect(text).not.toContain('<https://link.apron.chat/');

		// The token signs in from any origin, as a registered user in general.
		const first = await signIn(token);
		expect(first.reply.result.you).toEqual({ user_id: userId, name: userId, roles: [], ext: { permissions: { add_members: true } }, status: 'online' });
		expect((await request(first.peer, 'rename-self', 'me', { name: 'Newcomer' })).result.you.name).toBe('Newcomer');
		first.peer.close();

		// A taken user_id, a guest's or bot's, and a non-admin are refused.
		expect((await command(admin, 'again', `/invite-token ${userId}`)).frame.error.message).toBe(`user_id ${userId} is taken`);
		expect((await command(admin, 'guest', '/invite-token guest_9')).frame.error.code).toBe(-32602);
		expect((await command(admin, 'self', '/invite-token admin')).frame.error.code).toBe(-32602);
		expect((await command(admin, 'usage', '/invite-token')).frame.error.message).toBe('Usage: /invite-token <user_id>');
		const other = await signedIn(unique('plain'));
		expect((await command(other, 'denied', `/invite-token ${unique('x')}`)).frame.error.code).toBe(-32001);
		other.close();

		// /rename moves the token to the new user_id.
		const renamedId = unique('renamed');
		await command(admin, 'rename', `/rename ${userId} ${renamedId}`);
		const second = await signIn(token);
		expect(second.reply.result.you.user_id).toBe(renamedId);
		second.peer.close();

		// /purge revokes it.
		await command(admin, 'purge', `/purge ${renamedId}`);
		const third = await signIn(token);
		expect(third.reply.error.message).toBe('This invite token is not valid; ask an admin for a new one');
		third.peer.close();
	} finally { admin.close(); }
});

it('/invite-device add mints up to five tokens, each with its own id, that sign in as the user, an id again replacing its token', async () => {
	const admin = await signedInAdmin();
	const userId = unique('owner');
	const owner = await signedIn(userId);
	const opened: Peer[] = [];
	const signIn = async (token: string) => {
		const peer = await connect(null);
		opened.push(peer);
		await peer.next();
		return { peer, reply: await request(peer, 'auth', 'auth', { scheme: 'token', token }) };
	};
	const mint = async (id: string) => {
		const minted = await command(owner, `device-${id}`, `/invite-device add ${id}`);
		expect(minted.frame.result).toEqual({});
		const token = minted.notice!.params.body.text.match(/```\n(apron_device_[A-Za-z0-9_-]{43})\n```/)![1] as string;
		// The same token in a link that any Apron app opens (Appendix A.4).
		expect(minted.notice!.params.body.text).toContain(`<https://link.apron.chat/#server=wss://demo.test/ws&token=${token}>`);
		return token;
	};
	try {
		expect((await command(owner, 'help', '/help')).notice!.params.body.text).toContain([
			'- `/invite-device add [<id>]`: Get a token that signs in as you on another device',
			'- `/invite-device list`: List the tokens that sign in as you on other devices',
			'- `/invite-device remove <id>`: Revoke a token that signs in as you on another device',
		].join('\n'));

		// The token signs in as the user from any origin.
		const laptop = await mint('laptop');
		const onLaptop = await signIn(laptop);
		expect(onLaptop.reply.result.you.user_id).toBe(userId);
		expect(onLaptop.reply.result.token).toBeUndefined();
		// A device signed in with a token may mint one too.
		const phone = (await command(onLaptop.peer, 'device-phone', '/invite-device add phone')).notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0];
		const onPhone = await signIn(phone);
		expect(onPhone.reply.result.you.user_id).toBe(userId);
		const tablet = await mint('tablet');
		// Without an id, the first free device_<n>.
		const unnamed = async (id: string) => {
			const minted = await command(owner, id, '/invite-device add');
			expect(minted.frame.result).toEqual({});
			return minted.notice!.params.body.text;
		};
		expect(await unnamed('device-unnamed-1')).toContain('your device **device_1**');
		expect(await unnamed('device-unnamed-2')).toContain('your device **device_2**');

		// A sixth id is refused, naming the five; bad ids and usage are errors to show.
		const sixth = await command(owner, 'device-desktop', '/invite-device add desktop');
		expect(sixth.frame.error.code).toBe(-32001);
		expect(sixth.frame.error.message).toContain('`laptop`, `phone`, `tablet`, `device_1`, `device_2`');
		expect((await command(owner, 'device-unnamed-3', '/invite-device add')).frame.error.code).toBe(-32001);
		expect((await command(owner, 'usage', '/invite-device')).frame.error.message).toBe('Usage: /invite-device add [<id>], /invite-device list, or /invite-device remove <id>');
		expect((await command(owner, 'usage-2', '/invite-device laptop')).frame.error.code).toBe(-32602);
		expect((await command(owner, 'usage-3', '/invite-device add a b')).frame.error.code).toBe(-32602);
		expect((await command(owner, 'usage-4', '/invite-device remove')).frame.error.code).toBe(-32602);
		expect((await command(owner, 'bad-name', '/invite-device add -x')).frame.error.code).toBe(-32602);
		expect((await command(owner, 'proto', '/invite-device add __proto__')).frame.error.code).toBe(-32602);
		expect((await command(owner, 'usage-5', '/invite-device list laptop')).frame.error.code).toBe(-32602);

		// list: each id, oldest first, with when it was added and last signed in.
		const today = new Date().toISOString().slice(0, 10);
		const listed = await command(owner, 'list', '/invite-device list');
		expect(listed.frame.result).toEqual({});
		expect(listed.notice!.params.body.text).toBe([
			'Your device tokens:',
			`- \`laptop\`, added ${today}, last used ${today}`,
			`- \`phone\`, added ${today}, last used ${today}`,
			`- \`tablet\`, added ${today}, never used`,
			`- \`device_1\`, added ${today}, never used`,
			`- \`device_2\`, added ${today}, never used`,
		].join('\n'));
		const unknown = await command(owner, 'remove-unknown', '/invite-device remove desktop');
		expect(unknown.frame.error.code).toBe(-32602);
		expect(unknown.frame.error.message).toContain('`laptop`, `phone`, `tablet`, `device_1`, `device_2`');

		// Removing frees the id, and device_1 is taken again next.
		const removed = await command(owner, 'remove-device-1', '/invite-device remove device_1');
		expect(removed.frame.result).toEqual({});
		expect(removed.notice!.params.body.text).toContain('Revoked the device token for **device_1**');
		expect(await unnamed('device-unnamed-4')).toContain('your device **device_1**');
		expect(owner.closed()).toBeUndefined();

		// The same id again replaces its token, closing what signed in with
		// the old one, but not the asking connection or the other devices.
		const replaced = await command(onLaptop.peer, 'device-laptop-again', '/invite-device add laptop');
		expect(replaced.notice!.params.body.text).toContain('replaces its earlier token');
		const laptop2 = replaced.notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0];
		expect(onLaptop.peer.closed()).toBeUndefined();
		const again = await command(owner, 'device-laptop-3', '/invite-device add laptop');
		const laptop3 = again.notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0];
		await vi.waitFor(() => expect(onLaptop.peer.closed()?.code).toBe(1008));
		expect(onPhone.peer.closed()).toBeUndefined();
		expect(owner.closed()).toBeUndefined();
		for (const old of [laptop, laptop2]) {
			expect((await signIn(old)).reply.error.message).toBe('This device token is not valid; get a new one with /invite-device add on a signed-in device');
		}
		expect((await signIn(laptop3)).reply.result.you.user_id).toBe(userId);

		// Guests, bots and the admin user can't mint one.
		const guest = await connect();
		opened.push(guest);
		await guest.next();
		await request(guest, 'auth', 'auth', { scheme: 'guest' });
		expect((await command(guest, 'guest', '/invite-device add laptop')).frame.error.code).toBe(-32001);
		expect((await command(admin, 'admin', '/invite-device add laptop')).frame.error.code).toBe(-32001);

		// /rename moves the tokens to the new user_id, and /purge revokes them.
		for (const peer of opened) peer.close();
		const renamedId = unique('renamed');
		await command(admin, 'rename', `/rename ${userId} ${renamedId}`);
		expect((await signIn(tablet)).reply.result.you.user_id).toBe(renamedId);
		expect((await signIn(phone)).reply.result.you.user_id).toBe(renamedId);
		await command(admin, 'purge', `/purge ${renamedId}`);
		for (const token of [laptop3, phone, tablet]) expect((await signIn(token)).reply.error.code).toBe(-32001);
	} finally {
		for (const peer of opened) peer.close();
		admin.close(); owner.close();
	}
});

it('/invite-device closes what used a replaced token even when clearing pushes fails', async () => {
	const owner = await signedIn(unique('owner'));
	let phone: Peer | undefined;
	type Patchable = { clearPushSubscriptions: (...args: unknown[]) => void };
	try {
		const token = (await command(owner, 'device-phone', '/invite-device add phone')).notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0];
		phone = await connect(null);
		await phone.next();
		expect((await request(phone, 'auth', 'auth', { scheme: 'token', token })).result.you).toBeDefined();
		// As when the day's budget refuses the push clear's reservation.
		await runInDurableObject(stub(), (instance) => {
			const store = sqliteIn(instance).pushes as unknown as Patchable;
			store.clearPushSubscriptions = () => { throw new Error('budget refused'); };
		});
		expect((await command(owner, 'device-phone-again', '/invite-device add phone')).frame.error).toBeDefined();
		await vi.waitFor(() => expect(phone!.closed()?.code).toBe(1008));
		expect(owner.closed()).toBeUndefined();
	} finally {
		await runInDurableObject(stub(), (instance) => {
			const store = sqliteIn(instance).pushes as unknown as Partial<Patchable>;
			delete store.clearPushSubscriptions;
		});
		phone?.close(); owner.close();
	}
});

it('/invite-device remove revokes a token and closes what signed in with it', async () => {
	const userId = unique('owner');
	const owner = await signedIn(userId);
	let phone: Peer | undefined;
	try {
		const token = (await command(owner, 'device-phone', '/invite-device add phone')).notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0];
		phone = await connect(null);
		await phone.next();
		expect((await request(phone, 'auth', 'auth', { scheme: 'token', token })).result.you).toBeDefined();
		expect((await command(owner, 'remove-phone', '/invite-device remove phone')).frame.result).toEqual({});
		await vi.waitFor(() => expect(phone!.closed()?.code).toBe(1008));
		expect(owner.closed()).toBeUndefined();
		phone = await connect(null);
		await phone.next();
		expect((await request(phone, 'auth', 'auth', { scheme: 'token', token })).error.code).toBe(-32001);
		// The last one removed leaves no list behind.
		expect(await runInDurableObject(stub(), (_instance, state) => state.storage.get(`devices:${userId}`))).toBeUndefined();
		expect((await command(owner, 'remove-again', '/invite-device remove phone')).frame.error.message).toBe('You have no device tokens; get one with /invite-device add');
		expect((await command(owner, 'list-none', '/invite-device list')).notice!.params.body.text).toBe('You have no device tokens; get one with `/invite-device add`.');

		// A device that removes its own token gets the result, then is closed.
		const tablet = (await command(owner, 'device-tablet', '/invite-device add tablet')).notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0];
		phone = await connect(null);
		await phone.next();
		expect((await request(phone, 'auth', 'auth', { scheme: 'token', token: tablet })).result.you).toBeDefined();
		const self = await command(phone, 'remove-self', '/invite-device remove tablet');
		expect(self.frame.result).toEqual({});
		expect(self.notice!.params.body.text).toContain('Revoked the device token for **tablet**');
		await vi.waitFor(() => expect(phone!.closed()?.code).toBe(1008));
		expect(owner.closed()).toBeUndefined();
	} finally { phone?.close(); owner.close(); }
});

it('/invite-reset removes every way a user signs in and gives the admin a new token for them', async () => {
	const admin = await signedInAdmin();
	const userId = unique('target');
	// A session from before sessions carried their user handle, and one after.
	const legacy = await signedIn(userId);
	const opened: Peer[] = [legacy];
	const signIn = async (token: string) => {
		const peer = await connect();
		opened.push(peer);
		await peer.next();
		return { peer, reply: await request(peer, 'auth', 'auth', { scheme: 'token', token }) };
	};
	try {
		const [legacyToken, session] = await runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as { issueSession(userId: string, origin: string, now: number, handle?: string): Promise<string> };
			return Promise.all([
				runtime.issueSession(userId, 'http://localhost:5173', Date.now()),
				runtime.issueSession(userId, 'http://localhost:5173', Date.now(), `handle-${userId}`),
			]);
		});
		const onSession = await signIn(session);
		expect(onSession.reply.result.you.user_id).toBe(userId);
		const device = (await command(legacy, 'device', '/invite-device add phone')).notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0];
		const onDevice = await signIn(device);
		expect(onDevice.reply.result.you.user_id).toBe(userId);

		const purged = await command(admin, 'invite-reset', `/invite-reset @${userId}`);
		expect(purged.frame.result).toEqual({});
		expect(purged.notice!.params.body.text).toContain(`Signed \`${userId}\` out everywhere and removed 1 sign-in`);
		const fresh = purged.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1] as string;
		// The link comes first, in code so it is copied and sent on rather than opened, then the token on its own.
		expect(purged.notice!.params.body.text).toContain(`\n\n\`https://link.apron.chat/#server=wss://demo.test/ws&token=${fresh}\`\n\n\`\`\`\n${fresh}\n\`\`\`\n\n`);
		expect(purged.notice!.params.body.text).not.toContain('<https://link.apron.chat/');
		expect(purged.notice!.params.body.text).toMatch(/It works once, until \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
		for (const peer of [legacy, onSession.peer, onDevice.peer]) await vi.waitFor(() => expect(peer.closed()?.code).toBe(1008));
		expect(admin.closed()).toBeUndefined();

		// Nothing they signed in with works any more, but the new token does.
		for (const old of [legacyToken, session]) expect((await signIn(old)).reply.error.message).toBe('Session expired; sign in again');
		expect((await signIn(device)).reply.error.code).toBe(-32001);
		expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.credentials.passkeys(userId))).toEqual([]);
		const onFresh = await signIn(fresh);
		expect(onFresh.reply.result.you.user_id).toBe(userId);
		expect((await command(onFresh.peer, 'list', '/invite-device list')).notice!.params.body.text).toContain('no device tokens');

		// The reset token works once; the sign-in gives them their own token, which keeps working.
		const own = onFresh.reply.result.token as string;
		expect(own).toMatch(/^apron_invite_[A-Za-z0-9_-]{43}$/);
		expect(own).not.toBe(fresh);
		expect((await signIn(fresh)).reply.error.message).toBe('This invite token is not valid; ask an admin for a new one');
		const onOwn = await signIn(own);
		expect(onOwn.reply.result.you.user_id).toBe(userId);
		expect(onOwn.reply.result.token).toBeUndefined();
		expect((await signIn(own)).reply.result.you.user_id).toBe(userId);

		// Again, the token they got from the last one stops working too.
		const again = await command(admin, 'invite-reset-2', `/invite-reset ${userId}`);
		expect(again.notice!.params.body.text).toContain('removed 0 sign-ins');
		await vi.waitFor(() => expect(onOwn.peer.closed()?.code).toBe(1008));
		expect((await signIn(own)).reply.error.message).toBe('This invite token is not valid; ask an admin for a new one');

		// An expired reset token is refused, and dropped.
		const expired = again.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1] as string;
		const tokenKey = await runInDurableObject(stub(), async (_instance, state) => {
			const pointer = (await state.storage.get<{ v: 1; tokenKey: string; expiresMs: number }>(`invite:${userId}`))!;
			expect(pointer.expiresMs).toBeGreaterThan(Date.now());
			await state.storage.put(pointer.tokenKey, { v: 1, userId, expiresMs: Date.now() - 1 });
			return pointer.tokenKey;
		});
		expect((await signIn(expired)).reply.error.message).toBe('This reset token has expired; ask an admin for a new one');
		expect(await runInDurableObject(stub(), (_instance, state) => state.storage.get(tokenKey))).toBeUndefined();

		// Not oneself, the admin user, a bot or an unknown user; and only for admins.
		const otherAdminId = unique('admin');
		const otherAdmin = await signedIn(otherAdminId);
		opened.push(otherAdmin);
		await command(admin, 'grant', `/admin ${otherAdminId}`);
		expect((await command(otherAdmin, 'self', `/invite-reset ${otherAdminId}`)).frame.error.message).toBe("You can't /invite-reset yourself");
		expect((await command(admin, 'admin-user', '/invite-reset admin')).frame.error.code).toBe(-32001);
		expect((await command(admin, 'bot', `/invite-reset bot_${userId}`)).frame.error.code).toBe(-32001);
		expect((await command(admin, 'unknown', `/invite-reset ${unique('nobody')}`)).frame.error.code).toBe(-32602);
		expect((await command(admin, 'usage', '/invite-reset')).frame.error.message).toBe('Usage: /invite-reset @user');
		const plain = await signedIn(unique('plain'));
		opened.push(plain);
		expect((await command(plain, 'plain', `/invite-reset ${otherAdminId}`)).frame.error.message).toMatch(/Only an admin/);
	} finally {
		for (const peer of opened) peer.close();
		admin.close();
	}
});

it('/invite-device refuses a user renamed while the command was on its way', async () => {
	const userId = unique('owner');
	const owner = await signedIn(userId);
	try {
		// The store has the new user_id, but the connection does not yet: the
		// state /rename leaves while it moves the user's tokens.
		await runInDurableObject(stub(), (instance) => {
			(instance as unknown as { store: Store }).store.accounts.rename({ from: userId, to: unique('renamed'), now: Date.now() });
		});
		const refused = await command(owner, 'device', '/invite-device add laptop');
		expect(refused.frame.error.message).toBe('Your account changed; reconnect and try again');
		expect(refused.notice).toBeUndefined();
		expect(await runInDurableObject(stub(), (_instance, state) => state.storage.get(`devices:${userId}`))).toBeUndefined();
	} finally { owner.close(); }
});

/** Registers a passkey user straight into the store without connecting them. */
async function registered(userId: string): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		(instance as unknown as { store: { accounts: { register(input: Record<string, unknown>): unknown } } }).store.accounts.register({
			userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
			credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
		});
	});
}

async function setRoomListMembers(value: number): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: { limits: Record<string, number> } };
		server.config = { ...server.config, limits: { ...server.config.limits, roomListMembersPerRoom: value } };
	});
}

it('room_list with user_id lists only that member, also one a truncated listing leaves out, and no one for a non-member', async () => {
	const admin = await signedInAdmin();
	// Not connected, so a truncated listing can leave them out.
	const zoeId = unique('zoe');
	await registered(zoeId);
	const guest = await connect();
	try {
		await guest.next();
		const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest' })).result.you.user_id;
		const roomId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Lookup' })).result.room_id;
		await request(admin, 'add-zoe', 'room_join', { room_id: roomId, user_id: zoeId });
		await request(guest, 'join', 'room_join', { room_id: roomId });
		await setRoomListMembers(1);
		// The full listing lists one registered member, and counts the rest.
		const full = (await request(admin, 'full', 'room_list', { room_id: roomId, members: true })).result.joined[0];
		expect(full.members.map((member: { user_id: string }) => member.user_id)).not.toContain(zoeId);
		expect(full.member_count).toBe(3);
		for (const [id, userId] of [['zoe', zoeId], ['guest', guestId]]) {
			const one = (await request(admin, `one-${id}`, 'room_list', { room_id: roomId, members: true, user_id: userId })).result;
			expect(one.joined[0].members).toEqual([{ user_id: userId }]);
			expect(one.joined[0].member_count).toBeUndefined();
			expect(one.users.map((user: { user_id: string }) => user.user_id)).toEqual([userId]);
		}
		const none = (await request(admin, 'none', 'room_list', { room_id: roomId, members: true, user_id: unique('nobody') })).result;
		expect(none.joined[0].members).toEqual([]);
		expect(none.users).toEqual([]);
	} finally { await setRoomListMembers(DEFAULT_LIMITS.roomListMembersPerRoom); admin.close(); guest.close(); }
});

it('room_join and room_leave with a user_id add and remove others: an admin anyone, an owner their bot, and with addmember on anyone adds', async () => {
	const admin = await signedInAdmin();
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	const carolId = unique('carol');
	await registered(carolId);
	const guest = await connect();
	try {
		await guest.next();
		const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest' })).result.you.user_id;
		const roomId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Invites' })).result.room_id;

		// The admin adds Bob: the room's other members get the logged join in `room_update`
		// `membership`, and Bob's connections get it with `joined` in one frame (§4.2.2).
		const added = await exchange(admin, 'add-bob', 'room_join', { room_id: roomId, user_id: bobId });
		expect(added.frame.result).toEqual({});
		const bobJoin = [{ user: { user_id: bobId, name: `Name of ${bobId}` }, joined: true }];
		const others = added.skipped.filter((frame) => frame.method === 'room_update' && frame.params.memberships);
		expect(others.map((frame) => Object.keys(frame.params))).toEqual([['memberships']]);
		expect(others[0].params.memberships[0].members).toEqual(bobJoin);
		const joined = await until(bob, (frame) => frame.method === 'room_update' && frame.params.joined !== undefined);
		expect(Object.keys(joined.frame.params)).toEqual(['joined', 'memberships', 'users']);
		expect(joined.frame.params.memberships[0]).toMatchObject({ room_id: roomId, members: bobJoin });
		expect(joined.frame.params.joined[0].latest_log_id).toBe(joined.frame.params.memberships[0].log_id);
		expect(joined.frame.params.joined[0]).toMatchObject({ room_id: roomId, title: 'Invites' });
		expect(joined.frame.params.joined[0].members.map((member: { user_id: string }) => member.user_id)).toEqual(['admin', bobId].sort());
		// `users` are current objects: the admin's carry its role (§3.3), and each
		// their status (§4.5). The admin signed in earlier in this file, so what
		// others were last told of them may still be waiting out a minute; an
		// offline one carries when it went offline (`seen`, §4.5.2).
		const listedAdmin = joined.frame.params.users.find((user: { user_id: string }) => user.user_id === 'admin');
		expect(listedAdmin).toEqual(listedAdmin.status === 'offline'
			? { user_id: 'admin', name: 'Admin', roles: ['admin'], status: 'offline', seen: expect.stringMatching(/^\d+$/) }
			: { user_id: 'admin', name: 'Admin', roles: ['admin'], status: 'online' });
		expect(joined.frame.params.users).toContainEqual({ user_id: bobId, name: `Name of ${bobId}`, roles: [], status: 'online' });
		// Adding a member again changes nothing.
		expect((await exchange(admin, 'add-bob-again', 'room_join', { room_id: roomId, user_id: bobId })).skipped.some((frame) => frame.params?.memberships)).toBe(false);

		// With `/toggle addmember` off, Bob may not add others, but may add his own bot.
		const off = await exchange(admin, 'addmember-off', 'command', { room_id: 'general', body: { text: '/toggle addmember' } });
		expect(off.skipped.find((frame) => frame.params?.from?.user_id === '~private')?.params.body.text).toMatch(/^Adding members is now \*\*off\*\*/);
		// Bob's own `you` says he may no longer add others (ext:permissions); an admin's is unchanged.
		expect((await until(bob, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params).toEqual({ you: { user_id: bobId, ext: { permissions: {} } } });
		expect(off.skipped.filter((frame) => frame.method === 'user' && frame.params.you !== undefined)).toEqual([]);
		try {
			const denied = await request(bob, 'add-carol', 'room_join', { room_id: roomId, user_id: carolId });
			expect(denied.error.code).toBe(-32001);
			expect((await exchange(bob, 'bot', 'command', { room_id: 'general', body: { text: '/invite-bot' } })).frame.result).toEqual({});
			expect((await request(bob, 'add-bot', 'room_join', { room_id: roomId, user_id: `bot_${bobId}` })).result).toEqual({});
			// Only admins may toggle it.
			expect((await request(bob, 'bob-toggle', 'command', { room_id: 'general', body: { text: '/toggle addmember' } })).error.code).toBe(-32001);
		} finally {
			const on = await exchange(admin, 'addmember-on', 'command', { room_id: 'general', body: { text: '/toggle addmember' } });
			expect(on.skipped.find((frame) => frame.params?.from?.user_id === '~private')?.params.body.text).toMatch(/^Adding members is now \*\*on\*\*/);
		}
		expect((await until(bob, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params).toEqual({ you: { user_id: bobId, ext: { permissions: { add_members: true } } } });
		// Back on (the default, so the override is forgotten), Bob adds Carol,
		// but his bot may not add anyone.
		expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.server.toggle('addmember'))).toBeUndefined();
		expect((await request(bob, 'add-carol-on', 'room_join', { room_id: roomId, user_id: carolId })).result).toEqual({});

		// Only registered users can be added, by a string user_id. (Each
		// invalid_params counts toward the socket's policy violations.)
		expect((await request(admin, 'add-guest', 'room_join', { room_id: roomId, user_id: guestId })).error.code).toBe(-32602);
		expect((await request(bob, 'add-typed', 'room_join', { room_id: roomId, user_id: 7 })).error.code).toBe(-32602);

		// Bob may remove his bot but nobody else, even someone he added; the admin removes Bob.
		expect((await request(bob, 'remove-carol', 'room_leave', { room_id: roomId, user_id: carolId })).error.code).toBe(-32001);
		expect((await request(bob, 'remove-bot', 'room_leave', { room_id: roomId, user_id: `bot_${bobId}` })).result).toEqual({});
		expect((await request(bob, 'remove-admin', 'room_leave', { room_id: roomId, user_id: 'admin' })).error.code).toBe(-32001);
		const removed = await exchange(admin, 'remove-bob', 'room_leave', { room_id: roomId, user_id: bobId });
		expect(removed.frame.result).toEqual({});
		expect(removed.skipped.filter((frame) => frame.params?.memberships).at(-1)?.params.memberships[0].members).toEqual([{ user: { user_id: bobId, name: `Name of ${bobId}` }, joined: false }]);
		// The removed user's connections get `left` with the membership (§4.2.2, §4.1 /kick).
		const left = await until(bob, (frame) => frame.method === 'room_update' && frame.params.left !== undefined);
		expect(left.frame.params.left).toEqual([{ room_id: roomId }]);
		expect(left.frame.params.memberships[0].members).toEqual([{ user: { user_id: bobId, name: `Name of ${bobId}` }, joined: false }]);
		// Removing someone not in the room changes nothing; an unknown user is invalid.
		expect((await request(admin, 'remove-bob-again', 'room_leave', { room_id: roomId, user_id: bobId })).result).toEqual({});
		expect((await request(admin, 'remove-nobody', 'room_leave', { room_id: roomId, user_id: 'nobody_123' })).error.code).toBe(-32602);
		// A connected guest can be removed, as with /kick.
		expect((await request(admin, 'remove-guest', 'room_leave', { room_id: 'general', user_id: guestId })).result).toEqual({});
		expect((await until(guest, (frame) => frame.method === 'room_update' && frame.params.left !== undefined)).frame.params.left).toEqual([{ room_id: 'general' }]);
		expect(admin.closed()).toBeUndefined();
	} finally { admin.close(); bob.close(); guest.close(); }
});

it('room_join and room_leave reject a user_id that cannot be one: empty, or with whitespace or control characters', async () => {
	// A user_id is never empty and has no whitespace or control characters (§2.4),
	// so these are invalid_params before any permission check. Each socket sends
	// at most two, under the policy-violation limit.
	for (const bad of ['', ' ', 'bo b', 'bob\n', 'bo\u0000b']) {
		const bob = await signedIn(unique('bob'));
		const guest = await connect();
		try {
			await guest.next();
			await request(guest, 'auth', 'auth', { scheme: 'guest' });
			const label = JSON.stringify(bad);
			expect((await request(bob, 'join', 'room_join', { room_id: 'general', user_id: bad })).error.code, label).toBe(-32602);
			expect((await request(bob, 'leave', 'room_leave', { room_id: 'general', user_id: bad })).error.code, label).toBe(-32602);
			expect((await request(guest, 'join', 'room_join', { room_id: 'general', user_id: bad })).error.code, label).toBe(-32602);
			expect((await request(guest, 'leave', 'room_leave', { room_id: 'general', user_id: bad })).error.code, label).toBe(-32602);
		} finally { bob.close(); guest.close(); }
	}
});

it('a room\'s creator may remove anyone from it, across saves and /rename, until /purge', async () => {
	const admin = await signedInAdmin();
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	const carolId = unique('carol');
	const carol = await signedIn(carolId);
	const danId = unique('dan');
	const dan = await signedIn(danId);
	const creatorOf = (roomId: string) => runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.rooms.creator(roomId));
	try {
		const roomId = (await request(bob, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Bob\'s' })).result.room_id;
		expect(await creatorOf(roomId)).toBe(bobId);
		// The creator is kept out of the room record.
		const listed = (await request(bob, 'list', 'room_list', { room_id: roomId })).result.joined[0];
		expect(JSON.stringify(listed)).not.toContain('creator');
		for (const userId of [carolId, danId]) expect((await request(bob, `add-${userId}`, 'room_join', { room_id: roomId, user_id: userId })).result).toEqual({});

		// Dan did not create the room: he may not remove Carol, nor may she remove Bob.
		const denied = await request(dan, 'dan-removes', 'room_leave', { room_id: roomId, user_id: carolId });
		expect(denied.error.code).toBe(-32001);
		expect(denied.error.message).toBe('Only an admin, the room\'s creator, or a bot\'s owner, can remove someone else');
		expect((await request(carol, 'carol-removes', 'room_leave', { room_id: roomId, user_id: bobId })).error.code).toBe(-32001);
		// Nor in general, which nobody created.
		expect((await request(bob, 'general-removes', 'room_leave', { room_id: 'general', user_id: carolId })).error.code).toBe(-32001);

		// Carol saves the room's fields; Bob stays its creator and removes her.
		expect((await request(carol, 'save', 'room_set', { room_id: roomId, title: 'Renamed', ext: { x: 1 } })).result).toBeDefined();
		expect(await creatorOf(roomId)).toBe(bobId);
		expect((await request(bob, 'remove-carol', 'room_leave', { room_id: roomId, user_id: carolId })).result).toEqual({});
		expect((await until(carol, (frame) => frame.method === 'room_update' && frame.params.left !== undefined)).frame.params.left).toEqual([{ room_id: roomId }]);

		// /rename moves the room to Bob's new user_id.
		const newBobId = unique('robert');
		expect((await command(admin, 'rename', `/rename ${bobId} ${newBobId}`)).frame.result).toEqual({});
		await until(bob, (frame) => frame.method === 'user' && frame.params.you?.user_id === newBobId);
		expect(await creatorOf(roomId)).toBe(newBobId);
		expect((await request(bob, 'remove-dan', 'room_leave', { room_id: roomId, user_id: danId })).result).toEqual({});

		// /purge leaves the room without a creator, so a later user given the id gains nothing.
		expect((await command(admin, 'purge', `/purge ${newBobId}`)).frame.result).toEqual({});
		expect(await creatorOf(roomId)).toBeUndefined();
	} finally { admin.close(); bob.close(); carol.close(); dan.close(); }
});

it('/purge removes the threads it leaves empty, and retires the user_id so a session for it never signs in again', async () => {
	const admin = await signedInAdmin();
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	const carolId = unique('carol');
	const carol = await signedIn(carolId);
	const daveId = unique('dave');
	const dave = await signedIn(daveId);
	const exists = (roomId: string) => runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.rooms.get(roomId) !== null);
	// A second session Bob keeps on another device.
	const token = await runInDurableObject(stub(), (instance) =>
		(instance as unknown as { issueSession(userId: string, origin: string, now: number): Promise<string> }).issueSession(bobId, 'http://localhost:5173', Date.now()));
	try {
		const alone = (await request(bob, 'alone', 'room_set', { parent_room_id: 'general', title: 'Alone' })).result.room_id;
		const shared = (await request(bob, 'shared', 'room_set', { parent_room_id: 'general', title: 'Shared' })).result.room_id;
		expect((await request(carol, 'join-shared', 'room_join', { room_id: shared })).result).toEqual({});
		// Dave shares no room with Bob any more, but may still have what Bob left in general.
		expect((await request(dave, 'leave-general', 'room_leave', { room_id: 'general' })).result).toEqual({});

		// Where the log stood before the purge, as a client that drops now would resume from.
		const listed = (await request(carol, 'list-before', 'room_list', { filter: 'joined' })).result.joined as Array<{ room_id: string; latest_log_id: string }>;
		const before = listed.map((room) => room.latest_log_id).sort((a, b) => Number(a) - Number(b)).at(-1)!;
		expect((await command(admin, 'purge', `/purge ${bobId}`)).frame.result).toEqual({});
		// Carol, who shares rooms with Bob, is told to forget him and what he left (§3.3.3),
		// with only his user_id; he had no bot, so nothing is sent for one.
		const removed = await until(carol, (frame) => frame.method === 'user' && frame.params?.old !== undefined);
		expect(removed.frame.params).toEqual({ new: {}, old: { user_id: bobId } });
		expect(removed.skipped.some((frame) => frame.method === 'user' && frame.params?.old?.user_id === `bot_${bobId}`)).toBe(false);
		// So is Dave, who shares no room with him now.
		expect((await until(dave, (frame) => frame.method === 'user' && frame.params?.old !== undefined)).frame.params).toEqual({ new: {}, old: { user_id: bobId } });
		// Purging him again only tells everyone again, for a client that missed it: nothing is logged under him since.
		const again = await command(admin, 'purge-again', `/purge @${bobId}`);
		expect(again.frame.result).toEqual({});
		expect(again.notice?.params.body.text).toBe(`Purged \`${bobId}\` already: told every connection again.`);
		expect((await until(carol, (frame) => frame.method === 'user' && frame.params?.old !== undefined)).frame.params).toEqual({ new: {}, old: { user_id: bobId } });
		// A client resuming from before the purge is told after its listing; one from after it, not.
		const eve = await signedIn(unique('eve'));
		try {
			const resumed = await exchange(eve, 'resume', 'room_list', { filter: 'joined', latest_log_id: before });
			expect(resumed.frame.result.joined).toBeDefined();
			expect((await until(eve, (frame) => frame.method === 'user' && frame.params?.old !== undefined)).frame.params).toEqual({ new: {}, old: { user_id: bobId } });
			const latest = (resumed.frame.result.joined as Array<{ latest_log_id: string }>).map((room) => room.latest_log_id).sort((a, b) => Number(a) - Number(b)).at(-1)!;
			await exchange(eve, 'resume-later', 'room_list', { filter: 'joined', latest_log_id: latest });
			const next = await exchange(eve, 'after', 'room_list', { filter: 'joined' });
			expect(next.skipped.some((frame) => frame.method === 'user' && frame.params?.old !== undefined)).toBe(false);
		} finally { eve.close(); }
		// A guest resuming from before it is not told which ids were purged.
		const guest = await connect();
		try {
			await guest.next();
			expect((await request(guest, 'guest-auth', 'auth', { scheme: 'guest' })).error).toBeUndefined();
			await exchange(guest, 'guest-resume', 'room_list', { filter: 'joined', latest_log_id: before });
			const later = await exchange(guest, 'guest-after', 'room_list', { filter: 'joined' });
			expect(later.skipped.some((frame) => frame.method === 'user' && frame.params?.old !== undefined)).toBe(false);
		} finally { guest.close(); }
		// A user_id no one ever had is still unknown.
		expect((await command(admin, 'purge-unknown', `/purge ${unique('nobody')}`)).frame.error.code).toBe(-32602);
		// The thread only Bob was in goes with him; the one Carol is in stays.
		expect(await exists(alone)).toBe(false);
		expect(await exists(shared)).toBe(true);

		// The user_id is never issued again, so the session cannot sign in as anyone.
		const reissued = await command(admin, 'reissue', `/invite-token ${bobId}`);
		expect(reissued.frame.error.code).toBe(-32602);
		expect(reissued.frame.error.message).toContain('is taken');
		const device = await connect();
		try {
			await device.next();
			expect((await request(device, 'resume', 'auth', { scheme: 'token', token })).error.code).toBe(-32001);
		} finally { device.close(); }
	} finally { admin.close(); bob.close(); carol.close(); dave.close(); }
});

it('removes a thread when the last one in it leaves, with any messages in it', async () => {
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	const carolId = unique('carol');
	await registered(carolId);
	const guest = await connect();
	const threadCount = () => runInDurableObject(stub(), (_instance, state) =>
		Number(state.storage.sql.exec<{ value: string }>("SELECT value FROM _meta WHERE key = 'thread_count'").one().value));
	// Asked of the store: a request for a room that is gone is invalid_params, and repeated errors close the socket.
	const exists = (roomId: string) => runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.rooms.get(roomId) !== null);
	const thread = async (title: string) => (await request(bob, unique('thread'), 'room_set', { parent_room_id: 'general', title })).result.room_id as string;
	try {
		await guest.next();
		await request(guest, 'auth', 'auth', { scheme: 'guest' });
		const before = await threadCount();

		// A thread nobody wrote in goes with its last member, freeing its slot.
		const unused = await thread('Unused');
		expect(await threadCount()).toBe(before + 1);
		const left = await exchange(bob, 'leave-unused', 'room_leave', { room_id: unused });
		expect(left.frame.result).toEqual({});
		expect(left.skipped.find((frame) => frame.method === 'room_update')?.params.left).toEqual([{ room_id: unused }]);
		expect(await exists(unused)).toBe(false);
		expect(await threadCount()).toBe(before);
		// It is gone: joining it is invalid_params.
		expect((await request(bob, 'join-unused', 'room_join', { room_id: unused })).error.code).toBe(-32602);

		// Messages in it do not keep it: they go with it, and can no longer be
		// edited, reacted to, moved out, or replied to.
		const written = await thread('Written');
		const message = (await request(bob, 'post', 'message', { room_id: written, body: { text: 'hello' } })).result.message_id;
		expect((await request(bob, 'leave-written', 'room_leave', { room_id: written })).result).toEqual({});
		expect(await exists(written)).toBe(false);
		// Split between connections: three invalid requests a minute close one.
		expect((await request(bob, 'move-gone', 'message', { message_id: message, room_id: 'general', body: { text: 'hello' } })).error.code).toBe(-32602);
		expect((await request(guest, 'react-gone', 'reactions', { message_id: message, emojis: ['👍'] })).error.code).toBe(-32602);
		expect((await request(guest, 'reply-gone', 'message', { body: { text: 're' }, reply_to: { message_id: message } })).error.code).toBe(-32602);
		expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.messages.author(message))).toBeNull();

		// A registered member who is not connected keeps it; the creator
		// removing them, from outside it, empties it.
		const offline = await thread('Offline');
		expect((await request(bob, 'add-carol', 'room_join', { room_id: offline, user_id: carolId })).result).toEqual({});
		expect((await request(bob, 'leave-offline', 'room_leave', { room_id: offline })).result).toEqual({});
		expect(await exists(offline)).toBe(true);
		expect((await request(bob, 'remove-carol', 'room_leave', { room_id: offline, user_id: carolId })).result).toEqual({});
		expect(await exists(offline)).toBe(false);

		// A connected guest keeps it until the guest leaves too.
		const guests = await thread('Guests');
		expect((await request(guest, 'guest-join', 'room_join', { room_id: guests })).result).toEqual({});
		expect((await request(bob, 'leave-guests', 'room_leave', { room_id: guests })).result).toEqual({});
		expect(await exists(guests)).toBe(true);
		expect((await request(guest, 'guest-leave', 'room_leave', { room_id: guests })).result).toEqual({});
		expect(await exists(guests)).toBe(false);

		// Leaving general removes nothing.
		expect((await request(bob, 'leave-general', 'room_leave', { room_id: 'general' })).result).toEqual({});
		expect(await exists('general')).toBe(true);
		expect(await threadCount()).toBe(before);
		expect((await request(bob, 'rejoin-general', 'room_join', { room_id: 'general' })).result).toEqual({});
	} finally { bob.close(); guest.close(); }
});

it('gives member_count where members leaves registered members out, and keeps the stored count current', async () => {
	const admin = await signedInAdmin();
	const [carolId, danId] = [unique('carol'), unique('dan')];
	await registered(carolId);
	await registered(danId);
	try {
		const roomId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Counted' })).result.room_id;
		for (const userId of [carolId, danId]) expect((await request(admin, `add-${userId}`, 'room_join', { room_id: roomId, user_id: userId })).result).toEqual({});
		// Everyone fits: no member_count.
		const full = (await request(admin, 'list-full', 'room_list', { room_id: roomId, members: true })).result.joined[0];
		expect(full.members).toHaveLength(3);
		expect(full).not.toHaveProperty('member_count');

		// Listing one registered member per room leaves the unconnected ones out.
		await setRoomListMembers(1);
		const truncated = (await request(admin, 'list-truncated', 'room_list', { room_id: roomId, members: true })).result.joined[0];
		expect(truncated.members.length).toBeLessThan(3);
		expect(truncated.members).toContainEqual({ user_id: 'admin' });
		expect(truncated.member_count).toBe(3);
		const rejoined = await exchange(admin, 'rejoin', 'room_join', { room_id: roomId });
		expect(rejoined.skipped.find((frame) => frame.method === 'room_update')?.params.joined[0].member_count).toBe(3);

		// Leaves and purges keep the stored count equal to the stored memberships.
		expect((await request(admin, 'remove-dan', 'room_leave', { room_id: roomId, user_id: danId })).result).toEqual({});
		expect((await exchange(admin, 'purge-carol', 'command', { room_id: 'general', body: { text: `/purge ${carolId}` } })).frame.result).toEqual({});
		await runInDurableObject(stub(), (_instance, state) => {
			const rows = state.storage.sql.exec<{ room_id: string; member_count: number; stored: number }>(
				'SELECT room_id, member_count, (SELECT COUNT(*) FROM memberships m WHERE m.room_id = rooms.room_id) AS stored FROM rooms',
			).toArray();
			for (const row of rows) expect(row.member_count, row.room_id).toBe(row.stored);
			expect(rows.find((row) => row.room_id === roomId)?.member_count).toBe(1);
		});
	} finally { await setRoomListMembers(DEFAULT_LIMITS.roomListMembersPerRoom); admin.close(); }
});

it('never gives out a ~ user_id, which the protocol reserves for system identities', async () => {
	const admin = await signedInAdmin();
	const guest = await connect();
	try {
		await guest.next();
		expect((await request(guest, 'auth', 'auth', { scheme: 'guest', user_id: '~server', name: '~server' })).result.you.user_id).toMatch(/^guest_\d+$/);
		for (const text of ['/invite-token ~server', '/invite-token @~room']) {
			expect((await command(admin, text, text)).frame.error.code).toBe(-32602);
		}
		// `roles` are the server's to assign: `me` ignores them.
		expect((await request(admin, 'me', 'me', { roles: ['moderator'] })).result.you).toEqual({ user_id: 'admin', name: 'Admin', roles: ['admin'], ext: { permissions: { move_any: true, move_rooms: true, add_members: true } }, status: 'online' });
	} finally { admin.close(); guest.close(); }
});

it('sends a ~private notice to the one connection that asked, not the user\'s other connections', async () => {
	const userId = unique('twin');
	const first = await signedIn(userId);
	const token = await runInDurableObject(stub(), (instance) =>
		(instance as unknown as { issueSession(userId: string, origin: string, now: number): Promise<string> }).issueSession(userId, 'http://localhost:5173', Date.now()));
	const second = await connect();
	try {
		await second.next();
		expect((await request(second, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
		const help = await command(first, 'help', '/help');
		expect(help.notice!.params.from).toEqual({ user_id: '~private', name: 'System message to you' });
		// The bot token is for the asking connection only (Appendix A.1).
		const invited = await command(first, 'invite', '/invite-bot');
		expect(invited.notice!.params.body.text).toContain('apron_bot_');
		// A round trip on the other connection: everything sent to it so far arrives first.
		const { skipped } = await exchange(second, 'probe', 'room_list', { filter: 'joined' });
		expect(skipped.filter((frame) => frame.method === 'message' && frame.params.from?.user_id === '~private')).toEqual([]);
	} finally { first.close(); second.close(); }
});

/** Registers a passkey over the wire on `peer`: begin, then finish with a software authenticator. */
async function registerPasskey(peer: Peer, id: string, params: Record<string, unknown> = {}) {
	const passkey = await softPasskey('http://localhost:5173');
	const begun = await request(peer, `${id}-begin`, 'auth', { scheme: 'webauthn', action: 'register', step: 'begin', ...params });
	if (begun.error) return { passkey, begun, finished: begun };
	const credential = await passkey.register(begun.result.public_key);
	const finished = await request(peer, `${id}-finish`, 'auth', { scheme: 'webauthn', action: 'register', step: 'finish', challenge_id: begun.result.challenge_id, credential });
	return { passkey, begun, finished };
}

async function passkeyLogin(passkey: Awaited<ReturnType<typeof softPasskey>>, edit = (credential: Record<string, unknown>) => credential, counter = 1): Promise<Frame> {
	const peer = await connect();
	try {
		await peer.next();
		const begun = await request(peer, 'login-begin', 'auth', { scheme: 'webauthn', action: 'login', step: 'begin' });
		const credential = edit(await passkey.assert(begun.result.public_key, counter));
		return await request(peer, 'login-finish', 'auth', { scheme: 'webauthn', action: 'login', step: 'finish', challenge_id: begun.result.challenge_id, credential });
	} finally { peer.close(); }
}

it('/rename moves a reset token, which still works once and expires', async () => {
	const admin = await signedInAdmin();
	const userId = unique('reset');
	const renamedId = unique('moved');
	const user = await signedIn(userId);
	const opened: Peer[] = [user];
	const signIn = async (token: string) => {
		const peer = await connect(null);
		opened.push(peer);
		await peer.next();
		return { peer, reply: await request(peer, 'auth', 'auth', { scheme: 'token', token }) };
	};
	try {
		const reset = await command(admin, 'reset', `/invite-reset ${userId}`);
		const token = reset.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1] as string;
		await command(admin, 'rename', `/rename ${userId} ${renamedId}`);
		const expiresMs = await runInDurableObject(stub(), async (_instance, state) => {
			const pointer = (await state.storage.get<{ tokenKey: string; expiresMs: number }>(`invite:${renamedId}`))!;
			expect(await state.storage.get(pointer.tokenKey)).toEqual({ v: 1, userId: renamedId, expiresMs: pointer.expiresMs });
			return pointer.expiresMs;
		});
		expect(expiresMs).toBeGreaterThan(Date.now());
		const first = await signIn(token);
		expect(first.reply.result.you.user_id).toBe(renamedId);
		expect(first.reply.result.token).toMatch(/^apron_invite_/);
		expect((await signIn(token)).reply.error.message).toBe('This invite token is not valid; ask an admin for a new one');
	} finally {
		for (const peer of opened) peer.close();
		admin.close();
	}
});

it('a reset token survives a sign-in that fails before or after it is spent', async () => {
	const admin = await signedInAdmin();
	const userId = unique('retry');
	const user = await signedIn(userId);
	const opened: Peer[] = [user];
	const signIn = async (token: string) => {
		const peer = await connect(null);
		opened.push(peer);
		await peer.next();
		return { peer, reply: await request(peer, 'auth', 'auth', { scheme: 'token', token }) };
	};
	type Patchable = Record<'readStatusInputs' | 'becomeRegistered', (...args: unknown[]) => unknown>;
	// Makes the named step of the next sign-in fail once.
	const failOnce = (method: keyof Patchable) => runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as Patchable;
		const original = runtime[method];
		runtime[method] = function () {
			runtime[method] = original;
			throw { name: 'internal_error', message: 'Could not read your status and mutes; sign in again' };
		};
	});
	try {
		const reset = await command(admin, 'reset', `/invite-reset ${userId}`);
		const token = reset.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1] as string;
		const tokenKey = await runInDurableObject(stub(), async (_instance, state) => (await state.storage.get<{ tokenKey: string }>(`invite:${userId}`))!.tokenKey);

		// Before the spend: the status read.
		await failOnce('readStatusInputs');
		expect((await signIn(token)).reply.error.code).toBe(-32603);
		// After it: the connection becoming the user. The token is put back, and its pointer.
		await failOnce('becomeRegistered');
		expect((await signIn(token)).reply.error.code).toBe(-32603);
		await runInDurableObject(stub(), async (_instance, state) => {
			expect(await state.storage.get(tokenKey)).toEqual({ v: 1, userId, expiresMs: expect.any(Number) });
			expect((await state.storage.get<{ tokenKey: string }>(`invite:${userId}`))!.tokenKey).toBe(tokenKey);
		});

		const signedInAgain = await signIn(token);
		expect(signedInAgain.reply.result.you.user_id).toBe(userId);
		const own = signedInAgain.reply.result.token as string;
		expect((await signIn(token)).reply.error.message).toBe('This invite token is not valid; ask an admin for a new one');
		expect((await signIn(own)).reply.result.you.user_id).toBe(userId);
	} finally {
		for (const peer of opened) peer.close();
		admin.close();
	}
});

it('/rename drops an expired reset token rather than moving it', async () => {
	const admin = await signedInAdmin();
	const userId = unique('stale');
	const renamedId = unique('stalemoved');
	const user = await signedIn(userId);
	try {
		await command(admin, 'reset', `/invite-reset ${userId}`);
		const tokenKey = await runInDurableObject(stub(), async (_instance, state) => {
			const pointer = (await state.storage.get<{ v: 1; tokenKey: string; expiresMs: number }>(`invite:${userId}`))!;
			await state.storage.put(`invite:${userId}`, { ...pointer, expiresMs: Date.now() - 1 });
			await state.storage.delete(pointer.tokenKey);
			return pointer.tokenKey;
		});
		await command(admin, 'rename', `/rename ${userId} ${renamedId}`);
		await runInDurableObject(stub(), async (_instance, state) => {
			expect(await state.storage.get(tokenKey)).toBeUndefined();
			expect(await state.storage.get(`invite:${userId}`)).toBeUndefined();
			expect(await state.storage.get(`invite:${renamedId}`)).toBeUndefined();
		});
	} finally {
		user.close();
		admin.close();
	}
});

it('a passkey ceremony verifying while /invite-reset runs signs nobody in and adds no passkey', async () => {
	const userId = unique('raced');
	const user = await signedIn(userId);
	type Patchable = { updateCredentialCounter: (...args: unknown[]) => void; resetAuth(input: { userId: string }): number };
	try {
		const added = await registerPasskey(user, 'add');
		expect(added.finished.result.you.user_id).toBe(userId);
		// The purge's store change lands while the login's proof is being checked.
		await runInDurableObject(stub(), (instance) => {
			const store = sqliteIn(instance) as unknown as Patchable;
			const original = store.updateCredentialCounter.bind(store);
			store.updateCredentialCounter = (...args: unknown[]) => {
				store.resetAuth({ userId });
				(original as (...a: unknown[]) => void)(...args);
			};
		});
		expect((await passkeyLogin(added.passkey)).error.message).toBe('This passkey is no longer on the account');
		await runInDurableObject(stub(), (instance) => {
			delete (sqliteIn(instance) as unknown as Partial<Patchable>).updateCredentialCounter;
		});

		// An addition begun before the purge cleared the handle is refused at its finish.
		const passkey = await softPasskey('http://localhost:5173');
		const begun = await request(user, 'again-begin', 'auth', { scheme: 'webauthn', action: 'register', step: 'begin' });
		const credential = await passkey.register(begun.result.public_key);
		await runInDurableObject(stub(), (instance) => { (instance as unknown as { store: Store }).store.credentials.resetAuth({ userId }); });
		const refused = await request(user, 'again-finish', 'auth', { scheme: 'webauthn', action: 'register', step: 'finish', challenge_id: begun.result.challenge_id, credential });
		expect(refused.error.message).toBe('Your account changed; reconnect and try again');
		expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.credentials.passkeys(userId))).toEqual([]);
	} finally { user.close(); }
});

it('adds a passkey to the signed-in account (§4.10); a guest\'s registration makes a new account', async () => {
	const userId = unique('keys');
	const user = await signedIn(userId);
	const guest = await connect();
	const admin = await signedInAdmin();
	try {
		// A registered user adds a second passkey: the connection stays that user, and the
		// authenticator is told the account's user handle and existing passkey. The
		// account's other connections are told.
		const other = await connect();
		await other.next();
		const session = await runInDurableObject(stub(), (instance) =>
			(instance as unknown as { issueSession(userId: string, origin: string, now: number): Promise<string> }).issueSession(userId, 'http://localhost:5173', Date.now()));
		expect((await request(other, 'auth', 'auth', { scheme: 'token', token: session })).result.you.user_id).toBe(userId);
		const added = await registerPasskey(user, 'add');
		const told = await until(other, (frame) => frame.method === 'message' && frame.params.from?.user_id === '~private');
		expect(told.frame.params.body.text).toMatch(/A passkey was added to your account/);
		expect(added.begun.result.public_key.user.name).toBe(userId);
		expect(added.begun.result.public_key.excludeCredentials.map((entry: { id: string }) => entry.id)).toEqual([`cred-${userId}`]);
		expect(added.finished.result).toEqual({ you: { user_id: userId, name: `Name of ${userId}`, roles: [], ext: { permissions: { add_members: true } }, status: 'online' } });
		const credentials = await runInDurableObject(stub(), (_instance, state) =>
			state.storage.sql.exec<{ credential_id: string }>('SELECT credential_id FROM credentials WHERE user_id = ? ORDER BY created_ms', userId).toArray().map((row) => row.credential_id));
		expect(credentials).toEqual([`cred-${userId}`, added.passkey.id]);
		// The new passkey signs in as the same account.
		expect((await passkeyLogin(added.passkey)).result.you.user_id).toBe(userId);
		// Also when a password manager leaves out the extension results, or sends null.
		expect((await passkeyLogin(added.passkey, ({ clientExtensionResults: _, ...rest }) => rest, 2)).result.you.user_id).toBe(userId);
		expect((await passkeyLogin(added.passkey, (credential) => ({ ...credential, clientExtensionResults: null }), 3)).result.you.user_id).toBe(userId);
		expect((await passkeyLogin(added.passkey, (credential) => ({ ...credential, clientExtensionResults: [] }), 4)).error.message).toBe('clientExtensionResults must be an object');
		// /logins lists both; removing one tells the other connections, and the last cannot go.
		const listed = await command(user, 'list', '/logins');
		expect(listed.notice!.params.body.text).toMatch(/^Your sign-ins:\n1\. Passkey `.{8}…`, added .*\n2\. Passkey /);
		expect((await command(user, 'list-again', '/logins list')).notice!.params.body.text).toBe(listed.notice!.params.body.text);
		// /passkeys, deprecated, runs /logins, saying so first.
		expect((await command(user, 'old-list', '/passkeys')).notice!.params.body.text).toBe(`\`/passkeys\` is now \`/logins\`, which lists every way you sign in.\n\n${listed.notice!.params.body.text}`);
		const removed = await command(user, 'remove', '/logins remove 2');
		expect(removed.frame.result).toEqual({});
		expect((await until(other, (frame) => frame.method === 'message' && /Removed the passkey `.{8}…` from your account's sign-ins/.test(frame.params.body?.text ?? ''))).frame.params.from.user_id).toBe('~private');
		expect((await passkeyLogin(added.passkey)).error.code).toBe(-32001);
		expect((await command(user, 'remove-last', '/logins remove 1')).frame.error).toMatchObject({ code: -32001, message: "Your only way to sign in can't be removed. Add another first" });
		expect((await command(user, 'remove-none', '/logins remove 2')).frame.error).toMatchObject({ message: 'You have 1 sign-in; see /logins' });
		other.close();
		// Signing in as someone else on a signed-in connection still takes a reconnect.
		expect((await request(user, 'login', 'auth', { scheme: 'webauthn', action: 'login', step: 'begin' })).error.code).toBe(-32001);

		// The admin user never takes a passkey, so deleting APRON_ADMIN_TOKEN turns it off; nor does a bot.
		const adminKey = await connect();
		await adminKey.next();
		expect((await request(adminKey, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
		expect((await registerPasskey(adminKey, 'admin-add')).finished.error.code).toBe(-32001);
		adminKey.close();
		await runInDurableObject(stub(), (_instance, state) => {
			expect(state.storage.sql.exec("SELECT 1 FROM credentials WHERE user_id = 'admin'").toArray()).toEqual([]);
		});
		const { frame, skipped } = await exchange(user, 'bot', 'command', { room_id: 'general', body: { text: '/invite-bot' } });
		expect(frame.result).toEqual({});
		const token = /apron_bot_[A-Za-z0-9_-]+/.exec(skipped.find((candidate) => candidate.params?.from?.user_id === '~private')!.params.body.text)![0];
		const bot = await connect();
		await bot.next();
		expect((await request(bot, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(`bot_${userId}`);
		expect((await registerPasskey(bot, 'bot-add')).finished.error.code).toBe(-32001);
		bot.close();

		// A guest has no account to add to: its registration creates one, which replaces the guest.
		await guest.next();
		const guestId = (await request(guest, 'auth', 'auth', { scheme: 'guest' })).result.you.user_id;
		const created = await registerPasskey(guest, 'guest', { name: 'Newcomer' });
		expect(created.finished.result.you.user_id).toMatch(/^newcomer_\d{4}$/);
		expect(created.finished.result.you.user_id).not.toBe(guestId);
		expect(created.finished.result.token).toEqual(expect.any(String));
	} finally { user.close(); guest.close(); admin.close(); }
});

it('/invite-code mints a sign-up token that creates a user per use, each with its own token (Appendix B)', async () => {
	const admin = await signedInAdmin();
	const peers: Peer[] = [];
	const fresh = async () => { const peer = await connect(); peers.push(peer); await peer.next(); return peer; };
	try {
		const minted = await command(admin, 'invite', '/invite-code 2');
		expect(minted.frame.result).toEqual({});
		const invite = /apron_join_[A-Za-z0-9_-]+/.exec(minted.notice!.params.body.text)![0];
		expect(minted.notice!.params.body.text).toContain(`: \`https://link.apron.chat/#server=wss://demo.test/ws&token=${invite}\``);
		expect(minted.notice!.params.body.text).not.toContain('<https://link.apron.chat/');

		// A guest signs up with it: a new registered user, named as asked, with its own token.
		const ada = await fresh();
		await request(ada, 'guest', 'auth', { scheme: 'guest' });
		const joined = await exchange(ada, 'join', 'auth', { scheme: 'token', token: invite, name: 'Ada' });
		const signedUp = joined.frame;
		expect(signedUp.result.you).toEqual({ user_id: expect.stringMatching(/^ada_\d{4}$/), name: 'Ada', roles: [], ext: { permissions: { add_members: true } }, status: 'online' });
		expect(signedUp.result.token).toMatch(/^apron_invite_/);
		const adaId = signedUp.result.you.user_id;
		// The new user's logged join of general reaches the guest's connection,
		// already in general, after the auth result (§3.2), not before.
		const joinOf = (userId: string) => (frame: Frame) => frame.method === 'room_update' && frame.params?.memberships?.[0]?.members?.[0]?.user?.user_id === userId;
		expect(joined.skipped.some(joinOf(adaId))).toBe(false);
		expect((await until(ada, joinOf(adaId))).frame.params.memberships[0]).toMatchObject({ room_id: 'general', members: [{ joined: true }] });
		// Posting works, and the saved token signs in again as the same user.
		expect((await request(ada, 'post', 'message', { room_id: 'general', body: { text: 'hi from an invite' } })).result.message_id).toBeDefined();
		const again = await fresh();
		expect((await request(again, 'auth', 'auth', { scheme: 'token', token: signedUp.result.token })).result.you.user_id).toBe(adaId);

		// A second use makes another user; the third finds the invite used up.
		const second = await fresh();
		// Without a name, a sign-up is a "Member" (not "Guest", which names guests).
		const member = await exchange(second, 'join', 'auth', { scheme: 'token', token: invite });
		expect(member.frame.result.you).toMatchObject({ user_id: expect.stringMatching(/^member_\d{4}$/), name: 'Member' });
		// A connection that was not signed in gets the join after the result too.
		expect(member.skipped.some(joinOf(member.frame.result.you.user_id))).toBe(false);
		await until(second, joinOf(member.frame.result.you.user_id));
		const third = await fresh();
		expect((await request(third, 'join', 'auth', { scheme: 'token', token: invite, name: 'Late' })).error.code).toBe(-32001);
		// The used-up invite was dropped when it was tried.
		expect(await runInDurableObject(stub(), async (_instance, state) => (await state.storage.list({ prefix: 'join-token:' })).size)).toBe(0);

		// A budget failure before the sign-up leaves no account and spends no use.
		const budgeted = /apron_join_[A-Za-z0-9_-]+/.exec((await command(admin, 'invite-budget', '/invite-code 1')).notice!.params.body.text)![0];
		const identities = () => runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM identities').one().n);
		const before = await identities();
		await runInDurableObject(stub(), (instance) => {
			const store = sqliteIn(instance) as unknown as Record<string, unknown>;
			const original = store.withMeterAsync as (...args: unknown[]) => Promise<unknown>;
			store.withMeterAsync = (kind: unknown, cost: { reads?: number; writes?: number }, ...rest: unknown[]) => {
				if (cost.reads === 1 && cost.writes === 3) {
					store.withMeterAsync = original;
					throw Object.assign(new Error('Daily write budget exhausted'), { name: 'StoreError' });
				}
				return original.call(store, kind, cost, ...rest);
			};
		});
		expect((await request(await fresh(), 'join', 'auth', { scheme: 'token', token: budgeted, name: 'Broke' })).error).toBeDefined();
		expect(await identities()).toBe(before);
		expect((await request(await fresh(), 'join', 'auth', { scheme: 'token', token: budgeted, name: 'Fine' })).result.you.name).toBe('Fine');

		// A sign-in that fails once the account is made undoes the sign-up: no
		// account, no token, and the use given back for the retry.
		const retried = /apron_join_[A-Za-z0-9_-]+/.exec((await command(admin, 'invite-retry', '/invite-code 1')).notice!.params.body.text)![0];
		const tokens = () => runInDurableObject(stub(), async (_instance, state) => (await state.storage.list({ prefix: 'invite-token:' })).size);
		const pointers = () => runInDurableObject(stub(), async (_instance, state) => (await state.storage.list({ prefix: 'invite:' })).size);
		const [identitiesBefore, tokensBefore, pointersBefore] = [await identities(), await tokens(), await pointers()];
		await runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as Record<'becomeRegistered', (...args: unknown[]) => unknown>;
			const original = runtime.becomeRegistered;
			runtime.becomeRegistered = () => {
				runtime.becomeRegistered = original;
				throw { name: 'denied', message: 'That account changed; try again' };
			};
		});
		const failing = await fresh();
		await request(failing, 'guest', 'auth', { scheme: 'guest' });
		expect((await request(failing, 'join', 'auth', { scheme: 'token', token: retried, name: 'Retry' })).error.message).toBe('That account changed; try again');
		expect(await identities()).toBe(identitiesBefore);
		expect(await tokens()).toBe(tokensBefore);
		expect(await pointers()).toBe(pointersBefore);
		// The guest connection still gets what is sent to general.
		await request(ada, 'post-to-guest', 'message', { room_id: 'general', body: { text: 'still there?' } });
		await until(failing, (frame) => frame.method === 'message' && frame.params?.body?.text === 'still there?');
		const retry = await request(failing, 'retry', 'auth', { scheme: 'token', token: retried, name: 'Retry' });
		expect(retry.result.you.name).toBe('Retry');
		expect(await identities()).toBe(identitiesBefore + 1);

		// A new invite replaces the last; /invite-code 0 revokes it.
		const replaced = /apron_join_[A-Za-z0-9_-]+/.exec((await command(admin, 'invite-2', '/invite-code 1')).notice!.params.body.text)![0];
		expect((await command(admin, 'revoke', '/invite-code 0')).notice!.params.body.text).toMatch(/revoked/);
		expect((await request(await fresh(), 'join', 'auth', { scheme: 'token', token: replaced })).error.code).toBe(-32001);
		// Past the server's count limit: denied (§1.1).
		expect((await command(admin, 'too-many', '/invite-code 51')).frame.error.code).toBe(-32001);
		// Only admins mint invites.
		expect((await command(ada, 'not-admin', '/invite-code 1')).frame.error.code).toBe(-32001);
	} finally { admin.close(); for (const peer of peers) peer.close(); }
});

it('advertises which schemes create accounts in server.signup (§3.2)', async () => {
	const withPasskeys = await connect();
	const plain = await connect(null);
	try {
		const server = (await withPasskeys.next()).params;
		expect(server.auth).toEqual(['webauthn', 'token', 'guest']);
		expect(server.signup).toEqual(['webauthn', 'token']);
		expect(server.welcome).toMatch(/invite token/);
		const other = (await plain.next()).params;
		expect([other.auth, other.signup]).toEqual([['token', 'guest'], ['token']]);
	} finally { withPasskeys.close(); plain.close(); }
});

it("shows general's description as server.welcome while it has one", async () => {
	const admin = await signedInAdmin();
	const description = 'Say hi in **general**.';
	try {
		expect((await exchange(admin, 'describe', 'room_set', { room_id: 'general', title: 'General', description })).frame.result).toEqual({ room_id: 'general' });
		const greeted = await connect();
		const plain = await connect(null);
		try {
			// The same text whatever the origin can sign in with.
			expect((await greeted.next()).params.welcome).toBe(description);
			expect((await plain.next()).params.welcome).toBe(description);
		} finally { greeted.close(); plain.close(); }
	} finally {
		// Without a description, the generated sign-in welcome comes back.
		expect((await exchange(admin, 'undescribe', 'room_set', { room_id: 'general', description: '' })).frame.result).toEqual({ room_id: 'general' });
		admin.close();
	}
	const after = await connect();
	try { expect((await after.next()).params.welcome).toMatch(/Apron public demo/); } finally { after.close(); }
});

it("falls back to general's description as server.description, re-announced while it is in use (§3.1)", async () => {
	const admin = await signedInAdmin();
	const watcher = await connect();
	const configured = await runInDurableObject(stub(), (instance) => (instance as unknown as { config: { server: Record<string, string> } }).config.server);
	const setVariables = (server: Record<string, string>) => runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as { config: { server: Record<string, string> } };
		runtime.config = { ...runtime.config, server };
	});
	// Request ids are unique: a room_set retried with an id already used is deduplicated.
	// room_set merges (§4.2.4), so no description clears it with an empty one.
	const describe = (id: string, description?: string) => exchange(admin, unique(id), 'room_set', { room_id: 'general', title: 'General', description: description ?? '' });
	const serverFrames = (skipped: Frame[]) => skipped.filter((frame) => frame.method === 'server');
	const fresh = async () => { const peer = await connect(); try { return (await peer.next()).params; } finally { peer.close(); } };
	try {
		await watcher.next();
		// The admin's sign-in may have sent it a new server frame (trigger joined).
		await command(admin, 'drain', '/help');
		await setVariables({});
		// Unset: general's description, sent to every connection when it changes.
		const described = await describe('describe', '  Say hi in **general**. ');
		expect(serverFrames(described.skipped).map((frame) => frame.params.description)).toEqual(['Say hi in **general**.']);
		expect((await until(watcher, (frame) => frame.method === 'server')).frame.params.description).toBe('Say hi in **general**.');
		expect(await fresh()).toMatchObject({ description: 'Say hi in **general**.', welcome: '  Say hi in **general**. ' });
		expect((await command(admin, 'show', '/server')).notice!.params.body.text).toContain("- **description** (from the default room `general`'s description):\n  > Say hi in **general**.");
		// Past 500 bytes it is left out, not cut; without one, there is none.
		const long = await describe('long', 'x'.repeat(501));
		expect(serverFrames(long.skipped).map((frame) => frame.params.description)).toEqual([undefined]);
		expect((await command(admin, 'show-long', '/server')).notice!.params.body.text).toContain("- **description**: none (`general`'s description is longer than 500 bytes or holds control characters, so it is left out)");
		expect(serverFrames((await describe('again', 'Say hi.')).skipped).map((frame) => frame.params.description)).toEqual(['Say hi.']);
		expect(serverFrames((await describe('removed')).skipped).map((frame) => frame.params.description)).toEqual([undefined]);
		expect(await fresh()).not.toHaveProperty('description');
		// An unchanged one sends nothing.
		expect(serverFrames((await describe('unchanged')).skipped)).toEqual([]);

		// SERVER_DESCRIPTION (empty counts as unset) and /server description come first: general's changes then send nothing.
		await describe('set', 'Say hi.');
		await setVariables({ description: 'From the variable.' });
		expect(serverFrames((await describe('overridden', 'Say hello.')).skipped)).toEqual([]);
		expect((await fresh()).description).toBe('From the variable.');
		await command(admin, 'own', '/server description Our own.');
		expect((await fresh()).description).toBe('Our own.');
		await setVariables({});
		expect(serverFrames((await describe('still-overridden', 'Say hey.')).skipped)).toEqual([]);
		expect((await fresh()).description).toBe('Our own.');
		// Cleared, general's applies again.
		const cleared = await command(admin, 'clear', '/server description');
		expect(serverFrames(cleared.skipped).map((frame) => frame.params.description)).toEqual(['Say hey.']);
		expect((await fresh()).description).toBe('Say hey.');
	} finally {
		await describe('undescribe');
		await setVariables(configured);
		admin.close(); watcher.close();
	}
});

it('/admin remove takes the admin role away, announced with roles: [] (§3.3)', async () => {
	const admin = await signedInAdmin();
	const userId = unique('demoted');
	const demoted = await signedIn(userId);
	const mate = await signedIn(unique('mate'));
	try {
		await command(admin, 'grant', `/admin ${userId}`);
		await until(demoted, (frame) => frame.method === 'user' && frame.params.you !== undefined);
		await until(mate, (frame) => frame.method === 'user' && frame.params.new?.user_id === userId && frame.params.new.roles !== undefined);
		const removed = await command(admin, 'demote', `/admin remove @${userId}`);
		expect(removed.notice!.params.body.text).toMatch(/is no longer an admin/);
		// An empty value means cleared: both the user and a room-mate drop the role,
		// and the user's own `you` no longer has `move_any`.
		expect((await until(demoted, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params).toEqual({ you: { user_id: userId, name: `Name of ${userId}`, roles: [], ext: { permissions: { add_members: true } }, status: 'online' } });
		expect((await until(mate, (frame) => frame.method === 'user' && frame.params.new?.user_id === userId && frame.params.new.roles !== undefined)).frame.params.new.roles).toEqual([]);
		expect((await command(demoted, 'status', '/status')).frame.error.code).toBe(-32001);
		// A client that missed the notification clears the role from any current object, such as a listing's users.
		const listed = await request(mate, 'list', 'room_list', { room_id: 'general', members: true });
		expect(listed.result.users.find((user: { user_id: string }) => user.user_id === userId).roles).toEqual([]);
		expect(listed.result.users.find((user: { user_id: string }) => user.user_id === 'admin').roles).toEqual(['admin']);
		expect((await command(admin, 'again', `/admin remove ${userId}`)).notice!.params.body.text).toMatch(/was not an admin/);
		expect((await command(admin, 'builtin', '/admin remove admin')).frame.error.code).toBe(-32001);
	} finally { admin.close(); demoted.close(); mate.close(); }
});

it('/role shows a user\'s roles and toggles one, any name a label, admin also the admin commands', async () => {
	const admin = await signedInAdmin();
	const userId = unique('labeled');
	const labeled = await signedIn(userId);
	const mate = await signedIn(unique('mate'));
	try {
		expect((await command(admin, 'help', '/help')).notice!.params.body.text).toContain('/role @user [<role>]');
		const who = `**Name of ${userId}** (\`${userId}\`)`;
		expect((await command(admin, 'show-none', `/role ${userId}`)).notice!.params.body.text).toBe(`${who} has no roles.`);

		const given = await command(admin, 'give', `/role @${userId} Friend`);
		expect(given.frame.result).toEqual({});
		expect(given.notice!.params.body.text).toBe(`${who} now has the role \`friend\`.`);
		expect((await until(labeled, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params).toEqual({ you: { user_id: userId, name: `Name of ${userId}`, roles: ['friend'], ext: { permissions: { add_members: true } }, status: 'online' } });
		expect((await until(mate, (frame) => frame.method === 'user' && frame.params.new?.user_id === userId && frame.params.new.roles !== undefined)).frame.params.new.roles).toEqual(['friend']);
		// `friend` grants no admin command.
		expect((await command(labeled, 'status-label', '/status')).frame.error.code).toBe(-32001);

		// `admin` given with /role is the same as /admin.
		await command(admin, 'give-admin', `/role ${userId} admin`);
		expect((await command(labeled, 'status-admin', '/status')).frame.result).toEqual({});
		expect((await command(admin, 'show', `/role ${userId}`)).notice!.params.body.text).toBe(`${who} has the roles \`friend\`, \`admin\`.`);
		expect((await command(admin, 'show-admin', '/role admin')).notice!.params.body.text).toMatch(/has the roles `admin`\.$/);

		// Toggling a held role takes it away.
		expect((await command(admin, 'take', `/role ${userId} friend`)).notice!.params.body.text).toBe(`${who} no longer has the role \`friend\`.`);
		await command(admin, 'take-admin', `/role ${userId} admin`);
		const cleared = await until(labeled, (frame) => frame.method === 'user' && frame.params.you?.roles?.length === 0);
		expect(cleared.frame.params.you.roles).toEqual([]);
		expect((await command(labeled, 'status-after', '/status')).frame.error.code).toBe(-32001);

		for (const [id, text] of [
			['bad-name', `/role ${userId} no!pe`],
			['guest', '/role guest_1 friend'],
			['unknown', '/role nobody_123 friend'],
		]) {
			expect((await command(admin, `role-${id}`, text)).frame.error.code).toBe(-32602);
		}
		// Role changes the server never allows are denied (§1.1): the admin user
		// stays an admin, and an admin can't be a bot.
		for (const [id, text] of [['builtin-admin', '/role admin admin'], ['builtin-bot', '/role admin bot']]) {
			expect((await command(admin, `role-${id}`, text)).frame.error.code).toBe(-32001);
		}
		expect((await command(admin, 'usage', '/role')).frame.error.message).toBe('Usage: /role @user [<role>]');
		expect((await command(labeled, 'denied', `/role ${userId} friend`)).frame.error.message).toMatch(/Only an admin/);
		expect(admin.closed()).toBeUndefined();
	} finally { admin.close(); labeled.close(); mate.close(); }
});

it('tells only a user their own permissions (ext:permissions): admin, mod and threader move others\' messages and threads, admin and mod get push for joined, and an owner\'s bot only moves with threader', async () => {
	const admin = await signedInAdmin();
	const tiaId = unique('tia');
	const tia = await signedIn(tiaId);
	const mateId = unique('mate');
	const mate = await signedIn(mateId);
	try {
		const ownYou = async (peer: Peer) => (await until(peer, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params.you;
		const theirNew = async (peer: Peer, userId: string) => (await until(peer, (frame) => frame.method === 'user' && frame.params.new?.user_id === userId && frame.params.new.roles !== undefined)).frame.params.new;
		const posted = (await exchange(mate, 'post', 'message', { room_id: 'general', body: { text: 'tidy me' } })).frame.result.message_id;
		const threadId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Tidied' })).result.room_id;
		const move = (peer: Peer, id: string, roomId: string) => request(peer, id, 'message', { message_id: posted, room_id: roomId, body: { text: 'tidy me', format: 'plain' } });

		// Without a moderator role, a user may add others but not move their messages.
		expect((await move(tia, 'before', threadId)).error.code).toBe(-32001);
		for (const role of ['threader', 'mod', 'admin']) {
			await command(admin, `give-${role}`, `/role ${tiaId} ${role}`);
			expect((await ownYou(tia)).ext).toEqual({ permissions: { move_any: true, move_rooms: true, add_members: true } });
			// Others' objects for her never carry it.
			expect(await theirNew(mate, tiaId)).not.toHaveProperty('ext');
			// What it says is so: she moves the message into the thread, and back.
			expect((await move(tia, `${role}-in`, threadId)).result).toBeDefined();
			expect((await move(tia, `${role}-out`, 'general')).result).toBeDefined();
			await command(admin, `take-${role}`, `/role ${tiaId} ${role}`);
			expect((await ownYou(tia)).ext).toEqual({ permissions: { add_members: true } });
			await theirNew(mate, tiaId);
		}
		expect((await move(tia, 'after', threadId)).error.code).toBe(-32001);

		// An owner's bot (identity tier `bot`) may not move others' messages
		// even with `mod`, nor add others, so it is told neither.
		const invited = await command(tia, 'invite-bot', '/invite-bot');
		const token = /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(invited.notice!.params.body.text)![1];
		const bot = await connect(null);
		try {
			await bot.next();
			expect((await request(bot, 'auth', 'auth', { scheme: 'token', token })).result.you.ext).toEqual({ permissions: {} });
			await command(admin, 'bot-mod', `/role bot_${tiaId} mod`);
			expect((await ownYou(bot)).ext).toEqual({ permissions: {} });
			expect((await move(bot, 'bot-move', threadId)).error.code).toBe(-32001);
			// With `threader` it may re-thread others' messages, and is told so.
			await command(admin, 'bot-threader', `/role bot_${tiaId} threader`);
			expect((await ownYou(bot)).ext).toEqual({ permissions: { move_any: true, move_rooms: true } });
			expect((await move(bot, 'bot-threader-in', threadId)).result).toBeDefined();
			expect((await move(bot, 'bot-threader-out', 'general')).result).toBeDefined();
			await command(admin, 'bot-unthreader', `/role bot_${tiaId} threader`);
			expect((await ownYou(bot)).ext).toEqual({ permissions: {} });
			expect((await move(bot, 'bot-unthreader-move', threadId)).error.code).toBe(-32001);
		} finally { bot.close(); }
	} finally { admin.close(); tia.close(); mate.close(); }
});

it('lets a threader, a threader bot included, add anyone to a thread whatever addmember says, but not to a top-level room', async () => {
	const admin = await signedInAdmin();
	const tiaId = unique('tia');
	const tia = await signedIn(tiaId);
	const ownerId = unique('owner');
	const owner = await signedIn(ownerId);
	const guests = [unique('carol'), unique('dave'), unique('erin')];
	for (const userId of guests) await registered(userId);
	const threadId = (await request(admin, unique('thread'), 'room_set', { parent_room_id: 'general', title: 'Rethreaded' })).result.room_id;
	const add = (peer: Peer, id: string, roomId: string, userId: string) => request(peer, id, 'room_join', { room_id: roomId, user_id: userId });
	const invited = await command(owner, 'invite-bot', '/invite-bot');
	const token = /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(invited.notice!.params.body.text)![1];
	const bot = await connect(null);
	await command(admin, 'addmember-off', '/toggle addmember');
	try {
		await bot.next();
		await request(bot, 'auth', 'auth', { scheme: 'token', token });
		const botId = `bot_${ownerId}`;

		// Without a role, neither may add anyone while addmember is off.
		expect((await add(tia, 'tia-before', threadId, guests[0])).error.code).toBe(-32001);
		expect((await add(bot, 'bot-before', threadId, guests[0])).error.code).toBe(-32001);
		// `mod` is a label on an owner's bot, so it adds nobody either.
		await command(admin, 'bot-mod', `/role ${botId} mod`);
		expect((await add(bot, 'bot-mod', threadId, guests[0])).error.code).toBe(-32001);

		// A threader adds anyone to a thread, and a threader bot too.
		await command(admin, 'tia-threader', `/role ${tiaId} threader`);
		await command(admin, 'bot-threader', `/role ${botId} threader`);
		expect((await add(tia, 'tia-thread', threadId, guests[0])).result).toEqual({});
		expect((await add(bot, 'bot-thread', threadId, guests[1])).result).toEqual({});
		// But not to a top-level room, which only addmember opens.
		expect((await add(tia, 'tia-general', 'general', guests[2])).error.code).toBe(-32001);
		expect((await add(bot, 'bot-general', 'general', guests[2])).error.code).toBe(-32001);
		// Nor remove anyone from a thread they did not create.
		expect((await request(bot, 'bot-remove', 'room_leave', { room_id: threadId, user_id: guests[0] })).error.code).toBe(-32001);

		// Without the role again, the bot adds nobody.
		await command(admin, 'bot-unthreader', `/role ${botId} threader`);
		expect((await add(bot, 'bot-after', threadId, guests[2])).error.code).toBe(-32001);
	} finally {
		await command(admin, 'addmember-on', '/toggle addmember');
		admin.close(); tia.close(); owner.close(); bot.close();
	}
});

it('/role <user_id> bot makes a token user a bot in full, but not a passkey holder or an admin', async () => {
	const admin = await signedInAdmin();
	const userId = unique('announcer');
	const passkeyId = unique('person');
	const person = await signedIn(passkeyId);
	try {
		const invited = await command(admin, 'invite', `/invite-token ${userId}`);
		const token = invited.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]{43})\n```/)![1];
		const bot = await connect(null);
		await bot.next();
		expect((await request(bot, 'auth', 'auth', { scheme: 'token', token })).result.you.roles).toEqual([]);

		expect((await command(admin, 'make-bot', `/role ${userId} bot`)).notice!.params.body.text).toMatch(/now has the role `bot`/);
		expect((await until(bot, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params.you.roles).toEqual(['bot']);
		// It acts as a bot: no passkey, no commands for owners, a name that says it is one, a fixed user_id, and never an admin.
		expect((await command(bot, 'invite-bot', '/invite-bot')).frame.error.message).toBe("Bots can't use /invite-bot");
		expect((await request(bot, 'rename-self', 'me', { name: 'Other' })).error.code).toBe(-32001);
		expect((await request(bot, 'rename-bot', 'me', { name: 'Announcer bot' })).result.you.name).toBe('Announcer bot');
		// Its connection has no Origin, so passkeys are not offered to it at all: unsupported (§3.2).
		expect((await request(bot, 'passkey', 'auth', { scheme: 'webauthn', action: 'register', step: 'begin' })).error.code).toBe(-32601);
		expect((await command(admin, 'bot-admin', `/admin ${userId}`)).frame.error.message).toBe("Bots can't be admins");
		expect((await command(admin, 'bot-rename', `/rename ${userId} ${unique('moved')}`)).frame.error.message).toBe("Bot user_id is fixed");
		const posted = await exchange(bot, 'post', 'message', { room_id: 'general', body: { text: 'beep' } });
		expect(posted.frame.result.message_id).toBeDefined();

		// A user who holds a passkey, or an admin, can't be made a bot.
		expect((await command(admin, 'passkey-bot', `/role ${passkeyId} bot`)).frame.error.code).toBe(-32001);
		await command(admin, 'invite-2', `/invite-token ${unique('second')}`);
		const adminId = unique('boss');
		await command(admin, 'invite-3', `/invite-token ${adminId}`);
		await command(admin, 'boss', `/admin ${adminId}`);
		expect((await command(admin, 'admin-bot', `/role ${adminId} bot`)).frame.error.code).toBe(-32001);
		// An owner's bot is always one (an unknown bot_ user_id is still invalid_params).
		expect((await command(admin, 'owner-bot', '/role bot_nobody bot')).frame.error.code).toBe(-32602);

		// Taking the role away makes it an ordinary user again.
		await command(admin, 'unmake-bot', `/role ${userId} bot`);
		expect((await until(bot, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params.you.roles).toEqual([]);
		expect((await request(bot, 'rename-after', 'me', { name: 'Other' })).result.you.name).toBe('Other');
		bot.close();
	} finally { admin.close(); person.close(); }
});

it('an admin creates a top-level room that others find with room_list and join, and that stays when emptied', async () => {
	const admin = await signedInAdmin();
	const guest = await connect();
	try {
		await guest.next();
		await request(guest, 'auth', 'auth', { scheme: 'guest' });
		expect((await request(guest, 'guest-room', 'room_set', { title: 'Mine' })).error.code).toBe(-32001);

		const created = await exchange(admin, 'room', 'room_set', { title: 'Random', description: 'Off topic' });
		const roomId = created.frame.result.room_id as string;
		const joined = created.skipped.find((frame) => frame.method === 'room_update')!.params.joined[0];
		expect(joined).toMatchObject({ room_id: roomId, title: 'Random', description: 'Off topic', members: [{ user_id: 'admin' }] });
		expect(joined.parent_room_id).toBeUndefined();

		// The guest, in general only, now has a top-level room to join.
		const browse = (await request(guest, 'browse', 'room_list', { filter: 'not_joined' })).result;
		expect(browse.not_joined.map((room: { room_id: string }) => room.room_id)).toContain(roomId);
		expect((await request(guest, 'join', 'room_join', { room_id: roomId })).result).toEqual({});
		expect((await request(guest, 'browse-again', 'room_list', { filter: 'not_joined' })).result).toEqual({ not_joined: [] });

		// A thread may start in it, and when everyone leaves the room stays.
		const thread = (await request(guest, 'thread', 'room_set', { parent_room_id: roomId, title: 'Side' })).result.room_id;
		expect(thread).toEqual(expect.any(String));
		await request(guest, 'leave', 'room_leave', { room_id: roomId });
		await request(admin, 'leave', 'room_leave', { room_id: roomId });
		const exists = await runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.rooms.get(roomId) !== null);
		expect(exists).toBe(true);
	} finally { admin.close(); guest.close(); }
});

it('keeps a device token however long it goes unused, as a passkey, and forgets one past idleAccountSeconds when that is set', async () => {
	expect(DEFAULT_LIMITS.idleAccountSeconds).toBe(0);
	const userId = unique('forgetful');
	const owner = await signedIn(userId);
	type Limited = { config: { limits: { idleAccountSeconds: number } } };
	const setIdle = (seconds: number) => runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as Limited;
		server.config = { ...server.config, limits: { ...server.config.limits, idleAccountSeconds: seconds } };
	});
	try {
		const minted = await command(owner, 'device-old', '/invite-device add old');
		const token = minted.notice!.params.body.text.match(/apron_device_[A-Za-z0-9_-]{43}/)![0] as string;
		const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))), (byte) => byte.toString(16).padStart(2, '0')).join('');
		const key = `device-token:${digest}`;
		const unused = (days: number) => runInDurableObject(stub(), async (_instance, state) => {
			const stored = await state.storage.get<Record<string, unknown>>(key);
			expect(stored).toBeTruthy();
			const long = days * 86_400_000;
			await state.storage.put(key, { ...stored, createdMs: Date.now() - long, usedMs: Date.now() - long });
		});
		const signIn = async () => {
			const peer = await connect(null);
			try {
				await peer.next();
				return await request(peer, 'auth', 'auth', { scheme: 'token', token });
			} finally { peer.close(); }
		};
		// Unused for a year: it still signs in.
		await unused(365);
		expect((await signIn()).result.you.user_id).toBe(userId);
		// With idleAccountSeconds set, one unused past it is refused and forgotten.
		await setIdle(30 * 86_400);
		await unused(31);
		expect((await signIn()).error.message).toBe('This device token expired after going unused; get a new one with /invite-device add on a signed-in device');
		await runInDurableObject(stub(), async (_instance, state) => {
			expect(await state.storage.get(key)).toBeUndefined();
			expect(await state.storage.get(`devices:${userId}`)).toBeUndefined();
		});
	} finally {
		await setIdle(DEFAULT_LIMITS.idleAccountSeconds);
		owner.close();
	}
});

// Last in the file: the top-level room it creates is permanent, and would show in
// earlier tests' listings.
it('lets no creator of a top-level room remove its members, a mod or a former one, though a thread creator may', async () => {
	const admin = await signedInAdmin();
	const bobId = unique('bob');
	const bob = await signedIn(bobId);
	const carolId = unique('carol');
	await registered(carolId);
	try {
		await command(admin, 'bob-mod', `/role ${bobId} mod`);
		const roomId = (await request(bob, 'room', 'room_set', { title: unique('Lounge') })).result.room_id;
		const threadId = (await request(bob, 'thread', 'room_set', { parent_room_id: 'general', title: 'Side' })).result.room_id;
		for (const target of [roomId, threadId]) await request(admin, `add-${target}`, 'room_join', { room_id: target, user_id: carolId });
		await request(admin, 'admin-joins', 'room_join', { room_id: roomId });
		const remove = (id: string, target: string, userId: string) => request(bob, id, 'room_leave', { room_id: target, user_id: userId });

		// As a mod, and after losing the role, Bob removes nobody from his top-level room.
		expect((await remove('as-mod', roomId, carolId)).error.code).toBe(-32001);
		await command(admin, 'bob-unmod', `/role ${bobId} mod`);
		expect((await remove('carol', roomId, carolId)).error.code).toBe(-32001);
		expect((await remove('admin', roomId, 'admin')).error.code).toBe(-32001);
		// His thread is his to tidy, as any thread's creator's is.
		expect((await remove('thread', threadId, carolId)).result).toEqual({});
	} finally { admin.close(); bob.close(); }
});

it('/purge of an id the idle prune retired deletes what it kept and announces it; of an id only /rename retired, refuses', async () => {
	const admin = await signedInAdmin();
	const idlerId = unique('idler');
	const idler = await signedIn(idlerId);
	const carol = await signedIn(unique('carol'));
	try {
		const posted = (await request(idler, 'post', 'message', { room_id: 'general', body: { text: 'kept by the idle prune' } })).result.message_id;
		idler.close();
		// Retired as the idle prune retires: no identity, a purged: marker, what it posted kept.
		await runInDurableObject(stub(), (instance, state) => {
			const store = (instance as unknown as { store: Store }).store;
			const head = state.storage.sql.exec<{ last: number }>('SELECT MAX(log_id) AS last FROM records').one().last;
			state.storage.sql.exec('DELETE FROM credentials WHERE user_id = ?', idlerId);
			state.storage.sql.exec('DELETE FROM identities WHERE user_id = ?', idlerId);
			state.storage.sql.exec("INSERT INTO _meta (key, value) VALUES (?, ?)", `purged:${idlerId}`, String(head));
			expect(store.accounts.purged(idlerId)).toBe(true);
			expect(store.accounts.removed(idlerId)).toBe(false);
		});
		const purged = await command(admin, 'purge-idler', `/purge ${idlerId}`);
		expect(purged.frame.result).toEqual({});
		expect(purged.notice?.params.body.text).toContain('1 message');
		expect((await until(carol, (frame) => frame.method === 'user' && frame.params?.old?.user_id === idlerId)).frame.params).toEqual({ new: {}, old: { user_id: idlerId } });
		expect((await request(admin, 'lookup', 'message', { message_id: posted, room_id: 'general', body: { text: 'x' } })).error?.code).toBe(-32602);
		await runInDurableObject(stub(), (instance) => {
			expect((instance as unknown as { store: Store }).store.accounts.removed(idlerId)).toBe(true);
		});

		// An id /rename retired: its records moved to the new id, so there is nothing to purge under it.
		const fromId = unique('from');
		await registered(fromId);
		const toId = unique('to');
		expect((await command(admin, 'rename', `/rename @${fromId} @${toId}`)).frame.result).toEqual({});
		expect((await command(admin, 'purge-renamed', `/purge ${fromId}`)).frame.error.code).toBe(-32602);
	} finally { admin.close(); carol.close(); }
});

it('lets an admin or mod delete anyone\'s message they can see, but not change it', async () => {
	const admin = await signedInAdmin();
	const authorId = unique('author');
	const author = await signedIn(authorId);
	try {
		const posted = await request(author, 'post', 'message', { room_id: 'general', body: { text: 'remove me' } });
		const messageId = posted.result.message_id as string;
		const save = await request(admin, unique('save'), 'message', { message_id: messageId, room_id: 'general', body: { text: 'changed' } });
		expect(save.error.code).toBe(-32001);
		const deleted = await exchange(admin, unique('delete'), 'message', { message_id: messageId, room_id: 'general', deleted: true });
		expect(deleted.frame.result).toEqual({ message_id: messageId });
		const tombstone = deleted.skipped.find((frame) => frame.method === 'message' && frame.params.message_id === messageId)!.params;
		expect(tombstone).toMatchObject({ deleted: true, from: { user_id: authorId } });
		// Others may not.
		const other = await signedIn(unique('other'));
		const second = await request(author, 'post2', 'message', { room_id: 'general', body: { text: 'keep me' } });
		expect((await request(other, 'try', 'message', { message_id: second.result.message_id, room_id: 'general', deleted: true })).error.code).toBe(-32001);
		other.close();
	} finally { admin.close(); author.close(); }
});

// Last: the top-level rooms it makes stay, and would show in the listings of the tests above.
it('moves a thread for a threader: the move goes to the thread\'s members, both parents\' and the mover, and is in either parent\'s history', async () => {
	const admin = await signedInAdmin();
	const ids = { tia: unique('tia'), ana: unique('ana'), ben: unique('ben'), tom: unique('tom'), mate: unique('mate') };
	const [tia, ana, ben, tom, mate] = await Promise.all([ids.tia, ids.ana, ids.ben, ids.tom, ids.mate].map(signedIn));
	try {
		const from = (await request(admin, unique('from'), 'room_set', { title: 'From' })).result.room_id;
		const into = (await request(admin, unique('into'), 'room_set', { title: 'Into' })).result.room_id;
		const threadId = (await request(mate, unique('thread'), 'room_set', { parent_room_id: from, title: 'Wandering' })).result.room_id;
		// Ana is in the previous parent, Ben in the new one, Tom in the thread; Mate, who made it, left it, and is in general only.
		expect((await request(ana, 'join-from', 'room_join', { room_id: from })).result).toEqual({});
		expect((await request(ben, 'join-into', 'room_join', { room_id: into })).result).toEqual({});
		expect((await request(tom, 'join-thread', 'room_join', { room_id: threadId })).result).toEqual({});
		expect((await request(mate, 'leave-thread', 'room_leave', { room_id: threadId })).result).toEqual({});
		await command(admin, 'tia-threader', `/role ${ids.tia} threader`);
		expect((await until(tia, (frame) => frame.method === 'user' && frame.params.you !== undefined)).frame.params.you.ext.permissions).toMatchObject({ move_any: true, move_rooms: true });

		// Without the role, refused, and nothing moves.
		expect((await request(mate, 'mate-move', 'room_set', { room_id: threadId, parent_room_id: into })).error).toMatchObject({ code: -32001, message: 'Only admins, mods and threaders may move threads' });
		expect((await request(tia, 'clear', 'room_set', { room_id: threadId, parent_room_id: '' })).error.code).toBe(-32602);
		expect((await request(tia, 'under-general', 'room_set', { room_id: into, parent_room_id: 'general' })).error.code).toBe(-32001);

		// The move: `updated` with the new parent reaches the mover before the result, and each member.
		const moved = await exchange(tia, 'move', 'room_set', { room_id: threadId, parent_room_id: into });
		expect(moved.frame.result).toEqual({ room_id: threadId });
		const record = moved.skipped.find((frame) => frame.method === 'room_update')!.params.updated[0];
		expect(record).toMatchObject({ room_id: threadId, parent_room_id: into, title: 'Wandering' });
		for (const peer of [ana, ben, tom]) {
			expect((await until(peer, (frame) => frame.method === 'room_update' && frame.params.updated?.[0]?.room_id === threadId)).frame.params).toEqual({ updated: [record] });
		}
		// Nobody else hears of it.
		const after = await exchange(mate, 'mate-after', 'me', {});
		expect(after.skipped.filter((frame) => frame.method === 'room_update')).toEqual([]);
		// Catching up on either parent brings the move, as does the thread's own history.
		for (const [peer, roomId] of [[ana, from], [ben, into], [tom, threadId]] as const) {
			const page = (await request(peer, unique('history'), 'history', { room_id: roomId, after: '0' })).result;
			expect(page.rooms.find((room: { log_id: string }) => room.log_id === record.log_id)).toMatchObject({ room_id: threadId, parent_room_id: into });
		}
		// Listings follow it.
		const listing = (await request(ben, 'list', 'room_list', { parent_room_id: into })).result;
		expect(listing.not_joined.map((room: { room_id: string }) => room.room_id)).toEqual([threadId]);
		expect((await request(ana, 'list-from', 'room_list', { parent_room_id: from })).result.not_joined).toEqual([]);
	} finally { for (const peer of [admin, tia, ana, ben, tom, mate]) peer.close(); }
});
