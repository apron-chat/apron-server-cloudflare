/*
 * The history chain inside the running object: ApronDemoServer's Store,
 * chain and alarm over miniflare's local D1 (HISTORY_D1) and R2
 * (HISTORY_BLOB). SQLite keeps 3 records, so a few posts and cleanup alarms
 * move history down. Each test pins something moving it must never do:
 * lose or skip a record, delete one before the tier below holds it, or set
 * the alarm a second away while a copy cannot come.
 *
 * The first test reads D1's `records` table, which every tier here shares,
 * exactly: it runs first, before the others write to it.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { LobbyRooms } from "../../src/lobby-rooms";
import type { HistoryChain } from "../../src/history/chain";
import { buildHistoryChain, historyLayout } from "../../src/history/config";
import type { HistorySchedule } from "../../src/history/schedule";
import { chainStateStore } from "../../src/history/state";
import { type OlderReference, type Store } from "../../src/store";
import type { FederationHost } from "../../src/remote/federation";
import { connect, greeting, request } from "../helpers/socket";
import { expectRetryAfter } from "../helpers/store";
import { sqliteOf } from "../../src/store/open";
import { cleanName } from "../../src/content/user";

const MIB = 1024 * 1024;
const DAY_MS = 86_400_000;
const FAST = { guestPostsPerMinute: 100_000, ipPostsPerMinute: 100_000, globalPostsPerMinute: 100_000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The runtime's parts these tests drive (private members, reached as the tests reach them elsewhere). */
type Runtime = {
	store: Store; config: { limits: Record<string, number> }; history?: HistoryChain;
	runtimeEnv: Record<string, unknown>; d1Held?: boolean; historySchedule: HistorySchedule;
	deadlines: { maintenance: { at?: number; clear(): void } };
	underHistoryLease(holder: { kind: "job"; job: "export" }, fn: () => Promise<void>): Promise<void>;
	d1Missing(): Promise<string | undefined>; historyStatus(now: number): Promise<string[]>; alarm(): Promise<void>;
};

/**
 * Runs `fn` in a fresh object whose SQLite keeps 3 records, its chain built
 * from the bindings as the Worker builds it (D1 keeping `d1Records`, off at
 * 0; the cold tier on R2), with the steps the tests take.
 */
