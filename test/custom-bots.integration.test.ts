/*
 * `/invite-bot <bot_user_id>`: a mod (or admin) names a bot beyond their own
 * `bot_<user_id>`. The store keeps each bot's owner, who alone replaces its
 * token, through renames, merges and purges; anyone else's `/invite-bot`
 * is for their own bot, as it always was.
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { type Store } from '../src/store';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const ADMIN_TOKEN = 'admin-token-custom-bots-0123456789';
const connect = (origin: string | null = 'http://localhost:5173') => open({ ip: `198.51.111.${nextIp++}`, origin });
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

/** A signed-in user with the role `mod`. */
async function mod(admin: Peer, userId: string): Promise<Peer> {
	const peer = await signedIn(userId);
	expect((await command(admin, `mod-${userId}`, `/role ${userId} mod`)).frame.result).toEqual({});
	await until(peer, (frame) => frame.method === 'user' && frame.params.you?.roles?.includes('mod'));
	return peer;
}

/** Runs a command in a room; its reply and the `~private` notice before it, if any. */
async function command(peer: Peer, id: string, text: string): Promise<{ frame: Frame; notice?: Frame; skipped: Frame[] }> {
	const { frame, skipped } = await exchange(peer, id, 'command', { room_id: 'general', body: { text } });
	const notice = skipped.find((candidate) => candidate.method === 'message' && candidate.params.from.user_id === '~private');
	return { frame, notice, skipped };
}

/** `/invite-bot` with `line`'s argument: the token its notice carries, and the notice. */
async function invite(peer: Peer, id: string, line: string): Promise<{ token: string; text: string }> {
	const { frame, notice } = await command(peer, id, line);
	expect(frame.result, `${line}: ${JSON.stringify(frame.error)}`).toEqual({});
	const text: string = notice!.params.body.text;
	return { token: /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(text)![1], text };
}

/** A connection signed in with a bot token, and its `you`. */
async function signIn(token: string): Promise<{ peer: Peer; you: Record<string, unknown> }> {
	const peer = await connect(null);
	await peer.next();
	const auth = await request(peer, 'auth', 'auth', { scheme: 'token', token });
	expect(auth.error).toBeUndefined();
	return { peer, you: auth.result.you };
}

async function tokenRefused(token: string): Promise<void> {
	const peer = await connect(null);
	try {
		await peer.next();
		expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).error).toMatchObject({ code: -32001, message: 'Bot token is not valid; its owner can get a new one with /invite-bot' });
	} finally { peer.close(); }
}

const owners = (botId: string) => runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.accounts.botOwner(botId));

it('lets only a mod or admin name the bot, and leaves everyone else with their own bot_<user_id>', async () => {
	const admin = await signedInAdmin();
	const userId = unique('plain');
	const user = await signedIn(userId);
	try {
		// /help shows the optional argument to all, as one form.
		const help = await command(user, 'help', '/help');
		expect(help.notice!.params.body.text).toContain('- `/invite-bot [<bot_user_id>]`: Get a sign-in token for your bot; a new one replaces the last. An admin or a mod may name another bot\\_ user\\_id, for another bot of theirs');

		const botId = unique('bot_plain');
		const refused = await command(user, 'named', `/invite-bot ${botId}`);
		expect(refused.frame.error).toMatchObject({ code: -32001, message: '/invite-bot <bot_user_id> needs one of the roles admin, mod' });
		expect(refused.notice).toBeUndefined();
		// Even their own bot's ID, a malformed one, or two: any argument is a mod's.
		for (const line of [`/invite-bot bot_${userId}`, '/invite-bot alice.bsky.social', `/invite-bot ${botId} extra`]) {
			expect((await command(user, `own-${line}`, line)).frame.error.code, line).toBe(-32001);
		}
		expect(await owners(botId)).toBeUndefined();

		// Without one, the same bot as always, owned by them.
		const { text } = await invite(user, 'own', '/invite-bot');
		expect(text).toContain(`(\`bot_${userId}\`)`);
		expect(await owners(`bot_${userId}`)).toBe(userId);

		// An admin may name one too.
		const adminBot = unique('bot_admins');
		const made = await invite(admin, 'admin-named', `/invite-bot ${adminBot}`);
		expect((await signIn(made.token)).you).toMatchObject({ user_id: adminBot, name: adminBot, roles: ['bot'] });
		expect(await owners(adminBot)).toBe('admin');
	} finally { admin.close(); user.close(); }
});

