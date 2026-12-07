import { expect, it } from 'vitest';
import { type ChatRecord, replayRecords } from '@apron/archive';
import { CALIBRATED_THREAD_LIMIT } from '../src/budget';
import { REPUBLISH_LIMIT, type Store, type StoreMutationInput } from '../src/store';
import type { StoreConfig } from '../src/store/config';
import { openStore, sqliteOf } from '../src/store/open';
import { errorCode, type TestClock, withStore } from './helpers/store';

const ROOMY: Partial<StoreConfig> = {
	guestPostsPerMinute: 1_000,
	ipPostsPerMinute: 1_000,
	globalPostsPerMinute: 1_000,
	guestPostsPerDay: 1_000,
	ipPostsPerDay: 1_000,
};

function register(store: Store, clock: TestClock, userId: string): void {
	store.accounts.register({
		userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
		credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
	});
}

/** One mutation as `userId`, a little after the last, so each record has a later log ID. */
function act(store: Store, clock: TestClock, userId: string, requestId: string, method: string, params: Record<string, unknown>) {
	clock.value += 10;
	const input: StoreMutationInput = {
		userId, ipKey: `ip-${userId}`, requestId, method, now: clock.value, params, tier: 'registered',
		identity: { user_id: userId, name: `Name of ${userId}` },
	} as StoreMutationInput;
	return store.messages.mutate(input);
}

function join(store: Store, clock: TestClock, userId: string, roomId: string, on = true): void {
	clock.value += 10;
	store.rooms.changeMembership({ userId, ipKey: `ip-${userId}`, roomId, join: on, now: clock.value });
}

/** What the state tables hold, in the shape replay gives: each room's members, and each message's reaction sets. */
function stateOf(sql: SqlStorage): { members: Record<string, string[]>; reactions: Record<string, Record<string, string[]>> } {
	const members: Record<string, string[]> = {};
	for (const row of sql.exec<{ room_id: string; user_id: string }>('SELECT room_id, user_id FROM memberships ORDER BY room_id, user_id').toArray()) {
		(members[row.room_id] ??= []).push(row.user_id);
	}
	const reactions: Record<string, Record<string, string[]>> = {};
	for (const row of sql.exec<{ message_id: string; user_id: string; emojis_json: string }>('SELECT message_id, user_id, emojis_json FROM reaction_state').toArray()) {
		const emojis = JSON.parse(row.emojis_json) as string[];
		if (emojis.length) (reactions[row.message_id] ??= {})[row.user_id] = [...emojis].sort();
	}
	return { members, reactions };
}

/** What replaying the log gives, in stateOf's shape. */
function replayOf(sql: SqlStorage): ReturnType<typeof stateOf> {
	const records = sql.exec('SELECT room_id, log_id, commit_ms, kind, record_json FROM records').toArray() as unknown as ChatRecord[];
	const replayed = replayRecords(records);
	const members: Record<string, string[]> = {};
	for (const [roomId, ids] of replayed.members) if (ids.size) members[roomId] = [...ids].sort();
	const reactions: Record<string, Record<string, string[]>> = {};
	for (const [messageId, sets] of replayed.reactions) {
		for (const [userId, emojis] of sets) if (emojis.length) (reactions[messageId] ??= {})[userId] = [...emojis].sort();
	}
	return { members, reactions };
}