async function inObject(name: string, d1Records: number, fn: (object: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
	await runInDurableObject(env.DEMO.getByName(`${name}-${crypto.randomUUID()}`), async (instance, state) => fn(harness(instance as unknown as Runtime, state, name, d1Records)));
}

function harness(runtime: Runtime, state: DurableObjectState, name: string, d1Records: number) {
	(sqliteOf(runtime.store) as unknown as { config: Record<string, unknown> }).config = { ...runtime.store.ops.config, historyHotRecords: 3, cleanupThresholdPercent: 100, ...FAST };
	runtime.config = { ...runtime.config, limits: { ...runtime.config.limits, historyHotRecords: 3, historyD1Records: d1Records, cleanupThresholdPercent: 100 } };
	const server = `${name}-${Date.now()}`;
	const build = (bindings: Record<string, unknown>) => buildHistoryChain({
		layout: historyLayout(bindings as never, runtime.config.limits as never), limits: runtime.config.limits as never, store: runtime.store.history,
		clock: { now: Date.now }, chunkIndex: (tier) => runtime.store.history.chunkIndex(tier), server,
	});
	runtime.history = build(env as never);
	const sql = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) => state.storage.sql.exec<T>(query, ...bindings).toArray();
	let posted = 0;
	const object = {
		runtime, state,
		/** Posts `count` messages in `roomId`, each its own commit time; their log IDs. */
		async post(count: number, roomId = "general"): Promise<number[]> {
			const ids: number[] = [];
			for (let index = 0; index < count; index += 1, posted += 1) {
				const result = runtime.store.messages.mutate({ userId: "p", ipKey: "ip", requestId: `${name}-${posted}`, method: "message", now: Date.now(), params: { room_id: roomId, body: { format: "plain", text: `m ${posted}` } }, identity: { user_id: "p", name: cleanName("p") } });
				ids.push(Number(result.message!.log_id));
				await sleep(2);
			}
			return ids;
		},
		/** Makes cleanup due now, as its scheduled time or a job's next step would. */
		cleanupNow() {
			state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1");
			sqliteOf(runtime.store).forgetCleanupDue();
		},
		/** Full alarms with cleanup due: copy, delete, trim, publish. */
		async cycles(count: number) {
			for (let round = 0; round < count; round += 1) {
				object.cleanupNow();
				await runtime.alarm();
			}
		},
		/** Skips a running job's one-second pause, so a test need not sleep through it. */
		continueJob() {
			state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1 AND cleanup_cursor IS NOT NULL");
			sqliteOf(runtime.store).forgetCleanupDue();
		},
		scheduleTomorrow() {
			state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = ? WHERE id = 1", Date.now() + DAY_MS);
			sqliteOf(runtime.store).forgetCleanupDue();
		},
		jobRunning: () => sql<{ cursor: number | null }>("SELECT cleanup_cursor AS cursor FROM maintenance WHERE id = 1")[0].cursor !== null,
		hotLogs: () => sql<{ log_id: number }>("SELECT log_id FROM records ORDER BY log_id").map((row) => Number(row.log_id)),
		/** How long after now the next cleanup is due after one alarm with it due, and whether a job waits. */
		async nextCleanupAfterAlarm() {
			object.cleanupNow();
			const before = Date.now();
			await runtime.alarm();
			const row = sql<{ next_cleanup_ms: number; cleanup_cursor: number | null }>("SELECT next_cleanup_ms, cleanup_cursor FROM maintenance WHERE id = 1")[0];
			return { wait: row.next_cleanup_ms - before, waiting: row.cleanup_cursor !== null };
		},
		/** The next deploy has no D1: the chain is built without it, as on a restart. */
		dropD1() {
			runtime.runtimeEnv = { ...runtime.runtimeEnv, HISTORY_D1: undefined };
			runtime.d1Held = undefined;
			runtime.history = build({ ...env, HISTORY_D1: undefined });
		},
		/** Puts the database past its high-water mark and makes a post meet it; the size it had. */
		flood(): number {
			const size = runtime.store.ops.databaseSize()!;
			Object.assign(runtime.store.ops.config, { storageLowWaterBytes: 1, storageHighWaterBytes: 2, storageHardTargetBytes: size + 64 * MIB });
			let error: unknown;
			try { runtime.store.messages.mutate({ userId: "p", ipKey: "ip", requestId: `${name}-refused`, method: "message", now: Date.now(), params: { room_id: "general", body: { format: "plain", text: "refused" } }, identity: { user_id: "p", name: cleanName("p") } }); } catch (caught) { error = caught; }
			expectRetryAfter(error);
			expect(runtime.store.lifecycle.takeAlarmChange()).toBe(true);
			return size;
		},
		/** Under the low-water mark again. */
		relieve(size: number) {
			Object.assign(runtime.store.ops.config, { storageLowWaterBytes: size * 2, storageHighWaterBytes: size * 3, storageHardTargetBytes: size * 3 + 64 * MIB });
		},
		/** Runs alarms and checks none of them finds cleanup due or sets the next alarm to now, and nothing leaves SQLite. */
		async expectNoSpin() {
			const before = object.hotLogs().length;
			const seen: Array<number | null> = [];
			for (let round = 0; round < 5; round += 1) {
				expect(runtime.store.lifecycle.cleanupDue(Date.now())).toBe(false);
				await runtime.alarm();
				const alarm = await state.storage.getAlarm();
				seen.push(alarm === null ? null : alarm - Date.now());
			}
			// Another deadline may stand a moment away, but no alarm is set to now to find cleanup due again.
			for (const delay of seen) expect(delay === null || delay > 100).toBe(true);
			expect(object.hotLogs().length).toBe(before);
		},
		/** The log IDs of a room's messages, read down the whole chain. */
		async messages(roomId: string): Promise<number[]> {
			const page = await runtime.history!.read({ roomIds: [roomId], lower: 1, upper: Number.MAX_SAFE_INTEGER, forward: true, limit: 1_000 });
			return page.filter((record) => record.room_id === roomId && record.kind === "message").map((record) => record.log_id);
		},
	};
	return object;
}

