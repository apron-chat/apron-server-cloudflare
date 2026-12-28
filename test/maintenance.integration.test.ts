import { describe, expect, it } from "vitest";
import { type Lifecycle, type Messages, openStore, type Store, type StoreConfig, type StoreMutationInput } from "../src/store";
import { chainStateStore } from "../src/history/state";
import { NOT_STALLED } from "../src/history/stall";
import { BY_AGE, expectRetryAfter, messagesOf, RETENTION_MS, withStore as withNamedStore, type TestClock } from "./helpers/store";
import { sqliteOf } from "../src/store/open";
import { cleanName } from "../src/content/user";

const DAY_MS = 86_400_000;

const withStore = <T>(name: string, config: Partial<StoreConfig>, fn: Parameters<typeof withNamedStore<T>>[2]) =>
	withNamedStore(`maintenance-${name}`, { ...BY_AGE, ...config }, fn);

function messageInput(clock: TestClock, requestId: string, text: string): StoreMutationInput {
	return {
		userId: "maintenance-user",
		ipKey: "maintenance-ip",
		requestId,
		method: "message",
		now: clock.value,
		params: { room_id: "general", body: { format: "plain", text } },
		identity: { user_id: "maintenance-user", name: cleanName("Maintenance Tester") },
	};
}

function oneLog(result: ReturnType<Messages["mutate"]>): bigint {
	const value = result.message?.log_id;
	if (value === undefined) throw new Error("mutation did not produce a message record");
	return BigInt(value);
}

function nextUtcDay(value: number): number {
	return (Math.floor(value / DAY_MS) + 1) * DAY_MS;
}

function rowValue<T extends Record<string, SqlStorageValue>>(state: DurableObjectState, query: string, ...bindings: unknown[]): T {
	return state.storage.sql.exec<T>(query, ...bindings).one();
}

it("keeps an early authentication alarm cheap while cleanup is not due", async () => {
	await withStore("early-auth-alarm", {}, async (store, clock, state) => {
		const authDeadline = clock.value + 60_000;
		await store.lifecycle.scheduleAlarm(authDeadline, clock.value);
		expect(await state.storage.getAlarm()).toBe(authDeadline);

		const before = sqliteOf(store).storageAccounting();
		const result = store.lifecycle.runCleanup(authDeadline);
		const after = sqliteOf(store).storageAccounting();
		expect(result.did_work).toBe(false);
		expect(result.next_due_ms).toBeGreaterThan(authDeadline);
		// The early gate reads the maintenance/room rows and reserves its
		// control work; it must not reserve or execute a full 1024-row batch.
		expect(after.reservedReads - before.reservedReads).toBeLessThan(1_024);
		expect(after.reservedWrites - before.reservedWrites).toBeLessThan(1_024);
		expect(after.writes - before.writes).toBeLessThan(100);
		expect(await state.storage.getAlarm()).toBe(authDeadline);
	});
});

it("keeps a full day of empty hourly cleanups below one deletion batch", async () => {
	await withStore("idle-day", { cleanupIntervalMs: 3_600_000 }, (store, clock, state) => {
		// The object seeded its first deadline with the plan's interval; start there.
		clock.value = store.lifecycle.runCleanup(clock.value).next_due_ms - 3_600_000;
		const before = sqliteOf(store).storageAccounting();
		// Stay inside the seeded general record's retention window: this test
		// measures idle hours, not the one expiry of that bootstrap record.
		for (let hour = 0; hour < 23; hour++) {
			clock.value += 3_600_000;
			const cleanup = store.lifecycle.runCleanup(clock.value);
			expect(cleanup.did_work).toBe(false);
			expect(cleanup.next_due_ms).toBe(clock.value + 3_600_000);
		}
		const after = sqliteOf(store).storageAccounting();
		expect(after.reservedWrites - before.reservedWrites).toBeLessThan(1_024);
		expect(after.writes - before.writes).toBeLessThan(200);
		expect(store.ops.accountingStatus().unsafe).toBe(false);
		const maintenance = rowValue<{ cleanup_cursor: number | null; cleanup_cutoff_ms: number | null }>(state,
			"SELECT cleanup_cursor, cleanup_cutoff_ms FROM maintenance WHERE id = 1");
		expect(maintenance).toEqual({ cleanup_cursor: null, cleanup_cutoff_ms: null });
	});
});

