import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { MUTE_FOREVER } from '../src/domain';
import { RETIRED_SWEEP_BATCH, type Store, openStore } from '../src/store';
import { DORMANT_SCAN_FACTOR } from '../src/store/limits';
import { sqliteOf } from "../src/store/open";

const day = 86_400_000;

/** A store with `config`, over its own object, on a fixed clock. */
async function withStore<T>(name: string, config: Record<string, number>, fn: (store: Store, sql: SqlStorage, clock: { now: number }, wake: () => Store) => T): Promise<T> {
	return runInDurableObject(env.DEMO.getByName(name), (_instance, state) => {
		const clock = { now: Date.now() };
		// The store as a wake opens it again, reading what it keeps in memory anew.
		const wake = () => {
			const woken = openStore(state, config, { now: () => clock.now });
			woken.lifecycle.initialize();
			return woken;
		};
		const store = wake();
		return fn(store, state.storage.sql, clock, wake);
	});
}

function seed(sql: SqlStorage, now: number) {
	return (id: string, active: { created: number; seen?: number; updated?: number; passkeyUsed?: number; roles?: string; passkey?: boolean }) => {
		const updated = active.updated ?? active.created;
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES (?, ?, ?, 'registered', ?, ?, ?, ?)",
			id, `h-${id}`, id, now - active.created, now - updated, active.roles ?? '[]', active.seen === undefined ? 0 : now - active.seen);
		if (active.passkey !== false) {
			sql.exec("INSERT INTO credentials (credential_id, user_id, public_key_json, sign_count, transports_json, created_ms, updated_ms) VALUES (?, ?, '{}', 0, '[]', ?, ?)",
				`c-${id}`, id, now - active.created, now - (active.passkeyUsed ?? active.created));
		}
		sql.exec("INSERT OR IGNORE INTO memberships (room_id, user_id) VALUES ('general', ?)", id);
		sql.exec("UPDATE rooms SET member_count = member_count + 1 WHERE room_id = 'general'");
		sql.exec("UPDATE _meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'identity_count'");
	};
}

/** The members `room_list` lists in `general`, leaving dormant ones out, and its count where it leaves some out. */
function listed(store: Store, now: number, limit = 100): { members: string[]; count?: number } {
	const counts = new Map<string, number>();
	const members = (store.rooms.members(['general'], limit, now, counts, false, true).get('general') ?? []).map((member) => member.user_id);
	return { members, ...(counts.has('general') ? { count: counts.get('general') } : {}) };
}

it('leaves dormant accounts out of member listings, keeping every account and what is theirs', async () => {
	await withStore('dormant-listing', { dormantAccountMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		// Inactive past the cutoff: dormant, however they used their first days, a status or mute included.
		user('idle', { created: 90 * day, seen: 40 * day });
		user('muted', { created: 90 * day, seen: 60 * day });
		sql.exec("INSERT INTO user_status (user_id, status, mute_until_ms) VALUES ('muted', 'dnd', ?)", now - 50 * day);
		user('invited', { created: 60 * day, passkey: false });
		// Their bot's activity is not their own.
		user('botter', { created: 60 * day, seen: 50 * day });
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_botter', '', 'bot', 'registered', ?, ?, '[\"bot\"]', 0)", now - 50 * day, now - day);
		sql.exec("INSERT INTO memberships (room_id, user_id) VALUES ('general', 'bot_botter')");
		sql.exec("UPDATE rooms SET member_count = member_count + 1 WHERE room_id = 'general'");
		// Active, by a departure, a sign-in or a creation: listed.
		user('seen', { created: 60 * day, seen: 2 * day });
		user('resumed', { created: 60 * day, updated: day });
		user('new', { created: 2 * day });
		// Inactive but never dormant: a role.
		user('moderator', { created: 90 * day, seen: 80 * day, roles: '["mod"]' });
		expect(listed(store, now)).toEqual({ members: ['bot_botter', 'moderator', 'new', 'resumed', 'seen'], count: 9 });
		// Nothing is removed: the accounts, their passkeys, memberships and status stay.
		expect(sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM identities').one().count).toBe(9);
		expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM credentials WHERE user_id = 'idle'").one().count).toBe(1);
		expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM memberships WHERE room_id = 'general'").one().count).toBe(9);
		expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM user_status WHERE user_id = 'muted'").one().count).toBe(1);
		// A sign-in wakes a dormant account at once.
		store.accounts.noteActive('idle', now);
		expect(listed(store, now).members).toContain('idle');
		// The push candidates, read without skipDormant, still hold the dormant.
		expect((store.rooms.members(['general'], 100, now).get('general') ?? []).map((member) => member.user_id)).toContain('muted');
	});
});

it('lists every member with dormancy off', async () => {
	await withStore('dormant-off', {}, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		user('idle', { created: 900 * day, seen: 800 * day });
		user('new', { created: day });
		expect(listed(store, now)).toEqual({ members: ['idle', 'new'] });
	});
});