// The tests bind a local D1 database as HISTORY_D1 (wrangler.toml); this
// chain is built without a chunk index, so without the cold tier.
it("moves records past SQLite into D1, serves them in history, applies /purge there, and expires them past D1's own limit", async () => {
	const stub = () => env.DEMO.getByName("public-demo-v1");
	const inD1 = async () => (await env.HISTORY_D1!.prepare("SELECT log_id FROM records ORDER BY log_id").all<{ log_id: number }>()).results.map((row) => String(row.log_id));
	const peer = await connect({ ip: "192.0.2.91" });
	try {
		await greeting(peer);
		expect((await request(peer, "auth", "auth", { scheme: "guest" })).result).toBeDefined();
		const logs = await runInDurableObject(stub(), async (instance, state) => {
			const runtime = instance as unknown as Runtime;
			// Three records in SQLite, four more in D1.
			(sqliteOf(runtime.store) as unknown as { config: Record<string, unknown> }).config = { ...runtime.store.ops.config, historyHotRecords: 3, historyD1Records: 4, cleanupThresholdPercent: 100, ...FAST };
			runtime.config = { ...runtime.config, limits: { ...runtime.config.limits, historyHotRecords: 3, historyD1Records: 4, cleanupThresholdPercent: 100 } };
			// The chain takes its tiers' limits when built.
			runtime.history = buildHistoryChain({ layout: historyLayout(env, runtime.config.limits as never), limits: runtime.config.limits as never, store: runtime.store.history, clock: { now: Date.now } });
			const logs: string[] = [];
			for (let index = 0; index < 10; index += 1) {
				// One sender's message among those D1 will hold, for /purge below.
				const userId = index === 5 ? "archive-victim" : "archive-poster";
				const result = runtime.store.messages.mutate({
					userId, ipKey: "archive-ip", requestId: `archive-${index}`, method: "message", now: Date.now(),
					params: { room_id: "general", body: { format: "plain", text: `message ${index}` } },
					identity: { user_id: userId, name: cleanName(userId) },
				});
				logs.push(String(result.message!.log_id));
				// Each its own commit time: the count ends at one.
				await sleep(3);
			}
			// Cleanup due on each alarm, until it settles: copy, remove, find D1's limit, publish it, trim.
			for (let round = 0; round < 8; round += 1) {
				state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1");
				sqliteOf(runtime.store).forgetCleanupDue();
				await runtime.alarm();
			}
			const hot = state.storage.sql.exec<{ log_id: number }>("SELECT log_id FROM records ORDER BY log_id").toArray().map((row) => String(row.log_id));
			expect(hot).toEqual(logs.slice(7));
			return logs;
		});

		// D1 holds the four newest records that left SQLite; the rest expired.
		expect(await inD1()).toEqual(logs.slice(3, 7));
		const bounds = await runInDurableObject(stub(), (instance) => sqliteOf((instance as unknown as Runtime).store).logBounds());
		expect(bounds.history_floor).toBe(logs[3]);

		// History serves both, newest page first, as one log.
		const ids = (page: { messages: Array<{ log_id: string }> }) => page.messages.map((message) => message.log_id);
		const newest = (await request(peer, "newest", "history", { room_id: "general", limit: 50 })).result;
		expect(ids(newest)).toEqual(logs.slice(3));
		expect(newest.history_log_id).toBe(logs[3]);
		expect(newest.more).toBe(false);
		// Forward from the start: D1's records first.
		const first = (await request(peer, "first", "history", { room_id: "general", after: "0", limit: 2 })).result;
		expect(ids(first)).toEqual(logs.slice(3, 5));
		expect(first.more).toBe(true);
		// A page across the hot floor (`before` includes its own).
		expect(ids((await request(peer, "across", "history", { room_id: "general", before: logs[7], limit: 3 })).result)).toEqual(logs.slice(5, 8));

		// /purge: queued for the link into D1, and applied to pages that read it before D1 has it.
		await runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as Runtime;
			runtime.store.accounts.purge({ userIds: ["archive-victim"] });
			expect(runtime.store.history.rewrites()).toEqual([{ seq: 1, rewrite: { user: "archive-victim", into: null, messages: [] } }]);
			// A tier that finds more of the user's messages adds them to the rewrite, once each; another seq is left alone.
			sqliteOf(runtime.store).historyLog.amendHistoryPurge(1, ["no-such-message", "no-such-message"]);
			sqliteOf(runtime.store).historyLog.amendHistoryPurge(9, ["other"]);
			expect(runtime.store.history.rewrites()).toEqual([{ seq: 1, rewrite: { user: "archive-victim", into: null, messages: ["no-such-message"] } }]);
		});
		expect(await inD1()).toEqual(logs.slice(3, 7));
		const purgedPage = [logs[3], logs[4], ...logs.slice(6)];
		expect(ids((await request(peer, "early", "history", { room_id: "general", limit: 50 })).result)).toEqual(purgedPage);
		// The next full alarm delivers it to D1 (the command asks for one in a second).
		await runInDurableObject(stub(), async (instance, state) => {
			const runtime = instance as unknown as Runtime;
			state.storage.sql.exec("UPDATE maintenance SET next_cleanup_ms = 0 WHERE id = 1");
			sqliteOf(runtime.store).forgetCleanupDue();
			await runtime.alarm();
			expect(runtime.store.history.rewrites()).toEqual([]);
		});
		expect(await inD1()).toEqual([logs[3], logs[4], logs[6]]);
		// /status shows what each holds against its limit.
		const status = await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).historyStatus(Date.now()));
		expect(status).toEqual(["- History in SQLite: 3 / 3 records (100%; cleanup keeps 3)", "- History in D1: 3 / 4 records (75%; cleanup keeps 4)"]);
		expect(ids((await request(peer, "purged", "history", { room_id: "general", limit: 50 })).result)).toEqual(purgedPage);
	} finally { peer.close(); }
});