it("reuses a known future alarm without spending SQL and still advances earlier deadlines", async () => {
	await withStore("cached-alarm", {}, async (store, clock, state) => {
		const first = clock.value + 30_000;
		await store.lifecycle.scheduleAlarm(first, clock.value);
		const before = sqliteOf(store).storageAccounting();
		for (let attempt = 0; attempt < 100; attempt++) {
			await store.lifecycle.scheduleAlarm(attempt % 2 ? first + 60_000 : undefined, clock.value);
		}
		expect(sqliteOf(store).storageAccounting()).toEqual(before);
		expect(await state.storage.getAlarm()).toBe(first);
		await store.lifecycle.scheduleAlarm(first - 10_000, clock.value);
		expect(await state.storage.getAlarm()).toBe(first - 10_000);
		expect(sqliteOf(store).storageAccounting().writes).toBeGreaterThan(before.writes);

		// A new Store must read durable alarm state rather than assuming a cache
		// survived a wake; its following scheduling requests can reuse that read.
		const restarted = openStore(state, {}, clock.clock);
		restarted.lifecycle.initialize();
		await restarted.lifecycle.scheduleAlarm(undefined, clock.value);
		const afterWake = sqliteOf(restarted).storageAccounting();
		await restarted.lifecycle.scheduleAlarm(undefined, clock.value);
		expect(sqliteOf(restarted).storageAccounting()).toEqual(afterWake);
		clock.value = first;
		restarted.lifecycle.runCleanup(clock.value);
		await restarted.lifecycle.scheduleAlarm(undefined, clock.value);
		expect(await state.storage.getAlarm()).toBeGreaterThan(clock.value);
	});
});

it("defers exhausted cleanup to the next UTC day and schedules one reset alarm", async () => {
	const config = { maintenanceReadsPerDay: 1_100, maintenanceWritesPerDay: 1_100 };
	// The first Store only seeds today's budget and maintenance rows.
	await withStore("maintenance-deferral", config, async (_seeded, clock, state) => {
		const day = new Date(clock.value).toISOString().slice(0, 10);
		const sql = state.storage.sql;
		// Leave only the control reserve available. Reconstructing Store makes
		// the native wake path load this durable budget rather than a stale cache.
		sql.exec(
			"UPDATE resource_budgets SET reads_reserved = 1_068, writes_reserved = 1_068, maintenance_reads = 1_068, maintenance_writes = 1_068 WHERE day = ?",
			day,
		);
		sql.exec("UPDATE maintenance SET next_cleanup_ms = ?, cleanup_cutoff_ms = NULL, cleanup_cursor = NULL WHERE id = 1", clock.value);
		const store = openStore(state, config, clock.clock);
		store.lifecycle.initialize();
		const resetAt = nextUtcDay(clock.value);

		let failure: unknown;
		try {
			store.lifecycle.runCleanup(clock.value);
		} catch (error) {
			failure = error;
		}
		expectRetryAfter(failure);
		const maintenance = rowValue<{ next_cleanup_ms: number }>(state, "SELECT next_cleanup_ms FROM maintenance WHERE id = 1");
		expect(maintenance.next_cleanup_ms).toBe(resetAt);
		expect(sqliteOf(store).budget(clock.value).maintenance_reads).toBe(1_076);
		expect(sqliteOf(store).budget(clock.value).maintenance_writes).toBe(1_076);

		await store.lifecycle.scheduleAlarm(undefined, clock.value);
		expect(await state.storage.getAlarm()).toBe(resetAt);
		// Ordinary scheduling no longer fits in the tiny budget, so it uses its
		// 24-row control reservation exactly once and does not spin at +1s.
		expect(sqliteOf(store).budget(clock.value).maintenance_reads).toBe(1_100);
		expect(sqliteOf(store).budget(clock.value).maintenance_writes).toBe(1_100);
		await store.lifecycle.scheduleAlarm(undefined, clock.value);
		expect(await state.storage.getAlarm()).toBe(resetAt);
	});
});