it('reads at most DORMANT_SCAN_FACTOR memberships a listed member, counting the room where it lists fewer', async () => {
	await withStore('dormant-scan', { dormantAccountMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		// 3 listed a room: the first 12 memberships, in user_id order, are read.
		for (let index = 0; index < 20; index++) user(`a-${String(index).padStart(2, '0')}`, { created: 90 * day, seen: 60 * day });
		user('a-05x', { created: day });
		user('z-late', { created: day });
		expect(DORMANT_SCAN_FACTOR).toBe(4);
		expect(listed(store, now, 3)).toEqual({ members: ['a-05x'], count: 22 });
		// Room for all: both are found.
		expect(listed(store, now, 10)).toEqual({ members: ['a-05x', 'z-late'], count: 22 });
	});
});

it('frees a retired user id once history has expired past its marker, in two steps, a marker without one starting at the log head', async () => {
	await withStore('retired-ids', { historyHotRecords: 0, retentionMs: 7 * day, cleanupIntervalMs: 3_600_000 }, (first, sql, clock, wake) => {
		let store = first;
		const post = (text: string) => store.messages.mutate({
			userId: 'poster', ipKey: 'poster-ip', requestId: text, method: 'message', now: clock.now,
			params: { room_id: 'general', body: { format: 'plain', text } }, identity: { user_id: 'poster', name: 'Poster' },
		});
		const markers = () => Object.fromEntries(sql.exec<{ key: string; value: string }>("SELECT key, value FROM _meta WHERE key LIKE 'purged:%' OR key LIKE 'renamed:%'").toArray().map((row) => [row.key, row.value]));
		post('first');
		const retiredAt = sqliteOf(store).logBounds().latest_log_id;
		sql.exec("INSERT INTO _meta (key, value) VALUES ('purged:fresh', ?), ('purged:stale', '1000'), ('purged:legacy', '1'), ('renamed:kept', '1')", retiredAt);
		// Changes of user_id by position, for resuming clients: freed as the floor passes them.
		const changes = () => sql.exec<{ key: string }>("SELECT key FROM _meta WHERE key LIKE 'renamed_at:%' ORDER BY key").toArray().map((row) => row.key);
		const at = (position: string | number, userId: string) => `renamed_at:${String(position).padStart(16, '0')}:${userId}`;
		sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'new1'), (?, 'new2')", at(1000, 'old1'), at(retiredAt, 'old2'));
		// As a move records the newest, which a wake reads.
		sql.exec("INSERT INTO _meta (key, value) VALUES ('renamed_newest', ?)", retiredAt);
		store = wake();
		// History has not moved: nothing is due. The marker without a position
		// starts at the log head.
		expect(store.accounts.dueRetiredIds(clock.now)).toEqual([]);
		expect(markers()['purged:legacy']).toBe(retiredAt);

		// The first post expires: the floor passes the old marker, not the one retired at it.
		clock.now += 8 * day;
		post('second');
		store.lifecycle.runCleanup(clock.now);
		// The due ids, still retired until the caller has revoked their tokens and frees them.
		expect(store.accounts.dueRetiredIds(clock.now)).toEqual(['stale']);
		expect(changes()).toEqual([at(retiredAt, 'old2')]);
		expect(store.accounts.idTaken('stale')).toBe(true);
		expect(markers()).toEqual({ 'purged:fresh': retiredAt, 'purged:stale': '1000', 'purged:legacy': retiredAt, 'renamed:kept': '1' });
		store.accounts.freeRetiredIds(['stale'], clock.now);
		expect(store.accounts.idTaken('stale')).toBe(false);

		// Once the whole log has expired, nothing names any of them.
		clock.now += 8 * day;
		store.lifecycle.runCleanup(clock.now);
		const due = store.accounts.dueRetiredIds(clock.now);
		expect(new Set(due)).toEqual(new Set(['fresh', 'legacy']));
		store.accounts.freeRetiredIds(due, clock.now);
		expect(markers()).toEqual({ 'renamed:kept': '1' });
		expect(changes()).toEqual([]);
		// None kept: the newest is cleared, and the next run reads none.
		expect(sql.exec("SELECT count(*) AS n FROM _meta WHERE key = 'renamed_newest'").one().n).toBe(0);
	});
});