// SQLite directly above the cold tier (no D1): a copy asks for a whole
// chunk, but SQLite scans at most HISTORY_SCAN_BATCH log IDs at once
// (HistoryTier.scanLimit). The copy must gather the chunk over several scans
// and never take a capped scan for the end of SQLite's records, or cleanup
// trims below the copy marker.
it("loses nothing when SQLite copies straight into the cold tier, and pages every room's messages back down the chain", async () => {
	await inObject("head-to-cold", 0, async (object) => {
		const { runtime } = object;
		const thread = String(runtime.store.messages.mutate({ userId: "p", ipKey: "ip", requestId: "thread", method: "room_set", now: Date.now(), params: { parent_room_id: "general", title: "Long ago" }, identity: { user_id: "p", name: cleanName("p") } }).result.room_id);
		const posted: Record<string, number[]> = { general: [], [thread]: [] };
		for (let index = 0; index < 75; index += 1) {
			posted.general.push(...await object.post(1));
			posted[thread].push(...await object.post(1, thread));
		}
		await object.cycles(12);
		const cold = (await runtime.history!.tiers[1].scan(0, 100_000)).records.map((record) => record.log_id);
		// Something did move down, from both rooms, and every record is in one tier or the other.
		expect(cold.length).toBeGreaterThan(0);
		const held = new Set([...object.hotLogs(), ...cold]);
		for (const [roomId, logs] of Object.entries(posted)) {
			expect(logs.some((id) => cold.includes(id)), roomId).toBe(true);
			expect(logs.filter((id) => !held.has(id)), roomId).toEqual([]);
			// And a page down the chain reads every message, in order.
			expect(await object.messages(roomId), roomId).toEqual(logs);
		}
		// The thread is kept, and listed, however much of its history went down.
		expect(runtime.store.rooms.list(Date.now()).some((room) => room.room_id === thread)).toBe(true);
	});
});