it('merges one account into another so that its state is what replaying the rewritten log gives', async () => {
	await withStore('merge-replay', ROOMY, (store, clock, state) => {
		const sql = state.storage.sql;
		register(store, clock, 'ada_1');
		register(store, clock, 'bea_1');
		const thread = (userId: string, title: string) => String(act(store, clock, userId, `room-${title}`, 'room_set', { parent_room_id: 'general', title }).result.room_id);
		// Both are in `shared`; only ada stays in `gained`, which bea left; ada left `neither`.
		const shared = thread('bea_1', 'Shared');
		join(store, clock, 'ada_1', shared);
		const gained = thread('ada_1', 'Gained');
		join(store, clock, 'bea_1', gained);
		join(store, clock, 'bea_1', gained, false);
		const neither = thread('ada_1', 'Neither');
		join(store, clock, 'ada_1', neither, false);
		const post = (userId: string, text: string) => String(act(store, clock, userId, `post-${text}`, 'message', { room_id: 'general', body: { text } }).result.message_id);
		const first = post('ada_1', 'first');
		const second = post('bea_1', 'second');
		const third = post('bea_1', 'third');
		const react = (userId: string, messageId: string, emojis: string[], n: string) => act(store, clock, userId, `react-${n}`, 'reactions', { message_id: messageId, emojis });
		// first: bea, then ada later (ada's set wins); second: ada, then bea later (bea's stays);
		// third: bea, then ada's later empty set (bea's goes).
		react('bea_1', first, ['👍'], '1');
		react('ada_1', first, ['🎉'], '2');
		react('ada_1', second, ['❤️'], '3');
		react('bea_1', second, ['👀'], '4');
		react('bea_1', third, ['🙂'], '5');
		react('ada_1', third, ['🙃'], '6');
		react('ada_1', third, [], '7');
		const membersBefore = Number(sql.exec<{ member_count: number }>('SELECT member_count FROM rooms WHERE room_id = ?', shared).one().member_count);

		const [moved] = store.accounts.move({ moves: [{ from: 'ada_1', to: 'bea_1', into: 'existing' }], now: clock.value });
		expect(moved).toMatchObject({ name: 'Name of bea_1', merged: true, fromName: 'Name of ada_1', gained: [gained] });
		expect(new Set(moved.rooms)).toEqual(new Set(['general', shared, gained]));
		expect(store.accounts.exists('ada_1')).toBe(false);
		expect(store.accounts.idTaken('ada_1')).toBe(true);
		// The key-value tokens are the runtime's to move: the move is owed until it says they did.
		expect(store.accounts.tokenMoves()).toEqual([{ from: 'ada_1', to: 'bea_1' }]);
		store.accounts.tokenMoveDone({ from: 'ada_1', to: 'bea_1' });
		expect(store.accounts.tokenMoves()).toEqual([]);
		expect(store.credentials.get('cred-ada_1')?.userId).toBe('bea_1');
		expect(Number(sql.exec<{ member_count: number }>('SELECT member_count FROM rooms WHERE room_id = ?', shared).one().member_count)).toBe(membersBefore - 1);

		const now = stateOf(sql);
		expect(now.reactions[first]).toEqual({ bea_1: ['🎉'] });
		expect(now.reactions[second]).toEqual({ bea_1: ['👀'] });
		expect(now.reactions[third]).toBeUndefined();
		expect(now.members[gained]).toEqual(['bea_1']);
		expect(now.members[neither]).toBeUndefined();
		// Correct by construction: the state is what the rewritten log replays to.
		expect(replayOf(sql)).toEqual(now);
		// Nothing in the log says bea left a room she is in.
		const leaves = sql.exec<{ room_id: string }>(
			"SELECT room_id FROM records WHERE kind = 'membership' AND EXISTS (SELECT 1 FROM json_each(record_json, '$.members') WHERE json_extract(value, '$.user.user_id') = 'bea_1' AND json_extract(value, '$.joined') = 0)",
		).toArray().map((row) => row.room_id);
		expect(leaves).toEqual([neither]);
		// The first message is bea's to edit now.
		expect(act(store, clock, 'bea_1', 'edit', 'message', { room_id: 'general', message_id: first, body: { text: 'edited' } }).result.message_id).toBe(first);
		// A connection still holding the retired id commits nothing.
		expect(errorCode(() => act(store, clock, 'ada_1', 'late', 'message', { room_id: 'general', body: { text: 'late' } }))).toBe('denied');
		expect(store.ops.accountingStatus().unsafe).toBe(false);
	});
});

