import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { MUTE_FOREVER, PRIVATE_ROOM_PREFIX } from '../src/domain';
import { RETIRED_SWEEP_BATCH, type Store, openStore } from '../src/store';
import { sqliteOf } from "../src/store/open";
import { cleanName } from '../src/content/user';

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
		const result = fn(store, state.storage.sql, clock, wake);
		// Every reservation held what it measured: no overrun, read anew as a wake would.
		expect(wake().ops.accountingGuard(clock.now).overruns).toBe(0);
		return result;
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

const count = (sql: SqlStorage, query: string, ...bindings: unknown[]) => sql.exec<{ count: number }>(query, ...bindings).one().count;

it('marks accounts inactive past the cutoff dormant once a day, leaves them out of member listings, and keeps all that is theirs', async () => {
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
		// Inactive but never dormant: a role, or connected now.
		user('moderator', { created: 90 * day, seen: 80 * day, roles: '["mod"]' });
		user('online', { created: 90 * day, seen: 80 * day });
		// Unmarked, everyone is listed.
		expect(listed(store, now).members).toHaveLength(10);
		expect(store.accounts.markDormant(now, new Set(['online']))).toEqual({ slept: 4, woke: 0, more: false });
		expect(listed(store, now)).toEqual({ members: ['bot_botter', 'moderator', 'new', 'online', 'resumed', 'seen'], count: 10 });
		expect(count(sql, 'SELECT COUNT(*) AS count FROM identities WHERE dormant_ms = ?', now)).toBe(4);
		// Nothing is removed: the accounts, their passkeys, memberships and status stay.
		expect(count(sql, 'SELECT COUNT(*) AS count FROM identities')).toBe(10);
		expect(count(sql, "SELECT COUNT(*) AS count FROM credentials WHERE user_id = 'idle'")).toBe(1);
		expect(count(sql, "SELECT COUNT(*) AS count FROM memberships WHERE room_id = 'general'")).toBe(10);
		expect(count(sql, "SELECT COUNT(*) AS count FROM user_status WHERE user_id = 'muted'")).toBe(1);
		// Once a UTC day: marked again today, nothing is read.
		expect(store.accounts.markDormant(now, new Set(['online']))).toEqual({ slept: 0, woke: 0, more: false });
		expect(store.accounts.markDormant(now + day, new Set(['online']))).toEqual({ slept: 0, woke: 0, more: false });
		// A sign-in wakes a dormant account at once, its memberships with it.
		store.accounts.noteActive('idle', now);
		expect(listed(store, now).members).toContain('idle');
		expect(count(sql, "SELECT COUNT(*) AS count FROM memberships WHERE user_id = 'idle' AND dormant = 1")).toBe(0);
		// A role given since wakes one at the next mark.
		sql.exec("UPDATE identities SET roles_json = '[\"friend\"]' WHERE user_id = 'muted'");
		expect(store.accounts.markDormant(now + 2 * day, new Set(['online']))).toEqual({ slept: 0, woke: 1, more: false });
		expect(listed(store, now).members).toContain('muted');
		// The push candidates, read without skipDormant, still hold the dormant.
		expect((store.rooms.members(['general'], 100, now).get('general') ?? []).map((member) => member.user_id)).toContain('invited');
	});
});