it("makes repeated cleanup invocations idempotent across due alarms and wakes", async () => {
	await withStore("cleanup-idempotence", { cleanupBatch: 1 }, async (store, clock, state) => {
		// The seeded general room record is the oldest record in the log.
		const generalLog = BigInt(sqliteOf(store).getRoomState().log_id);
		const firstLog = oneLog(store.messages.mutate(messageInput(clock, "idempotent-1", "first")));
		const secondLog = oneLog(store.messages.mutate(messageInput(clock, "idempotent-2", "second")));
		clock.value += RETENTION_MS + 1;

		const seeded = store.lifecycle.runCleanup(clock.value);
		expect(seeded.history_floor).toBe(String(generalLog + 1n));
		expect(seeded.deleted_records).toBe(1);
		clock.value = seeded.next_due_ms + 1;
		const first = store.lifecycle.runCleanup(clock.value);
		expect(first.history_floor).toBe(String(firstLog + 1n));
		expect(first.deleted_records).toBe(1);
		const replay = store.lifecycle.runCleanup(clock.value);
		expect(replay.deleted_records).toBe(0);
		expect(replay.deleted_messages).toBe(0);
		expect(replay.history_floor).toBe(first.history_floor);
		expect(replay.latest_id).toBe(String(secondLog));
		expect(replay.did_work).toBe(false);

		clock.value = first.next_due_ms + 1;
		const continuation = store.lifecycle.runCleanup(clock.value);
		expect(continuation.deleted_records).toBe(1);
		expect(continuation.history_floor).toBe(String(secondLog + 1n));
		const finalReplay = store.lifecycle.runCleanup(clock.value);
		expect(finalReplay.deleted_records).toBe(0);
		expect(finalReplay.history_floor).toBe(continuation.history_floor);
		expect(finalReplay.latest_id).toBe(String(secondLog));
		expect(finalReplay.did_work).toBe(false);
		expect(await state.storage.getAlarm()).toBeNull();
	});
});

it("publishes a floor before a failed physical delete and resumes after restart", async () => {
	await withStore("cleanup-restart", { cleanupBatch: 2 }, (store, clock, state) => {
		const oldLog = oneLog(store.messages.mutate(messageInput(clock, "restart-old", "old message")));
		const head = sqliteOf(store).getRoomState().latest_log_id;
		clock.value += RETENTION_MS + 1;
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = ? WHERE id = 1", clock.value);
		state.storage.sql.exec(`
			CREATE TRIGGER fail_record_delete
			BEFORE DELETE ON records
			BEGIN
				SELECT RAISE(ABORT, 'injected cleanup deletion failure');
			END
		`);

		let failure: unknown;
		try {
			store.lifecycle.runCleanup(clock.value);
		} catch (error) {
			failure = error;
		}
		const floor = oldLog + 1n;
		expect(failure).toBeDefined();
		expect(sqliteOf(store).getRoomState().history_log_id).toBeNull();
		expect(sqliteOf(store).getRoomState().latest_log_id).toBe(head);
		// The seeded general record and the message are both still stored.
		expect(Number(rowValue<{ count: number }>(state, "SELECT COUNT(*) AS count FROM records").count)).toBe(2);
		expect(Number(rowValue<{ count: number }>(state, "SELECT COUNT(*) AS count FROM message_state").count)).toBe(1);
		const hidden = sqliteOf(store).historyLog.history({ roomId: "general", after: 0n, limit: 50, now: clock.value });
		expect(hidden.messages).toBeUndefined();
		expect(hidden.latest_log_id).toBe(head);
		expect(hidden.history_log_id).toBeNull();

		state.storage.sql.exec("DROP TRIGGER fail_record_delete");
		const restarted = openStore(state, { cleanupBatch: 2 }, clock.clock);
		restarted.lifecycle.initialize();
		let last: ReturnType<Lifecycle["runCleanup"]> | undefined;
		for (let run = 0; run < 5; run += 1) {
			clock.value = run === 0 ? clock.value + 1_001 : last!.next_due_ms + 1;
			last = restarted.lifecycle.runCleanup(clock.value);
			if (!last.did_work && last.next_due_ms > clock.value) break;
		}
		expect(last?.history_floor).toBe(String(floor));
		expect(last?.latest_id).toBe(head);
		expect(Number(rowValue<{ count: number }>(state, "SELECT COUNT(*) AS count FROM records").count)).toBe(0);
		expect(Number(rowValue<{ count: number }>(state, "SELECT COUNT(*) AS count FROM message_state").count)).toBe(0);
		expect(messagesOf(sqliteOf(restarted).historyLog.history({ roomId: "general", after: 0n, limit: 50, now: clock.value }))).toEqual([]);
	});
});