it('refuses a merge of different kinds of account, past a cap, into itself, or into an account that does not exist', async () => {
	await withStore('merge-refused', ROOMY, (store, clock, state) => {
		register(store, clock, 'cy_1');
		register(store, clock, 'dee_1');
		store.accounts.registerBot({ ownerId: 'dee_1', botId: 'bot_dee_1', name: 'Dee bot', now: clock.value, ipKey: 'ip-dee_1' });
		const move = (from: string, to: string) => () => store.accounts.move({ moves: [{ from, to, into: 'existing' }], now: clock.value });
		expect(errorCode(move('cy_1', 'bot_dee_1'))).toBe('denied');
		expect(errorCode(move('bot_dee_1', 'cy_1'))).toBe('denied');
		expect(errorCode(move('cy_1', 'cy_1'))).toBe('invalid_params');
		expect(errorCode(move('cy_1', 'nobody_1'))).toBe('invalid_params');
		expect(errorCode(move('nobody_1', 'cy_1'))).toBe('invalid_params');
		// Nine sign-ins between them, past the eight one account holds.
		for (let n = 0; n < 7; n++) {
			state.storage.sql.exec('INSERT INTO credentials (credential_id, user_id, public_key_json, sign_count, created_ms, updated_ms) VALUES (?, ?, ?, 0, 0, 0)', `extra-${n}`, 'cy_1', '"AAAA"');
		}
		let message = '';
		try { move('cy_1', 'dee_1')(); } catch (error) { message = (error as Error).message; }
		expect(message).toBe('Accounts can hold at most 8 passkeys and other sign-ins: merging cy_1 into dee_1 would make 9');
		// Nothing changed.
		expect(store.accounts.exists('cy_1')).toBe(true);
		expect(store.accounts.get('dee_1')?.rooms).toEqual(['general']);
	});
});

it('refuses to move a link or a remote user, with ext:remote off', async () => {
	await withStore('merge-link', ROOMY, (store, clock, state) => {
		register(store, clock, 'link_1');
		register(store, clock, 'fay_1');
		// A link made while federation was on: the server alone writes `_meta` `remote_links`.
		state.storage.sql.exec('INSERT INTO _meta (key, value) VALUES (?, ?)', 'remote_links', JSON.stringify({ link_1: { server: 'peer.example' } }));
		const move = (from: string, to: string, into: 'new' | 'existing') => () => store.accounts.move({ moves: [{ from, to, into }], now: clock.value });
		expect(errorCode(move('fay_1', 'link_1', 'existing'))).toBe('denied');
		expect(errorCode(move('link_1', 'fay_1', 'existing'))).toBe('denied');
		expect(errorCode(move('link_1', 'link_2', 'new'))).toBe('denied');
		expect(errorCode(move('fay_1', 'fay@peer.example', 'new'))).toBe('denied');
		expect(store.accounts.exists('fay_1') && store.accounts.exists('link_1')).toBe(true);
	});
});

it('renames an owner\'s bot with its owner, and merges it into the other owner\'s bot', async () => {
	await withStore('merge-bots', ROOMY, (store, clock) => {
		for (const id of ['eve_1', 'fay_1', 'gus_1']) register(store, clock, id);
		for (const id of ['eve_1', 'fay_1']) store.accounts.registerBot({ ownerId: id, botId: `bot_${id}`, name: `Bot of ${id}`, now: clock.value, ipKey: `ip-${id}` });
		// A bot moves only to its new owner's bot ID.
		expect(errorCode(() => store.accounts.move({ moves: [{ from: 'bot_eve_1', to: 'eve_bot_2', into: 'new' }], now: clock.value }))).toBe('denied');
		const renamed = store.accounts.move({ moves: [{ from: 'bot_eve_1', to: 'bot_eve_2', into: 'new' }, { from: 'eve_1', to: 'eve_2', into: 'new' }], now: clock.value });
		expect(renamed.map((result) => result.merged)).toEqual([false, false]);
		expect(store.accounts.exists('bot_eve_2')).toBe(true);
		expect(store.accounts.exists('eve_2')).toBe(true);
		// Into an owner who has a bot: merged; into one who has none: moved.
		const merged = store.accounts.move({ moves: [{ from: 'bot_eve_2', to: 'bot_fay_1', into: 'either' }, { from: 'eve_2', to: 'fay_1', into: 'existing' }], now: clock.value });
		expect(merged.map((result) => result.merged)).toEqual([true, true]);
		expect(store.accounts.exists('bot_eve_2')).toBe(false);
		const moved = store.accounts.move({ moves: [{ from: 'bot_fay_1', to: 'bot_gus_1', into: 'either' }, { from: 'fay_1', to: 'gus_1', into: 'existing' }], now: clock.value });
		expect(moved.map((result) => result.merged)).toEqual([false, true]);
		expect(store.accounts.get('bot_gus_1')?.roles).toContain('bot');
	});
});