// A reply's `reply_to` must name a message that exists (protocol §3.5.4):
// one history still serves from D1 does, though SQLite no longer holds it.
it("lets a post reply to a message that left SQLite for D1, as history serves it, and still refuses what history doesn't", async () => {
	await inObject("older-reply", 100, async (object) => {
		const { runtime } = object;
		const sqlite = sqliteOf(runtime.store) as unknown as { config: Record<string, unknown> };
		type Older = { olderReference(attachment: Record<string, unknown>, request: Record<string, unknown>): Promise<OlderReference | undefined> };
		const older = (userId: string, params: Record<string, unknown>, tier = "registered") =>
			(runtime as unknown as Older).olderReference({ userId, ipKey: `ip-${userId}`, tier }, { method: "message", id: crypto.randomUUID(), params });
		const post = (userId: string, params: Record<string, unknown>, olderReference?: OlderReference) => runtime.store.messages.mutate({
			userId, ipKey: "ip", requestId: crypto.randomUUID(), method: "message", now: Date.now(),
			params: { room_id: "general", body: { format: "plain", text: "re" }, ...params }, identity: { user_id: userId, name: cleanName(userId) },
			...(olderReference ? { olderReference } : {}),
		});
		const needs = (userId: string, messageId: string, extra: Record<string, unknown> = {}) =>
			runtime.store.messages.needsOlderReference({ messageId, userId, ipKey: `ip-${userId}`, guest: false, ...extra });
		runtime.store.accounts.createInvited({ userId: "mia", name: cleanName("mia"), now: Date.now(), ipKey: "ip" });
		const secret = String(runtime.store.messages.mutate({
			userId: "mia", ipKey: "ip", requestId: crypto.randomUUID(), method: "room_set", now: Date.now(), identity: { user_id: "mia" }, params: { private: true },
		}).result.room_id);
		const hidden = String(post("mia", { room_id: secret }).message!.log_id);
		const victim = Number(post("victim", {}).message!.log_id);
		await sleep(2);
		const [first] = await object.post(6);
		await object.cycles(4);
		expect(object.hotLogs()).not.toContain(first);
		expect(object.hotLogs()).not.toContain(Number(hidden));
		const reply = { reply_to: { message_id: String(first) } };

		// The head alone refuses it, as before; the runtime finds it below, as history does.
		expect(() => post("p", reply)).toThrow(/refers to a message that is unknown or no longer kept/);
		expect(needs("p", String(first))).toBe(true);
		const found = await older("p", reply);
		expect(found).toEqual({ message_id: String(first), room_id: "general", author_id: "p" });
		const answer = post("p", reply, found).message!;
		expect(answer.reply_to).toEqual({ message_id: String(first) });

		// A message the head holds needs nothing from below; a log ID no message was made at finds nothing.
		const newest = Number(post("p", {}).message!.log_id);
		expect(needs("p", String(newest))).toBe(false);
		expect(await older("p", { reply_to: { message_id: String(first + 1) } })).toBeUndefined();

		// Nor does a guest, whose history stops far above, nor an edit that keeps its reply, nor a retry of a post accepted.
		expect(runtime.store.messages.needsOlderReference({ messageId: String(first), userId: "g", ipKey: "ip-g", guest: true })).toBe(false);
		expect(await older("g", reply, "anonymous")).toBeUndefined();
		expect(needs("p", String(first), { editing: answer.message_id })).toBe(false);
		expect(needs("p", String(first), { editing: String(newest) })).toBe(true);
		const retried = crypto.randomUUID();
		runtime.store.messages.mutate({
			userId: "p", ipKey: "ip", requestId: retried, method: "message", now: Date.now(), params: { room_id: "general", body: { format: "plain", text: "re" }, ...reply },
			identity: { user_id: "p", name: cleanName("p") }, olderReference: found,
		});
		expect(needs("p", String(first), { requestId: retried })).toBe(false);

		// A private room's message is found by its room, and answered only there, by its members.
		const hiddenReply = { reply_to: { message_id: hidden } };
		const inSecret = await older("mia", { ...hiddenReply, room_id: secret });
		expect(inSecret).toEqual({ message_id: hidden, room_id: secret, author_id: "mia" });
		expect(() => post("p", hiddenReply, inSecret)).toThrow(/refers to a message that is unknown or no longer kept/);
		expect(() => post("mia", hiddenReply, inSecret)).toThrow(/private room/);
		expect(post("mia", { ...hiddenReply, room_id: secret }, inSecret).message?.reply_to).toEqual({ message_id: hidden });

		// A /purge on its way to D1 drops the message from history at once, and so from what a reply may name.
		expect(await older("p", { reply_to: { message_id: String(victim) } })).toBeDefined();
		runtime.store.accounts.purge({ userIds: ["victim"] });
		expect(await older("p", { reply_to: { message_id: String(victim) } })).toBeUndefined();

		// A lookup below is a history page's read: charged to the history limits, and refused past them.
		Object.assign(sqlite.config, { historyRequestsPerUserMinute: 1, historyBurstPerUser: 1 });
		expect(needs("limited", String(first))).toBe(true);
		let refused: unknown;
		try { needs("limited", String(first)); } catch (error) { refused = error; }
		expectRetryAfter(refused);
		expect(needs("limited", String(newest))).toBe(false);
	});
});