it('lists the dormant members of a private room, which clients name for them, and of no other', async () => {
	await withStore('dormant-private', { dormantAccountMs: 60 * day, memberCacheMs: 60_000 }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		user('ada', { created: 90 * day, seen: 0 });
		user('bob', { created: 90 * day, seen: 70 * day });
		const roomId = `${PRIVATE_ROOM_PREFIX}1`;
		sql.exec("INSERT INTO rooms (room_id, created_log_id, record_log_id, latest_log_id, fields_json, created_ms, updated_ms, member_count) VALUES (?, 1, 1, 1, '{}', ?, ?, 2)", roomId, now, now);
		for (const id of ['ada', 'bob']) sql.exec('INSERT INTO memberships (room_id, user_id) VALUES (?, ?)', roomId, id);
		expect(store.accounts.markDormant(now)).toMatchObject({ slept: 1 });
		// Listed twice: read, then from the member cache.
		for (let pass = 0; pass < 2; pass++) {
			const counts = new Map<string, number>();
			const members = store.rooms.members([roomId, 'general'], 100, now, counts, false, true);
			expect(members.get(roomId)?.map((member) => member.user_id)).toEqual(['ada', 'bob']);
			expect(members.get('general')?.map((member) => member.user_id)).not.toContain('bob');
			expect(counts.has(roomId)).toBe(false);
			expect(counts.has('general')).toBe(true);
		}
	});
});

it('wakes an account whose wake failed at its next sign-in, and keeps it from the prune meanwhile', async () => {
	await withStore('dormant-waking', { dormantAccountMs: 30 * day, deleteDormantMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		user('sleeper', { created: 200 * day, seen: 150 * day });
		expect(store.accounts.markDormant(now - 60 * day)).toMatchObject({ slept: 1 });
		// A wake left half done: dormant_ms negative, memberships still dormant.
		// Its sign-in noted within the hour, so the activity it records is not due again.
		sql.exec("UPDATE identities SET dormant_ms = -dormant_ms, updated_ms = ? WHERE user_id = 'sleeper'", now - 3_600_000);
		expect(store.accounts.pruneDormant(now).pruned).toEqual([]);
		store.accounts.noteActive('sleeper', now);
		expect(sql.exec<{ dormant_ms: number }>("SELECT dormant_ms FROM identities WHERE user_id = 'sleeper'").one().dormant_ms).toBe(0);
		expect(listed(store, now).members).toEqual(['sleeper']);
	});
});

it('wakes the account a rename or merge moves dormant memberships to, and never prunes one active since it was marked', async () => {
	await withStore('dormant-merge', { dormantAccountMs: 30 * day, deleteDormantMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		user('old', { created: 200 * day, seen: 150 * day });
		sql.exec("INSERT INTO memberships (room_id, user_id) VALUES ('elsewhere', 'old')");
		user('current', { created: 10 * day, seen: day });
		expect(store.accounts.markDormant(now)).toMatchObject({ slept: 1 });
		store.accounts.move({ moves: [{ from: 'old', to: 'current', into: 'existing' }], now });
		expect(count(sql, "SELECT COUNT(*) AS count FROM memberships WHERE user_id = 'current' AND dormant = 1")).toBe(0);
		// Dormant long enough to prune, but renamed since: kept.
		user('renamed', { created: 200 * day, seen: 150 * day });
		sql.exec("UPDATE identities SET dormant_ms = ? WHERE user_id = 'renamed'", now - 60 * day);
		sql.exec("UPDATE identities SET updated_ms = ? WHERE user_id = 'renamed'", now - day);
		expect(store.accounts.pruneDormant(now).pruned).toEqual([]);
	});
});

it('lists every member and marks none with dormancy off', async () => {
	await withStore('dormant-off', {}, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		user('idle', { created: 900 * day, seen: 800 * day });
		user('new', { created: day });
		expect(store.accounts.markDormant(now)).toEqual({ slept: 0, woke: 0, more: false });
		expect(listed(store, now)).toEqual({ members: ['idle', 'new'] });
	});
});