it('merges within its reservation with the most membership rows two users can have', async () => {
	await withStore('merge-cost', {}, (store, clock, state) => {
		register(store, clock, 'big_1');
		register(store, clock, 'big_2');
		// Rooms the store has no row for (removed, awaiting purge) count toward neither cap.
		for (let n = 0; n < 2 * CALIBRATED_THREAD_LIMIT; n++) {
			state.storage.sql.exec('INSERT INTO memberships (room_id, user_id) VALUES (?, ?)', `room_${n}`, 'big_1');
			state.storage.sql.exec('INSERT INTO memberships (room_id, user_id) VALUES (?, ?)', `room_${n + CALIBRATED_THREAD_LIMIT}`, 'big_2');
		}
		expect(store.accounts.move({ moves: [{ from: 'big_1', to: 'big_2', into: 'existing' }], now: clock.value })[0].merged).toBe(true);
		expect(store.ops.accountingStatus().unsafe).toBe(false);
	});
});

it('keeps the later reaction set when the record of it is no longer in the hot log', async () => {
	await withStore('merge-reaction-below', ROOMY, (store, clock, state) => {
		const sql = state.storage.sql;
		register(store, clock, 'hal_1');
		register(store, clock, 'ivy_1');
		const messageId = String(act(store, clock, 'hal_1', 'post', 'message', { room_id: 'general', body: { text: 'hi' } }).result.message_id);
		act(store, clock, 'hal_1', 'react-1', 'reactions', { message_id: messageId, emojis: ['🎉'] });
		act(store, clock, 'ivy_1', 'react-2', 'reactions', { message_id: messageId, emojis: ['👀'] });
		// Both records have gone below the hot log; the sets stay in reaction_state.
		sql.exec("DELETE FROM records WHERE kind = 'reactions'");
		store.accounts.move({ moves: [{ from: 'hal_1', to: 'ivy_1', into: 'existing' }], now: clock.value });
		expect(stateOf(sql).reactions[messageId]).toEqual({ ivy_1: ['👀'] });
	});
});

it('lists each user_id change since a position with the account it stands for now, past at most a few later changes', async () => {
	await withStore('renamed-since', ROOMY, (store, clock, state) => {
		register(store, clock, 'gus_1');
		register(store, clock, 'hal_1');
		const head = () => Number(sqliteOf(store).logBounds().latest_log_id);
		act(store, clock, 'gus_1', 'r1', 'message', { room_id: 'general', body: { format: 'plain', text: 'hi' } });
		const before = head();
		store.accounts.move({ moves: [{ from: 'gus_1', to: 'hal_1', into: 'existing' }], now: clock.value });
		store.accounts.move({ moves: [{ from: 'hal_1', to: 'ian_1', into: 'new' }], now: clock.value });
		expect(store.accounts.renamedSince(before, 10)).toEqual([{ from: 'hal_1', to: 'ian_1' }, { from: 'gus_1', to: 'ian_1' }]);
		expect(store.accounts.renamedSince(head() + 1, 10)).toEqual([]);
		expect(store.accounts.renamedSince(before, 1)).toEqual([{ from: 'hal_1', to: 'ian_1' }]);
		// A chain longer than it follows is left out rather than told as a removal.
		const sql = state.storage.sql;
		for (let n = 0; n < 10; n++) sql.exec('INSERT INTO _meta (key, value) VALUES (?, ?)', `renamed:long_${n}`, `long_${n + 1}`);
		sql.exec('INSERT INTO _meta (key, value) VALUES (?, ?)', `renamed_at:${String(before).padStart(16, '0')}:start_1`, 'long_0');
		expect(store.accounts.renamedSince(before, 10).map((change) => change.from)).not.toContain('start_1');
		// Removed by /purge after the change and made anew (a bot can be), the account is not the one the records went to.
		sql.exec('INSERT INTO _meta (key, value) VALUES (?, ?)', 'removed:ian_1', String(head() + 1));
		expect(store.accounts.renamedSince(before, 10)).toEqual([{ from: 'hal_1', to: null }, { from: 'gus_1', to: null }]);
		// Removed at the position of the first change (nothing logged between) is after it; the second came later.
		sql.exec("UPDATE _meta SET value = ? WHERE key = 'removed:ian_1'", String(before));
		expect(store.accounts.renamedSince(before, 10)).toEqual([{ from: 'hal_1', to: 'ian_1' }, { from: 'gus_1', to: null }]);
		// Removed before the change, it was made anew first, and the change went to that account.
		sql.exec("UPDATE _meta SET value = ? WHERE key = 'removed:ian_1'", String(before - 1));
		expect(store.accounts.renamedSince(before, 10)).toEqual([{ from: 'hal_1', to: 'ian_1' }, { from: 'gus_1', to: 'ian_1' }]);
		// A `purged:` marker raised past the change, as logging what a retired id left again raises it, is no removal.
		sql.exec('INSERT INTO _meta (key, value) VALUES (?, ?)', 'purged:ian_1', String(head() + 1));
		expect(store.accounts.renamedSince(before, 10)).toEqual([{ from: 'hal_1', to: 'ian_1' }, { from: 'gus_1', to: 'ian_1' }]);
	});
});

