import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { MUTE_FOREVER } from '../src/domain';
import { RETIRED_SWEEP_BATCH, type Store, openStore } from '../src/store';
import { sqliteOf } from "../src/store/open";

const day = 86_400_000;

/**
 * A store with `config`, over its own object, on a fixed clock. Activity
 * has been recorded long enough for the idle prune to act, unless `fresh`.
 */
async function withStore<T>(name: string, config: Record<string, number>, fn: (store: Store, sql: SqlStorage, clock: { now: number }, wake: () => Store) => T, fresh = false): Promise<T> {
	return runInDurableObject(env.DEMO.getByName(name), (_instance, state) => {
		const clock = { now: Date.now() };
		// The store as a wake opens it again, reading what it keeps in memory anew.
		const wake = () => {
			const woken = openStore(state, config, { now: () => clock.now });
			woken.lifecycle.initialize();
			return woken;
		};
		const store = wake();
		if (!fresh) state.storage.sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('idle_activity_since', ?)", String(clock.now - 365 * day));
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

it('removes accounts idle past the cutoff, whatever their first day, with their bots, and keeps every active one', async () => {
	await withStore('idle-prune', { idleAccountMs: 30 * day, keptActiveAccounts: 1 }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('identity_count', '0')");
		const user = seed(sql, now);
		// Idle: gone, however they used their first days, a status or mute included.
		user('idle', { created: 90 * day, seen: 40 * day });
		user('muted', { created: 90 * day, seen: 60 * day });
		sql.exec("INSERT INTO user_status (user_id, status, mute_until_ms) VALUES ('muted', 'dnd', ?)", now - 50 * day);
		user('invited', { created: 60 * day, passkey: false });
		user('owner', { created: 60 * day, seen: 50 * day });
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_owner', '', 'bot', 'registered', ?, 0, '[\"bot\"]', 0)", now - 50 * day);
		// Active, one way or another: kept.
		user('seen', { created: 60 * day, seen: 2 * day });
		user('passkey', { created: 60 * day, passkeyUsed: 3 * day });
		user('resumed', { created: 60 * day, updated: day });
		user('new', { created: 2 * day });
		user('botter', { created: 60 * day, seen: 50 * day });
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_botter', '', 'bot', 'registered', ?, ?, '[\"bot\"]', 0)", now - 50 * day, now - day);
		// Idle but exempt: a role, a live upload, connected now.
		user('moderator', { created: 90 * day, seen: 80 * day, roles: '["mod"]' });
		user('uploader', { created: 90 * day, seen: 80 * day });
		sql.exec("INSERT INTO uploads (upload_key, owner_id, purpose, message_id, embed_id, state, bytes, write_expires_ms, expires_ms, created_ms) VALUES ('a/x', 'uploader', 'avatar', NULL, 'e', 'done', 1, 0, ?, ?)", now + day, now);
		user('online', { created: 90 * day, seen: 80 * day });
		// The most recently active is always kept: here `new`, which is active anyway.
		const result = store.accounts.pruneIdle(now, new Set(['online']));
		expect(new Set(result.pruned)).toEqual(new Set(['idle', 'muted', 'invited', 'owner', 'bot_owner']));
		expect(result.more).toBe(false);
		const left = sql.exec<{ user_id: string }>('SELECT user_id FROM identities').toArray().map((row) => row.user_id);
		expect(new Set(left)).toEqual(new Set(['seen', 'passkey', 'resumed', 'new', 'botter', 'bot_botter', 'moderator', 'uploader', 'online']));
		expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM user_status WHERE user_id = 'muted'").one().count).toBe(0);
		// Retired until history has expired past the log head.
		expect(sql.exec<{ value: string }>("SELECT value FROM _meta WHERE key = 'purged:idle'").one().value).toBe(sqliteOf(store).logBounds().latest_log_id);
		expect(store.accounts.idlePruned(now)).toEqual({ today: 5, total: 5 });
		// Once a UTC day.
		user('later', { created: 90 * day, seen: 80 * day });
		expect(store.accounts.pruneIdle(now, new Set(['online'])).pruned).toEqual([]);
		expect(store.accounts.pruneIdle(now + day, new Set(['online'])).pruned).toEqual(['later']);
	});
});

it('removes nothing until activity has been recorded for the idle cutoff', async () => {
	await withStore('idle-grace', { idleAccountMs: 30 * day, keptActiveAccounts: 1 }, (store, sql, clock) => {
		const user = seed(sql, clock.now);
		user('active-before', { created: 300 * day, seen: 200 * day });
		user('recent', { created: day });
		// The first prune after this version starts the record: sign-ins before it left none.
		expect(store.accounts.pruneIdle(clock.now).pruned).toEqual([]);
		expect(store.accounts.pruneIdle(clock.now + 29 * day).pruned).toEqual([]);
		expect(store.accounts.pruneIdle(clock.now + 30 * day).pruned).toEqual(['active-before']);
	}, true);
});

it('keeps an owner whose bot holds a role of its own', async () => {
	await withStore('idle-bot-role', { idleAccountMs: 30 * day, keptActiveAccounts: 1 }, (store, sql, clock) => {
		const user = seed(sql, clock.now);
		user('owner', { created: 300 * day, seen: 200 * day });
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_owner', '', 'bot', 'registered', ?, 0, '[\"bot\",\"mod\"]', 0)", clock.now - 200 * day);
		user('recent', { created: day });
		expect(store.accounts.pruneIdle(clock.now).pruned).toEqual([]);
	});
});

it('always keeps the keptActiveAccounts most recently active, however idle', async () => {
	await withStore('idle-keep', { idleAccountMs: 30 * day, keptActiveAccounts: 2 }, (store, sql, clock) => {
		const user = seed(sql, clock.now);
		user('oldest', { created: 300 * day, seen: 200 * day });
		user('older', { created: 300 * day, seen: 100 * day });
		user('old', { created: 300 * day, seen: 50 * day });
		expect(store.accounts.pruneIdle(clock.now).pruned).toEqual(['oldest']);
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

it('prunes a batch past SQLite\'s 100 bound parameters, and keeps the owner of a connected bot', async () => {
	await withStore('idle-many', { idleAccountMs: 30 * day, keptActiveAccounts: 1 }, (store, sql, clock) => {
		const user = seed(sql, clock.now);
		for (let index = 0; index < 80; index++) {
			user(`many-${index}`, { created: 90 * day, seen: 60 * day });
			sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES (?, '', 'bot', 'registered', ?, 0, '[\"bot\"]', 0)", `bot_many-${index}`, clock.now - 60 * day);
		}
		user('recent', { created: day });
		const result = store.accounts.pruneIdle(clock.now, new Set(['bot_many-0']));
		// 79 owners and their bots; many-0's bot is connected, so many-0 stays.
		expect(result.pruned).toHaveLength(158);
		expect(result.pruned).not.toContain('many-0');
		expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM identities WHERE user_id LIKE '%many-%'").one().count).toBe(2);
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
		const runtime = instance as unknown as { pruneIdle(now: number): Promise<void>; store: Store; upkeepDay: string };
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
		await runtime.pruneIdle(now);
		for (const key of ['invite:gone', 'invite-token:abc', 'bot:bot_gone', 'bot-token:def']) expect(await state.storage.get(key)).toBeUndefined();
		expect(runtime.store.accounts.idTaken('gone')).toBe(false);
	});
});

it('marks removed what /purge removes, an idle-pruned id once purged, and frees the mark with the id', async () => {
	await withStore('removed-marks', { idleAccountMs: 30 * day, keptActiveAccounts: 0 }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('identity_count', '0')");
		const user = seed(sql, now);
		user('idler', { created: 90 * day, seen: 80 * day });
		user('purgee', { created: 2 * day });
		const head = () => Number(sqliteOf(store).logBounds().latest_log_id);
		// The idle prune retires an id, keeping what it left: no removal.
		expect(store.accounts.pruneIdle(now).pruned).toEqual(['idler']);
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

it("leaves another bot a pruned owner made (/invite-bot <bot_user_id>) running, with no owner", async () => {
	await withStore('idle-prune-owned-bot', { idleAccountMs: 30 * day, keptActiveAccounts: 1 }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		// A mod no longer, idle, and the named bot they made, active.
		user('former_mod', { created: 90 * day, seen: 80 * day });
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_helper', '', 'Helper bot', 'bot', ?, ?, '[\"bot\"]', 0)", now - 80 * day, now - day);
		sql.exec("INSERT INTO bot_owners (bot_id, owner_id) VALUES ('bot_helper', 'former_mod')");
		user('recent', { created: day });
		expect(store.accounts.pruneIdle(now).pruned).toEqual(['former_mod']);
		expect(store.accounts.botOwner('bot_helper')).toBe('');
		expect(store.accounts.botOwner('bot_former_mod')).toBeUndefined();
	});
});