it("makes a mod's named bot, resets its token on a second run, and refuses it to anyone else", async () => {
	const admin = await signedInAdmin();
	const modId = unique('mia');
	const mia = await mod(admin, modId);
	const otherId = unique('max');
	const max = await mod(admin, otherId);
	const botId = unique('bot_publicist');
	try {
		// Malformed: not bot_…, nothing after bot_, a `.`, too long, or more than one word.
		for (const line of ['/invite-bot publicist', '/invite-bot bot_', '/invite-bot bot_-x', '/invite-bot bot_alice.bsky.social', `/invite-bot bot_${'x'.repeat(61)}`]) {
			expect((await command(mia, `bad-${line}`, line)).frame.error.message, line).toMatch(/^bot_user_id must start with bot_/);
		}
		expect((await command(mia, 'two', `/invite-bot ${botId} extra`)).frame.error.message).toBe('Usage: /invite-bot [<bot_user_id>]');

		// A new bot, named its user_id, that joins general and signs in with its token.
		const first = await invite(mia, 'make', `/invite-bot @${botId}`);
		expect(first.text).toContain(`Your bot signs in as **${botId}** (\`${botId}\`)`);
		const bot = await signIn(first.token);
		expect(bot.you).toEqual({ user_id: botId, name: botId, roles: ['bot'], ext: { permissions: {} }, status: 'online' });
		expect(await owners(botId)).toBe(modId);
		// It names itself, which a reset keeps.
		expect((await request(bot.peer, 'rename', 'me', { name: 'Publicist Bot' })).result.you.name).toBe('Publicist Bot');

		// A second run is a new token: the old one's connection closes and it no longer signs in.
		const second = await invite(mia, 'reset', `/invite-bot ${botId}`);
		expect(second.token).not.toBe(first.token);
		expect(second.text).toContain(`Your bot signs in as **Publicist Bot** (\`${botId}\`)`);
		await expect.poll(() => bot.peer.closed()?.code).toBe(1008);
		await tokenRefused(first.token);
		const again = await signIn(second.token);
		expect(again.you).toMatchObject({ user_id: botId, name: 'Publicist Bot' });
		again.peer.close();

		// Another mod can't take it, nor an ID kept for another account's own bot.
		expect((await command(max, 'steal', `/invite-bot ${botId}`)).frame.error).toMatchObject({ code: -32001, message: `${botId} belongs to another user` });
		expect((await command(max, 'squat', `/invite-bot bot_${modId}`)).frame.error).toMatchObject({ code: -32001, message: `bot_${modId} is kept for ${modId}'s own bot` });
		// A mod naming their own bot_<user_id> gets their own bot, as without the argument.
		const own = await invite(max, 'own-named', `/invite-bot bot_${otherId}`);
		expect(own.text).toContain(`**Bot of Name of ${otherId}** (\`bot_${otherId}\`)`);
		await signIn(second.token).then(({ peer }) => peer.close());
	} finally { admin.close(); mia.close(); max.close(); }
});

