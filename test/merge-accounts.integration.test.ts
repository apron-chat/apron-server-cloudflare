import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type Store } from '../src/store';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';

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

/** Signs a user's bot in with the token `/invite-bot` gives them. */
async function botOf(owner: Peer): Promise<{ peer: Peer; token: string }> {
	const minted = await command(owner, 'invite-bot', '/invite-bot');
	const token = minted.notice!.params.body.text.match(/```\n(apron_bot_[A-Za-z0-9_-]+)\n```/)![1];
	const peer = await connect(null);
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.roles).toEqual(['bot']);
	return { peer, token };
}

it('/merge-accounts merges a user and their bot into another, who keeps their own profile', async () => {
	const admin = await signedInAdmin();
	const fromId = unique('ann');
	const toId = unique('bo');
	const ann = await signedIn(fromId);
	const bo = await signedIn(toId);
	const erin = await signedIn(unique('erin'));
	const bot = await botOf(ann);
	try {
		expect((await command(admin, 'role', `/role ${fromId} friend`)).frame.result).toEqual({});
		// A thread only ann is in, and a message of hers.
		const threadId: string = (await request(ann, 'thread', 'room_set', { parent_room_id: 'general', title: 'Ann\'s' })).result.room_id;
		const posted: string = (await exchange(ann, 'post', 'message', { room_id: 'general', body: { text: 'from ann' } })).frame.result.message_id;

		const merged = await command(admin, 'merge', `/merge-accounts @${fromId} @${toId}`);
		expect(merged.frame.result).toEqual({});
		expect(merged.notice!.params.body.text).toBe([
			`Merged \`${fromId}\` into \`${toId}\`. \`${fromId}\` had the roles \`friend\`; \`${toId}\` keeps its own. Republished 1 message as \`${toId}\`'s, so clients update their copies.`,
			`Moved \`bot_${fromId}\` to \`bot_${toId}\`.`,
		].join('\n\n'));
		// Ann's connection closes: its session is for a retired user_id.
		await vi.waitFor(() => expect(ann.closed()?.code).toBe(1008));
		// Bo joins ann's thread, with no membership record.
		const joined = await until(bo, (frame) => frame.method === 'room_update' && frame.params.joined?.[0]?.room_id === threadId);
		expect(joined.frame.params.joined[0].members).toContainEqual({ user_id: toId });
		expect(joined.frame.params.memberships).toBeUndefined();
		// Bo's own connection hears it too, so its client shows ann's posts as bo's.
		const own = await until(bo, (frame) => frame.method === 'user' && frame.params.old?.user_id === fromId);
		expect(own.frame.params).toMatchObject({ new: { user_id: toId }, old: { user_id: fromId } });
		// Everyone sharing a room hears that ann is bo now, with bo's own profile (§3.3.3).
		const change = await until(erin, (frame) => frame.method === 'user' && frame.params.old?.user_id === fromId);
		expect(change.frame.params).toMatchObject({ new: { user_id: toId, name: `Name of ${toId}`, roles: [] }, old: { user_id: fromId, name: `Name of ${fromId}` } });
		// Then ann's message again as bo's, at a later log_id, which replaces the copy erin holds (§3.5.3).
		const republished = await until(erin, (frame) => frame.method === 'message' && frame.params.message_id === posted);
		expect(republished.frame.params).toMatchObject({ from: { user_id: toId, name: `Name of ${fromId}` }, prev_log_id: posted, body: { text: 'from ann' } });
		expect(BigInt(republished.frame.params.log_id)).toBeGreaterThan(BigInt(posted));
		// The bot, which bo had none of, is bo's bot now, and stays connected.
		const you = await until(bot.peer, (frame) => frame.method === 'user' && frame.params.you !== undefined);
		expect(you.frame.params.you.user_id).toBe(`bot_${toId}`);
		expect(bot.peer.closed()).toBeUndefined();
		// Ann's message is bo's to edit.
		expect((await exchange(bo, 'edit', 'message', { room_id: 'general', message_id: posted, body: { text: 'edited by bo' } })).frame.result.message_id).toBe(posted);

		await runInDurableObject(stub(), (instance) => {
			const { store } = instance as unknown as { store: Store };
			expect(store.accounts.exists(fromId)).toBe(false);
			expect(store.accounts.get(toId)?.rooms).toContain(threadId);
			expect(store.accounts.get(toId)?.roles).toEqual([]);
			expect(store.credentials.get(`cred-${fromId}`)?.userId).toBe(toId);
			expect(store.accounts.exists(`bot_${toId}`)).toBe(true);
		});
		// The bot's token signs in as bo's bot.
		const again = await connect(null);
		await again.next();
		expect((await request(again, 'auth', 'auth', { scheme: 'token', token: bot.token })).result.you.user_id).toBe(`bot_${toId}`);
		again.close();
		expect(admin.closed()).toBeUndefined();
	} finally { admin.close(); ann.close(); bo.close(); erin.close(); bot.peer.close(); }
});