it('frees a retired user id only once the user_id changes before its marker are freed, over runs', async () => {
	await withStore('retired-ids-batch', { historyHotRecords: 0, retentionMs: 7 * day, cleanupIntervalMs: 3_600_000 }, (first, sql, clock, wake) => {
		let store = first;
		const post = (text: string) => store.messages.mutate({
			userId: 'poster', ipKey: 'poster-ip', requestId: text, method: 'message', now: clock.now,
			params: { room_id: 'general', body: { format: 'plain', text } }, identity: { user_id: 'poster', name: 'Poster' },
		});
		const at = (position: number, userId: string) => `renamed_at:${String(position).padStart(16, '0')}:${userId}`;
		post('first');
		// More changes than one run frees, the last after the retired id's marker: it waits until they are freed.
		sql.exec("INSERT INTO _meta (key, value) VALUES ('purged:stale', '1000')");
		for (let n = 0; n < RETIRED_SWEEP_BATCH; n++) sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'new')", at(10 + n, `old${n}`));
		sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'new'), ('renamed_newest', '2000')", at(2000, 'later'));
		store = wake();
		clock.now += 8 * day;
		post('second');
		store.lifecycle.runCleanup(clock.now);
		expect(store.accounts.dueRetiredIds(clock.now)).toEqual([]);
		// A full batch of changes: more are due, for the next run rather than tomorrow's.
		expect(store.accounts.moreChangesDue()).toBe(true);
		expect(store.accounts.dueRetiredIds(clock.now)).toEqual(['stale']);
		expect(store.accounts.moreChangesDue()).toBe(false);
		expect(sql.exec("SELECT count(*) AS n FROM _meta WHERE key LIKE 'renamed_at:%'").one().n).toBe(0);
	});
});

it('clears mutes that ran out, keeping a chosen status and mutes still running', async () => {
	await withStore('expired-mutes', {}, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("INSERT INTO user_status (user_id, status, mute_until_ms) VALUES ('a', 'online', ?), ('b', 'dnd', ?), ('c', 'online', ?), ('d', 'online', ?)", now - 1, now - 1, now + day, MUTE_FOREVER);
		sql.exec("INSERT INTO room_mutes (user_id, room_id, mute_until_ms) VALUES ('a', 'general', ?), ('b', 'general', ?)", now - 1, MUTE_FOREVER);
		// a's and b's mutes cleared, a's row then empty and deleted, a's room mute deleted.
		expect(store.accounts.clearExpiredMutes(now)).toBe(4);
		expect(sql.exec("SELECT user_id, status, mute_until_ms FROM user_status ORDER BY user_id").toArray()).toEqual([
			{ user_id: 'b', status: 'dnd', mute_until_ms: null },
			{ user_id: 'c', status: 'online', mute_until_ms: now + day },
			{ user_id: 'd', status: 'online', mute_until_ms: MUTE_FOREVER },
		]);
		expect(sql.exec("SELECT user_id FROM room_mutes").toArray()).toEqual([{ user_id: 'b' }]);
	});
});