it('lists the awake members of a room of mostly dormant ones, reading none of the dormant', async () => {
	await withStore('dormant-many', { dormantAccountMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		for (let index = 0; index < 2_100; index++) user(`a-${String(index).padStart(4, '0')}`, { created: 90 * day, seen: 60 * day });
		user('a-1500x', { created: day });
		user('z-late', { created: day });
		// More than one window of identities: the next run reads on from where it stopped, then starts over.
		expect(store.accounts.markDormant(now)).toMatchObject({ slept: 1_999, more: true });
		expect(store.accounts.markDormant(now)).toMatchObject({ slept: 101, more: false });
		expect(sql.exec<{ value: string }>("SELECT value FROM _meta WHERE key = 'dormant_mark_cursor'").one().value).toBe('');
		const before = sqliteOf(store).storageAccounting().reads;
		expect(listed(store, now, 3)).toEqual({ members: ['a-1500x', 'z-late'], count: 2_102 });
		// Two members, their identities and the room's count: no dormant row.
		expect(sqliteOf(store).storageAccounting().reads - before).toBeLessThan(10);
	});
});

it('lists a room\'s dormant members for /users dormant, longest dormant first, with their credentials, and counts past the limit', async () => {
	await withStore('dormant-list', { dormantAccountMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		user('early', { created: 90 * day, seen: 80 * day });
		user('late', { created: 90 * day, seen: 32 * day, passkey: false });
		user('later', { created: 90 * day, seen: 32 * day });
		user('awake', { created: 2 * day });
		sql.exec("INSERT INTO credentials (credential_id, user_id, public_key_json, sign_count, transports_json, created_ms, updated_ms) VALUES ('ext:did:plc:late', 'late', '{}', 0, '[]', ?, ?)", now - 50 * day, now - 50 * day);
		// Nothing is dormant before the first mark.
		expect(store.rooms.dormantMembers('general', 10, now)).toEqual({ members: [], total: 0 });
		expect(store.accounts.markDormant(now - 5 * day)).toMatchObject({ slept: 1 });
		expect(store.accounts.markDormant(now)).toMatchObject({ slept: 2 });
		const listed = store.rooms.dormantMembers('general', 10, now);
		expect(listed.total).toBe(3);
		expect(listed.members).toEqual([
			{ user_id: 'early', name: 'early', dormant_ms: now - 5 * day, active_ms: now - 80 * day, credential_ids: ['c-early'] },
			{ user_id: 'late', name: 'late', dormant_ms: now, active_ms: now - 32 * day, credential_ids: ['ext:did:plc:late'] },
			{ user_id: 'later', name: 'later', dormant_ms: now, active_ms: now - 32 * day, credential_ids: ['c-later'] },
		]);
		// Past the limit: the first ones, and all of them counted.
		expect(store.rooms.dormantMembers('general', 1, now)).toMatchObject({ members: [{ user_id: 'early' }], total: 3 });
		// An account waking (signed in, its memberships not yet cleared) is not listed.
		sql.exec("UPDATE identities SET dormant_ms = -dormant_ms WHERE user_id = 'early'");
		sql.exec("UPDATE memberships SET dormant = 1 WHERE user_id = 'early'");
		expect(store.rooms.dormantMembers('general', 10, now).members.map((member) => member.user_id)).toEqual(['late', 'later']);
		// A member added while dormant (its membership not marked) is listed too; the longest unseen first among those dormant as long.
		sql.exec("UPDATE identities SET dormant_ms = ABS(dormant_ms) WHERE user_id = 'early'");
		sql.exec("UPDATE memberships SET dormant = 0 WHERE user_id = 'later'");
		sql.exec("UPDATE identities SET seen_ms = ? WHERE user_id = 'later'", now - 35 * day);
		expect(store.rooms.dormantMembers('general', 10, now).members.map((member) => member.user_id)).toEqual(['early', 'later', 'late']);
		// An unknown room has none.
		expect(store.rooms.dormantMembers('nowhere', 10, now)).toEqual({ members: [], total: 0 });
	});
});

it('lists no dormant member with dormancy off', async () => {
	await withStore('dormant-list-off', {}, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		user('idle', { created: 90 * day, seen: 80 * day });
		sql.exec("UPDATE identities SET dormant_ms = ? WHERE user_id = 'idle'", now);
		sql.exec("UPDATE memberships SET dormant = 1 WHERE user_id = 'idle'");
		expect(store.rooms.dormantMembers('general', 10, now)).toEqual({ members: [], total: 0 });
	});
});