it('/merge-accounts refuses bots into people, the admin user, an account into itself, and unknown users', async () => {
	const admin = await signedInAdmin();
	const ownerId = unique('owner');
	const otherId = unique('other');
	const owner = await signedIn(ownerId);
	const other = await signedIn(otherId);
	const bot = await botOf(owner);
	try {
		const refused = async (id: string, text: string) => (await command(admin, id, text)).frame.error;
		expect(await refused('bot-person', `/merge-accounts bot_${ownerId} ${otherId}`)).toMatchObject({ code: -32001, message: 'Bots merge only into bots of their kind, and people only into people' });
		expect(await refused('person-bot', `/merge-accounts ${otherId} bot_${ownerId}`)).toMatchObject({ code: -32001 });
		expect(await refused('admin', `/merge-accounts admin ${otherId}`)).toMatchObject({ code: -32001, message: 'Admin user can\'t be merged' });
		expect(await refused('into-admin', `/merge-accounts ${otherId} admin`)).toMatchObject({ code: -32001 });
		expect(await refused('self', `/merge-accounts ${otherId} @${otherId}`)).toMatchObject({ code: -32602, message: 'Accounts can\'t be merged into themselves' });
		expect(await refused('unknown', `/merge-accounts nobody_123 ${otherId}`)).toMatchObject({ code: -32602 });
		expect(await refused('into-unknown', `/merge-accounts ${otherId} nobody_123`)).toMatchObject({ code: -32602 });
		expect((await command(admin, 'usage', `/merge-accounts ${otherId}`)).frame.error.message).toBe('Usage: /merge-accounts @from @to');
		// Nothing moved.
		expect(owner.closed()).toBeUndefined();
		expect(other.closed()).toBeUndefined();
		expect(bot.peer.closed()).toBeUndefined();
	} finally { admin.close(); owner.close(); other.close(); bot.peer.close(); }
});

it('/merge-accounts lets an admin merge their own account away, answering before their connection closes', async () => {
	const admin = await signedInAdmin();
	const fromId = unique('mod');
	const toId = unique('modnew');
	const mod = await signedIn(fromId);
	const target = await signedIn(toId);
	try {
		expect((await command(admin, 'grant', `/admin ${fromId}`)).frame.result).toEqual({});
		await until(mod, (frame) => frame.method === 'user' && frame.params.you?.roles?.includes('admin'));
		const merged = await command(mod, 'merge-self', `/merge-accounts ${fromId} ${toId}`);
		expect(merged.frame.result).toEqual({});
		expect(merged.notice!.params.body.text).toContain(`Merged \`${fromId}\` into \`${toId}\`. \`${fromId}\` had the roles \`admin\``);
		await vi.waitFor(() => expect(mod.closed()?.code).toBe(1008));
		expect(target.closed()).toBeUndefined();
		// The admin role was not carried over.
		expect((await request(target, 'me', 'me', {})).result.you).toMatchObject({ user_id: toId, roles: [] });
	} finally { admin.close(); mod.close(); target.close(); }
});