it('records a sign-in as activity at most once a day, and never revives a signed-out bot', async () => {
	await withStore('note-active', {}, (store, sql, clock) => {
		const now = clock.now;
		seed(sql, now)('person', { created: 10 * day, updated: 3 * day });
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_person', '', 'bot', 'registered', ?, 0, '[\"bot\"]', 0)", now - day);
		const updated = (id: string) => sql.exec<{ updated_ms: number }>('SELECT updated_ms FROM identities WHERE user_id = ?', id).one().updated_ms;
		store.accounts.noteActive('person', now);
		expect(updated('person')).toBe(now);
		store.accounts.noteActive('person', now + 60_000);
		expect(updated('person')).toBe(now);
		store.accounts.noteActive('bot_person', now);
		expect(updated('bot_person')).toBe(0);
	});
});

it('revokes every token of a retired id, and of its bot, before freeing it', async () => {
	await runInDurableObject(env.DEMO.getByName('retired-tokens'), async (instance, state) => {
		const runtime = instance as unknown as { upkeepAccounts(now: number): Promise<void>; store: Store; upkeepDay: string };
		const now = Date.now();
		// Retired at a log position history has expired past, by more than the margin.
		state.storage.sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('purged:gone', '1000')");
		state.storage.sql.exec("UPDATE log_state SET history_floor = 3700000 WHERE id = 1");
		(sqliteOf(runtime.store) as unknown as { logCache: unknown }).logCache = null;
		await state.storage.put('invite:gone', { v: 1, tokenKey: 'invite-token:abc' });
		await state.storage.put('invite-token:abc', { v: 1, userId: 'gone' });
		await state.storage.put('bot:bot_gone', { v: 1, tokenKey: 'bot-token:def' });
		await state.storage.put('bot-token:def', { v: 1, userId: 'bot_gone' });
		runtime.upkeepDay = '';
		await runtime.upkeepAccounts(now);
		for (const key of ['invite:gone', 'invite-token:abc', 'bot:bot_gone', 'bot-token:def']) expect(await state.storage.get(key)).toBeUndefined();
		expect(runtime.store.accounts.idTaken('gone')).toBe(false);
	});
});

it('marks removed what /purge removes, an id an earlier idle prune retired once purged, and frees the mark with the id', async () => {
	await withStore('removed-marks', {}, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('identity_count', '0')");
		const user = seed(sql, now);
		user('idler', { created: 90 * day, seen: 80 * day });
		user('purgee', { created: 2 * day });
		const head = () => Number(sqliteOf(store).logBounds().latest_log_id);
		// An earlier version's idle prune retired an id at the log head, keeping what it left: no removal.
		for (const table of ['memberships', 'credentials', 'identities']) sql.exec(`DELETE FROM ${table} WHERE user_id = 'idler'`);
		sql.exec("INSERT INTO _meta (key, value) VALUES ('purged:idler', ?)", sqliteOf(store).logBounds().latest_log_id);
		expect(store.accounts.purged('idler')).toBe(true);
		expect(store.accounts.removed('idler')).toBe(false);
		expect(store.accounts.removedSince(0, 10)).toEqual([]);
		// /purge removes for good: an account, and an id the idle prune retired; not an id no one had.
		store.accounts.purge({ userIds: ['purgee', 'bot_purgee', 'idler', 'nobody'], now });
		expect(store.accounts.removed('purgee')).toBe(true);
		expect(store.accounts.removed('idler')).toBe(true);
		expect(store.accounts.removed('bot_purgee')).toBe(false);
		expect(store.accounts.removed('nobody')).toBe(false);
		// Told again to a client at or before the position it happened at, not after.
		expect(new Set(store.accounts.removedSince(head(), 10))).toEqual(new Set(['purgee', 'idler']));
		expect(store.accounts.removedSince(head() + 1, 10)).toEqual([]);
		expect(store.accounts.removedSince(0, 1)).toHaveLength(1);
		// Freed with the retired id.
		store.accounts.freeRetiredIds(['purgee', 'idler'], now);
		expect(store.accounts.removed('purgee')).toBe(false);
		expect(store.accounts.removedSince(0, 10)).toEqual([]);
	});
});

