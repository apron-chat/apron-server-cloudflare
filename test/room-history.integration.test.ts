/*
 * Per-room history (`/room limit`, `/room clear`; src/store/room-history.ts)
 * at the store: a limit applies a cleanup interval after it is set, counts
 * in the hot log's budget, and is trimmed to once the hot log passes that
 * budget; a room and its threads share it; it may be turned off before it
 * applies, and a room's floor never goes back. A clear hides a room's
 * history at once and deletes it in batches, the room staying. Neither a
 * limited room's records nor those below a floor are copied below the hot
 * log.
 */

import { expect, it } from "vitest";
import type { StoreConfig, StoreMutationInput, Store } from "../src/store";
import { sqliteOf } from "../src/store/open";
import { type HeadStore, storeHead } from "../src/store/history";
import type { ChatRecord } from "../src/history/records";
import { BY_AGE, errorCode, messagesOf, type TestClock, withStore as withNamedStore } from "./helpers/store";

const DAY_MS = 86_400_000;
/** History by count: ten records, each cleanup keeping all ten, once a day. */
const BY_COUNT: Partial<StoreConfig> = { historyHotRecords: 10, retentionMs: 0, cleanupThresholdPercent: 100, cleanupIntervalMs: DAY_MS };

const withStore = <T>(name: string, config: Partial<StoreConfig>, fn: Parameters<typeof withNamedStore<T>>[2]) =>
	withNamedStore(`room-history-${name}`, config, fn);

const identity = { user_id: "poster", name: "Poster" };

function input(clock: TestClock, requestId: string, method: StoreMutationInput["method"], params: Record<string, unknown>): StoreMutationInput {
	// A system write (as a mirror's copies are): no posting limits.
	return { userId: "poster", ipKey: "poster-ip", requestId, method, now: clock.value, params, identity, system: true };
}

/** Posts `count` messages in `roomId`, a second apart; their log IDs. */
function post(store: Store, clock: TestClock, count: number, roomId = "general", label = "m"): string[] {
	return Array.from({ length: count }, (_, index) => {
		clock.value += 1_000;
		const result = store.messages.mutate(input(clock, `${label}-${roomId}-${index}-${clock.value}`, "message", { room_id: roomId, body: { format: "plain", text: `${label} ${index}` } }));
		return result.message!.log_id as string;
	});
}