it("with a lobby, finds no message below the hot floor outside it for a waiting account, and keeps lobby replies in the lobby", async () => {
	await inObject("older-lobby", 100, async (object) => {
		const { runtime } = object;
		type Older = { olderReference(attachment: Record<string, unknown>, request: Record<string, unknown>): Promise<OlderReference | undefined> };
		const older = (userId: string, params: Record<string, unknown>) =>
			(runtime as unknown as Older).olderReference({ userId, ipKey: `ip-${userId}`, tier: "registered" }, { method: "message", id: crypto.randomUUID(), params });
		const post = (userId: string, params: Record<string, unknown>, olderReference?: OlderReference) => runtime.store.messages.mutate({
			userId, ipKey: "ip", requestId: crypto.randomUUID(), method: "message", now: Date.now(),
			params: { body: { format: "plain", text: "re" }, ...params }, identity: { user_id: userId, name: cleanName(userId) },
			...(olderReference ? { olderReference } : {}),
		});
		// The poster is a member: with a lobby, a user with no account is a guest, who sees only the lobby.
		runtime.store.accounts.createInvited({ userId: "p", name: cleanName("p"), now: Date.now(), ipKey: "ip" });
		runtime.store.lifecycle.setAccess({ lobby: new LobbyRooms("lobby"), waitingRefused: false });
		runtime.store.rooms.ensureLobby("lobby");
		runtime.store.accounts.register({
			userId: "waiter", name: cleanName("Waiter"), userHandle: "h-waiter", now: Date.now(), ipKey: "ip-waiter",
			credential: { credentialId: "c-waiter", userId: "waiter", publicKey: "AAAA", counter: 0 }, waiting: true, rooms: ["lobby"],
		});
		const [inGeneral] = await object.post(3);
		const [inLobby] = await object.post(3, "lobby");
		await object.post(4);
		await object.cycles(4);
		expect(object.hotLogs()).not.toContain(inGeneral);
		expect(object.hotLogs()).not.toContain(inLobby);
		const general = { reply_to: { message_id: String(inGeneral) } };
		const lobby = { reply_to: { message_id: String(inLobby) } };
		// A waiting account sees the lobby's older messages, and replies to them there; general's are unknown to it.
		const found = await older("waiter", { ...lobby, room_id: "lobby" });
		expect(found).toEqual({ message_id: String(inLobby), room_id: "lobby", author_id: "p" });
		expect(post("waiter", { ...lobby, room_id: "lobby" }, found).message?.reply_to).toEqual(lobby.reply_to);
		const hidden = await older("waiter", { ...general, room_id: "lobby" });
		expect(() => post("waiter", { ...general, room_id: "lobby" }, hidden)).toThrow(/refers to a message that is unknown or no longer kept/);
		// A member's reply in the lobby to general's older message stays out of the lobby; one in general to the lobby's is fine.
		const below = await older("p", { ...general, room_id: "lobby" });
		expect(below).toEqual({ message_id: String(inGeneral), room_id: "general", author_id: "p" });
		expect(() => post("p", { ...general, room_id: "lobby" }, below)).toThrow(/outside the lobby/);
		const fromGeneral = await older("p", { ...lobby, room_id: "general" });
		expect(post("p", { ...lobby, room_id: "general" }, fromGeneral).message?.reply_to).toEqual(lobby.reply_to);
	});
});

it("moves a flood at the storage watermark down to D1 at once, never before D1 holds it, and posting resumes", async () => {
	await inObject("pressure-d1", 1_000, async (object) => {
		const { runtime } = object;
		await object.post(30);
		object.scheduleTomorrow();
		expect(object.hotLogs().length).toBeGreaterThan(30);
		const size = object.flood();

		// The next alarm does the full work: the cleanup the watermark asked for starts though its scheduled time is a day off.
		expect(runtime.store.lifecycle.cleanupDue(Date.now())).toBe(true);
		await runtime.alarm();
		expect(object.jobRunning()).toBe(true);

		const links = chainStateStore(sqliteOf(runtime.store).historyLog.historyStatePort(), "hot");
		for (let round = 0; round < 40 && object.hotLogs().length > 3; round += 1) {
			object.continueJob();
			await runtime.alarm();
			// Copy before delete: SQLite's floor never passes what the link into D1 has copied.
			const { hot } = sqliteOf(runtime.store).historyLog.historyFloors(Date.now());
			expect(hot).toBeLessThanOrEqual((await links.loadLink("hot")).through + 1);
		}
		expect(object.hotLogs().length).toBe(3);

		// Under the low-water mark again, posting resumes.
		object.relieve(size);
		await object.post(1);
	});
});