it('lets the owner of a named bot add it to rooms, as their own bot', async () => {
	const admin = await signedInAdmin();
	const modId = unique('ora');
	const ora = await mod(admin, modId);
	const botId = unique('bot_helper');
	await command(admin, 'addmember-off', '/toggle addmember');
	try {
		await invite(ora, 'make', `/invite-bot ${botId}`);
		const otherBot = unique('bot_other');
		await invite(admin, 'other', `/invite-bot ${otherBot}`);
		// No longer a mod, who may add anyone to a thread: only as the bot's owner.
		await command(admin, 'unmod', `/role ${modId} mod`);
		await until(ora, (frame) => frame.method === 'user' && frame.params.you?.roles?.length === 0);
		const room = (await request(ora, 'thread', 'room_set', { parent_room_id: 'general', title: 'Helped' })).result.room_id;
		expect((await request(ora, 'add', 'room_join', { room_id: room, user_id: botId })).result).toEqual({});
		// Not someone else's named bot.
		expect((await request(ora, 'add-other', 'room_join', { room_id: room, user_id: otherBot })).error.code).toBe(-32001);
	} finally {
		await command(admin, 'addmember-on', '/toggle addmember');
		admin.close(); ora.close();
	}
});

it("moves a named bot's owner with a rename and a merge", async () => {
	const admin = await signedInAdmin();
	const fromId = unique('ren');
	const from = await mod(admin, fromId);
	const toId = unique('renamed');
	const botId = unique('bot_follow');
	try {
		await invite(from, 'make', `/invite-bot ${botId}`);
		await invite(from, 'own', '/invite-bot');
		expect((await command(admin, 'rename', `/rename ${fromId} ${toId}`)).frame.result).toEqual({});
		expect(await owners(botId)).toBe(toId);
		// Their own bot moved with them, and is theirs under its new ID.
		expect(await owners(`bot_${toId}`)).toBe(toId);
		// The renamed connection resets it.
		await until(from, (frame) => frame.method === 'user' && frame.params.you?.user_id === toId);
		await invite(from, 'reset', `/invite-bot ${botId}`);

		// A merge gives the bots of `from` to `to`.
		const intoId = unique('into');
		const into = await mod(admin, intoId);
		expect((await command(admin, 'merge', `/merge-accounts ${toId} ${intoId}`)).frame.result).toEqual({});
		expect(await owners(botId)).toBe(intoId);
		await invite(into, 'reset-merged', `/invite-bot ${botId}`);
		into.close();
	} finally { admin.close(); from.close(); }
});

it("orphans a purged owner's named bots and revokes their tokens, until a mod takes one over", async () => {
	const admin = await signedInAdmin();
	const ownerId = unique('gone');
	const owner = await mod(admin, ownerId);
	const heirId = unique('heir');
	const heir = await mod(admin, heirId);
	const plainId = unique('plain');
	const plain = await signedIn(plainId);
	const botId = unique('bot_orphan');
	try {
		const { token } = await invite(owner, 'make', `/invite-bot ${botId}`);
		const bot = await signIn(token);
		const purged = await command(admin, 'purge', `/purge ${ownerId}`);
		expect(purged.frame.result).toEqual({});
		expect(purged.notice!.params.body.text).toContain(`Their other bots stay, signed out and with no owner, until a mod runs /invite-bot for them: \`${botId}\`.`);
		await expect.poll(() => bot.peer.closed()?.code).toBe(1008);
		await tokenRefused(token);
		// The bot stays, with no owner.
		expect(await owners(botId)).toBe('');

		// A mod takes it over and gets a working token; then it is theirs alone.
		const adopted = await invite(heir, 'adopt', `/invite-bot ${botId}`);
		expect(await owners(botId)).toBe(heirId);
		const back = await signIn(adopted.token);
		expect(back.you).toMatchObject({ user_id: botId, roles: ['bot'] });
		back.peer.close();
		expect((await command(admin, 'take', `/invite-bot ${botId}`)).frame.error.message).toBe(`${botId} belongs to another user`);
		// Only a mod may name it at all.
		expect((await command(plain, 'plain-adopt', `/invite-bot ${botId}`)).frame.error.code).toBe(-32001);
	} finally { admin.close(); owner.close(); heir.close(); plain.close(); }
});