it('republishes the current messages and reaction sets a move took, as the account they went to, at later log IDs', async () => {
	await withStore('republish', ROOMY, (store, clock, state) => {
		const sql = state.storage.sql;
		register(store, clock, 'ada_1');
		register(store, clock, 'bea_1');
		const post = (userId: string, text: string) => String(act(store, clock, userId, `post-${text}`, 'message', { room_id: 'general', body: { text } }).result.message_id);
		const old = post('ada_1', 'old');
		const kept = post('ada_1', 'kept');
		const gone = post('ada_1', 'gone');
		const beas = post('bea_1', 'beas');
		act(store, clock, 'ada_1', 'react-1', 'reactions', { message_id: beas, emojis: ['👍'] });
		act(store, clock, 'ada_1', 'react-2', 'reactions', { message_id: kept, emojis: ['🎉'] });
		act(store, clock, 'bea_1', 'react-3', 'reactions', { message_id: kept, emojis: ['👀'] });
		act(store, clock, 'ada_1', 'delete', 'message', { room_id: 'general', message_id: gone, deleted: true });
		// `old` has gone below the hot log, to the tiers below.
		sql.exec('DELETE FROM records WHERE log_id < ?', Number(kept));
		sql.exec('UPDATE log_state SET history_floor = ? WHERE id = 1', Number(kept));
		const reopened = openStore(state, ROOMY, clock.clock);
		reopened.lifecycle.initialize();
		const before = Number(sqliteOf(reopened).logBounds().latest_log_id);

		const [moved] = reopened.accounts.move({ moves: [{ from: 'ada_1', to: 'bea_1', into: 'existing' }], now: clock.value });
		// `kept`, not `gone` (deleted) nor `old` (below the hot log); ada's sets on `beas` and `kept`.
		expect(moved.republished).toEqual({ messages: 1, reactions: 2, left: { messages: 1, reactions: 0 } });
		const [message, ...reactions] = moved.broadcasts;
		expect(message).toMatchObject({
			method: 'message', rooms: ['general'],
			params: { message_id: kept, prev_log_id: kept, from: { user_id: 'bea_1', name: 'Name of ada_1' }, body: { text: 'kept' } },
		});
		expect(Number(message.params.log_id)).toBeGreaterThan(before);
		expect(Number(sql.exec<{ latest_log_id: number }>('SELECT latest_log_id FROM message_state WHERE message_id = ?', kept).one().latest_log_id)).toBe(Number(message.params.log_id));
		// Each clears ada's set and gives bea's as it is now: ada's on `beas` (bea had none), bea's own on `kept` (hers was later).
		expect(reactions.map((record) => record.params)).toEqual([
			{
				log_id: expect.any(String), message_id: beas, room_id: 'general',
				reactions: [{ from: { user_id: 'ada_1', name: 'Name of ada_1' }, emojis: [] }, { from: { user_id: 'bea_1', name: 'Name of ada_1' }, emojis: ['👍'] }],
			},
			{
				log_id: expect.any(String), message_id: kept, room_id: 'general',
				reactions: [{ from: { user_id: 'ada_1', name: 'Name of ada_1' }, emojis: [] }, { from: { user_id: 'bea_1', name: 'Name of bea_1' }, emojis: ['👀'] }],
			},
		]);
		const logIds = moved.broadcasts.map((record) => BigInt(record.params.log_id as string));
		expect(logIds).toEqual([...logIds].sort((a, b) => (a < b ? -1 : 1)));
		// The sets' latest records are the new ones, so retention follows them; and the log still replays to the sets
		// (not to the members: their records went below with `old`).
		expect(sql.exec<{ log_id: number }>("SELECT log_id FROM reaction_state WHERE user_id = 'bea_1' ORDER BY log_id").toArray().map((row) => String(row.log_id)))
			.toEqual(reactions.map((record) => record.params.log_id).sort());
		expect(replayOf(sql).reactions).toEqual(stateOf(sql).reactions);
		// The head moved past them, so a client resuming from before gets them.
		expect(Number(sqliteOf(reopened).logBounds().latest_log_id)).toBe(Number(logIds.at(-1)));
		expect(reopened.ops.accountingGuard().overruns).toBe(0);
	});
});