it('/rename moves the owner\'s bot with them', async () => {
	const admin = await signedInAdmin();
	const fromId = unique('cat');
	const toId = unique('kit');
	const cat = await signedIn(fromId);
	const bot = await botOf(cat);
	try {
		const renamed = await command(admin, 'rename', `/rename ${fromId} ${toId}`);
		expect(renamed.frame.result).toEqual({});
		expect(renamed.notice!.params.body.text).toBe(`Renamed \`${fromId}\` to \`${toId}\` and \`bot_${fromId}\` to \`bot_${toId}\`.`);
		const you = await until(bot.peer, (frame) => frame.method === 'user' && frame.params.you !== undefined);
		expect(you.frame.params.you.user_id).toBe(`bot_${toId}`);
		// After `you`, the change itself, so the client shows what was logged under the old id as its own.
		expect((await until(bot.peer, (frame) => frame.method === 'user' && frame.params.old !== undefined)).frame.params).toMatchObject({ new: { user_id: `bot_${toId}` }, old: { user_id: `bot_${fromId}` } });
		// A bot is renamed only with its owner.
		expect((await command(admin, 'rename-bot', `/rename bot_${toId} other_1`)).frame.error).toMatchObject({ code: -32001, message: 'Bots are renamed with their owner' });
		// Its token, and its owner's /invite-bot, are the new owner's.
		const again = await connect(null);
		await again.next();
		expect((await request(again, 'auth', 'auth', { scheme: 'token', token: bot.token })).result.you.user_id).toBe(`bot_${toId}`);
		again.close();
	} finally { admin.close(); cat.close(); bot.peer.close(); }
});

/** The newest `latest_log_id` of a connection's joined rooms: where a client that drops now resumes from. */
async function position(peer: Peer, id: string): Promise<string> {
	const listed = (await request(peer, id, 'room_list', { filter: 'joined' })).result.joined as Array<{ latest_log_id: string }>;
	return listed.map((room) => room.latest_log_id).sort((a, b) => Number(a) - Number(b)).at(-1)!;
}

/** The `user` notifications with `old` that follow a connection's resuming listing from `from`. */
async function resumed(peer: Peer, id: string, from: string): Promise<Array<Record<string, unknown>>> {
	await exchange(peer, id, 'room_list', { filter: 'joined', latest_log_id: from });
	// A listing after it is answered after them, and resends nothing (only a connection's first resumes).
	const { skipped } = await exchange(peer, `${id}-after`, 'room_list', { filter: 'joined' });
	return skipped.filter((frame) => frame.method === 'user' && frame.params?.old !== undefined).map((frame) => frame.params);
}

it('tells a client resuming from before a merge or rename of the change, where it shares a room with the account', async () => {
	const admin = await signedInAdmin();
	const annId = unique('ann');
	const boId = unique('bo');
	const boNew = unique('bonew');
	const ann = await signedIn(annId);
	const bo = await signedIn(boId);
	const lonerId = unique('loner');
	const loner = await signedIn(lonerId);
	try {
		// The loner shares no room with bo.
		expect((await request(loner, 'leave', 'room_leave', { room_id: 'general' })).result).toEqual({});
		const before = await position(bo, 'before');
		expect((await command(admin, 'merge', `/merge-accounts ${annId} ${boId}`)).frame.result).toEqual({});
		expect((await command(admin, 'rename', `/rename ${boId} ${boNew}`)).frame.result).toEqual({});
		// Each change since, newest first, as the account it stands for now.
		const eve = await signedIn(unique('eve'));
		try {
			const told = await resumed(eve, 'resume', before);
			expect(told).toEqual([
				{ new: expect.objectContaining({ user_id: boNew, name: `Name of ${boId}` }), old: { user_id: boId } },
				{ new: expect.objectContaining({ user_id: boNew }), old: { user_id: annId } },
			]);
			// Resuming from after them, nothing.
			const later = await signedIn(unique('later'));
			try { expect(await resumed(later, 'resume', await position(later, 'now'))).toEqual([]); } finally { later.close(); }
		} finally { eve.close(); }
		// Nor to the loner: they needn't learn that ann and bo are one.
		const lonerAgain = await connect();
		try {
			await lonerAgain.next();
			const token = await runInDurableObject(stub(), (instance) => (instance as unknown as { issueSession(userId: string, origin: string, now: number): Promise<string> })
				.issueSession(lonerId, 'http://localhost:5173', Date.now()));
			expect((await request(lonerAgain, 'auth', 'auth', { scheme: 'token', token })).error).toBeUndefined();
			expect(await resumed(lonerAgain, 'resume', before)).toEqual([]);
		} finally { lonerAgain.close(); }
		// Once the account is removed, each old id is told removed: its records went with it.
		expect((await command(admin, 'purge', `/purge ${boNew}`)).frame.result).toEqual({});
		// A client connected then is told the same: what the merge and the rename rewrote to boNew went with it.
		const gone = new Set<string>();
		while (gone.size < 3) {
			const { frame } = await until(loner, (next) => next.method === 'user' && JSON.stringify(next.params.new) === '{}');
			gone.add(frame.params.old.user_id);
		}
		expect([...gone].sort()).toEqual([annId, boId, boNew].sort());
		const fay = await signedIn(unique('fay'));
		try {
			expect(await resumed(fay, 'resume', before)).toEqual([
				{ new: {}, old: { user_id: boNew } },
				{ new: {}, old: { user_id: boId } },
				{ new: {}, old: { user_id: annId } },
			]);
		} finally { fay.close(); }
	} finally { admin.close(); ann.close(); bo.close(); loner.close(); }
});