it('lists the dormant members of a big room within its reservations, walking memberships and not every identity', async () => {
	await withStore('dormant-list-big', { dormantAccountMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		for (let index = 0; index < 1_200; index++) user(`d-${String(index).padStart(4, '0')}`, { created: 90 * day, seen: 60 * day });
		for (let index = 0; index < 800; index++) user(`w-${String(index).padStart(4, '0')}`, { created: day });
		// Identities in no room of this one: never read.
		for (let index = 0; index < 3_000; index++) {
			sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, dormant_ms) VALUES (?, ?, ?, 'registered', ?, ?, ?)", `o-${index}`, `h-o-${index}`, `o-${index}`, now - 90 * day, now - 90 * day, now);
		}
		while (store.accounts.markDormant(now).more) { /* the whole pass */ }
		const before = sqliteOf(store).storageAccounting().reads;
		const listed = store.rooms.dormantMembers('general', 500, now);
		expect(listed.members).toHaveLength(500);
		expect(listed.total).toBe(1_200);
		expect(listed.members.every((member) => member.credential_ids.length === 1)).toBe(true);
		// One walk of the room's 2,000 memberships with their identities, and the 500 listed ones' credentials.
		expect(sqliteOf(store).storageAccounting().reads - before).toBeLessThan(2 * 2_000 + 500 * 5 + 20);
		// A room count lower than its memberships bounds the walk (no overrun, checked on leaving): fewer are listed, never more read.
		sql.exec("UPDATE rooms SET member_count = 100 WHERE room_id = 'general'");
		expect(store.rooms.dormantMembers('general', 500, now).total).toBeLessThanOrEqual(100);
	});
});

it('adds the dormant columns and index to an object from before them at the first mark, listing everyone until then', async () => {
	await withStore('dormant-upgrade', { dormantAccountMs: 30 * day }, (_store, sql, clock, wake) => {
		const now = clock.now;
		sql.exec('DROP INDEX memberships_awake_idx');
		sql.exec('ALTER TABLE memberships DROP COLUMN dormant');
		sql.exec('ALTER TABLE identities DROP COLUMN dormant_ms');
		sql.exec("UPDATE rooms SET member_count = 0 WHERE room_id = 'general'");
		const user = seed(sql, now);
		user('idle', { created: 90 * day, seen: 40 * day });
		user('new', { created: day });
		// Enough members that the index build outweighs the fixed cost (the
		// production overrun: 285 members, 657 rows read against 634 reserved).
		for (let index = 0; index < 300; index += 1) user(`old-${String(index).padStart(3, '0')}`, { created: 90 * day, seen: 40 * day, passkey: false });
		const store = wake();
		store.accounts.noteActive('new', now);
		expect(listed(store, now, 400).members).toHaveLength(302);
		expect(store.accounts.markDormant(now)).toEqual({ slept: 301, woke: 0, more: false });
		expect(listed(store, now)).toEqual({ members: ['new'], count: 302 });
		expect(count(sql, "SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'memberships_awake_idx'")).toBe(1);
	});
});