it('republishes a set of the account merged into that a later clear of the merged account removed, as cleared', async () => {
	await withStore('republish-cleared', ROOMY, (store, clock, state) => {
		const sql = state.storage.sql;
		register(store, clock, 'eli_1');
		register(store, clock, 'fin_1');
		const message = String(act(store, clock, 'fin_1', 'post', 'message', { room_id: 'general', body: { text: 'hi' } }).result.message_id);
		act(store, clock, 'fin_1', 'react-1', 'reactions', { message_id: message, emojis: ['👍'] });
		act(store, clock, 'eli_1', 'react-2', 'reactions', { message_id: message, emojis: ['🎉'] });
		act(store, clock, 'eli_1', 'react-3', 'reactions', { message_id: message, emojis: [] });
		const [moved] = store.accounts.move({ moves: [{ from: 'eli_1', to: 'fin_1', into: 'existing' }], now: clock.value });
		// Eli's clear came last, so fin's set goes (the log replays so), and clients that hold it are told.
		expect(stateOf(sql).reactions[message]).toBeUndefined();
		expect(replayOf(sql).reactions).toEqual(stateOf(sql).reactions);
		expect(moved.republished).toEqual({ messages: 0, reactions: 1, left: { messages: 0, reactions: 0 } });
		expect(moved.broadcasts.map((record) => record.params.reactions)).toEqual([
			[{ from: { user_id: 'eli_1', name: 'Name of eli_1' }, emojis: [] }, { from: { user_id: 'fin_1', name: 'Name of fin_1' }, emojis: [] }],
		]);
		expect(store.ops.accountingGuard().overruns).toBe(0);
	});
});

it('republishes at most REPUBLISH_LIMIT records a move, the newest messages first, and counts what it left', async () => {
	await withStore('republish-limit', ROOMY, (store, clock, state) => {
		const sql = state.storage.sql;
		register(store, clock, 'cal_1');
		register(store, clock, 'dee_1');
		const target = String(act(store, clock, 'dee_1', 'post', 'message', { room_id: 'general', body: { text: 'dee' } }).result.message_id);
		act(store, clock, 'cal_1', 'react', 'reactions', { message_id: target, emojis: ['👍'] });
		// Ten times as many messages of cal's as a move republishes, written straight into the log, older than what is there.
		const total = 10 * REPUBLISH_LIMIT;
		const base = Number(target) - 10 * total;
		for (let n = 0; n < total; n++) {
			const id = base + n;
			sql.exec("INSERT INTO records (room_id, log_id, commit_ms, kind, record_json) VALUES ('general', ?, ?, 'message', ?)", id, id,
				JSON.stringify({ log_id: String(id), message_id: String(id), room_id: 'general', from: { user_id: 'cal_1', name: 'Cal' }, body: { format: 'plain', text: `n${n}` } }));
			sql.exec("INSERT INTO message_state (message_id, room_id, latest_log_id, author_id) VALUES (?, 'general', ?, 'cal_1')", String(id), id);
		}
		const [moved] = store.accounts.move({ moves: [{ from: 'cal_1', to: 'dee_1', into: 'existing' }], now: clock.value });
		// The newest REPUBLISH_LIMIT messages, logged oldest first, and no room for the reaction set.
		expect(moved.republished).toEqual({ messages: REPUBLISH_LIMIT, reactions: 0, left: { messages: total - REPUBLISH_LIMIT, reactions: 1 } });
		expect(moved.broadcasts).toHaveLength(REPUBLISH_LIMIT);
		expect(moved.broadcasts[0].params.message_id).toBe(String(base + total - REPUBLISH_LIMIT));
		expect(moved.broadcasts.at(-1)!.params.message_id).toBe(String(base + total - 1));
		// Within its reservation: nothing overran.
		expect(store.ops.accountingGuard().overruns).toBe(0);
	});
});