it('keeps every removal by position for a resume, newest first, leaving out ids taken again and stale positions', async () => {
	await withStore('removed-at', {}, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('identity_count', '0')");
		const user = seed(sql, now);
		// Each from a poster of its own, so no posting limit is reached.
		const post = (text: string) => store.messages.mutate({
			userId: `poster ${text}`, ipKey: `ip ${text}`, requestId: text, method: 'message', now,
			params: { room_id: 'general', body: { format: 'plain', text } }, identity: { user_id: `poster ${text}`, name: 'Poster' },
		});
		const ids = Array.from({ length: 40 }, (_, i) => `gone_${String(i).padStart(2, '0')}`);
		const at: number[] = [];
		for (const id of ids) {
			user(id, { created: day });
			post(`before ${id}`);
			store.accounts.purge({ userIds: [id], now });
			at.push(Number(sqliteOf(store).logBounds().latest_log_id));
		}
		const keys = () => sql.exec<{ key: string }>("SELECT key FROM _meta WHERE key LIKE 'removed_at:%' ORDER BY key").toArray().map((row) => row.key.split(':')[2]);
		// One for each removal, however many.
		expect(keys()).toEqual(ids);
		// From where a client stood, newest first; at most the limit, the newest.
		expect(store.accounts.removedSince(at[30], 256)).toEqual(ids.slice(30).reverse());
		expect(store.accounts.removedSince(at[39] + 1, 256)).toEqual([]);
		expect(store.accounts.removedSince(0, 3)).toEqual(ids.slice(37).reverse());
		// An id with an identity again (a bot made anew) is not told as removed.
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES (?, '', 'bot', 'registered', ?, ?, '[\"bot\"]', 0)", ids[39], now, now);
		expect(store.accounts.removedSince(at[38], 256)).toEqual([ids[38]]);
		// A removal its purged: marker was raised past since (the idle prune of a bot made anew, keeping
		// what it posted) is not one any more: not told, nor taken for one by /purge.
		sql.exec("UPDATE _meta SET value = ? WHERE key = ?", String(at[38] + 1), `purged:${ids[38]}`);
		expect(store.accounts.removed(ids[38])).toBe(false);
		expect(store.accounts.removedSince(at[37], 256)).toEqual([ids[37]]);
		// Removed again, it is at its new position only.
		post('again');
		store.accounts.purge({ userIds: [ids[39]], now });
		const again = Number(sqliteOf(store).logBounds().latest_log_id);
		expect(keys().filter((id) => id === ids[39])).toHaveLength(1);
		expect(store.accounts.removedSince(again, 256)).toEqual([ids[39]]);
		// Freed with its id: both keys go.
		store.accounts.freeRetiredIds([ids[39], ids[0]], now);
		expect(keys()).toEqual(ids.slice(1, 39));
		expect(store.accounts.removed(ids[39])).toBe(false);
		expect(store.accounts.removedSince(0, 256)).toEqual(ids.slice(1, 38).reverse());
	});
});