it('removes accounts dormant past DELETE_AFTER_DORMANT_DAYS, with their bots, and keeps the rest', async () => {
	await withStore('dormant-prune', { dormantAccountMs: 30 * day, deleteDormantMs: 60 * day }, (store, sql, clock) => {
		const now = clock.now;
		sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('identity_count', '0')");
		const user = seed(sql, now);
		const dormantFor = (id: string, days: number) => sql.exec('UPDATE identities SET dormant_ms = ? WHERE user_id = ?', now - days * day, id);
		user('long', { created: 200 * day, seen: 150 * day });
		dormantFor('long', 120);
		user('owner', { created: 200 * day, seen: 150 * day });
		dormantFor('owner', 90);
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_owner', '', 'bot', 'registered', ?, 0, '[\"bot\"]', 0)", now - 150 * day);
		// Dormant, but not long enough, or exempt: kept.
		user('recent', { created: 100 * day, seen: 50 * day });
		dormantFor('recent', 20);
		user('uploader', { created: 200 * day, seen: 150 * day });
		dormantFor('uploader', 120);
		sql.exec("INSERT INTO uploads (upload_key, owner_id, purpose, message_id, embed_id, state, bytes, write_expires_ms, expires_ms, created_ms) VALUES ('a/x', 'uploader', 'avatar', NULL, 'e', 'done', 1, 0, ?, ?)", now + day, now);
		user('botrole', { created: 200 * day, seen: 150 * day });
		dormantFor('botrole', 120);
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_botrole', '', 'bot', 'registered', ?, 0, '[\"bot\",\"mod\"]', 0)", now - 150 * day);
		user('online', { created: 200 * day, seen: 150 * day });
		dormantFor('online', 120);
		// Inactive as long, but never marked dormant: kept.
		user('unmarked', { created: 200 * day, seen: 150 * day });
		const result = store.accounts.pruneDormant(now, new Set(['online']));
		expect(new Set(result.pruned)).toEqual(new Set(['long', 'owner', 'bot_owner']));
		expect(result.more).toBe(false);
		expect(count(sql, "SELECT COUNT(*) AS count FROM memberships WHERE user_id IN ('long', 'owner')")).toBe(0);
		// Retired until history has expired past the log head.
		expect(sql.exec<{ value: string }>("SELECT value FROM _meta WHERE key = 'purged:long'").one().value).toBe(sqliteOf(store).logBounds().latest_log_id);
		expect(store.accounts.dormantPruned(now)).toEqual({ today: 3, total: 3 });
		// Once a UTC day.
		user('later', { created: 200 * day, seen: 150 * day });
		dormantFor('later', 120);
		expect(store.accounts.pruneDormant(now, new Set(['online'])).pruned).toEqual([]);
		expect(store.accounts.pruneDormant(now + day, new Set(['online'])).pruned).toEqual(['later']);
	});
});

it('removes no account with DELETE_AFTER_DORMANT_DAYS or dormancy off', async () => {
	for (const config of [{ dormantAccountMs: 30 * day }, { deleteDormantMs: 60 * day }] as Record<string, number>[]) {
		await withStore(`dormant-prune-off-${Object.keys(config)[0]}`, config, (store, sql, clock) => {
			const user = seed(sql, clock.now);
			user('long', { created: 200 * day, seen: 150 * day });
			sql.exec("UPDATE identities SET dormant_ms = ? WHERE user_id = 'long'", clock.now - 120 * day);
			expect(store.accounts.pruneDormant(clock.now).pruned).toEqual([]);
		});
	}
});

it('prunes a batch past SQLite\'s 100 bound parameters, and keeps the owner of a connected bot', async () => {
	await withStore('dormant-prune-many', { dormantAccountMs: 30 * day, deleteDormantMs: 30 * day }, (store, sql, clock) => {
		const user = seed(sql, clock.now);
		for (let index = 0; index < 80; index++) {
			user(`many-${index}`, { created: 90 * day, seen: 60 * day });
			sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES (?, '', 'bot', 'registered', ?, 0, '[\"bot\"]', 0)", `bot_many-${index}`, clock.now - 60 * day);
		}
		sql.exec("UPDATE identities SET dormant_ms = ? WHERE user_id LIKE 'many-%'", clock.now - 40 * day);
		const result = store.accounts.pruneDormant(clock.now, new Set(['bot_many-0']));
		// 79 owners and their bots; many-0's bot is connected, so many-0 stays.
		expect(result.pruned).toHaveLength(158);
		expect(result.pruned).not.toContain('many-0');
		expect(count(sql, "SELECT COUNT(*) AS count FROM identities WHERE user_id LIKE '%many-%'")).toBe(2);
	});
});