it("keeps the latest historyHotRecords records however old, expiring older ones at the next cleanup however young", async () => {
	const byCount: Partial<StoreConfig> = { historyHotRecords: 3, retentionMs: 0, cleanupThresholdPercent: 100 };
	await withStore("retention-count", byCount, (store, clock, state) => {
		// The seeded general room record and five messages: six records, a
		// second apart (the count ends at a commit time, and keeps any record
		// committed in the same millisecond as the last one counted).
		const logs = ["one", "two", "three", "four", "five"].map((text) => {
			clock.value += 1_000;
			return oneLog(store.messages.mutate(messageInput(clock, `count-${text}`, text)));
		});
		const visible = () => messagesOf(sqliteOf(store).historyLog.historyPage({ roomId: "general", after: "0", limit: 50, now: clock.value })).map((entry) => BigInt(entry.log_id));

		// Past the count, an hour old: all but the latest three go at the next
		// cleanup, whatever their age: the general room record and two messages.
		clock.value += 60 * 60 * 1000;
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = ? WHERE id = 1", clock.value);
		const expired = store.lifecycle.runCleanup(clock.value);
		expect(expired.history_floor).toBe(String(logs[1] + 1n));
		expect(expired.deleted_records).toBe(3);
		expect(Number(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records").one().count)).toBe(3);
		expect(visible()).toEqual(logs.slice(2));

		// However old, the latest three stay.
		clock.value += 365 * DAY_MS;
		expect(store.lifecycle.runCleanup(clock.value).deleted_records).toBe(0);
		expect(visible()).toEqual(logs.slice(2));
	});
});

it("tells a save or reaction on a message past the hot floor that it is too old, and one never created that it is unknown", async () => {
	const byCount: Partial<StoreConfig> = { historyHotRecords: 2, retentionMs: 0, cleanupThresholdPercent: 100 };
	await withStore("expired-edit", byCount, (store, clock, state) => {
		const logs = ["one", "two", "three"].map((text) => {
			clock.value += 1_000;
			return oneLog(store.messages.mutate(messageInput(clock, `expired-${text}`, text)));
		});
		// Created first, saved last: its latest record stays, so it stays editable.
		clock.value += 1_000;
		const resaved = { ...messageInput(clock, "resave-first", "first again"), params: { message_id: String(logs[0]), room_id: "general", body: { format: "plain", text: "first again" } } };
		const firstSaved = oneLog(store.messages.mutate(resaved));
		logs.push(firstSaved);
		clock.value += 60 * 60 * 1000;
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = ? WHERE id = 1", clock.value);
		expect(store.lifecycle.runCleanup(clock.value).history_floor).toBe(String(logs[1] + 1n));
		const edit = (messageId: bigint | string, requestId: string) => store.messages.mutate({
			...messageInput(clock, requestId, "edited"), params: { message_id: String(messageId), room_id: "general", body: { format: "plain", text: "edited" } },
		});
		const react = (messageId: bigint, requestId: string) => store.messages.mutate({
			...messageInput(clock, requestId, ""), method: "reactions", params: { message_id: String(messageId), emojis: ["👍"] },
		});
		// No tiers below: what left SQLite is gone.
		expect(() => edit(logs[1], "edit-old")).toThrow("This message is outside of the server's saved history");
		expect(() => react(logs[1], "react-old")).toThrow("This message is outside of the server's saved history");
		// One still kept saves as ever, and so does one created below the floor but saved since.
		expect(oneLog(edit(logs[2], "edit-kept"))).toBeGreaterThan(firstSaved);
		expect(oneLog(edit(logs[0], "edit-resaved"))).toBeGreaterThan(firstSaved);
		// An ID past the floor that no message has is unknown.
		expect(() => edit(BigInt(clock.value) * 1000n, "edit-unknown")).toThrow("message_id refers to a message that is unknown or no longer kept");
	});
});

it("tells a save on a message that left SQLite for the tiers below that it is archived and read-only", async () => {
	const tiered: Partial<StoreConfig> = { tiered: true, historyHotRecords: 2, retentionMs: 0, cleanupThresholdPercent: 100 };
	await withStore("archived-edit", tiered, async (store, clock, state) => {
		const logs = ["one", "two", "three", "four"].map((text) => {
			clock.value += 1_000;
			return oneLog(store.messages.mutate(messageInput(clock, `archived-${text}`, text)));
		});
		clock.value += 2 * DAY_MS;
		await chainStateStore(sqliteOf(store).historyLog.historyStatePort(), "hot").saveLink("hot", { through: Number(logs[1]) });
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1");
		sqliteOf(store).forgetCleanupDue();
		store.lifecycle.runCleanup(clock.value);
		expect(sqliteOf(store).historyLog.historyFloors(clock.value).hot).toBe(Number(logs[1] + 1n));
		const edit = (messageId: bigint, requestId: string) => store.messages.mutate({
			...messageInput(clock, requestId, "edited"), params: { message_id: String(messageId), room_id: "general", body: { format: "plain", text: "edited" } },
		});
		expect(() => edit(logs[0], "edit-archived")).toThrow("This message has been archived and is now read-only");
		expect(oneLog(edit(logs[2], "edit-hot"))).toBeGreaterThan(logs[3]);
	});
});

it("expires records past historyMaxAgeSeconds whatever the count", async () => {
	await withStore("retention-ceiling", { historyHotRecords: 100, retentionMs: 7 * DAY_MS }, (store, clock) => {
		const last = ["old", "older"].map((text) => oneLog(store.messages.mutate(messageInput(clock, `ceiling-${text}`, text)))).at(-1)!;
		clock.value += 8 * DAY_MS;
		const expired = store.lifecycle.runCleanup(clock.value);
		expect(expired.history_floor).toBe(String(last + 1n));
		expect(messagesOf(sqliteOf(store).historyLog.historyPage({ roomId: "general", after: "0", limit: 50, now: clock.value }))).toEqual([]);
	});
});

it("with tiers below, removes records from SQLite only once copied, and keeps the published floor until the chain raises it", async () => {
	const tiered: Partial<StoreConfig> = {
		tiered: true, historyHotRecords: 3, retentionMs: 0, cleanupThresholdPercent: 100,
		guestPostsPerMinute: 1_000, ipPostsPerMinute: 1_000, globalPostsPerMinute: 1_000,
	};
	await withStore("history-floors", tiered, async (store, clock, state) => {
		const general = BigInt(sqliteOf(store).getRoomState().log_id);
		const logs = Array.from({ length: 8 }, (_, index) => {
			clock.value += 1_000;
			return oneLog(store.messages.mutate(messageInput(clock, `tiered-${index}`, `message ${index}`)));
		});
		const hotRecords = () => Number(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records").one().count);
		const due = () => state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1") && sqliteOf(store).forgetCleanupDue();
		clock.value += 2 * DAY_MS;

		// No job yet: no target. Past the count, but nothing copied: nothing leaves, and the job waits.
		expect(sqliteOf(store).historyLog.historyTarget(clock.value)).toBeUndefined();
		const waiting = store.lifecycle.runCleanup(clock.value);
		expect(waiting.deleted_records).toBe(0);
		expect(waiting.next_due_ms).toBe(clock.value + 1_000);
		expect(hotRecords()).toBe(9);

		// The job's target: the first record it keeps. The records below it, oldest first.
		expect(sqliteOf(store).historyLog.historyTarget(clock.value)).toBe(Number(logs[5]));
		const scanned = sqliteOf(store).historyLog.historyScan(Number(general), 100, clock.value).filter((row) => row.log_id < Number(logs[5]));
		expect(scanned.map((row) => BigInt(row.log_id))).toEqual([general, ...logs.slice(0, 5)]);
		const tiers = chainStateStore(sqliteOf(store).historyLog.historyStatePort(), "hot");
		await tiers.saveLink("hot", { through: Number(logs[4]) });
		expect(await tiers.load(["hot", "recent"])).toEqual({
			tiers: [{ floor: 1, target: 1 }, { floor: 1, target: 1 }],
			links: [{ through: Number(logs[4]), delivered: 0, stall: NOT_STALLED }],
		});
		// A failing link from SQLite is kept, for /status and the admins' alert, until it works again.
		const alerted = { kind: "alerted", since: 123, step: "copy", at: 456 } as const;
		await tiers.saveLink("hot", { stall: alerted });
		expect((await tiers.loadLink("hot")).stall).toEqual(alerted);
		await tiers.saveLink("hot", { stall: NOT_STALLED });
		expect((await tiers.loadLink("hot")).stall).toEqual(NOT_STALLED);
		// A tier that takes no rewrites keeps those it is delivered in groups, each under its first seq, in log order, until its floor passes them.
		await tiers.keep("cold", { first: 12, seq: 12, through: 900, rewrites: [{ user: "dee", into: "dee-2" }] });
		await tiers.keep("cold", { first: 3, seq: 3, through: 400, rewrites: [{ user: "cy", into: null, messages: ["m1"] }] });
		await tiers.keep("recent", { first: 5, seq: 5, through: 1, rewrites: [{ user: "zed", into: null }] });
		// A group grows under its key.
		await tiers.keep("cold", { first: 3, seq: 4, through: 400, rewrites: [{ user: "cy", into: null, messages: ["m1"] }, { user: "eve", into: null }] });
		expect((await tiers.kept("cold")).map((entry) => entry.first)).toEqual([3, 12]);
		expect((await tiers.kept("cold"))[0]).toEqual({ first: 3, seq: 4, through: 400, rewrites: [{ user: "cy", into: null, messages: ["m1"] }, { user: "eve", into: null }] });
		await tiers.forgetKept("cold", 500);
		expect((await tiers.kept("cold")).map((entry) => entry.first)).toEqual([12]);
		expect((await tiers.kept("recent")).map((entry) => entry.first)).toEqual([5]);
		await tiers.forgetKept("cold", 1_000);
		await tiers.forgetKept("recent", 2);
		expect(await tiers.kept("cold")).toEqual([]);
		expect(await tiers.kept("recent")).toEqual([]);
		due();
		const moved = store.lifecycle.runCleanup(clock.value);
		expect(moved.deleted_records).toBe(6);
		// The published floor stays where it was: the tier below holds what left.
		expect(moved.history_floor).toBe(moved.previous_floor);
		expect(sqliteOf(store).historyLog.historyFloors(clock.value)).toEqual({ hot: Number(logs[4] + 1n), published: Number(moved.history_floor), latest: Number(logs[7]) });
		expect(hotRecords()).toBe(3);

		// History reads SQLite, and asks the tiers below for what is under it.
		const pending = store.messages.historyAcrossTiers({ roomId: "general", before: String(logs[7] + 1n), limit: 10, now: clock.value });
		if (!("below" in pending)) throw new Error("expected a page that reads the tiers below");
		expect(pending.below).toEqual({ roomIds: ["general"], lower: Number(general), upper: Number(logs[4]), forward: false, limit: 11 });
		const page = pending.assemble([...scanned].reverse());
		expect(messagesOf(page).map((entry) => BigInt(entry.log_id))).toEqual(logs);
		expect(page.more).toBe(false);
		// Without them, SQLite's part alone.
		expect(messagesOf(sqliteOf(store).historyLog.history({ roomId: "general", before: String(logs[7] + 1n), limit: 10, now: clock.value })).map((entry) => BigInt(entry.log_id))).toEqual(logs.slice(5));

		// The chain raises the published floor, never past the hot floor, and makes cleanup due.
		sqliteOf(store).publishHistoryFloor(Number(logs[1]), clock.value);
		expect(sqliteOf(store).logBounds().history_floor).toBe(String(logs[1]));
		sqliteOf(store).publishHistoryFloor(Number(logs[7]), clock.value);
		expect(sqliteOf(store).historyLog.historyFloors(clock.value)).toEqual({ hot: Number(logs[4] + 1n), published: Number(logs[4] + 1n), latest: Number(logs[7]) });
		expect(store.lifecycle.cleanupDue(clock.value)).toBe(true);
		const narrowed = store.messages.historyAcrossTiers({ roomId: "general", before: String(logs[7] + 1n), limit: 10, now: clock.value });
		expect("below" in narrowed).toBe(false);
	});
});

it("forgets the chain's floors, queue, tier and link state once tiers are off, so turning them on again starts at the hot floor", async () => {
	await withStore("history-off", { cleanupIntervalMs: 3_600_000 }, (_store, clock, state) => {
		state.storage.sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('history:published', '5'), ('history:head:through', '7'), ('history:ops', '[]'), ('history:tier:recent', '{}'), ('history:link:hot', '{}'), ('history:export:nightly', '123'), ('historyx', 'kept')");
		const off = openStore(state, { ...BY_AGE, tiered: false, cleanupIntervalMs: 3_600_000 }, clock.clock);
		clock.value += DAY_MS;
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1");
		sqliteOf(off).forgetCleanupDue();
		state.storage.sql.exec("INSERT INTO records (room_id, log_id, commit_ms, kind, record_json) VALUES ('general', 2, 0, 'membership', '{}')");
		off.lifecycle.runCleanup(clock.value);
		// Backups' schedule is no tier's state: it stays.
		expect(state.storage.sql.exec("SELECT key FROM _meta WHERE key LIKE 'history%' ORDER BY key").toArray()).toEqual([{ key: "history:export:nightly" }, { key: "historyx" }]);
		const on = openStore(state, { ...BY_AGE, tiered: true }, clock.clock);
		expect(sqliteOf(on).logBounds().history_floor).toBe(sqliteOf(off).logBounds().history_floor);
	});
});

it("drops SQLite's reaction sets on messages that only a tier below held, for /purge", async () => {
	await withStore("drop-reactions", { guestPostsPerMinute: 1_000, ipPostsPerMinute: 1_000 }, (store, clock, state) => {
		const posted = store.messages.mutate(messageInput(clock, "reacted", "react to me"));
		const messageId = String(posted.result.message_id);
		store.messages.mutate({ ...messageInput(clock, "reaction", ""), method: "reactions", params: { message_id: messageId, emojis: ["👍"] } });
		const count = (sql: string) => Number(state.storage.sql.exec<{ count: number }>(sql).one().count);
		expect(count("SELECT COUNT(*) AS count FROM records WHERE kind = 'reactions'")).toBe(1);
		sqliteOf(store).dropReactionsOn([messageId], clock.value);
		expect(count("SELECT COUNT(*) AS count FROM records WHERE kind = 'reactions'")).toBe(0);
		expect(count("SELECT COUNT(*) AS count FROM reaction_state")).toBe(0);
	});
});

it("keeps cleanupThresholdPercent of historyHotRecords: each daily cleanup trims back to it", async () => {
	const config: Partial<StoreConfig> = {
		historyHotRecords: 10, cleanupThresholdPercent: 50, retentionMs: 0,
		guestPostsPerMinute: 1_000, ipPostsPerMinute: 1_000, globalPostsPerMinute: 1_000,
	};
	await withStore("threshold", config, (store, clock, state) => {
		const count = () => Number(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records").one().count);
		// The general room's record and eight messages: nine, under the limit of 10 but past its 50%.
		for (let index = 0; index < 8; index += 1) {
			clock.value += 1_000;
			store.messages.mutate(messageInput(clock, `threshold-${index}`, `message ${index}`));
		}
		expect(count()).toBe(9);
		// Once the records are old enough, the daily cleanup keeps 5 (50% of 10), not 10.
		clock.value += 2 * DAY_MS;
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1");
		sqliteOf(store).forgetCleanupDue();
		const cleaned = store.lifecycle.runCleanup(clock.value);
		expect(count()).toBe(5);
		// And comes back a day later, not sooner.
		expect(cleaned.next_due_ms).toBe(clock.value + DAY_MS);
	});
});

describe("cleanup at the storage watermark", () => {
	const MIB = 1024 * 1024;
	const pressed: Partial<StoreConfig> = {
		historyHotRecords: 3, retentionMs: 0, cleanupThresholdPercent: 100,
		guestPostsPerMinute: 1_000, ipPostsPerMinute: 1_000, globalPostsPerMinute: 1_000,
	};
	/** Puts the database past its high-water mark, as a flood would: every write is refused until it is under the low one. */
	const overHighWater = (store: Store) => {
		const size = store.ops.databaseSize()!;
		Object.assign(store.ops.config, { storageLowWaterBytes: 1, storageHighWaterBytes: 2, storageHardTargetBytes: size + 64 * MIB });
		return size;
	};
	const scheduleTomorrow = (store: Store, state: DurableObjectState, clock: TestClock) => {
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = ? WHERE id = 1", clock.value + DAY_MS);
		sqliteOf(store).forgetCleanupDue();
	};

	it("starts at once, not at the scheduled time, moves what is past the count, and is not started again for five minutes while the pressure stays", async () => {
		await withStore("pressure-cleanup", pressed, (store, clock, state) => {
			const logs = Array.from({ length: 6 }, (_, index) => {
				clock.value += 1_000;
				return oneLog(store.messages.mutate(messageInput(clock, `flood-${index}`, `flood ${index}`)));
			});
			const records = () => Number(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records").one().count);
			scheduleTomorrow(store, state, clock);
			expect(store.lifecycle.cleanupDue(clock.value)).toBe(false);

			// The next post meets the watermark: refused, and the runtime is told its alarm must come sooner.
			const size = overHighWater(store);
			clock.value += 1_000;
			let error: unknown;
			try { store.messages.mutate(messageInput(clock, "flood-refused", "refused")); } catch (caught) { error = caught; }
			expectRetryAfter(error);
			expect(store.lifecycle.takeAlarmChange()).toBe(true);
			expect(store.lifecycle.takeAlarmChange()).toBe(false);

			// Cleanup is due now, a day before its scheduled time, and moves everything past the latest three.
			expect(store.lifecycle.cleanupDue(clock.value)).toBe(true);
			const relieved = store.lifecycle.runCleanup(clock.value);
			expect(relieved.deleted_records).toBe(4);
			expect(records()).toBe(3);
			expect(messagesOf(sqliteOf(store).historyLog.historyPage({ roomId: "general", after: "0", limit: 50, now: clock.value })).map((entry) => BigInt(entry.log_id))).toEqual(logs.slice(3));

			// Still over the watermark (here, by construction): not due again at the next alarm, only five minutes on, and then it finds nothing to do and leaves the schedule alone.
			expect(store.lifecycle.cleanupDue(clock.value + 1_000)).toBe(false);
			clock.value += 5 * 60_000;
			expect(store.lifecycle.cleanupDue(clock.value)).toBe(true);
			const scheduled = Number(state.storage.sql.exec<{ next: number }>("SELECT next_cleanup_ms AS next FROM maintenance WHERE id = 1").one().next);
			const idle = store.lifecycle.runCleanup(clock.value);
			expect(idle.deleted_records).toBe(0);
			expect(idle.did_work).toBe(false);
			expect(Number(state.storage.sql.exec<{ next: number }>("SELECT next_cleanup_ms AS next FROM maintenance WHERE id = 1").one().next)).toBe(scheduled);
			expect(store.lifecycle.cleanupDue(clock.value + 1_000)).toBe(false);

			// Under the low-water mark, posting resumes and the latch clears: cleanup waits for its schedule again.
			Object.assign(store.ops.config, { storageLowWaterBytes: size * 2, storageHighWaterBytes: size * 3, storageHardTargetBytes: size * 3 + 64 * MIB });
			clock.value += 1_000;
			oneLog(store.messages.mutate(messageInput(clock, "flood-after", "after")));
			expect(store.lifecycle.cleanupDue(clock.value + 10 * 60_000)).toBe(false);
		});
	});

	// The watermark brings only a job's start forward: a job in progress is
	// due at its own next step (its next batch, or its wait on a copy below),
	// however long it waits. An alarm sooner would find nothing to do and be
	// set again at once (an alarm spinning while D1 is off).
	it("with tiers below, removes nothing not yet copied, even under pressure, and never brings a waiting job forward", async () => {
		await withStore("pressure-tiered", { ...pressed, tiered: true }, async (store, clock, state) => {
			const logs = Array.from({ length: 8 }, (_, index) => {
				clock.value += 1_000;
				return oneLog(store.messages.mutate(messageInput(clock, `tiered-flood-${index}`, `flood ${index}`)));
			});
			const records = () => Number(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records").one().count);
			const refused = (requestId: string) => {
				let error: unknown;
				try { store.messages.mutate(messageInput(clock, requestId, "refused")); } catch (caught) { error = caught; }
				expectRetryAfter(error);
			};
			scheduleTomorrow(store, state, clock);
			overHighWater(store);
			clock.value += 1_000;
			refused("tiered-refused");
			expect(store.lifecycle.cleanupDue(clock.value)).toBe(true);

			// The job starts, but nothing is copied below: nothing leaves, and it waits as long as the runtime says the copy takes.
			const wait = 10 * 60_000;
			const waiting = store.lifecycle.runCleanup(clock.value, { copyWaitMs: wait });
			expect(waiting.deleted_records).toBe(0);
			expect(waiting.next_due_ms).toBe(clock.value + wait);
			expect(records()).toBe(9);
			// Past the pressure's five-minute backoff, and refused again meanwhile: still due only at its own next step.
			clock.value += 6 * 60_000;
			expect(store.lifecycle.cleanupDue(clock.value)).toBe(false);
			refused("tiered-refused-again");
			expect(store.lifecycle.cleanupDue(clock.value)).toBe(false);
			clock.value = waiting.next_due_ms;
			expect(store.lifecycle.cleanupDue(clock.value)).toBe(true);

			// Its target is the first record the count keeps; once the chain copied up to it, those go.
			expect(sqliteOf(store).historyLog.historyTarget(clock.value)).toBe(Number(logs[5]));
			await chainStateStore(sqliteOf(store).historyLog.historyStatePort(), "hot").saveLink("hot", { through: Number(logs[4]) });
			const moved = store.lifecycle.runCleanup(clock.value);
			expect(moved.deleted_records).toBe(6);
			expect(records()).toBe(3);
		});
	});
});
