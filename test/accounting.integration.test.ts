import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { MAX_LISTED_USER_ROOMS, MAX_ROOM_MUTES_PER_USER, MUTE_FOREVER, WAKE_SCOPES } from '../src/domain';
import { type Store, StoreError, defaultStoreConfig, openStore } from '../src/store';
import { DEFAULT_LIMITS, PUSH_POLICY, SEEN_WRITE_GRANULARITY_MS, UPLOAD_POLICY } from '../src/budget';
import { expectRetryAfter, messagesOf } from './helpers/store';
import { sqliteOf } from "../src/store/open";
import type { SqliteStore } from '../src/store/sqlite-store';
import { cleanName } from '../src/content/user';
import { guestsPrincipal } from '../src/principals';

// A day's retention with hourly cleanup, for tests that watch records expire.
const ONE_DAY_RETENTION = { retentionMs: 86_400_000, cleanupIntervalMs: 3_600_000 };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

class FakeClock {
	private value: number;

	constructor(value: number) {
		this.value = value;
	}

	now(): number {
		return this.value;
	}

	set(value: number): void {
		this.value = value;
	}
}

function futureUtcNoon(): number {
	// The DO constructor has already recorded the real clock.  Start the fake
	// clock two UTC days ahead so the monotonic effective clock never moves
	// backwards, even when a test starts late in the current day.
	return (Math.floor(Date.now() / DAY) + 2) * DAY + 12 * HOUR;
}

function messageInput(
	clock: FakeClock,
	userId: string,
	text: string,
	requestId?: string,
	messageId?: string,
	extensions: Record<string, unknown> = {},
) {
	return {
		userId,
		ipKey: 'audit-ip',
		...(requestId ? { requestId } : {}),
		method: 'message' as const,
		now: clock.now(),
		params: {
			room_id: 'general',
			...extensions,
			...(messageId ? { message_id: messageId } : {}),
			body: { text, format: 'plain' },
		},
		identity: { user_id: userId, name: cleanName('Accounting audit') },
	};
}

type Accounting = ReturnType<SqliteStore['storageAccounting']>;
type Budget = ReturnType<SqliteStore['budget']>;

function diffAccounting(after: Accounting, before: Accounting) {
	return {
		reads: after.reads - before.reads,
		writes: after.writes - before.writes,
		operations: after.operations - before.operations,
	};
}

function diffBudget(after: Budget, before: Budget) {
	return {
		reads: after.reads - before.reads,
		writes: after.writes - before.writes,
		foregroundReads: after.foreground_reads - before.foreground_reads,
		foregroundWrites: after.foreground_writes - before.foreground_writes,
		maintenanceReads: after.maintenance_reads - before.maintenance_reads,
		maintenanceWrites: after.maintenance_writes - before.maintenance_writes,
		posts: after.posts - before.posts,
	};
}

type Snapshot = { budget: Budget; accounting: Accounting };
type Cost = { observed: ReturnType<typeof diffAccounting>; reserved: ReturnType<typeof diffBudget> };

/** The budget and accounting counters before an operation (see {@link costSince}). */
function snapshot(store: Store): Snapshot {
	return { budget: sqliteOf(store).budget(), accounting: sqliteOf(store).storageAccounting() };
}

/**
 * What the store did and reserved since `before`. Unused reservations are
 * refunded into later budget-row updates, so the rows and columns counted per
 * operation come from the store's reservation tally; quota counters still come
 * from the day row.
 */
function costSince(store: Store, before: Snapshot): Cost {
	const accounting = sqliteOf(store).storageAccounting();
	return {
		observed: diffAccounting(accounting, before.accounting),
		reserved: {
			...diffBudget(sqliteOf(store).budget(), before.budget),
			reads: accounting.reservedReads - before.accounting.reservedReads,
			writes: accounting.reservedWrites - before.accounting.reservedWrites,
		},
	};
}

function withinReserve({ observed, reserved }: Cost): boolean {
	return observed.reads <= reserved.reads && observed.writes <= reserved.writes;
}

function expectWithinReserve(cost: Cost): void {
	expect(cost.observed.reads).toBeLessThanOrEqual(cost.reserved.reads);
	expect(cost.observed.writes).toBeLessThanOrEqual(cost.reserved.writes);
}

type CostEntry = Cost & { label: string; withinReserve: boolean; error?: string };

/** Records the cost of each labelled operation into `costs`. */
function costLog(store: Store) {
	const costs: CostEntry[] = [];
	const record = (label: string, before: Snapshot, extra: { error?: string } = {}) => {
		const cost = costSince(store, before);
		costs.push({ label, ...cost, ...extra, withinReserve: withinReserve(cost) });
	};
	return {
		costs,
		measure<T>(label: string, callback: () => T): T {
			const before = snapshot(store);
			const value = callback();
			record(label, before);
			return value;
		},
		async measureAsync<T>(label: string, callback: () => Promise<T>): Promise<T> {
			const before = snapshot(store);
			const value = await callback();
			record(label, before);
			return value;
		},
		measureFailure(label: string, callback: () => unknown): unknown {
			const before = snapshot(store);
			let error: unknown;
			try { callback(); } catch (candidate) { error = candidate; }
			record(label, before, { error: error instanceof StoreError ? error.code : 'none' });
			return error;
		},
	};
}

function explain(sql: any, query: string, ...bindings: unknown[]) {
	const cursor = sql.exec(query, ...bindings) as { toArray(): Array<{ detail: string }> };
	return cursor.toArray().map((row: { detail: string }) => row.detail);
}