it("leaves another bot a pruned owner made (/invite-bot <bot_user_id>) running, with no owner", async () => {
	await withStore('dormant-prune-owned-bot', { dormantAccountMs: 30 * day, deleteDormantMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		// A mod no longer, long dormant, and the named bot they made, active.
		user('former_mod', { created: 90 * day, seen: 80 * day });
		sql.exec("UPDATE identities SET dormant_ms = ? WHERE user_id = 'former_mod'", now - 40 * day);
		sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json, seen_ms) VALUES ('bot_helper', '', 'Helper bot', 'bot', ?, ?, '[\"bot\"]', 0)", now - 80 * day, now - day);
		sql.exec("INSERT INTO bot_owners (bot_id, owner_id) VALUES ('bot_helper', 'former_mod')");
		expect(store.accounts.pruneDormant(now).pruned).toEqual(['former_mod']);
		expect(store.accounts.botOwner('bot_helper')).toBe('');
		expect(store.accounts.botOwner('bot_former_mod')).toBeUndefined();
	});
});

it('frees a retired user id once history has expired past its marker, in two steps, a marker without one starting at the log head', async () => {
	await withStore('retired-ids', { historyHotRecords: 0, retentionMs: 7 * day, cleanupIntervalMs: 3_600_000 }, (first, sql, clock, wake) => {
		let store = first;
		const post = (text: string) => store.messages.mutate({
			userId: 'poster', ipKey: 'poster-ip', requestId: text, method: 'message', now: clock.now,
			params: { room_id: 'general', body: { format: 'plain', text } }, identity: { user_id: 'poster', name: cleanName('Poster') },
		});
		const markers = () => Object.fromEntries(sql.exec<{ key: string; value: string }>("SELECT key, value FROM _meta WHERE key LIKE 'purged:%' OR key LIKE 'renamed:%'").toArray().map((row) => [row.key, row.value]));
		post('first');
		const retiredAt = sqliteOf(store).logBounds().latest_log_id;
		sql.exec("INSERT INTO _meta (key, value) VALUES ('purged:fresh', ?), ('purged:stale', '1000'), ('purged:legacy', '1'), ('renamed:kept', '1')", retiredAt);
		// Changes of user_id by position, for resuming clients: freed as the floor passes them.
		const changes = () => sql.exec<{ key: string }>("SELECT key FROM _meta WHERE key LIKE 'renamed_at:%' ORDER BY key").toArray().map((row) => row.key);
		const at = (position: string | number, userId: string) => `renamed_at:${String(position).padStart(16, '0')}:${userId}`;
		sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'new1'), (?, 'new2')", at(1000, 'old1'), at(retiredAt, 'old2'));
		// And guests' changes into accounts in lobby mode, by position in their own range, each with its link.
		const links = () => sql.exec<{ key: string }>("SELECT key FROM _meta WHERE key LIKE 'guest_at:%' OR key LIKE 'guest_account:%' ORDER BY key").toArray().map((row) => row.key);
		const guestAt = (position: string | number, guestId: string) => `guest_at:${String(position).padStart(16, '0')}:${guestId}`;
		sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'acct1'), (?, 'acct2'), ('guest_account:guest_1', 'acct1'), ('guest_account:guest_2', 'acct2')",
			guestAt(1000, 'guest_1'), guestAt(retiredAt, 'guest_2'));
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
		expect(links()).toEqual(['guest_account:guest_2', guestAt(retiredAt, 'guest_2')]);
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
		expect(links()).toEqual([]);
		// None kept: the newest is cleared, and the next run reads none.
		expect(sql.exec("SELECT count(*) AS n FROM _meta WHERE key = 'renamed_newest'").one().n).toBe(0);
	});
});