// D1 holds history from its first copy, not from its first trim: a deploy
// that drops it (HISTORY_D1 unbound, or its limit 0) before then must stop
// the chain, not rebuild it as SQLite → cold. SQLite's copy marker describes
// D1: a cold tier in its place would take it for its own and skip what D1
// holds, and cleanup would then delete it. Meanwhile a cleanup job waiting
// on the copy into D1 looks again in HISTORY_RETRY_MS, not every second,
// and the storage watermark does not bring it forward.
it("with D1 dropped after its first copy: the chain stops, SQLite keeps everything, cleanup waits minutes, the copy is stalled, and a flood does not spin the alarm", async () => {
	await inObject("d1-off", 100, async (object) => {
		const { runtime } = object;
		await object.post(10);
		await object.cycles(6);
		// Copied into D1, far below its limit: it has never trimmed, but it holds history.
		const marker = (await runtime.history!.view()).links[0].through;
		expect(marker).toBeGreaterThan(0);
		expect(await runtime.history!.hasTierState("recent")).toBe(true);

		object.dropD1();
		expect(await runtime.d1Missing()).toBe("unbound");
		const later = await object.post(10);
		for (let round = 0; round < 3; round += 1) {
			const { wait, waiting } = await object.nextCleanupAfterAlarm();
			expect(waiting).toBe(true);
			expect(wait).toBeGreaterThan(60_000);
		}
		// Nothing went past D1 into the cold tier, and SQLite let nothing go: it keeps what it holds until D1 is back.
		const cold = runtime.history!.tiers[1];
		expect(cold.name).toBe("cold");
		expect((await cold.scan(0, 1_000)).records).toEqual([]);
		expect((await runtime.history!.view()).links[0].through).toBe(marker);
		const hot = new Set(object.hotLogs());
		expect(later.filter((id) => !hot.has(id))).toEqual([]);
		// The copy out of SQLite counts as stalled, for the alert.
		expect((await runtime.history!.view()).links[0].stall.kind).not.toBe("ok");

		// The watermark is met while the job waits on D1: it is not due before its own next step.
		object.flood();
		await object.expectNoSpin();
	});
});

it("waits minutes, not a second, while a history job holds the lock, and the job's end asks for the cycle", async () => {
	await inObject("cleanup-wait-job", 100, async (object) => {
		await object.post(10);
		await object.cycles(6);
		await object.post(10);
		await object.runtime.underHistoryLease({ kind: "job", job: "export" }, async () => {
			for (let round = 0; round < 3; round += 1) {
				const { wait, waiting } = await object.nextCleanupAfterAlarm();
				expect(waiting).toBe(true);
				expect(wait).toBeGreaterThan(60_000);
				// The cycle it holds up is left due.
				expect(object.runtime.historySchedule.want.kind).toBe("due");
			}
			object.runtime.deadlines.maintenance.clear();
		});
		// Ended, the job asked for the cycle it held up, in a second: the copy goes on.
		expect(object.runtime.deadlines.maintenance.at ?? Infinity).toBeLessThanOrEqual(Date.now() + 1_000);
	});
});