const records = (state: DurableObjectState, roomId: string) =>
	Number(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM records WHERE room_id = ?", roomId).one().count);

const page = (store: Store, clock: TestClock, roomId = "general") =>
	messagesOf(sqliteOf(store).historyLog.historyPage({ roomId, after: "0", limit: 50, now: clock.value })).map((entry) => entry.log_id);

it("keeps a limited room to about its limit from a cleanup interval on, trimmed once the hot log passes its budget", async () => {
	await withStore("limit", BY_COUNT, (store, clock, state) => {
		const set = store.rooms.setHistoryLimit({ roomId: "general", limit: 5, now: clock.value });
		expect(set).toEqual({ limit: 5, since: clock.value + DAY_MS });
		expect(store.rooms.historySetting("general", clock.value)).toEqual(set);
		post(store, clock, 20);
		// Not applying yet: nothing is trimmed, and nothing is left out of a backup.
		expect(store.lifecycle.trimRoomHistory(clock.value).did_work).toBe(false);
		expect(records(state, "general")).toBe(21);
		expect(store.rooms.limited(clock.value)).toEqual([]);

		clock.value += DAY_MS;
		expect(store.rooms.limited(clock.value)).toEqual(["general"]);
		// A new instance knows no count: the first commit has the alarm count it.
		const logs = post(store, clock, 1);
		expect(store.lifecycle.roomTrimDue(clock.value)).toBe(true);
		const trimmed = store.lifecycle.trimRoomHistory(clock.value);
		// 22 records, past the budget of 10 and the limit's 5: the room keeps its newest 5.
		expect(trimmed.did_work).toBe(true);
		expect(trimmed.changed_rooms).toEqual(["general"]);
		expect(records(state, "general")).toBe(5);
		const kept = page(store, clock);
		expect(kept).toHaveLength(5);
		expect(kept[kept.length - 1]).toBe(logs[0]);
		expect(store.rooms.get("general", clock.value)!.history_log_id).toBe(kept[0]);
		expect(store.lifecycle.roomTrimDue(clock.value)).toBe(false);

		// Turned off, the floor stays: history_log_id never goes back.
		expect(store.rooms.setHistoryLimit({ roomId: "general", limit: null, now: clock.value })).toEqual({ floor: Number(kept[0]) });
		expect(store.rooms.get("general", clock.value)!.history_log_id).toBe(kept[0]);
	});
});

it("trims a room's threads with it, and removes a thread whose whole log went", async () => {
	await withStore("threads", BY_COUNT, (store, clock, state) => {
		clock.value += 1_000;
		const thread = store.messages.commit(input(clock, "thread", "room_set", { parent_room_id: "general", title: "Old thread" })).result.room_id as string;
		post(store, clock, 2, thread, "t");
		store.rooms.setHistoryLimit({ roomId: "general", limit: 5, now: clock.value });
		clock.value += DAY_MS;
		post(store, clock, 12);
		expect(store.lifecycle.roomTrimDue(clock.value)).toBe(true);
		const trimmed = store.lifecycle.trimRoomHistory(clock.value);
		expect(trimmed.changed_rooms).toEqual(["general", thread]);
		expect(trimmed.removed_rooms).toEqual([thread]);
		expect(records(state, thread)).toBe(0);
		expect(store.rooms.get(thread, clock.value)).toBeNull();
		expect(records(state, "general")).toBe(5);
	});
});

it("refuses a limit without a count-based hot log, on a thread, and past what the hot log may hold", async () => {
	await withStore("by-age", BY_AGE, (store, clock) => {
		expect(errorCode(() => store.rooms.setHistoryLimit({ roomId: "general", limit: 5, now: clock.value }))).toBe("invalid_params");
	});
	await withStore("refusals", BY_COUNT, (store, clock) => {
		clock.value += 1_000;
		const thread = store.messages.commit(input(clock, "thread", "room_set", { parent_room_id: "general", title: "A thread" })).result.room_id as string;
		expect(errorCode(() => store.rooms.setHistoryLimit({ roomId: thread, limit: 5, now: clock.value }))).toBe("invalid_params");
		expect(errorCode(() => store.rooms.setHistoryLimit({ roomId: "nowhere", limit: 5, now: clock.value }))).toBe("invalid_params");
		expect(errorCode(() => store.rooms.setHistoryLimit({ roomId: "general", limit: 1_000_000_000, now: clock.value }))).toBe("invalid_params");
		expect(store.rooms.historySetting("general", clock.value)).toBeUndefined();
	});
});

it("undoes a limit turned off before it applies: nothing is trimmed", async () => {
	await withStore("undo", { ...BY_COUNT, historyHotRecords: 1_000 }, (store, clock, state) => {
		store.rooms.setHistoryLimit({ roomId: "general", limit: 5, now: clock.value });
		post(store, clock, 20);
		expect(store.rooms.setHistoryLimit({ roomId: "general", limit: null, now: clock.value })).toBeUndefined();
		clock.value += 2 * DAY_MS;
		state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = ? WHERE id = 1", clock.value);
		sqliteOf(store).forgetCleanupDue();
		store.lifecycle.runCleanup(clock.value);
		store.lifecycle.trimRoomHistory(clock.value);
		expect(records(state, "general")).toBe(21);
		expect(store.rooms.historySetting("general", clock.value)).toBeUndefined();
	});
});

it("clears a room: its history hidden at once, deleted in batches, the room staying and new posts showing", async () => {
	await withStore("clear", { ...BY_COUNT, historyHotRecords: 1_000 }, (store, clock, state) => {
		post(store, clock, 150);
		expect(store.rooms.clearPreview("general", clock.value)).toEqual({ records: 151, threads: 0, capped: false });
		const cleared = store.rooms.clearHistory({ roomId: "general", now: clock.value });
		expect(cleared.rooms).toEqual(["general"]);
		// Hidden before a record is deleted.
		expect(page(store, clock)).toEqual([]);
		expect(store.rooms.get("general", clock.value)!.history_log_id).toBeNull();
		expect(store.lifecycle.roomTrimDue(clock.value)).toBe(true);
		// A cleanup batch at a time (each record with its state): 151 records take several.
		let steps = 0;
		while (store.lifecycle.trimRoomHistory(clock.value).more) {
			steps += 1;
			clock.value += 1_000;
			expect(store.lifecycle.roomTrimDue(clock.value)).toBe(true);
		}
		expect(steps).toBeGreaterThan(1);
		expect(store.lifecycle.roomTrimDue(clock.value)).toBe(false);
		expect(records(state, "general")).toBe(0);
		expect(Number(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM message_state WHERE room_id = 'general'").one().count)).toBe(0);
		const fresh = post(store, clock, 1);
		expect(page(store, clock)).toEqual(fresh);
		// History starts at the floor the clear set, before the new post.
		expect(store.rooms.get("general", clock.value)!.history_log_id).toBe(String(cleared.floor));
	});
});

it("copies neither a limited room's records nor those below a room's floor to the tiers below", async () => {
	await withStore("copy", { ...BY_COUNT, historyHotRecords: 1_000 }, (store, clock, state) => {
		post(store, clock, 3);
		const all = () => state.storage.sql.exec<{ room_id: string; log_id: number }>("SELECT room_id, log_id FROM records ORDER BY log_id").toArray()
			.map((row) => ({ room_id: row.room_id, log_id: Number(row.log_id) }));
		const sqlite = sqliteOf(store);
		expect(sqlite.historyCopyFilter(all(), clock.value)).toHaveLength(4);
		store.rooms.setHistoryLimit({ roomId: "general", limit: 50, now: clock.value });
		// Not applying yet: copied as before.
		expect(sqlite.historyCopyFilter(all(), clock.value)).toHaveLength(4);
		expect(sqlite.historyCopyFilter(all(), clock.value + DAY_MS)).toEqual([]);
		store.rooms.setHistoryLimit({ roomId: "general", limit: null, now: clock.value });
		store.rooms.clearHistory({ roomId: "general", now: clock.value });
		expect(sqlite.historyCopyFilter(all(), clock.value)).toEqual([]);
		const fresh = post(store, clock, 1);
		expect(sqlite.historyCopyFilter(all(), clock.value).map((row) => String(row.log_id))).toEqual(fresh);
	});
});

it("passes over a run of records the copy leaves out, so a scan is short only where the log ends", async () => {
	// Log IDs 1 to 30: 1 to 25 a limited room's, 26 to 30 another's; the store scans at most 10 at once.
	const log = Array.from({ length: 30 }, (_, index) => ({ room_id: index < 25 ? "limited" : "other", log_id: index + 1, commit_ms: index + 1, kind: "message", record_json: "{}" }));
	const head = storeHead("head", {
		historyScanLimit: 10,
		historyScan: (from: number, limit = 10) => log.filter((record) => record.log_id >= from).slice(0, Math.min(limit, 10)),
		historyCopyFilter: (records: readonly ChatRecord[]) => records.filter((record) => record.room_id !== "limited"),
	} as unknown as HeadStore);
	expect((await head.scan(1, 10)).records.map((record) => record.log_id)).toEqual([26, 27, 28, 29, 30]);
	expect((await head.scan(1, 3)).records.map((record) => record.log_id)).toEqual([26, 27, 28]);
	expect((await head.scan(31, 10)).records).toEqual([]);
});