for (const [kind, prefix, old] of [['user_id changes', 'renamed_at:', 'old'], ['guests\' changes into accounts', 'guest_at:', 'guest_']] as const) {
	it(`frees a retired user id only once the ${kind} before its marker are freed, over runs`, async () => {
		await withStore(`retired-ids-batch-${prefix.slice(0, -1)}`, { historyHotRecords: 0, retentionMs: 7 * day, cleanupIntervalMs: 3_600_000 }, (first, sql, clock, wake) => {
			let store = first;
			const post = (text: string) => store.messages.mutate({
				userId: 'poster', ipKey: 'poster-ip', requestId: text, method: 'message', now: clock.now,
				params: { room_id: 'general', body: { format: 'plain', text } }, identity: { user_id: 'poster', name: cleanName('Poster') },
			});
			const at = (position: number, userId: string) => `${prefix}${String(position).padStart(16, '0')}:${userId}`;
			post('first');
			// More changes than one run frees, the last after the retired id's marker: it waits until they are freed.
			sql.exec("INSERT INTO _meta (key, value) VALUES ('purged:stale', '1000')");
			for (let n = 0; n < RETIRED_SWEEP_BATCH; n++) sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'new')", at(10 + n, `${old}${n}`));
			sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'new'), ('renamed_newest', '2000')", at(2000, `${old}later`));
			store = wake();
			clock.now += 8 * day;
			post('second');
			store.lifecycle.runCleanup(clock.now);
			expect(store.accounts.dueRetiredIds(clock.now)).toEqual([]);
			// A full batch of changes: more are due, for the next run rather than tomorrow's.
			expect(store.accounts.moreChangesDue()).toBe(true);
			expect(store.accounts.dueRetiredIds(clock.now)).toEqual(['stale']);
			expect(store.accounts.moreChangesDue()).toBe(false);
			expect(sql.exec("SELECT count(*) AS n FROM _meta WHERE key LIKE ?", `${prefix}%`).one().n).toBe(0);
		});
	});
}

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