it('finishes a token move a merge still owes before a token signs in', async () => {
	const ownerId = unique('dan');
	const intoId = unique('eli');
	const dan = await signedIn(ownerId);
	const eli = await signedIn(intoId);
	const bot = await botOf(dan);
	dan.close(); eli.close(); bot.peer.close();
	// The store moved the accounts, and the object restarted before the tokens moved.
	await runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as { store: Store; tokenMovesOwed?: boolean };
		runtime.store.accounts.move({ moves: [{ from: `bot_${ownerId}`, to: `bot_${intoId}`, into: 'either' }, { from: ownerId, to: intoId, into: 'existing' }], now: Date.now() });
		runtime.tokenMovesOwed = undefined;
	});
	const again = await connect(null);
	await again.next();
	expect((await request(again, 'auth', 'auth', { scheme: 'token', token: bot.token })).result.you.user_id).toBe(`bot_${intoId}`);
	again.close();
	await runInDurableObject(stub(), (instance) => {
		expect((instance as unknown as { store: Store }).store.accounts.tokenMoves()).toEqual([]);
	});
});

/** Checks that a token no longer signs in, after a restart too (when the object reads anew whether a move is owed). */
async function signInRefused(token: string): Promise<void> {
	await runInDurableObject(stub(), (instance) => { (instance as unknown as { tokenMovesOwed?: boolean }).tokenMovesOwed = undefined; });
	const peer = await connect(null);
	await peer.next();
	expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).error).toBeDefined();
	peer.close();
}

/**
 * Makes the object's next `count` key-value token moves fail, as a failed
 * write would, each once `gate` resolves; returns what undoes it.
 */
async function failTokenMoves(count: number, gate?: Promise<void>): Promise<() => Promise<void>> {
	await runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as { tokenMovesOwed?: boolean; tokens: { moveLocked: (...args: unknown[]) => Promise<unknown>; realMoveLocked?: unknown } };
		// Some earlier token work settled, so the object knows of no owed move.
		runtime.tokenMovesOwed = false;
		const original = runtime.tokens.moveLocked.bind(runtime.tokens);
		let left = count;
		runtime.tokens.moveLocked = async (...args: unknown[]) => {
			if (left-- > 0) {
				await gate;
				throw new Error('Key-value write failed');
			}
			return original(...args);
		};
	});
	return () => runInDurableObject(stub(), (instance) => {
		delete (instance as unknown as { tokens: Record<string, unknown> }).tokens.moveLocked;
	});
}