it("refuses a named bot's ID once a purge has retired it", async () => {
	const admin = await signedInAdmin();
	const modId = unique('rae');
	const rae = await mod(admin, modId);
	const botId = unique('bot_retired');
	try {
		await invite(rae, 'make', `/invite-bot ${botId}`);
		expect((await command(admin, 'purge-bot', `/purge ${botId}`)).frame.result).toEqual({});
		expect(await owners(botId)).toBeUndefined();
		expect((await command(rae, 'again', `/invite-bot ${botId}`)).frame.error).toMatchObject({ code: -32602, message: `user_id ${botId} is taken` });
	} finally { admin.close(); rae.close(); }
});

it("keeps a named bot's <id> from any later account, so each account can have its own bot", async () => {
	const admin = await signedInAdmin();
	const modId = unique('kay');
	const kay = await mod(admin, modId);
	const id = unique('later');
	const movingId = unique('mover');
	const mover = await signedIn(movingId);
	try {
		await invite(kay, 'make', `/invite-bot bot_${id}`);
		expect((await command(admin, 'invite-token', `/invite-token ${id}`)).frame.error).toMatchObject({ code: -32602, message: `user_id ${id} is taken` });
		expect((await command(admin, 'rename', `/rename ${movingId} ${id}`)).frame.error).toMatchObject({ code: -32602, message: `user_id ${id} is taken` });
		expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.accounts.idTaken(id))).toBe(true);
		// A user renamed with their own bot still moves, the bot with them.
		await invite(mover, 'own', '/invite-bot');
		const free = unique('free');
		expect((await command(admin, 'rename-free', `/rename ${movingId} ${free}`)).frame.result).toEqual({});
		expect(await owners(`bot_${free}`)).toBe(free);
	} finally { admin.close(); kay.close(); mover.close(); }
});

/** Drops a bot's `bot_owners` row, as for a bot made before owners were kept. */
const forgetOwner = (botId: string) => runInDurableObject(stub(), (_instance, state) => { state.storage.sql.exec('DELETE FROM bot_owners WHERE bot_id = ?', botId); });

it('gives a user with a dotted user_id their own bot, and keeps owners of bots made before owners were kept through a rename and a merge', async () => {
	const admin = await signedInAdmin();
	const dottedId = `${unique('ada').toLowerCase().replace('_', '')}.bsky.social`;
	const dotted = await signedIn(dottedId);
	const oldId = unique('old');
	const old = await signedIn(oldId);
	const modId = unique('mo');
	const mo = await mod(admin, modId);
	const helper = unique('bot_helper');
	try {
		// A dotted user_id's own bot, which no mod could have named first.
		expect((await invite(dotted, 'dotted', '/invite-bot')).text).toContain(`(\`bot_${dottedId}\`)`);

		// A rename of an owner whose bot has no row: the bot moves with them, still theirs.
		await invite(old, 'own', '/invite-bot');
		await forgetOwner(`bot_${oldId}`);
		const newId = unique('new');
		expect((await command(admin, 'rename', `/rename ${oldId} ${newId}`)).frame.result).toEqual({});
		expect(await owners(`bot_${newId}`)).toBe(newId);

		// A named bot merged into a bot with no row: that bot stays its owner's.
		await invite(mo, 'helper', `/invite-bot ${helper}`);
		await forgetOwner(`bot_${newId}`);
		expect((await command(admin, 'merge', `/merge-accounts ${helper} bot_${newId}`)).frame.result).toEqual({});
		expect(await owners(`bot_${newId}`)).toBe(newId);
		expect((await command(mo, 'take', `/invite-bot bot_${newId}`)).frame.error.code).toBe(-32001);
		await until(old, (frame) => frame.method === 'user' && frame.params.you?.user_id === newId);
		await invite(old, 'own-again', '/invite-bot');
	} finally { admin.close(); dotted.close(); old.close(); mo.close(); }
});