it('marks removed what /purge removes, an id an idle or dormant prune retired once purged, and frees the mark with the id', async () => {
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
			params: { room_id: 'general', body: { format: 'plain', text } }, identity: { user_id: `poster ${text}`, name: cleanName('Poster') },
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


it('wakes a dormant account at its sign-in after a change that noted its activity, a role granted', async () => {
	await withStore('dormant-role', { dormantAccountMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		user('returning', { created: 200 * day, seen: 150 * day });
		expect(store.accounts.markDormant(now)).toMatchObject({ slept: 1 });
		// Marked dormant still, its last activity this hour (a role since taken back, a profile edit).
		sql.exec("UPDATE identities SET updated_ms = ? WHERE user_id = 'returning'", now - 3_600_000);
		expect(listed(store, now).members).toEqual([]);
		store.accounts.noteActive('returning', now);
		expect(listed(store, now).members).toEqual(['returning']);
	});
});

it('marks accounts in many rooms in shorter windows, within its reservations', async () => {
	await withStore('dormant-many-rooms', { dormantAccountMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		// 1,000 inactive accounts in 40 rooms each: 40,000 memberships, past the 16,000 a window counts.
		for (let index = 0; index < 1000; index += 1) user(`heavy-${String(index).padStart(4, '0')}`, { created: 90 * day, seen: 40 * day, passkey: false });
		for (let room = 1; room < 40; room += 1) sql.exec("INSERT INTO memberships (room_id, user_id) SELECT ?, user_id FROM identities WHERE user_id LIKE 'heavy-%'", `room-${room}`);
		let slept = 0;
		let runs = 0;
		for (let more = true; more; runs += 1) {
			const result = store.accounts.markDormant(now);
			slept += result.slept;
			more = result.more;
		}
		expect(slept).toBe(1000);
		expect(runs).toBeGreaterThan(1);
		expect(count(sql, 'SELECT COUNT(*) AS count FROM memberships WHERE dormant = 0')).toBe(0);
	});
});

it('prunes heavy accounts in shorter batches, within its reservations', async () => {
	await withStore('dormant-prune-heavy', { dormantAccountMs: 30 * day, deleteDormantMs: 30 * day }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		// 100 long-dormant accounts in 60 rooms each: 6,000 memberships, past the 5,000 a table counts.
		for (let index = 0; index < 100; index += 1) user(`heavy-${String(index).padStart(3, '0')}`, { created: 90 * day, seen: 60 * day });
		for (let room = 1; room < 60; room += 1) sql.exec("INSERT INTO memberships (room_id, user_id) SELECT ?, user_id FROM identities WHERE user_id LIKE 'heavy-%'", `room-${room}`);
		sql.exec("UPDATE identities SET dormant_ms = ? WHERE user_id LIKE 'heavy-%'", now - 40 * day);
		const first = store.accounts.pruneDormant(now);
		expect(first.pruned).toHaveLength(50);
		expect(first.more).toBe(true);
		expect(store.accounts.pruneDormant(now).pruned).toHaveLength(50);
		expect(count(sql, "SELECT COUNT(*) AS count FROM identities WHERE user_id LIKE 'heavy-%'")).toBe(0);
	});
});

// The Free plan's maintenance budget: 500,000 reads and 20,000 writes a day.
const freeMaintenance = { maintenanceReadsPerDay: 500_000, maintenanceWritesPerDay: 20_000 };

it('marks a backlog too big for a day\'s maintenance writes over days, in runs that fit', async () => {
	await withStore('dormant-free-mark', { dormantAccountMs: 30 * day, ...freeMaintenance }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		// 2,000 inactive accounts in 10 rooms each: about 22,000 rows to write, past a day's 20,000.
		for (let index = 0; index < 2000; index += 1) user(`idle-${String(index).padStart(4, '0')}`, { created: 90 * day, seen: 40 * day, passkey: false });
		for (let room = 1; room < 10; room += 1) sql.exec("INSERT INTO memberships (room_id, user_id) SELECT ?, user_id FROM identities WHERE user_id LIKE 'idle-%'", `room-${room}`);
		let slept = 0;
		const markDay = (at: number) => {
			for (let runs = 0; runs < 100; runs += 1) {
				let result;
				try { result = store.accounts.markDormant(at); } catch { return; }
				slept += result.slept;
				if (!result.more) return;
			}
		};
		markDay(now);
		expect(slept).toBeGreaterThan(0);
		expect(slept).toBeLessThan(2000);
		markDay(now + day);
		markDay(now + 2 * day);
		expect(slept).toBe(2000);
	});
});

it('prunes a batch too heavy for a run of the day\'s maintenance writes in smaller ones', async () => {
	await withStore('dormant-free-prune', { dormantAccountMs: 30 * day, deleteDormantMs: 30 * day, ...freeMaintenance }, (store, sql, clock) => {
		const now = clock.now;
		const user = seed(sql, now);
		// 100 long-dormant accounts in 45 rooms each: 4,500 memberships, 18,000 writes to delete in one batch.
		for (let index = 0; index < 100; index += 1) user(`heavy-${String(index).padStart(3, '0')}`, { created: 90 * day, seen: 60 * day });
		for (let room = 1; room < 45; room += 1) sql.exec("INSERT INTO memberships (room_id, user_id) SELECT ?, user_id FROM identities WHERE user_id LIKE 'heavy-%'", `room-${room}`);
		sql.exec("UPDATE identities SET dormant_ms = ? WHERE user_id LIKE 'heavy-%'", now - 40 * day);
		let pruned = 0;
		for (let dayIndex = 0; dayIndex < 3 && pruned < 100; dayIndex += 1) {
			for (let runs = 0; runs < 10; runs += 1) {
				const result = store.accounts.pruneDormant(now + dayIndex * day);
				pruned += result.pruned.length;
				if (!result.more) break;
			}
		}
		expect(pruned).toBe(100);
	});
});