it('/merge-accounts succeeds when its token moves fail, and a revoke finishes them first', async () => {
	const admin = await signedInAdmin();
	const danId = unique('dan');
	const eliId = unique('eli');
	const eli = await signedIn(eliId);
	const made = await command(admin, 'invite', `/invite-token ${danId}`);
	const danToken = made.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]+)\n```/)![1];
	const restore = await failTokenMoves(1);
	try {
		const merged = await command(admin, 'merge', `/merge-accounts ${danId} ${eliId}`);
		expect(merged.frame.result).toEqual({});
		expect(merged.notice!.params.body.text).toBe(`Merged \`${danId}\` into \`${eliId}\`.\n\nSome tokens could not be moved yet: they move before any token signs in or is revoked`);
		// Revoking eli's tokens finishes the owed move first, so it revokes dan's token, which is eli's now.
		expect((await command(admin, 'reset', `/invite-reset ${eliId}`)).frame.result).toEqual({});
		await signInRefused(danToken);
	} finally { await restore(); admin.close(); eli.close(); }
});

it('/merge-accounts leaves its token moves owed when what follows the commit fails', async () => {
	const admin = await signedInAdmin();
	const danId = unique('dan');
	const eliId = unique('eli');
	const eli = await signedIn(eliId);
	const made = await command(admin, 'invite', `/invite-token ${danId}`);
	const danToken = made.notice!.params.body.text.match(/```\n(apron_invite_[A-Za-z0-9_-]+)\n```/)![1];
	// The merge's own settle runs before the move and finds nothing owed; then the work after the commit fails.
	await runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as { tokenMovesOwed?: boolean; gainRooms: unknown };
		runtime.tokenMovesOwed = false;
		runtime.gainRooms = () => { throw new Error('Storage read failed'); };
	});
	try {
		expect((await command(admin, 'merge', `/merge-accounts ${danId} ${eliId}`)).frame.error).toBeDefined();
		await runInDurableObject(stub(), (instance) => {
			delete (instance as unknown as Record<string, unknown>).gainRooms;
			expect((instance as unknown as { store: Store }).store.accounts.exists(danId)).toBe(false);
		});
		expect((await command(admin, 'reset', `/invite-reset ${eliId}`)).frame.result).toEqual({});
		await signInRefused(danToken);
	} finally {
		await runInDurableObject(stub(), (instance) => { delete (instance as unknown as Record<string, unknown>).gainRooms; });
		admin.close(); eli.close();
	}
});

it('/merge-accounts closes the admin\'s own connection merged away, with the roles of `to` until then, even when its tokens fail to move', async () => {
	const admin = await signedInAdmin();
	const fromId = unique('mod');
	const toId = unique('plain');
	const mod = await signedIn(fromId);
	const target = await signedIn(toId);
	try {
		expect((await command(admin, 'grant', `/admin ${fromId}`)).frame.result).toEqual({});
		await until(mod, (frame) => frame.method === 'user' && frame.params.you?.roles?.includes('admin'));
		let release!: () => void;
		const restore = await failTokenMoves(Infinity, new Promise((resolve) => { release = resolve; }));
		try {
			const merging = command(mod, 'merge-self', `/merge-accounts ${fromId} ${toId}`);
			// While the tokens move, the connection is `to`'s, with `to`'s roles: not an admin's.
			await vi.waitFor(() => runInDurableObject(stub(), (instance) => {
				const runtime = instance as unknown as { connectionsOf(userId: string): Array<{ deserializeAttachment(): { roles?: string[]; name?: string } }> };
				const states = runtime.connectionsOf(toId).map((socket) => socket.deserializeAttachment());
				expect(states).toHaveLength(2);
				for (const state of states) expect(state).toMatchObject({ name: `Name of ${toId}`, roles: [] });
			}));
			release();
			const merged = await merging;
			expect(merged.frame.result).toEqual({});
			await vi.waitFor(() => expect(mod.closed()?.code).toBe(1008));
		} finally { await restore(); }
		expect((await request(target, 'me', 'me', {})).result.you).toMatchObject({ user_id: toId, roles: [] });
	} finally { admin.close(); mod.close(); target.close(); }
});