it("refuses a reply to a message whose thread was removed, though its creation went down to D1, and looks up nothing for it", async () => {
	await inObject("reply-removed-thread", 100, async (object) => {
		const { runtime, state } = object;
		type Older = { olderReference(attachment: Record<string, unknown>, request: Record<string, unknown>): Promise<OlderReference | undefined> };
		const older = (userId: string, params: Record<string, unknown>) =>
			(runtime as unknown as Older).olderReference({ userId, ipKey: `ip-${userId}`, tier: "registered" }, { method: "message", id: crypto.randomUUID(), params });
		const mutate = (userId: string, method: string, params: Record<string, unknown>, olderReference?: OlderReference) => runtime.store.messages.mutate({
			userId, ipKey: "ip", requestId: crypto.randomUUID(), method: method as never, now: Date.now(), params, identity: { user_id: userId, name: cleanName(userId) },
			...(olderReference ? { olderReference } : {}),
		});
		runtime.store.accounts.createInvited({ userId: "mia", name: cleanName("mia"), now: Date.now(), ipKey: "ip" });
		const thread = String(mutate("mia", "room_set", { parent_room_id: "general", title: "T" }).result.room_id);
		const message = mutate("mia", "message", { room_id: "general", body: { format: "plain", text: "orig" } }).message!;
		await sleep(2);
		await object.post(4);
		// Moved into the thread, then its creation goes down to D1 while the move stays in SQLite.
		mutate("mia", "message", { message_id: message.message_id, room_id: thread, body: { format: "plain", text: "orig" } });
		await object.cycles(4);
		expect(object.hotLogs()).not.toContain(Number(message.log_id));
		// The thread empties and is removed, taking the message with it.
		state.storage.sql.exec("DELETE FROM memberships WHERE room_id = ?", thread);
		sqliteOf(runtime.store).removeEmptyThread(thread);
		const reply = { room_id: "general", body: { format: "plain", text: "re" }, reply_to: { message_id: message.message_id } };
		// Nothing is looked up for it, and what was found of its creation below wouldn't make it repliable either.
		expect(await older("p", reply)).toBeUndefined();
		expect(() => mutate("p", "message", reply, { message_id: message.message_id, room_id: "general", author_id: "mia" })).toThrow(/refers to a message that is unknown or no longer kept/);
	});
});

// Extension `ext:remote`: a reply to a message that left SQLite for D1 works
// for a link's remote user as for anyone (its lookup checked and charged as
// that user's), and a mirror user's reply to a copy there, whose
// remote_copies row went with its state, maps to the copy's original from
// the copy's `ext.remote`, as history serves it.
it("finds a message below the hot floor for a link's remote user's reply, and a copy's original for a mirror user's", async () => {
	await inObject("older-remote", 100, async (object) => {
		const { runtime } = object;
		const owner = "wss://owner.example/ws";
		type Older = {
			olderReference(attachment: Record<string, unknown>, request: Record<string, unknown>, identity?: Record<string, unknown>): Promise<OlderReference | undefined>;
			federationHost(self: string): FederationHost;
		};
		const internals = runtime as unknown as Older;
		const copy = runtime.store.messages.mutate({
			userId: "carol@owner.example", ipKey: "ip", method: "message", now: Date.now(), system: true,
			params: { room_id: "general", body: { format: "plain", text: "copied" } }, identity: { user_id: "carol@owner.example", name: cleanName("Carol") },
			remote: { message: { server: owner, room_id: "ops", message_id: "900" }, copy: { server: owner, message_id: "900" } },
		}).message!;
		const [plain] = await object.post(1);
		await sleep(2);
		await object.post(6);
		await object.cycles(4);
		expect(object.hotLogs()).not.toContain(Number(copy.log_id));
		expect(object.hotLogs()).not.toContain(plain);

		// A link's remote user replies to a message below: found for it, and a retry of its accepted post looks up nothing.
		const link = { userId: "link_1", ipKey: "ip-link", tier: "registered" };
		const remoteUser = { user_id: "zed@b.example", tier: "registered" };
		const reply = { room_id: "general", body: { format: "plain", text: "re" }, reply_to: { message_id: String(plain) } };
		const found = await internals.olderReference(link, { method: "message", id: "r-1", params: reply }, remoteUser);
		expect(found).toEqual({ message_id: String(plain), room_id: "general", author_id: "p" });
		runtime.store.messages.mutate({
			userId: remoteUser.user_id, ipKey: "ip-link", requestId: "r-1", method: "message", now: Date.now(), params: reply,
			identity: { user_id: remoteUser.user_id, tier: "registered" }, olderReference: found,
		});
		expect(await internals.olderReference(link, { method: "message", id: "r-1", params: reply }, remoteUser)).toBeUndefined();

		// A mirror user's reply to the copy: its original, by the copy's `ext.remote`; a message that is no copy has none, and a guest looks nothing up.
		const host = internals.federationHost("wss://self.example/ws");
		const client = { userId: "p", tier: "registered", ipKey: "ip-p" };
		expect(await host.olderOriginal(client, copy.message_id)).toEqual({ server: owner, originalId: "900" });
		expect(await host.olderOriginal(client, String(plain))).toBeUndefined();
		expect(await host.olderOriginal({ ...client, tier: "anonymous" }, copy.message_id)).toBeUndefined();
	});
});