describe('measured storage accounting', () => {
	it('measures three UTC days of traffic, retention cleanup, and reserved versus observed work', async () => {
		const stub = env.DEMO.getByName('accounting-three-days-v1');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(ONE_DAY_RETENTION), clock);
			store.lifecycle.initialize();
			const base = clock.now();
			const { costs: operationCosts, measure } = costLog(store);

			const first = measure('day-0 create', () => store.messages.commit(messageInput(clock, 'audit-user', 'day zero', 'day-0')));
			const firstMessageId = first.result.message_id as string | undefined;
			expect(firstMessageId).toBeTruthy();

			clock.set(clock.now() + DAY + 2 * HOUR);
			measure('day-1 create', () => store.messages.commit(messageInput(clock, 'audit-user', 'day one', 'day-1')));

			clock.set(clock.now() + DAY);
			measure('day-2 edit retained message', () => store.messages.commit(messageInput(clock, 'audit-user', 'edited after original expiry', 'day-2-edit', firstMessageId)));
			measure('day-2 create', () => store.messages.commit(messageInput(clock, 'audit-user', 'day two', 'day-2')));

			clock.set(clock.now() + 11 * HOUR);
			const cleanup = measure('cleanup', () => store.lifecycle.runCleanup(clock.now()));
			const history = measure('history after cleanup', () => sqliteOf(store).historyLog.historyPage({ roomId: 'general', limit: 50, now: clock.now() }));
			const room = sqliteOf(store).getRoomState();
			const observed = sqliteOf(store).storageAccounting();
			const budget = sqliteOf(store).budget();
			const size = store.ops.databaseSize();

			// The seeded general room record, the day-0 create, and the day-1
			// create expire; the day-0 message survives through its day-2 edit.
			expect(cleanup.deleted_records).toBe(3);
			expect(cleanup.deleted_messages).toBe(1);
			expect(messagesOf(history)).toHaveLength(2);
			expect(messagesOf(history).some((entry) => entry.message_id === firstMessageId)).toBe(true);
			expect(messagesOf(history).every((entry) => BigInt(entry.log_id) >= BigInt(history.history_log_id!))).toBe(true);
			expect(room.history_log_id).toBe(cleanup.history_floor);
			expect(history.latest_log_id).toBe(room.latest_log_id);
			expect(BigInt(room.latest_log_id)).toBeGreaterThanOrEqual(BigInt(room.history_log_id!));

			return {
				base,
				cleanup,
				history: { floor: history.history_log_id, messages: messagesOf(history).map((entry) => ({ log_id: entry.log_id, message_id: entry.message_id })) },
				operationCosts,
				budget,
				observed,
				databaseSize: size,
			};
		});
		console.info('accounting-three-days', JSON.stringify(result));
		for (const operation of result.operationCosts) {
			expect(operation.withinReserve, `${operation.label} exceeded its reserved rows`).toBe(true);
		}
	});

	it('credits back the unused part of a finished reservation', async () => {
		const stub = env.DEMO.getByName('accounting-refund-v1');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(), clock);
			store.lifecycle.initialize();
			store.messages.commit(messageInput(clock, 'refund-user', 'warm up', 'warm'));
			const before = snapshot(store);
			store.messages.commit(messageInput(clock, 'refund-user', 'refunded', 'refund'));
			const { observed, reserved } = costSince(store, before);
			return {
				reserved: reserved.writes,
				observed: observed.writes,
				charged: reserved.foregroundWrites,
				chargedReads: reserved.foregroundReads,
				observedReads: observed.reads,
			};
		});
		// The mutation reserved far more than it wrote; the day is charged what it
		// wrote, and the credit's own row update is paid from the reservation.
		expect(result.reserved).toBeGreaterThan(2 * result.observed);
		expect(result.charged).toBeGreaterThanOrEqual(result.observed - 1);
		expect(result.charged).toBeLessThanOrEqual(result.observed + 1);
		expect(result.chargedReads).toBeLessThanOrEqual(result.observedReads + 1);
	});

	it('charges rejected quota work and stops repeated denial before more SQL work', async () => {
		const stub = env.DEMO.getByName('accounting-rejections-v1');
		const config = defaultStoreConfig({
			guestPostsPerMinute: 1,
			guestPostsPerDay: 100,
			ipPostsPerMinute: 1,
			ipPostsPerDay: 100,
			globalPostsPerMinute: 100,
			globalPostsPerDay: 100,
			// Deliberately small explicit exhaustion ceiling. The test drains the
			// bounded request-ID lookup allowance instead of assuming a fixed
			// mutation reservation amount.
			foregroundReadsPerDay: 1_000,
			foregroundWritesPerDay: 1_000,
		});
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, config, clock);
			store.lifecycle.initialize();
			const accepted = store.messages.commit(messageInput(clock, 'reject-user', 'accepted', 'accepted'));
			const afterAccepted = snapshot(store);

			let quotaError: unknown;
			try {
				store.messages.commit(messageInput(clock, 'reject-user', 'rejected by post quota', 'rejected'));
			} catch (error) {
				quotaError = error;
			}
			expectRetryAfter(quotaError);
			const { observed: rejectedObserved, reserved: rejectedReserved } = costSince(store, afterAccepted);
			// Depending on which bounded admission check rejects the request, the
			// request may have paid either the duplicate lookup or the full
			// mutation reservation. In both cases the charged work stays bounded.
			expect(rejectedReserved.posts).toBeLessThanOrEqual(1);
			expect(rejectedObserved.reads).toBeGreaterThan(0);
			expect(rejectedObserved.writes).toBeGreaterThan(0);
			expect(rejectedObserved.reads).toBeLessThanOrEqual(rejectedReserved.reads);
			expect(rejectedObserved.writes).toBeLessThanOrEqual(rejectedReserved.writes);

			let previousCapacityAccounting = sqliteOf(store).storageAccounting();
			let reachedStableDenial = false;
			// Rejected attempts are charged only what they read and wrote, so
			// draining the small ceiling takes more of them.
			for (let attempt = 0; attempt < 400; attempt += 1) {
				let capacityError: unknown;
				try {
					store.messages.commit(messageInput(clock, 'reject-user', 'capacity stop', `capacity-${attempt}`));
				} catch (error) {
					capacityError = error;
				}
				expectRetryAfter(capacityError);
				const currentAccounting = sqliteOf(store).storageAccounting();
				if (currentAccounting.reads === previousCapacityAccounting.reads &&
					currentAccounting.writes === previousCapacityAccounting.writes &&
					currentAccounting.operations === previousCapacityAccounting.operations) {
					reachedStableDenial = true;
					break;
				}
				previousCapacityAccounting = currentAccounting;
			}
			expect(reachedStableDenial).toBe(true);

			const transitions = state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records WHERE kind = 'message'").one().count;
			return {
				accepted: accepted.result,
				acceptedAccounting: afterAccepted.accounting,
				rejectedObserved,
				rejectedReserved,
				budget: sqliteOf(store).budget(),
				transitionCount: Number(transitions),
			};
		});
		console.info('accounting-rejections', JSON.stringify(result));
		expect(result.transitionCount).toBe(1);
	});

	it('preserves limiter state across object eviction and does not rewrite schema on reinitialization', async () => {
		const stub = env.DEMO.getByName('accounting-persistence-v1');
		const config = defaultStoreConfig({
			guestPostsPerMinute: 100,
			guestPostsPerDay: 1,
			ipPostsPerMinute: 100,
			ipPostsPerDay: 100,
			globalPostsPerMinute: 100,
			globalPostsPerDay: 100,
		});
		const clockValue = futureUtcNoon();
		const first = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(clockValue);
			const store = openStore(state, config, clock);
			store.lifecycle.initialize();
			store.messages.commit(messageInput(clock, 'persistent-user', 'only daily post', 'persistent'));
			const limits = state.storage.sql.exec('SELECT scope, principal_key, level, level_ms, day, posts_day FROM principal_limits').toArray();
			return { size: store.ops.databaseSize(), budget: sqliteOf(store).budget(), limits };
		});
		await evictDurableObject(stub);
		const second = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(clockValue);
			const store = openStore(state, config, clock);
			store.lifecycle.initialize();
			const afterInit = sqliteOf(store).storageAccounting();
			expect(afterInit.writes).toBe(0);
			let error: unknown;
			try {
				store.messages.commit(messageInput(clock, 'persistent-user', 'must remain limited', 'persistent-retry'));
			} catch (candidate) {
				error = candidate;
			}
			expectRetryAfter(error);
			const limits = state.storage.sql.exec('SELECT scope, principal_key, level, level_ms, day, posts_day FROM principal_limits').toArray();
			const transitions = state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records WHERE kind = 'message'").one().count;
			return { afterInit, budget: sqliteOf(store).budget(), size: store.ops.databaseSize(), limits, transitions: Number(transitions) };
		});
		console.info('accounting-persistence', JSON.stringify({ first, second }));
		expect(second.budget.posts).toBe(first.budget.posts + 1);
		expect(second.limits).toEqual(first.limits);
		expect(second.transitions).toBe(1);
		expect(second.size).toBe(first.size);
	});

	it('measures room listing costs at the 100-thread policy ceiling with descriptions', async () => {
		const stub = env.DEMO.getByName('accounting-room-list-v2');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig({ push: { ...PUSH_POLICY! } }), clock);
			store.lifecycle.initialize();
			state.storage.transactionSync(() => {
				for (let index = 1; index <= 100; index += 1) {
					state.storage.sql.exec(
						`INSERT INTO rooms (room_id, parent_room_id, created_log_id, record_log_id, latest_log_id, fields_json, created_ms, updated_ms)
						 VALUES (?, 'general', ?, ?, ?, ?, ?, ?)`,
						`thread-${index}`, clock.now() + 1_000 + index, clock.now() + 1_000 + index, clock.now() + 1_000 + index,
						JSON.stringify({ title: `Thread ${index}`, description: `description ${index}` }), clock.now(), clock.now(),
					);
				}
			});

			const beforeListing = snapshot(store);
			const rooms = store.rooms.list(clock.now());
			const listing = costSince(store, beforeListing);
			expect(rooms).toHaveLength(101);
			expect(rooms[0].room_id).toBe('general');
			expect(rooms[1].description).toBe('description 1');
			expectWithinReserve(listing);

			// A registration that starts in 100 rooms (a guest's, carried over)
			// stores and logs a membership in each.
			const beforeRegistration = snapshot(store);
			const registered = store.accounts.register({
				userId: 'lister', name: cleanName('Lister'), userHandle: 'lister-handle', now: clock.now(), ipKey: 'lister-ip',
				credential: { credentialId: 'lister-credential', userId: 'lister', publicKey: 'key', counter: 0 },
				rooms: ['general', ...Array.from({ length: 99 }, (_, index) => `thread-${index + 1}`), 'expired-thread'],
			});
			const registration = costSince(store, beforeRegistration);
			expect(registered.broadcasts).toHaveLength(100);
			expectWithinReserve(registration);
			const beforeJoin = snapshot(store);
			const joined = store.rooms.changeMembership({ userId: 'lister', ipKey: 'lister-ip', roomId: 'thread-100', join: true, now: clock.now() });
			const join = costSince(store, beforeJoin);
			expect(joined.rooms).toHaveLength(101);
			expect(joined.rooms).not.toContain('expired-thread');
			expectWithinReserve(join);

			// Members of every room at the listing cap: roomListMembersPerRoom registered
			// members in each of the 101 rooms, read by primary-key range with a
			// name lookup each.
			state.storage.transactionSync(() => {
				for (let index = 1; index <= DEFAULT_LIMITS.roomListMembersPerRoom; index += 1) {
					state.storage.sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms) VALUES (?, ?, ?, 'registered', 0, 0)", `member-${index}`, `member-handle-${index}`, `Member ${index}`);
					for (const room of rooms) state.storage.sql.exec('INSERT OR IGNORE INTO memberships (room_id, user_id) VALUES (?, ?)', room.room_id, `member-${index}`);
				}
			});
			const beforeMembers = snapshot(store);
			const members = store.rooms.members(rooms.map((room) => room.room_id), DEFAULT_LIMITS.roomListMembersPerRoom, clock.now());
			const memberListing = costSince(store, beforeMembers);
			expect([...members.values()].every((list) => list.length === DEFAULT_LIMITS.roomListMembersPerRoom)).toBe(true);
			expectWithinReserve(memberListing);
			// With status, at its worst: every member has a `user_status` row (a
			// chosen status and a mute), with as many registrations and room mutes
			// as a user may hold, which a listing does not read.
			state.storage.transactionSync(() => {
				for (let index = 1; index <= DEFAULT_LIMITS.roomListMembersPerRoom; index += 1) {
					state.storage.sql.exec("INSERT INTO user_status (user_id, status, mute_until_ms) VALUES (?, 'dnd', ?)", `member-${index}`, clock.now() + HOUR);
					for (let registration = 0; registration < PUSH_POLICY!.subscriptionsPerUser; registration += 1) {
						state.storage.sql.exec(
							'INSERT INTO push_subscriptions (user_id, url, p256dh, auth, wake, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
							`member-${index}`, `https://push.example.net/member-${index}/${registration}`, 'p', 'a', registration === 0 ? 3 : 0, clock.now() - registration, clock.now() - registration,
						);
					}
					for (const room of rooms) state.storage.sql.exec('INSERT INTO room_mutes (user_id, room_id, mute_until_ms) VALUES (?, ?, ?)', `member-${index}`, room.room_id, clock.now() + HOUR);
				}
			});
			const beforeStatus = snapshot(store);
			const withStatus = store.rooms.members(rooms.map((room) => room.room_id), DEFAULT_LIMITS.roomListMembersPerRoom, clock.now(), undefined, true);
			const statusListing = costSince(store, beforeStatus);
			expect(withStatus.get('general')?.find((member) => member.user_id === 'member-1')?.choice).toBe('dnd');
			expectWithinReserve(statusListing);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			return { rooms: rooms.length, ...listing, registration, join, memberListing, statusListing };
		});
		console.info('accounting-room-list', JSON.stringify(result));
	});

	it('scales room listing and counting reservations with a thread limit above the calibrated 100', async () => {
		const stub = env.DEMO.getByName('accounting-room-list-scaled');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const maxThreads = 250;
			const store = openStore(state, defaultStoreConfig({ maxThreads }), clock);
			store.lifecycle.initialize();
			// More recent threads than the cap allows, as after a window lengthened
			// since, and more rooms than a user's own listing (MAX_USER_ROOMS, 351).
			const count = maxThreads + 150;
			state.storage.transactionSync(() => {
				for (let index = 1; index <= count; index += 1) {
					state.storage.sql.exec(
						`INSERT INTO rooms (room_id, parent_room_id, created_log_id, record_log_id, latest_log_id, fields_json, created_ms, updated_ms)
						 VALUES (?, 'general', ?, ?, ?, ?, ?, ?)`,
						`thread-${index}`, clock.now() + 1_000 + index, clock.now() + 1_000 + index, clock.now() + 1_000 + index,
						JSON.stringify({ title: `Thread ${index}`, description: `description ${index}` }), clock.now(), clock.now(),
					);
				}
			});

			const beforeListing = snapshot(store);
			const rooms = store.rooms.list(clock.now());
			const listing = costSince(store, beforeListing);
			// Every one is named: a listing names twice the thread limit.
			expect(rooms).toHaveLength(count + 1);
			expectWithinReserve(listing);

			const beforeCounts = snapshot(store);
			expect(store.rooms.counts(clock.now()).public.recent).toBe(count);
			const counting = costSince(store, beforeCounts);
			expectWithinReserve(counting);

			// A registration that starts in as many rooms as the thread limit.
			const beforeRegistration = snapshot(store);
			const registered = store.accounts.register({
				userId: 'lister', name: cleanName('Lister'), userHandle: 'lister-handle', now: clock.now(), ipKey: 'lister-ip',
				credential: { credentialId: 'lister-credential', userId: 'lister', publicKey: 'key', counter: 0 },
				rooms: ['general', ...Array.from({ length: maxThreads }, (_, index) => `thread-${index + 1}`)],
			});
			const registration = costSince(store, beforeRegistration);
			expect(registered.broadcasts).toHaveLength(maxThreads + 1);
			expectWithinReserve(registration);

			// Members are filled in for every room the listing names, past MAX_USER_ROOMS too.
			state.storage.transactionSync(() => {
				for (const room of rooms) state.storage.sql.exec('INSERT OR IGNORE INTO memberships (room_id, user_id) VALUES (?, ?)', room.room_id, 'lister');
			});
			const beforeMembers = snapshot(store);
			const members = store.rooms.members(rooms.map((room) => room.room_id), DEFAULT_LIMITS.roomListMembersPerRoom, clock.now());
			const memberListing = costSince(store, beforeMembers);
			expect(rooms.every((room) => members.get(room.room_id)?.some((member) => member.user_id === 'lister'))).toBe(true);
			expectWithinReserve(memberListing);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			return { rooms: rooms.length, listing, counting, registration, memberListing };
		});
		console.info('accounting-room-list-scaled', JSON.stringify(result));
	});

	it('reserves a registration by the rooms a guest carries over, up to what a connection carries', async () => {
		const stub = env.DEMO.getByName('accounting-registration-guest-rooms');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(), clock);
			store.lifecycle.initialize();
			// A guest joins older threads too, so more rooms than the thread limit;
			// past what a connection carries (MAX_LISTED_USER_ROOMS), the rest are not joined.
			const count = MAX_LISTED_USER_ROOMS + 10;
			state.storage.transactionSync(() => {
				for (let index = 1; index <= count; index += 1) {
					state.storage.sql.exec(
						`INSERT INTO rooms (room_id, parent_room_id, created_log_id, record_log_id, latest_log_id, fields_json, created_ms, updated_ms)
						 VALUES (?, 'general', ?, ?, ?, ?, ?, ?)`,
						`thread-${index}`, clock.now() + 1_000 + index, clock.now() + 1_000 + index, clock.now() + 1_000 + index,
						JSON.stringify({ title: `Thread ${index}` }), clock.now(), clock.now(),
					);
				}
			});
			const rooms = ['general', ...Array.from({ length: count }, (_, index) => `thread-${index + 1}`)];
			const before = snapshot(store);
			const registered = store.accounts.register({
				userId: 'carrier', name: cleanName('Carrier'), userHandle: 'carrier-handle', now: clock.now(), ipKey: 'carrier-ip',
				credential: { credentialId: 'carrier-credential', userId: 'carrier', publicKey: 'key', counter: 0 },
				// Duplicates count once.
				rooms: [...rooms, ...rooms.slice(0, 5)],
			});
			const registration = costSince(store, before);
			expect(count + 1).toBeGreaterThan(MAX_LISTED_USER_ROOMS);
			expect(registered.broadcasts).toHaveLength(MAX_LISTED_USER_ROOMS);
			expect(registered.rooms).toEqual(rooms.slice(0, MAX_LISTED_USER_ROOMS));
			expectWithinReserve(registration);
			return { rooms: MAX_LISTED_USER_ROOMS, registration };
		});
		console.info('accounting-registration-guest-rooms', JSON.stringify(result));
	});

	it('measures member listings with status by population, and reuses a listing until a write', async () => {
		const stub = env.DEMO.getByName('accounting-member-status-v1');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig({ push: { ...PUSH_POLICY! }, memberCacheMs: MINUTE }), clock);
			store.lifecycle.initialize();
			const members = DEFAULT_LIMITS.roomListMembersPerRoom;
			// Four rooms of `members` registered members each: none with status
			// state; each with two live waking registrations and a room mute
			// (neither read by a listing); a mix (a third with push, a tenth
			// muted, one in thirty invisible, one in fifty with no status); and
			// the worst case, every member with a chosen status and a mute and a
			// full set of registrations.
			const populations = ['none', 'push', 'mixed', 'worst'] as const;
			state.storage.transactionSync(() => {
				for (const population of populations) {
					for (let index = 0; index < members; index += 1) {
						const userId = `${population}-${String(index).padStart(3, '0')}`;
						state.storage.sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms) VALUES (?, ?, ?, 'registered', 0, 0)", userId, `handle-${userId}`, userId);
						state.storage.sql.exec('INSERT INTO memberships (room_id, user_id) VALUES (?, ?)', population, userId);
						const register = (count: number, wake: (registration: number) => number) => {
							for (let registration = 0; registration < count; registration += 1) {
								state.storage.sql.exec(
									'INSERT INTO push_subscriptions (user_id, url, p256dh, auth, wake, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
									userId, `https://push.example.net/${userId}/${registration}`, 'p', 'a', wake(registration), clock.now() - registration, clock.now() - registration,
								);
							}
						};
						if (population === 'push') {
							register(2, () => 3);
							state.storage.sql.exec('INSERT INTO room_mutes (user_id, room_id, mute_until_ms) VALUES (?, ?, ?)', userId, population, clock.now() + HOUR);
						}
						if (population === 'mixed' && index % 3 === 0) register(2, () => 3);
						if (population === 'mixed' && (index % 10 === 0 || index % 30 === 1 || index % 50 === 7)) {
							const status = index % 30 === 1 ? 'invisible' : index % 50 === 7 ? '' : 'online';
							state.storage.sql.exec('INSERT INTO user_status (user_id, status, mute_until_ms) VALUES (?, ?, ?)', userId, status, index % 10 === 0 ? clock.now() + HOUR : null);
						}
						if (population === 'worst') {
							state.storage.sql.exec("INSERT INTO user_status (user_id, status, mute_until_ms) VALUES (?, 'dnd', ?)", userId, clock.now() + HOUR);
							register(PUSH_POLICY!.subscriptionsPerUser, (registration) => registration === 0 ? 3 : 0);
						}
					}
				}
			});
			// Rows written behind the store's back: start from nothing kept.
			(sqliteOf(store) as unknown as { memberCache: Map<string, unknown> }).memberCache.clear();
			const listing: Record<string, { plain: Cost; status: Cost; perMember: number }> = {};
			for (const population of populations) {
				(sqliteOf(store) as unknown as { memberCache: Map<string, unknown> }).memberCache.clear();
				const beforePlain = snapshot(store);
				store.rooms.members([population], members, clock.now());
				const plain = costSince(store, beforePlain);
				(sqliteOf(store) as unknown as { memberCache: Map<string, unknown> }).memberCache.clear();
				const beforeStatus = snapshot(store);
				store.rooms.members([population], members, clock.now(), undefined, true);
				const status = costSince(store, beforeStatus);
				expectWithinReserve(plain);
				expectWithinReserve(status);
				listing[population] = { plain, status, perMember: (status.observed.reads - plain.observed.reads) / members };
			}
			// Status adds nothing for members without a `user_status` row, whatever
			// else they hold, and one read at worst, against the two each costs already.
			expect(listing.none.perMember).toBeLessThanOrEqual(0.05);
			expect(listing.push.perMember).toBeLessThanOrEqual(0.05);
			expect(listing.worst.perMember).toBeLessThanOrEqual(1.05);

			// A listing again within memberCacheMs reads nothing and reserves nothing.
			store.rooms.members(['mixed'], members, clock.now(), undefined, true);
			const beforeReuse = snapshot(store);
			const reused = store.rooms.members(['mixed'], members, clock.now(), undefined, true);
			const reuse = costSince(store, beforeReuse);
			expect(reuse.observed).toEqual({ reads: 0, writes: 0, operations: 0 });
			expect(reuse.reserved.reads).toBe(0);
			// Each member carries the status they chose: `online` without a row.
			const chosen = (userId: string) => reused.get('mixed')!.find((member) => member.user_id === userId)!.choice;
			expect([chosen('mixed-000'), chosen('mixed-001'), chosen('mixed-002'), chosen('mixed-007')]).toEqual(['online', 'invisible', 'online', '']);
			// Without status, a different listing.
			const beforePlainAgain = snapshot(store);
			store.rooms.members(['mixed'], members, clock.now(), undefined, false);
			expect(costSince(store, beforePlainAgain).observed.reads).toBeGreaterThan(0);
			// Any write to what a listing read ends the reuse.
			store.accounts.register({
				userId: 'writer', name: cleanName('Writer'), userHandle: 'writer-handle', now: clock.now(), ipKey: 'writer-ip',
				credential: { credentialId: 'writer-credential', userId: 'writer', publicKey: 'key', counter: 0 },
			});
			const beforeWrite = snapshot(store);
			store.rooms.members(['mixed'], members, clock.now(), undefined, true);
			const afterWrite = costSince(store, beforeWrite);
			expect(afterWrite.observed.reads).toBeGreaterThan(2 * members);
			// And so does time: past memberCacheMs it is read again.
			const beforeExpiry = snapshot(store);
			store.rooms.members(['mixed'], members, clock.now() + MINUTE, undefined, true);
			expect(costSince(store, beforeExpiry).observed.reads).toBeGreaterThan(2 * members);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			return { listing, reuse };
		});
		console.info('accounting-member-status', JSON.stringify(result));
	});

	it('keeps a 50-record history page across record kinds within its reservation', async () => {
		const stub = env.DEMO.getByName('accounting-history-cardinality-v2');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(), clock);
			store.lifecycle.initialize();
			const totalRows = 180;
			const kinds = ['message', 'reactions', 'room'] as const;
			state.storage.transactionSync(() => {
				state.storage.sql.exec('DELETE FROM records');
				for (let index = 1; index <= totalRows; index += 1) {
					const kind = kinds[index % 3];
					const record = kind === 'room'
						? { room_id: 'general', log_id: `${index}`, title: `General ${index}` }
						: kind === 'reactions'
							? { log_id: `${index}`, message_id: '3', room_id: 'general', reactions: [{ from: { user_id: 'reactor' }, emojis: ['👍'] }] }
							: { message_id: `${index}`, log_id: `${index}`, room_id: 'general', from: { user_id: 'history-user' }, body: { text: `history ${index}`, format: 'plain', embeds: [] } };
					state.storage.sql.exec(
						'INSERT INTO records (room_id, log_id, commit_ms, kind, record_json) VALUES (?, ?, ?, ?, ?)',
						'general', index, clock.now() + index, kind, JSON.stringify(record),
					);
				}
				state.storage.sql.exec('UPDATE rooms SET created_log_id = 1, record_log_id = 1, latest_log_id = ? WHERE room_id = ?', totalRows, 'general');
				state.storage.sql.exec('UPDATE log_state SET last_log_id = ?, history_floor = 1, last_commit_ms = ?', totalRows, clock.now() + totalRows);
			});

			const before = snapshot(store);
			const page = sqliteOf(store).historyLog.historyPage({ roomId: 'general', after: '0', limit: 50, now: clock.now() });
			const cost = costSince(store, before);
			expect((page.rooms?.length ?? 0) + messagesOf(page).length + (page.reactions?.length ?? 0)).toBe(50);
			expect(page.rooms).toHaveLength(17);
			expect(page.reactions).toHaveLength(17);
			expect(messagesOf(page)).toHaveLength(16);
			expect(page.more).toBe(true);
			expect(page.first_log_id).toBe('1');
			expect(page.last_log_id).toBe('50');
			expectWithinReserve(cost);
			return { ...cost, first: page.first_log_id, last: page.last_log_id, more: page.more };
		});
		console.info('accounting-history-cardinality', JSON.stringify(result));
	});

	it('calibrates a move that re-logs the maximum reaction sets', async () => {
		const stub = env.DEMO.getByName('accounting-move-reactions-v1');
		const config = defaultStoreConfig({
			// The calibrated per-message and per-user ceilings, not the defaults.
			reactionUsersPerMessage: 64,
			reactionEmojisPerUser: 16,
			guestPostsPerMinute: 1_000,
			ipPostsPerMinute: 1_000,
			globalPostsPerMinute: 1_000,
		});
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, config, clock);
			store.lifecycle.initialize();
			const identity = (userId: string) => ({ user_id: userId, name: cleanName('n'.repeat(config.maxNameBytes)) });
			const created = store.messages.commit({
				userId: 'mover', ipKey: 'move-ip', requestId: 'target', method: 'message', now: clock.now(),
				params: { room_id: 'general', body: { text: 'moving' } }, identity: identity('mover'),
			});
			const messageId = created.result.message_id;
			// Sixteen distinct 64-byte emoji strings per user.
			const emojis = Array.from({ length: 16 }, (_, index) => `${String.fromCodePoint(0x1F600 + index)}${'x'.repeat(60)}`);
			let reactionCost: Cost | undefined;
			for (let index = 0; index < 64; index += 1) {
				const before = snapshot(store);
				store.messages.commit({
					userId: `reactor-${index}`, ipKey: `react-ip-${index}`, requestId: `react-${index}`, method: 'reactions', now: clock.now(),
					params: { message_id: messageId, emojis }, identity: identity(`reactor-${index}`),
				});
				const cost = costSince(store, before);
				expectWithinReserve(cost);
				if (!reactionCost || cost.observed.writes >= reactionCost.observed.writes) reactionCost = cost;
			}
			const thread = store.messages.commit({
				userId: 'mover', ipKey: 'move-ip', requestId: 'thread', method: 'room_set', now: clock.now(),
				params: { parent_room_id: 'general', title: 'Destination' }, identity: identity('mover'),
			});
			const beforeMove = snapshot(store);
			const moved = store.messages.commit({
				userId: 'mover', ipKey: 'move-ip', requestId: 'move', method: 'message', now: clock.now(),
				params: { message_id: messageId, room_id: thread.result.room_id, body: { text: 'moved' } }, identity: identity('mover'),
			});
			const move = costSince(store, beforeMove);
			expect(moved.broadcasts.map((record) => record.method)).toEqual(['message', 'reactions']);
			expect((moved.broadcasts[1].params.reactions as unknown[]).length).toBe(64);
			const recordBytes = new TextEncoder().encode(JSON.stringify(moved.broadcasts[1].params)).byteLength;
			expectWithinReserve(move);
			// The re-logged record still fits one history response.
			const page = sqliteOf(store).historyLog.historyPage({ roomId: String(thread.result.room_id), after: '0', limit: 50, now: clock.now() });
			expect(page.reactions?.[0].reactions).toHaveLength(64);
			expect(recordBytes).toBeLessThan(config.maxHistoryResponseBytes);
			return { reaction: reactionCost, move, recordBytes };
		});
		console.info('accounting-move-reactions', JSON.stringify(result));
	});

	it('calibrates default costs for maximum snapshots, repeated edits, and a UTC midnight double burst', async () => {
		const stub = env.DEMO.getByName('accounting-default-calibration-v1');
		const config = defaultStoreConfig();
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const midnight = (Math.floor(Date.now() / DAY) + 2) * DAY;
			const clock = new FakeClock(midnight - 20_000);
			const store = openStore(state, config, clock);
			store.lifecycle.initialize();
			const { costs, measure, measureFailure } = costLog(store);
			const maximumText = 'x'.repeat(config.maxTextBytes);
			// Preserve a large extension field as part of the snapshot so this
			// calibration reaches the snapshot ceiling instead of measuring only
			// the body-text limit; the rest of the snapshot is about 250 bytes.
			const maximumExtensions = { ext: { padding: 'p'.repeat(config.maxSnapshotBytes - config.maxTextBytes - 342) } };
			const first = measure('maximum snapshot create', () => store.messages.commit(messageInput(clock, 'calibration-user', maximumText, 'maximum-create', undefined, maximumExtensions)));
			const messageId = first.result.message_id as string | undefined;
			expect(messageId).toBeTruthy();
			const snapshotBytes = JSON.stringify(first.message).length;
			expect(snapshotBytes).toBeGreaterThan(config.maxSnapshotBytes - 512);
			expect(snapshotBytes).toBeLessThanOrEqual(config.maxSnapshotBytes);

			// Five accepted operations fit the default anonymous minute window. The
			// sixth is intentionally rejected before the UTC rollover.
			for (let index = 0; index < 4; index += 1) {
				clock.set(midnight - 19_000 + index * 1_000);
				measure(`maximum snapshot edit pre-midnight ${index + 1}`, () => store.messages.commit(messageInput(clock, 'calibration-user', maximumText, `maximum-edit-pre-${index}`, messageId, maximumExtensions)));
			}
			clock.set(midnight - 15_000);
			const rejected = measureFailure('sixth pre-midnight post', () => store.messages.commit(messageInput(clock, 'calibration-user', 'must be rejected', 'pre-midnight-rejected')));
			expectRetryAfter(rejected);

			for (let index = 0; index < 5; index += 1) {
				clock.set(midnight + 61_000 + index * 1_000);
				measure(`post-midnight burst ${index + 1}`, () => store.messages.commit(messageInput(clock, 'calibration-user', maximumText, `maximum-create-post-${index}`, undefined, maximumExtensions)));
			}

			for (let group = 0; group < 2; group += 1) {
				const start = midnight + 130_000 + group * 61_000;
				for (let index = 0; index < 4; index += 1) {
					clock.set(start + index * 1_000);
					measure(`maximum snapshot edit group ${group + 1}.${index + 1}`, () => store.messages.commit(messageInput(clock, 'calibration-user', maximumText, `maximum-edit-${group}-${index}`, messageId, maximumExtensions)));
				}
			}

			// Maximum snapshots fill a history response before its record limit,
			// so the 18 accepted transitions span pages.
			const accepted: ReturnType<typeof messagesOf> = [];
			let page = sqliteOf(store).historyLog.historyPage({ roomId: 'general', limit: 50, now: clock.now() });
			accepted.push(...messagesOf(page));
			while (page.more && page.first_log_id) {
				page = sqliteOf(store).historyLog.historyPage({ roomId: 'general', limit: 50, before: page.first_log_id, now: clock.now() });
				accepted.push(...messagesOf(page));
			}
			// As the store holds it: a principal's row is written at most once a minute.
			const limiter = sqliteOf(store).admission.limiterDay('post', guestsPrincipal('audit-ip'), clock.now());
			expect(new Set(accepted.map((entry) => entry.log_id)).size).toBe(18);
			expect(limiter.posts_day).toBe(13);
			expect(limiter.day).toBe(new Date(clock.now()).toISOString().slice(0, 10));
			for (const operation of costs) {
				expect(operation.withinReserve, `${operation.label} exceeded its reservation`).toBe(true);
			}
			return {
				midnight,
				snapshotBytes,
				acceptedTransitions: new Set(accepted.map((entry) => entry.log_id)).size,
				postDay: limiter,
				maximumObservedReads: Math.max(...costs.map((operation) => operation.observed.reads)),
				maximumObservedWrites: Math.max(...costs.map((operation) => operation.observed.writes)),
				costs,
			};
		});
		console.info('accounting-default-calibration', JSON.stringify(result));
	});

	it('keeps the maintenance reserve available after foreground quota exhaustion', async () => {
		const stub = env.DEMO.getByName('accounting-maintenance-reserve-v1');
		// Tiny ceilings are used only for deterministic exhaustion. All row-cost
		// estimates and maintenance ceilings remain the deployment defaults.
		const config = defaultStoreConfig({
			guestPostsPerMinute: 1_000,
			guestPostsPerDay: 1_000,
			ipPostsPerMinute: 1_000,
			ipPostsPerDay: 1_000,
			globalPostsPerMinute: 1_000,
			globalPostsPerDay: 1_000,
			// The ceiling is intentionally small, but the accepted count is
			// discovered by the real reservation path rather than mirroring a
			// particular mutation-cost constant.
			foregroundReadsPerDay: 1_000,
			foregroundWritesPerDay: 1_000,
			...ONE_DAY_RETENTION,
		});
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, config, clock);
			store.lifecycle.initialize();
			const foregroundDay = new Date(clock.now()).toISOString().slice(0, 10);
			let acceptedMutations = 0;
			// Mutations are charged what they actually wrote, so more fit.
			for (let index = 0; index < 200; index += 1) {
				try {
					store.messages.commit(messageInput(clock, 'maintenance-user', `accepted-${index}`, `maintenance-${index}`));
					acceptedMutations += 1;
				} catch (candidate) {
					expectRetryAfter(candidate);
					break;
				}
			}
			expect(acceptedMutations).toBeGreaterThanOrEqual(2);
			let error: unknown;
			try {
				store.messages.commit(messageInput(clock, 'maintenance-user', 'foreground exhausted', 'maintenance-final'));
			} catch (candidate) {
				error = candidate;
			}
			expectRetryAfter(error);
			const beforeCleanup = sqliteOf(store).storageAccounting();
			clock.set(clock.now() + DAY + HOUR + 1);
			// One run deletes what its reservation covers; posts cost few enough rows that more were accepted than that.
			const cleanup = store.lifecycle.runCleanup(clock.now());
			for (let run = 0; run < 10; run += 1) {
				// The next batch is due a moment after the last.
				clock.set(clock.now() + MINUTE);
				const next = store.lifecycle.runCleanup(clock.now());
				if (!next.deleted_records && !next.deleted_messages) break;
				cleanup.deleted_records += next.deleted_records;
				cleanup.deleted_messages += next.deleted_messages;
				cleanup.history_floor = next.history_floor;
			}
			const afterCleanup = sqliteOf(store).storageAccounting();
			const maintenanceDay = new Date(clock.now()).toISOString().slice(0, 10);
			const budgetRows = state.storage.sql.exec<{
				day: string;
				foreground_writes: number;
				maintenance_writes: number;
			}>('SELECT day, foreground_writes, maintenance_writes FROM resource_budgets WHERE day IN (?, ?) ORDER BY day', foregroundDay, maintenanceDay).toArray();
			const foregroundBudget = budgetRows.find((row) => row.day === foregroundDay);
			const maintenanceBudget = budgetRows.find((row) => row.day === maintenanceDay);
			// Every accepted create plus the seeded general room record.
			expect(cleanup.deleted_records).toBe(acceptedMutations + 1);
			expect(cleanup.deleted_messages).toBe(acceptedMutations);
			expect(BigInt(cleanup.history_floor)).toBeGreaterThan(1n);
			expect(foregroundBudget?.foreground_writes).toBeGreaterThan(0);
			expect(foregroundBudget?.foreground_writes).toBeLessThanOrEqual(config.foregroundWritesPerDay);
			expect(maintenanceBudget?.maintenance_writes).toBeGreaterThan(0);
			expect(afterCleanup.writes - beforeCleanup.writes).toBeGreaterThan(0);
			return { cleanup, acceptedMutations, foregroundBudget, maintenanceBudget, observedCleanup: diffAccounting(afterCleanup, beforeCleanup) };
		});
		console.info('accounting-maintenance-reserve', JSON.stringify(result));
	});

	it('reads read receipts only for private rooms of at most 10 members, within their reservation however large the room', async () => {
		const stub = env.DEMO.getByName('accounting-read-receipts-room-size-v1');
		await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(), clock);
			store.lifecycle.initialize();
			const sql = state.storage.sql;
			const fill = (roomId: string, count: number) => {
				for (let index = 0; index < count; index += 1) sql.exec('INSERT INTO memberships (room_id, user_id) VALUES (?, ?)', roomId, `m${String(index).padStart(3, '0')}`);
			};
			// 150 members, most without a cursor and the first ten invisible with one: too large, and read within budget.
			fill('private_large', 150);
			for (let index = 0; index < 10; index += 1) {
				const userId = `m${String(index).padStart(3, '0')}`;
				sql.exec('INSERT INTO read_cursors (user_id, room_id, message_id) VALUES (?, ?, ?)', userId, 'private_large', 100 + index);
				sql.exec("INSERT OR REPLACE INTO user_status (user_id, status) VALUES (?, 'invisible')", userId);
			}
			sql.exec('INSERT INTO read_cursors (user_id, room_id, message_id) VALUES (?, ?, ?)', 'm020', 'private_large', 220);
			// Ten members: the lister (m001) left out, the invisible ones (m000 to m009) too, m009's visible twin shows.
			fill('private_ten', 10);
			sql.exec("DELETE FROM user_status WHERE user_id = 'm009'");
			sql.exec('INSERT INTO read_cursors (user_id, room_id, message_id) VALUES (?, ?, ?)', 'm009', 'private_ten', 309);
			sql.exec('INSERT INTO read_cursors (user_id, room_id, message_id) VALUES (?, ?, ?)', 'm001', 'private_ten', 301);
			// Eleven members: too large.
			fill('private_eleven', 11);
			const found = store.reads.roomCursors(['private_large', 'private_ten', 'private_eleven'], 'm001', clock.now());
			expect([...found]).toEqual([['private_ten', [['m009', '309']]]]);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	// The 2026-11-01 overrun: `room_list` `not_joined` read every public
	// thread under a reservation sized for the 17 top-level rooms.
	it('reads the top-level rooms within their reservation however many threads there are', async () => {
		const stub = env.DEMO.getByName('accounting-top-level-rooms-v1');
		await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(), clock);
			store.lifecycle.initialize();
			state.storage.transactionSync(() => {
				const room = (roomId: string, parent: string | null, logId: number) => state.storage.sql.exec(
					`INSERT INTO rooms (room_id, parent_room_id, created_log_id, record_log_id, latest_log_id, fields_json, created_ms, updated_ms)
					 VALUES (?, ?, ?, ?, ?, '{}', ?, ?)`,
					roomId, parent, logId, logId, logId, clock.now(), clock.now(),
				);
				// Every created top-level room, and more threads than the cap allows: the scan reads them all.
				for (let index = 1; index <= 16; index += 1) room(`top-${index}`, null, clock.now() + index);
				for (let index = 1; index <= 120; index += 1) room(`thread-${index}`, 'general', clock.now() + 100 + index);
			});
			const ids = store.rooms.topLevelIds(clock.now());
			expect(ids).toHaveLength(17);
			expect(ids[0]).toBe('general');
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('finds an avatar upload within its reservation however many files its owner uploaded', async () => {
		const stub = env.DEMO.getByName('accounting-avatar-scan-v1');
		await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig({ uploads: { ...UPLOAD_POLICY!, mediaOrigin: 'https://media.test' } }), clock);
			store.lifecycle.initialize();
			const sql = state.storage.sql;
			const upload = (key: string, purpose: string, uploadState: string) => sql.exec(
				`INSERT INTO uploads (upload_key, owner_id, purpose, message_id, embed_id, state, bytes, write_expires_ms, expires_ms, created_ms)
				 VALUES (?, 'heavy', ?, NULL, NULL, ?, 1024, ?, ?, ?)`,
				key, purpose, uploadState, clock.now() + HOUR, clock.now() + 7 * DAY, clock.now(),
			);
			state.storage.transactionSync(() => {
				sql.exec("INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms) VALUES ('heavy', 'heavy', 'Heavy', 'registered', 0, 0)");
				// As many uploads as one owner can hold (Store.uploadsPerOwner: the
				// daily cap over the longest retention, its lag and a day), and an avatar.
				const policy = UPLOAD_POLICY!;
				const days = Math.ceil((Math.max(policy.fileRetentionSeconds, policy.avatarRetentionSeconds) + policy.lifecycleLagSeconds) / 86_400) + 1;
				for (let index = 0; index < days * policy.uploadsPerUserDay - 2; index += 1) upload(`f/file-${index}`, 'file', 'done');
				upload('a/old', 'avatar', 'done');
				upload('a/new', 'avatar', 'writing');
			});
			const replaced = store.uploads!.finish({ key: 'a/new', ok: true, bytes: 512, contentType: 'image/png' }, clock.now());
			expect(replaced.accepted).toBe(true);
			expect(replaced.deletedUploads).toEqual(['a/old']);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			expect(store.uploads!.clearAvatar({ userId: 'heavy', now: clock.now() })).toEqual({ changed: true, deletedUploads: ['a/new'] });
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('finds the server avatar upload within its reservation however many admins started one', async () => {
		const stub = env.DEMO.getByName('accounting-server-avatar-scan-v1');
		await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig({ uploads: { ...UPLOAD_POLICY!, mediaOrigin: 'https://media.test' } }), clock);
			store.lifecycle.initialize();
			const sql = state.storage.sql;
			const upload = (key: string, uploadState: string) => sql.exec(
				`INSERT INTO uploads (upload_key, owner_id, purpose, message_id, embed_id, state, bytes, write_expires_ms, expires_ms, created_ms)
				 VALUES (?, '~server', 'server', NULL, NULL, ?, 1024, ?, ?, ?)`,
				key, uploadState, clock.now() + HOUR, clock.now() + 30 * DAY, clock.now(),
			);
			state.storage.transactionSync(() => {
				// Each admin's own daily limit charges what they start, so three admins leave 60 pending for the server.
				for (let index = 0; index < 3 * UPLOAD_POLICY!.uploadsPerUserDay; index += 1) upload(`a/pending-${index}`, 'writing');
				upload('a/server-old', 'done');
			});
			expect(store.uploads!.finish({ key: 'a/pending-0', ok: true, bytes: 512, contentType: 'image/png' }, clock.now()).deletedUploads).toEqual(['a/server-old']);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			expect(store.server.clearAvatar(clock.now()).deletedUploads).toEqual(['a/pending-0']);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('finds idle bots within the reservation however many are idle', async () => {
		const stub = env.DEMO.getByName('accounting-idle-bots-v1');
		await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(), clock);
			store.lifecycle.initialize();
			state.storage.transactionSync(() => {
				for (let index = 0; index < 60; index += 1) {
					state.storage.sql.exec(
						"INSERT INTO identities (user_id, user_handle, name, tier, created_ms, updated_ms, roles_json) VALUES (?, '', 'Bot', 'bot', 1, ?, '[\"bot\"]')",
						`bot-${index}`, 1 + index,
					);
				}
				state.storage.sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('identity_count', '60')");
			});
			const sweep = { before: clock.now(), limit: 4, intervalMs: DAY, graceMs: HOUR };
			// The first sweep only schedules the next, a grace later.
			expect(store.accounts.idleBots({ now: clock.now(), ...sweep })).toEqual([]);
			clock.set(clock.now() + 2 * HOUR);
			expect(store.accounts.idleBots({ now: clock.now(), ...sweep })).toEqual(['bot-0', 'bot-1', 'bot-2', 'bot-3']);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
		});
	});

	it('measures every Store reservation boundary used by runtime operations', async () => {
		const stub = env.DEMO.getByName('accounting-operation-matrix-v1');
		const config = defaultStoreConfig({ push: { ...PUSH_POLICY! } });
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, config, clock);
			store.lifecycle.initialize();
			const { costs, measure, measureAsync, measureFailure } = costLog(store);

			measure('auth attempt reservation', () => store.admission.reserveAuthAttempt({ ipKey: 'matrix-auth', now: clock.now() }));
			measure('frame reservation', () => store.admission.reserveFrames({ ipKey: 'matrix-frame-ip', now: clock.now(), count: 1 }));
			measure('frame block', () => store.admission.reserveFrames({ ipKey: 'matrix-block-ip', now: clock.now(), count: DEFAULT_LIMITS.frameLease }));
			measure('guest number block', () => store.admission.reserveGuestNumbers(DEFAULT_LIMITS.guestNumberBlock, clock.now()));
			measure('connection admission reservation', () => store.admission.reserveConnection({ ipKey: 'matrix-connection-ip', now: clock.now() }));
			measure('identity registration', () => store.accounts.register({
				userId: 'matrix-user',
				name: cleanName('Matrix user'),
				userHandle: 'matrix-handle',
				credential: { credentialId: 'matrix-credential', userId: 'matrix-user', publicKey: 'matrix-public-key', counter: 0 },
				now: clock.now(),
				ipKey: 'matrix-registration-ip',
			}));
			measure('credential lookup', () => store.credentials.get('matrix-credential'));
			measure('identity lookup', () => store.accounts.get('matrix-user'));
			measure('identity count', () => sqliteOf(store).countIdentities());
			measure('credential IDs lookup', () => store.credentials.idsForUser('matrix-user'));
			measure('credential counter update', () => store.credentials.updateCounter('matrix-credential', 1));
			const subscription = { userId: 'matrix-user', url: 'https://push.example.net/matrix', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22), pushId: 'p'.repeat(64) };
			measure('push subscription register', () => store.push!.register({ ...subscription, now: clock.now() }));
			measure('push subscription register again, unchanged', () => store.push!.register({ ...subscription, now: clock.now() }));
			expect(measure('push wake claim', () => store.push!.claim({ senderId: 'matrix-sender', roomId: 'general', candidates: [{ userId: 'matrix-user', reasons: WAKE_SCOPES.mentions }], now: clock.now() })).subscriptions).toHaveLength(1);
			const unsubscribed = Array.from({ length: 31 }, (_, index) => `matrix-unsubscribed-${index}`);
			expect(measure('push wake claim, 31 unsubscribed candidates first', () => store.push!.claim({ senderId: 'matrix-sender', roomId: 'matrix-room', candidates: [...unsubscribed, 'matrix-user'].map((userId) => ({ userId, reasons: WAKE_SCOPES.mentions })), now: clock.now() })).subscriptions).toHaveLength(1);
			measure('push registrations clear', () => store.push!.clearSubscriptions('matrix-other', clock.now()));
			measure('gone push subscription forget', () => store.push!.forgetSubscriptions([{ userId: subscription.userId, url: subscription.url, p256dh: subscription.p256dh }], clock.now()));

			const identity = { user_id: 'matrix-user', name: cleanName('Matrix user'), tier: 'registered' as const };
			const create = measure('message create', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-post-ip', requestId: 'matrix-message', method: 'message', now: clock.now(),
				params: { room_id: 'general', body: { text: 'matrix message', format: 'plain' } }, identity,
			}));
			measure('deduplicated mutation retry', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-post-ip', requestId: 'matrix-message', method: 'message', now: clock.now(),
				params: { room_id: 'general', body: { text: 'matrix message', format: 'plain' } }, identity,
			}));
			const messageId = create.result.message_id as string;
			expect(measure('push reply author lookup', () => store.messages.author(messageId, clock.now()))).toBe('matrix-user');
			store.push!.register({ ...subscription, now: clock.now() });
			expect(measure('push wake claim for a reply', () => store.push!.claim({ senderId: 'matrix-replier', roomId: 'matrix-reply-room', candidates: [{ userId: 'matrix-user', reasons: WAKE_SCOPES.replies }], now: clock.now() })).subscriptions).toHaveLength(1);
			// The unread count the claims kept on the recipient counter, zeroed as the user comes back: written once, then nothing.
			measure('push unread clear', () => store.push!.clearUnread('matrix-user', clock.now()));
			measure('push unread clear, already zero', () => store.push!.clearUnread('matrix-user', clock.now()));
			// A sign-in zeroes it in the reservation that reads the user's status and mutes.
			store.push!.claim({ senderId: 'matrix-replier', roomId: 'matrix-unread-room', candidates: [{ userId: 'matrix-user', reasons: WAKE_SCOPES.mentions }], now: clock.now() });
			expect(measure('status inputs at sign-in, zeroing unread', () => store.reads.statusInputs('matrix-user', clock.now()))).toEqual({ choice: 'online', roomMutes: [], unreadZeroed: true });
			expect(state.storage.sql.exec("SELECT uploads_day FROM principal_limits WHERE scope = 'push_recipient' AND principal_key = 'user:matrix-user'").one().uploads_day).toBe(0);
			// A change of the count that is not a message's (trigger `unread`): the user's registration range, then the two counters charged.
			expect(measure('push unread claim, no registration with unread', () => store.push!.claimUnread({ userId: 'matrix-user', rounds: 1, now: clock.now() })).holds).toBe(false);
			store.push!.register({ ...subscription, wake: WAKE_SCOPES.mentions | WAKE_SCOPES.unread, now: clock.now() });
			expect(measure('push unread claim, four rounds', () => store.push!.claimUnread({ userId: 'matrix-user', rounds: 4, now: clock.now() })).rounds).toBe(4);
			// A moderator who kept `joined`: the read each message makes for them, and their claim (role and membership checked).
			store.accounts.register({
				userId: 'matrix-mod', name: cleanName('Matrix mod'), userHandle: 'matrix-mod-handle', now: clock.now(), ipKey: 'matrix-mod-ip',
				credential: { credentialId: 'matrix-mod-credential', userId: 'matrix-mod', publicKey: 'matrix-public-key', counter: 0 },
			});
			store.accounts.setRole({ userId: 'matrix-mod', role: 'mod', on: true, now: clock.now() });
			measure('push subscription register, keeping joined', () => store.push!.register({ ...subscription, userId: 'matrix-mod', wake: WAKE_SCOPES.joined, now: clock.now() }));
			expect(measure('push joined wakers', () => store.push!.joinedWakers(clock.now()))).toEqual(['matrix-mod']);
			expect(measure('push wake claim for joined', () => store.push!.claim({ senderId: 'matrix-sender', roomId: 'general', candidates: [{ userId: 'matrix-mod', reasons: WAKE_SCOPES.joined }], now: clock.now() })).subscriptions).toHaveLength(1);
			measure('reaction set', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-react-ip', requestId: 'matrix-react', method: 'reactions', now: clock.now(),
				params: { message_id: messageId, emojis: ['👍', '🎉'] }, identity,
			}));
			const threadId = measure('thread room create', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-thread-ip', requestId: 'matrix-thread', method: 'room_set', now: clock.now(),
				params: { parent_room_id: 'general', title: 'Matrix thread', description: 'What the matrix measures' }, identity,
			})).result.room_id as string;
			measure('thread room update', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-thread-ip', requestId: 'matrix-thread-update', method: 'room_set', now: clock.now(),
				params: { room_id: threadId, title: 'Matrix thread renamed', ext: { demo: true } }, identity,
			}));
			const membership = (join: boolean) => store.rooms.changeMembership({ userId: 'matrix-user', ipKey: 'matrix-member-ip', roomId: threadId, join, now: clock.now() });
			expect(measure('registered room leave', () => membership(false)).changed).toBe(true);
			expect(measure('registered room join', () => membership(true)).rooms).toEqual(['general', threadId]);
			// A guest's join or leave stores nothing but is charged as a post: the first creates its limiter rows, the next finds them cached.
			const guestMembership = () => store.rooms.chargeGuestMembership({ ipKey: 'matrix-guest-ip', now: clock.now() });
			measure('guest room join (creates its limiter rows)', guestMembership);
			measure('guest room leave (limiter rows cached)', guestMembership);
			const empty = measureFailure('empty new message', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-post-ip', requestId: 'matrix-empty', method: 'message', now: clock.now(),
				params: { body: { text: '' } }, identity,
			}));
			expect(empty instanceof StoreError && empty.code).toBe('invalid_params');
			measure('message move with reactions', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-post-ip', requestId: 'matrix-move', method: 'message', now: clock.now(),
				params: { message_id: messageId, room_id: threadId, body: { text: 'matrix moved', format: 'plain' } }, identity,
			}));
			measure('registered name mutation', () => store.messages.commit({
				userId: 'matrix-user', ipKey: 'matrix-nick-ip', requestId: 'matrix-nick', method: 'me', now: clock.now(),
				params: { name: 'Matrix renamed' }, identity,
			}));
			measure('history page', () => sqliteOf(store).historyLog.historyPage({ roomId: 'general', limit: 50, now: clock.now() }));
			// With the quota: the first page creates the user's and the IP's limiter rows; the next, within a minute, writes neither.
			const charged = () => sqliteOf(store).historyLog.history({ roomId: 'general', limit: 50, now: clock.now(), userId: 'matrix-reader', ipKey: 'matrix-reader-ip' });
			measure('charged history page, a new user and IP', charged);
			measure('charged history page, again within a minute', charged);
			measure('room record lookup', () => sqliteOf(store).getRoomState());
			measure('room join lookup', () => store.rooms.get(threadId));
			measure('room listing', () => store.rooms.list(clock.now()));
			measure('room members (general and one thread)', () => store.rooms.members(['general', threadId], DEFAULT_LIMITS.roomListMembersPerRoom, clock.now()));
			measure('room members with status (general and one thread)', () => store.rooms.members(['general', threadId], DEFAULT_LIMITS.roomListMembersPerRoom, clock.now(), undefined, true));
			expect(measure('status inputs at sign-in, nothing stored', () => store.reads.statusInputs('matrix-user', clock.now()))).toEqual({ choice: 'online', roomMutes: [] });
			measure('mute set', () => store.accounts.setMute({ userId: 'matrix-user', untilMs: clock.now() + 3_600_000, now: clock.now() }));
			measure('status set', () => store.accounts.setStatus({ userId: 'matrix-user', choice: 'dnd', now: clock.now() }));
			// A close's seen, settled by the store: written when none (or an old one) is stored, else the stored one standing.
			expect(measure('seen settled, written', () => store.reads.settleSeen({ userId: 'matrix-user', at: clock.now(), now: clock.now() }))).toBe(clock.now());
			expect(measure('seen settled, the stored one standing', () => store.reads.settleSeen({ userId: 'matrix-user', at: clock.now() + 60_000, now: clock.now() }))).toBe(clock.now());
			expect(measure('push wake claim, dnd and muted', () => store.push!.claim({ senderId: 'matrix-sender', roomId: threadId, candidates: [{ userId: 'matrix-user', reasons: WAKE_SCOPES.mentions }], now: clock.now() }))).toEqual({ subscriptions: [], skipped: 0 });
			measure('room mute set', () => store.reads.setRoomMute({ userId: 'matrix-user', roomId: 'general', untilMs: clock.now() + 60_000, now: clock.now() }));
			expect(measure('status inputs at sign-in, status, mute and one room mute', () => store.reads.statusInputs('matrix-user', clock.now()))).toEqual({ choice: 'dnd', muteUntil: clock.now() + 3_600_000, roomMutes: [{ roomId: 'general', untilMs: clock.now() + 60_000 }] });
			store.accounts.setStatus({ userId: 'matrix-user', choice: 'online', now: clock.now() });
			store.accounts.setMute({ userId: 'matrix-user', untilMs: null, now: clock.now() });
			// Choosing invisible records seen with the status, in one reservation
			// and transaction, when the stored one is older than
			// SEEN_WRITE_GRANULARITY_MS; a sign-in reads it with the identity row.
			// (The change is dated past the stored seen's 10 minutes, so it writes.)
			const later = clock.now() + SEEN_WRITE_GRANULARITY_MS + 1;
			expect(measure('status set to invisible, with seen', () => store.accounts.setStatus({ userId: 'matrix-user', choice: 'invisible', seenAt: later, now: clock.now() }))).toEqual({ changed: true, seen: later });
			expect(store.reads.statusInputs('matrix-user', clock.now())).toEqual({ choice: 'invisible', roomMutes: [{ roomId: 'general', untilMs: clock.now() + 60_000 }] });
			expect(store.accounts.get('matrix-user')?.seen).toBe(later);
			// A seen for a user with no identity row writes no row.
			expect(measure('seen settled, unknown user', () => store.reads.settleSeen({ userId: 'matrix-nobody', at: clock.now(), now: clock.now() }))).toBeUndefined();
			store.accounts.setStatus({ userId: 'matrix-user', choice: 'online', now: clock.now() });
			// Within SEEN_WRITE_GRANULARITY_MS of the stored seen, the store
			// decides it stands, from the identity row it reads anyway: the
			// status alone is written.
			expect(measure('status set to invisible, the stored seen standing', () => store.accounts.setStatus({ userId: 'matrix-user', choice: 'invisible', seenAt: later + 60_000, now: clock.now() }))).toEqual({ changed: true, seen: later });
			expect(store.accounts.get('matrix-user')?.seen).toBe(later);
			store.accounts.setStatus({ userId: 'matrix-user', choice: 'online', now: clock.now() });
			// The thread's parent is muted: a wake for the thread is silenced by it, but for a mention.
			expect(measure('push wake claim, the thread\'s parent muted', () => store.push!.claim({ senderId: 'matrix-sender', roomId: threadId, candidates: [{ userId: 'matrix-user', reasons: WAKE_SCOPES.replies }], now: clock.now() }))).toEqual({ subscriptions: [], skipped: 0 });
			// The most room mutes a user may hold: the sign-in reads them all.
			state.storage.transactionSync(() => {
				for (let index = 1; index < MAX_ROOM_MUTES_PER_USER; index += 1) {
					state.storage.sql.exec('INSERT INTO room_mutes (user_id, room_id, mute_until_ms) VALUES (?, ?, ?)', 'matrix-user', `muted-${String(index).padStart(3, '0')}`, index % 2 ? MUTE_FOREVER : clock.now() + 30_000);
				}
			});
			expect(measure('status inputs at sign-in, 100 room mutes', () => store.reads.statusInputs('matrix-user', clock.now())).roomMutes).toHaveLength(MAX_ROOM_MUTES_PER_USER);
			expect(measure('room mute set past the cap, refused', () => store.reads.setRoomMute({ userId: 'matrix-user', roomId: 'one-too-many', untilMs: MUTE_FOREVER, now: clock.now() }))).toEqual({ changed: false, refused: true });
			clock.set(clock.now() + 60_001);
			// Half the mutes ran out: they go, and their place is free.
			expect(measure('room mute expiry, 50 of 100 ran out', () => store.reads.expireRoomMutes('matrix-user', clock.now())).expired).toHaveLength(MAX_ROOM_MUTES_PER_USER / 2);
			measure('room mute clear', () => store.reads.setRoomMute({ userId: 'matrix-user', roomId: 'muted-001', untilMs: null, now: clock.now() }));
			state.storage.sql.exec("DELETE FROM room_mutes WHERE user_id = 'matrix-user'");
			// Read cursors (§4.6): a membership probe and an upsert each, a row and no index.
			const read = String(create.result.message_id);
			measure('read cursor written, new', () => store.reads.saveCursors({ userId: 'matrix-user', cursors: [['general', read]], now: clock.now() }));
			measure('read cursor written, moved', () => store.reads.saveCursors({ userId: 'matrix-user', cursors: [['general', String(Number(read) + 1)]], now: clock.now() }));
			measure('read cursor written, not past the one kept', () => store.reads.saveCursors({ userId: 'matrix-user', cursors: [['general', read]], now: clock.now() }));
			measure('read cursor written, a room not joined', () => store.reads.saveCursors({ userId: 'matrix-user', cursors: [['matrix-not-joined', read]], now: clock.now() }));
			expect(measure('read cursors at a listing', () => store.reads.cursors('matrix-user', clock.now()))).toEqual(new Map([['general', String(Number(read) + 1)]]));
			// Read receipts: a private room's members joined to their cursors, by primary key.
			const privateRoom = String(store.messages.mutate({
				userId: 'matrix-user', ipKey: 'matrix-ip', requestId: 'matrix-private', method: 'room_set', now: clock.now(), identity: { user_id: 'matrix-user' }, params: { private: true },
			}).result.room_id);
			store.reads.saveCursors({ userId: 'matrix-user', cursors: [[privateRoom, read]], now: clock.now() });
			expect(measure('read receipts at a listing, one private room', () => store.reads.roomCursors([privateRoom], 'matrix-other', clock.now()))).toEqual(new Map([[privateRoom, [['matrix-user', read]]]]));
			measure('room member count (read receipts, live)', () => store.rooms.memberCount(privateRoom, clock.now()));
			clock.set(clock.now() + DAY + HOUR + 1);
			measure('cleanup', () => store.lifecycle.runCleanup(clock.now()));
			await measureAsync('alarm scheduling', () => store.lifecycle.scheduleAlarm(clock.now() + 1_000, clock.now()));

			expect(create.result.message_id).toBeTruthy();
			expect(costs).toHaveLength(72);
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			return { costs };
		});
		console.info('accounting-operation-matrix', JSON.stringify(result));
		for (const operation of result.costs) {
			expect(operation.withinReserve, `${operation.label} exceeded its reservation`).toBe(true);
		}
	});

	it('records actual SQLite query plans for history, cleanup, room listing, dedup, and limiter paths', async () => {
		const stub = env.DEMO.getByName('accounting-query-plans-v2');
		const result = await runInDurableObject(stub, async (_instance, state) => {
			const clock = new FakeClock(futureUtcNoon());
			const store = openStore(state, defaultStoreConfig(), clock);
			store.lifecycle.initialize();
			for (let index = 0; index < 4; index += 1) {
				store.messages.commit(messageInput(clock, 'plan-user', `plan-${index}`, `plan-${index}`));
			}
			const sql = state.storage.sql;
			const plans = {
				history: explain(sql, `EXPLAIN QUERY PLAN
					SELECT room_id, log_id, kind, record_json FROM records
					WHERE room_id = ? AND log_id >= ? AND log_id <= ?
					ORDER BY log_id ASC LIMIT ?`, 'general', 1, Number.MAX_SAFE_INTEGER, 21),
				cleanup: explain(sql, `EXPLAIN QUERY PLAN
					SELECT log_id, commit_ms FROM records INDEXED BY records_log_idx
					WHERE log_id >= ? ORDER BY log_id LIMIT ?`, 1, 100),
				cleanupDelete: explain(sql, `EXPLAIN QUERY PLAN
					SELECT room_id, log_id FROM records INDEXED BY records_log_idx
					WHERE log_id < ? ORDER BY log_id LIMIT ?`, 100, 100),
				// State goes with the record it points at: a primary-key probe each, the message's and each named set's.
				messageExpiry: explain(sql, 'EXPLAIN QUERY PLAN DELETE FROM message_state WHERE message_id = ? AND latest_log_id = ?', '1', 1),
				reactionExpiry: explain(sql, 'EXPLAIN QUERY PLAN DELETE FROM reaction_state WHERE message_id = ? AND user_id = ? AND log_id = ?', '1', 'plan-user', 1),
				pushWake: explain(sql, `EXPLAIN QUERY PLAN SELECT url, p256dh, auth, push_id, wake FROM push_subscriptions
					WHERE user_id = ? AND wake != 0 AND updated_ms >= ? ORDER BY updated_ms DESC LIMIT ?`, 'plan-user', 0, 5),
				moveReactions: explain(sql, 'EXPLAIN QUERY PLAN SELECT message_id, user_id, log_id, from_json, emojis_json, first_log_id FROM reaction_state WHERE message_id = ? AND log_id >= ? ORDER BY first_log_id, log_id, user_id LIMIT ?', '1', 1, 32),
				roomListing: explain(sql, `EXPLAIN QUERY PLAN
					SELECT room_id, fields_json FROM rooms ORDER BY created_log_id ASC LIMIT ?`, 101),
				dedupExpiry: explain(sql, 'EXPLAIN QUERY PLAN SELECT user_id, request_id FROM accepted_requests WHERE expires_ms <= ? ORDER BY expires_ms ASC LIMIT ?', clock.now(), 100),
				limiterExpiry: explain(sql, 'EXPLAIN QUERY PLAN SELECT scope, principal_key FROM principal_limits WHERE updated_ms < ? ORDER BY updated_ms ASC LIMIT ?', clock.now() - DAY, 100),
				roomMembers: explain(sql, `EXPLAIN QUERY PLAN
					SELECT m.user_id, i.name FROM memberships m LEFT JOIN identities i ON i.user_id = m.user_id
					WHERE m.room_id = ? ORDER BY m.user_id LIMIT ?`, 'general', 100),
				roomMembersWithStatus: explain(sql, `EXPLAIN QUERY PLAN
					SELECT m.user_id, i.name, s.status
					FROM memberships m LEFT JOIN identities i ON i.user_id = m.user_id LEFT JOIN user_status s ON s.user_id = m.user_id
					WHERE m.room_id = ? ORDER BY m.user_id LIMIT ?`, 'general', 100),
				roomMuteProbe: explain(sql, 'EXPLAIN QUERY PLAN SELECT mute_until_ms FROM room_mutes WHERE user_id = ? AND room_id IN (?, ?) AND mute_until_ms > ? LIMIT 1', 'plan-user', 'general', 'thread', 0),
				roomMuteRange: explain(sql, 'EXPLAIN QUERY PLAN SELECT room_id, mute_until_ms FROM room_mutes WHERE user_id = ? ORDER BY room_id LIMIT ?', 'plan-user', 100),
				userRooms: explain(sql, `EXPLAIN QUERY PLAN
					SELECT m.room_id FROM memberships m INDEXED BY memberships_user_idx
					JOIN rooms r ON r.room_id = m.room_id
					WHERE m.user_id = ? ORDER BY r.created_log_id LIMIT ?`, 'plan-user', 101),
			};
			return { plans, databaseSize: store.ops.databaseSize() };
		});
		console.info('accounting-query-plans', JSON.stringify(result));
		// Tables keyed by text or composite keys are WITHOUT ROWID (schema 10): their lookups name the primary key.
		expect(result.plans.history.some((detail) => /SEARCH records USING PRIMARY KEY/i.test(detail))).toBe(true);
		expect(result.plans.cleanup.some((detail) => /records_log_idx/i.test(detail))).toBe(true);
		expect(result.plans.cleanupDelete.some((detail) => /records_log_idx/i.test(detail))).toBe(true);
		expect(result.plans.messageExpiry.some((detail) => /SEARCH message_state USING PRIMARY KEY \(message_id=\?\)/i.test(detail))).toBe(true);
		expect(result.plans.reactionExpiry.some((detail) => /SEARCH reaction_state USING PRIMARY KEY \(message_id=\? AND user_id=\?\)/i.test(detail))).toBe(true);
		// A wake reads one user's registrations by their primary key, at most `subscriptionsPerUser`, sorted after.
		expect(result.plans.pushWake.some((detail) => /SEARCH push_subscriptions USING PRIMARY KEY \(user_id=\?\)/i.test(detail))).toBe(true);
		expect(result.plans.moveReactions.some((detail) => /SEARCH reaction_state USING/i.test(detail))).toBe(true);
		// The rooms table is capped at the thread ceiling plus `general`, so the listing scans it.
		expect(result.plans.roomListing.some((detail) => /SCAN rooms/i.test(detail))).toBe(true);
		expect(result.plans.dedupExpiry.some((detail) => /accepted_requests.*expiry|expiry.*accepted_requests/i.test(detail))).toBe(true);
		expect(result.plans.limiterExpiry.some((detail) => /principal_limits_updated_idx/i.test(detail))).toBe(true);
		expect(result.plans.roomMembers.some((detail) => /SEARCH m USING PRIMARY KEY \(room_id=\?\)/i.test(detail))).toBe(true);
		expect(result.plans.roomMembers.some((detail) => /TEMP B-TREE/i.test(detail))).toBe(false);
		expect(result.plans.userRooms.some((detail) => /memberships_user_idx/i.test(detail))).toBe(true);
		// Status adds one primary-key lookup of `user_status`, and nothing of push registrations.
		expect(result.plans.roomMembersWithStatus.some((detail) => /SEARCH s USING PRIMARY KEY \(user_id=\?\)/i.test(detail))).toBe(true);
		expect(result.plans.roomMembersWithStatus.some((detail) => /push_subscriptions/i.test(detail))).toBe(false);
		expect(result.plans.roomMembersWithStatus.some((detail) => /TEMP B-TREE/i.test(detail))).toBe(false);
		// A wake's room mute check is two primary-key probes; a sign-in's read is one key range, in order.
		expect(result.plans.roomMuteProbe.some((detail) => /SEARCH room_mutes USING PRIMARY KEY \(user_id=\? AND room_id=\?\)/i.test(detail))).toBe(true);
		expect(result.plans.roomMuteRange.some((detail) => /SEARCH room_mutes USING PRIMARY KEY \(user_id=\?\)/i.test(detail))).toBe(true);
		expect(result.plans.roomMuteRange.some((detail) => /TEMP B-TREE/i.test(detail))).toBe(false);
	});
});
